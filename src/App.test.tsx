import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import {
  RECENT_FILES_STORAGE_KEY,
  parseRecentFiles,
  type RecentFile,
} from "./files/recent";
import { LIBRARY_VIEW_MODE_STORAGE_KEY } from "./library/library";
import type { PdfDocumentHandle, PdfRenderer } from "./pdf";
import { defaultSettings } from "./settings/settings";

const openDialog = vi.hoisted(() => vi.fn());
const exists = vi.hoisted(() => vi.fn());
const readFile = vi.hoisted(() => vi.fn());
const invoke = vi.hoisted(() => vi.fn());
const loadDefaultRenderer = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDialog }));
vi.mock("@tauri-apps/plugin-fs", () => ({ exists, readFile }));
// The settings (issue #9) are read at startup, over the same IPC as everything
// else the backend owns.
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
// Only the renderer is swapped for a fake one: `loadPageSizesProgressive`
// itself stays real, so the progressive-open test below exercises the actual
// chunking/background behaviour rather than a mock of it.
vi.mock("./pdf", async (importActual) => {
  const actual = await importActual<typeof import("./pdf")>();
  return { ...actual, loadDefaultRenderer };
});
// The real PdfViewer pulls in annotations/notes/translation, each backed by
// more Tauri IPC than this file mocks. A tiny stub that only surfaces the
// props App actually computes (`pageSizes`, `onClose`) keeps these tests
// about App's own responsibility — feeding the viewer a progressively
// growing pageSizes array — without re-mocking half the app to mount it.
vi.mock("./viewer/PdfViewer", () => ({
  PdfViewer: ({
    pageSizes,
    initialPage,
    onPageChange,
    onClose,
  }: {
    pageSizes: readonly unknown[];
    initialPage?: number;
    onPageChange?: (page: number) => void;
    onClose: () => void;
  }) => (
    <div role="region" aria-label="PDFページ">
      <span>page-sizes-count:{pageSizes.length}</span>
      <span>initial-page:{initialPage ?? "none"}</span>
      {/* Stands in for the reader turning pages (issue #43): fires
          `onPageChange` the same way the real viewer would once it settles
          on a new page. */}
      <button type="button" onClick={() => onPageChange?.(5)}>
        go to page 5
      </button>
      <button type="button" onClick={() => onPageChange?.(9)}>
        go to page 9
      </button>
      <button type="button" onClick={onClose}>
        ← ライブラリ
      </button>
    </div>
  ),
}));

/**
 * A `PdfDocumentHandle` whose `getPageSize` calls are all observable, for
 * asserting on progressive-open behaviour (issue #12). Pages past
 * `delayAfter` do not resolve until the returned `release()` is called, so
 * the background continuation is observably stuck in flight for as long as
 * the test wants — a `setTimeout`-based delay raced the same interval
 * against the test's own `await`s (`user.click`, `waitFor`) and was flaky on
 * a slow/loaded CI runner: on a machine where those awaits alone take longer
 * than the delay, the timer fires before the test ever gets to look at the
 * intermediate state. A gate makes it wait exactly as long as told to.
 */
function fakePdfDocument(
  pageCount: number,
  { delayAfter = 0 }: { delayAfter?: number } = {},
): {
  doc: PdfDocumentHandle;
  getPageSizeCalls: number[];
  /** Resolves every gated `getPageSize` call so far, and every later one
   * too — once released, the gate stays open. */
  release: () => void;
} {
  const getPageSizeCalls: number[] = [];
  const size = { width: 600, height: 800 };
  let released = false;
  const pendingResolvers: Array<() => void> = [];
  const release = () => {
    released = true;
    while (pendingResolvers.length > 0) pendingResolvers.shift()?.();
  };
  const doc: PdfDocumentHandle = {
    pageCount,
    getPageSize: vi.fn((pageNumber: number) => {
      getPageSizeCalls.push(pageNumber);
      if (pageNumber <= delayAfter || released) return Promise.resolve(size);
      return new Promise<typeof size>((resolve) => {
        pendingResolvers.push(() => resolve(size));
      });
    }),
    renderPage: vi.fn(async () => {}),
    renderRegion: vi.fn(async () => new Blob()),
    renderTextLayer: vi.fn(async () => {}),
    getOutline: vi.fn(async () => []),
    destroy: vi.fn(async () => {}),
  };
  return { doc, getPageSizeCalls, release };
}

/**
 * Wires up a fake renderer that opens a `pageCount`-page document, with every
 * page size resolving right away — for tests about what App does with the
 * opened document, not about the progressive load itself.
 */
function mockRenderer(pageCount: number) {
  const { doc } = fakePdfDocument(pageCount, { delayAfter: pageCount });
  const renderer: PdfRenderer = {
    id: "fake",
    open: vi.fn(async () => doc),
  };
  loadDefaultRenderer.mockResolvedValue(renderer);
}

function seedRecentFiles(files: RecentFile[]) {
  window.localStorage.setItem(RECENT_FILES_STORAGE_KEY, JSON.stringify(files));
}

/**
 * Renders the app and lets the settings read at startup settle, so no state
 * update lands after the test has finished. Returns the render result (in
 * particular `unmount`) for tests that need to tear the app down themselves.
 */
async function renderApp() {
  let utils!: ReturnType<typeof render>;
  await act(async () => {
    utils = render(<App />);
  });
  return utils;
}

function storedRecentFiles(): RecentFile[] {
  return parseRecentFiles(
    window.localStorage.getItem(RECENT_FILES_STORAGE_KEY),
  );
}

describe("App start screen", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.clearAllMocks();
    invoke.mockImplementation((command: string) =>
      command === "api_key_status"
        ? Promise.resolve([])
        : Promise.resolve(defaultSettings()),
    );
  });

  describe("opening a document (issue #12 progressive page sizes)", () => {
    beforeEach(() => {
      // The default grid view paints a cover for every recent file (see
      // library/PdfCover.tsx), which opens its own document through this
      // same mocked renderer and calls `getPageSize(1)` on it — polluting
      // `getPageSizeCalls` below at a point in the microtask ordering these
      // tests do not control. The list view has no covers, so it never does.
      window.localStorage.setItem(LIBRARY_VIEW_MODE_STORAGE_KEY, "list");
    });

    it("shows the viewer once the first chunk of page sizes is ready, and keeps reading the rest in the background", async () => {
      const user = userEvent.setup();
      seedRecentFiles([
        { path: "/Papers/large.pdf", name: "large.pdf", openedAt: 1 },
      ]);
      exists.mockResolvedValue(true);
      readFile.mockResolvedValue(new Uint8Array([1, 2, 3]));
      const { doc, getPageSizeCalls, release } = fakePdfDocument(40, {
        delayAfter: 32,
      });
      const renderer: PdfRenderer = {
        id: "fake",
        open: vi.fn(async () => doc),
      };
      loadDefaultRenderer.mockResolvedValue(renderer);

      await renderApp();
      await user.click(
        screen.getByRole("button", { name: "large.pdf を開く" }),
      );

      // openPath only awaits the first chunk (32 pages): the viewer must be
      // showing — with exactly those 32 sizes — before the other 8 pages
      // (gated behind `release()`, so this never resolves on its own) have
      // reported back.
      await waitFor(() => {
        expect(screen.getByText("page-sizes-count:32")).toBeInTheDocument();
      });

      // Only now let the background continuation's gated pages resolve —
      // the intermediate state above has already been observed, so there is
      // nothing left to race.
      release();

      // The background continuation keeps going after the viewer is already
      // up, reaching every page without the reader waiting on it.
      await waitFor(() => {
        expect(screen.getByText("page-sizes-count:40")).toBeInTheDocument();
      });
      expect(new Set(getPageSizeCalls).size).toBe(40);
    });

    it("aborts the background page-size load when the document is closed", async () => {
      const user = userEvent.setup();
      seedRecentFiles([
        { path: "/Papers/large.pdf", name: "large.pdf", openedAt: 1 },
      ]);
      exists.mockResolvedValue(true);
      readFile.mockResolvedValue(new Uint8Array([1, 2, 3]));
      // The first chunk (pages 1-32) resolves immediately; every page past
      // it is gated behind `release()`. The chunk already kicked off in the
      // background by the time the first chunk resolves is genuinely stuck
      // in flight — not finished, and this test controls exactly when (if
      // ever) it does — rather than racing a real timer against the abort.
      const { doc, getPageSizeCalls, release } = fakePdfDocument(200, {
        delayAfter: 32,
      });
      const renderer: PdfRenderer = {
        id: "fake",
        open: vi.fn(async () => doc),
      };
      loadDefaultRenderer.mockResolvedValue(renderer);

      await renderApp();
      await user.click(
        screen.getByRole("button", { name: "large.pdf を開く" }),
      );
      await waitFor(() => {
        expect(screen.getByText("page-sizes-count:32")).toBeInTheDocument();
      });
      const countBeforeClose = getPageSizeCalls.length;
      // firstChunk=32, chunkSize=32: pages 1-32 make up the first chunk, and
      // the next chunk (33-64) is already in flight at this point — invoked
      // eagerly as part of the same continuation that resolved the first
      // chunk — but gated, so it cannot have completed yet. 64 calls total.
      expect(countBeforeClose).toBe(64);

      await act(async () => {
        await user.click(screen.getByRole("button", { name: "← ライブラリ" }));
      });
      // Closing must not itself trigger more page-size fetches.
      expect(getPageSizeCalls.length).toBe(countBeforeClose);

      // Only now release the in-flight chunk — after the abort. If the
      // background loop's own abort check did not exist (or were buggy), it
      // would proceed to fetch the chunk after this one once this one
      // resolves; this is what proves it does not.
      await act(async () => {
        release();
        // A single macrotask flush, not a fixed number of microtask ticks:
        // `loadPageSizesProgressive`'s background loop is plain promise
        // chaining with no timers of its own, so by the time a `setTimeout`
        // callback (queued as a macrotask) actually runs, every microtask
        // already queued — the released chunk's `.then`, the loop's abort
        // check, and (were the check missing or broken) the next chunk's
        // `getPageSize` calls — has necessarily drained first. A fixed count
        // of `Promise.resolve()` awaits would pass even with a broken abort
        // check, as long as the next chunk happened to start one tick later.
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(getPageSizeCalls.length).toBe(countBeforeClose);
    });
  });

  describe("restoring the last page (issue #43)", () => {
    beforeEach(() => {
      // Same reasoning as the progressive-open tests above: the grid view's
      // covers open their own document through this same mocked renderer,
      // which would pollute these tests' assertions about what App itself
      // saved to storage.
      window.localStorage.setItem(LIBRARY_VIEW_MODE_STORAGE_KEY, "list");
      exists.mockResolvedValue(true);
      readFile.mockResolvedValue(new Uint8Array([1, 2, 3]));
    });

    it("passes the stored lastPage as the viewer's initialPage", async () => {
      const user = userEvent.setup();
      seedRecentFiles([
        {
          path: "/Papers/paper.pdf",
          name: "paper.pdf",
          openedAt: 1,
          lastPage: 15,
        },
      ]);
      mockRenderer(20);

      await renderApp();
      await user.click(
        screen.getByRole("button", { name: "paper.pdf を開く" }),
      );

      await waitFor(() => {
        expect(screen.getByText("initial-page:15")).toBeInTheDocument();
      });
    });

    it("clamps a stored lastPage beyond the document's page count", async () => {
      const user = userEvent.setup();
      seedRecentFiles([
        {
          path: "/Papers/paper.pdf",
          name: "paper.pdf",
          openedAt: 1,
          lastPage: 999,
        },
      ]);
      mockRenderer(20);

      await renderApp();
      await user.click(
        screen.getByRole("button", { name: "paper.pdf を開く" }),
      );

      await waitFor(() => {
        expect(screen.getByText("initial-page:20")).toBeInTheDocument();
      });
    });

    it("passes no initialPage when the entry has no stored lastPage", async () => {
      const user = userEvent.setup();
      seedRecentFiles([
        { path: "/Papers/paper.pdf", name: "paper.pdf", openedAt: 1 },
      ]);
      mockRenderer(20);

      await renderApp();
      await user.click(
        screen.getByRole("button", { name: "paper.pdf を開く" }),
      );

      await waitFor(() => {
        expect(screen.getByText("initial-page:none")).toBeInTheDocument();
      });
    });

    it("saves the current page after a debounce, without touching openedAt or order", async () => {
      const user = userEvent.setup();
      seedRecentFiles([
        { path: "/Papers/a.pdf", name: "a.pdf", openedAt: 1 },
        {
          path: "/Papers/b.pdf",
          name: "b.pdf",
          openedAt: 2,
          lastPage: 3,
        },
      ]);
      mockRenderer(20);

      await renderApp();
      await user.click(screen.getByRole("button", { name: "b.pdf を開く" }));
      await screen.findByRole("region", { name: "PDFページ" });

      // `openPath` itself already stamped a fresh `openedAt` (unrelated to
      // this feature) and moved b.pdf to the head via `addRecentFile`; what
      // this test checks is that the debounced page save does not disturb
      // either on top of that.
      const openedAt = storedRecentFiles().find(
        (f) => f.path === "/Papers/b.pdf",
      )?.openedAt;

      await user.click(screen.getByRole("button", { name: "go to page 5" }));
      // Still mid-debounce: the stored value has not moved yet.
      expect(
        storedRecentFiles().find((f) => f.path === "/Papers/b.pdf")?.lastPage,
      ).toBe(3);

      await waitFor(() => {
        expect(
          storedRecentFiles().find((f) => f.path === "/Papers/b.pdf")?.lastPage,
        ).toBe(5);
      });

      const saved = storedRecentFiles();
      expect(saved.map((f) => f.path)).toEqual([
        "/Papers/b.pdf",
        "/Papers/a.pdf",
      ]);
      expect(saved.find((f) => f.path === "/Papers/b.pdf")).toMatchObject({
        lastPage: 5,
        openedAt,
      });
    });

    it("collapses several fast page changes into a single write of the latest page", async () => {
      const user = userEvent.setup();
      seedRecentFiles([{ path: "/Papers/a.pdf", name: "a.pdf", openedAt: 1 }]);
      mockRenderer(20);

      await renderApp();
      await user.click(screen.getByRole("button", { name: "a.pdf を開く" }));
      await screen.findByRole("region", { name: "PDFページ" });

      // Spied on the prototype, not the instance: jsdom's `localStorage` is a
      // Proxy whose own-property assignment silently no-ops, so `vi.spyOn`
      // has to target where `setItem` actually lives to see the calls.
      const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
      setItemSpy.mockClear();

      // Two page changes in quick succession, with no wait between them —
      // the second must reset the debounce rather than queue a second write
      // for the first.
      await user.click(screen.getByRole("button", { name: "go to page 5" }));
      await user.click(screen.getByRole("button", { name: "go to page 9" }));

      await waitFor(() => {
        expect(
          storedRecentFiles().find((f) => f.path === "/Papers/a.pdf")?.lastPage,
        ).toBe(9);
      });
      const recentFilesWrites = setItemSpy.mock.calls.filter(
        ([key]) => key === RECENT_FILES_STORAGE_KEY,
      );
      expect(recentFilesWrites).toHaveLength(1);
      setItemSpy.mockRestore();
    });

    it("flushes the pending page immediately when the document is closed", async () => {
      const user = userEvent.setup();
      seedRecentFiles([{ path: "/Papers/a.pdf", name: "a.pdf", openedAt: 1 }]);
      mockRenderer(20);

      await renderApp();
      await user.click(screen.getByRole("button", { name: "a.pdf を開く" }));
      await screen.findByRole("region", { name: "PDFページ" });

      await user.click(screen.getByRole("button", { name: "go to page 9" }));
      // No debounce wait at all: closing must flush synchronously.
      await user.click(screen.getByRole("button", { name: "← ライブラリ" }));

      expect(
        storedRecentFiles().find((f) => f.path === "/Papers/a.pdf")?.lastPage,
      ).toBe(9);
    });

    it("reopens a document on the page it was closed on, even when closed mid-debounce", async () => {
      const user = userEvent.setup();
      seedRecentFiles([
        { path: "/Papers/a.pdf", name: "a.pdf", openedAt: 1, lastPage: 3 },
      ]);
      mockRenderer(20);

      await renderApp();
      await user.click(screen.getByRole("button", { name: "a.pdf を開く" }));
      await screen.findByText("initial-page:3");

      await user.click(screen.getByRole("button", { name: "go to page 9" }));
      await user.click(screen.getByRole("button", { name: "← ライブラリ" }));
      await user.click(screen.getByRole("button", { name: "a.pdf を開く" }));

      expect(await screen.findByText("initial-page:9")).toBeInTheDocument();
    });

    it("flushes the pending page immediately when the app itself unmounts, before the debounce fires", async () => {
      const user = userEvent.setup();
      seedRecentFiles([{ path: "/Papers/a.pdf", name: "a.pdf", openedAt: 1 }]);
      mockRenderer(20);

      const { unmount } = await renderApp();
      await user.click(screen.getByRole("button", { name: "a.pdf を開く" }));
      await screen.findByRole("region", { name: "PDFページ" });

      await user.click(screen.getByRole("button", { name: "go to page 9" }));
      // Still mid-debounce: unmounting right away must not lose it to a
      // `setRecentFiles` updater React silently drops for a gone component.
      expect(
        storedRecentFiles().find((f) => f.path === "/Papers/a.pdf")?.lastPage,
      ).not.toBe(9);

      unmount();

      expect(
        storedRecentFiles().find((f) => f.path === "/Papers/a.pdf")?.lastPage,
      ).toBe(9);
    });

    it("saves the page under the original path, not a bookmark-resolved one (issue #51)", async () => {
      const user = userEvent.setup();
      seedRecentFiles([
        {
          path: "/Papers/a.pdf",
          name: "a.pdf",
          openedAt: 1,
          bookmark: "encoded-bookmark",
        },
      ]);
      mockRenderer(20);
      // iOS can relocate a picked file's container between launches; the
      // bookmark then resolves to a different path from the one the
      // recent-files entry is keyed under (see `readPdfFileWithBookmark`,
      // `OpenDocument.recentPath`).
      invoke.mockImplementation((command: string) => {
        if (command === "resolve_bookmark") {
          return Promise.resolve("file:///resolved/container/a.pdf");
        }
        if (command === "register_pdf_path") return Promise.resolve(undefined);
        if (command === "api_key_status") return Promise.resolve([]);
        return Promise.resolve(defaultSettings());
      });

      await renderApp();
      await user.click(screen.getByRole("button", { name: "a.pdf を開く" }));
      await screen.findByRole("region", { name: "PDFページ" });

      await user.click(screen.getByRole("button", { name: "go to page 9" }));
      await waitFor(() => {
        expect(
          storedRecentFiles().find((f) => f.path === "/Papers/a.pdf")?.lastPage,
        ).toBe(9);
      });
      // No second entry was created under the resolved path.
      expect(
        storedRecentFiles().some(
          (f) => f.path === "file:///resolved/container/a.pdf",
        ),
      ).toBe(false);
    });
  });

  describe("recording opened files in the recent list", () => {
    beforeEach(() => {
      window.localStorage.setItem(LIBRARY_VIEW_MODE_STORAGE_KEY, "list");
      exists.mockResolvedValue(true);
      readFile.mockResolvedValue(new Uint8Array([1, 2, 3]));
      mockRenderer(20);
      invoke.mockImplementation((command: string) => {
        if (command === "create_bookmark") return Promise.resolve("picked");
        if (command === "resolve_bookmark") return Promise.resolve(null);
        if (command === "register_pdf_path") return Promise.resolve(undefined);
        if (command === "api_key_status") return Promise.resolve([]);
        return Promise.resolve(defaultSettings());
      });
    });

    it("puts a newly picked file at the head of the list, with its bookmark", async () => {
      const user = userEvent.setup();
      seedRecentFiles([
        { path: "/Papers/old.pdf", name: "old.pdf", openedAt: 1 },
      ]);
      openDialog.mockResolvedValue("/Papers/new.pdf");

      await renderApp();
      await user.click(screen.getByRole("button", { name: "PDFを開く" }));
      await screen.findByRole("region", { name: "PDFページ" });

      const [picked, old] = storedRecentFiles();
      expect(picked).toEqual({
        path: "/Papers/new.pdf",
        name: "new.pdf",
        openedAt: expect.any(Number),
        bookmark: "picked",
      });
      expect(picked.openedAt).toBeGreaterThan(1);
      expect(old).toEqual({
        path: "/Papers/old.pdf",
        name: "old.pdf",
        openedAt: 1,
      });
    });

    it("keeps the bookmark and last page of an entry reopened from the list", async () => {
      const user = userEvent.setup();
      seedRecentFiles([
        { path: "/Papers/a.pdf", name: "a.pdf", openedAt: 1 },
        {
          path: "/Papers/b.pdf",
          name: "b.pdf",
          openedAt: 2,
          bookmark: "b-bookmark",
          lastPage: 7,
        },
      ]);

      await renderApp();
      await user.click(screen.getByRole("button", { name: "b.pdf を開く" }));
      await screen.findByRole("region", { name: "PDFページ" });

      const [reopened, other] = storedRecentFiles();
      expect(reopened).toMatchObject({
        path: "/Papers/b.pdf",
        bookmark: "b-bookmark",
        lastPage: 7,
      });
      expect(reopened.openedAt).toBeGreaterThan(2);
      expect(other.path).toBe("/Papers/a.pdf");
    });
  });

  it("renders the Papyrus heading and tagline", async () => {
    await renderApp();

    expect(
      screen.getByRole("heading", { level: 1, name: "Papyrus" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("PDF viewer, built with Tauri + React."),
    ).toBeInTheDocument();
  });

  it("says the recent list is empty when nothing has been opened", async () => {
    await renderApp();

    expect(screen.getByText("まだありません。")).toBeInTheDocument();
  });

  it("lists the recent files stored from a previous session", async () => {
    seedRecentFiles([
      { path: "/Papers/attention.pdf", name: "attention.pdf", openedAt: 1 },
      { path: "/Papers/bert.pdf", name: "bert.pdf", openedAt: 2 },
    ]);

    await renderApp();

    expect(screen.getByText("attention.pdf")).toBeInTheDocument();
    expect(screen.getByText("bert.pdf")).toBeInTheDocument();
  });

  it("removes a recent file from the list and from storage", async () => {
    const user = userEvent.setup();
    seedRecentFiles([
      { path: "/Papers/attention.pdf", name: "attention.pdf", openedAt: 1 },
      { path: "/Papers/bert.pdf", name: "bert.pdf", openedAt: 2 },
    ]);

    await renderApp();
    await user.click(
      screen.getByRole("button", { name: "attention.pdf を一覧から削除" }),
    );

    expect(screen.queryByText("attention.pdf")).not.toBeInTheDocument();
    expect(storedRecentFiles().map((f) => f.path)).toEqual([
      "/Papers/bert.pdf",
    ]);
  });

  it("does nothing when the file picker is cancelled", async () => {
    const user = userEvent.setup();
    openDialog.mockResolvedValue(null);

    await renderApp();
    await user.click(screen.getByRole("button", { name: "PDFを開く" }));

    expect(readFile).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("reports a missing file and drops it from the recent list", async () => {
    const user = userEvent.setup();
    seedRecentFiles([
      { path: "/Papers/gone.pdf", name: "gone.pdf", openedAt: 1 },
    ]);
    exists.mockResolvedValue(false);

    await renderApp();
    await user.click(screen.getByRole("button", { name: "gone.pdf を開く" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "ファイルが見つかりません: /Papers/gone.pdf",
      );
    });
    expect(readFile).not.toHaveBeenCalled();
    expect(storedRecentFiles()).toEqual([]);
  });

  it("keeps a file it cannot read in the recent list and asks to pick it again (issue #118)", async () => {
    const user = userEvent.setup();
    const entry = {
      path: "/Volumes/USB/paper.pdf",
      name: "paper.pdf",
      openedAt: 1,
      lastPage: 12,
    };
    seedRecentFiles([entry]);
    // After a relaunch the picker's permission for a file off the home
    // roots is gone, and plugin-fs rejects instead of answering.
    exists.mockRejectedValue("forbidden path: /Volumes/USB/paper.pdf");

    await renderApp();
    await user.click(screen.getByRole("button", { name: "paper.pdf を開く" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "ファイルを読み込めません。「PDFを開く」から選び直してください: /Volumes/USB/paper.pdf",
      );
    });
    expect(readFile).not.toHaveBeenCalled();
    expect(storedRecentFiles()).toEqual([entry]);
  });

  it("opens the settings from the start screen and closes them again", async () => {
    const user = userEvent.setup();

    await renderApp();
    await user.click(screen.getByRole("button", { name: "設定" }));

    const dialog = await screen.findByRole("dialog", { name: "設定" });
    expect(invoke).toHaveBeenCalledWith("load_settings", undefined);

    await user.click(screen.getByRole("button", { name: "設定を閉じる" }));
    expect(dialog).not.toBeInTheDocument();
  });
});
