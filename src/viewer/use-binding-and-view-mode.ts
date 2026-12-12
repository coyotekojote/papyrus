import { useCallback, useState } from "react";
import { defaultViewModeForScreen } from "./responsive";
import type { Binding, ViewMode } from "./spreads";

export interface UseBindingAndViewModeOptions {
  /** How documents are laid out, from the app settings (issue #9). */
  defaultBinding: Binding;
  defaultViewMode: ViewMode;
  /** Whether the compact layout (issue #11) is in force. */
  isCompact: boolean;
}

export interface UseBindingAndViewModeResult {
  viewMode: ViewMode;
  binding: Binding;
  /** The toolbar's 単ページ / 見開き button. */
  toggleViewMode: () => void;
  /** The toolbar's 左綴じ / 右綴じ button. */
  toggleBinding: () => void;
}

/**
 * How the pages are laid out (issue #9): one at a time or in two-page
 * spreads, bound on the left or on the right.
 */
export function useBindingAndViewMode({
  defaultBinding,
  defaultViewMode,
  isCompact,
}: UseBindingAndViewModeOptions): UseBindingAndViewModeResult {
  // Where the document starts; the toolbar then overrides both for this
  // document only. Changing the setting takes them back over (see below).
  const [viewMode, setViewMode] = useState<ViewMode>(() =>
    defaultViewModeForScreen(defaultViewMode, isCompact),
  );
  const [binding, setBinding] = useState<Binding>(defaultBinding);

  // Changing the setting is a deliberate act on the app, so it lands on the
  // document being read as well — waiting for the next one to open would look
  // like the setting did nothing. Only a change moves these: the toolbar's own
  // toggles stand until the reader touches the setting again. The previously
  // applied value is kept in state and compared while rendering (React's
  // "adjusting state when a prop changes" pattern) rather than from an effect,
  // which would show the document in the old mode for a frame first.
  const [appliedBinding, setAppliedBinding] = useState(defaultBinding);
  if (appliedBinding !== defaultBinding) {
    setAppliedBinding(defaultBinding);
    setBinding(defaultBinding);
  }
  // Also re-applies when the screen crosses the compact breakpoint (a window
  // resize, an iPad rotating): a spread that no longer fits is dropped back
  // to single, and single goes back to the setting once there is room again.
  const defaultViewModeHere = defaultViewModeForScreen(
    defaultViewMode,
    isCompact,
  );
  const [appliedViewMode, setAppliedViewMode] = useState(defaultViewModeHere);
  if (appliedViewMode !== defaultViewModeHere) {
    setAppliedViewMode(defaultViewModeHere);
    setViewMode(defaultViewModeHere);
  }

  const toggleViewMode = useCallback(() => {
    setViewMode((mode) => (mode === "single" ? "spread" : "single"));
  }, []);
  const toggleBinding = useCallback(() => {
    setBinding((current) => (current === "left" ? "right" : "left"));
  }, []);

  return { viewMode, binding, toggleViewMode, toggleBinding };
}
