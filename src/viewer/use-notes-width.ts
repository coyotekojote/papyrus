import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import {
  clampNotesWidth,
  maxNotesWidthFor,
  notesWidthFromPointer,
  NOTES_PANEL_KEY_STEP,
  type NotesViewport,
} from "./notes-resize";

export interface UseNotesWidthOptions {
  /** The width stored in the app settings. */
  notesPanelWidth: number;
  /**
   * Notified once a drag (or an arrow key on the handle) has settled on a new
   * width, for the caller to persist — not for every frame of the drag.
   */
  onNotesPanelWidthChange?: (width: number) => void;
  /** Whether the compact layout (issue #11) is in force. */
  isCompact: boolean;
}

export interface UseNotesWidthResult {
  /** The panel, whose right edge a drag is measured from. */
  notesPanelRef: RefObject<HTMLElement | null>;
  /** The width the panel is drawn at, as the `--notes-width` property. */
  notesWidth: number;
  /** True while the edge is being dragged; the panel stops selecting text. */
  notesResizing: boolean;
  /**
   * What the handle reports: the width as the window allows rather than as
   * stored, and the widest it can be dragged to here. A width saved on a wider
   * window is capped by the CSS until the first drag re-clamps it, and the
   * handle should not claim a width the panel is not at (or a maximum it
   * cannot be dragged to).
   */
  shownNotesWidth: number;
  maxNotesWidth: number;
  /** The handle's `pointerdown`. */
  beginNotesResize: (event: ReactPointerEvent) => void;
  /** The handle's `pointermove`. */
  handleNotesResizeMove: (event: ReactPointerEvent) => void;
  /** The handle's `pointerup` and `pointercancel`. */
  endNotesResize: (event: ReactPointerEvent) => void;
  /** The handle's `keydown`. */
  handleNotesResizeKey: (event: ReactKeyboardEvent) => void;
}

/**
 * The notes panel's width (issue #76): dragging its inner edge, or moving it
 * with the arrow keys, and reporting the width it settles on.
 */
export function useNotesWidth({
  notesPanelWidth,
  onNotesPanelWidthChange,
  isCompact,
}: UseNotesWidthOptions): UseNotesWidthResult {
  /**
   * The width the panel is drawn at. Local while a drag is in flight — the
   * setting is only written once the reader lets go — and put back in step
   * with the stored width whenever that changes. The previously applied value
   * is kept in state and compared while rendering (React's "adjusting state
   * when a prop changes" pattern) rather than from an effect.
   */
  const [notesWidth, setNotesWidth] = useState(notesPanelWidth);
  const [notesResizing, setNotesResizing] = useState(false);
  const [appliedNotesWidth, setAppliedNotesWidth] = useState(notesPanelWidth);
  if (appliedNotesWidth !== notesPanelWidth) {
    setAppliedNotesWidth(notesPanelWidth);
    setNotesWidth(notesPanelWidth);
  }

  const notesPanelRef = useRef<HTMLElement>(null);
  /**
   * The resize in flight: which pointer owns it, and where the panel's right
   * edge was when it started. That edge is measured once because it cannot
   * move — the panel is anchored to it — and measuring it per move would read
   * a rect the drag itself is changing.
   */
  const notesResizeRef = useRef<{
    pointerId: number;
    panelRight: number;
  } | null>(null);
  /** The scheduled width update, so a move burst costs one render per frame. */
  const notesResizeFrameRef = useRef<number | null>(null);
  const notesPointerXRef = useRef(0);

  /**
   * The window a resize is measured against. Read at the moment it is needed
   * rather than kept in state: what the cap depends on is the window's own
   * width — which no state here tracks — and whether the compact layout is in
   * force, which decides *which* CSS guard the drag has to agree with (60vw
   * sharing the row with the pages, 90vw covering them).
   */
  const notesViewport = useCallback(
    (): NotesViewport => ({ width: window.innerWidth, isCompact }),
    [isCompact],
  );

  /**
   * Dragging the panel's inner edge.
   *
   * The pointer is captured by the handle, so the drag keeps arriving there
   * even once it has left the handle — over the pages, or off the window
   * entirely — and ends where the reader let go rather than wherever the
   * pointer last crossed something else.
   */
  const beginNotesResize = useCallback((event: ReactPointerEvent) => {
    const panel = notesPanelRef.current;
    if (!panel || notesResizeRef.current !== null) return;
    // Otherwise the drag selects the note's text along the way.
    event.preventDefault();
    // Optional because capture is what keeps the drag on the handle, not what
    // makes it work: an environment without it still resizes, it just loses
    // the drag if the pointer outruns the handle.
    event.currentTarget.setPointerCapture?.(event.pointerId);
    notesResizeRef.current = {
      pointerId: event.pointerId,
      panelRight: panel.getBoundingClientRect().right,
    };
    notesPointerXRef.current = event.clientX;
    setNotesResizing(true);
  }, []);

  const handleNotesResizeMove = useCallback(
    (event: ReactPointerEvent) => {
      const resize = notesResizeRef.current;
      if (!resize || resize.pointerId !== event.pointerId) return;
      notesPointerXRef.current = event.clientX;
      // One width per frame: each one re-lays out the pages (the fit zoom of
      // issue #68 follows the scroller's width), which is not worth doing at
      // whatever rate the pointer reports at. The position is read from the
      // ref inside the frame, so throttling costs staleness, not accuracy.
      if (notesResizeFrameRef.current !== null) return;
      notesResizeFrameRef.current = requestAnimationFrame(() => {
        notesResizeFrameRef.current = null;
        setNotesWidth(
          notesWidthFromPointer(
            notesPointerXRef.current,
            resize.panelRight,
            notesViewport(),
          ),
        );
      });
    },
    [notesViewport],
  );

  /**
   * Ends the drag and persists what it landed on — including on
   * `pointercancel`, where the panel keeps the width it had reached and the
   * setting would otherwise disagree with what is on screen.
   *
   * A release is measured from the event itself: that is where the reader let
   * go. A cancel is not — a cancelled pointer is allowed to report (0, 0),
   * which would read as a drag to the far left and store the panel at its
   * widest. The last position an actual move reported is what the panel is
   * already showing, so that is what the cancel keeps.
   */
  const endNotesResize = useCallback(
    (event: ReactPointerEvent) => {
      const resize = notesResizeRef.current;
      if (!resize || resize.pointerId !== event.pointerId) return;
      notesResizeRef.current = null;
      setNotesResizing(false);
      if (notesResizeFrameRef.current !== null) {
        cancelAnimationFrame(notesResizeFrameRef.current);
        notesResizeFrameRef.current = null;
      }
      const width = notesWidthFromPointer(
        event.type === "pointercancel"
          ? notesPointerXRef.current
          : event.clientX,
        resize.panelRight,
        notesViewport(),
      );
      setNotesWidth(width);
      onNotesPanelWidthChange?.(width);
    },
    [notesViewport, onNotesPanelWidthChange],
  );

  /**
   * The handle by keyboard: the panel is to the right of the pages, so left
   * widens it and right narrows it — the direction the edge itself moves. Each
   * press is a finished change, so it is saved like the end of a drag.
   */
  const handleNotesResizeKey = useCallback(
    (event: ReactKeyboardEvent) => {
      const step =
        event.key === "ArrowLeft"
          ? NOTES_PANEL_KEY_STEP
          : event.key === "ArrowRight"
            ? -NOTES_PANEL_KEY_STEP
            : 0;
      if (step === 0) return;
      // The panel already keeps arrow keys from turning pages; this also keeps
      // them from moving the note's caret behind the handle.
      event.preventDefault();
      const width = clampNotesWidth(notesWidth + step, notesViewport());
      if (width === notesWidth) return;
      setNotesWidth(width);
      onNotesPanelWidthChange?.(width);
    },
    [notesViewport, notesWidth, onNotesPanelWidthChange],
  );

  // A frame scheduled by a drag that ends with the document closing has
  // nothing left to resize.
  useEffect(
    () => () => {
      if (notesResizeFrameRef.current !== null) {
        cancelAnimationFrame(notesResizeFrameRef.current);
      }
    },
    [],
  );

  return {
    notesPanelRef,
    notesWidth,
    notesResizing,
    shownNotesWidth: clampNotesWidth(notesWidth, notesViewport()),
    maxNotesWidth: maxNotesWidthFor(notesViewport()),
    beginNotesResize,
    handleNotesResizeMove,
    endNotesResize,
    handleNotesResizeKey,
  };
}
