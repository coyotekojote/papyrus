import { useCallback, useEffect, useRef } from "react";
import {
  EXTERNAL_CHANGE_POLL_MS,
  loadNotes,
  saveNotes,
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
import {
  formatTranslationNote,
  type TranslationNote,
} from "../translation/format";
import { formatClipImage } from "../viewer/clips";
import { formatHighlightQuote } from "../viewer/highlights";
import { appendBlock } from "./markdown";

/**
 * notes.md for one PDF (issue #7): loads it, autosaves the editor's content
 * after a pause in typing, and never resolves a conflict on its own.
 *
 * The backend writes atomically and rejects a save whose base mtime no longer
 * matches the file on disk. Annotations can be rebased onto such a change
 * (see use-annotations); prose cannot, so when the note really did change
 * elsewhere — an iCloud sync from another device, an edit in Obsidian —
 * autosave stops and the reader picks which version survives.
 *
 * Such a change also shows up without a save to discover it (issue #119):
 * the file is checked every EXTERNAL_CHANGE_POLL_MS and read again, but only
 * while the editor holds nothing the reader has not saved.
 */

/** How long typing has to pause before the note is written. */
export const SAVE_DEBOUNCE_MS = 800;

const NOTES_FILE: SidecarFile<string> = {
  load: async (pdfPath) => {
    const { content, modifiedAtMs } = await loadNotes(pdfPath);
    return { value: content, modifiedAtMs };
  },
  save: saveNotes,
  modifiedAtMs: (status) => status.notesModifiedAtMs,
  giveUpMessage: "メモを保存できませんでした（ファイルが変更され続けています）",
};

export type NotesStatus =
  "loading" | "saved" | "unsaved" | "saving" | "conflict" | "error";

export interface UseNotesResult {
  content: string;
  /** False until the initial load succeeds; edits are refused until it does. */
  loaded: boolean;
  status: NotesStatus;
  /** Last load/save failure, for the UI to surface. */
  error: string | null;
  /** The note as it is on disk, while a conflict is waiting to be resolved. */
  conflict: string | null;
  setContent(next: string): void;
  /**
   * Sets the content once, without marking it dirty or scheduling a save
   * (issue #46: the default outline insertion). Only takes effect while the
   * note is loaded, has no conflict pending, and is still empty — anything
   * else means either it is not safe to touch yet or there is already
   * something here the reader wrote or a previous insertion produced.
   */
  initializeContent(text: string): void;
  /** Appends a highlight to the note as a markdown quote, with its page. */
  insertQuote(highlight: Highlight): void;
  /** Appends a clip to the note as a markdown image, relative to the sidecar. */
  insertImage(clip: Clip): void;
  /** Appends a translation to the note, quoting the original above it. */
  insertTranslation(note: TranslationNote): void;
  /** Conflict resolution: overwrite the file with what is in the editor. */
  keepLocal(): void;
  /** Conflict resolution: take the file's content, dropping local edits. */
  takeDisk(): void;
}

interface Session extends SidecarSession<string> {
  /** Latest editor content, ahead of `persisted` while a save is pending. */
  content: string;
  /** Set while the reader has to choose a version; blocks every save. */
  conflict: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Everything the hook puts on screen, tagged with the document it describes.
 * Held as one value (rather than five separate states) so an update can be
 * refused wholesale when it belongs to a document that is no longer open.
 */
interface NotesView {
  readonly path: string;
  content: string;
  loaded: boolean;
  status: NotesStatus;
  error: string | null;
  conflict: string | null;
}

function newView(path: string): NotesView {
  return {
    path,
    content: "",
    loaded: false,
    status: "loading",
    error: null,
    conflict: null,
  };
}

function newSession(path: string): Session {
  return {
    ...newSidecarSession(path, ""),
    content: "",
    conflict: false,
    timer: null,
  };
}

export function useNotes(pdfPath: string): UseNotesResult {
  const [view, show] = useSessionView(pdfPath, newView);
  const sessionRef = useRef<Session>(newSession(pdfPath));

  const setStatus = useCallback(
    (session: Session, status: NotesStatus) =>
      show(session, (current) => ({ ...current, status })),
    [show],
  );

  /** Reports a load or save failure against the note it happened to. */
  const setFailure = useCallback(
    (session: Session, reason: string) =>
      show(session, (current) => ({
        ...current,
        error: reason,
        status: "error",
      })),
    [show],
  );

  /**
   * The session for the document on screen, or null while `pdfPath` has moved
   * on but the effect below has not yet swapped the session in — the previous
   * document's session must not be written to in that gap.
   */
  const currentSession = useCallback(() => {
    const session = sessionRef.current;
    return session.path === pdfPath ? session : null;
  }, [pdfPath]);

  const save = useCallback(
    (session: Session) =>
      saveSidecar(session, NOTES_FILE, {
        next: () => {
          if (!session.loaded || session.conflict) return null;
          if (session.content === session.persisted.value) {
            setStatus(session, "saved");
            return null;
          }
          setStatus(session, "saving");
          return { value: session.content };
        },
        conflicted: (disk, before) => {
          // Same text, newer mtime — iCloud touched the file rather than
          // changing it. Write again on the new mtime.
          if (disk === before) return true;
          // The note really did change elsewhere. Neither version gets thrown
          // away without the reader saying so.
          session.conflict = true;
          show(session, (current) => ({
            ...current,
            conflict: disk,
            status: "conflict",
            error: null,
          }));
          return false;
        },
        failed: (reason) => setFailure(session, reason),
      }),
    [setFailure, setStatus, show],
  );

  /**
   * Reads the note again if another writer changed it. Runs on the save chain,
   * so `persisted` cannot move underneath it.
   */
  const refresh = useCallback(
    async (session: Session) => {
      const disk = await readIfChanged(session, NOTES_FILE);
      // Checked after the read, since the reader may have typed during it.
      // Unsaved text is never replaced: if the file changed under it, the save
      // that follows hits the conflict above and the reader chooses.
      if (
        disk === null ||
        !session.loaded ||
        session.conflict ||
        session.content !== session.persisted.value
      ) {
        return;
      }
      session.content = disk.value;
      session.persisted = disk;
      show(session, (current) => ({ ...current, content: disk.value }));
    },
    [show],
  );

  const scheduleSave = useCallback(
    (session: Session, delayMs: number) => {
      if (session.timer !== null) clearTimeout(session.timer);
      session.timer = setTimeout(() => {
        session.timer = null;
        session.flush = session.flush.then(() => save(session));
      }, delayMs);
    },
    [save],
  );

  useEffect(() => {
    const session = newSession(pdfPath);
    sessionRef.current = session;

    void NOTES_FILE.load(pdfPath)
      .then((loaded) => {
        session.loaded = true;
        session.content = loaded.value;
        session.persisted = loaded;
        show(session, (current) => ({
          ...current,
          content: loaded.value,
          loaded: true,
          status: "saved",
        }));
      })
      .catch((cause: unknown) => setFailure(session, errorMessage(cause)));

    const poll = setInterval(() => {
      session.flush = session.flush.then(() => refresh(session));
    }, EXTERNAL_CHANGE_POLL_MS);

    return () => {
      clearInterval(poll);
      session.closed = true;
      // Closing the document (or the app) must not drop what was typed in the
      // last debounce window: write it now, on the same chain as any save
      // already in flight.
      if (session.timer !== null) {
        clearTimeout(session.timer);
        session.timer = null;
      }
      if (session.loaded && !session.conflict) {
        session.flush = session.flush.then(() => save(session));
      }
    };
  }, [pdfPath, refresh, save, setFailure, show]);

  const edit = useCallback(
    (next: (current: string) => string) => {
      const session = currentSession();
      // Before the initial load, a save would write an empty note over
      // whatever is on disk. While a conflict is open, it would silently pick
      // a winner. Both are refused.
      if (!session?.loaded || session.conflict) return;
      session.content = next(session.content);
      show(session, (current) => ({
        ...current,
        content: session.content,
        status: "unsaved",
        error: null,
      }));
      scheduleSave(session, SAVE_DEBOUNCE_MS);
    },
    [currentSession, scheduleSave, show],
  );

  return {
    content: view.content,
    loaded: view.loaded,
    status: view.status,
    error: view.error,
    conflict: view.conflict,
    setContent: useCallback((next: string) => edit(() => next), [edit]),
    initializeContent: useCallback(
      (text: string) => {
        const session = currentSession();
        // Same refusals as `edit`: before the load, or mid-conflict, nothing
        // here is safe to overwrite. A note with real text in it is left
        // alone — this is a one-time default, not something the reader asked
        // to happen — but one that is only whitespace still counts as empty
        // and gets the default, the same as no note at all.
        if (!session?.loaded || session.conflict) return;
        if (session.content.trim() !== "") return;
        session.content = text;
        show(session, (current) => ({ ...current, content: text }));
        // Deliberately no `setStatus`/`scheduleSave`: the file on disk is
        // still empty, and writing it now — just because a default was shown —
        // would create notes.md for a PDF the reader never actually annotated.
        // Autosave only starts once a real edit calls `edit()`.
      },
      [currentSession, show],
    ),
    insertQuote: useCallback(
      (highlight: Highlight) =>
        edit((current) =>
          appendBlock(current, formatHighlightQuote(highlight)),
        ),
      [edit],
    ),
    insertImage: useCallback(
      (clip: Clip) =>
        edit((current) => appendBlock(current, formatClipImage(clip))),
      [edit],
    ),
    insertTranslation: useCallback(
      (note: TranslationNote) =>
        edit((current) => appendBlock(current, formatTranslationNote(note))),
      [edit],
    ),
    keepLocal: useCallback(() => {
      const session = currentSession();
      if (!session?.conflict) return;
      // `persisted` already carries the file's current mtime, so the retry
      // passes the freshness check and the editor's text wins.
      session.conflict = false;
      show(session, (current) => ({
        ...current,
        conflict: null,
        status: "unsaved",
      }));
      scheduleSave(session, 0);
    }, [currentSession, scheduleSave, show]),
    takeDisk: useCallback(() => {
      const session = currentSession();
      if (!session?.conflict) return;
      session.conflict = false;
      session.content = session.persisted.value;
      show(session, (current) => ({
        ...current,
        content: session.content,
        conflict: null,
        status: "saved",
      }));
    }, [currentSession, show]),
  };
}
