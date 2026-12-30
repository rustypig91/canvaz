#[cfg(desktop)]
use tauri::{webview::NewWindowResponse, WebviewUrl};
use tauri::{webview::Color, App, AppHandle, Emitter, Manager, RunEvent, WebviewWindow, WebviewWindowBuilder, WindowEvent};

// Keep these in sync with --bg in src/styles.css. The WebView needs an opaque
// background before it has loaded any HTML or CSS.
const DARK_BACKGROUND: Color = Color(0x1a, 0x1b, 0x1e, 255);
const LIGHT_BACKGROUND: Color = Color(255, 255, 255, 255);

fn saved_theme(preferences: &[u8]) -> &'static str {
    let json = serde_json::from_slice::<serde_json::Value>(preferences).unwrap_or_default();
    match json.get("theme").and_then(|theme| theme.as_str()) {
        Some("light") => "light",
        Some("system") => "system",
        _ => "dark",
    }
}

fn startup_theme(app: &App) -> &'static str {
    // Demo sessions use a fresh temporary profile.
    if cfg!(feature = "demo") {
        return "dark";
    }
    app.path()
        .app_data_dir()
        .ok()
        .and_then(|dir| std::fs::read(dir.join("preferences.json")).ok())
        .map_or("dark", |preferences| saved_theme(&preferences))
}

pub fn create_main_window(app: &App) -> tauri::Result<WebviewWindow> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .expect("Missing main window configuration");
    let theme = startup_theme(app);
    let background = if theme == "light" { LIGHT_BACKGROUND } else { DARK_BACKGROUND };
    // Tauri exposes the system theme only once the window exists. Resolve it
    // before showing the window, without waiting for the page to load.
    let builder = WebviewWindowBuilder::from_config(app, config)?
        .background_color(background)
        .visible(config.visible && theme != "system")
        .initialization_script(format!("window.__CANVAZ_THEME__ = '{theme}';"));
    #[cfg(desktop)]
    let builder = {
        let handle = app.handle().clone();
        builder.on_new_window(move |url, features| {
            let Some(tab) = url.as_str().strip_prefix("about:blank#canvaz-tab-") else {
                return NewWindowResponse::Deny;
            };
            let title = match tab {
                "trace" => "Trace",
                "statistics" => "Statistics",
                "diagnostics" => "Diagnostics",
                "plot" => "Plot",
                "simulate" => "Transmit",
                "dbc-inspector" => "DBC Inspector",
                _ => return NewWindowResponse::Deny,
            };
            // A related webview gives the popup access to the already-running tab's
            // document without starting another copy of the frontend.
            let blank = "about:blank".parse().expect("Valid blank URL");
            match WebviewWindowBuilder::new(&handle, format!("detached-tab-{tab}"), WebviewUrl::External(blank))
                .window_features(features)
                .title(format!("{title} — Canvaz"))
                .inner_size(900.0, 620.0)
                .min_inner_size(360.0, 240.0)
                .disable_drag_drop_handler()
                .on_navigation(|url| matches!(url.scheme(), "about") && url.path() == "blank")
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build()
            {
                Ok(window) => NewWindowResponse::Create { window },
                Err(error) => {
                    log::error!("Could not open detached {title} tab: {error}");
                    NewWindowResponse::Deny
                }
            }
        })
    };
    let window = builder.build()?;
    if theme == "system" {
        if matches!(window.theme(), Ok(tauri::Theme::Light)) {
            if let Err(error) = window.set_background_color(Some(LIGHT_BACKGROUND)) {
                log::warn!("Could not apply the system background: {error}");
            }
        }
        if config.visible {
            window.show()?;
        }
    }
    Ok(window)
}

pub fn on_run_event(app: &AppHandle, event: &RunEvent) {
    let RunEvent::WindowEvent {
        label,
        event: WindowEvent::Destroyed,
        ..
    } = event
    else {
        return;
    };
    if let Some(tab) = label.strip_prefix("detached-tab-") {
        let _ = app.emit_to("main", "detached-tab-closed", tab);
    } else if label == "main" {
        for (label, window) in app.webview_windows() {
            if label.starts_with("detached-tab-") {
                let _ = window.destroy();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_uses_only_recognized_theme_preferences() {
        assert_eq!(saved_theme(br#"{"theme":"light","sidebarWidth":340}"#), "light");
        assert_eq!(saved_theme(br#"{"theme":"system"}"#), "system");
        for data in [r#"{"theme":"dark"}"#, "{}", "bad json", r#"{"theme":"other"}"#, r#"{"theme":1}"#] {
            assert_eq!(saved_theme(data.as_bytes()), "dark");
        }
    }
}
