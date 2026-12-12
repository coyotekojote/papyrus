import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SidecarConflictError, sidecarStatus } from "./sidecar";
import {
  errorMessage,
  newSidecarSession,
  readIfChanged,
  saveSidecar,
  useSessionView,
  type SavePolicy,
  type SidecarFile,
  type SidecarSession,
} from "./sidecar-session";

vi.mock("./sidecar", async (importActual) => {
  const actual = await importActual<typeof import("./sidecar")>();
  return { ...actual, sidecarStatus: vi.fn() };
});

const A = "/papers/a.pdf";
const B = "/papers/b.pdf";

function conflict() {
  return new SidecarConflictError("notes.md");
}

/** A sidecar file whose reads and writes the test scripts. */
function scriptedFile() {
  const load = vi.fn<SidecarFile<string>["load"]>();
  const save = vi.fn<SidecarFile<string>["save"]>();
  const file: SidecarFile<string> = {
    load,
    save,
    modifiedAtMs: (status) => status.notesModifiedAtMs,
    giveUpMessage: "保存をあきらめました",
  };
  return { file, load, save };
}

function loadedSession(value: string, modifiedAtMs: number | null) {
  const session: SidecarSession<string> = newSidecarSession(A, "");
  session.loaded = true;
  session.persisted = { value, modifiedAtMs };
  return session;
}

/**
 * Writes each of `queue` in turn, dropping it once it is on disk, and logs
 * what the save loop told it. `onConflict` answers each conflict.
 */
function queuePolicy(
  queue: string[],
  onConflict: (disk: string, before: string) => boolean = () => true,
) {
  const log: string[] = [];
  const policy: SavePolicy<string> = {
    next: () => {
      const value = queue[0];
      if (value === undefined) return null;
      return {
        value,
        saved: () => {
          queue.shift();
          log.push(`saved ${value}`);
        },
      };
    },
    conflicted: (disk, before) => {
      log.push(`conflicted ${disk} (was ${before})`);
      return onConflict(disk, before);
    },
    failed: (reason) => log.push(`failed ${reason}`),
  };
  return { policy, log };
}

describe("newSidecarSession", () => {
  it("starts open and unloaded, holding the empty value with no mtime", async () => {
    const session = newSidecarSession(A, "空");

    expect(session).toMatchObject({
      path: A,
      loaded: false,
      closed: false,
      persisted: { value: "空", modifiedAtMs: null },
    });
    await expect(session.flush).resolves.toBeUndefined();
  });
});

describe("errorMessage", () => {
  it.each([
    [new Error("読めません"), "読めません"],
    [conflict(), "Sidecar file changed on disk: notes.md"],
    ["文字列の理由", "文字列の理由"],
    [42, "42"],
    [undefined, "undefined"],
    [{ kind: "io" }, "[object Object]"],
  ])("turns %o into %s", (cause, expected) => {
    expect(errorMessage(cause)).toBe(expected);
  });
});

describe("saveSidecar", () => {
  it("writes each value on the mtime of the one before, until nothing is left", async () => {
    const { file, save } = scriptedFile();
    save.mockResolvedValueOnce(101).mockResolvedValueOnce(102);
    const session = loadedSession("", 100);
    const { policy, log } = queuePolicy(["一", "一二"]);

    await saveSidecar(session, file, policy);

    expect(save.mock.calls).toEqual([
      [A, "一", 100],
      [A, "一二", 101],
    ]);
    expect(session.persisted).toEqual({ value: "一二", modifiedAtMs: 102 });
    expect(log).toEqual(["saved 一", "saved 一二"]);
  });

  it("writes nothing when the policy has nothing to write", async () => {
    const { file, save, load } = scriptedFile();
    const session = loadedSession("既存", 100);
    const { policy, log } = queuePolicy([]);

    await saveSidecar(session, file, policy);

    expect(save).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    expect(session.persisted).toEqual({ value: "既存", modifiedAtMs: 100 });
    expect(log).toEqual([]);
  });

  it("presents no mtime for a file that does not exist yet", async () => {
    const { file, save } = scriptedFile();
    save.mockResolvedValueOnce(1);
    const session = loadedSession("", null);

    await saveSidecar(session, file, queuePolicy(["最初の一行"]).policy);

    expect(save).toHaveBeenCalledWith(A, "最初の一行", null);
    expect(session.persisted).toEqual({ value: "最初の一行", modifiedAtMs: 1 });
  });

  it("reads the file again on a conflict, and saves on its mtime when the policy says to", async () => {
    const { file, save, load } = scriptedFile();
    save.mockRejectedValueOnce(conflict()).mockResolvedValueOnce(300);
    load.mockResolvedValueOnce({ value: "別の端末", modifiedAtMs: 200 });
    const session = loadedSession("元", 100);
    const { policy, log } = queuePolicy(["こちら"]);

    await saveSidecar(session, file, policy);

    expect(save.mock.calls).toEqual([
      [A, "こちら", 100],
      [A, "こちら", 200],
    ]);
    expect(log).toEqual(["conflicted 別の端末 (was 元)", "saved こちら"]);
    expect(session.persisted).toEqual({ value: "こちら", modifiedAtMs: 300 });
  });

  it("stops after a conflict the policy leaves to the reader, holding the file as it is on disk", async () => {
    const { file, save, load } = scriptedFile();
    save.mockRejectedValueOnce(conflict());
    load.mockResolvedValueOnce({ value: "別の端末", modifiedAtMs: 200 });
    const session = loadedSession("元", 100);
    const { policy, log } = queuePolicy(["こちら"], () => false);

    await saveSidecar(session, file, policy);

    expect(save).toHaveBeenCalledOnce();
    expect(log).toEqual(["conflicted 別の端末 (was 元)"]);
    expect(session.persisted).toEqual({ value: "別の端末", modifiedAtMs: 200 });
  });

  it("gives up on the third conflict in a row, without reading the file a third time", async () => {
    const { file, save, load } = scriptedFile();
    save.mockRejectedValue(conflict());
    load
      .mockResolvedValueOnce({ value: "元", modifiedAtMs: 201 })
      .mockResolvedValueOnce({ value: "元", modifiedAtMs: 202 });
    const session = loadedSession("元", 100);
    const { policy, log } = queuePolicy(["こちら"]);

    await saveSidecar(session, file, policy);

    expect(save.mock.calls.map(([, , base]) => base)).toEqual([100, 201, 202]);
    expect(load).toHaveBeenCalledTimes(2);
    expect(log.at(-1)).toBe("failed 保存をあきらめました");
    expect(session.persisted).toEqual({ value: "元", modifiedAtMs: 202 });
  });

  it("does not give up after two conflicts in a row", async () => {
    const { file, save, load } = scriptedFile();
    save
      .mockRejectedValueOnce(conflict())
      .mockRejectedValueOnce(conflict())
      .mockResolvedValueOnce(300);
    load
      .mockResolvedValueOnce({ value: "元", modifiedAtMs: 201 })
      .mockResolvedValueOnce({ value: "元", modifiedAtMs: 202 });
    const { policy, log } = queuePolicy(["こちら"]);

    await saveSidecar(loadedSession("元", 100), file, policy);

    expect(log.at(-1)).toBe("saved こちら");
    expect(log.some((line) => line.startsWith("failed"))).toBe(false);
  });

  it("counts conflicts again from zero once a save lands", async () => {
    const { file, save, load } = scriptedFile();
    save
      .mockRejectedValueOnce(conflict())
      .mockRejectedValueOnce(conflict())
      .mockResolvedValueOnce(300)
      .mockRejectedValueOnce(conflict())
      .mockRejectedValueOnce(conflict())
      .mockResolvedValueOnce(400);
    load.mockImplementation(async () => ({ value: "x", modifiedAtMs: 250 }));
    const { policy, log } = queuePolicy(["一", "二"]);

    await saveSidecar(loadedSession("元", 100), file, policy);

    expect(save).toHaveBeenCalledTimes(6);
    expect(load).toHaveBeenCalledTimes(4);
    expect(log.filter((line) => !line.startsWith("conflicted"))).toEqual([
      "saved 一",
      "saved 二",
    ]);
  });

  it("stops on a failed save that is not a conflict, without reading the file", async () => {
    const { file, save, load } = scriptedFile();
    save.mockRejectedValueOnce(new Error("ディスクが満杯"));
    const session = loadedSession("元", 100);
    const { policy, log } = queuePolicy(["こちら"]);

    await saveSidecar(session, file, policy);

    expect(log).toEqual(["failed ディスクが満杯"]);
    expect(load).not.toHaveBeenCalled();
    expect(session.persisted).toEqual({ value: "元", modifiedAtMs: 100 });
  });

  it("reports a rejection that is not an Error as text", async () => {
    const { file, save } = scriptedFile();
    save.mockRejectedValueOnce("壊れた応答");
    const { policy, log } = queuePolicy(["こちら"]);

    await saveSidecar(loadedSession("元", 100), file, policy);

    expect(log).toEqual(["failed 壊れた応答"]);
  });

  it("stops on a failed re-read after a conflict, and resolves rather than rejects", async () => {
    const { file, save, load } = scriptedFile();
    save.mockRejectedValueOnce(conflict());
    load.mockRejectedValueOnce(new Error("読めません"));
    const session = loadedSession("元", 100);
    const { policy, log } = queuePolicy(["こちら"]);

    await expect(saveSidecar(session, file, policy)).resolves.toBeUndefined();

    expect(log).toEqual(["failed 読めません"]);
    expect(save).toHaveBeenCalledOnce();
    expect(session.persisted).toEqual({ value: "元", modifiedAtMs: 100 });
  });
});

describe("readIfChanged", () => {
  beforeEach(() => {
    vi.mocked(sidecarStatus).mockReset();
  });

  function statusSays(notesModifiedAtMs: number | null) {
    vi.mocked(sidecarStatus).mockResolvedValue({
      notesModifiedAtMs,
      annotationsModifiedAtMs: 999,
    });
  }

  it("returns nothing, and reads nothing, while this file's mtime has not moved", async () => {
    const { file, load } = scriptedFile();
    statusSays(100);

    await expect(readIfChanged(loadedSession("元", 100), file)).resolves.toBe(
      null,
    );
    expect(sidecarStatus).toHaveBeenCalledWith(A);
    expect(load).not.toHaveBeenCalled();
  });

  it("reads the file when its mtime moved", async () => {
    const { file, load } = scriptedFile();
    statusSays(200);
    load.mockResolvedValueOnce({ value: "別の端末", modifiedAtMs: 200 });

    await expect(
      readIfChanged(loadedSession("元", 100), file),
    ).resolves.toEqual({ value: "別の端末", modifiedAtMs: 200 });
    expect(load).toHaveBeenCalledWith(A);
  });

  it("reads a file that appeared after it was found missing", async () => {
    const { file, load } = scriptedFile();
    statusSays(150);
    load.mockResolvedValueOnce({ value: "新しい", modifiedAtMs: 150 });

    await expect(readIfChanged(loadedSession("", null), file)).resolves.toEqual(
      { value: "新しい", modifiedAtMs: 150 },
    );
  });

  it("returns nothing for a file that is still missing", async () => {
    const { file, load } = scriptedFile();
    statusSays(null);

    await expect(readIfChanged(loadedSession("", null), file)).resolves.toBe(
      null,
    );
    expect(load).not.toHaveBeenCalled();
  });

  it("returns nothing, and reads nothing, when the check fails", async () => {
    const { file, load } = scriptedFile();
    vi.mocked(sidecarStatus).mockRejectedValueOnce(new Error("確認できません"));

    await expect(readIfChanged(loadedSession("元", 100), file)).resolves.toBe(
      null,
    );
    expect(load).not.toHaveBeenCalled();
  });

  it("returns nothing when the read fails", async () => {
    const { file, load } = scriptedFile();
    statusSays(200);
    load.mockRejectedValueOnce(new Error("読めません"));

    await expect(readIfChanged(loadedSession("元", 100), file)).resolves.toBe(
      null,
    );
  });
});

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
