import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { blobToBase64 } from "../files/base64";
import { saveClip, type Clip, type NormalizedRect } from "../files/sidecar";
import type { UseNotesResult } from "../notes/use-notes";
import type { PdfDocumentHandle } from "../pdf";
import { makeClip, normalizeDragRect, type DragPoint } from "./clips";
import type { RectLike } from "./normalize";
import { closestPage } from "./page-element";
import type { UseAnnotationsResult } from "./use-annotations";

/**
 * A rectangle selection in progress. The page and the mount point are measured
 * once, when the drag starts: they cannot move under it, and re-measuring on
 * every pointer move would make the marquee lag the cursor.
 */
export interface ClipDrag {
  page: number;
  pageRect: RectLike;
  /** Top-left of `.viewer__body`, which the marquee is positioned inside. */
  origin: DragPoint;
  start: DragPoint;
  current: DragPoint;
}

/** Why the note cannot take a clip's image. */
type NotesRefusal = "loading" | "conflict";

/**
 * What to tell the reader when the note cannot take the image. Which of the
 * two applies depends on whether the clip itself made it to disk: before the
 * write there is nothing to keep and the cut is simply declined, after it the
 * clip is saved and only the markdown is missing. Saying "切り取ってください"
 * once the file exists would send the reader to do it all again.
 */
const CLIP_DECLINED: Record<NotesRefusal, string> = {
  loading: "メモをまだ読み込めていないため、切り取りできません",
  conflict: "メモが競合しています。どちらを残すか選んでから切り取ってください",
};

const IMAGE_NOT_INSERTED: Record<NotesRefusal, string> = {
  loading:
    "切り取りは保存しました。ただしメモを読み込めていないため、画像を挿入できませんでした",
  conflict:
    "切り取りは保存しました。ただしメモが競合しているため、画像を挿入できませんでした",
};

export interface UseClippingOptions {
  doc: PdfDocumentHandle;
  /** Path of the PDF on disk; the clip is written to its sidecar folder. */
  filePath: string;
  annotations: Pick<UseAnnotationsResult, "loaded" | "addClip">;
  notes: Pick<UseNotesResult, "loaded" | "conflict">;
  /** `.viewer__body`, which the marquee is positioned inside. */
  bodyRef: RefObject<HTMLElement | null>;
  /** Shows the notes panel, where a refused cut is explained. */
  openNotes: () => void;
  /** Puts a saved clip into the note as a markdown image. */
  insertImage: (clip: Clip) => void;
}

export interface UseClippingResult {
  /** Rectangle selection: on, the pages are dragged over instead of read. */
  clipMode: boolean;
  toggleClipMode: () => void;
  drag: ClipDrag | null;
  /** True while a region is being rendered and written to the sidecar. */
  clipping: boolean;
  clipError: string | null;
  /** The pages' `pointerdown` while `clipMode` is on. */
  beginClipDrag: (event: ReactPointerEvent) => void;
}

/**
 * Figure clips (issue #8): dragging a rectangle over a page, cutting that
 * region out as a PNG in the sidecar, recording it in annotations.json, and
 * dropping it into the note.
 */
export function useClipping({
  doc,
  filePath,
  annotations,
  notes,
  bodyRef,
  openNotes,
  insertImage,
}: UseClippingOptions): UseClippingResult {
  const [clipMode, setClipMode] = useState(false);
  const [drag, setDrag] = useState<ClipDrag | null>(null);
  const [clipping, setClipping] = useState(false);
  const [clipError, setClipError] = useState<string | null>(null);

  /** The live drag, for the window listeners that must not re-register on move. */
  const dragRef = useRef<ClipDrag | null>(null);
  /** Aborts an in-flight region render when the reader leaves the document. */
  const clipAbortRef = useRef<AbortController | null>(null);
  /** The latest `createClip`, for the same reason as `dragRef`. */
  const createClipRef = useRef<
    (page: number, rect: NormalizedRect) => Promise<void>
  >(() => Promise.resolve());
  /**
   * Whether the note can take an image, as of the last commit. A cut spans
   * several awaits, and the `notes` object it started with says what was true
   * when it began — not what is true when it finishes.
   */
  const notesStateRef = useRef<{ loaded: boolean; conflict: string | null }>({
    loaded: false,
    conflict: null,
  });

  /** Why the note cannot take an image right now, or null when it can. */
  const notesRefusal = useCallback((): NotesRefusal | null => {
    const { loaded, conflict } = notesStateRef.current;
    if (!loaded) return "loading";
    if (conflict !== null) return "conflict";
    return null;
  }, []);

  /**
   * Cuts the selected region out of the page: renders it well above screen
   * resolution, writes it into the sidecar's `clips/` folder, records it in
   * annotations.json, and drops the markdown image into the note.
   *
   * The clip file is written before the annotation, so a failure anywhere
   * leaves at worst an orphaned PNG — never an annotations entry (or a note)
   * pointing at a picture that is not there.
   */
  const createClip = useCallback(
    async (page: number, rect: NormalizedRect) => {
      // The annotations hook drops mutations until the sidecar has loaded;
      // without this the clip would be cut and then quietly forgotten.
      if (!annotations.loaded) {
        setClipError(
          "注釈をまだ読み込めていないため、切り取りを保存できません",
        );
        return;
      }
      // A clip this build cannot put in the note is a clip the reader has no
      // way back to: there is no clips panel, and nothing draws them on the
      // page. Rather than cut a PNG nobody can reach, the whole thing waits
      // until the note can take it — both states resolve on their own.
      const refusedUpFront = notesRefusal();
      if (refusedUpFront) {
        setClipError(CLIP_DECLINED[refusedUpFront]);
        openNotes();
        return;
      }
      const controller = new AbortController();
      clipAbortRef.current?.abort();
      clipAbortRef.current = controller;
      setClipping(true);
      setClipError(null);
      try {
        const png = await doc.renderRegion(page, {
          rect,
          signal: controller.signal,
        });
        // Checked before the write, not only after it: a drag the reader has
        // already replaced must not leave a PNG behind that nothing refers to.
        if (controller.signal.aborted) return;
        // Encoding is another await the reader can walk away during, so the
        // check is repeated on both sides of the write.
        const encoded = await blobToBase64(png);
        if (controller.signal.aborted) return;
        // The note can go out from under a cut that is already running — an
        // iCloud sync landing mid-render is enough. Re-checked here so a
        // clip that has become uninsertable costs no file at all.
        const refusedBeforeWrite = notesRefusal();
        if (refusedBeforeWrite) {
          setClipError(CLIP_DECLINED[refusedBeforeWrite]);
          openNotes();
          return;
        }
        const file = await saveClip(filePath, encoded);
        if (controller.signal.aborted) return;
        // Past this point the PNG exists. If the note turned unusable during
        // the write, the clip is still recorded: a file annotations.json does
        // not know about is lost to every device, while an entry without the
        // markdown is one the reader can still be pointed at.
        const clip = makeClip({ page, rect, file, createdAt: new Date() });
        annotations.addClip(clip);
        const refusedAfterWrite = notesRefusal();
        if (refusedAfterWrite) {
          setClipError(IMAGE_NOT_INSERTED[refusedAfterWrite]);
          openNotes();
          return;
        }
        insertImage(clip);
      } catch (cause) {
        if (controller.signal.aborted) return;
        setClipError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (clipAbortRef.current === controller) {
          clipAbortRef.current = null;
          setClipping(false);
        }
      }
    },
    [annotations, doc, filePath, insertImage, notesRefusal, openNotes],
  );

  // Written after the commit, not during the render. A render React throws
  // away (an interrupted concurrent one) would otherwise leave these pointing
  // at closures over state that never became the UI — and the pointer
  // listeners below read them long after the render that produced them.
  useEffect(() => {
    createClipRef.current = createClip;
    dragRef.current = drag;
    notesStateRef.current = { loaded: notes.loaded, conflict: notes.conflict };
  });

  const beginClipDrag = useCallback(
    (event: ReactPointerEvent) => {
      // `saveClip` takes no abort signal, so a cut that has reached the write
      // finishes whatever happens next. Starting another one on top of it
      // would leave the first PNG on disk with nothing referring to it — the
      // notice says a cut is still running, and this drag waits for it.
      if (clipping || dragRef.current !== null) return;
      const pageElement = closestPage(
        event.target instanceof Node ? event.target : null,
      );
      const bodyRect = bodyRef.current?.getBoundingClientRect();
      if (!pageElement || !bodyRect) return;
      const pageRect = pageElement.getBoundingClientRect();
      if (pageRect.width <= 0 || pageRect.height <= 0) return;
      // Without this the drag would also select the text layer underneath, and
      // release would leave the highlight popup behind.
      event.preventDefault();

      const point = { x: event.clientX, y: event.clientY };
      setClipError(null);
      setDrag({
        page: Number(pageElement.dataset.page),
        pageRect,
        origin: { x: bodyRect.left, y: bodyRect.top },
        start: point,
        current: point,
      });
    },
    [bodyRef, clipping],
  );

  // Tracked on the window rather than the scroller: a drag that leaves the
  // pages — over a panel, or off the window — still has to finish where the
  // reader let go, not wherever it last crossed a page.
  useEffect(() => {
    if (drag === null) return;
    const onMove = (event: PointerEvent) => {
      setDrag((current) =>
        current === null
          ? null
          : { ...current, current: { x: event.clientX, y: event.clientY } },
      );
    };
    const onUp = (event: PointerEvent) => {
      const finished = dragRef.current;
      setDrag(null);
      if (!finished) return;
      const rect = normalizeDragRect(
        finished.start,
        { x: event.clientX, y: event.clientY },
        finished.pageRect,
      );
      // Too small to be a region: treated as a stray click, silently.
      if (rect) void createClipRef.current(finished.page, rect);
    };
    const onCancel = () => setDrag(null);

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
    // Only whether a drag is running matters here. Both the drag itself and
    // the cut it ends in are read from refs: `createClip` closes over the
    // notes and annotations hooks, whose results are new objects on every
    // render, so depending on it would re-register these listeners on every
    // pointer move.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drag === null]);

  // Escape backs out one step: the drag in progress, then the mode itself.
  useEffect(() => {
    if (!clipMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (dragRef.current) setDrag(null);
      else setClipMode(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [clipMode]);

  // A render still running when the reader closes the document has nowhere to
  // put its result.
  useEffect(() => () => clipAbortRef.current?.abort(), []);

  const toggleClipMode = useCallback(() => {
    setDrag(null);
    setClipError(null);
    setClipMode((on) => !on);
  }, []);

  return {
    clipMode,
    toggleClipMode,
    drag,
    clipping,
    clipError,
    beginClipDrag,
  };
}
