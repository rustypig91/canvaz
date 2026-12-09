#[cfg(desktop)]
use tauri::{webview::NewWindowResponse, WebviewUrl};
use tauri::{App, AppHandle, Emitter, Manager, RunEvent, WebviewWindow, WebviewWindowBuilder, WindowEvent};

pub fn create_main_window(app: &App) -> tauri::Result<WebviewWindow> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .expect("Missing main window configuration");
    let builder = WebviewWindowBuilder::from_config(app, config)?;
    #[cfg(desktop)]
    let builder = {
        let handle = app.handle().clone();
        builder.on_new_window(move |url, features| {
            let Some(tab) = url.as_str().strip_prefix("about:blank#canvaz-tab-") else {
                return NewWindowResponse::Deny;
            };
            let title = match tab {
                "trace" => "Trace",
                "diagnostics" => "Diagnostics",
                "plot" => "Plot",
                "simulate" => "Transmit",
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
    builder.build()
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
