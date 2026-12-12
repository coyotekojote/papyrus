import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EXTERNAL_CHANGE_POLL_MS,
  SidecarConflictError,
  loadNotes,
  saveNotes,
  sidecarStatus,
  type Highlight,
  type LoadedNotes,
} from "../files/sidecar";
import { SAVE_DEBOUNCE_MS, useNotes } from "./use-notes";

vi.mock("../files/sidecar", async (importActual) => {
  const actual = await importActual<typeof import("../files/sidecar")>();
  return {
    ...actual,
    loadNotes: vi.fn(),
    saveNotes: vi.fn(),
    sidecarStatus: vi.fn(),
  };
});

const PATH = "/papers/paper.pdf";

function highlight(overrides: Partial<Highlight> = {}): Highlight {
  return {
    id: "h1",
    page: 12,
    rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.02 }],
    color: "yellow",
    text: "抜き出した本文",
    createdAt: "2026-08-01T00:00:00.000Z",
    ...overrides,
  };
}

/**
 * Settles the promise chains the hook queues. `waitFor` polls on timers, which
 * these tests have faked to drive the debounce, so it is not usable here.
 */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
}

/** Renders the hook and lets the initial load settle. */
async function mountLoaded(content = "", modifiedAtMs: number | null = 111) {
  vi.mocked(loadNotes).mockResolvedValue({ content, modifiedAtMs });
  const view = renderHook(() => useNotes(PATH));
  await settle();
  expect(view.result.current.loaded).toBe(true);
  return view;
}

/** Lets the debounce elapse and the queued save run to completion. */
async function runDebouncedSave() {
  act(() => vi.advanceTimersByTime(SAVE_DEBOUNCE_MS));
  await settle();
}

/** Another writer replaces notes.md; both the status check and a read see it. */
function diskChangedTo(content: string, modifiedAtMs: number) {
  vi.mocked(sidecarStatus).mockResolvedValue({
    notesModifiedAtMs: modifiedAtMs,
    annotationsModifiedAtMs: null,
  });
  vi.mocked(loadNotes).mockResolvedValue({ content, modifiedAtMs });
}

/** Lets one external-change check come due and run to completion. */
async function runExternalCheck() {
  act(() => vi.advanceTimersByTime(EXTERNAL_CHANGE_POLL_MS));
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(loadNotes).mockReset();
  vi.mocked(saveNotes).mockReset();
  vi.mocked(sidecarStatus).mockReset();
  vi.mocked(loadNotes).mockResolvedValue({ content: "", modifiedAtMs: null });
  vi.mocked(saveNotes).mockResolvedValue(222);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useNotes", () => {
  it("loads notes.md on mount", async () => {
    const { result } = await mountLoaded("# メモ");

    expect(result.current.content).toBe("# メモ");
    expect(result.current.status).toBe("saved");
    expect(loadNotes).toHaveBeenCalledWith(PATH);
  });

  it("surfaces a load failure and stays unloaded", async () => {
    vi.mocked(loadNotes).mockRejectedValue(new Error("読めません"));

    const { result } = renderHook(() => useNotes(PATH));
    await settle();

    expect(result.current.error).toBe("読めません");
    expect(result.current.loaded).toBe(false);
    expect(result.current.status).toBe("error");
  });

  it("ignores edits made before the load finishes", async () => {
    let resolveLoad: (value: { content: string; modifiedAtMs: null }) => void;
    vi.mocked(loadNotes).mockReturnValue(
      new Promise((resolve) => {
        resolveLoad = resolve;
      }),
    );

    const { result } = renderHook(() => useNotes(PATH));
    act(() => result.current.setContent("早すぎる編集"));

    expect(result.current.content).toBe("");
    await act(async () => {
      resolveLoad({ content: "ディスクの内容", modifiedAtMs: null });
    });
    await runDebouncedSave();

    expect(result.current.content).toBe("ディスクの内容");
    expect(saveNotes).not.toHaveBeenCalled();
  });

  it("waits for the typing to pause before saving", async () => {
    const { result } = await mountLoaded("", 111);

    act(() => result.current.setContent("あ"));
    expect(result.current.status).toBe("unsaved");

    act(() => vi.advanceTimersByTime(SAVE_DEBOUNCE_MS - 1));
    expect(saveNotes).not.toHaveBeenCalled();

    await runDebouncedSave();
    expect(saveNotes).toHaveBeenCalledWith(PATH, "あ", 111);
    expect(result.current.status).toBe("saved");
  });

  it("coalesces a burst of keystrokes into one save", async () => {
    const { result } = await mountLoaded();

    act(() => result.current.setContent("あ"));
    act(() => vi.advanceTimersByTime(SAVE_DEBOUNCE_MS - 1));
    act(() => result.current.setContent("あい"));
    act(() => vi.advanceTimersByTime(SAVE_DEBOUNCE_MS - 1));
    act(() => result.current.setContent("あいう"));
    await runDebouncedSave();

    expect(saveNotes).toHaveBeenCalledTimes(1);
    expect(saveNotes).toHaveBeenCalledWith(PATH, "あいう", 111);
  });

  it("passes the mtime of the previous save to the next one", async () => {
    const { result } = await mountLoaded("", 111);
    vi.mocked(saveNotes).mockResolvedValue(222);

    act(() => result.current.setContent("一回目"));
    await runDebouncedSave();
    act(() => result.current.setContent("二回目"));
    await runDebouncedSave();

    expect(vi.mocked(saveNotes).mock.calls).toEqual([
      [PATH, "一回目", 111],
      [PATH, "二回目", 222],
    ]);
  });

  it("surfaces a save failure", async () => {
    const { result } = await mountLoaded();
    vi.mocked(saveNotes).mockRejectedValue(new Error("書けません"));

    act(() => result.current.setContent("あ"));
    await runDebouncedSave();

    expect(result.current.status).toBe("error");
    expect(result.current.error).toBe("書けません");
  });

  it("re-saves with the fresh mtime when only the mtime moved", async () => {
    const { result } = await mountLoaded("元の内容", 111);
    vi.mocked(saveNotes)
      .mockRejectedValueOnce(new SidecarConflictError("notes.md"))
      .mockResolvedValue(333);
    // iCloud touched the file without changing what it says.
    vi.mocked(loadNotes).mockResolvedValue({
      content: "元の内容",
      modifiedAtMs: 222,
    });

    act(() => result.current.setContent("元の内容 + 追記"));
    await runDebouncedSave();

    expect(vi.mocked(saveNotes).mock.calls).toEqual([
      [PATH, "元の内容 + 追記", 111],
      [PATH, "元の内容 + 追記", 222],
    ]);
    expect(result.current.status).toBe("saved");
    expect(result.current.conflict).toBeNull();
  });

  it("stops autosaving and asks the reader when the note changed elsewhere", async () => {
    const { result } = await mountLoaded("元の内容", 111);
    vi.mocked(saveNotes).mockRejectedValue(
      new SidecarConflictError("notes.md"),
    );
    vi.mocked(loadNotes).mockResolvedValue({
      content: "別の端末で書かれた内容",
      modifiedAtMs: 222,
    });

    act(() => result.current.setContent("こちらの内容"));
    await runDebouncedSave();

    expect(result.current.status).toBe("conflict");
    expect(result.current.conflict).toBe("別の端末で書かれた内容");
    // Neither version has been overwritten.
    expect(saveNotes).toHaveBeenCalledTimes(1);
    expect(result.current.content).toBe("こちらの内容");

    // Further edits are refused until the reader chooses.
    act(() => result.current.setContent("もっと書く"));
    await runDebouncedSave();
    expect(result.current.content).toBe("こちらの内容");
    expect(saveNotes).toHaveBeenCalledTimes(1);
  });

  it("keepLocal writes the editor's text over the file", async () => {
    const { result } = await mountLoaded("元の内容", 111);
    vi.mocked(saveNotes).mockRejectedValueOnce(
      new SidecarConflictError("notes.md"),
    );
    vi.mocked(loadNotes).mockResolvedValue({
      content: "別の端末で書かれた内容",
      modifiedAtMs: 222,
    });

    act(() => result.current.setContent("こちらの内容"));
    await runDebouncedSave();
    vi.mocked(saveNotes).mockResolvedValue(444);
    act(() => result.current.keepLocal());
    await runDebouncedSave();

    expect(result.current.conflict).toBeNull();
    expect(result.current.content).toBe("こちらの内容");
    // Retried against the file's current mtime, so the write goes through.
    expect(saveNotes).toHaveBeenLastCalledWith(PATH, "こちらの内容", 222);
    expect(result.current.status).toBe("saved");
  });

  it("takeDisk adopts the file's text and saves nothing", async () => {
    const { result } = await mountLoaded("元の内容", 111);
    vi.mocked(saveNotes).mockRejectedValue(
      new SidecarConflictError("notes.md"),
    );
    vi.mocked(loadNotes).mockResolvedValue({
      content: "別の端末で書かれた内容",
      modifiedAtMs: 222,
    });

    act(() => result.current.setContent("こちらの内容"));
    await runDebouncedSave();
    act(() => result.current.takeDisk());
    await runDebouncedSave();

    expect(result.current.content).toBe("別の端末で書かれた内容");
    expect(result.current.conflict).toBeNull();
    expect(result.current.status).toBe("saved");
    expect(saveNotes).toHaveBeenCalledTimes(1);
  });

  it("appends a highlight as a quote with its page number", async () => {
    const { result } = await mountLoaded("既存のメモ", 111);

    act(() => result.current.insertQuote(highlight()));

    expect(result.current.content).toBe(
      "既存のメモ\n\n> 抜き出した本文\n>\n> — p.12\n",
    );
    await runDebouncedSave();
    expect(saveNotes).toHaveBeenCalledWith(PATH, result.current.content, 111);
  });

  it("writes what was typed in the last debounce window when the document closes", async () => {
    const { result, unmount } = await mountLoaded("", 111);

    act(() => result.current.setContent("閉じる直前の一文"));
    unmount();
    await settle();

    expect(saveNotes).toHaveBeenCalledWith(PATH, "閉じる直前の一文", 111);
  });

  describe("initializeContent", () => {
    it("fills an empty note without scheduling a save", async () => {
      const { result } = await mountLoaded("", 111);

      act(() => result.current.initializeContent("# 見出し\n"));

      expect(result.current.content).toBe("# 見出し\n");
      expect(result.current.status).toBe("saved");
      await runDebouncedSave();
      expect(saveNotes).not.toHaveBeenCalled();
    });

    it("does not overwrite a note that already has content", async () => {
      const { result } = await mountLoaded("既存のメモ", 111);

      act(() => result.current.initializeContent("# 見出し\n"));

      expect(result.current.content).toBe("既存のメモ");
      await runDebouncedSave();
      expect(saveNotes).not.toHaveBeenCalled();
    });

    it("treats a whitespace-only note as empty and replaces it", async () => {
      const { result } = await mountLoaded(" \n\t", 111);

      act(() => result.current.initializeContent("# 見出し\n"));

      expect(result.current.content).toBe("# 見出し\n");
      await runDebouncedSave();
      expect(saveNotes).not.toHaveBeenCalled();
    });

    it("is ignored before the initial load finishes", async () => {
      let resolveLoad: (value: { content: string; modifiedAtMs: null }) => void;
      vi.mocked(loadNotes).mockReturnValue(
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
      );

      const { result } = renderHook(() => useNotes(PATH));
      act(() => result.current.initializeContent("# 見出し\n"));

      expect(result.current.content).toBe("");
      await act(async () => {
        resolveLoad({ content: "", modifiedAtMs: null });
      });

      // The load itself must not have been clobbered by the earlier call.
      expect(result.current.content).toBe("");
    });

    it("is ignored while a conflict is open", async () => {
      const { result } = await mountLoaded("元の内容", 111);
      vi.mocked(saveNotes).mockRejectedValue(
        new SidecarConflictError("notes.md"),
      );
      vi.mocked(loadNotes).mockResolvedValue({
        content: "別の端末で書かれた内容",
        modifiedAtMs: 222,
      });
      act(() => result.current.setContent(""));
      await runDebouncedSave();
      expect(result.current.status).toBe("conflict");

      act(() => result.current.initializeContent("# 見出し\n"));

      expect(result.current.content).toBe("");
      expect(result.current.status).toBe("conflict");
    });

    it("lets a normal edit save afterwards", async () => {
      const { result } = await mountLoaded("", 111);

      act(() => result.current.initializeContent("# 見出し\n"));
      act(() => result.current.setContent("# 見出し\n本文"));
      await runDebouncedSave();

      expect(saveNotes).toHaveBeenCalledWith(PATH, "# 見出し\n本文", 111);
    });
  });

  it("reloads when the reader opens another document", async () => {
    vi.mocked(loadNotes).mockResolvedValue({
      content: "一冊目",
      modifiedAtMs: 111,
    });
    const { result, rerender } = renderHook(({ path }) => useNotes(path), {
      initialProps: { path: PATH },
    });
    await settle();
    expect(result.current.content).toBe("一冊目");

    vi.mocked(loadNotes).mockResolvedValue({
      content: "二冊目",
      modifiedAtMs: 999,
    });
    rerender({ path: "/papers/other.pdf" });
    await settle();

    expect(result.current.content).toBe("二冊目");
    expect(loadNotes).toHaveBeenLastCalledWith("/papers/other.pdf");
  });

  it("clears the previous document's note when the path changes", async () => {
    vi.mocked(loadNotes).mockResolvedValue({
      content: "一冊目",
      modifiedAtMs: 111,
    });
    const { result, rerender } = renderHook(({ path }) => useNotes(path), {
      initialProps: { path: PATH },
    });
    await settle();
    expect(result.current.content).toBe("一冊目");

    // Never resolves, so the assertions below land while the second document
    // is still loading — the first one's text must already be gone by then.
    vi.mocked(loadNotes).mockReturnValue(new Promise(() => {}));
    rerender({ path: "/papers/other.pdf" });

    expect(result.current.content).toBe("");
    expect(result.current.loaded).toBe(false);
    expect(result.current.status).toBe("loading");
  });

  it("ignores a load that resolves after the path changed", async () => {
    let resolveFirst!: (value: {
      content: string;
      modifiedAtMs: number | null;
    }) => void;
    vi.mocked(loadNotes).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFirst = resolve;
      }),
    );

    const { result, rerender } = renderHook(({ path }) => useNotes(path), {
      initialProps: { path: PATH },
    });

    vi.mocked(loadNotes).mockResolvedValue({
      content: "二冊目",
      modifiedAtMs: 999,
    });
    rerender({ path: "/papers/other.pdf" });
    await settle();
    expect(result.current.content).toBe("二冊目");

    // The first document's read finally comes back, long after the reader
    // moved on. It belongs to a note that is no longer open.
    await act(async () => {
      resolveFirst({ content: "一冊目", modifiedAtMs: 111 });
    });

    expect(result.current.content).toBe("二冊目");
    expect(result.current.status).toBe("saved");
  });

  describe("changes made elsewhere (#119)", () => {
    it("shows a note another device rewrote while the reader was only reading", async () => {
      const { result } = await mountLoaded("元の内容", 111);
      diskChangedTo("別の端末で書かれた内容", 222);

      act(() => vi.advanceTimersByTime(EXTERNAL_CHANGE_POLL_MS - 1));
      await settle();
      expect(result.current.content).toBe("元の内容");

      act(() => vi.advanceTimersByTime(1));
      await settle();
      expect(result.current.content).toBe("別の端末で書かれた内容");
      expect(result.current.status).toBe("saved");
      expect(result.current.conflict).toBeNull();
      expect(saveNotes).not.toHaveBeenCalled();
    });

    it("keeps checking, and saves the next edit on top of what it picked up", async () => {
      const { result } = await mountLoaded("元の内容", 111);
      diskChangedTo("一回目の変更", 222);
      await runExternalCheck();
      diskChangedTo("二回目の変更", 333);
      await runExternalCheck();
      expect(result.current.content).toBe("二回目の変更");

      act(() => result.current.setContent("二回目の変更\n追記"));
      await runDebouncedSave();

      expect(saveNotes).toHaveBeenCalledWith(PATH, "二回目の変更\n追記", 333);
      expect(result.current.status).toBe("saved");
    });

    it("leaves the note alone while the file's mtime has not moved", async () => {
      const { result } = await mountLoaded("元の内容", 111);
      vi.mocked(sidecarStatus).mockResolvedValue({
        notesModifiedAtMs: 111,
        annotationsModifiedAtMs: null,
      });
      vi.mocked(loadNotes).mockResolvedValue({
        content: "読まれないはずの内容",
        modifiedAtMs: 111,
      });

      await runExternalCheck();

      expect(result.current.content).toBe("元の内容");
    });

    it("does not overwrite unsaved typing; the save that follows asks the reader", async () => {
      const { result } = await mountLoaded("元の内容", 111);
      const typedAt = EXTERNAL_CHANGE_POLL_MS - SAVE_DEBOUNCE_MS / 2;
      act(() => vi.advanceTimersByTime(typedAt));
      act(() => result.current.setContent("こちらの入力"));
      diskChangedTo("別の端末で書かれた内容", 222);
      vi.mocked(saveNotes).mockRejectedValue(
        new SidecarConflictError("notes.md"),
      );

      // The check comes due while the typing is still waiting to be saved.
      act(() => vi.advanceTimersByTime(SAVE_DEBOUNCE_MS / 2));
      await settle();
      expect(result.current.content).toBe("こちらの入力");
      expect(result.current.status).toBe("unsaved");

      act(() => vi.advanceTimersByTime(SAVE_DEBOUNCE_MS / 2));
      await settle();
      expect(result.current.status).toBe("conflict");
      expect(result.current.conflict).toBe("別の端末で書かれた内容");
      expect(result.current.content).toBe("こちらの入力");
    });

    it("does not overwrite text typed while the changed note was being read", async () => {
      const { result } = await mountLoaded("元の内容", 111);
      vi.mocked(sidecarStatus).mockResolvedValue({
        notesModifiedAtMs: 222,
        annotationsModifiedAtMs: null,
      });
      let finishRead!: (value: LoadedNotes) => void;
      vi.mocked(loadNotes).mockReturnValueOnce(
        new Promise((resolve) => {
          finishRead = resolve;
        }),
      );

      await runExternalCheck();
      act(() => result.current.setContent("読み込み中の入力"));
      await act(async () =>
        finishRead({ content: "別の端末で書かれた内容", modifiedAtMs: 222 }),
      );
      expect(result.current.content).toBe("読み込み中の入力");

      diskChangedTo("別の端末で書かれた内容", 222);
      vi.mocked(saveNotes).mockRejectedValue(
        new SidecarConflictError("notes.md"),
      );
      await runDebouncedSave();
      expect(result.current.status).toBe("conflict");
      expect(result.current.conflict).toBe("別の端末で書かれた内容");
      expect(result.current.content).toBe("読み込み中の入力");
    });

    it("does not touch the editor while the reader is choosing a version", async () => {
      const { result } = await mountLoaded("元の内容", 111);
      vi.mocked(saveNotes).mockRejectedValue(
        new SidecarConflictError("notes.md"),
      );
      // The other device happened to write exactly what the reader typed.
      vi.mocked(loadNotes).mockResolvedValue({
        content: "同じ内容",
        modifiedAtMs: 222,
      });
      act(() => result.current.setContent("同じ内容"));
      await runDebouncedSave();
      expect(result.current.status).toBe("conflict");

      diskChangedTo("さらに別の内容", 333);
      await runExternalCheck();

      expect(result.current.content).toBe("同じ内容");
      expect(result.current.status).toBe("conflict");
      expect(result.current.conflict).toBe("同じ内容");
    });

    it("shows nothing when a check fails, and the next one still picks the change up", async () => {
      const { result } = await mountLoaded("元の内容", 111);
      vi.mocked(sidecarStatus).mockRejectedValueOnce(
        new Error("確認できません"),
      );
      diskChangedTo("別の端末で書かれた内容", 222);

      await runExternalCheck();
      expect(result.current.content).toBe("元の内容");
      expect(result.current.status).toBe("saved");
      expect(result.current.error).toBeNull();

      await runExternalCheck();
      expect(result.current.content).toBe("別の端末で書かれた内容");
    });

    it("keeps the note and keeps saving when reading the changed file fails", async () => {
      const { result } = await mountLoaded("元の内容", 111);
      vi.mocked(sidecarStatus).mockResolvedValue({
        notesModifiedAtMs: 222,
        annotationsModifiedAtMs: null,
      });
      vi.mocked(loadNotes).mockRejectedValueOnce(new Error("読めません"));

      await runExternalCheck();
      expect(result.current.content).toBe("元の内容");
      expect(result.current.error).toBeNull();

      act(() => result.current.setContent("元の内容\n追記"));
      await runDebouncedSave();
      expect(saveNotes).toHaveBeenCalledWith(PATH, "元の内容\n追記", 111);
    });

    it("leaves a note whose first load failed as it is", async () => {
      vi.mocked(loadNotes).mockRejectedValueOnce(new Error("読めません"));
      const { result } = renderHook(() => useNotes(PATH));
      await settle();
      diskChangedTo("別の端末で書かれた内容", 222);

      await runExternalCheck();

      expect(result.current.loaded).toBe(false);
      expect(result.current.content).toBe("");
      expect(result.current.status).toBe("error");
      expect(result.current.error).toBe("読めません");
    });

    it("stops checking once the document is closed", async () => {
      const { unmount } = await mountLoaded("元の内容", 111);
      diskChangedTo("別の端末で書かれた内容", 222);

      unmount();
      act(() => vi.advanceTimersByTime(EXTERNAL_CHANGE_POLL_MS * 2));
      await settle();

      expect(sidecarStatus).not.toHaveBeenCalled();
    });
  });

  describe("saving across conflicts and closing (#124)", () => {
    const OTHER = "/papers/other.pdf";

    /** Lets every queued save, re-read and retry run to completion. */
    async function drain() {
      for (let i = 0; i < 10; i += 1) await settle();
    }

    /** A save that stays in flight until the test settles it. */
    function heldSave() {
      let resolve!: (modifiedAtMs: number) => void;
      let reject!: (cause: unknown) => void;
      vi.mocked(saveNotes).mockReturnValueOnce(
        new Promise<number>((res, rej) => {
          resolve = res;
          reject = rej;
        }),
      );
      return { resolve, reject };
    }

    function conflict() {
      return new SidecarConflictError("notes.md");
    }

    it("gives up after three conflicts in a row, without reading the file a third time", async () => {
      const { result } = await mountLoaded("元の内容", 111);
      vi.mocked(loadNotes).mockClear();
      vi.mocked(saveNotes).mockRejectedValue(conflict());
      // iCloud keeps touching the file without changing what it says.
      vi.mocked(loadNotes)
        .mockResolvedValueOnce({ content: "元の内容", modifiedAtMs: 201 })
        .mockResolvedValueOnce({ content: "元の内容", modifiedAtMs: 202 });

      act(() => result.current.setContent("こちらの内容"));
      act(() => vi.advanceTimersByTime(SAVE_DEBOUNCE_MS));
      await drain();

      expect(vi.mocked(saveNotes).mock.calls).toEqual([
        [PATH, "こちらの内容", 111],
        [PATH, "こちらの内容", 201],
        [PATH, "こちらの内容", 202],
      ]);
      expect(loadNotes).toHaveBeenCalledTimes(2);
      expect(result.current.status).toBe("error");
      expect(result.current.error).toBe(
        "メモを保存できませんでした（ファイルが変更され続けています）",
      );
      expect(result.current.conflict).toBeNull();
      expect(result.current.content).toBe("こちらの内容");
    });

    it("counts conflicts again from zero once a save lands", async () => {
      const { result } = await mountLoaded("元の内容", 111);
      vi.mocked(saveNotes).mockRejectedValueOnce(conflict());
      const second = heldSave();
      vi.mocked(saveNotes)
        .mockRejectedValueOnce(conflict())
        .mockRejectedValueOnce(conflict())
        .mockResolvedValueOnce(400);
      vi.mocked(loadNotes)
        .mockResolvedValueOnce({ content: "元の内容", modifiedAtMs: 201 })
        .mockResolvedValueOnce({ content: "一", modifiedAtMs: 301 })
        .mockResolvedValueOnce({ content: "一", modifiedAtMs: 302 });

      act(() => result.current.setContent("一"));
      act(() => vi.advanceTimersByTime(SAVE_DEBOUNCE_MS));
      await drain();
      expect(saveNotes).toHaveBeenCalledTimes(2);
      // Typed while the second write is in flight; the same save picks it up.
      act(() => result.current.setContent("一二"));
      await act(async () => second.resolve(300));
      await drain();

      expect(vi.mocked(saveNotes).mock.calls).toEqual([
        [PATH, "一", 111],
        [PATH, "一", 201],
        [PATH, "一二", 300],
        [PATH, "一二", 301],
        [PATH, "一二", 302],
      ]);
      expect(result.current.error).toBeNull();
      act(() => vi.advanceTimersByTime(SAVE_DEBOUNCE_MS));
      await drain();
      expect(saveNotes).toHaveBeenCalledTimes(5);
      expect(result.current.status).toBe("saved");
    });

    it("reports a failed re-read after a conflict, and still saves the next edit", async () => {
      const { result } = await mountLoaded("元の内容", 111);
      vi.mocked(saveNotes)
        .mockRejectedValueOnce(conflict())
        .mockResolvedValue(333);
      vi.mocked(loadNotes).mockRejectedValueOnce(new Error("読めません"));

      act(() => result.current.setContent("一"));
      act(() => vi.advanceTimersByTime(SAVE_DEBOUNCE_MS));
      await drain();
      expect(result.current.status).toBe("error");
      expect(result.current.error).toBe("読めません");
      expect(saveNotes).toHaveBeenCalledTimes(1);

      act(() => result.current.setContent("一二"));
      act(() => vi.advanceTimersByTime(SAVE_DEBOUNCE_MS));
      await drain();

      // Nothing new was learned about the file, so the base is still the load's.
      expect(saveNotes).toHaveBeenLastCalledWith(PATH, "一二", 111);
      expect(result.current.status).toBe("saved");
      expect(result.current.error).toBeNull();
    });

    it("writes nothing from a save queued behind the one that finds a conflict", async () => {
      const { result } = await mountLoaded("元の内容", 111);
      const first = heldSave();
      vi.mocked(loadNotes).mockResolvedValue({
        content: "別の端末で書かれた内容",
        modifiedAtMs: 222,
      });

      act(() => result.current.setContent("一"));
      act(() => vi.advanceTimersByTime(SAVE_DEBOUNCE_MS));
      await drain();
      // Typed while the first write is in flight; its save queues behind it.
      act(() => result.current.setContent("一二"));
      act(() => vi.advanceTimersByTime(SAVE_DEBOUNCE_MS));
      await act(async () => first.reject(conflict()));
      await drain();

      expect(result.current.status).toBe("conflict");
      expect(result.current.conflict).toBe("別の端末で書かれた内容");
      expect(result.current.content).toBe("一二");
      expect(saveNotes).toHaveBeenCalledTimes(1);
    });

    it("writes text typed during an in-flight save after the document closes", async () => {
      const { result, unmount } = await mountLoaded("", 111);
      const first = heldSave();

      act(() => result.current.setContent("一"));
      act(() => vi.advanceTimersByTime(SAVE_DEBOUNCE_MS));
      await drain();
      act(() => result.current.setContent("一二"));
      unmount();
      await act(async () => first.resolve(222));
      await drain();

      expect(vi.mocked(saveNotes).mock.calls).toEqual([
        [PATH, "一", 111],
        [PATH, "一二", 222],
      ]);
    });

    it("writes nothing more when the document closes while the reader is choosing a version", async () => {
      const { result, unmount } = await mountLoaded("元の内容", 111);
      vi.mocked(saveNotes).mockRejectedValue(conflict());
      vi.mocked(loadNotes).mockResolvedValue({
        content: "別の端末で書かれた内容",
        modifiedAtMs: 222,
      });
      act(() => result.current.setContent("こちらの内容"));
      act(() => vi.advanceTimersByTime(SAVE_DEBOUNCE_MS));
      await drain();
      expect(result.current.status).toBe("conflict");

      unmount();
      await drain();

      expect(saveNotes).toHaveBeenCalledTimes(1);
    });

    it("writes the previous document's unsaved typing to that document when the path changes", async () => {
      vi.mocked(loadNotes).mockResolvedValue({
        content: "",
        modifiedAtMs: 111,
      });
      const { result, rerender } = renderHook(({ path }) => useNotes(path), {
        initialProps: { path: PATH },
      });
      await settle();

      act(() => result.current.setContent("一冊目のメモ"));
      vi.mocked(loadNotes).mockResolvedValue({
        content: "二冊目",
        modifiedAtMs: 999,
      });
      rerender({ path: OTHER });
      await drain();

      expect(vi.mocked(saveNotes).mock.calls).toEqual([
        [PATH, "一冊目のメモ", 111],
      ]);
      expect(result.current.content).toBe("二冊目");
      expect(result.current.status).toBe("saved");
    });

    it("does not show a left document's save failure when it is reopened", async () => {
      vi.mocked(loadNotes).mockResolvedValue({
        content: "",
        modifiedAtMs: 111,
      });
      const { result, rerender } = renderHook(({ path }) => useNotes(path), {
        initialProps: { path: PATH },
      });
      await settle();
      const first = heldSave();

      act(() => result.current.setContent("一"));
      act(() => vi.advanceTimersByTime(SAVE_DEBOUNCE_MS));
      await drain();
      rerender({ path: OTHER });
      await drain();
      rerender({ path: PATH });
      await drain();
      expect(result.current.loaded).toBe(true);
      await act(async () => first.reject(new Error("書けません")));
      await drain();

      expect(result.current.error).toBeNull();
      expect(result.current.status).toBe("saved");
      // The left document still writes what it was holding, just off screen.
      expect(vi.mocked(saveNotes).mock.calls).toEqual([
        [PATH, "一", 111],
        [PATH, "一", 111],
      ]);
    });
  });
});
