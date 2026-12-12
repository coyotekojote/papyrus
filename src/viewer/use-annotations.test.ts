import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EXTERNAL_CHANGE_POLL_MS,
  SidecarConflictError,
  emptyAnnotations,
  loadAnnotations,
  saveAnnotations,
  sidecarStatus,
  type Annotations,
  type Highlight,
  type LoadedAnnotations,
} from "../files/sidecar";
import { makeClip } from "./clips";
import { useAnnotations } from "./use-annotations";

vi.mock("../files/sidecar", async (importActual) => {
  const actual = await importActual<typeof import("../files/sidecar")>();
  return {
    ...actual,
    loadAnnotations: vi.fn(),
    saveAnnotations: vi.fn(),
    sidecarStatus: vi.fn(),
  };
});

const PATH = "/papers/paper.pdf";

function highlight(id: string, page = 1): Highlight {
  return {
    id,
    page,
    rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.02 }],
    color: "yellow",
    text: `text-${id}`,
    createdAt: "2026-08-01T00:00:00.000Z",
  };
}

function withHighlights(...highlights: Highlight[]): Annotations {
  return { ...emptyAnnotations(), highlights };
}

beforeEach(() => {
  vi.mocked(loadAnnotations).mockReset();
  vi.mocked(saveAnnotations).mockReset();
  vi.mocked(sidecarStatus).mockReset();
});

describe("useAnnotations", () => {
  it("loads the sidecar annotations on mount", async () => {
    vi.mocked(loadAnnotations).mockResolvedValue({
      annotations: withHighlights(highlight("disk")),
      modifiedAtMs: 111,
    });

    const { result } = renderHook(() => useAnnotations(PATH));
    expect(result.current.loaded).toBe(false);

    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.annotations.highlights.map((h) => h.id)).toEqual([
      "disk",
    ]);
    expect(loadAnnotations).toHaveBeenCalledWith(PATH);
  });

  it("surfaces a load failure", async () => {
    vi.mocked(loadAnnotations).mockRejectedValue(new Error("壊れています"));

    const { result } = renderHook(() => useAnnotations(PATH));

    await waitFor(() => expect(result.current.error).toBe("壊れています"));
    expect(result.current.loaded).toBe(false);
  });

  it("applies a highlight optimistically and saves it with the loaded mtime", async () => {
    vi.mocked(loadAnnotations).mockResolvedValue({
      annotations: emptyAnnotations(),
      modifiedAtMs: 111,
    });
    vi.mocked(saveAnnotations).mockResolvedValue(222);

    const { result } = renderHook(() => useAnnotations(PATH));
    await waitFor(() => expect(result.current.loaded).toBe(true));

    act(() => result.current.addHighlight(highlight("new")));

    expect(result.current.annotations.highlights.map((h) => h.id)).toEqual([
      "new",
    ]);
    await waitFor(() => expect(saveAnnotations).toHaveBeenCalledOnce());
    expect(vi.mocked(saveAnnotations).mock.calls[0][1].highlights).toHaveLength(
      1,
    );
    expect(vi.mocked(saveAnnotations).mock.calls[0][2]).toBe(111);
  });

  it("chains the next save onto the new mtime", async () => {
    vi.mocked(loadAnnotations).mockResolvedValue({
      annotations: emptyAnnotations(),
      modifiedAtMs: 111,
    });
    vi.mocked(saveAnnotations)
      .mockResolvedValueOnce(222)
      .mockResolvedValueOnce(333);

    const { result } = renderHook(() => useAnnotations(PATH));
    await waitFor(() => expect(result.current.loaded).toBe(true));

    act(() => result.current.addHighlight(highlight("a")));
    await waitFor(() => expect(saveAnnotations).toHaveBeenCalledOnce());
    act(() => result.current.addHighlight(highlight("b")));
    await waitFor(() => expect(saveAnnotations).toHaveBeenCalledTimes(2));

    expect(vi.mocked(saveAnnotations).mock.calls[1][2]).toBe(222);
  });

  it("rebases local changes onto the disk contents when the save conflicts", async () => {
    vi.mocked(loadAnnotations)
      .mockResolvedValueOnce({
        annotations: emptyAnnotations(),
        modifiedAtMs: 111,
      })
      // The reload after the conflict finds another device's highlight.
      .mockResolvedValueOnce({
        annotations: withHighlights(highlight("remote")),
        modifiedAtMs: 500,
      });
    vi.mocked(saveAnnotations)
      .mockRejectedValueOnce(new SidecarConflictError("annotations.json"))
      .mockResolvedValueOnce(600);

    const { result } = renderHook(() => useAnnotations(PATH));
    await waitFor(() => expect(result.current.loaded).toBe(true));

    act(() => result.current.addHighlight(highlight("local")));

    await waitFor(() => expect(saveAnnotations).toHaveBeenCalledTimes(2));
    const retried = vi.mocked(saveAnnotations).mock.calls[1];
    expect(retried[1].highlights.map((h) => h.id)).toEqual(["remote", "local"]);
    expect(retried[2]).toBe(500);
    await waitFor(() =>
      expect(result.current.annotations.highlights.map((h) => h.id)).toEqual([
        "remote",
        "local",
      ]),
    );
    expect(result.current.error).toBeNull();
  });

  it("keeps saving after a conflict whose reload fails", async () => {
    vi.mocked(loadAnnotations)
      .mockResolvedValueOnce({
        annotations: emptyAnnotations(),
        modifiedAtMs: 111,
      })
      // The rebase reload fails (e.g. the sidecar folder became unreadable)…
      .mockRejectedValueOnce(new Error("読めません"))
      // …but recovers by the time the next mutation flushes.
      .mockResolvedValueOnce({
        annotations: emptyAnnotations(),
        modifiedAtMs: 700,
      });
    vi.mocked(saveAnnotations)
      .mockRejectedValueOnce(new SidecarConflictError("annotations.json"))
      .mockRejectedValueOnce(new SidecarConflictError("annotations.json"))
      .mockResolvedValueOnce(800);

    const { result } = renderHook(() => useAnnotations(PATH));
    await waitFor(() => expect(result.current.loaded).toBe(true));

    act(() => result.current.addHighlight(highlight("first")));
    await waitFor(() => expect(result.current.error).toBe("読めません"));

    // A rejected flush must not poison the queue: the next mutation still
    // flushes (and carries the first one with it).
    act(() => result.current.addHighlight(highlight("second")));

    await waitFor(() => expect(saveAnnotations).toHaveBeenCalledTimes(3));
    expect(
      vi.mocked(saveAnnotations).mock.calls[2][1].highlights.map((h) => h.id),
    ).toEqual(["first", "second"]);
    expect(vi.mocked(saveAnnotations).mock.calls[2][2]).toBe(700);
  });

  it("keeps saving when each save has another edit land while in flight", async () => {
    vi.mocked(loadAnnotations).mockResolvedValue({
      annotations: emptyAnnotations(),
      modifiedAtMs: 111,
    });
    // Every save hangs until released, so each one can have an edit land
    // mid-flight — keeping a single flush() looping without any conflict.
    const releases: ((value: number) => void)[] = [];
    let mtime = 200;
    vi.mocked(saveAnnotations).mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          releases.push(() => resolve((mtime += 1)));
        }),
    );

    const { result } = renderHook(() => useAnnotations(PATH));
    await waitFor(() => expect(result.current.loaded).toBe(true));

    act(() => result.current.addHighlight(highlight("a")));
    await waitFor(() => expect(releases).toHaveLength(1));

    for (const id of ["b", "c", "d"]) {
      act(() => result.current.addHighlight(highlight(id)));
      const saves = releases.length;
      await act(async () => releases[saves - 1](0));
      // The edit made mid-flight keeps the same flush() looping.
      await waitFor(() => expect(releases).toHaveLength(saves + 1));
    }

    await act(async () => releases.at(-1)?.(0));

    expect(result.current.error).toBeNull();
    expect(
      vi
        .mocked(saveAnnotations)
        .mock.calls.at(-1)?.[1]
        .highlights.map((h) => h.id),
    ).toEqual(["a", "b", "c", "d"]);
  });

  it("gives up with an error when every retry keeps conflicting", async () => {
    vi.mocked(loadAnnotations).mockResolvedValue({
      annotations: emptyAnnotations(),
      modifiedAtMs: 111,
    });
    vi.mocked(saveAnnotations).mockRejectedValue(
      new SidecarConflictError("annotations.json"),
    );

    const { result } = renderHook(() => useAnnotations(PATH));
    await waitFor(() => expect(result.current.loaded).toBe(true));

    act(() => result.current.addHighlight(highlight("doomed")));

    await waitFor(() => expect(result.current.error).not.toBeNull());
    expect(saveAnnotations).toHaveBeenCalledTimes(3);
  });

  it("does not report the previous document's give-up on the current one", async () => {
    vi.mocked(loadAnnotations).mockResolvedValue({
      annotations: emptyAnnotations(),
      modifiedAtMs: 111,
    });
    // The save that trips the give-up path stays in flight until released, so
    // the document can be switched out from under it first.
    let rejectLastSave!: (reason: unknown) => void;
    vi.mocked(saveAnnotations)
      .mockRejectedValueOnce(new SidecarConflictError("annotations.json"))
      .mockRejectedValueOnce(new SidecarConflictError("annotations.json"))
      .mockReturnValueOnce(
        new Promise<number>((_, reject) => (rejectLastSave = reject)),
      )
      .mockResolvedValue(900);

    const { result, rerender } = renderHook(
      ({ path }: { path: string }) => useAnnotations(path),
      { initialProps: { path: PATH } },
    );
    await waitFor(() => expect(result.current.loaded).toBe(true));

    act(() => result.current.addHighlight(highlight("doomed")));
    await waitFor(() => expect(saveAnnotations).toHaveBeenCalledTimes(3));

    rerender({ path: "/papers/other.pdf" });
    await waitFor(() => expect(result.current.loaded).toBe(true));

    await act(async () => {
      rejectLastSave(new SidecarConflictError("annotations.json"));
    });

    // The give-up belongs to the document the reader has left.
    expect(result.current.error).toBeNull();
  });

  it("surfaces a non-conflict save failure", async () => {
    vi.mocked(loadAnnotations).mockResolvedValue({
      annotations: emptyAnnotations(),
      modifiedAtMs: 111,
    });
    vi.mocked(saveAnnotations).mockRejectedValue(new Error("ディスクが満杯"));

    const { result } = renderHook(() => useAnnotations(PATH));
    await waitFor(() => expect(result.current.loaded).toBe(true));

    act(() => result.current.addHighlight(highlight("x")));

    await waitFor(() => expect(result.current.error).toBe("ディスクが満杯"));
  });

  it("ignores a load that resolves after the path changed", async () => {
    let resolveFirst!: (value: {
      annotations: Annotations;
      modifiedAtMs: number | null;
    }) => void;
    vi.mocked(loadAnnotations)
      .mockReturnValueOnce(new Promise((resolve) => (resolveFirst = resolve)))
      .mockResolvedValueOnce({
        annotations: withHighlights(highlight("second-doc")),
        modifiedAtMs: 900,
      });

    const { result, rerender } = renderHook(
      ({ path }: { path: string }) => useAnnotations(path),
      { initialProps: { path: PATH } },
    );

    rerender({ path: "/papers/other.pdf" });
    await waitFor(() =>
      expect(result.current.annotations.highlights.map((h) => h.id)).toEqual([
        "second-doc",
      ]),
    );

    // The first document's load finally lands; it belongs to a document the
    // reader has left and must not overwrite the current one.
    await act(async () => {
      resolveFirst({
        annotations: withHighlights(highlight("first-doc")),
        modifiedAtMs: 100,
      });
    });

    expect(result.current.annotations.highlights.map((h) => h.id)).toEqual([
      "second-doc",
    ]);

    // The stale mtime must not leak into the next save either.
    vi.mocked(saveAnnotations).mockResolvedValue(901);
    act(() => result.current.addHighlight(highlight("added")));
    await waitFor(() => expect(saveAnnotations).toHaveBeenCalledOnce());
    expect(vi.mocked(saveAnnotations).mock.calls[0][0]).toBe(
      "/papers/other.pdf",
    );
    expect(vi.mocked(saveAnnotations).mock.calls[0][2]).toBe(900);
  });

  it("does not let a stalled save of the previous document block the next one", async () => {
    vi.mocked(loadAnnotations).mockResolvedValue({
      annotations: emptyAnnotations(),
      modifiedAtMs: 111,
    });
    // The first document's save never settles (a stalled iCloud write).
    vi.mocked(saveAnnotations)
      .mockReturnValueOnce(new Promise<number>(() => {}))
      .mockResolvedValue(999);

    const { result, rerender } = renderHook(
      ({ path }: { path: string }) => useAnnotations(path),
      { initialProps: { path: PATH } },
    );
    await waitFor(() => expect(result.current.loaded).toBe(true));

    act(() => result.current.addHighlight(highlight("stuck")));
    await waitFor(() => expect(saveAnnotations).toHaveBeenCalledOnce());

    rerender({ path: "/papers/other.pdf" });
    await waitFor(() => expect(result.current.loaded).toBe(true));

    act(() => result.current.addHighlight(highlight("next-doc")));

    // Without a fresh flush chain this save would queue behind the stalled one.
    await waitFor(() => expect(saveAnnotations).toHaveBeenCalledTimes(2));
    expect(vi.mocked(saveAnnotations).mock.calls[1][0]).toBe(
      "/papers/other.pdf",
    );
    expect(
      vi.mocked(saveAnnotations).mock.calls[1][1].highlights.map((h) => h.id),
    ).toEqual(["next-doc"]);
  });

  it("clears the previous document's highlights when the path changes", async () => {
    vi.mocked(loadAnnotations).mockResolvedValue({
      annotations: { ...emptyAnnotations(), highlights: [highlight("first")] },
      modifiedAtMs: 111,
    });

    const { result, rerender } = renderHook(
      ({ path }: { path: string }) => useAnnotations(path),
      { initialProps: { path: PATH } },
    );
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.annotations.highlights).toHaveLength(1);

    // Never resolves, so the assertions below land while the second document
    // is still loading — the first one's highlights must already be gone.
    vi.mocked(loadAnnotations).mockReturnValue(new Promise(() => {}));
    rerender({ path: "/papers/other.pdf" });

    expect(result.current.annotations.highlights).toHaveLength(0);
    expect(result.current.loaded).toBe(false);
  });

  it("ignores mutations before the initial load resolves", async () => {
    let resolveLoad!: (value: {
      annotations: Annotations;
      modifiedAtMs: number | null;
    }) => void;
    vi.mocked(loadAnnotations).mockReturnValue(
      new Promise((resolve) => (resolveLoad = resolve)),
    );

    const { result } = renderHook(() => useAnnotations(PATH));
    act(() => result.current.addHighlight(highlight("early")));

    expect(result.current.annotations.highlights).toHaveLength(0);

    await act(async () => {
      resolveLoad({
        annotations: withHighlights(highlight("disk")),
        modifiedAtMs: 1,
      });
    });
    expect(result.current.annotations.highlights.map((h) => h.id)).toEqual([
      "disk",
    ]);
    expect(saveAnnotations).not.toHaveBeenCalled();
  });

  describe("closing the document while a save is in flight (#117)", () => {
    const OTHER = "/papers/other.pdf";

    /** Holds every save until the test settles it, oldest first. */
    function holdSaves() {
      const saves: {
        resolve: (modifiedAtMs: number) => void;
        reject: (cause: unknown) => void;
      }[] = [];
      vi.mocked(saveAnnotations).mockImplementation(
        () =>
          new Promise<number>((resolve, reject) =>
            saves.push({ resolve, reject }),
          ),
      );
      return saves;
    }

    /** Each write so far: the file, its highlight ids, and its base mtime. */
    function writes() {
      return vi
        .mocked(saveAnnotations)
        .mock.calls.map(([path, annotations, base]) => ({
          path,
          highlights: annotations.highlights.map((h) => h.id),
          base,
        }));
    }

    async function openDocument() {
      vi.mocked(loadAnnotations).mockResolvedValue({
        annotations: emptyAnnotations(),
        modifiedAtMs: 111,
      });
      const hook = renderHook(
        ({ path }: { path: string }) => useAnnotations(path),
        { initialProps: { path: PATH } },
      );
      await waitFor(() => expect(hook.result.current.loaded).toBe(true));
      return hook;
    }

    it("writes a highlight added just before closing, before its save starts", async () => {
      const saves = holdSaves();
      const { result, unmount } = await openDocument();

      act(() => result.current.addHighlight(highlight("a")));
      unmount();

      await waitFor(() => expect(saves).toHaveLength(1));
      expect(writes()).toEqual([{ path: PATH, highlights: ["a"], base: 111 }]);
    });

    it("writes a highlight added just after the previous save started", async () => {
      const saves = holdSaves();
      const { result, unmount } = await openDocument();

      act(() => result.current.addHighlight(highlight("a")));
      await waitFor(() => expect(saves).toHaveLength(1));
      act(() => result.current.addHighlight(highlight("b")));
      unmount();
      await act(async () => saves[0].resolve(222));

      await waitFor(() => expect(saves).toHaveLength(2));
      expect(writes()).toEqual([
        { path: PATH, highlights: ["a"], base: 111 },
        { path: PATH, highlights: ["a", "b"], base: 222 },
      ]);
    });

    it("writes every highlight and clip added in a row during the save", async () => {
      const saves = holdSaves();
      const { result, unmount } = await openDocument();
      const figure = makeClip({
        id: "figure",
        page: 3,
        rect: { x: 0.1, y: 0.1, w: 0.5, h: 0.4 },
        file: "clips/clip-0001.png",
        createdAt: new Date("2026-08-01T00:00:00.000Z"),
      });

      act(() => result.current.addHighlight(highlight("a")));
      await waitFor(() => expect(saves).toHaveLength(1));
      act(() => {
        result.current.addHighlight(highlight("b"));
        result.current.addHighlight(highlight("c"));
        result.current.addClip(figure);
      });
      unmount();
      await act(async () => saves[0].resolve(222));

      await waitFor(() => expect(saves).toHaveLength(2));
      const last = vi.mocked(saveAnnotations).mock.calls[1];
      expect(last[1].highlights.map((h) => h.id)).toEqual(["a", "b", "c"]);
      expect(last[1].clips).toEqual([figure]);
      expect(last[2]).toBe(222);
    });

    it("writes the previous document's pending highlight when the path changes", async () => {
      const saves = holdSaves();
      const { result, rerender } = await openDocument();

      act(() => result.current.addHighlight(highlight("a")));
      await waitFor(() => expect(saves).toHaveLength(1));
      act(() => result.current.addHighlight(highlight("b")));
      vi.mocked(loadAnnotations).mockResolvedValue({
        annotations: withHighlights(highlight("other-doc")),
        modifiedAtMs: 900,
      });
      rerender({ path: OTHER });
      await waitFor(() => expect(result.current.loaded).toBe(true));
      await act(async () => saves[0].resolve(222));

      await waitFor(() => expect(saves).toHaveLength(2));
      expect(writes()).toEqual([
        { path: PATH, highlights: ["a"], base: 111 },
        { path: PATH, highlights: ["a", "b"], base: 222 },
      ]);
      expect(result.current.annotations.highlights.map((h) => h.id)).toEqual([
        "other-doc",
      ]);
    });

    it("still writes everything when the in-flight save fails after closing", async () => {
      const saves = holdSaves();
      const { result, unmount } = await openDocument();

      act(() => result.current.addHighlight(highlight("a")));
      await waitFor(() => expect(saves).toHaveLength(1));
      act(() => result.current.addHighlight(highlight("b")));
      unmount();
      await act(async () => saves[0].reject(new Error("ディスクが満杯")));

      // Nothing reached the disk, so the next write carries both on the
      // mtime from the load.
      await waitFor(() => expect(saves).toHaveLength(2));
      expect(writes()).toEqual([
        { path: PATH, highlights: ["a"], base: 111 },
        { path: PATH, highlights: ["a", "b"], base: 111 },
      ]);
    });

    it("rebases onto the disk contents when the in-flight save conflicts after closing", async () => {
      const saves = holdSaves();
      const { result, unmount } = await openDocument();
      vi.mocked(loadAnnotations).mockResolvedValueOnce({
        annotations: withHighlights(highlight("remote")),
        modifiedAtMs: 500,
      });

      act(() => result.current.addHighlight(highlight("a")));
      await waitFor(() => expect(saves).toHaveLength(1));
      act(() => result.current.addHighlight(highlight("b")));
      unmount();
      await act(async () =>
        saves[0].reject(new SidecarConflictError("annotations.json")),
      );

      await waitFor(() => expect(saves).toHaveLength(2));
      expect(writes()[1]).toEqual({
        path: PATH,
        highlights: ["remote", "a", "b"],
        base: 500,
      });
    });

    it("does not show a left document's save failure when it is reopened", async () => {
      const saves = holdSaves();
      const { result, rerender } = await openDocument();

      act(() => result.current.addHighlight(highlight("a")));
      await waitFor(() => expect(saves).toHaveLength(1));
      rerender({ path: OTHER });
      await waitFor(() => expect(result.current.loaded).toBe(true));
      rerender({ path: PATH });
      await waitFor(() => expect(result.current.loaded).toBe(true));
      await act(async () => saves[0].reject(new Error("ディスクが満杯")));

      expect(result.current.error).toBeNull();
    });
  });

  describe("changes made elsewhere (#119)", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.mocked(saveAnnotations).mockResolvedValue(900);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** `waitFor` polls on timers, which these tests have faked. */
    async function settle() {
      await act(async () => {
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      });
    }

    async function openDocument(annotations: Annotations) {
      vi.mocked(loadAnnotations).mockResolvedValue({
        annotations,
        modifiedAtMs: 111,
      });
      const hook = renderHook(() => useAnnotations(PATH));
      await settle();
      expect(hook.result.current.loaded).toBe(true);
      return hook;
    }

    /** Another writer replaces annotations.json; the check and a read see it. */
    function diskChangedTo(annotations: Annotations, modifiedAtMs: number) {
      vi.mocked(sidecarStatus).mockResolvedValue({
        notesModifiedAtMs: null,
        annotationsModifiedAtMs: modifiedAtMs,
      });
      vi.mocked(loadAnnotations).mockResolvedValue({
        annotations,
        modifiedAtMs,
      });
    }

    async function runExternalCheck() {
      act(() => vi.advanceTimersByTime(EXTERNAL_CHANGE_POLL_MS));
      await settle();
    }

    function shownIds(result: { current: { annotations: Annotations } }) {
      return result.current.annotations.highlights.map((h) => h.id);
    }

    it("shows highlights another device added while the reader was only looking", async () => {
      const { result } = await openDocument(withHighlights(highlight("disk")));
      diskChangedTo(
        withHighlights(highlight("disk"), highlight("remote")),
        222,
      );

      act(() => vi.advanceTimersByTime(EXTERNAL_CHANGE_POLL_MS - 1));
      await settle();
      expect(shownIds(result)).toEqual(["disk"]);

      act(() => vi.advanceTimersByTime(1));
      await settle();
      expect(shownIds(result)).toEqual(["disk", "remote"]);
      expect(result.current.error).toBeNull();
      expect(saveAnnotations).not.toHaveBeenCalled();
    });

    it("shows a highlight another device removed as gone", async () => {
      const { result } = await openDocument(
        withHighlights(highlight("kept"), highlight("removed")),
      );
      diskChangedTo(withHighlights(highlight("kept")), 222);

      await runExternalCheck();

      expect(shownIds(result)).toEqual(["kept"]);
    });

    it("leaves the highlights alone while the file's mtime has not moved", async () => {
      const { result } = await openDocument(withHighlights(highlight("disk")));
      vi.mocked(sidecarStatus).mockResolvedValue({
        notesModifiedAtMs: null,
        annotationsModifiedAtMs: 111,
      });
      vi.mocked(loadAnnotations).mockResolvedValue({
        annotations: withHighlights(highlight("never-read")),
        modifiedAtMs: 111,
      });

      await runExternalCheck();

      expect(shownIds(result)).toEqual(["disk"]);
    });

    it("keeps a highlight added while the changed file was being read, on top of it", async () => {
      const { result } = await openDocument(withHighlights(highlight("disk")));
      vi.mocked(sidecarStatus).mockResolvedValue({
        notesModifiedAtMs: null,
        annotationsModifiedAtMs: 222,
      });
      let finishRead!: (value: LoadedAnnotations) => void;
      vi.mocked(loadAnnotations).mockReturnValueOnce(
        new Promise((resolve) => {
          finishRead = resolve;
        }),
      );

      await runExternalCheck();
      act(() => result.current.addHighlight(highlight("local")));
      expect(shownIds(result)).toEqual(["disk", "local"]);
      await act(async () =>
        finishRead({
          annotations: withHighlights(highlight("disk"), highlight("remote")),
          modifiedAtMs: 222,
        }),
      );
      await settle();

      expect(shownIds(result)).toEqual(["disk", "remote", "local"]);
      expect(saveAnnotations).toHaveBeenCalledOnce();
      const [, written, base] = vi.mocked(saveAnnotations).mock.calls[0];
      expect(written.highlights.map((h) => h.id)).toEqual([
        "disk",
        "remote",
        "local",
      ]);
      expect(base).toBe(222);
    });

    it("shows nothing when a check fails, and the next one still picks the change up", async () => {
      const { result } = await openDocument(withHighlights(highlight("disk")));
      vi.mocked(sidecarStatus).mockRejectedValueOnce(
        new Error("確認できません"),
      );
      diskChangedTo(
        withHighlights(highlight("disk"), highlight("remote")),
        222,
      );

      await runExternalCheck();
      expect(shownIds(result)).toEqual(["disk"]);
      expect(result.current.error).toBeNull();

      await runExternalCheck();
      expect(shownIds(result)).toEqual(["disk", "remote"]);
    });

    it("keeps the highlights and keeps saving when reading the changed file fails", async () => {
      const { result } = await openDocument(withHighlights(highlight("disk")));
      vi.mocked(sidecarStatus).mockResolvedValue({
        notesModifiedAtMs: null,
        annotationsModifiedAtMs: 222,
      });
      vi.mocked(loadAnnotations).mockRejectedValueOnce(new Error("読めません"));

      await runExternalCheck();
      expect(shownIds(result)).toEqual(["disk"]);
      expect(result.current.error).toBeNull();

      act(() => result.current.addHighlight(highlight("local")));
      await settle();
      expect(saveAnnotations).toHaveBeenCalledOnce();
      const [, written, base] = vi.mocked(saveAnnotations).mock.calls[0];
      expect(written.highlights.map((h) => h.id)).toEqual(["disk", "local"]);
      expect(base).toBe(111);
    });

    it("leaves a document whose first load failed as it is", async () => {
      vi.mocked(loadAnnotations).mockRejectedValueOnce(
        new Error("壊れています"),
      );
      const { result } = renderHook(() => useAnnotations(PATH));
      await settle();
      diskChangedTo(withHighlights(highlight("remote")), 222);

      await runExternalCheck();

      expect(result.current.loaded).toBe(false);
      expect(shownIds(result)).toEqual([]);
      expect(result.current.error).toBe("壊れています");
    });

    it("stops checking once the document is closed", async () => {
      const { unmount } = await openDocument(withHighlights(highlight("disk")));
      diskChangedTo(withHighlights(highlight("remote")), 222);

      unmount();
      act(() => vi.advanceTimersByTime(EXTERNAL_CHANGE_POLL_MS * 2));
      await settle();

      expect(sidecarStatus).not.toHaveBeenCalled();
    });
  });

  describe("counting conflicts (#124)", () => {
    function conflict() {
      return new SidecarConflictError("annotations.json");
    }

    /** Each write so far: its highlight ids and its base mtime. */
    function writes() {
      return vi
        .mocked(saveAnnotations)
        .mock.calls.map(([, annotations, base]) => ({
          highlights: annotations.highlights.map((h) => h.id),
          base,
        }));
    }

    it("gives up after three conflicts in a row, without reading the file a third time", async () => {
      vi.mocked(loadAnnotations)
        .mockResolvedValueOnce({
          annotations: emptyAnnotations(),
          modifiedAtMs: 111,
        })
        .mockResolvedValueOnce({
          annotations: emptyAnnotations(),
          modifiedAtMs: 201,
        })
        .mockResolvedValueOnce({
          annotations: emptyAnnotations(),
          modifiedAtMs: 202,
        });
      vi.mocked(saveAnnotations).mockRejectedValue(conflict());

      const { result } = renderHook(() => useAnnotations(PATH));
      await waitFor(() => expect(result.current.loaded).toBe(true));
      act(() => result.current.addHighlight(highlight("doomed")));

      await waitFor(() =>
        expect(result.current.error).toBe(
          "注釈を保存できませんでした（ファイルが変更され続けています）",
        ),
      );
      expect(writes()).toEqual([
        { highlights: ["doomed"], base: 111 },
        { highlights: ["doomed"], base: 201 },
        { highlights: ["doomed"], base: 202 },
      ]);
      // The load on open, then one re-read for each of the first two conflicts.
      expect(loadAnnotations).toHaveBeenCalledTimes(3);
      expect(result.current.annotations.highlights.map((h) => h.id)).toEqual([
        "doomed",
      ]);
    });

    it("counts conflicts again from zero once a save lands", async () => {
      vi.mocked(loadAnnotations)
        .mockResolvedValueOnce({
          annotations: emptyAnnotations(),
          modifiedAtMs: 111,
        })
        .mockResolvedValueOnce({
          annotations: emptyAnnotations(),
          modifiedAtMs: 201,
        })
        .mockResolvedValueOnce({
          annotations: withHighlights(highlight("a")),
          modifiedAtMs: 301,
        })
        .mockResolvedValueOnce({
          annotations: withHighlights(highlight("a")),
          modifiedAtMs: 302,
        });
      let landSecond!: (modifiedAtMs: number) => void;
      vi.mocked(saveAnnotations)
        .mockRejectedValueOnce(conflict())
        .mockReturnValueOnce(
          new Promise<number>((resolve) => (landSecond = resolve)),
        )
        .mockRejectedValueOnce(conflict())
        .mockRejectedValueOnce(conflict())
        .mockResolvedValueOnce(400);

      const { result } = renderHook(() => useAnnotations(PATH));
      await waitFor(() => expect(result.current.loaded).toBe(true));
      act(() => result.current.addHighlight(highlight("a")));
      await waitFor(() => expect(saveAnnotations).toHaveBeenCalledTimes(2));
      // Added while the second write is in flight; the same flush picks it up.
      act(() => result.current.addHighlight(highlight("b")));
      await act(async () => landSecond(300));

      await waitFor(() => expect(saveAnnotations).toHaveBeenCalledTimes(5));
      expect(writes()).toEqual([
        { highlights: ["a"], base: 111 },
        { highlights: ["a"], base: 201 },
        { highlights: ["a", "b"], base: 300 },
        { highlights: ["a", "b"], base: 301 },
        { highlights: ["a", "b"], base: 302 },
      ]);
      expect(result.current.error).toBeNull();
    });
  });
});
