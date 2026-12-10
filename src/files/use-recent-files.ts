import { useCallback, useEffect, useRef, useState } from "react";
import {
  addRecentFile,
  loadRecentFiles,
  removeRecentFile,
  saveRecentFiles,
  updateRecentFile,
  type RecentFile,
} from "./recent";

/** How long to wait after the reader stops moving before the current page is
 * written to the recent-files entry (issue #43). Long enough that a fast
 * flick through several pages does not hit storage once per page; short
 * enough that quitting soon after settling still keeps the position. */
export const LAST_PAGE_SAVE_DEBOUNCE_MS = 300;

export interface UseRecentFilesResult {
  recentFiles: readonly RecentFile[];
  /** Puts `file` at the head of the list, replacing any entry for its path. */
  rememberRecentFile(file: RecentFile): void;
  forgetRecentFile(path: string): void;
  /**
   * Records `page` as the last page read in `path`'s entry once
   * {@link LAST_PAGE_SAVE_DEBOUNCE_MS} pass without another call. Leaves the
   * entry's place in the list and its `openedAt` alone.
   */
  saveLastPage(path: string, page: number): void;
  /** Writes the page `saveLastPage` is still waiting on, if any, right now. */
  flushLastPage(): void;
}

/**
 * The recent-files list, read from storage once at mount and written back on
 * every change, including the last page read in each file (issue #43).
 *
 * Every change is computed from `listRef` and written to storage
 * synchronously, not inside a state updater. React drops an updater passed to
 * a state setter once the component has unmounted, so the unmount flush below
 * would silently write nothing. `listRef` is updated in the same call, so a
 * second change before the next render still sees the first.
 */
export function useRecentFiles(): UseRecentFilesResult {
  const [recentFiles, setRecentFiles] = useState<readonly RecentFile[]>(() =>
    loadRecentFiles(window.localStorage),
  );
  const listRef = useRef(recentFiles);

  const commit = useCallback(
    (update: (current: readonly RecentFile[]) => RecentFile[]) => {
      const next = update(listRef.current);
      saveRecentFiles(window.localStorage, next);
      listRef.current = next;
      setRecentFiles(next);
    },
    [],
  );

  /**
   * The page waiting on the debounce. `path` is carried alongside the page:
   * if the reader closes the document (or opens another) before the debounce
   * fires, the write must still land against the document it was read from.
   */
  const pendingPageRef = useRef<{
    path: string;
    page: number;
    timer: number;
  } | null>(null);

  const flushLastPage = useCallback(() => {
    const pending = pendingPageRef.current;
    if (!pending) return;
    pendingPageRef.current = null;
    window.clearTimeout(pending.timer);
    commit((current) =>
      updateRecentFile(current, pending.path, { lastPage: pending.page }),
    );
  }, [commit]);

  const saveLastPage = useCallback(
    (path: string, page: number) => {
      const previous = pendingPageRef.current;
      if (previous) window.clearTimeout(previous.timer);
      pendingPageRef.current = {
        path,
        page,
        timer: window.setTimeout(flushLastPage, LAST_PAGE_SAVE_DEBOUNCE_MS),
      };
    },
    [flushLastPage],
  );

  // A page still waiting when the app goes away would be lost with it.
  useEffect(() => flushLastPage, [flushLastPage]);

  const rememberRecentFile = useCallback(
    (file: RecentFile) => commit((current) => addRecentFile(current, file)),
    [commit],
  );

  const forgetRecentFile = useCallback(
    (path: string) => commit((current) => removeRecentFile(current, path)),
    [commit],
  );

  return {
    recentFiles,
    rememberRecentFile,
    forgetRecentFile,
    saveLastPage,
    flushLastPage,
  };
}
