import { act, renderHook } from "@testing-library/react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useNotesWidth, type UseNotesWidthOptions } from "./use-notes-width";

/** Where the panel's right edge sits; a drag's width is measured from it. */
const PANEL_RIGHT = 1000;

let panel: HTMLElement;
/** Frames the hook has asked for and not had cancelled, by id. */
let frames: Map<number, FrameRequestCallback>;

beforeEach(() => {
  panel = document.createElement("aside");
  panel.getBoundingClientRect = () => ({ right: PANEL_RIGHT }) as DOMRect;

  frames = new Map();
  let nextFrame = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    nextFrame += 1;
    frames.set(nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    frames.delete(id);
  });
  // Wide enough that 60% of it (960px) is over the stored maximum of 720px,
  // so only the fixed 240–720px range applies unless a test narrows it.
  vi.stubGlobal("innerWidth", 1600);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderNotesWidth(overrides: Partial<UseNotesWidthOptions> = {}) {
  const options = {
    notesPanelWidth: 352,
    onNotesPanelWidthChange: vi.fn(),
    isCompact: false,
    ...overrides,
  };
  const hook = renderHook(
    (props: UseNotesWidthOptions) => useNotesWidth(props),
    { initialProps: options },
  );
  hook.result.current.notesPanelRef.current = panel;
  return { ...hook, options, onChange: options.onNotesPanelWidthChange };
}

type PointerType =
  "pointerdown" | "pointermove" | "pointerup" | "pointercancel";

/** A pointer event on the handle as React hands it to the hook. */
function pointer(
  type: PointerType,
  clientX: number,
  { pointerId = 1, capture = true } = {},
) {
  const preventDefault = vi.fn();
  const setPointerCapture = vi.fn();
  const event = {
    type,
    pointerId,
    clientX,
    preventDefault,
    currentTarget: capture ? { setPointerCapture } : {},
  } as unknown as ReactPointerEvent;
  return { event, preventDefault, setPointerCapture };
}

function key(name: string) {
  const preventDefault = vi.fn();
  const event = { key: name, preventDefault } as unknown as ReactKeyboardEvent;
  return { event, preventDefault };
}

/** Runs every frame the hook has scheduled and not cancelled. */
function runFrames() {
  const due = [...frames.values()];
  frames.clear();
  act(() => {
    for (const callback of due) callback(0);
  });
}

type Hook = ReturnType<typeof renderNotesWidth>["result"];

/** Presses the handle at `from` and lets go at `to`, one pointer, no moves. */
function drag(result: Hook, from: number, to: number) {
  act(() =>
    result.current.beginNotesResize(pointer("pointerdown", from).event),
  );
  act(() => result.current.endNotesResize(pointer("pointerup", to).event));
}

describe("useNotesWidth", () => {
  describe("the width it starts at", () => {
    it("draws and reports the stored width", () => {
      const { result } = renderNotesWidth({ notesPanelWidth: 352 });

      expect(result.current.notesWidth).toBe(352);
      expect(result.current.shownNotesWidth).toBe(352);
      expect(result.current.maxNotesWidth).toBe(720);
      expect(result.current.notesResizing).toBe(false);
    });

    it("reports a width stored on a wider window as 60% of this one, but still draws it as stored", () => {
      vi.stubGlobal("innerWidth", 1000);
      const { result } = renderNotesWidth({ notesPanelWidth: 700 });

      expect(result.current.notesWidth).toBe(700);
      expect(result.current.shownNotesWidth).toBe(600);
      expect(result.current.maxNotesWidth).toBe(600);
    });

    it("allows 90% of a compact window, where the panel covers the pages", () => {
      vi.stubGlobal("innerWidth", 600);

      expect(
        renderNotesWidth({ isCompact: true }).result.current.maxNotesWidth,
      ).toBe(540);
      expect(
        renderNotesWidth({ isCompact: false }).result.current.maxNotesWidth,
      ).toBe(360);
    });

    it("never caps below 240px, however narrow the window", () => {
      vi.stubGlobal("innerWidth", 300);
      const { result } = renderNotesWidth({ notesPanelWidth: 300 });

      expect(result.current.maxNotesWidth).toBe(240);
      expect(result.current.shownNotesWidth).toBe(240);
    });

    it("leaves only the fixed range for a window it cannot measure", () => {
      vi.stubGlobal("innerWidth", 0);
      const { result } = renderNotesWidth({ notesPanelWidth: 700 });

      expect(result.current.maxNotesWidth).toBe(720);
      expect(result.current.shownNotesWidth).toBe(700);
    });
  });

  describe("the stored width changing", () => {
    it("redraws at the new stored width", () => {
      const { result, rerender, options } = renderNotesWidth({
        notesPanelWidth: 500,
      });

      rerender({ ...options, notesPanelWidth: 400 });

      expect(result.current.notesWidth).toBe(400);
    });

    it("keeps a dragged width across renders until the stored width itself changes", () => {
      const { result, rerender, options } = renderNotesWidth({
        notesPanelWidth: 352,
      });
      act(() =>
        result.current.beginNotesResize(pointer("pointerdown", 648).event),
      );
      act(() =>
        result.current.handleNotesResizeMove(pointer("pointermove", 580).event),
      );
      runFrames();

      rerender({ ...options });
      expect(result.current.notesWidth).toBe(420);

      rerender({ ...options, notesPanelWidth: 500 });
      expect(result.current.notesWidth).toBe(500);
    });
  });

  describe("dragging the edge", () => {
    it("resizes to where the drag is released and reports that once", () => {
      const { result, onChange } = renderNotesWidth();

      act(() =>
        result.current.beginNotesResize(pointer("pointerdown", 648).event),
      );
      act(() =>
        result.current.handleNotesResizeMove(pointer("pointermove", 600).event),
      );
      expect(onChange).not.toHaveBeenCalled();
      act(() => result.current.endNotesResize(pointer("pointerup", 550).event));

      expect(result.current.notesWidth).toBe(450);
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledWith(450);
    });

    it("is resizing from the press until the release", () => {
      const { result } = renderNotesWidth();

      act(() =>
        result.current.beginNotesResize(pointer("pointerdown", 648).event),
      );
      expect(result.current.notesResizing).toBe(true);

      act(() => result.current.endNotesResize(pointer("pointerup", 600).event));
      expect(result.current.notesResizing).toBe(false);
    });

    it("captures the pointer on the handle and keeps the press from selecting text", () => {
      const { result } = renderNotesWidth();
      const down = pointer("pointerdown", 648, { pointerId: 7 });

      act(() => result.current.beginNotesResize(down.event));

      expect(down.setPointerCapture).toHaveBeenCalledWith(7);
      expect(down.preventDefault).toHaveBeenCalledTimes(1);
    });

    it("still resizes where pointer capture is not available", () => {
      const { result, onChange } = renderNotesWidth();

      act(() =>
        result.current.beginNotesResize(
          pointer("pointerdown", 648, { capture: false }).event,
        ),
      );
      act(() => result.current.endNotesResize(pointer("pointerup", 500).event));

      expect(onChange).toHaveBeenCalledWith(500);
    });

    it("draws one width per frame, from the latest pointer position", () => {
      const { result, onChange } = renderNotesWidth();
      act(() =>
        result.current.beginNotesResize(pointer("pointerdown", 648).event),
      );

      act(() =>
        result.current.handleNotesResizeMove(pointer("pointermove", 620).event),
      );
      act(() =>
        result.current.handleNotesResizeMove(pointer("pointermove", 580).event),
      );
      expect(frames.size).toBe(1);
      expect(result.current.notesWidth).toBe(352);

      runFrames();

      expect(result.current.notesWidth).toBe(420);
      expect(onChange).not.toHaveBeenCalled();
    });

    it("drops a frame still pending at the release, so it cannot overwrite the released width", () => {
      const { result } = renderNotesWidth();
      act(() =>
        result.current.beginNotesResize(pointer("pointerdown", 648).event),
      );
      act(() =>
        result.current.handleNotesResizeMove(pointer("pointermove", 600).event),
      );

      act(() => result.current.endNotesResize(pointer("pointerup", 550).event));
      runFrames();

      expect(result.current.notesWidth).toBe(450);
    });

    it.each([
      { releasedAt: 760, width: 240 },
      { releasedAt: 761, width: 240 },
      { releasedAt: 759, width: 241 },
      { releasedAt: 1200, width: 240 },
      { releasedAt: 280, width: 720 },
      { releasedAt: 279, width: 720 },
      { releasedAt: 281, width: 719 },
      { releasedAt: -50, width: 720 },
    ])(
      "stores $width px for a release at x=$releasedAt (edge at 1000)",
      ({ releasedAt, width }) => {
        const { result, onChange } = renderNotesWidth();

        drag(result, 648, releasedAt);

        expect(result.current.notesWidth).toBe(width);
        expect(onChange).toHaveBeenCalledWith(width);
      },
    );

    it("stops at 60% of the window when that is under 720px", () => {
      vi.stubGlobal("innerWidth", 1000);
      const { result, onChange } = renderNotesWidth();

      drag(result, 648, 0);

      expect(result.current.notesWidth).toBe(600);
      expect(onChange).toHaveBeenCalledWith(600);
    });

    it("keeps the width the last move reached when the drag is cancelled", () => {
      const { result, onChange } = renderNotesWidth();
      act(() =>
        result.current.beginNotesResize(pointer("pointerdown", 648).event),
      );
      act(() =>
        result.current.handleNotesResizeMove(pointer("pointermove", 600).event),
      );

      // A cancelled pointer may come back at (0, 0).
      act(() =>
        result.current.endNotesResize(pointer("pointercancel", 0).event),
      );

      expect(result.current.notesWidth).toBe(400);
      expect(result.current.notesResizing).toBe(false);
      expect(onChange).toHaveBeenCalledWith(400);
    });

    it("keeps the width at the press when the drag is cancelled before it moves", () => {
      const { result, onChange } = renderNotesWidth();
      act(() =>
        result.current.beginNotesResize(pointer("pointerdown", 648).event),
      );

      act(() =>
        result.current.endNotesResize(pointer("pointercancel", 0).event),
      );

      expect(result.current.notesWidth).toBe(352);
      expect(onChange).toHaveBeenCalledWith(352);
    });

    it("ignores the moves and release of a pointer that did not start the drag", () => {
      const { result, onChange } = renderNotesWidth();
      act(() =>
        result.current.beginNotesResize(pointer("pointerdown", 648).event),
      );

      act(() =>
        result.current.handleNotesResizeMove(
          pointer("pointermove", 400, { pointerId: 2 }).event,
        ),
      );
      act(() =>
        result.current.endNotesResize(
          pointer("pointerup", 400, { pointerId: 2 }).event,
        ),
      );

      expect(frames.size).toBe(0);
      expect(result.current.notesWidth).toBe(352);
      expect(result.current.notesResizing).toBe(true);
      expect(onChange).not.toHaveBeenCalled();

      act(() => result.current.endNotesResize(pointer("pointerup", 550).event));
      expect(onChange).toHaveBeenCalledWith(450);
    });

    it("ignores a second press while a drag is running", () => {
      const { result, onChange } = renderNotesWidth();
      act(() =>
        result.current.beginNotesResize(pointer("pointerdown", 648).event),
      );
      const second = pointer("pointerdown", 500, { pointerId: 2 });

      act(() => result.current.beginNotesResize(second.event));

      expect(second.preventDefault).not.toHaveBeenCalled();
      expect(second.setPointerCapture).not.toHaveBeenCalled();
      act(() => result.current.endNotesResize(pointer("pointerup", 550).event));
      expect(onChange).toHaveBeenCalledWith(450);
    });

    it("ignores a press before the panel is mounted", () => {
      const { result, onChange } = renderNotesWidth();
      result.current.notesPanelRef.current = null;
      const down = pointer("pointerdown", 648);

      act(() => result.current.beginNotesResize(down.event));
      act(() => result.current.endNotesResize(pointer("pointerup", 550).event));

      expect(down.preventDefault).not.toHaveBeenCalled();
      expect(result.current.notesResizing).toBe(false);
      expect(onChange).not.toHaveBeenCalled();
    });

    it("ignores moves and releases when no drag is running", () => {
      const { result, onChange } = renderNotesWidth();

      act(() =>
        result.current.handleNotesResizeMove(pointer("pointermove", 500).event),
      );
      act(() => result.current.endNotesResize(pointer("pointerup", 500).event));

      expect(frames.size).toBe(0);
      expect(result.current.notesWidth).toBe(352);
      expect(onChange).not.toHaveBeenCalled();
    });

    it("resizes without a caller to report to", () => {
      const { result } = renderNotesWidth({
        onNotesPanelWidthChange: undefined,
      });

      drag(result, 648, 500);

      expect(result.current.notesWidth).toBe(500);
    });

    it("drops a pending frame when unmounted", () => {
      const { result, unmount } = renderNotesWidth();
      act(() =>
        result.current.beginNotesResize(pointer("pointerdown", 648).event),
      );
      act(() =>
        result.current.handleNotesResizeMove(pointer("pointermove", 600).event),
      );
      expect(frames.size).toBe(1);

      unmount();

      expect(frames.size).toBe(0);
    });
  });

  describe("the arrow keys", () => {
    it("widens by 16px on ← and narrows by 16px on →, saving each press", () => {
      const { result, onChange } = renderNotesWidth({ notesPanelWidth: 352 });

      act(() => result.current.handleNotesResizeKey(key("ArrowLeft").event));
      expect(result.current.notesWidth).toBe(368);
      expect(onChange).toHaveBeenLastCalledWith(368);

      act(() => result.current.handleNotesResizeKey(key("ArrowRight").event));
      act(() => result.current.handleNotesResizeKey(key("ArrowRight").event));
      expect(result.current.notesWidth).toBe(336);
      expect(onChange).toHaveBeenLastCalledWith(336);
      expect(onChange).toHaveBeenCalledTimes(3);
    });

    it("keeps an arrow key from moving the note's caret", () => {
      const { result } = renderNotesWidth();
      const press = key("ArrowLeft");

      act(() => result.current.handleNotesResizeKey(press.event));

      expect(press.preventDefault).toHaveBeenCalledTimes(1);
    });

    it.each(["ArrowUp", "ArrowDown", "Enter", "a"])(
      "leaves the width and the key alone for %s",
      (name) => {
        const { result, onChange } = renderNotesWidth();
        const press = key(name);

        act(() => result.current.handleNotesResizeKey(press.event));

        expect(result.current.notesWidth).toBe(352);
        expect(press.preventDefault).not.toHaveBeenCalled();
        expect(onChange).not.toHaveBeenCalled();
      },
    );

    it.each([
      { stored: 250, keyName: "ArrowRight", width: 240 },
      { stored: 710, keyName: "ArrowLeft", width: 720 },
    ])(
      "stops a step from $stored px at $width px",
      ({ stored, keyName, width }) => {
        const { result, onChange } = renderNotesWidth({
          notesPanelWidth: stored,
        });

        act(() => result.current.handleNotesResizeKey(key(keyName).event));

        expect(result.current.notesWidth).toBe(width);
        expect(onChange).toHaveBeenCalledWith(width);
      },
    );

    it.each([
      { stored: 240, keyName: "ArrowRight" },
      { stored: 720, keyName: "ArrowLeft" },
    ])(
      "saves nothing for $keyName at $stored px, where the width cannot move",
      ({ stored, keyName }) => {
        const { result, onChange } = renderNotesWidth({
          notesPanelWidth: stored,
        });

        act(() => result.current.handleNotesResizeKey(key(keyName).event));

        expect(result.current.notesWidth).toBe(stored);
        expect(onChange).not.toHaveBeenCalled();
      },
    );

    it("brings a width stored on a wider window within this one on the first press", () => {
      vi.stubGlobal("innerWidth", 1000);
      const { result, onChange } = renderNotesWidth({ notesPanelWidth: 700 });

      act(() => result.current.handleNotesResizeKey(key("ArrowRight").event));

      expect(result.current.notesWidth).toBe(600);
      expect(onChange).toHaveBeenCalledWith(600);
    });
  });
});
