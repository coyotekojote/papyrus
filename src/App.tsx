import { useCallback, useEffect, useRef, useState } from "react";
import {
  createBookmarkFor,
  PdfFileMissingError,
  PdfFileUnreadableError,
  pickPdfFile,
  readPdfFileWithBookmark,
  registerPdfPath,
} from "./files/open";
import { fileNameFromPath } from "./files/recent";
import { useRecentFiles } from "./files/use-recent-files";
import {
  loadDefaultRenderer,
  loadPageSizesProgressive,
  type PageSize,
  type PdfDocumentHandle,
} from "./pdf";
import { clearStart, markEnd, markStart } from "./perf/marks";
import { SettingsDialog } from "./settings/SettingsDialog";
import { useSettings } from "./settings/use-settings";
import { StartScreen } from "./StartScreen";
import { PdfViewer } from "./viewer/PdfViewer";

interface OpenDocument {
  doc: PdfDocumentHandle;
  pageSizes: PageSize[];
  path: string;
  name: string;
  /**
   * The original `path` this document was opened from — the key its
   * recent-files entry lives under. `path` above is the bookmark-resolved
   * path (issue #51's `effectivePath`), which can change on every launch on
   * iOS; saving against it would both go stale immediately and miss the
   * entry `path` already dedups the recent-files list on. Everything that
   * persists to the recent-files list (issue #43's page-save included) must
   * key off this field, not `path`.
   */
  recentPath: string;
  /** Page to open the viewer on (issue #43); see {@link PdfViewerProps.initialPage}. */
  initialPage?: number;
}

function describeError(cause: unknown): string {
  if (cause instanceof PdfFileMissingError) {
    return `ファイルが見つかりません: ${cause.path}`;
  }
  if (cause instanceof PdfFileUnreadableError) {
    return `ファイルを読み込めません。「PDFを開く」から選び直してください: ${cause.path}`;
  }
  if (cause instanceof Error) return cause.message;
  return String(cause);
}

function App() {
  const {
    recentFiles,
    rememberRecentFile,
    forgetRecentFile,
    saveLastPage,
    flushLastPage,
  } = useRecentFiles();
  const [openDocument, setOpenDocument] = useState<OpenDocument | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const settings = useSettings();

  /**
   * Mirrors `openDocument` for the callbacks that need the document currently
   * on screen without being re-created for each one — the unmount cleanup and
   * `handlePageChange`, both of which run long after the render that
   * produced the document. Kept in sync from an effect rather than during
   * render (refs must not be written while rendering); the two places that
   * swap the document out — `openPath` and `handleClose` — write it directly
   * as well, so a second call landing before the next commit still sees the
   * first one's result.
   */
  const openDocumentRef = useRef<OpenDocument | null>(null);
  useEffect(() => {
    openDocumentRef.current = openDocument;
  }, [openDocument]);

  /**
   * Aborts the background half of a progressive page-size load (issue #12):
   * the part that keeps fetching after `openPath` has already handed back the
   * first chunk. Set fresh for every `openPath` call, and aborted whenever
   * that load's document stops being the one on screen — a new document
   * opening on top of it, or the reader closing it — so a slow read from a
   * huge PDF does not keep spending cycles once nobody is looking at it.
   */
  const pageSizeAbortRef = useRef<AbortController | null>(null);

  // Release the renderer's document (and its worker state) on teardown.
  useEffect(
    () => () => {
      pageSizeAbortRef.current?.abort();
      void openDocumentRef.current?.doc.destroy();
    },
    [],
  );

  /**
   * `bookmark` is the security-scoped bookmark for `path`, when one exists
   * (issue #11): passed in fresh from `createBookmarkFor` for a newly picked
   * file, or carried over from the recent-files entry for a reopen. Either
   * way it is what lets the file still be readable after an iOS relaunch, and
   * is written back into the recent-files entry so it survives the next one.
   *
   * `lastPage` is the page last read (issue #43), carried over from the
   * recent-files entry the same way — absent for a freshly picked file, which
   * has no reading history yet.
   */
  const openPath = useCallback(
    async (path: string, opts?: { bookmark?: string; lastPage?: number }) => {
      const { bookmark, lastPage } = opts ?? {};
      setBusy(true);
      setError(null);
      try {
        markStart("app:read-file");
        let bytes: Uint8Array;
        let effectivePath: string;
        try {
          ({ bytes, path: effectivePath } = await readPdfFileWithBookmark(
            path,
            bookmark,
          ));
        } catch (cause) {
          // A missing/unreadable file never reaches markEnd below — without
          // this the start mark would sit unmeasured forever, the same
          // problem `clearStart` exists for elsewhere in this codebase.
          clearStart("app:read-file");
          throw cause;
        }
        markEnd("app:read-file");
        try {
          // Lets the sidecar commands (notes/annotations/clips) touch this
          // pdf_path for the rest of the session (issue #40). Non-fatal: the
          // read above already succeeded through plugin-fs, so a failure
          // here must not stop the document from opening — it only means a
          // later sidecar call on this path will fail on its own.
          await registerPdfPath(effectivePath);
        } catch (cause) {
          console.warn("failed to register pdf path for sidecar access", cause);
        }
        const renderer = await loadDefaultRenderer();
        const doc = await renderer.open(bytes);

        // A document opening on top of one still fetching its page sizes in
        // the background must not let that stale load keep running.
        pageSizeAbortRef.current?.abort();
        const pageSizeAbort = new AbortController();
        pageSizeAbortRef.current = pageSizeAbort;

        const { initial: pageSizes, done: pageSizesDone } =
          await loadPageSizesProgressive(doc, {
            signal: pageSizeAbort.signal,
            onProgress: (sizes) => {
              // Guards against a progress callback landing after the reader
              // has already moved on to a different document — the abort
              // above stops new fetches, but one already in flight can still
              // resolve and reach here before the signal is checked again.
              setOpenDocument((current) =>
                current?.doc === doc
                  ? { ...current, pageSizes: sizes }
                  : current,
              );
            },
          });
        // Loading the rest is not on openPath's critical path — the viewer
        // lays out fine with FALLBACK_PAGE_SIZE for pages not read yet, and
        // onProgress above is what carries the real sizes in as they arrive.
        pageSizesDone.catch((cause: unknown) => {
          // A failed background page size never reaches here (loadPageSizes*
          // falls back to FALLBACK_PAGE_SIZE internally), so a rejection here
          // is unexpected — logged rather than silently swallowed, so a bug
          // in that fallback is not invisible, without turning into an
          // unhandled rejection or interrupting the document that already
          // opened successfully.
          console.error("Background page-size load failed unexpectedly", cause);
        });

        // Clamped against *this* document's page count, not trusted as-is:
        // the stored value can predate a shorter revision of the file, or
        // (storage being user-editable) simply be wrong.
        const initialPage =
          lastPage === undefined
            ? undefined
            : Math.min(Math.max(lastPage, 1), Math.max(doc.pageCount, 1));

        const previous = openDocumentRef.current;
        // `name` stays derived from the original `path`, not `effectivePath`:
        // a resolved bookmark URL is percent-encoded (e.g. `%E8%AB%96%E6%96%87.pdf`)
        // and `fileNameFromPath` does not decode it, so the display name would
        // otherwise come out mangled.
        const next: OpenDocument = {
          doc,
          pageSizes,
          path: effectivePath,
          name: fileNameFromPath(path),
          recentPath: path,
          initialPage,
        };
        openDocumentRef.current = next;
        setOpenDocument(next);
        if (previous) void previous.doc.destroy();

        // Keyed on the original `path`, not `effectivePath`: a resolved
        // bookmark URL can change on every launch, so persisting it would
        // both go stale immediately and duplicate the entry `path` already
        // dedups on.
        rememberRecentFile({
          path,
          name: fileNameFromPath(path),
          openedAt: Date.now(),
          ...(bookmark ? { bookmark } : {}),
          // Carried over as-is (not the clamped `initialPage` above), so
          // `rememberRecentFile` — which replaces the whole entry — does not
          // wipe the stored position out for the brief moment before the
          // viewer's own `onPageChange` (mounted with the clamped page)
          // overwrites it for real via `saveLastPage`.
          ...(lastPage !== undefined ? { lastPage } : {}),
        });
      } catch (cause) {
        setError(describeError(cause));
        if (cause instanceof PdfFileMissingError) {
          // A stale entry is worse than no entry: drop it so the list stays real.
          forgetRecentFile(path);
        }
      } finally {
        setBusy(false);
      }
    },
    [rememberRecentFile, forgetRecentFile],
  );

  const handleOpen = useCallback(async () => {
    try {
      const path = await pickPdfFile();
      if (!path) return;
      const bookmark = await createBookmarkFor(path);
      await openPath(path, { bookmark: bookmark ?? undefined });
    } catch (cause) {
      setError(describeError(cause));
    }
  }, [openPath]);

  const handleOpenRecent = useCallback(
    (path: string) => {
      const entry = recentFiles.find((file) => file.path === path);
      void openPath(path, {
        bookmark: entry?.bookmark,
        lastPage: entry?.lastPage,
      });
    },
    [openPath, recentFiles],
  );

  const handleClose = useCallback(() => {
    pageSizeAbortRef.current?.abort();
    // Written now rather than after the debounce, so the start screen the
    // reader lands on already reopens the document on this page.
    flushLastPage();
    openDocumentRef.current = null;
    setOpenDocument((current) => {
      if (current) void current.doc.destroy();
      return null;
    });
  }, [flushLastPage]);

  /**
   * Persists the page the reader is on (issue #43). `openDocumentRef` is read
   * here rather than closed over, since this callback is stable across the
   * document's whole lifetime (`PdfViewer` only takes it once, on mount).
   */
  const handlePageChange = useCallback(
    (page: number) => {
      // `recentPath`, not `path`: `path` is the bookmark-resolved path, which
      // is not the key the recent-files entry lives under (see
      // `OpenDocument.recentPath`).
      const path = openDocumentRef.current?.recentPath;
      if (path) saveLastPage(path, page);
    },
    [saveLastPage],
  );

  /**
   * Stores the width the notes panel was dragged to (issue #76). The viewer
   * only reports a width once a drag has settled, so this is one save per
   * resize rather than one per frame.
   */
  const updateSettings = settings.update;
  const handleNotesPanelWidthChange = useCallback(
    (width: number) => {
      updateSettings((current) => ({ ...current, notesPanelWidth: width }));
    },
    [updateSettings],
  );

  // Rendered over whichever screen is up, so the settings are reachable both
  // before a document is opened and while one is being read.
  const settingsDialog = settingsOpen ? (
    <SettingsDialog
      settings={settings.settings}
      loaded={settings.loaded}
      error={settings.error}
      onChange={settings.update}
      onClose={() => setSettingsOpen(false)}
    />
  ) : null;
  const openSettings = () => setSettingsOpen(true);

  if (openDocument) {
    return (
      <>
        <PdfViewer
          key={openDocument.path}
          doc={openDocument.doc}
          pageSizes={openDocument.pageSizes}
          filePath={openDocument.path}
          fileName={openDocument.name}
          defaultBinding={settings.settings.defaultBinding}
          defaultViewMode={settings.settings.defaultViewMode}
          notesOutlineInsert={settings.settings.notesOutlineInsert}
          notesOutlineFollow={settings.settings.notesOutlineFollow}
          notesPanelWidth={settings.settings.notesPanelWidth}
          onNotesPanelWidthChange={handleNotesPanelWidthChange}
          initialPage={openDocument.initialPage}
          onPageChange={handlePageChange}
          onClose={handleClose}
          onOpenSettings={openSettings}
        />
        {settingsDialog}
      </>
    );
  }

  return (
    <>
      <StartScreen
        recentFiles={recentFiles}
        busy={busy}
        error={error}
        onOpen={() => void handleOpen()}
        onOpenRecent={handleOpenRecent}
        onRemoveRecent={forgetRecentFile}
        onOpenSettings={openSettings}
      />
      {settingsDialog}
    </>
  );
}

export default App;
