import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  PdfFileMissingError,
  createBookmarkFor,
  readPdfFile,
  readPdfFileWithBookmark,
  registerPdfPath,
  resolveBookmark,
} from "./open";

const exists = vi.hoisted(() => vi.fn());
const readFile = vi.hoisted(() => vi.fn());
const invoke = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-fs", () => ({ exists, readFile }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("createBookmarkFor", () => {
  it("passes the path through to the create_bookmark command", async () => {
    invoke.mockResolvedValue("Ym9va21hcms=");

    const bookmark = await createBookmarkFor("/Papers/attention.pdf");

    expect(invoke).toHaveBeenCalledWith("create_bookmark", {
      path: "/Papers/attention.pdf",
    });
    expect(bookmark).toBe("Ym9va21hcms=");
  });

  it("returns null off iOS, where the backend answers with null", async () => {
    invoke.mockResolvedValue(null);

    expect(await createBookmarkFor("/Papers/attention.pdf")).toBeNull();
  });

  it("returns null rather than throwing when the command rejects", async () => {
    invoke.mockRejectedValue(new Error("bookmark creation failed"));

    expect(await createBookmarkFor("/Papers/attention.pdf")).toBeNull();
  });
});

describe("resolveBookmark", () => {
  it("returns the resolved file:// URL", async () => {
    invoke.mockResolvedValue("file:///private/var/mobile/attention.pdf");

    const resolved = await resolveBookmark("Ym9va21hcms=");

    expect(invoke).toHaveBeenCalledWith("resolve_bookmark", {
      bookmark: "Ym9va21hcms=",
    });
    expect(resolved).toBe("file:///private/var/mobile/attention.pdf");
  });

  it("returns null when the backend answers with null", async () => {
    invoke.mockResolvedValue(null);

    expect(await resolveBookmark("Ym9va21hcms=")).toBeNull();
  });

  it("returns null rather than throwing when the command rejects", async () => {
    invoke.mockRejectedValue(new Error("bookmark is stale"));

    expect(await resolveBookmark("Ym9va21hcms=")).toBeNull();
  });
});

describe("readPdfFileWithBookmark", () => {
  it("reads the saved path directly when there is no bookmark", async () => {
    exists.mockResolvedValue(true);
    readFile.mockResolvedValue(new Uint8Array([1, 2, 3]));

    const result = await readPdfFileWithBookmark("/Papers/attention.pdf");

    expect(invoke).not.toHaveBeenCalled();
    expect(readFile).toHaveBeenCalledWith("/Papers/attention.pdf");
    expect(result).toEqual({
      bytes: new Uint8Array([1, 2, 3]),
      path: "/Papers/attention.pdf",
    });
  });

  it("reads from the resolved bookmark location when resolution succeeds, returning that path", async () => {
    invoke.mockResolvedValue("file:///private/var/mobile/attention.pdf");
    exists.mockResolvedValue(true);
    readFile.mockResolvedValue(new Uint8Array([9]));

    const result = await readPdfFileWithBookmark(
      "/Papers/attention.pdf",
      "Ym9va21hcms=",
    );

    expect(readFile).toHaveBeenCalledWith(
      "file:///private/var/mobile/attention.pdf",
    );
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      bytes: new Uint8Array([9]),
      path: "file:///private/var/mobile/attention.pdf",
    });
  });

  it("falls back to the saved path when resolution returns null", async () => {
    invoke.mockResolvedValue(null);
    exists.mockResolvedValue(true);
    readFile.mockResolvedValue(new Uint8Array([4]));

    const result = await readPdfFileWithBookmark(
      "/Papers/attention.pdf",
      "Ym9va21hcms=",
    );

    expect(readFile).toHaveBeenCalledWith("/Papers/attention.pdf");
    expect(result).toEqual({
      bytes: new Uint8Array([4]),
      path: "/Papers/attention.pdf",
    });
  });

  it("falls back to the saved path when the resolved location is missing", async () => {
    invoke.mockResolvedValue("file:///private/var/mobile/moved.pdf");
    exists.mockImplementation((path: string) =>
      Promise.resolve(path === "/Papers/attention.pdf"),
    );
    readFile.mockResolvedValue(new Uint8Array([7]));

    const result = await readPdfFileWithBookmark(
      "/Papers/attention.pdf",
      "Ym9va21hcms=",
    );

    expect(readFile).toHaveBeenCalledWith("/Papers/attention.pdf");
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      bytes: new Uint8Array([7]),
      path: "/Papers/attention.pdf",
    });
  });

  it("still fails with PdfFileMissingError when neither location has the file", async () => {
    invoke.mockResolvedValue("file:///private/var/mobile/moved.pdf");
    exists.mockResolvedValue(false);

    await expect(
      readPdfFileWithBookmark("/Papers/attention.pdf", "Ym9va21hcms="),
    ).rejects.toBeInstanceOf(PdfFileMissingError);
  });

  it("propagates a non-missing error from the resolved location instead of falling back", async () => {
    invoke.mockResolvedValue("file:///private/var/mobile/moved.pdf");
    exists.mockImplementation((path: string) =>
      Promise.resolve(path === "file:///private/var/mobile/moved.pdf"),
    );
    readFile.mockRejectedValue(new Error("permission denied"));

    await expect(
      readPdfFileWithBookmark("/Papers/attention.pdf", "Ym9va21hcms="),
    ).rejects.toThrow("permission denied");
  });
});

describe("registerPdfPath", () => {
  it("passes the path through to the register_pdf_path command", async () => {
    invoke.mockResolvedValue(undefined);

    await registerPdfPath("/Papers/attention.pdf");

    expect(invoke).toHaveBeenCalledWith("register_pdf_path", {
      path: "/Papers/attention.pdf",
    });
  });

  it("propagates a rejection rather than swallowing it", async () => {
    invoke.mockRejectedValue(new Error("outside every allowed root"));

    await expect(registerPdfPath("/Papers/attention.pdf")).rejects.toThrow(
      "outside every allowed root",
    );
  });
});

describe("readPdfFile", () => {
  it("throws PdfFileMissingError instead of reading a file that is gone", async () => {
    exists.mockResolvedValue(false);

    await expect(readPdfFile("/Papers/gone.pdf")).rejects.toMatchObject({
      name: "PdfFileMissingError",
      path: "/Papers/gone.pdf",
    });
    expect(readFile).not.toHaveBeenCalled();
  });

  it("throws PdfFileUnreadableError when plugin-fs refuses to look at the path (issue #118)", async () => {
    // What plugin-fs rejects with for a path outside its scope, such as a
    // file on an external drive after a relaunch.
    exists.mockRejectedValue("forbidden path: /Volumes/USB/paper.pdf");

    await expect(readPdfFile("/Volumes/USB/paper.pdf")).rejects.toMatchObject({
      name: "PdfFileUnreadableError",
      path: "/Volumes/USB/paper.pdf",
    });
    expect(readFile).not.toHaveBeenCalled();
  });
});
