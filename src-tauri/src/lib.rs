use tauri::Manager;
use base64::prelude::*;

#[tauri::command]
fn is_tiling_wm() -> bool {
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("HYPRLAND_INSTANCE_SIGNATURE").is_some()
            || std::env::var_os("SWAYSOCK").is_some()
            || std::env::var_os("I3SOCK").is_some()
        {
            return true;
        }
        if let Ok(desktop) = std::env::var("XDG_CURRENT_DESKTOP") {
            let d = desktop.to_lowercase();
            if d.contains("hyprland")
                || d.contains("sway")
                || d.contains("i3")
                || d.contains("bspwm")
                || d.contains("dwm")
                || d.contains("xmonad")
                || d.contains("qtile")
                || d.contains("awesome")
            {
                return true;
            }
        }
    }
    false
}

#[tauri::command]
fn set_window_decorations(window: tauri::Window, decorations: bool) -> Result<(), String> {
    window.set_decorations(decorations).map_err(|e| e.to_string())
}

#[tauri::command]
fn read_clipboard_image() -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        // Try wl-paste first (standard on Wayland / Hyprland / Sway)
        if let Ok(output) = std::process::Command::new("wl-paste")
            .args(["-t", "image/png"])
            .output()
        {
            if output.status.success() && !output.stdout.is_empty() {
                let encoded = BASE64_STANDARD.encode(&output.stdout);
                return Some(format!("data:image/png;base64,{}", encoded));
            }
        }

        // Fallback to xclip (standard on X11 / XWayland)
        if let Ok(output) = std::process::Command::new("xclip")
            .args(["-selection", "clipboard", "-t", "image/png", "-o"])
            .output()
        {
            if output.status.success() && !output.stdout.is_empty() {
                let encoded = BASE64_STANDARD.encode(&output.stdout);
                return Some(format!("data:image/png;base64,{}", encoded));
            }
        }
    }
    None
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            is_tiling_wm,
            set_window_decorations,
            read_clipboard_image
        ])
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                if is_tiling_wm() {
                    let _ = window.set_decorations(false);
                }

                #[cfg(target_os = "linux")]
                {
                    let _ = window.with_webview(|webview| {
                        use webkit2gtk::glib::object::ObjectExt;
                        use webkit2gtk::{SettingsExt, WebViewExt};

                        let wv = webview.inner();
                        if let Some(settings) = wv.settings() {
                            settings.set_enable_back_forward_navigation_gestures(false);
                        }
                        wv.set_zoom_level(1.0);
                        wv.connect_zoom_level_notify(|view| {
                            if (view.zoom_level() - 1.0).abs() > f64::EPSILON {
                                view.set_zoom_level(1.0);
                            }
                        });

                        // Strip WebKitGTK's native pinch-zoom and swipe gestures while keeping
                        // touch/pointer events flowing to the canvas handler. Do not steal/unref
                        // these GObjects because WebKitGTK owns their lifetime.
                        unsafe {
                            for key in ["wk-view-zoom-gesture", "wk-view-swipe-gesture"] {
                                if let Some(gesture_ptr) = wv.data::<gobject_sys::GObject>(key) {
                                    gobject_sys::g_signal_handlers_destroy(gesture_ptr.as_ptr());
                                }
                            }
                        }
                    });
                }
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
