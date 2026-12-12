import { useCallback, useState } from "react";
import {
  SidecarConflictError,
  sidecarStatus,
  type SidecarStatus,
} from "./sidecar";

/**
 * The parts of keeping one sidecar file of the open document in step with
 * disk that use-notes and use-annotations share (issue #124). What differs —
 * what counts as unsaved, and how a conflict is settled — stays in each hook.
 */

/** A sidecar file's contents as last read or written, with its mtime. */
export interface Persisted<T> {
  value: T;
  /** null while the file does not exist yet. */
  modifiedAtMs: number | null;
}

/** How to read and write one kind of sidecar file. */
export interface SidecarFile<T> {
  load(pdfPath: string): Promise<Persisted<T>>;
  /**
   * Resolves to the new mtime. Rejects with SidecarConflictError when the
   * file on disk is no longer the one `baseModifiedAtMs` came from.
   */
  save(
    pdfPath: string,
    value: T,
    baseModifiedAtMs: number | null,
  ): Promise<number>;
  /** This file's mtime in a {@link sidecarStatus} snapshot. */
  modifiedAtMs(status: SidecarStatus): number | null;
  /** Shown when saves keep conflicting and the session stops trying. */
  giveUpMessage: string;
}

/**
 * The save state of one document's sidecar file. It outlives the document on
 * screen so that closing it, or switching to another, still writes what the
 * reader left unsaved. Only its screen updates stop.
 */
export interface SidecarSession<T> {
  readonly path: string;
  /** False until the initial load succeeds; edits are refused until then. */
  loaded: boolean;
  /** Set once the reader leaves the document: saves go on, the UI is left alone. */
  closed: boolean;
  /** The file at the last load or save; its mtime is the next save's base. */
  persisted: Persisted<T>;
  /**
   * Serializes saves and external-change checks so they never interleave.
   * Nothing queued on it may reject: that would skip everything after it.
   */
  flush: Promise<void>;
}

export function newSidecarSession<T>(
  path: string,
  empty: T,
): SidecarSession<T> {
  return {
    path,
    loaded: false,
    closed: false,
    persisted: { value: empty, modifiedAtMs: null },
    flush: Promise.resolve(),
  };
}

export function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * How many conflicts in a row a save may hit before giving up. Counted
 * consecutively: a save that lands resets it, so a long editing session that
 * keeps racing an external writer is never cut off by a running total.
 */
const MAX_CONSECUTIVE_CONFLICTS = 3;

/** A value to write, and what to do once it is on disk. */
export interface Draft<T> {
  value: T;
  saved?(): void;
}

/** What each hook decides about saving its own file. */
export interface SavePolicy<T> {
  /** The value to write next, or null when there is nothing to write. */
  next(): Draft<T> | null;
  /**
   * Another writer changed the file under a save. `session.persisted` already
   * holds the file as it is now (`disk`); `before` is what it held until then.
   * Returns whether to keep saving.
   */
  conflicted(disk: T, before: T): boolean;
  /** Saving stopped; `reason` is for the reader. */
  failed(reason: string): void;
}

/**
 * Writes what `policy.next()` hands over until it has nothing left. Each save
 * presents the mtime of the last load or save, so the backend refuses one that
 * would overwrite another writer's change; the file is then read again and
 * `policy.conflicted` settles it. Never rejects, so it can run on
 * `session.flush`.
 */
export async function saveSidecar<T>(
  session: SidecarSession<T>,
  file: SidecarFile<T>,
  policy: SavePolicy<T>,
): Promise<void> {
  let conflicts = 0;
  for (let draft = policy.next(); draft !== null; draft = policy.next()) {
    try {
      const modifiedAtMs = await file.save(
        session.path,
        draft.value,
        session.persisted.modifiedAtMs,
      );
      session.persisted = { value: draft.value, modifiedAtMs };
      draft.saved?.();
      conflicts = 0;
    } catch (cause) {
      if (!(cause instanceof SidecarConflictError)) {
        policy.failed(errorMessage(cause));
        return;
      }
      conflicts += 1;
      if (conflicts >= MAX_CONSECUTIVE_CONFLICTS) {
        policy.failed(file.giveUpMessage);
        return;
      }
      let disk;
      try {
        disk = await file.load(session.path);
      } catch (reloadCause) {
        policy.failed(errorMessage(reloadCause));
        return;
      }
      const before = session.persisted.value;
      session.persisted = disk;
      if (!policy.conflicted(disk.value, before)) return;
    }
  }
}

/**
 * Reads the file again if another writer changed it since `session.persisted`.
 * Null when its mtime has not moved, or when the check or the read failed: a
 * missed check changes nothing, and the next one looks again. Never rejects,
 * so it can run on `session.flush`.
 */
export async function readIfChanged<T>(
  session: SidecarSession<T>,
  file: SidecarFile<T>,
): Promise<Persisted<T> | null> {
  try {
    const status = await sidecarStatus(session.path);
    if (file.modifiedAtMs(status) === session.persisted.modifiedAtMs) {
      return null;
    }
    return await file.load(session.path);
  } catch {
    return null;
  }
}

/**
 * A hook's on-screen state, tagged with the document it describes, and
 * `show`, through which a session changes it.
 *
 * Switching documents resets the state while rendering (React's "adjusting
 * state when a prop changes" pattern) rather than from an effect: an effect
 * runs after the browser has already been handed a frame, so the previous
 * document's contents would show for that frame under the new document's name.
 *
 * `show` applies an update only while `session` is open and its document is
 * the one on screen. The path is checked against the state React is actually
 * holding rather than anything captured when the work started: `pdfPath` can
 * move on several renders before an effect — or its cleanup — gets to run, so
 * the session can still be open while the screen already shows another
 * document. `closed` covers the reverse: the reader left and came back, so the
 * screen shows the same path again, but a newer session owns it.
 */
export function useSessionView<V extends { readonly path: string }>(
  pdfPath: string,
  newView: (path: string) => V,
): [
  view: V,
  show: (
    session: { readonly path: string; readonly closed: boolean },
    update: (current: V) => V,
  ) => void,
] {
  const [view, setView] = useState(() => newView(pdfPath));
  if (view.path !== pdfPath) setView(newView(pdfPath));

  const show = useCallback(
    (
      session: { readonly path: string; readonly closed: boolean },
      update: (current: V) => V,
    ) => {
      if (session.closed) return;
      setView((current) =>
        current.path === session.path ? update(current) : current,
      );
    },
    [],
  );
  return [view, show];
}
