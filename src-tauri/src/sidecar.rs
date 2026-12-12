//! Sidecar storage layer (issue #5).
//!
//! Persists notes and annotations next to the PDF in a `<name>.papyrus/`
//! folder so iCloud Drive (or any file sync) carries them between devices.
//! All writes are atomic (tmp file + rename) and every read/write reports the
//! file's mtime so the frontend can detect external changes made by another
//! device mid-session.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};

use crate::pdf_allowlist::{self, AllowedPdfs};

/// The only annotations schema version this build can read and write.
pub const ANNOTATIONS_VERSION: u32 = 1;

const SIDECAR_EXTENSION: &str = "papyrus";
const NOTES_FILE: &str = "notes.md";
const ANNOTATIONS_FILE: &str = "annotations.json";
const CLIPS_DIR: &str = "clips";
const CLIP_PREFIX: &str = "clip-";
const CLIP_SUFFIX: &str = ".png";

/// How many names `save_clip_to` may try before giving up. Only a second
/// writer racing for the same folder makes it try more than one, so anything
/// past this is a folder that cannot be written to rather than contention.
const MAX_CLIP_NAME_ATTEMPTS: u32 = 1000;

#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SidecarError {
    /// The given path does not look like a PDF file, so no sidecar folder can
    /// be derived for it.
    InvalidPdfPath {
        path: String,
    },
    /// annotations.json was written by a newer schema; refusing to touch it
    /// prevents a lossy rewrite from this older build.
    UnsupportedVersion {
        found: u32,
        supported: u32,
    },
    /// The file on disk changed since the caller last loaded it (e.g. iCloud
    /// synced an edit from another device). The caller should reload first.
    Conflict {
        path: String,
    },
    /// A clip reference from annotations.json (or a note) does not name a file
    /// inside the sidecar folder, so it is not ours to read.
    InvalidClipPath {
        path: String,
    },
    /// `pdf_path` was never registered via `register_pdf_path` or a resolved
    /// bookmark (issue #40) — `fs:scope` only gates plugin-fs reads, so this
    /// crate's own writes need their own check to keep a caller from putting
    /// a `foo.papyrus/` folder next to an arbitrary `*.pdf`.
    PathNotAllowed {
        path: String,
    },
    Parse {
        message: String,
    },
    Io {
        message: String,
    },
}

impl From<std::io::Error> for SidecarError {
    fn from(err: std::io::Error) -> Self {
        SidecarError::Io {
            message: err.to_string(),
        }
    }
}

type Result<T> = std::result::Result<T, SidecarError>;

// --- schema (docs/design.md, v1) ---

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Highlight {
    pub id: String,
    pub page: u32,
    /// Normalized (0-1) page coordinates, zoom/device independent.
    pub rects: Vec<Rect>,
    pub color: String,
    pub text: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    pub id: String,
    pub page: u32,
    pub rect: Rect,
    /// Path relative to the sidecar folder, e.g. `clips/clip-0001.png`.
    pub file: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Annotations {
    pub version: u32,
    #[serde(default)]
    pub highlights: Vec<Highlight>,
    #[serde(default)]
    pub clips: Vec<Clip>,
}

impl Default for Annotations {
    fn default() -> Self {
        Annotations {
            version: ANNOTATIONS_VERSION,
            highlights: Vec::new(),
            clips: Vec::new(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedAnnotations {
    pub annotations: Annotations,
    /// None when annotations.json does not exist yet.
    pub modified_at_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedNotes {
    pub content: String,
    /// None when notes.md does not exist yet.
    pub modified_at_ms: Option<i64>,
}

/// Snapshot of sidecar file mtimes, for polling external (iCloud) changes.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarStatus {
    pub notes_modified_at_ms: Option<i64>,
    pub annotations_modified_at_ms: Option<i64>,
}

// --- path convention ---

/// `foo.pdf` → `foo.papyrus/`. Fails when the path is not a `.pdf` file.
pub fn sidecar_dir(pdf_path: &Path) -> Result<PathBuf> {
    let is_pdf = pdf_path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"));
    let stem_ok = pdf_path.file_stem().is_some_and(|stem| !stem.is_empty());
    if !is_pdf || !stem_ok {
        return Err(SidecarError::InvalidPdfPath {
            path: pdf_path.display().to_string(),
        });
    }
    Ok(pdf_path.with_extension(SIDECAR_EXTENSION))
}

fn notes_path(pdf_path: &Path) -> Result<PathBuf> {
    Ok(sidecar_dir(pdf_path)?.join(NOTES_FILE))
}

fn annotations_path(pdf_path: &Path) -> Result<PathBuf> {
    Ok(sidecar_dir(pdf_path)?.join(ANNOTATIONS_FILE))
}

// --- mtime / external change detection ---

fn modified_at_ms(path: &Path) -> Result<Option<i64>> {
    let metadata = match fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    let modified = metadata.modified()?;
    let ms = match modified.duration_since(UNIX_EPOCH) {
        Ok(since) => i64::try_from(since.as_millis()).unwrap_or(i64::MAX),
        // Pre-1970 mtimes should not happen, but clamp instead of panicking.
        Err(_) => 0,
    };
    Ok(Some(ms))
}

/// Fails with `Conflict` when the file's current mtime does not match what the
/// caller last observed — i.e. another device edited it in the meantime.
fn ensure_unchanged(path: &Path, base_modified_at_ms: Option<i64>) -> Result<()> {
    if modified_at_ms(path)? == base_modified_at_ms {
        return Ok(());
    }
    Err(SidecarError::Conflict {
        path: path.display().to_string(),
    })
}

/// Held from the mtime check to the mtime read back, so that two saves in
/// this process cannot both pass the check against the same mtime, whatever
/// threads the commands run on.
static SAVE_LOCK: Mutex<()> = Mutex::new(());

/// Writes `bytes` over `path` unless the file changed since the caller saw it
/// at `base_modified_at_ms`, and returns the mtime it now has.
fn replace_if_unchanged(
    path: &Path,
    bytes: &[u8],
    base_modified_at_ms: Option<i64>,
) -> Result<i64> {
    let _guard = SAVE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    ensure_unchanged(path, base_modified_at_ms)?;
    atomic_write(path, bytes)?;
    modified_at_ms(path)?.ok_or_else(|| SidecarError::Io {
        message: format!("{} vanished right after writing", path.display()),
    })
}

// --- atomic write ---

/// Writes via a same-directory tmp file + atomic replace so a crash or a
/// mid-write iCloud sync never leaves a half-written file at the destination.
/// `NamedTempFile::persist` replaces an existing destination on every platform
/// (rename on Unix, MoveFileEx with MOVEFILE_REPLACE_EXISTING on Windows) and
/// removes the tmp file automatically when the write fails.
fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let (dir, tmp) = staged_write(path, bytes)?;
    tmp.persist(path).map_err(|err| SidecarError::Io {
        message: err.error.to_string(),
    })?;
    sync_dir(&dir);
    Ok(())
}

/// Same guarantees as `atomic_write`, except that an existing file at
/// `path` is never replaced. Returns false when the name was already taken —
/// the caller picks another one and tries again.
///
/// Claiming the name and filling it are one step (a no-clobber rename), so two
/// writers racing for the same clip number cannot end up sharing a file, and
/// an interrupted write leaves the name free rather than an empty PNG.
fn atomic_create_new(path: &Path, bytes: &[u8]) -> Result<bool> {
    let (dir, tmp) = staged_write(path, bytes)?;
    match tmp.persist_noclobber(path) {
        Ok(_) => {
            sync_dir(&dir);
            Ok(true)
        }
        Err(err) if err.error.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        Err(err) => Err(SidecarError::Io {
            message: err.error.to_string(),
        }),
    }
}

/// Writes `bytes` to a fsynced tmp file next to `path`, ready to be renamed
/// into place. Yields the destination directory alongside it.
fn staged_write(path: &Path, bytes: &[u8]) -> Result<(PathBuf, tempfile::NamedTempFile)> {
    let dir = path.parent().ok_or_else(|| SidecarError::Io {
        message: format!("no parent directory for {}", path.display()),
    })?;
    fs::create_dir_all(dir)?;
    let mut tmp = tempfile::Builder::new()
        .prefix(".papyrus-tmp-")
        .tempfile_in(dir)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    Ok((dir.to_path_buf(), tmp))
}

/// Fsyncs the directory so the rename itself survives a crash. Windows has no
/// equivalent directory handle sync, and a failure here does not lose data
/// (the content was already fsynced), so best-effort is enough.
fn sync_dir(dir: &Path) {
    #[cfg(unix)]
    if let Ok(dir_file) = fs::File::open(dir) {
        let _ = dir_file.sync_all();
    }
    #[cfg(not(unix))]
    let _ = dir;
}

// --- load / save ---

fn read_annotations(path: &Path) -> Result<Option<Annotations>> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    let annotations: Annotations =
        serde_json::from_slice(&bytes).map_err(|err| SidecarError::Parse {
            message: err.to_string(),
        })?;
    if annotations.version != ANNOTATIONS_VERSION {
        return Err(SidecarError::UnsupportedVersion {
            found: annotations.version,
            supported: ANNOTATIONS_VERSION,
        });
    }
    Ok(Some(annotations))
}

pub fn load_annotations_from(pdf_path: &Path) -> Result<LoadedAnnotations> {
    let path = annotations_path(pdf_path)?;
    // Capture the mtime BEFORE reading: if the file changes between the two
    // steps, the stale mtime makes the next save fail with a safe Conflict
    // instead of silently clobbering content we never loaded.
    let modified_at_ms = modified_at_ms(&path)?;
    match read_annotations(&path)? {
        Some(annotations) => Ok(LoadedAnnotations {
            annotations,
            modified_at_ms,
        }),
        None => Ok(LoadedAnnotations {
            annotations: Annotations::default(),
            modified_at_ms: None,
        }),
    }
}

pub fn save_annotations_to(
    pdf_path: &Path,
    annotations: &Annotations,
    base_modified_at_ms: Option<i64>,
) -> Result<i64> {
    if annotations.version != ANNOTATIONS_VERSION {
        return Err(SidecarError::UnsupportedVersion {
            found: annotations.version,
            supported: ANNOTATIONS_VERSION,
        });
    }
    let path = annotations_path(pdf_path)?;
    let mut json = serde_json::to_vec_pretty(annotations).map_err(|err| SidecarError::Parse {
        message: err.to_string(),
    })?;
    json.push(b'\n');
    replace_if_unchanged(&path, &json, base_modified_at_ms)
}

pub fn load_notes_from(pdf_path: &Path) -> Result<LoadedNotes> {
    let path = notes_path(pdf_path)?;
    // Same ordering rationale as load_annotations_from: mtime first, so a
    // concurrent external change can only cause a safe Conflict later.
    let modified_at_ms = modified_at_ms(&path)?;
    let content = match fs::read_to_string(&path) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(LoadedNotes {
                content: String::new(),
                modified_at_ms: None,
            })
        }
        Err(err) => return Err(err.into()),
    };
    Ok(LoadedNotes {
        content,
        modified_at_ms,
    })
}

pub fn save_notes_to(
    pdf_path: &Path,
    content: &str,
    base_modified_at_ms: Option<i64>,
) -> Result<i64> {
    replace_if_unchanged(
        &notes_path(pdf_path)?,
        content.as_bytes(),
        base_modified_at_ms,
    )
}

// --- clips (issue #8) ---

/// The number in `clip-0007.png`, or None for any other name. Keeps the
/// scan below from tripping over a stray file the reader dropped in there.
fn clip_index(file_name: &str) -> Option<u32> {
    file_name
        .strip_prefix(CLIP_PREFIX)?
        .strip_suffix(CLIP_SUFFIX)?
        .parse()
        .ok()
}

/// One past the highest `clip-NNNN.png` already in the folder, so a clip never
/// takes a number an earlier one used — deleting a clip must not make the next
/// one reuse its name, or notes that still reference it would show the wrong
/// picture.
fn next_clip_index(clips_dir: &Path) -> Result<u32> {
    let entries = match fs::read_dir(clips_dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(1),
        Err(err) => return Err(err.into()),
    };
    let mut highest = 0;
    for entry in entries {
        let name = entry?.file_name();
        if let Some(index) = name.to_str().and_then(clip_index) {
            highest = highest.max(index);
        }
    }
    // Saturating: the folder is shared with other devices and editors, so a
    // name as absurd as clip-4294967295.png is still reachable input. Landing
    // on u32::MAX leaves save_clip_to no name to try, which is an ordinary Io
    // error — unlike the overflow panic a plain `+ 1` would raise in debug.
    Ok(highest.saturating_add(1))
}

/// Writes `bytes` as the next `clips/clip-NNNN.png` and returns that path,
/// relative to the sidecar folder — exactly what goes into `annotations.json`
/// and into the note's `![](...)`.
pub fn save_clip_to(pdf_path: &Path, bytes: &[u8]) -> Result<String> {
    let dir = sidecar_dir(pdf_path)?.join(CLIPS_DIR);
    let start = next_clip_index(&dir)?;
    for index in start..start.saturating_add(MAX_CLIP_NAME_ATTEMPTS) {
        let name = format!("{CLIP_PREFIX}{index:04}{CLIP_SUFFIX}");
        if atomic_create_new(&dir.join(&name), bytes)? {
            return Ok(format!("{CLIPS_DIR}/{name}"));
        }
    }
    Err(SidecarError::Io {
        message: format!("no free clip name in {}", dir.display()),
    })
}

/// Resolves a sidecar-relative reference (`clips/clip-0001.png`) to a real
/// path, refusing anything that would read outside the sidecar folder.
///
/// The reference comes from annotations.json or from the note's markdown, both
/// of which may have been written elsewhere — another device, Obsidian, a
/// hand-edit — so `..`, absolute paths and symlinks pointing out of the folder
/// are all rejected rather than handed to the WebView.
fn resolve_sidecar_file(pdf_path: &Path, file: &str) -> Result<PathBuf> {
    let invalid = || SidecarError::InvalidClipPath {
        path: file.to_string(),
    };
    let relative = Path::new(file);
    let ordinary = relative
        .components()
        .all(|component| matches!(component, std::path::Component::Normal(_)));
    if file.is_empty() || !ordinary {
        return Err(invalid());
    }

    let dir = sidecar_dir(pdf_path)?;
    let path = dir.join(relative);
    // Canonicalizing resolves the symlinks the component check cannot see. It
    // needs both paths to exist, which for a read they do.
    let (real_dir, real_path) = (fs::canonicalize(&dir)?, fs::canonicalize(&path)?);
    if !real_path.starts_with(&real_dir) {
        return Err(invalid());
    }
    Ok(real_path)
}

pub fn load_clip_from(pdf_path: &Path, file: &str) -> Result<Vec<u8>> {
    Ok(fs::read(resolve_sidecar_file(pdf_path, file)?)?)
}

pub fn sidecar_status_of(pdf_path: &Path) -> Result<SidecarStatus> {
    Ok(SidecarStatus {
        notes_modified_at_ms: modified_at_ms(&notes_path(pdf_path)?)?,
        annotations_modified_at_ms: modified_at_ms(&annotations_path(pdf_path)?)?,
    })
}

// --- allow-list gate (issue #40) ---

/// Confirms `pdf_path` was previously registered in `state` before any
/// sidecar file gets touched next to it, and returns the canonical path to
/// use instead of the caller-supplied string.
///
/// Re-canonicalizes here rather than trusting the raw argument: the
/// allow-list stores canonical (symlink-resolved) paths, so a path that
/// arrives as a `file://` URL, with a redundant `..` segment, or through a
/// symlink to the same registered file must still resolve to the same key to
/// be recognized. A canonicalize failure (the file moved or was deleted since
/// it was registered) is folded into the same `PathNotAllowed` error rather
/// than a separate Io variant — either way this pdf_path is not something the
/// caller may act on right now.
fn ensure_allowed(state: &AllowedPdfs, pdf_path: &str) -> Result<PathBuf> {
    let not_allowed = || SidecarError::PathNotAllowed {
        path: pdf_path.to_string(),
    };
    let decoded = pdf_allowlist::decode_maybe_file_url(pdf_path);
    let canonical = fs::canonicalize(&decoded).map_err(|_| not_allowed())?;
    if state.contains(&canonical) {
        Ok(canonical)
    } else {
        Err(not_allowed())
    }
}

// --- Tauri commands ---
//
// The saves are `(async)`, so they run on Tauri's thread pool. Each ends in two
// F_FULLFSYNC calls, 45 ms on an internal SSD, and a plain command holds the
// main thread, and with it the window, until they return (issue #120). The
// loads and `sidecar_status` stay plain: they take under a millisecond.

#[tauri::command]
pub fn load_annotations(
    pdf_path: String,
    state: tauri::State<'_, AllowedPdfs>,
) -> Result<LoadedAnnotations> {
    load_annotations_from(&ensure_allowed(&state, &pdf_path)?)
}

#[tauri::command(async)]
pub fn save_annotations(
    pdf_path: String,
    annotations: Annotations,
    base_modified_at_ms: Option<i64>,
    state: tauri::State<'_, AllowedPdfs>,
) -> Result<i64> {
    let path = ensure_allowed(&state, &pdf_path)?;
    save_annotations_to(&path, &annotations, base_modified_at_ms)
}

#[tauri::command]
pub fn load_notes(pdf_path: String, state: tauri::State<'_, AllowedPdfs>) -> Result<LoadedNotes> {
    load_notes_from(&ensure_allowed(&state, &pdf_path)?)
}

#[tauri::command(async)]
pub fn save_notes(
    pdf_path: String,
    content: String,
    base_modified_at_ms: Option<i64>,
    state: tauri::State<'_, AllowedPdfs>,
) -> Result<i64> {
    let path = ensure_allowed(&state, &pdf_path)?;
    save_notes_to(&path, &content, base_modified_at_ms)
}

/// The PNG arrives base64-encoded: Tauri's IPC carries command arguments as
/// JSON, where a byte array would become one number per pixel byte.
#[tauri::command(async)]
pub fn save_clip(
    pdf_path: String,
    png_base64: String,
    state: tauri::State<'_, AllowedPdfs>,
) -> Result<String> {
    let path = ensure_allowed(&state, &pdf_path)?;
    let bytes = BASE64_STANDARD
        .decode(png_base64.as_bytes())
        .map_err(|err| SidecarError::Parse {
            message: err.to_string(),
        })?;
    save_clip_to(&path, &bytes)
}

/// Returns the raw bytes (as an ArrayBuffer on the JS side), so a clip does
/// not pay the JSON detour on the way back either.
#[tauri::command]
pub fn load_clip(
    pdf_path: String,
    file: String,
    state: tauri::State<'_, AllowedPdfs>,
) -> Result<tauri::ipc::Response> {
    let path = ensure_allowed(&state, &pdf_path)?;
    let bytes = load_clip_from(&path, &file)?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub fn sidecar_status(
    pdf_path: String,
    state: tauri::State<'_, AllowedPdfs>,
) -> Result<SidecarStatus> {
    sidecar_status_of(&ensure_allowed(&state, &pdf_path)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_annotations() -> Annotations {
        Annotations {
            version: 1,
            highlights: vec![Highlight {
                id: "hl-1".into(),
                page: 3,
                rects: vec![Rect {
                    x: 0.1,
                    y: 0.2,
                    w: 0.5,
                    h: 0.02,
                }],
                color: "yellow".into(),
                text: "抽出されたテキスト".into(),
                created_at: "2026-08-01T00:00:00Z".into(),
            }],
            clips: vec![Clip {
                id: "clip-1".into(),
                page: 5,
                rect: Rect {
                    x: 0.1,
                    y: 0.3,
                    w: 0.4,
                    h: 0.3,
                },
                file: "clips/clip-0001.png".into(),
                created_at: "2026-08-01T00:00:00Z".into(),
            }],
        }
    }

    #[test]
    fn sidecar_dir_replaces_pdf_extension() {
        assert_eq!(
            sidecar_dir(Path::new("/Papers/attention.pdf")).unwrap(),
            PathBuf::from("/Papers/attention.papyrus"),
        );
    }

    #[test]
    fn sidecar_dir_accepts_uppercase_extension() {
        assert_eq!(
            sidecar_dir(Path::new("/Papers/SCAN.PDF")).unwrap(),
            PathBuf::from("/Papers/SCAN.papyrus"),
        );
    }

    #[test]
    fn sidecar_dir_keeps_inner_dots() {
        assert_eq!(
            sidecar_dir(Path::new("/Papers/v1.2-draft.pdf")).unwrap(),
            PathBuf::from("/Papers/v1.2-draft.papyrus"),
        );
    }

    #[test]
    fn sidecar_dir_rejects_non_pdf_paths() {
        for path in ["/Papers/notes.txt", "/Papers/no-extension", "/Papers/.pdf"] {
            assert!(
                matches!(
                    sidecar_dir(Path::new(path)),
                    Err(SidecarError::InvalidPdfPath { .. })
                ),
                "expected InvalidPdfPath for {path}",
            );
        }
    }

    #[test]
    fn annotations_roundtrip_preserves_data() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        let saved = sample_annotations();

        let mtime = save_annotations_to(&pdf, &saved, None).unwrap();
        let loaded = load_annotations_from(&pdf).unwrap();

        assert_eq!(loaded.annotations, saved);
        assert_eq!(loaded.modified_at_ms, Some(mtime));
    }

    #[test]
    fn load_annotations_defaults_when_file_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        let loaded = load_annotations_from(&dir.path().join("paper.pdf")).unwrap();

        assert_eq!(loaded.annotations, Annotations::default());
        assert_eq!(loaded.annotations.version, ANNOTATIONS_VERSION);
        assert_eq!(loaded.modified_at_ms, None);
    }

    #[test]
    fn load_annotations_rejects_newer_schema_versions() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        let sidecar = sidecar_dir(&pdf).unwrap();
        fs::create_dir_all(&sidecar).unwrap();
        fs::write(
            sidecar.join(ANNOTATIONS_FILE),
            r#"{"version": 2, "highlights": [], "clips": []}"#,
        )
        .unwrap();

        assert!(matches!(
            load_annotations_from(&pdf),
            Err(SidecarError::UnsupportedVersion {
                found: 2,
                supported: 1
            })
        ));
    }

    #[test]
    fn load_annotations_reports_parse_errors() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        let sidecar = sidecar_dir(&pdf).unwrap();
        fs::create_dir_all(&sidecar).unwrap();
        fs::write(sidecar.join(ANNOTATIONS_FILE), "not json").unwrap();

        assert!(matches!(
            load_annotations_from(&pdf),
            Err(SidecarError::Parse { .. })
        ));
    }

    #[test]
    fn save_annotations_rejects_wrong_version() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        let mut annotations = sample_annotations();
        annotations.version = 2;

        assert!(matches!(
            save_annotations_to(&pdf, &annotations, None),
            Err(SidecarError::UnsupportedVersion { .. })
        ));
    }

    #[test]
    fn save_detects_external_creation() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        // Another device already created the file, but the caller thinks it
        // does not exist yet (base None).
        save_annotations_to(&pdf, &Annotations::default(), None).unwrap();

        assert!(matches!(
            save_annotations_to(&pdf, &sample_annotations(), None),
            Err(SidecarError::Conflict { .. })
        ));
    }

    #[test]
    fn save_detects_external_modification() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        let mtime = save_notes_to(&pdf, "mine", None).unwrap();
        // Simulate an iCloud sync bumping the mtime behind our back.
        let path = notes_path(&pdf).unwrap();
        let later = fs::OpenOptions::new().write(true).open(&path).unwrap();
        later
            .set_modified(UNIX_EPOCH + std::time::Duration::from_millis(mtime as u64 + 5000))
            .unwrap();

        assert!(matches!(
            save_notes_to(&pdf, "clobber", Some(mtime)),
            Err(SidecarError::Conflict { .. })
        ));
    }

    /// Starts `writers` saves at once, all from the same base, and returns
    /// which of them succeeded. Every other one must have been refused with
    /// `Conflict`.
    fn race_saves(writers: usize, save: impl Fn(usize) -> Result<i64> + Sync) -> Vec<(usize, i64)> {
        let barrier = std::sync::Barrier::new(writers);
        let results: Vec<(usize, Result<i64>)> = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..writers)
                .map(|n| {
                    let (barrier, save) = (&barrier, &save);
                    scope.spawn(move || {
                        barrier.wait();
                        (n, save(n))
                    })
                })
                .collect();
            handles.into_iter().map(|h| h.join().unwrap()).collect()
        });
        let mut winners = Vec::new();
        for (n, result) in results {
            match result {
                Ok(mtime) => winners.push((n, mtime)),
                Err(SidecarError::Conflict { .. }) => {}
                Err(err) => panic!("writer {n} failed with {err:?}"),
            }
        }
        winners
    }

    /// Back-dates `path` so that any write after it moves the mtime, whatever
    /// the clock resolution, and returns the mtime a caller would hold.
    fn backdate(path: &Path) -> Option<i64> {
        fs::OpenOptions::new()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(UNIX_EPOCH + std::time::Duration::from_secs(1_000_000))
            .unwrap();
        modified_at_ms(path).unwrap()
    }

    #[test]
    fn concurrent_note_saves_from_one_base_let_exactly_one_through() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        save_notes_to(&pdf, "v0", None).unwrap();
        let base = backdate(&notes_path(&pdf).unwrap());

        let winners = race_saves(8, |n| save_notes_to(&pdf, &format!("writer {n}"), base));

        assert_eq!(winners.len(), 1, "winners: {winners:?}");
        let (winner, mtime) = winners[0];
        let loaded = load_notes_from(&pdf).unwrap();
        assert_eq!(loaded.content, format!("writer {winner}"));
        assert_eq!(loaded.modified_at_ms, Some(mtime));
    }

    #[test]
    fn concurrent_annotation_saves_from_one_base_let_exactly_one_through() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        save_annotations_to(&pdf, &Annotations::default(), None).unwrap();
        let base = backdate(&annotations_path(&pdf).unwrap());
        let tagged = |n: usize| {
            let mut annotations = sample_annotations();
            annotations.highlights[0].id = format!("writer {n}");
            annotations
        };

        let winners = race_saves(8, |n| save_annotations_to(&pdf, &tagged(n), base));

        assert_eq!(winners.len(), 1, "winners: {winners:?}");
        let (winner, mtime) = winners[0];
        let loaded = load_annotations_from(&pdf).unwrap();
        assert_eq!(loaded.annotations, tagged(winner));
        assert_eq!(loaded.modified_at_ms, Some(mtime));
    }

    #[test]
    fn save_succeeds_when_base_matches_disk() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        let first = save_notes_to(&pdf, "v1", None).unwrap();
        save_notes_to(&pdf, "v2", Some(first)).unwrap();

        assert_eq!(load_notes_from(&pdf).unwrap().content, "v2");
    }

    #[test]
    fn notes_roundtrip_and_missing_default() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");

        let missing = load_notes_from(&pdf).unwrap();
        assert_eq!(missing.content, "");
        assert_eq!(missing.modified_at_ms, None);

        let mtime = save_notes_to(&pdf, "# メモ\n本文", None).unwrap();
        let loaded = load_notes_from(&pdf).unwrap();
        assert_eq!(loaded.content, "# メモ\n本文");
        assert_eq!(loaded.modified_at_ms, Some(mtime));
    }

    #[test]
    fn atomic_write_leaves_no_tmp_files_behind() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        save_notes_to(&pdf, "note", None).unwrap();
        save_annotations_to(&pdf, &sample_annotations(), None).unwrap();

        let names: Vec<String> = fs::read_dir(sidecar_dir(&pdf).unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        let mut sorted = names.clone();
        sorted.sort();
        assert_eq!(sorted, vec![ANNOTATIONS_FILE, NOTES_FILE]);
    }

    #[test]
    fn sidecar_status_reports_both_files() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");

        let empty = sidecar_status_of(&pdf).unwrap();
        assert_eq!(empty.notes_modified_at_ms, None);
        assert_eq!(empty.annotations_modified_at_ms, None);

        let notes_mtime = save_notes_to(&pdf, "note", None).unwrap();
        let status = sidecar_status_of(&pdf).unwrap();
        assert_eq!(status.notes_modified_at_ms, Some(notes_mtime));
        assert_eq!(status.annotations_modified_at_ms, None);
    }

    #[test]
    fn save_clip_numbers_clips_in_order() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");

        assert_eq!(save_clip_to(&pdf, b"first").unwrap(), "clips/clip-0001.png");
        assert_eq!(
            save_clip_to(&pdf, b"second").unwrap(),
            "clips/clip-0002.png"
        );
        assert_eq!(
            load_clip_from(&pdf, "clips/clip-0001.png").unwrap(),
            b"first"
        );
        assert_eq!(
            load_clip_from(&pdf, "clips/clip-0002.png").unwrap(),
            b"second"
        );
    }

    #[test]
    fn save_clip_never_reuses_a_deleted_number() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        save_clip_to(&pdf, b"first").unwrap();
        let second = save_clip_to(&pdf, b"second").unwrap();
        // The note that referenced clip-0001 may still be around; a new clip
        // taking that name would silently change what the note shows.
        fs::remove_file(sidecar_dir(&pdf).unwrap().join("clips/clip-0001.png")).unwrap();

        assert_eq!(second, "clips/clip-0002.png");
        assert_eq!(save_clip_to(&pdf, b"third").unwrap(), "clips/clip-0003.png");
    }

    #[test]
    fn save_clip_ignores_foreign_files_when_numbering() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        let clips = sidecar_dir(&pdf).unwrap().join(CLIPS_DIR);
        fs::create_dir_all(&clips).unwrap();
        for name in ["figure.png", "clip-.png", "clip-abc.png", "clip-0007.jpg"] {
            fs::write(clips.join(name), b"x").unwrap();
        }

        assert_eq!(save_clip_to(&pdf, b"png").unwrap(), "clips/clip-0001.png");
    }

    #[test]
    fn save_clip_fails_instead_of_overflowing_at_the_last_number() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        let clips = sidecar_dir(&pdf).unwrap().join(CLIPS_DIR);
        fs::create_dir_all(&clips).unwrap();
        // Nothing this build wrote, but the folder is shared with other
        // devices and editors, so the name is reachable.
        fs::write(clips.join(format!("clip-{}.png", u32::MAX)), b"x").unwrap();

        assert!(matches!(
            save_clip_to(&pdf, b"png"),
            Err(SidecarError::Io { .. })
        ));
    }

    #[test]
    fn save_clip_leaves_no_tmp_files_behind() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        save_clip_to(&pdf, b"png").unwrap();

        let names: Vec<String> = fs::read_dir(sidecar_dir(&pdf).unwrap().join(CLIPS_DIR))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["clip-0001.png"]);
    }

    #[test]
    fn load_clip_rejects_paths_outside_the_sidecar_folder() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        save_clip_to(&pdf, b"png").unwrap();
        fs::write(dir.path().join("secret.txt"), b"secret").unwrap();

        for file in [
            "",
            "../secret.txt",
            "clips/../../secret.txt",
            "/etc/hosts",
            "./clips/clip-0001.png",
        ] {
            assert!(
                matches!(
                    load_clip_from(&pdf, file),
                    Err(SidecarError::InvalidClipPath { .. })
                ),
                "expected InvalidClipPath for {file:?}",
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn load_clip_rejects_a_symlink_out_of_the_sidecar_folder() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        save_clip_to(&pdf, b"png").unwrap();
        fs::write(dir.path().join("secret.txt"), b"secret").unwrap();
        std::os::unix::fs::symlink(
            dir.path().join("secret.txt"),
            sidecar_dir(&pdf).unwrap().join("clips/escape.png"),
        )
        .unwrap();

        assert!(matches!(
            load_clip_from(&pdf, "clips/escape.png"),
            Err(SidecarError::InvalidClipPath { .. })
        ));
    }

    #[test]
    fn load_clip_reports_a_missing_file_as_io() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        save_clip_to(&pdf, b"png").unwrap();

        assert!(matches!(
            load_clip_from(&pdf, "clips/clip-9999.png"),
            Err(SidecarError::Io { .. })
        ));
    }

    #[test]
    fn ensure_allowed_rejects_an_unregistered_path() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        fs::write(&pdf, b"%PDF-1.4").unwrap();
        let state = AllowedPdfs::new();

        assert!(matches!(
            ensure_allowed(&state, pdf.to_str().unwrap()),
            Err(SidecarError::PathNotAllowed { .. })
        ));
    }

    #[test]
    fn ensure_allowed_rejects_a_path_that_does_not_exist() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("ghost.pdf");
        let state = AllowedPdfs::new();

        assert!(matches!(
            ensure_allowed(&state, pdf.to_str().unwrap()),
            Err(SidecarError::PathNotAllowed { .. })
        ));
    }

    #[test]
    fn ensure_allowed_accepts_a_registered_path() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        fs::write(&pdf, b"%PDF-1.4").unwrap();
        let state = AllowedPdfs::new();
        state.insert(fs::canonicalize(&pdf).unwrap());

        assert_eq!(
            ensure_allowed(&state, pdf.to_str().unwrap()).unwrap(),
            fs::canonicalize(&pdf).unwrap(),
        );
    }

    #[cfg(unix)]
    #[test]
    fn ensure_allowed_accepts_the_registered_path_via_a_symlink() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("paper.pdf");
        fs::write(&real, b"%PDF-1.4").unwrap();
        let link = dir.path().join("alias.pdf");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let state = AllowedPdfs::new();
        state.insert(fs::canonicalize(&real).unwrap());

        assert_eq!(
            ensure_allowed(&state, link.to_str().unwrap()).unwrap(),
            fs::canonicalize(&real).unwrap(),
        );
    }

    #[test]
    fn saved_annotations_json_is_readable_v1() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("paper.pdf");
        save_annotations_to(&pdf, &sample_annotations(), None).unwrap();

        let raw = fs::read_to_string(annotations_path(&pdf).unwrap()).unwrap();
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(value["version"], 1);
        assert_eq!(value["highlights"][0]["createdAt"], "2026-08-01T00:00:00Z");
        assert_eq!(value["clips"][0]["file"], "clips/clip-0001.png");
        assert!(raw.ends_with('\n'));
    }
}
