import { act, renderHook } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { describe, expect, it } from "vitest";
import {
  useBindingAndViewMode,
  type UseBindingAndViewModeOptions,
} from "./use-binding-and-view-mode";

function renderLayout(overrides: Partial<UseBindingAndViewModeOptions> = {}) {
  let props: UseBindingAndViewModeOptions = {
    defaultBinding: "left",
    defaultViewMode: "single",
    isCompact: false,
    ...overrides,
  };
  /** What each commit put on screen, in order. */
  const commits: string[] = [];
  const hook = renderHook(
    (options: UseBindingAndViewModeOptions) => {
      const layout = useBindingAndViewMode(options);
      useLayoutEffect(() => {
        commits.push(`${layout.binding}/${layout.viewMode}`);
      });
      return layout;
    },
    { initialProps: props },
  );
  return {
    result: hook.result,
    commits,
    /** Re-renders with the given options changed and the rest as they were. */
    change(next: Partial<UseBindingAndViewModeOptions> = {}) {
      props = { ...props, ...next };
      hook.rerender(props);
    },
  };
}

type Hook = ReturnType<typeof renderLayout>["result"];

function shown(result: Hook) {
  return { binding: result.current.binding, viewMode: result.current.viewMode };
}

describe("useBindingAndViewMode", () => {
  describe("where it starts", () => {
    it("starts at the binding and view mode in the settings", () => {
      expect(
        shown(
          renderLayout({ defaultBinding: "right", defaultViewMode: "spread" })
            .result,
        ),
      ).toEqual({ binding: "right", viewMode: "spread" });
      expect(
        shown(
          renderLayout({ defaultBinding: "left", defaultViewMode: "single" })
            .result,
        ),
      ).toEqual({ binding: "left", viewMode: "single" });
    });

    it("starts a spread setting as single pages on a compact screen, binding as set", () => {
      const { result } = renderLayout({
        defaultBinding: "right",
        defaultViewMode: "spread",
        isCompact: true,
      });

      expect(shown(result)).toEqual({ binding: "right", viewMode: "single" });
    });
  });

  describe("the toolbar", () => {
    it("switches the view mode between single pages and spreads", () => {
      const { result } = renderLayout({ defaultViewMode: "single" });

      act(() => result.current.toggleViewMode());
      expect(shown(result)).toEqual({ binding: "left", viewMode: "spread" });

      act(() => result.current.toggleViewMode());
      expect(shown(result)).toEqual({ binding: "left", viewMode: "single" });
    });

    it("switches the binding between left and right", () => {
      const { result } = renderLayout({ defaultBinding: "left" });

      act(() => result.current.toggleBinding());
      expect(shown(result)).toEqual({ binding: "right", viewMode: "single" });

      act(() => result.current.toggleBinding());
      expect(shown(result)).toEqual({ binding: "left", viewMode: "single" });
    });

    it("counts every press when several land before the next render", () => {
      const { result } = renderLayout();

      act(() => {
        result.current.toggleBinding();
        result.current.toggleBinding();
        result.current.toggleViewMode();
        result.current.toggleViewMode();
      });
      expect(shown(result)).toEqual({ binding: "left", viewMode: "single" });

      act(() => {
        result.current.toggleBinding();
        result.current.toggleBinding();
        result.current.toggleBinding();
        result.current.toggleViewMode();
        result.current.toggleViewMode();
        result.current.toggleViewMode();
      });
      expect(shown(result)).toEqual({ binding: "right", viewMode: "spread" });
    });

    it("still allows spreads on a compact screen", () => {
      const { result } = renderLayout({
        defaultViewMode: "spread",
        isCompact: true,
      });

      act(() => result.current.toggleViewMode());

      expect(result.current.viewMode).toBe("spread");
    });
  });

  describe("a change to the settings", () => {
    it("applies to the document already open", () => {
      const { result, change } = renderLayout();

      change({ defaultBinding: "right", defaultViewMode: "spread" });
      expect(shown(result)).toEqual({ binding: "right", viewMode: "spread" });

      change({ defaultBinding: "left", defaultViewMode: "single" });
      expect(shown(result)).toEqual({ binding: "left", viewMode: "single" });
    });

    it("commits the new layout in the same render, never a frame of the old one", () => {
      const { commits, change } = renderLayout();

      change({ defaultBinding: "right", defaultViewMode: "spread" });

      expect(commits).toEqual(["left/single", "right/spread"]);
    });

    it("leaves the reader's choices alone through re-renders with the same settings", () => {
      const { result, change } = renderLayout();
      act(() => {
        result.current.toggleBinding();
        result.current.toggleViewMode();
      });

      change();
      change({ defaultBinding: "left", defaultViewMode: "single" });

      expect(shown(result)).toEqual({ binding: "right", viewMode: "spread" });
    });

    it("hands control back to the setting, even when it first moves to what the reader chose", () => {
      const { result, change } = renderLayout({ defaultBinding: "left" });
      act(() => result.current.toggleBinding());

      change({ defaultBinding: "right" });
      expect(result.current.binding).toBe("right");

      change({ defaultBinding: "left" });
      expect(result.current.binding).toBe("left");
    });

    it("leaves the view mode the reader chose when only the binding setting changes", () => {
      const { result, change } = renderLayout();
      act(() => result.current.toggleViewMode());

      change({ defaultBinding: "right" });

      expect(shown(result)).toEqual({ binding: "right", viewMode: "spread" });
    });

    it("leaves the binding the reader chose when only the view mode setting changes", () => {
      const { result, change } = renderLayout();
      act(() => result.current.toggleBinding());

      change({ defaultViewMode: "spread" });

      expect(shown(result)).toEqual({ binding: "right", viewMode: "spread" });
    });
  });

  describe("the screen crossing the compact breakpoint", () => {
    it("drops a spread setting to single pages, and spreads them again once there is room", () => {
      const { result, commits, change } = renderLayout({
        defaultViewMode: "spread",
      });

      change({ isCompact: true });
      expect(result.current.viewMode).toBe("single");

      change({ isCompact: false });
      expect(result.current.viewMode).toBe("spread");
      expect(commits).toEqual(["left/spread", "left/single", "left/spread"]);
    });

    it("replaces the single pages the reader chose with the spread setting once the screen is wide again", () => {
      const { result, change } = renderLayout({ defaultViewMode: "spread" });
      act(() => result.current.toggleViewMode());

      change({ isCompact: true });
      expect(result.current.viewMode).toBe("single");

      change({ isCompact: false });
      expect(result.current.viewMode).toBe("spread");
    });

    it("leaves a spread the reader chose in place when the setting is single, since the setting resolves to single either way", () => {
      const { result, change } = renderLayout({ defaultViewMode: "single" });
      act(() => result.current.toggleViewMode());

      change({ isCompact: true });

      expect(result.current.viewMode).toBe("spread");
    });

    it("ignores a view mode setting change on a compact screen", () => {
      const { result, change } = renderLayout({
        defaultViewMode: "single",
        isCompact: true,
      });

      change({ defaultViewMode: "spread" });
      expect(result.current.viewMode).toBe("single");

      act(() => result.current.toggleViewMode());
      change({ defaultViewMode: "single" });
      expect(result.current.viewMode).toBe("spread");
    });

    it("applies a spread setting changed in the same render the screen widens", () => {
      const { result, change } = renderLayout({
        defaultViewMode: "single",
        isCompact: true,
      });

      change({ defaultViewMode: "spread", isCompact: false });

      expect(result.current.viewMode).toBe("spread");
    });

    it("does not touch the binding", () => {
      const { result, change } = renderLayout({ defaultBinding: "left" });
      act(() => result.current.toggleBinding());

      change({ isCompact: true });
      change({ isCompact: false });

      expect(result.current.binding).toBe("right");
    });
  });
});
