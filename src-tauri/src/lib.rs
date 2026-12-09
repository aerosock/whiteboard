use tauri::{Emitter, Manager};
use base64::prelude::*;
use serde::Serialize;

#[cfg(target_os = "linux")]
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeStylusState {
    is_eraser: bool,
    tool_type: String,
    input_source: String,
    gtk_button: u32,
    device_name: String,
}

#[cfg(target_os = "linux")]
fn map_tool_type(t: gdk::DeviceToolType) -> &'static str {
    match t {
        gdk::DeviceToolType::Eraser => "eraser",
        gdk::DeviceToolType::Pen => "pen",
        gdk::DeviceToolType::Brush => "brush",
        gdk::DeviceToolType::Pencil => "pencil",
        gdk::DeviceToolType::Airbrush => "airbrush",
        gdk::DeviceToolType::Mouse => "mouse",
        gdk::DeviceToolType::Lens => "lens",
        _ => "unknown",
    }
}

#[cfg(target_os = "linux")]
fn map_input_source(s: gdk::InputSource) -> &'static str {
    match s {
        gdk::InputSource::Eraser => "eraser",
        gdk::InputSource::Pen => "pen",
        gdk::InputSource::Mouse => "mouse",
        gdk::InputSource::Touchpad => "touchpad",
        gdk::InputSource::Cursor => "cursor",
        gdk::InputSource::Trackpoint => "trackpoint",
        gdk::InputSource::Touchscreen => "touchscreen",
        _ => "unknown",
    }
}

#[cfg(target_os = "linux")]
fn classify_gdk_event(ev: &gdk::Event) -> Option<(bool, &'static str, &'static str, String)> {
    use gdk::prelude::DeviceExt;

    let dev = ev.source_device().or_else(|| ev.device());
    let tool = ev.device_tool();
    let source = dev.as_ref().map(|d| d.source());
    let tool_type = tool.as_ref().map(|t| t.tool_type());

    // Ignore touchscreen/palm events unless explicitly reported as an eraser tool,
    // so palm/finger touches never clobber an active stylus eraser state.
    if source == Some(gdk::InputSource::Touchscreen)
        && tool_type != Some(gdk::DeviceToolType::Eraser)
    {
        return None;
    }

    let dev_name = dev
        .as_ref()
        .and_then(|d| d.name())
        .map(|s| s.to_string())
        .unwrap_or_default();

    let is_eraser = tool_type == Some(gdk::DeviceToolType::Eraser)
        || source == Some(gdk::InputSource::Eraser)
        || dev_name.to_ascii_lowercase().contains("eraser");

    let tool_str = tool_type.map(map_tool_type).unwrap_or("unknown");
    let source_str = source.map(map_input_source).unwrap_or("unknown");

    Some((is_eraser, tool_str, source_str, dev_name))
}

#[cfg(target_os = "linux")]
fn modifier_to_gtk_button(state: gdk::ModifierType) -> u32 {
    if state.contains(gdk::ModifierType::BUTTON2_MASK) {
        2
    } else if state.contains(gdk::ModifierType::BUTTON3_MASK) {
        3
    } else if state.contains(gdk::ModifierType::BUTTON4_MASK) {
        4
    } else if state.contains(gdk::ModifierType::BUTTON5_MASK) {
        5
    } else {
        0
    }
}

#[cfg(target_os = "linux")]
fn handle_gdk_stylus_event(
    ev: &gdk::Event,
    gtk_button: u32,
    win: &tauri::WebviewWindow,
    last_state: &std::cell::RefCell<Option<NativeStylusState>>,
) {
    if let Some((is_eraser, tool_type, input_source, device_name)) = classify_gdk_event(ev) {
        emit_stylus_state_if_changed(
            win,
            last_state,
            NativeStylusState {
                is_eraser,
                tool_type: tool_type.to_string(),
                input_source: input_source.to_string(),
                gtk_button,
                device_name,
            },
        );
    }
}

#[cfg(target_os = "linux")]
fn emit_stylus_state_if_changed(
    win: &tauri::WebviewWindow,
    last_state: &std::cell::RefCell<Option<NativeStylusState>>,
    next: NativeStylusState,
) {
    let mut prev = last_state.borrow_mut();
    if prev.as_ref() == Some(&next) {
        return;
    }
    *prev = Some(next.clone());
    drop(prev);
    let _ = win.emit("native-stylus-state", &next);
}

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
                    let win_for_stylus = window.clone();
                    let _ = window.with_webview(move |webview| {
                        use gtk::prelude::{WidgetExt, WidgetExtManual};
                        use std::cell::RefCell;
                        use std::rc::Rc;
                        use webkit2gtk::glib::object::ObjectExt;
                        use webkit2gtk::{SettingsExt, WebViewExt};

                        let wv = webview.inner();
                        if let Some(settings) = WebViewExt::settings(&wv) {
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

                        // Bridge GTK3 tablet/eraser tool state to the frontend because WebKitGTK
                        // drops GDK_SOURCE_ERASER / GDK_DEVICE_TOOL_TYPE_ERASER metadata down to
                        // plain primary PointerEvents.
                        wv.add_events(
                            gdk::EventMask::PROXIMITY_IN_MASK | gdk::EventMask::PROXIMITY_OUT_MASK,
                        );
                        let last_state: Rc<RefCell<Option<NativeStylusState>>> =
                            Rc::new(RefCell::new(None));

                        {
                            let win = win_for_stylus.clone();
                            let last = Rc::clone(&last_state);
                            wv.connect_proximity_in_event(move |_, ev| {
                                handle_gdk_stylus_event(ev, 0, &win, &last);
                                webkit2gtk::glib::Propagation::Proceed
                            });
                        }

                        {
                            let win = win_for_stylus.clone();
                            let last = Rc::clone(&last_state);
                            wv.connect_proximity_out_event(move |_, _ev| {
                                let should_reset = last
                                    .borrow()
                                    .as_ref()
                                    .map(|s| s.is_eraser || s.gtk_button != 0)
                                    .unwrap_or(false);
                                if should_reset {
                                    emit_stylus_state_if_changed(
                                        &win,
                                        &last,
                                        NativeStylusState {
                                            is_eraser: false,
                                            tool_type: "unknown".to_string(),
                                            input_source: "unknown".to_string(),
                                            gtk_button: 0,
                                            device_name: String::new(),
                                        },
                                    );
                                }
                                webkit2gtk::glib::Propagation::Proceed
                            });
                        }

                        {
                            let win = win_for_stylus.clone();
                            let last = Rc::clone(&last_state);
                            wv.connect_motion_notify_event(move |_, ev| {
                                handle_gdk_stylus_event(
                                    ev,
                                    modifier_to_gtk_button(ev.state()),
                                    &win,
                                    &last,
                                );
                                webkit2gtk::glib::Propagation::Proceed
                            });
                        }

                        {
                            let win = win_for_stylus.clone();
                            let last = Rc::clone(&last_state);
                            wv.connect_button_press_event(move |_, ev| {
                                let btn = ev.button();
                                handle_gdk_stylus_event(
                                    ev,
                                    if btn > 1 { btn } else { 0 },
                                    &win,
                                    &last,
                                );
                                webkit2gtk::glib::Propagation::Proceed
                            });
                        }

                        {
                            let win = win_for_stylus.clone();
                            let last = Rc::clone(&last_state);
                            wv.connect_button_release_event(move |_, ev| {
                                handle_gdk_stylus_event(ev, 0, &win, &last);
                                webkit2gtk::glib::Propagation::Proceed
                            });
                        }
                    });
                }
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
