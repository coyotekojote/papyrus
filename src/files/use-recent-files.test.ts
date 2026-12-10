import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RECENT_FILES_STORAGE_KEY,
  parseRecentFiles,
  type RecentFile,
} from "./recent";
import { LAST_PAGE_SAVE_DEBOUNCE_MS, useRecentFiles } from "./use-recent-files";

const A: RecentFile = {
  path: "/Papers/a.pdf",
  name: "a.pdf",
  openedAt: 1,
  lastPage: 2,
};
const B: RecentFile = { path: "/Papers/b.pdf", name: "b.pdf", openedAt: 2 };

function seed(files: RecentFile[]) {
  window.localStorage.setItem(RECENT_FILES_STORAGE_KEY, JSON.stringify(files));
}

function stored(): RecentFile[] {
  return parseRecentFiles(
    window.localStorage.getItem(RECENT_FILES_STORAGE_KEY),
  );
}

/** Counts writes to the recent-files key from here on. jsdom's
 * `localStorage` ignores own-property spies, so the prototype is spied. */
function countWrites() {
  const spy = vi.spyOn(Storage.prototype, "setItem");
  return () =>
    spy.mock.calls.filter(([key]) => key === RECENT_FILES_STORAGE_KEY).length;
}

beforeEach(() => {
  window.localStorage.clear();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useRecentFiles", () => {
  describe("the list", () => {
    it("starts from the list stored by a previous session", () => {
      seed([A, B]);

      const { result } = renderHook(() => useRecentFiles());

      expect(result.current.recentFiles).toEqual([A, B]);
    });

    it("starts empty when the stored list is not valid JSON", () => {
      window.localStorage.setItem(RECENT_FILES_STORAGE_KEY, "{not json");

      const { result } = renderHook(() => useRecentFiles());

      expect(result.current.recentFiles).toEqual([]);
    });

    it("remembers a file at the head, replacing its earlier entry, on screen and in storage", () => {
      seed([A, B]);
      const { result } = renderHook(() => useRecentFiles());
      const reopenedB = { ...B, openedAt: 50 };

      act(() => result.current.rememberRecentFile(reopenedB));

      expect(result.current.recentFiles).toEqual([reopenedB, A]);
      expect(stored()).toEqual([reopenedB, A]);
    });

    it("forgets a file on screen and in storage", () => {
      seed([A, B]);
      const { result } = renderHook(() => useRecentFiles());

      act(() => result.current.forgetRecentFile(A.path));

      expect(result.current.recentFiles).toEqual([B]);
      expect(stored()).toEqual([B]);
    });

    it("leaves the list as it was when forgetting a path it does not hold", () => {
      seed([A, B]);
      const { result } = renderHook(() => useRecentFiles());

      act(() => result.current.forgetRecentFile("/Papers/missing.pdf"));

      expect(result.current.recentFiles).toEqual([A, B]);
      expect(stored()).toEqual([A, B]);
    });

    it("applies two changes made before the next render on top of each other", () => {
      seed([A, B]);
      const { result } = renderHook(() => useRecentFiles());
      const C: RecentFile = {
        path: "/Papers/c.pdf",
        name: "c.pdf",
        openedAt: 3,
      };

      act(() => {
        result.current.rememberRecentFile(C);
        result.current.forgetRecentFile(A.path);
      });

      expect(result.current.recentFiles).toEqual([C, B]);
      expect(stored()).toEqual([C, B]);
    });

    it("keeps the change on screen when storage refuses the write", () => {
      seed([A]);
      const { result } = renderHook(() => useRecentFiles());
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("full", "QuotaExceededError");
      });

      act(() => result.current.rememberRecentFile(B));

      expect(result.current.recentFiles).toEqual([B, A]);
      expect(stored()).toEqual([A]);
    });
  });

  describe("saving the last page", () => {
    it("writes the page only once the debounce has fully elapsed, keeping order and openedAt", () => {
      seed([A, B]);
      const { result } = renderHook(() => useRecentFiles());

      act(() => result.current.saveLastPage(A.path, 9));
      act(() => vi.advanceTimersByTime(LAST_PAGE_SAVE_DEBOUNCE_MS - 1));

      expect(stored()[0].lastPage).toBe(2);
      expect(result.current.recentFiles[0].lastPage).toBe(2);

      act(() => vi.advanceTimersByTime(1));

      expect(stored()).toEqual([{ ...A, lastPage: 9 }, B]);
      expect(result.current.recentFiles).toEqual([{ ...A, lastPage: 9 }, B]);
    });

    it("restarts the debounce on each call and writes only the latest page", () => {
      seed([A]);
      const { result } = renderHook(() => useRecentFiles());
      const writes = countWrites();

      act(() => result.current.saveLastPage(A.path, 5));
      act(() => vi.advanceTimersByTime(LAST_PAGE_SAVE_DEBOUNCE_MS - 1));
      act(() => result.current.saveLastPage(A.path, 9));
      act(() => vi.advanceTimersByTime(LAST_PAGE_SAVE_DEBOUNCE_MS - 1));

      expect(writes()).toBe(0);

      act(() => vi.advanceTimersByTime(1));

      expect(writes()).toBe(1);
      expect(stored()[0].lastPage).toBe(9);
    });

    it("adds no entry when the path is not in the list", () => {
      seed([A]);
      const { result } = renderHook(() => useRecentFiles());

      act(() => result.current.saveLastPage("/Papers/missing.pdf", 4));
      act(() => vi.advanceTimersByTime(LAST_PAGE_SAVE_DEBOUNCE_MS));

      expect(result.current.recentFiles).toEqual([A]);
      expect(stored()).toEqual([A]);
    });

    it("writes the waiting page at once on flush", () => {
      seed([A]);
      const { result } = renderHook(() => useRecentFiles());
      const writes = countWrites();

      act(() => result.current.saveLastPage(A.path, 9));
      act(() => result.current.flushLastPage());

      expect(stored()[0].lastPage).toBe(9);
      expect(result.current.recentFiles[0].lastPage).toBe(9);
      expect(writes()).toBe(1);
    });

    it("gives a page saved after a flush its own full debounce", () => {
      seed([A]);
      const { result } = renderHook(() => useRecentFiles());

      act(() => result.current.saveLastPage(A.path, 5));
      act(() => vi.advanceTimersByTime(100));
      act(() => result.current.flushLastPage());
      act(() => result.current.saveLastPage(A.path, 9));
      act(() => vi.advanceTimersByTime(LAST_PAGE_SAVE_DEBOUNCE_MS - 1));

      expect(stored()[0].lastPage).toBe(5);

      act(() => vi.advanceTimersByTime(1));

      expect(stored()[0].lastPage).toBe(9);
    });

    it("writes nothing on flush when no page is waiting", () => {
      seed([A]);
      const { result } = renderHook(() => useRecentFiles());
      const writes = countWrites();

      act(() => result.current.flushLastPage());

      expect(writes()).toBe(0);
      expect(stored()).toEqual([A]);
    });

    it("writes the waiting page when unmounted before the debounce fires", () => {
      seed([A]);
      const { result, unmount } = renderHook(() => useRecentFiles());
      const writes = countWrites();

      act(() => result.current.saveLastPage(A.path, 9));
      unmount();

      expect(stored()[0].lastPage).toBe(9);

      vi.advanceTimersByTime(LAST_PAGE_SAVE_DEBOUNCE_MS);

      expect(writes()).toBe(1);
    });
  });
});
