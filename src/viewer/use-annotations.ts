import { useCallback, useEffect, useRef, useState } from "react";
import {
  EXTERNAL_CHANGE_POLL_MS,
  SidecarConflictError,
  emptyAnnotations,
  loadAnnotations,
  saveAnnotations,
  sidecarStatus,
  type Annotations,
  type Clip,
  type Highlight,
} from "../files/sidecar";
import { addClip } from "./clips";
import { addHighlight, removeHighlight } from "./highlights";

type Mutation = (annotations: Annotations) => Annotations;

/** A conflicting save is retried this many times before giving up. */
const MAX_SAVE_ATTEMPTS = 3;

export interface UseAnnotationsResult {
  annotations: Annotations;
  /**
   * False until the initial load succeeds — a failed load leaves it false for
   * good. Mutations are ignored while it is false, so a save can never write
   * an empty document over annotations that are still on disk.
   */
  loaded: boolean;
  /** Last load/save failure, for the UI to surface. */
  error: string | null;
  addHighlight(highlight: Highlight): void;
  removeHighlight(id: string): void;
  addClip(clip: Clip): void;
}

/**
 * Annotations for one PDF: loads them from the sidecar, applies mutations
 * optimistically, and persists them serially in the background.
 *
 * When a save conflicts (the file changed on disk, e.g. an iCloud sync from
 * another device), the hook reloads the file, re-applies every not-yet-saved
 * mutation on top of the fresh contents, and saves again — so neither the
 * other device's highlights nor the local ones are lost. The file is also
 * checked every EXTERNAL_CHANGE_POLL_MS, so such a change shows up without a
 * save to discover it (issue #119), rebased the same way.
 */
/**
 * Everything the hook puts on screen, tagged with the document it describes.
 * Held as one value (rather than three separate states) so an update can be
 * refused wholesale when it belongs to a document that is no longer open.
 */
interface AnnotationsView {
  readonly path: string;
  annotations: Annotations;
  loaded: boolean;
  error: string | null;
}

function newView(path: string): AnnotationsView {
  return {
    path,
    annotations: emptyAnnotations(),
    loaded: false,
    error: null,
  };
}

/**
 * The save state of one document. It outlives the document on screen so that
 * closing it, or switching to another, still writes what the reader added
 * while a save was in flight. Only its screen updates stop.
 */
interface Session {
  readonly path: string;
  /** False until the initial load succeeds; mutations are refused until then. */
  loaded: boolean;
  /** Set once the reader leaves the document: saves go on, the UI is left alone. */
  closed: boolean;
  /** What the sidecar file held at the last load/save, with its mtime. */
  persisted: { annotations: Annotations; modifiedAtMs: number | null };
  /** Mutations applied to the UI but not yet on disk, oldest first. */
  pending: Mutation[];
  /** Serializes saves so they never interleave. */
  flush: Promise<void>;
}

function newSession(path: string): Session {
  return {
    path,
    loaded: false,
    closed: false,
    persisted: { annotations: emptyAnnotations(), modifiedAtMs: null },
    pending: [],
    flush: Promise.resolve(),
  };
}

function applyPending(session: Session, base: Annotations): Annotations {
  return session.pending.reduce((current, fn) => fn(current), base);
}

export function useAnnotations(pdfPath: string): UseAnnotationsResult {
  const [view, setView] = useState<AnnotationsView>(() => newView(pdfPath));
  const sessionRef = useRef<Session>(newSession(pdfPath));

  // Switching documents clears what the previous one put on screen. Done while
  // rendering (React's "adjusting state when a prop changes" pattern) rather
  // than from the load effect below, which only runs once the browser has
  // already been handed a frame showing the old document's annotations.
  if (view.path !== pdfPath) setView(newView(pdfPath));

  /**
   * Applies a change to the annotations of `path`, and only while those are
   * still the ones on screen. The check reads the state React is actually
   * holding rather than anything captured when the work started: `pdfPath` can
   * move on several renders before an effect — or its cleanup — gets to run,
   * so a closure over it, or a ref written from an effect, can still be
   * pointing at a document the reader has left.
   */
  const updateView = useCallback(
    (path: string, update: (current: AnnotationsView) => AnnotationsView) =>
      setView((current) => (current.path === path ? update(current) : current)),
    [],
  );

  /** Reports a load or save failure against the document it happened to. */
  const setError = useCallback(
    (path: string, cause: unknown) =>
      updateView(path, (current) => ({
        ...current,
        error: cause instanceof Error ? cause.message : String(cause),
      })),
    [updateView],
  );

  /**
   * Reads the file again if another writer changed it, and replays what the
   * reader added but has not saved on top. Runs on the save chain, so a read
   * that started before one of our own saves landed can never roll it back.
   */
  const refresh = useCallback(
    async (session: Session) => {
      if (!session.loaded) return;
      let fresh;
      try {
        const status = await sidecarStatus(session.path);
        if (status.annotationsModifiedAtMs === session.persisted.modifiedAtMs) {
          return;
        }
        fresh = await loadAnnotations(session.path);
      } catch {
        // A missed check changes nothing; the next one looks again. Rejecting
        // would block every later save on this chain.
        return;
      }
      session.persisted = fresh;
      const rebased = applyPending(session, fresh.annotations);
      if (!session.closed) {
        updateView(session.path, (current) => ({
          ...current,
          annotations: rebased,
        }));
      }
    },
    [updateView],
  );

  useEffect(() => {
    // Each document gets its own session, so saves are ordered only within
    // one document: the previous document's slow (or stalled) sidecar write
    // neither holds this one's first save up nor loses its own pending work.
    const session = newSession(pdfPath);
    sessionRef.current = session;

    void loadAnnotations(pdfPath)
      .then((result) => {
        if (session.closed) return;
        session.persisted = result;
        session.loaded = true;
        updateView(session.path, (current) => ({
          ...current,
          annotations: result.annotations,
          loaded: true,
        }));
      })
      .catch((cause: unknown) => {
        if (session.closed) return;
        setError(session.path, cause);
      });

    const poll = setInterval(() => {
      session.flush = session.flush.then(() => refresh(session));
    }, EXTERNAL_CHANGE_POLL_MS);

    return () => {
      clearInterval(poll);
      session.closed = true;
    };
  }, [pdfPath, refresh, setError, updateView]);

  const flush = useCallback(
    async (session: Session) => {
      // Counts conflicts only. A successful save resets it, so a reader making
      // many edits during one slow save never trips the give-up path.
      let conflicts = 0;
      while (session.pending.length > 0) {
        const taken = session.pending.length;
        const next = applyPending(session, session.persisted.annotations);
        try {
          const modifiedAtMs = await saveAnnotations(
            session.path,
            next,
            session.persisted.modifiedAtMs,
          );
          session.persisted = { annotations: next, modifiedAtMs };
          session.pending.splice(0, taken);
          conflicts = 0;
        } catch (cause) {
          if (cause instanceof SidecarConflictError) {
            conflicts += 1;
            if (conflicts >= MAX_SAVE_ATTEMPTS) {
              if (!session.closed) {
                setError(
                  session.path,
                  "注釈を保存できませんでした（ファイルが変更され続けています）",
                );
              }
              return;
            }
            // Another writer got there first: rebase the pending mutations
            // onto whatever is on disk now and try again. A failed reload must
            // not reject flush() — that would poison the session's chain and
            // block every save after it.
            try {
              const fresh = await loadAnnotations(session.path);
              session.persisted = fresh;
              // Applied here rather than inside the updater: `applyPending`
              // reads the pending queue, which the loop below trims as soon as
              // a save lands — an updater React runs later would rebase onto a
              // queue that no longer holds the mutations being rebased.
              const rebased = applyPending(session, fresh.annotations);
              if (!session.closed) {
                updateView(session.path, (current) => ({
                  ...current,
                  annotations: rebased,
                }));
              }
              continue;
            } catch (reloadCause) {
              if (!session.closed) setError(session.path, reloadCause);
              return;
            }
          }
          if (!session.closed) setError(session.path, cause);
          return;
        }
      }
    },
    [setError, updateView],
  );

  const mutate = useCallback(
    (fn: Mutation) => {
      const session = sessionRef.current;
      // Before the initial load, a save could clobber highlights already on
      // disk with an empty base — refuse instead. Also refused: a mutation
      // after the reader left, and one while `pdfPath` has moved on but the
      // effect above has not yet swapped in the new document's session.
      if (session.closed || !session.loaded || session.path !== pdfPath) {
        return;
      }
      session.pending.push(fn);
      updateView(session.path, (current) => ({
        ...current,
        annotations: fn(current.annotations),
        error: null,
      }));
      session.flush = session.flush.then(() => flush(session));
    },
    [flush, pdfPath, updateView],
  );

  return {
    annotations: view.annotations,
    loaded: view.loaded,
    error: view.error,
    addHighlight: useCallback(
      (highlight: Highlight) =>
        mutate((current) => addHighlight(current, highlight)),
      [mutate],
    ),
    removeHighlight: useCallback(
      (id: string) => mutate((current) => removeHighlight(current, id)),
      [mutate],
    ),
    addClip: useCallback(
      (clip: Clip) => mutate((current) => addClip(current, clip)),
      [mutate],
    ),
  };
}
