/** The page element (carrying `data-page`) around a DOM node, if any. */
export function closestPage(node: Node | null): HTMLElement | null {
  const element =
    node instanceof Element ? node : (node?.parentElement ?? null);
  return element?.closest<HTMLElement>(".page[data-page]") ?? null;
}
