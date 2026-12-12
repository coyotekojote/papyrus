import { useCallback, useEffect, useRef } from "react";
import {
  EXTERNAL_CHANGE_POLL_MS,
  emptyAnnotations,
  loadAnnotations,
  saveAnnotations,
  type Annotations,
  type Clip,
  type Highlight,
} from "../files/sidecar";
import {
  errorMessage,
  newSidecarSession,
  readIfChanged,
  saveSidecar,
  useSessionView,
  type SidecarFile,
  type SidecarSession,
} from "../files/sidecar-session";
import { addClip } from "./clips";
import { addHighlight, removeHighlight } from "./highlights";

type Mutation = (annotations: Annotations) => Annotations;

const ANNOTATIONS_FILE: SidecarFile<Annotations> = {
  load: async (pdfPath) => {
    const { annotations, modifiedAtMs } = await loadAnnotations(pdfPath);
    return { value: annotations, modifiedAtMs };
  },
  save: saveAnnotations,
  modifiedAtMs: (status) => status.annotationsModifiedAtMs,
  giveUpMessage: "注釈を保存できませんでした（ファイルが変更され続けています）",
};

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

interface Session extends SidecarSession<Annotations> {
  /** Mutations applied to the UI but not yet on disk, oldest first. */
  pending: Mutation[];
}

function newSession(path: string): Session {
  return { ...newSidecarSession(path, emptyAnnotations()), pending: [] };
}

function applyPending(session: Session, base: Annotations): Annotations {
  return session.pending.reduce((current, fn) => fn(current), base);
}

export function useAnnotations(pdfPath: string): UseAnnotationsResult {
  const [view, show] = useSessionView(pdfPath, newView);
  const sessionRef = useRef<Session>(newSession(pdfPath));

  /** Reports a load or save failure against the document it happened to. */
  const setError = useCallback(
    (session: Session, reason: string) =>
      show(session, (current) => ({ ...current, error: reason })),
    [show],
  );

  /** Shows `disk` with what the reader added but has not saved on top. */
  const showRebased = useCallback(
    (session: Session, disk: Annotations) => {
      // Applied here rather than inside the updater: `applyPending` reads the
      // pending queue, which a save trims as soon as it lands — an updater
      // React runs later would rebase onto a queue that no longer holds the
      // mutations being rebased.
      const rebased = applyPending(session, disk);
      show(session, (current) => ({ ...current, annotations: rebased }));
    },
    [show],
  );

  /**
   * Reads the file again if another writer changed it, and replays what the
   * reader added but has not saved on top. Runs on the save chain, so a read
   * that started before one of our own saves landed can never roll it back.
   */
  const refresh = useCallback(
    async (session: Session) => {
      if (!session.loaded) return;
      const disk = await readIfChanged(session, ANNOTATIONS_FILE);
      if (disk === null) return;
      session.persisted = disk;
      showRebased(session, disk.value);
    },
    [showRebased],
  );

  useEffect(() => {
    // Each document gets its own session, so saves are ordered only within
    // one document: the previous document's slow (or stalled) sidecar write
    // neither holds this one's first save up nor loses its own pending work.
    const session = newSession(pdfPath);
    sessionRef.current = session;

    void ANNOTATIONS_FILE.load(pdfPath)
      .then((loaded) => {
        if (session.closed) return;
        session.persisted = loaded;
        session.loaded = true;
        show(session, (current) => ({
          ...current,
          annotations: loaded.value,
          loaded: true,
        }));
      })
      .catch((cause: unknown) => setError(session, errorMessage(cause)));

    const poll = setInterval(() => {
      session.flush = session.flush.then(() => refresh(session));
    }, EXTERNAL_CHANGE_POLL_MS);

    return () => {
      clearInterval(poll);
      session.closed = true;
    };
  }, [pdfPath, refresh, setError, show]);

  const flush = useCallback(
    (session: Session) =>
      saveSidecar(session, ANNOTATIONS_FILE, {
        next: () => {
          const taken = session.pending.length;
          if (taken === 0) return null;
          return {
            value: applyPending(session, session.persisted.value),
            saved: () => {
              session.pending.splice(0, taken);
            },
          };
        },
        // Another writer got there first: rebase the pending mutations onto
        // whatever is on disk now and try again.
        conflicted: (disk) => {
          showRebased(session, disk);
          return true;
        },
        failed: (reason) => setError(session, reason),
      }),
    [setError, showRebased],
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
      show(session, (current) => ({
        ...current,
        annotations: fn(current.annotations),
        error: null,
      }));
      session.flush = session.flush.then(() => flush(session));
    },
    [flush, pdfPath, show],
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
