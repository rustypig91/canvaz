use serde::Serialize;
use std::sync::Mutex;
use std::time::Instant;

#[derive(Serialize)]
pub struct Startup {
    #[serde(skip)]
    started: Instant,
    elapsed_ms: f64,
    window_ms: f64,
    window_visible: bool,
    phases: Vec<(&'static str, f64)>,
}

impl Startup {
    pub fn new() -> Self {
        Self {
            started: Instant::now(),
            elapsed_ms: 0.0,
            window_ms: 0.0,
            window_visible: false,
            phases: Vec::new(),
        }
    }

    pub fn measure<T>(&mut self, label: &'static str, action: impl FnOnce() -> T) -> T {
        let start = Instant::now();
        let result = action();
        self.phases.push((label, start.elapsed().as_secs_f64() * 1000.0));
        result
    }

    pub fn window_created(&mut self, visible: bool) {
        self.window_ms = self.started.elapsed().as_secs_f64() * 1000.0;
        self.window_visible = visible;
    }
}

// Only the first page load belongs to this process launch. On a webview
// reload the frontend measures from navigation instead of using process uptime.
#[tauri::command]
pub fn take_startup_timings(state: tauri::State<'_, Mutex<Option<Startup>>>) -> Option<Startup> {
    let mut startup = state.lock().ok()?.take()?;
    startup.elapsed_ms = startup.started.elapsed().as_secs_f64() * 1000.0;
    Some(startup)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::Manager;

    #[test]
    fn launch_timings_include_failed_drivers_and_are_consumed_once() {
        let app = tauri::test::mock_app();
        let mut startup = Startup::new();
        startup.window_created(true);
        assert_eq!(startup.measure("Driver", || Err::<(), _>("unavailable")), Err("unavailable"));
        app.manage(Mutex::new(Some(startup)));

        let sample = take_startup_timings(app.state()).unwrap();
        assert!(sample.window_visible);
        assert!(sample.elapsed_ms >= sample.window_ms);
        assert_eq!(sample.phases[0].0, "Driver");
        assert!(take_startup_timings(app.state()).is_none());
    }
}
