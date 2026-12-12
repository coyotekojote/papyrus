import { useCallback, useState } from "react";

/**
 * The parts of keeping one sidecar file of the open document in step with
 * disk that use-notes and use-annotations share (issue #124). What differs —
 * what counts as unsaved, and how a conflict is settled — stays in each hook.
 */

/**
 * A hook's on-screen state, tagged with the document it describes, and
 * `show`, through which a session changes it.
 *
 * Switching documents resets the state while rendering (React's "adjusting
 * state when a prop changes" pattern) rather than from an effect: an effect
 * runs after the browser has already been handed a frame, so the previous
 * document's contents would show for that frame under the new document's name.
 *
 * `show` applies an update only while `session` is open and its document is
 * the one on screen. The path is checked against the state React is actually
 * holding rather than anything captured when the work started: `pdfPath` can
 * move on several renders before an effect — or its cleanup — gets to run, so
 * the session can still be open while the screen already shows another
 * document. `closed` covers the reverse: the reader left and came back, so the
 * screen shows the same path again, but a newer session owns it.
 */
export function useSessionView<V extends { readonly path: string }>(
  pdfPath: string,
  newView: (path: string) => V,
): [
  view: V,
  show: (
    session: { readonly path: string; readonly closed: boolean },
    update: (current: V) => V,
  ) => void,
] {
  const [view, setView] = useState(() => newView(pdfPath));
  if (view.path !== pdfPath) setView(newView(pdfPath));

  const show = useCallback(
    (
      session: { readonly path: string; readonly closed: boolean },
      update: (current: V) => V,
    ) => {
      if (session.closed) return;
      setView((current) =>
        current.path === session.path ? update(current) : current,
      );
    },
    [],
  );
  return [view, show];
}
