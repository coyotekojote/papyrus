import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { exists, readFile } from "@tauri-apps/plugin-fs";

/**
 * All file I/O goes through the Tauri plugins (see docs/design.md): the WebView
 * never touches the filesystem directly.
 */

export class PdfFileMissingError extends Error {
  constructor(readonly path: string) {
    super(`File not found: ${path}`);
    this.name = "PdfFileMissingError";
  }
}

/**
 * plugin-fs refused to look at `path`, so whether the file is there is
 * unknown. For a file outside the home, documents and downloads folders this
 * is the normal state after a relaunch: the open dialog's permission for it
 * lasts only for the session it was picked in (issue #118).
 */
export class PdfFileUnreadableError extends Error {
  constructor(
    readonly path: string,
    options?: ErrorOptions,
  ) {
    super(`Cannot read file: ${path}`, options);
    this.name = "PdfFileUnreadableError";
  }
}

/** Shows the OS file picker. Returns null when the user cancels. */
export async function pickPdfFile(): Promise<string | null> {
  const selected = await openDialog({
    multiple: false,
    directory: false,
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });
  return typeof selected === "string" ? selected : null;
}

/**
 * Security-scoped bookmark for `path` (issue #11), so a document picked on
 * iOS can still be opened after the app relaunches. `create_bookmark` returns
 * `null` on every other platform, where a saved path keeps working on its own
 * and no bookmark is needed. A failure also becomes `null`: a bookmark is a
 * convenience for the *next* launch, and failing to make one must not stop
 * the file the reader just picked from opening now.
 */
export async function createBookmarkFor(path: string): Promise<string | null> {
  try {
    return await invoke<string | null>("create_bookmark", { path });
  } catch {
    return null;
  }
}

/**
 * Resolves a bookmark from {@link createBookmarkFor} back to a readable
 * `file://` URL. Returns `null` both off iOS and when resolution fails (a
 * moved or deleted file, a bookmark from a build too old to read) — either
 * way the caller falls back to the path the bookmark was made for.
 */
export async function resolveBookmark(
  bookmark: string,
): Promise<string | null> {
  try {
    return await invoke<string | null>("resolve_bookmark", { bookmark });
  } catch {
    return null;
  }
}

/**
 * Registers `path` with the backend's sidecar allow-list (issue #40), so
 * `save_notes` / `save_annotations` / `save_clip` / `load_clip` on this
 * pdf_path are permitted afterward — `fs:scope` only gates plugin-fs's own
 * reads, not those commands' writes. A thin wrapper only: unlike
 * {@link createBookmarkFor} and {@link resolveBookmark}, a failure here is
 * not swallowed — it is up to the caller (see `openPath` in App.tsx) to
 * decide how non-fatal that is.
 */
export async function registerPdfPath(path: string): Promise<void> {
  await invoke<void>("register_pdf_path", { path });
}

export async function pdfFileExists(path: string): Promise<boolean> {
  try {
    return await exists(path);
  } catch (cause) {
    throw new PdfFileUnreadableError(path, { cause });
  }
}

/** Reads a PDF's bytes, failing loudly when the file has moved or been deleted. */
export async function readPdfFile(path: string): Promise<Uint8Array> {
  if (!(await pdfFileExists(path))) throw new PdfFileMissingError(path);
  return readFile(path);
}

export interface PdfFileContents {
  bytes: Uint8Array;
  /**
   * The path actually read from: the bookmark's resolved `file://` URL when
   * that is where `bytes` came from, otherwise the `path` passed in.
   */
  path: string;
}

/**
 * Reads a PDF, preferring the path a bookmark resolves to over the saved
 * one. iOS can relocate a picked file's container between launches, so the
 * path a recent-files entry remembers may no longer be it — the bookmark, if
 * one was saved, is resolved fresh instead. Falls back to `path` when there
 * is no bookmark, resolution fails, or the file is missing at the resolved
 * location; any other read error there (e.g. permissions) propagates as-is.
 * The returned `path` reflects whichever of the two was actually read, so
 * callers can register/use that one downstream (issue #49).
 */
export async function readPdfFileWithBookmark(
  path: string,
  bookmark?: string,
): Promise<PdfFileContents> {
  if (bookmark) {
    const resolved = await resolveBookmark(bookmark);
    if (resolved) {
      try {
        return { bytes: await readPdfFile(resolved), path: resolved };
      } catch (cause) {
        if (!(cause instanceof PdfFileMissingError)) throw cause;
        // Falls through to the saved path below.
      }
    }
  }
  return { bytes: await readPdfFile(path), path };
}
