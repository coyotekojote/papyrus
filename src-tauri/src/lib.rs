pub mod bookmarks;
pub mod keychain;
pub mod pdf_allowlist;
pub mod settings;
pub mod sidecar;
pub mod translation;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        // In-memory allow-list of PDF paths the sidecar commands may write
        // next to (issue #40) — see pdf_allowlist.rs.
        .manage(pdf_allowlist::AllowedPdfs::new())
        .invoke_handler(tauri::generate_handler![
            bookmarks::create_bookmark,
            bookmarks::resolve_bookmark,
            pdf_allowlist::register_pdf_path,
            sidecar::load_annotations,
            sidecar::save_annotations,
            sidecar::load_notes,
            sidecar::save_notes,
            sidecar::save_clip,
            sidecar::load_clip,
            sidecar::sidecar_status,
            settings::load_settings,
            settings::save_settings,
            keychain::save_api_key,
            keychain::delete_api_key,
            keychain::api_key_status,
            translation::translate,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
