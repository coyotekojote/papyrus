import { act, fireEvent, renderHook, waitFor } from "@testing-library/react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveClip } from "../files/sidecar";
import type { PdfDocumentHandle } from "../pdf";
import {
  useClipping,
  type UseClippingOptions,
  type UseClippingResult,
} from "./use-clipping";

vi.mock("../files/sidecar", async (importActual) => {
  const actual = await importActual<typeof import("../files/sidecar")>();
  return { ...actual, saveClip: vi.fn() };
});

const PDF_PATH = "/papers/paper.pdf";
/** Three bytes, so the base64 handed to `saveClip` is a known "AQID". */
const PNG = new Blob([new Uint8Array([1, 2, 3])]);
const REGION = { x: 0.1, y: 0.1, w: 0.5, h: 0.5 };

const LOADING_DECLINED = "メモをまだ読み込めていないため、切り取りできません";
const CONFLICT_DECLINED =
  "メモが競合しています。どちらを残すか選んでから切り取ってください";

let body: HTMLElement;
let page: HTMLElement;
/** A text span on the page: what a press usually lands on. */
let pageText: HTMLElement;

beforeEach(() => {
  vi.mocked(saveClip).mockReset();
  vi.mocked(saveClip).mockResolvedValue("clips/clip-0001.png");

  body = document.createElement("div");
  body.getBoundingClientRect = () => ({ left: 20, top: 10 }) as DOMRect;
  page = document.createElement("div");
  page.className = "page";
  page.dataset.page = "3";
  page.getBoundingClientRect = () =>
    ({ left: 100, top: 50, width: 200, height: 400 }) as DOMRect;
  pageText = document.createElement("span");
  page.append(pageText);
  body.append(page);
  document.body.append(body);
});

afterEach(() => {
  body.remove();
});

function fakeDoc() {
  return {
    pageCount: 3,
    getPageSize: vi.fn(),
    renderPage: vi.fn(),
    renderRegion: vi.fn(async () => PNG),
    renderTextLayer: vi.fn(),
    getOutline: vi.fn(),
    destroy: vi.fn(),
  } satisfies PdfDocumentHandle;
}

function renderClipping(overrides: Partial<UseClippingOptions> = {}) {
  const doc = fakeDoc();
  const options = {
    doc,
    filePath: PDF_PATH,
    annotations: { loaded: true, addClip: vi.fn() },
    notes: { loaded: true, conflict: null as string | null },
    bodyRef: { current: body as HTMLElement | null },
    openNotes: vi.fn(),
    insertImage: vi.fn(),
    ...overrides,
  };
  const hook = renderHook((props: UseClippingOptions) => useClipping(props), {
    initialProps: options,
  });
  return { ...hook, doc, options };
}

/** A press as React hands it to `beginClipDrag`. */
function press(target: EventTarget, x: number, y: number) {
  const preventDefault = vi.fn();
  const event = {
    target,
    clientX: x,
    clientY: y,
    preventDefault,
  } as unknown as ReactPointerEvent;
  return { event, preventDefault };
}

function pointer(type: string, x: number, y: number) {
  fireEvent(window, new MouseEvent(type, { clientX: x, clientY: y }));
}

/** Drags across page 3 from (120, 90) to (220, 290): `REGION` on the page. */
async function dragRegion(
  result: { current: UseClippingResult },
  to = { x: 220, y: 290 },
) {
  act(() => result.current.beginClipDrag(press(pageText, 120, 90).event));
  pointer("pointermove", to.x, to.y);
  await act(async () => pointer("pointerup", to.x, to.y));
}

/** Makes the next call of `fn` wait until the returned `finish` is called. */
function holdNextCall<T>(fn: {
  mockImplementationOnce(impl: () => Promise<T>): unknown;
}) {
  let finish: (value: T) => void = () => {};
  fn.mockImplementationOnce(
    () =>
      new Promise<T>((resolve) => {
        finish = resolve;
      }),
  );
  return (value: T) => act(async () => finish(value));
}

describe("useClipping", () => {
  it("measures a drag against the page under the pointer and follows it", () => {
    const { result } = renderClipping();
    const { event, preventDefault } = press(pageText, 120, 90);

    act(() => result.current.beginClipDrag(event));

    expect(preventDefault).toHaveBeenCalled();
    expect(result.current.drag).toEqual({
      page: 3,
      pageRect: { left: 100, top: 50, width: 200, height: 400 },
      origin: { x: 20, y: 10 },
      start: { x: 120, y: 90 },
      current: { x: 120, y: 90 },
    });

    pointer("pointermove", 220, 290);

    expect(result.current.drag?.current).toEqual({ x: 220, y: 290 });
    expect(result.current.drag?.start).toEqual({ x: 120, y: 90 });
  });

  it("cuts the region, saves it, records it and hands it to the note", async () => {
    const { result, doc, options } = renderClipping();

    await dragRegion(result);

    await waitFor(() => expect(options.insertImage).toHaveBeenCalledTimes(1));
    expect(doc.renderRegion).toHaveBeenCalledWith(3, {
      rect: REGION,
      signal: expect.any(AbortSignal),
    });
    expect(saveClip).toHaveBeenCalledWith(PDF_PATH, "AQID");
    const clip = {
      id: expect.any(String),
      page: 3,
      rect: REGION,
      file: "clips/clip-0001.png",
      createdAt: expect.any(String),
    };
    expect(options.annotations.addClip).toHaveBeenCalledWith(clip);
    expect(options.insertImage).toHaveBeenCalledWith(clip);
    expect(options.openNotes).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({
      drag: null,
      clipping: false,
      clipError: null,
    });
  });

  it("reports a cut as running until its file is written", async () => {
    const { result, doc } = renderClipping();
    const finishRender = holdNextCall<Blob>(doc.renderRegion);

    await dragRegion(result);
    expect(result.current.clipping).toBe(true);

    await finishRender(PNG);

    await waitFor(() => expect(result.current.clipping).toBe(false));
    expect(saveClip).toHaveBeenCalledTimes(1);
  });

  it("refuses a new drag while a cut is running", async () => {
    const { result, doc } = renderClipping();
    const finishRender = holdNextCall<Blob>(doc.renderRegion);
    await dragRegion(result);
    const { event, preventDefault } = press(pageText, 130, 100);

    act(() => result.current.beginClipDrag(event));

    expect(result.current.drag).toBeNull();
    expect(preventDefault).not.toHaveBeenCalled();
    await finishRender(PNG);
    await waitFor(() => expect(result.current.clipping).toBe(false));
  });

  it("ignores a press that is not on a page", () => {
    const { result } = renderClipping();
    const { event, preventDefault } = press(body, 120, 90);

    act(() => result.current.beginClipDrag(event));

    expect(result.current.drag).toBeNull();
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it("ignores a press on a page that has no size yet", () => {
    page.getBoundingClientRect = () =>
      ({ left: 100, top: 50, width: 0, height: 400 }) as DOMRect;
    const { result } = renderClipping();

    act(() => result.current.beginClipDrag(press(pageText, 120, 90).event));

    expect(result.current.drag).toBeNull();
  });

  it("ignores a press before the viewer body is mounted", () => {
    const { result } = renderClipping({ bodyRef: { current: null } });

    act(() => result.current.beginClipDrag(press(pageText, 120, 90).event));

    expect(result.current.drag).toBeNull();
  });

  it("cuts nothing for a drag under 1% of the page, and says nothing", async () => {
    const { result, doc } = renderClipping();

    // 1px of a 200px-wide page is 0.5%.
    await dragRegion(result, { x: 121, y: 290 });

    expect(result.current.drag).toBeNull();
    expect(doc.renderRegion).not.toHaveBeenCalled();
    expect(result.current.clipError).toBeNull();
  });

  it("ends the drag on pointercancel without cutting", () => {
    const { result, doc } = renderClipping();
    act(() => result.current.beginClipDrag(press(pageText, 120, 90).event));

    pointer("pointercancel", 0, 0);
    pointer("pointerup", 220, 290);

    expect(result.current.drag).toBeNull();
    expect(doc.renderRegion).not.toHaveBeenCalled();
  });

  it("drops the drag in progress when the mode is switched", () => {
    const { result } = renderClipping();
    act(() => result.current.toggleClipMode());
    act(() => result.current.beginClipDrag(press(pageText, 120, 90).event));

    act(() => result.current.toggleClipMode());

    expect(result.current.clipMode).toBe(false);
    expect(result.current.drag).toBeNull();
  });

  it("leaves the drag alone for keys other than Escape", () => {
    const { result } = renderClipping();
    act(() => result.current.toggleClipMode());
    act(() => result.current.beginClipDrag(press(pageText, 120, 90).event));

    fireEvent.keyDown(window, { key: "Enter" });

    expect(result.current.drag).not.toBeNull();
    expect(result.current.clipMode).toBe(true);
  });

  it("refuses to cut before the annotations have loaded, without opening the note", async () => {
    const { result, doc, options } = renderClipping({
      annotations: { loaded: false, addClip: vi.fn() },
    });

    await dragRegion(result);

    expect(result.current.clipError).toBe(
      "注釈をまだ読み込めていないため、切り取りを保存できません",
    );
    expect(doc.renderRegion).not.toHaveBeenCalled();
    expect(options.openNotes).not.toHaveBeenCalled();
  });

  it.each([
    ["still loading", { loaded: false, conflict: null }, LOADING_DECLINED],
    [
      "in conflict",
      { loaded: true, conflict: "別の端末の内容" },
      CONFLICT_DECLINED,
    ],
  ])(
    "declines the cut up front while the note is %s, and opens it",
    async (_state, notes, message) => {
      const { result, doc, options } = renderClipping({ notes });

      await dragRegion(result);

      expect(result.current.clipError).toBe(message);
      expect(options.openNotes).toHaveBeenCalledTimes(1);
      expect(doc.renderRegion).not.toHaveBeenCalled();
    },
  );

  it("writes nothing when the note goes into conflict while the region renders", async () => {
    const { result, doc, options, rerender } = renderClipping();
    const finishRender = holdNextCall<Blob>(doc.renderRegion);
    await dragRegion(result);

    rerender({
      ...options,
      notes: { loaded: true, conflict: "別の端末の内容" },
    });
    await finishRender(PNG);

    await waitFor(() => expect(result.current.clipping).toBe(false));
    expect(result.current.clipError).toBe(CONFLICT_DECLINED);
    expect(options.openNotes).toHaveBeenCalledTimes(1);
    expect(saveClip).not.toHaveBeenCalled();
    expect(options.annotations.addClip).not.toHaveBeenCalled();
  });

  it.each([
    [
      "in conflict",
      { loaded: true, conflict: "別の端末の内容" },
      "切り取りは保存しました。ただしメモが競合しているため、画像を挿入できませんでした",
    ],
    [
      "no longer loaded",
      { loaded: false, conflict: null },
      "切り取りは保存しました。ただしメモを読み込めていないため、画像を挿入できませんでした",
    ],
  ])(
    "keeps a clip already written but skips the image when the note is %s",
    async (_state, notes, message) => {
      const { result, options, rerender } = renderClipping();
      const finishSave = holdNextCall<string>(vi.mocked(saveClip));
      await dragRegion(result);
      await waitFor(() => expect(saveClip).toHaveBeenCalled());

      rerender({ ...options, notes });
      await finishSave("clips/clip-0001.png");

      await waitFor(() => expect(result.current.clipping).toBe(false));
      expect(options.annotations.addClip).toHaveBeenCalledWith(
        expect.objectContaining({ page: 3, file: "clips/clip-0001.png" }),
      );
      expect(options.insertImage).not.toHaveBeenCalled();
      expect(result.current.clipError).toBe(message);
      expect(options.openNotes).toHaveBeenCalledTimes(1);
    },
  );

  it("reports a failed render by its message", async () => {
    const { result, doc } = renderClipping();
    doc.renderRegion.mockRejectedValueOnce(new Error("描画できません"));

    await dragRegion(result);

    await waitFor(() =>
      expect(result.current.clipError).toBe("描画できません"),
    );
    expect(result.current.clipping).toBe(false);
    expect(saveClip).not.toHaveBeenCalled();
  });

  it("reports a failure that is not an Error as its text", async () => {
    vi.mocked(saveClip).mockRejectedValueOnce("Sidecar io: 書けません");
    const { result, options } = renderClipping();

    await dragRegion(result);

    await waitFor(() =>
      expect(result.current.clipError).toBe("Sidecar io: 書けません"),
    );
    expect(options.annotations.addClip).not.toHaveBeenCalled();
  });

  it("clears the last error when a new drag starts", async () => {
    const { result } = renderClipping({
      annotations: { loaded: false, addClip: vi.fn() },
    });
    await dragRegion(result);
    expect(result.current.clipError).not.toBeNull();

    act(() => result.current.beginClipDrag(press(pageText, 120, 90).event));

    expect(result.current.clipError).toBeNull();
  });
});
