// Release builds must be warning-free; this turns any remaining warning into a
// hard error so it can't slip into a published artifact.
#![cfg_attr(not(debug_assertions), deny(warnings))]

mod app_state;
mod can_communication;
mod can_manager;
mod dbc_parser;
mod distribution;
mod j1939;
#[cfg(target_os = "linux")]
mod linux_environment;
mod logger;
mod project;
mod sim_generator;
mod updater;
mod tab_windows;
mod isotp;
mod uds;
#[cfg(windows)]
mod windows_runtime;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use app_state::AppState;
use can_communication::{CalculatedTiming, ChannelCapabilities, ChannelSettings, ChannelTiming, FrameFormat, FrameUpdate, TxFormat};
use can_manager::{CanManager, ChannelInfo, FrameInfo, ManagerShared, ManagerState, SignalSample};
use dbc_parser::ParsedDbc;
use project::Project;
use serde::{Deserialize, Serialize};
use sim_generator::SignalGen;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
use tauri::{Manager, State};

use log::{debug, error, info};

// ── Tauri managed state ───────────────────────────────────────────────────────

struct TauriState {
    native_window_resize: bool,
    #[cfg(feature = "demo")]
    demo_dir: tempfile::TempDir,
    app_state: Arc<AppState>,
    can_manager: ManagerState,
    capture_state: Arc<Mutex<can_manager::ManagerShared>>,
    sys: Mutex<System>,
    // Cached on first system_resources call; None = not yet discovered.
    webkit_pids: Mutex<Option<Vec<Pid>>>,
}

// ── Sudo ──────────────────────────────────────────────────────────────────────

#[tauri::command]
async fn start_recording(path: String, start_ms: u64, state: State<'_, TauriState>) -> Result<can_manager::RecordingStatus, String> {
    state.can_manager.lock().map_err(|e| e.to_string())?.start_recording(path, start_ms)
}

#[tauri::command]
async fn stop_recording(state: State<'_, TauriState>) -> Result<can_manager::RecordingStatus, String> {
    Ok(state.can_manager.lock().map_err(|e| e.to_string())?.stop_recording())
}

#[tauri::command]
fn recording_status(state: State<'_, TauriState>) -> Result<can_manager::RecordingStatus, String> {
    Ok(state.can_manager.lock().map_err(|e| e.to_string())?.recording_status())
}

#[tauri::command]
fn provide_admin_password(password: Option<String>, state: State<'_, TauriState>) {
    state.app_state.provide_admin_password(password);
}

// ── CAN channel commands ──────────────────────────────────────────────────────

#[tauri::command]
fn list_can_interfaces(state: State<'_, TauriState>) -> Result<Vec<ChannelInfo>, String> {
    state.can_manager.lock().map_err(|e| e.to_string())?.list_channels()
}

#[tauri::command]
fn create_channel(backend_name: String, channel_name: String, state: State<'_, TauriState>) -> Result<can_manager::CreatedChannel, String> {
    state
        .can_manager
        .lock()
        .map_err(|e| e.to_string())?
        .create_channel(&backend_name, &channel_name)
}

#[tauri::command]
fn assign_channels(assignments: Vec<(u32, ChannelInfo)>, state: State<'_, TauriState>) -> Result<Vec<bool>, String> {
    state.can_manager.lock().map_err(|e| e.to_string())?.assign_channels(assignments)
}

#[tauri::command]
fn remove_channel(channel_handle: u32, state: State<'_, TauriState>) -> Result<(), String> {
    state.can_manager.lock().map_err(|e| e.to_string())?.remove_channel(channel_handle)
}

#[tauri::command]
fn set_channel_display_name(channel_handle: u32, display_name: Option<String>, state: State<'_, TauriState>) -> Result<(), String> {
    state
        .can_manager
        .lock()
        .map_err(|e| e.to_string())?
        .set_channel_display_name(channel_handle, display_name)
}

#[tauri::command]
fn created_channels(state: State<'_, TauriState>) -> Result<Vec<ChannelInfo>, String> {
    Ok(state.can_manager.lock().map_err(|e| e.to_string())?.created_channels_info())
}

#[tauri::command]
async fn timing_options(
    backend: String,
    name: String,
    bitrate: u32,
    mode: FrameFormat,
    data_bitrate: Option<u32>,
    timing: ChannelTiming,
    state: State<'_, TauriState>,
) -> Result<Vec<CalculatedTiming>, String> {
    let manager = Arc::clone(&state.can_manager);
    tauri::async_runtime::spawn_blocking(move || {
        let settings = ChannelSettings { bitrate, mode, data_bitrate, timing, listen_only: false };
        manager.lock().map_err(|e| e.to_string())?.timing_options(&backend, &name, settings)
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()))
}

#[tauri::command]
async fn open_channel(
    channel_handle: u32,
    bitrate: u32,
    mode: Option<FrameFormat>,
    data_bitrate: Option<u32>,
    timing: Option<ChannelTiming>,
    listen_only: Option<bool>,
    dbc_path: Option<String>,
    protocol: Option<String>,
    resume_capture: Option<bool>,
    open_attempt: Option<u32>,
    state: State<'_, TauriState>,
) -> Result<Option<ParsedDbc>, String> {
    let can_manager = Arc::clone(&state.can_manager);
    let proto = can_manager::Protocol::from_config(protocol.as_deref());
    let settings = ChannelSettings {
        bitrate, mode: mode.unwrap_or_default(), data_bitrate, timing: timing.unwrap_or_default(), listen_only: listen_only.unwrap_or(false),
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        CanManager::open_channel(
            &can_manager, channel_handle, settings, dbc_path.as_deref(), proto,
            resume_capture.unwrap_or(false), open_attempt,
        )
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));

    match &result {
        Ok(_) => info!("Opened channel {channel_handle}"),
        Err(e) if e == can_communication::SOCKETCAND_OPEN_CANCELLED => debug!("{e}: {channel_handle}"),
        // The frontend reports the first failure and keeps background retries quiet.
        Err(e) if resume_capture.unwrap_or(false) => debug!("Failed to reopen channel {channel_handle}: {e}"),
        Err(e) => error!("Failed to open channel {channel_handle}: {e}"),
    }
    result
}

#[tauri::command]
fn close_channel(channel_handle: u32, socketcand_attempt: Option<u32>, state: State<'_, TauriState>) -> Result<bool, String> {
    debug!("Close channel request: handle={channel_handle}");
    state.can_manager.lock().map_err(|e| e.to_string())?.close_channel(channel_handle, socketcand_attempt)
}

/// Full Rust log history (ring-buffered). The frontend fetches this on every
/// load and follows live "rust-log" events from there, deduping by `seq`.
#[tauri::command]
fn get_logs() -> Vec<logger::LogEntry> {
    logger::history()
}

/// Close all hardware and forget every channel. Called by the frontend on startup
/// so a page reload doesn't collide with channels left open by the previous load.
#[tauri::command]
fn reset_backend(state: State<'_, TauriState>) -> Result<(), String> {
    state.can_manager.lock().map_err(|e| e.to_string())?.reset();
    Ok(())
}

#[derive(Serialize)]
struct RemappedChannel {
    old_handle: u32,
    capabilities: Option<ChannelCapabilities>,
    new_handle: u32,
    /// Backend the channel resolved to after the reload — may differ from the
    /// backend it had before when the name moved backends.
    backend: String,
    available: bool,
}

#[derive(Serialize)]
struct ReloadedBackends {
    remapped: Vec<RemappedChannel>,
    first_frame_sequence: Option<u64>,
}

#[tauri::command]
fn reload_backends(start_capture: Option<bool>, state: State<'_, TauriState>) -> Result<ReloadedBackends, String> {
    let (remapped, first_frame_sequence) = state.can_manager.lock().map_err(|e| e.to_string())?
        .reload_backends(start_capture.unwrap_or(false))?;
    let remapped = remapped
        .into_iter()
        .map(|(old_handle, created)| RemappedChannel {
            old_handle,
            capabilities: created.capabilities,
            new_handle: created.handle,
            backend: created.backend,
            available: created.available,
        })
        .collect();
    Ok(ReloadedBackends { remapped, first_frame_sequence })
}

/// Parse a DBC file from disk. Lets the frontend show a channel's signal tree
/// before the channel is opened.
#[tauri::command]
fn parse_dbc(channel_handle: u32, path: String, state: State<'_, TauriState>) -> Result<ParsedDbc, String> {
    let dbc = Arc::new(ParsedDbc::new(&path)?);
    let dbc = state.capture_state.lock().map_err(|e| e.to_string())?.set_editor_dbc(channel_handle, Some(dbc))?
        .ok_or("No DBC loaded for this channel")?;
    Ok((*dbc).clone())
}

// ── Send commands ─────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct SendMessageCmd {
    #[serde(flatten)]
    tx: TxFormat,
    channel_handle: u32,
    message_id: u32,
    signal_values: HashMap<String, f64>,
    /// Per-signal value generators, evaluated once at t=0 — a one-shot send of
    /// an E2E-protected message still gets its checksum/counter bytes.
    #[serde(default)]
    generators: HashMap<String, SignalGen>,
}

#[tauri::command]
fn send_message(cmd: SendMessageCmd, state: State<'_, TauriState>) -> Result<(), String> {
    state
        .can_manager
        .lock()
        .map_err(|e| e.to_string())?
        .send_message(cmd.channel_handle, cmd.message_id, &cmd.signal_values, &cmd.generators, cmd.tx)
}

#[derive(Serialize)]
struct EncodedMessage {
    can_id: u32,
    is_extended: bool,
    format: FrameFormat,
    brs: bool,
    data: Vec<u8>,
}

#[tauri::command]
fn encode_message(cmd: SendMessageCmd, dbc_revision: u32, state: State<'_, TauriState>) -> Result<EncodedMessage, String> {
    // Opening hardware can hold the manager lock while waiting for the password dialog.
    let frame = can_manager::ManagerShared::encode_message_once(
        &state.capture_state, cmd.channel_handle, cmd.message_id, &cmd.signal_values, &cmd.generators, cmd.tx, Some(dbc_revision),
    )?;
    Ok(EncodedMessage {
        can_id: frame.can_id,
        is_extended: frame.is_extended,
        format: frame.metadata.format,
        brs: frame.metadata.brs,
        data: frame.data,
    })
}

#[derive(Deserialize)]
struct SendFrameCmd {
    #[serde(flatten)]
    tx: TxFormat,
    channel_handle: u32,
    can_id: u32,
    data: Vec<u8>,
    /// Explicit frame format; omitted (None) falls back to inferring it from
    /// the id value (> 0x7FF ⇒ extended).
    is_extended: Option<bool>,
}

#[tauri::command]
fn send_frame(cmd: SendFrameCmd, state: State<'_, TauriState>) -> Result<(), String> {
    state
        .can_manager
        .lock()
        .map_err(|e| e.to_string())?
        .send_frame(cmd.channel_handle, cmd.can_id, cmd.data, cmd.is_extended, cmd.tx)
}

#[derive(Deserialize)]
struct AddPeriodicFrameCmd {
    #[serde(flatten)]
    tx: TxFormat,
    channel_handle: u32,
    can_id: u32,
    data: Vec<u8>,
    period_ms: u64,
    /// Explicit frame format; omitted (None) falls back to inferring it from
    /// the id value (> 0x7FF ⇒ extended).
    is_extended: Option<bool>,
}

#[tauri::command]
fn add_periodic_frame(cmd: AddPeriodicFrameCmd, state: State<'_, TauriState>) -> Result<u64, String> {
    use crate::can_communication::CanFrame as RawFrame;
    state.can_manager.lock().map_err(|e| e.to_string())?.add_periodic_frame(
        cmd.channel_handle,
        RawFrame {
            metadata: cmd.tx.metadata(FrameFormat::Classical),
            can_id: cmd.can_id,
            is_extended: cmd.is_extended.unwrap_or(cmd.can_id > 0x7FF),
            data: cmd.data,
            timestamp_ms: None,
            error: None,
        },
        cmd.period_ms,
    )
}

#[derive(Deserialize)]
struct AddPeriodicMessageCmd {
    #[serde(flatten)]
    tx: TxFormat,
    channel_handle: u32,
    message_id: u32,
    signal_values: HashMap<String, f64>,
    /// Per-signal value generators (keyed by signal name); signals not listed
    /// send their constant value from `signal_values`.
    #[serde(default)]
    generators: HashMap<String, SignalGen>,
    period_ms: u64,
}

#[tauri::command]
fn add_periodic_message(cmd: AddPeriodicMessageCmd, state: State<'_, TauriState>) -> Result<u64, String> {
    state.can_manager.lock().map_err(|e| e.to_string())?.add_periodic_message(
        cmd.channel_handle,
        cmd.message_id,
        &cmd.signal_values,
        &cmd.generators,
        cmd.period_ms,
        cmd.tx,
    )
}

#[derive(Deserialize)]
struct UpdatePeriodicMessageCmd {
    #[serde(flatten)]
    tx: TxFormat,
    channel_handle: u32,
    periodic_handle: u64,
    message_id: u32,
    signal_values: HashMap<String, f64>,
    #[serde(default)]
    generators: HashMap<String, SignalGen>,
    period_ms: u64,
}

/// Re-encode a running periodic DBC message and swap it in place — unlike
/// remove + add there is no transmission gap or phase reset.
#[tauri::command]
fn update_periodic_message(cmd: UpdatePeriodicMessageCmd, state: State<'_, TauriState>) -> Result<(), String> {
    state.can_manager.lock().map_err(|e| e.to_string())?.update_periodic_message(
        cmd.channel_handle,
        cmd.periodic_handle,
        cmd.message_id,
        &cmd.signal_values,
        &cmd.generators,
        cmd.period_ms,
        cmd.tx,
    )
}

#[derive(Deserialize)]
struct UpdatePeriodicFrameCmd {
    can_id: Option<u32>,
    is_extended: Option<bool>,
    #[serde(flatten)]
    tx: TxFormat,
    channel_handle: u32,
    periodic_handle: u64,
    data: Vec<u8>,
    period_ms: u64,
}

/// Update a running periodic raw frame in place.
#[tauri::command]
fn update_periodic_frame(cmd: UpdatePeriodicFrameCmd, state: State<'_, TauriState>) -> Result<(), String> {
    state.can_manager.lock().map_err(|e| e.to_string())?.update_periodic_frame(
        cmd.channel_handle,
        cmd.periodic_handle,
        FrameUpdate { data: cmd.data, can_id: cmd.can_id, is_extended: cmd.is_extended, tx: cmd.tx },
        cmd.period_ms,
    )
}

#[derive(Deserialize)]
struct RemovePeriodicCmd {
    channel_handle: u32,
    periodic_handle: u64,
}

#[tauri::command]
fn remove_periodic(cmd: RemovePeriodicCmd, state: State<'_, TauriState>) -> Result<(), String> {
    state
        .can_manager
        .lock()
        .map_err(|e| e.to_string())?
        .remove_periodic(cmd.channel_handle, cmd.periodic_handle)
}

// ── Query commands ────────────────────────────────────────────────────────────

#[tauri::command]
fn finish_capture_start(state: State<'_, TauriState>) -> Result<can_manager::CaptureStart, String> {
    state.can_manager.lock().map_err(|e| e.to_string())?.finish_capture_start()
}

#[tauri::command]
fn uds_snapshot(after_history_id: Option<u64>, known_settled_reads: Vec<u64>, state: State<'_, TauriState>) -> Result<uds::Snapshot, String> {
    Ok(state.capture_state.lock().map_err(|error| error.to_string())?.uds.snapshot_since(after_history_id, &known_settled_reads))
}

#[tauri::command]
fn uds_save_target(id: Option<u32>, config: uds::TargetConfig, state: State<'_, TauriState>) -> Result<u32, String> {
    state.capture_state.lock().map_err(|error| error.to_string())?.save_uds_target(id, config)
}

#[tauri::command]
fn uds_remove_target(id: u32, state: State<'_, TauriState>) -> Result<(), String> {
    state.capture_state.lock().map_err(|error| error.to_string())?.uds.remove_target(id);
    Ok(())
}

#[tauri::command]
fn uds_read(id: u32, read: uds::Read, state: State<'_, TauriState>) -> Result<u64, String> {
    let mut capture = state.capture_state.lock().map_err(|error| error.to_string())?;
    if capture.uds.target_channel(id).is_some_and(|channel| capture.isotp.busy(channel)) {
        return Err("An ISO-TP transfer is already active on this channel".into());
    }
    capture.uds.read(id, read)
}

#[tauri::command]
fn uds_cancel(id: u64, state: State<'_, TauriState>) -> Result<(), String> {
    state.capture_state.lock().map_err(|error| error.to_string())?.uds.cancel(id);
    Ok(())
}

use can_manager::response_rules::{Arm, Snapshot};

#[tauri::command]
fn arm_response(cmd: Arm, state: State<'_, TauriState>) -> Result<(), String> {
    state.capture_state.lock().map_err(|e| e.to_string())?.arm_response(cmd)
}

#[tauri::command]
fn disarm_response(id: Option<String>, state: State<'_, TauriState>) -> Result<(), String> {
    state.capture_state.lock().map_err(|e| e.to_string())?.responses.disarm(id.as_deref());
    Ok(())
}

#[tauri::command]
fn response_snapshot(state: State<'_, TauriState>) -> Result<Vec<Snapshot>, String> {
    Ok(state.capture_state.lock().map_err(|e| e.to_string())?.responses.snapshot())
}

#[tauri::command]
fn disable_response_channel(channel: u32, state: State<'_, TauriState>) -> Result<(), String> {
    state.capture_state.lock().map_err(|e| e.to_string())?.responses.close(channel, None);
    Ok(())
}

#[tauri::command]
fn stop_capture_protocols(state: State<'_, TauriState>) -> Result<Vec<String>, String> {
    let mut capture = state.capture_state.lock().map_err(|error| error.to_string())?;
    capture.isotp.stop_capture();
    let armed = capture.responses.stop();
    capture.uds.stop_capture();
    capture.capture_deferred_isotp(std::time::Instant::now());
    capture.stop_j1939();
    Ok(armed)
}

#[tauri::command]
fn j1939_snapshot(state: State<'_, TauriState>) -> Result<Vec<j1939::ChannelSnapshot>, String> {
    Ok(state.capture_state.lock().map_err(|error| error.to_string())?.j1939_snapshot())
}

#[tauri::command]
fn j1939_request(request: j1939::Request, state: State<'_, TauriState>) -> Result<(), String> {
    state.capture_state.lock().map_err(|error| error.to_string())?.j1939_request(request)
}

#[tauri::command]
async fn j1939_trace_frame(channel: u32, sequence: u64, state: State<'_, TauriState>) -> Result<Option<can_manager::TraceSourceFrame>, String> {
    let capture = Arc::clone(&state.capture_state);
    tauri::async_runtime::spawn_blocking(move || {
        Ok(ManagerShared::published_snapshot(&capture, Some(sequence))?.j1939_trace_frame(channel, sequence))
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
fn isotp_send(request: isotp::SendRequest, state: State<'_, TauriState>) -> Result<u64, String> {
    let mut capture = state.capture_state.lock().map_err(|error| error.to_string())?;
    if capture.uds.active_on(request.channel) {
        return Err("A diagnostic request is already active on this channel".into());
    }
    capture.isotp.send(request)
}

#[tauri::command]
fn isotp_result(channel: u32, id: u64, state: State<'_, TauriState>) -> Result<Option<isotp::SendResult>, String> {
    Ok(state.capture_state.lock().map_err(|error| error.to_string())?.isotp.result(channel, id))
}

#[tauri::command]
fn isotp_cancel(channel: u32, id: u64, state: State<'_, TauriState>) -> Result<(), String> {
    state.capture_state.lock().map_err(|error| error.to_string())?.isotp.cancel(channel, id);
    Ok(())
}

#[tauri::command]
fn isotp_start_periodic(request: isotp::SendRequest, period_ms: u64, state: State<'_, TauriState>) -> Result<u64, String> {
    state.capture_state.lock().map_err(|error| error.to_string())?.isotp.start_periodic(request, period_ms, std::time::Instant::now())
}

#[tauri::command]
fn isotp_periodic_result(id: u64, state: State<'_, TauriState>) -> Result<Option<isotp::PeriodicResult>, String> {
    Ok(state.capture_state.lock().map_err(|error| error.to_string())?.isotp.periodic_result(id))
}

#[tauri::command]
fn isotp_stop_periodic(id: u64, state: State<'_, TauriState>) -> Result<(), String> {
    state.capture_state.lock().map_err(|error| error.to_string())?.isotp.stop_periodic(id);
    Ok(())
}

#[tauri::command]
async fn uds_trace_frames(channel: u32, sequences: Vec<u64>, state: State<'_, TauriState>) -> Result<Vec<can_manager::TraceSourceFrame>, String> {
    let capture = Arc::clone(&state.capture_state);
    tauri::async_runtime::spawn_blocking(move || {
        let through = sequences.iter().copied().max().unwrap_or(0);
        ManagerShared::published_snapshot(&capture, Some(through))?.uds_trace_frames(channel, sequences)
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn clear_trace_timing(capture_id: u64, state: State<'_, TauriState>) -> Result<u64, String> {
    let capture = Arc::clone(&state.capture_state);
    tauri::async_runtime::spawn_blocking(move || {
        Ok(capture.lock().map_err(|e| e.to_string())?.clear_timing(capture_id))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn trace_timing(state: State<'_, TauriState>) -> Result<can_manager::TimingSnapshot, String> {
    let capture = Arc::clone(&state.capture_state);
    tauri::async_runtime::spawn_blocking(move || {
        Ok(capture.lock().map_err(|e| e.to_string())?.timing_snapshot())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn get_frames(handle: Option<u32>, limit: Option<usize>, state: State<'_, TauriState>) -> Result<Vec<FrameInfo>, String> {
    let capture = Arc::clone(&state.capture_state);
    tauri::async_runtime::spawn_blocking(move || {
        Ok(capture.lock().map_err(|e| e.to_string())?.get_frames(handle, limit.unwrap_or(100)))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn trace_history_page(query: can_manager::TraceHistoryQuery, state: State<'_, TauriState>) -> Result<can_manager::TraceHistoryPage, String> {
    let capture = Arc::clone(&state.capture_state);
    tauri::async_runtime::spawn_blocking(move || {
        Ok(capture.lock().map_err(|error| error.to_string())?.trace_history_page(query))
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
async fn get_signal_history(
    handle: u32,
    message_id: u32,
    signal_name: String,
    since_ms: u64,
    dbc_revision: Option<u32>,
    state: State<'_, TauriState>,
) -> Result<Vec<SignalSample>, String> {
    debug!("get_signal_history: handle={handle}, message_id={message_id:#x}, signal_name={signal_name}, since_ms={since_ms}");
    // Retained plots are available while an adapter open waits for credentials.
    let capture = Arc::clone(&state.capture_state);
    tauri::async_runtime::spawn_blocking(move || {
        Ok(capture.lock().map_err(|e| e.to_string())?
            .get_signal_history(handle, message_id, &signal_name, since_ms, dbc_revision))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Per-channel bus statistics (frames/sec, bus load, error counters); polled
/// by the frontend at ~1 Hz while capture is running.
#[tauri::command]
fn get_bus_stats(state: State<'_, TauriState>) -> Result<Vec<can_manager::BusStats>, String> {
    Ok(state.can_manager.lock().map_err(|e| e.to_string())?.get_bus_stats())
}

#[tauri::command]
fn set_window_ms(ms: u64, state: State<'_, TauriState>) -> Result<(), String> {
    state.can_manager.lock().map_err(|e| e.to_string())?.set_window_ms(ms)
}

#[tauri::command]
fn export_frames_csv(path: String, start_ms: u64, state: State<'_, TauriState>) -> Result<usize, String> {
    state
        .can_manager
        .lock()
        .map_err(|e| e.to_string())?
        .export_frames_csv(&path, start_ms)
}

#[tauri::command]
fn export_signals_csv(path: String, start_ms: u64, state: State<'_, TauriState>) -> Result<usize, String> {
    state
        .can_manager
        .lock()
        .map_err(|e| e.to_string())?
        .export_signals_csv(&path, start_ms)
}

// ── Version ───────────────────────────────────────────────────────────────────

#[tauri::command]
fn get_version() -> &'static str {
    env!("GIT_VERSION")
}

// ── App / file commands ───────────────────────────────────────────────────────

#[tauri::command]
fn get_app_data_dir(state: State<'_, TauriState>) -> Result<String, String> {
    #[cfg(feature = "demo")]
    { Ok(state.demo_dir.path().to_string_lossy().into_owned()) }
    #[cfg(not(feature = "demo"))]
    {
        let path = state.app_state.app.path().app_data_dir().map_err(|e| e.to_string())?;
        // A fresh edition must be able to save preferences before its first
        // project/session save creates the directory (notably on Windows).
        std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
        Ok(path.to_string_lossy().into_owned())
    }
}

#[tauri::command]
fn write_text_file(path: String, content: String) -> Result<(), String> {
    std::fs::write(&path, content).map_err(|e| e.to_string())
}

#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| e.to_string())
}

/// Binary counterpart of `write_text_file`; used e.g. for PNG plot exports.
#[tauri::command]
fn write_binary_file(path: String, data: Vec<u8>) -> Result<(), String> {
    std::fs::write(&path, data).map_err(|e| e.to_string())
}

#[tauri::command]
fn file_exists(path: String) -> Result<bool, String> {
    std::path::Path::new(&path).try_exists().map_err(|e| e.to_string())
}

#[test]
fn file_exists_surfaces_filesystem_errors() {
    assert!(file_exists("invalid\0path.canvaz".to_owned()).is_err());
}

// ── Project commands ──────────────────────────────────────────────────────────

#[tauri::command]
fn save_project(path: String, project: Project) -> Result<(), String> {
    project.save(&path)
}

#[tauri::command]
fn project_has_changes(path: String, project: Project) -> bool {
    project.has_changes(&path)
}

#[tauri::command]
fn load_project(path: String) -> Result<Project, String> {
    Project::load(&path)
}

#[derive(Serialize)]
struct ProcessInfo {
    name: String,
    pid: u32,
    cpu: f32,
    memory: u64,
}

#[derive(Serialize)]
struct SystemResources {
    processes: Vec<ProcessInfo>,
    frame_count: usize,
    frame_bytes: usize,
}

#[tauri::command]
fn system_resources(state: State<'_, TauriState>) -> Result<SystemResources, String> {
    let main_pid = Pid::from_u32(std::process::id());
    let mut sys = state.sys.lock().map_err(|e| e.to_string())?;
    let mut webkit_pids = state.webkit_pids.lock().map_err(|e| e.to_string())?;

    let nproc = std::thread::available_parallelism().map_or(1, |n| n.get());

    if webkit_pids.is_none() {
        // One-time full scan to find WebKit child processes by name.
        sys.refresh_processes(ProcessesToUpdate::All, true);
        let found: Vec<Pid> = sys
            .processes()
            .values()
            .filter(|p| {
                let name = p.name().to_string_lossy().to_lowercase();
                (p.parent() == Some(main_pid)) && (name.contains("webkit") || name.contains("webview"))
            })
            .map(|p| p.pid())
            .collect();
        *webkit_pids = Some(found);
    } else {
        // Fast path: only refresh the exact PIDs we care about.
        let mut pids = vec![main_pid];
        pids.extend_from_slice(webkit_pids.as_ref().unwrap());

        let specifics = ProcessRefreshKind::nothing().with_cpu().with_memory();
        sys.refresh_processes_specifics(ProcessesToUpdate::Some(&pids), true, specifics);
    }

    let child_pids = webkit_pids.as_ref().unwrap();
    let mut result = Vec::new();

    if let Some(p) = sys.process(main_pid) {
        result.push(ProcessInfo {
            name: p.name().to_string_lossy().into_owned(),
            pid: main_pid.as_u32(),
            cpu: p.cpu_usage() / nproc as f32,
            memory: p.memory(),
        });
    }
    for &pid in child_pids {
        if let Some(p) = sys.process(pid) {
            result.push(ProcessInfo {
                name: p.name().to_string_lossy().into_owned(),
                pid: pid.as_u32(),
                cpu: p.cpu_usage() / nproc as f32,
                memory: p.memory(),
            });
        }
    }

    let (frame_count, frame_bytes) = state.can_manager.lock().map_err(|e| e.to_string())?.frame_stats();

    Ok(SystemResources {
        processes: result,
        frame_count,
        frame_bytes,
    })
}

// Demo metadata is absent in normal builds. The scene is seeded after the
// frontend resets the backend, and uses the regular frame/history queries.
#[tauri::command]
fn demo_scene(state: State<'_, TauriState>) -> Result<Option<serde_json::Value>, String> {
    #[cfg(feature = "demo")]
    {
        let path = state.demo_dir.path().join("powertrain.dbc");
        std::fs::write(&path, include_str!("../../demo/powertrain.dbc")).map_err(|e| e.to_string())?;
        let dbc = ParsedDbc::new(&path.to_string_lossy())?;
        let start_ms = 1_700_000_000_000u64;
        state.can_manager.lock().map_err(|e| e.to_string())?.seed_demo(dbc.clone(), start_ms)?;
        Ok(Some(serde_json::json!({ "dbc": dbc, "start_ms": start_ms, "duration_ms": 30_000 })))
    }
    #[cfg(not(feature = "demo"))]
    { let _ = state; Ok(None) }
}

#[tauri::command]
fn demo_ready(state: State<'_, TauriState>) -> Result<(), String> {
    #[cfg(feature = "demo")]
    {
        // Keep capture readiness out of the visible window title.
        let _ = state;
        println!("CANVAZ_SCENE_READY");
    }
    #[cfg(not(feature = "demo"))]
    let _ = state;
    Ok(())
}

// ── Entry point ───────────────────────────────────────────────────────────────

#[tauri::command]
fn has_native_window_resize(state: State<'_, TauriState>) -> bool {
    state.native_window_resize
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "linux")]
    linux_environment::prepare();
    logger::init();

    #[cfg(windows)]
    if !windows_runtime::prepare() {
        return;
    }

    debug!("Starting can-signals-tauri version {}", env!("GIT_VERSION"));
    tauri::Builder::default()
        .manage(updater::UpdateState::default())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            tab_windows::create_main_window(app)?;
            #[cfg(windows)]
            let native_window_resize = if let Some(window) = app.get_webview_window("main") {
                windows_runtime::configure_main_window(&window)?
            } else {
                false
            };
            #[cfg(not(windows))]
            let native_window_resize = false;
            #[cfg(target_os = "linux")]
            if let Some(window) = app.get_webview_window("main") {
                window.set_decorations(false)?;
            }
            logger::set_app(app.handle().clone());
            let app_state = AppState::new(app.handle().clone());
            let manager = CanManager::new(Arc::clone(&app_state));
            app.manage(TauriState {
                native_window_resize,
                #[cfg(feature = "demo")]
                demo_dir: tempfile::tempdir()?,
                app_state,
                capture_state: manager.capture_state(),
                can_manager: Arc::new(Mutex::new(manager)),
                sys: Mutex::new(System::new()),
                webkit_pids: Mutex::new(None),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            has_native_window_resize,
            updater::update_channel,
            updater::open_store_updates,
            updater::update_support,
            updater::download_update,
            updater::install_update,
            updater::restart_demo,
            demo_scene,
            demo_ready,
            get_version,
            get_app_data_dir,
            write_text_file,
            read_text_file,
            write_binary_file,
            file_exists,
            provide_admin_password,
            get_logs,
            start_recording,
            stop_recording,
            recording_status,
            list_can_interfaces,
            timing_options,
            create_channel,
            assign_channels,
            remove_channel,
            set_channel_display_name,
            open_channel,
            close_channel,
            reset_backend,
            reload_backends,
            parse_dbc,
            created_channels,
            send_message,
            encode_message,
            send_frame,
            add_periodic_frame,
            add_periodic_message,
            update_periodic_message,
            update_periodic_frame,
            remove_periodic,
            finish_capture_start,
            uds_snapshot,
            uds_save_target,
            uds_remove_target,
            uds_read,
            uds_cancel,
            stop_capture_protocols,
            arm_response,
            disarm_response,
            response_snapshot,
            disable_response_channel,
            j1939_snapshot,
            j1939_request,
            j1939_trace_frame,
            isotp_send,
            isotp_result,
            isotp_cancel,
            isotp_start_periodic,
            isotp_periodic_result,
            isotp_stop_periodic,
            uds_trace_frames,
            clear_trace_timing,
            trace_timing,
            get_frames,
            trace_history_page,
            get_signal_history,
            get_bus_stats,
            set_window_ms,
            export_frames_csv,
            export_signals_csv,
            save_project,
            project_has_changes,
            load_project,
            system_resources,
        ])
        .build(distribution::context())
        .expect("error while building tauri application")
        .run(|app, event| {
            tab_windows::on_run_event(app, &event);
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<TauriState>().can_manager.lock().unwrap().stop_recording();
            }
        });
}
