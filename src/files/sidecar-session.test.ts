import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useSessionView } from "./sidecar-session";

const A = "/papers/a.pdf";
const B = "/papers/b.pdf";

interface View {
  readonly path: string;
  text: string;
}

function newView(path: string): View {
  return { path, text: "" };
}

function session(path: string, closed = false) {
  return { path, closed };
}

describe("useSessionView", () => {
  function mount(path = A) {
    return renderHook(
      ({ path }: { path: string }) => useSessionView(path, newView),
      { initialProps: { path } },
    );
  }

  const append = (more: string) => (current: View) => ({
    ...current,
    text: current.text + more,
  });

  it("starts from the empty view of the document", () => {
    const { result } = mount(A);

    expect(result.current[0]).toEqual({ path: A, text: "" });
  });

  it("applies an open session's update to its document", () => {
    const { result } = mount(A);

    act(() => result.current[1](session(A), append("一")));
    act(() => result.current[1](session(A), append("二")));

    expect(result.current[0]).toEqual({ path: A, text: "一二" });
  });

  it("composes updates made in the same batch on the latest state", () => {
    const { result } = mount(A);

    act(() => {
      result.current[1](session(A), append("一"));
      result.current[1](session(A), append("二"));
    });

    expect(result.current[0].text).toBe("一二");
  });

  it("ignores a closed session, even for the document on screen", () => {
    const { result } = mount(A);

    act(() => result.current[1](session(A, true), append("古い")));

    expect(result.current[0]).toEqual({ path: A, text: "" });
  });

  it("resets to the new document's empty view as soon as the path changes", () => {
    const { result, rerender } = mount(A);
    act(() => result.current[1](session(A), append("一冊目")));

    rerender({ path: B });

    expect(result.current[0]).toEqual({ path: B, text: "" });
  });

  it("ignores an open session whose document is no longer on screen", () => {
    const { result, rerender } = mount(A);
    const left = session(A);
    rerender({ path: B });

    act(() => result.current[1](left, append("一冊目")));

    expect(result.current[0]).toEqual({ path: B, text: "" });
  });

  it("keeps the same show across renders", () => {
    const { result, rerender } = mount(A);
    const first = result.current[1];

    rerender({ path: B });

    expect(result.current[1]).toBe(first);
  });
});
