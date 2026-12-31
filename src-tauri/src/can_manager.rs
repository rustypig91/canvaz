#[cfg(feature = "demo")]
mod demo;
mod recording;
pub(crate) mod response_rules;
mod diagnostics;
mod trace_history;
mod timing;
pub(crate) use timing::TimingSnapshot;
use crate::can_communication::{TxConfirmation, TxTimeout};
pub(crate) use trace_history::{TraceHistoryPage, TraceHistoryQuery};
pub(crate) use diagnostics::TraceSourceFrame;
pub use recording::RecordingStatus;

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::{
    atomic::{AtomicU32, Ordering},
    mpsc::{sync_channel, RecvTimeoutError},
    Arc, Mutex,
};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::app_state::AppState;
use crate::can_communication::{BusStatus, CalculatedTiming, Can, CanFrame, ChannelCapabilities, ChannelSettings, FrameDataSource, FrameFormat, FrameMetadata, FrameUpdate, TxFormat};
use crate::dbc_parser::{message_key, ParsedDbc, ParsedMessage};
use crate::j1939::{self, J1939Info, TpReassembler};
use crate::sim_generator::{build_frame_source, SignalGen};

#[cfg(feature = "kvaser")]
use crate::can_communication::KvaserBackend;
#[cfg(feature = "pcan")]
use crate::can_communication::PcanBackend;
#[cfg(any(feature = "linux-can", target_os = "linux"))]
use crate::can_communication::SocketCanBackend;

use log::*;

const DEFAULT_WINDOW_MS: u64 = 30_000;

pub type ManagerState = Arc<Mutex<CanManager>>;

static NEXT_CHANNEL_HANDLE: AtomicU32 = AtomicU32::new(1);

// ── Public event / query types ────────────────────────────────────────────────

/// Per-channel protocol interpretation of received frames.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Protocol {
    #[default]
    None,
    J1939,
}

impl Protocol {
    pub fn from_config(s: Option<&str>) -> Self {
        match s {
            Some("j1939") => Protocol::J1939,
            _ => Protocol::None,
        }
    }
}

/// Synthetic rows retain their underlying CAN format as well as the transport.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Transport {
    J1939,
    IsoTp,
}

#[derive(Debug, Clone, Serialize)]
struct CanFrameEvent {
    sequence: u64,
    channel_handle: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    open_attempt: Option<u32>,
    can_id: u32,
    is_extended: bool,
    #[serde(flatten)]
    metadata: FrameMetadata,
    /// An ISO-TP message can contain 65,536 bytes.
    dlc: usize,
    data: Vec<u8>,
    timestamp_ms: u64,
    cycle_time_ms: Option<f64>,
    direction: &'static str,
    dbc_message_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dbc_revision: Option<u32>,
    /// J1939 breakdown of the identifier; only set on J1939 channels.
    #[serde(skip_serializing_if = "Option::is_none")]
    j1939: Option<J1939Info>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reassembled: Option<Transport>,
    /// Bus error frame description; set only on error rows (direction "err").
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    /// Decoded signals as interleaved [value, raw, value, raw, …] pairs in DBC
    /// message signal order. Names/units/message name are NOT sent: the frontend
    /// holds the same parsed DBC and derives them by position, which keeps the
    /// per-frame payload free of strings (they dominated IPC/GC churn at high
    /// frame rates). Raw values survive the f64 round-trip up to 2^53 — the same
    /// limit JSON numbers already imposed. Signals of inactive multiplexer
    /// groups are NaN pairs, which serde_json serializes as null — the frontend
    /// skips those, keeping positions aligned with the DBC signal list.
    signals: Vec<f64>,
}

/// Emitted as a "channel-error" webview event when a channel's RX loop dies
/// (`fatal: true` — the channel no longer receives) or a send fails
/// (`fatal: false`). Rare, so emitted directly rather than batched.
#[derive(Debug, Clone, Serialize)]
struct ChannelErrorEvent {
    channel_handle: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    open_attempt: Option<u32>,
    error: String,
    fatal: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct FrameInfo {
    pub sequence: u64,
    pub channel_handle: u32,
    pub can_id: u32,
    pub is_extended: bool,
    #[serde(flatten)]
    pub metadata: FrameMetadata,
    pub dlc: usize,
    pub data: Vec<u8>,
    pub timestamp_ms: u64,
    pub cycle_time_ms: Option<f64>,
    pub direction: &'static str,
    pub message_name: Option<String>,
    pub dbc_message_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dbc_revision: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub j1939: Option<J1939Info>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reassembled: Option<Transport>,
    /// Bus error frame description; set only on error rows (direction "err").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub signals: Vec<FrameSignal>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FrameSignal {
    pub name: String,
    pub value: f64,
    pub raw: i64,
    pub unit: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SignalSample {
    pub sequence: u64,
    pub timestamp_ms: u64,
    pub timestamp_sub_ms_us: u16,
    pub value: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelInfo {
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<ChannelCapabilities>,
    pub backend: String,
    pub name: String,
}

/// Result of `create_channel`: the allocated handle plus the backend the
/// channel name was actually found in (which may differ from the hint).
#[derive(Debug, Clone, Serialize)]
pub struct CreatedChannel {
    pub capabilities: Option<ChannelCapabilities>,
    pub handle: u32,
    pub backend: String,
    pub available: bool,
}

/// One channel's live health/load numbers, returned by `get_bus_stats`.
/// Rates cover the interval since the previous `get_bus_stats` call.
#[derive(Debug, Clone, Serialize)]
pub struct BusStats {
    pub channel_handle: u32,
    /// Received data frames per second.
    pub rx_fps: f64,
    /// Transmitted frames per second.
    pub tx_fps: f64,
    /// Data field bytes per second, including any padding on the wire.
    pub rx_bytes_per_sec: f64,
    pub tx_bytes_per_sec: f64,
    /// Estimated bus load in percent (0–100) when bitrates are known.
    pub bus_load: Option<f64>,
    /// Total bus error frames seen during the current capture.
    pub error_frames: u64,
    /// Latest controller status from the backend; `None` until first report.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<BusStatus>,
}

// ── Internal frame storage ────────────────────────────────────────────────────

#[derive(Clone)]
struct StoredSignal {
    name: String,
    value: f64,
    raw: i64,
    unit: String,
}

#[derive(Clone)]
struct StoredFrame {
    sequence: u64,
    captured_at: Instant,
    metadata: FrameMetadata,
    can_id: u32,
    is_extended: bool,
    data: Vec<u8>,
    timestamp_ms: u64,
    cycle_time_ms: Option<f64>,
    direction: &'static str,
    message_name: Option<String>,
    j1939: Option<J1939Info>,
    reassembled: Option<Transport>,
    /// Bus error frame description; set only on error rows (direction "err").
    error: Option<String>,
    /// DBC message id this frame decoded against. On J1939 channels it can
    /// differ from `can_id` (PGN match ignores priority/source-address bits);
    /// signal-history queries key on it.
    dbc_msg_id: Option<u32>,
    dbc_revision: Option<u32>,
    signals: Vec<StoredSignal>,
}

impl StoredFrame {
    fn sample_time_us(&self) -> u64 {
        self.metadata.sample_time_us(self.timestamp_ms)
    }

    fn to_frame_info(&self, handle: u32) -> FrameInfo {
        FrameInfo {
            sequence: self.sequence,
            channel_handle: handle,
            can_id: self.can_id,
            is_extended: self.is_extended,
            metadata: self.metadata,
            dlc: self.data.len(),
            j1939: self.j1939,
            reassembled: self.reassembled,
            error: self.error.clone(),
            data: self.data.clone(),
            timestamp_ms: self.timestamp_ms,
            cycle_time_ms: self.cycle_time_ms,
            direction: self.direction,
            message_name: self.message_name.clone(),
            dbc_message_id: self.dbc_msg_id,
            dbc_revision: self.dbc_revision,
            signals: self
                .signals
                .iter()
                .map(|s| FrameSignal {
                    name: s.name.clone(),
                    value: s.value,
                    raw: s.raw,
                    unit: s.unit.clone(),
                })
                .collect(),
        }
    }
}

// ── Per-channel data ──────────────────────────────────────────────────────────

#[derive(Clone, Copy, Default)]
struct Traffic {
    rx_frames: u64,
    tx_frames: u64,
    rx_bytes: u64,
    tx_bytes: u64,
    nominal_bits: u64,
    data_bits: u64,
}

impl Traffic {
    fn record(&mut self, frame: &CanFrame, direction: &str) {
        let bytes = frame.data.len() as u64;
        if direction == "tx" {
            self.tx_frames += 1;
            self.tx_bytes += bytes;
        } else {
            self.rx_frames += 1;
            self.rx_bytes += bytes;
        }
        if frame.metadata.format == FrameFormat::Classical {
            self.nominal_bits += estimate_frame_bits(frame.data.len(), frame.is_extended);
            return;
        }

        let (nominal, phase) = fd_frame_bits(frame);
        self.nominal_bits += nominal;
        if frame.metadata.brs {
            self.data_bits += phase;
        } else {
            self.nominal_bits += phase;
        }
    }
}

/// ISO CAN FD wire lengths, split at BRS and the CRC delimiter. Those two
/// switching bits together take one nominal and one data bit time.
fn fd_frame_bits(frame: &CanFrame) -> (u64, u64) {
    // Count dynamic stuffing across field boundaries, MSB first. Insert the
    // complementary bit before the next bit, stopping at the fixed-stuff CRC.
    let mut last = 0;
    let mut run = 0;
    let mut field = |value: u32, width: u32| {
        let mut length = u64::from(width);
        for shift in (0..width).rev() {
            if run == 5 {
                last ^= 1;
                run = 1;
                length += 1;
            }
            let bit = (value >> shift) & 1;
            run = if bit == last { run + 1 } else { 1 };
            last = bit;
        }
        length
    };
    let mut header = field(0, 1); // SOF
    if frame.is_extended {
        header += field(frame.can_id >> 18, 11) + field(0b11, 2) + field(frame.can_id, 18); // SRR, IDE
        header += field(0, 1); // RRS
    } else {
        header += field(frame.can_id, 11) + field(0, 2); // RRS, IDE
    }
    header += field(0b10, 2) + field(frame.metadata.brs.into(), 1); // FDF, res, BRS
    let dlc = crate::can_communication::fd_len_to_dlc(frame.data.len()).unwrap_or(15);
    let mut data = field(frame.metadata.esi.into(), 1) + field(dlc.into(), 4);
    for &byte in &frame.data {
        data += field(byte.into(), 8);
    }
    // CRC17/21 includes stuff count, fixed stuff bits and delimiter.
    let crc = if frame.data.len() <= 16 { 28 } else { 33 };
    (header + 12, data + crc) // ACK, EOF and intermission use nominal timing.
}

#[derive(Default)]
struct ChannelStats {
    traffic: Traffic,
    error_frames: u64,
    bus_status: Option<BusStatus>,
    /// Baseline at hardware open or the last footer poll.
    last_query: Option<(Instant, Traffic)>,
}

/// Estimated number of bits one frame occupies on the wire, including an
/// average stuff-bit allowance (~1 stuff bit per 5 stuffable bits; worst case
/// is 1 per 4). Standard frames carry 47 fixed bits (SOF through EOF + IFS) of
/// which 34 are stuffable; extended frames 67 fixed / 54 stuffable. All data
/// bits are stuffable.
fn estimate_frame_bits(dlc: usize, extended: bool) -> u64 {
    let data_bits = 8 * dlc.min(8) as u64;
    let (fixed, stuffable) = if extended { (67, 54 + data_bits) } else { (47, 34 + data_bits) };
    fixed + data_bits + stuffable / 5
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Serialize)]
struct TraceFrameKey {
    can_id: u32,
    is_extended: bool,
    format: FrameFormat,
    direction: &'static str,
    reassembled: Option<Transport>,
}

struct ChannelData {
    frames: VecDeque<StoredFrame>,
    startup_frames: Option<VecDeque<StoredFrame>>,
    timing: timing::Timing,
    stopped_timing: Option<timing::Timing>,
    dbc: Option<Arc<ParsedDbc>>,
    /// Definition last loaded for the editor, including before hardware opens.
    editor_dbc: Option<Arc<ParsedDbc>>,
    info: ChannelInfo,
    /// User-chosen display name used in CSV exports; `info.name` stays the
    /// hardware identity used for lookup.
    display_name: Option<String>,
    protocol: Protocol,
    open_attempt: Option<u32>,
    tp: TpReassembler,
    j1939: j1939::Monitor,
    /// Set by the last `open_channel` call. When true, TX entry points refuse
    /// to send so the bus stays undisturbed rather than the frame silently
    /// getting dropped by the hardware's silent/listen-only mode.
    listen_only: bool,
    /// Bitrate from the last `open_channel` call; denominator of the bus-load
    /// estimate. 0 before opening or when the bitrate is unknown.
    bitrate: u32,
    data_bitrate: u32,
    stats: ChannelStats,
}

impl ChannelData {
    // Rules can be armed against the editor DBC before the first capture.
    // Keep that revision only if reopening verifies the same file and contents.
    fn dbc_for_open(&self, parsed: Arc<ParsedDbc>) -> Arc<ParsedDbc> {
        self.editor_dbc.iter().chain(&self.dbc)
            .find(|previous| previous.same_source(&parsed))
            .cloned()
            .unwrap_or(parsed)
    }

    fn set_bus_bitrates(&mut self, settings: ChannelSettings, capabilities: ChannelCapabilities) -> Result<(), String> {
        self.bitrate = if capabilities.external_timing { 0 } else { settings.bitrate };
        self.data_bitrate = if !capabilities.external_timing && settings.mode == FrameFormat::Fd {
            settings.data_bitrate()?
        } else { 0 };
        Ok(())
    }

    fn bus_stats(&self, handle: u32, now: Instant) -> BusStats {
        let current = self.stats.traffic;
        let (start, previous) = self.stats.last_query.unwrap_or((now, current));
        let seconds = now.saturating_duration_since(start).as_secs_f64();
        let rate = |delta: u64| if seconds > 0.0 { delta as f64 / seconds } else { 0.0 };
        let nominal = rate(current.nominal_bits - previous.nominal_bits);
        let data = rate(current.data_bits - previous.data_bits);
        let bus_load = if self.bitrate == 0 || (data > 0.0 && self.data_bitrate == 0) {
            None
        } else {
            let fast = if data > 0.0 { data / self.data_bitrate as f64 } else { 0.0 };
            Some(((nominal / self.bitrate as f64 + fast) * 100.0).min(100.0))
        };
        BusStats {
            channel_handle: handle,
            rx_fps: rate(current.rx_frames - previous.rx_frames),
            tx_fps: rate(current.tx_frames - previous.tx_frames),
            rx_bytes_per_sec: rate(current.rx_bytes - previous.rx_bytes),
            tx_bytes_per_sec: rate(current.tx_bytes - previous.tx_bytes),
            bus_load,
            error_frames: self.stats.error_frames,
            status: self.stats.bus_status,
        }
    }

    fn prepare_capture(&mut self, resume_capture: bool) {
        self.tp = TpReassembler::default();
        if resume_capture {
            self.timing.disconnect();
            // Keep history and cumulative counts, but restart rate sampling
            // and discard the last known controller status.
            self.stats.last_query = None;
            self.stats.bus_status = None;
        } else {
            self.timing = timing::Timing::default();
            self.stats = ChannelStats::default();
        }
    }

    fn begin_capture(&mut self) {
        // Keep the previous snapshot visible until startup successfully commits.
        if self.stopped_timing.is_none() {
            self.stopped_timing = Some(std::mem::take(&mut self.timing));
        }
        self.j1939.close(None, "Capture restarted");
        self.j1939 = j1939::Monitor::default();
        self.prepare_capture(false);
        self.startup_frames = Some(VecDeque::new());
    }

    fn finish_capture(&mut self, now: Instant, window: Duration) {
        if let Some(mut frames) = self.startup_frames.take() {
            self.stopped_timing = None;
            // A quiet channel can stop receiving while other adapters are still opening.
            Self::evict_expired(&mut frames, now, window);
            self.frames = frames;
        }
    }

    fn new(info: ChannelInfo) -> Self {
        Self {
            frames: VecDeque::new(),
            startup_frames: None,
            timing: timing::Timing::default(),
            stopped_timing: None,
            dbc: None,
            editor_dbc: None,
            info,
            display_name: None,
            protocol: Protocol::None,
            open_attempt: None,
            tp: TpReassembler::default(),
            j1939: j1939::Monitor::default(),
            listen_only: false,
            bitrate: 0,
            data_bitrate: 0,
            stats: ChannelStats::default(),
        }
    }

    /// Name shown to the user: the custom display name when set, else the
    /// hardware name.
    fn display_name(&self) -> &str {
        self.display_name.as_deref().unwrap_or(if self.info.backend == "none" { "Unassigned" } else { &self.info.name })
    }

    /// Apply the rolling window to startup traffic independently of the visible capture.
    fn push(&mut self, frame: StoredFrame, window: Duration) {
        let frames = self.startup_frames.as_mut().unwrap_or(&mut self.frames);
        Self::evict_expired(frames, frame.captured_at, window);
        frames.push_back(frame);
    }

    fn evict_expired(frames: &mut VecDeque<StoredFrame>, now: Instant, window: Duration) {
        // Device timestamps can jump or move backward. The deque is ordered
        // by capture, so expire frames using the monotonic capture clock.
        while frames.front().is_some_and(|f| now.saturating_duration_since(f.captured_at) > window) {
            frames.pop_front();
        }
    }

    fn get_frames(&self, handle: u32, limit: usize) -> Vec<FrameInfo> {
        let skip = self.frames.len().saturating_sub(limit);
        self.frames
            .iter()
            .skip(skip)
            .map(|frame| frame.to_frame_info(handle))
            .collect()
    }

    fn get_signal_history(&self, can_id: u32, signal_name: &str, since_ms: u64, dbc_revision: Option<u32>) -> Vec<SignalSample> {
        self.frames
            .iter()
            // Match the decoded identity, not just the wire ID: standard and
            // extended frames may share an ID, and J1939 priority/DA may vary.
            .filter(|f| {
                f.sample_time_us() / 1000 >= since_ms
                    && f.dbc_msg_id == Some(can_id)
                    && dbc_revision.is_none_or(|revision| f.dbc_revision == Some(revision))
            })
            .map(|f| {
                // Keep the frame timestamp as a Plot gap. As in live events,
                // NaN serializes to null and never enters signal storage or CSV.
                let signal = f.signals.iter().find(|s| s.name == signal_name);
                let us = f.sample_time_us();
                SignalSample {
                    sequence: f.sequence,
                    timestamp_ms: us / 1000,
                    timestamp_sub_ms_us: (us % 1000) as u16,
                    value: signal.map_or(f64::NAN, |s| s.value),
                }
            })
            .collect()
    }
}

// ── Shared state (accessed from RX/TX callbacks without holding the CanManager lock) ──

pub(crate) struct ManagerShared {
    #[cfg(feature = "demo")]
    demo_time: Option<Instant>,
    window_ms: u64,
    channels: HashMap<u32, ChannelData>,
    /// (backend_name, hw_index) → channel handle
    index_to_handle: HashMap<(String, u8), u32>,
    /// channel handle → (backend_name, hw_index)
    handle_to_index: HashMap<u32, (String, u8)>,
    /// Frames waiting to be emitted to the frontend. RX/TX callbacks append here
    /// and a flusher thread drains it every FLUSH_INTERVAL_MS as one batched
    /// "can-frame-batch" event — one IPC message per tick instead of per frame.
    pending_captures: VecDeque<PendingCapture>,
    published_timeouts: VecDeque<(Instant, TxTimeout)>,
    capture_wake: Option<std::sync::mpsc::SyncSender<()>>,
    pending_events: Vec<CanFrameEvent>,
    next_frame_sequence: u64,
    capture_id: u64,
    startup_first_frame_sequence: Option<u64>,
    recorder: recording::Recorder,
    pub(crate) uds: crate::uds::Uds,
    pub(crate) isotp: crate::isotp::Sender,
    pub(crate) responses: response_rules::Responses,
    j1939_suspended: bool,
}

impl ManagerShared {
    fn new() -> Self {
        Self {
            #[cfg(feature = "demo")]
            demo_time: None,
            window_ms: DEFAULT_WINDOW_MS,
            channels: HashMap::new(),
            index_to_handle: HashMap::new(),
            handle_to_index: HashMap::new(),
            pending_captures: VecDeque::new(),
            published_timeouts: VecDeque::new(),
            capture_wake: None,
            pending_events: Vec::new(),
            next_frame_sequence: 1,
            capture_id: 0,
            startup_first_frame_sequence: None,
            recorder: recording::Recorder::default(),
            uds: crate::uds::Uds::default(),
            isotp: crate::isotp::Sender::default(),
            responses: Default::default(),
            j1939_suspended: false,
        }
    }

    fn advance_isotp(&mut self, now: Instant) -> Vec<crate::isotp::Dispatch> {
        let uds = &self.uds;
        self.isotp.advance(now, |channel| uds.active_on(channel))
    }

    fn register_channel_info(&mut self, handle: u32, info: ChannelInfo) {
        let Some(channel) = self.channels.get_mut(&handle) else {
            let mut channel = ChannelData::new(info);
            if self.startup_first_frame_sequence.is_some() {
                channel.begin_capture();
            }
            self.channels.insert(handle, channel);
            return;
        };
        let changed = channel.info.backend != info.backend || channel.info.name != info.name;
        channel.info = info;
        if changed {
            let name = channel.display_name().to_owned();
            channel.j1939.close(None, "Channel reassigned");
            channel.j1939 = j1939::Monitor::default();
            self.isotp.remove(handle);
            self.uds.reassign_channel(handle, &name);
        }
    }

    pub(crate) fn last_frame_sequence(&self) -> u64 {
        self.next_frame_sequence - 1
    }

    fn begin_capture(&mut self) -> u64 {
        self.responses.stop();
        self.isotp.start_capture();
        self.uds.start_capture();
        self.j1939_suspended = false;
        // Keep startup traffic separate until the capture commits.
        for channel in self.channels.values_mut() {
            channel.begin_capture();
        }
        self.startup_first_frame_sequence = Some(self.next_frame_sequence);
        self.next_frame_sequence
    }

    fn finish_capture(&mut self) {
        let now = Instant::now();
        let window = Duration::from_millis(self.window_ms);
        for channel in self.channels.values_mut() {
            channel.finish_capture(now, window);
        }
        self.startup_first_frame_sequence = None;
        self.capture_id += 1;
        self.responses.start();
    }

    pub(crate) fn set_editor_dbc(&mut self, handle: u32, dbc: Option<Arc<ParsedDbc>>) -> Result<Option<Arc<ParsedDbc>>, String> {
        let channel = self.channels.get_mut(&handle).ok_or("Channel not found")?;
        let dbc = dbc.map(|parsed| channel.dbc_for_open(parsed));
        if channel.editor_dbc.as_ref().map(|d| d.revision) != dbc.as_ref().map(|d| d.revision) {
            self.responses.dbc_changed(handle);
        }
        channel.editor_dbc = dbc.clone();
        Ok(dbc)
    }

    fn message_dbc(&self, handle: u32, editor_revision: Option<u32>) -> Result<Arc<ParsedDbc>, String> {
        let channel = self.channels.get(&handle);
        if let Some(revision) = editor_revision {
            channel.and_then(|ch| ch.editor_dbc.as_ref()).filter(|dbc| dbc.revision == revision)
                .cloned().ok_or_else(|| "The loaded DBC changed. Try converting again.".into())
        } else {
            channel.and_then(|ch| ch.dbc.clone()).ok_or_else(|| "No DBC loaded for this channel".into())
        }
    }

    pub(crate) fn encode_message_once(
        shared: &Mutex<Self>,
        handle: u32,
        msg_id: u32,
        signal_values: &HashMap<String, f64>,
        generators: &HashMap<String, SignalGen>,
        tx: TxFormat,
        editor_revision: Option<u32>,
    ) -> Result<CanFrame, String> {
        let (mut frame, source) = Self::message_payload(shared, handle, msg_id, signal_values, generators, tx, editor_revision)?;
        // Evaluate generators once at t=0 for checksums and counters.
        if let Some(mut source) = source {
            frame.data = source();
        }
        Ok(frame)
    }

    /// Encode a DBC message and zero-fill to its legal wire length before applying generators.
    fn message_payload(
        shared: &Mutex<Self>,
        handle: u32,
        msg_id: u32,
        signal_values: &HashMap<String, f64>,
        generators: &HashMap<String, SignalGen>,
        tx: TxFormat,
        editor_revision: Option<u32>,
    ) -> Result<(CanFrame, Option<FrameDataSource>), String> {
        let dbc = shared.lock().map_err(|_| "Lock poisoned".to_string())?.message_dbc(handle, editor_revision)?;
        let msg = dbc.messages.get(&msg_id).ok_or_else(|| format!("Message 0x{msg_id:X} not in DBC"))?;
        encode_dbc_transmission(msg, signal_values, generators, tx)
    }

    pub(crate) fn get_signal_history(&self, handle: u32, message_id: u32, signal_name: &str, since_ms: u64, dbc_revision: Option<u32>) -> Vec<SignalSample> {
        self.channels
            .get(&handle)
            .map(|channel| channel.get_signal_history(message_id, signal_name, since_ms, dbc_revision))
            .unwrap_or_default()
    }

    pub(crate) fn get_frames(&self, handle: Option<u32>, limit: usize) -> Vec<FrameInfo> {
        if let Some(h) = handle {
            self.channels.get(&h).map(|c| c.get_frames(h, limit)).unwrap_or_default()
        } else {
            let mut all: Vec<FrameInfo> = self.channels.iter().flat_map(|(&h, c)| c.get_frames(h, limit)).collect();
            // Use the same capture order as live batches, even at equal timestamps.
            all.sort_unstable_by_key(|f| f.sequence);
            let skip = all.len().saturating_sub(limit);
            all[skip..].to_vec()
        }
    }
}

/// How often the pending frame-event buffer is flushed to the webview. 33 ms
/// (~30 fps) is below perception for live views while collapsing thousands of
/// per-frame IPC messages per second into at most ~30.
const FLUSH_INTERVAL_MS: u64 = 33;

// ── CanManager ────────────────────────────────────────────────────────────────

// BTreeMap so the fallback search in `create_channel` visits backends in a
// deterministic (alphabetical) order when a channel name exists in several.
fn build_cans(shared: &Arc<Mutex<ManagerShared>>, app: &AppHandle) -> BTreeMap<String, Can> {
    let mut cans: BTreeMap<String, Can> = BTreeMap::new();
    // Demo builds never load vendor libraries or discover hardware.
    if cfg!(feature = "demo") { return cans; }

    #[cfg(all(debug_assertions, not(feature = "demo")))]
    cans.insert("virtual".into(), Can::new(
        crate::can_communication::VirtualBackend::default(),
        make_frame_callback("virtual".into(), Arc::clone(shared), "rx"),
        make_capture_callback("virtual".into(), Arc::clone(shared), "tx"),
        make_error_callback("virtual".into(), Arc::clone(shared), app.clone()),
        make_status_callback("virtual".into(), Arc::clone(shared)),
        diagnostics::channel_opened("virtual".into(), Arc::clone(shared)),
    ));

    #[cfg(feature = "kvaser")]
    match KvaserBackend::new() {
        Ok(backend) => {
            cans.insert(
                "kvaser".to_string(),
                Can::new(
                    backend,
                    make_frame_callback("kvaser".into(), Arc::clone(shared), "rx"),
                    make_capture_callback("kvaser".into(), Arc::clone(shared), "tx"),
                    make_error_callback("kvaser".into(), Arc::clone(shared), app.clone()),
                    make_status_callback("kvaser".into(), Arc::clone(shared)),
                    diagnostics::channel_opened("kvaser".into(), Arc::clone(shared)),
                ),
            );
            info!("Kvaser backend initialized successfully");
        }
        Err(e) => warn!("Kvaser backend unavailable (install from https://www.kvaser.com/download/): {e}"),
    }

    #[cfg(feature = "pcan")]
    match PcanBackend::new() {
        Ok(backend) => {
            cans.insert(
                "pcan".to_string(),
                Can::new(
                    backend,
                    make_frame_callback("pcan".into(), Arc::clone(shared), "rx"),
                    make_capture_callback("pcan".into(), Arc::clone(shared), "tx"),
                    make_error_callback("pcan".into(), Arc::clone(shared), app.clone()),
                    make_status_callback("pcan".into(), Arc::clone(shared)),
                    diagnostics::channel_opened("pcan".into(), Arc::clone(shared)),
                ),
            );
            info!("PCAN backend initialized successfully");
        }
        Err(e) => warn!(
            "PCAN backend unavailable (install from https://www.peak-system.com/products/software/development-packages/pcan-basic/): {e}"
        ),
    }

    #[cfg(any(feature = "linux-can", target_os = "linux"))]
    {
        cans.insert(
            "socketcan".to_string(),
            Can::new(
                SocketCanBackend::default(),
                make_frame_callback("socketcan".into(), Arc::clone(shared), "rx"),
                make_capture_callback("socketcan".into(), Arc::clone(shared), "tx"),
                make_error_callback("socketcan".into(), Arc::clone(shared), app.clone()),
                make_status_callback("socketcan".into(), Arc::clone(shared)),
                diagnostics::channel_opened("socketcan".into(), Arc::clone(shared)),
            ),
        );
        info!("SocketCAN backend initialized successfully");
    }

    cans.insert("socketcand".into(), Can::new(
        crate::can_communication::SocketcandBackend::default(),
        make_frame_callback("socketcand".into(), Arc::clone(shared), "rx"),
        make_capture_callback("socketcand".into(), Arc::clone(shared), "tx"),
        make_error_callback("socketcand".into(), Arc::clone(shared), app.clone()),
        make_status_callback("socketcand".into(), Arc::clone(shared)),
        diagnostics::channel_opened("socketcand".into(), Arc::clone(shared)),
    ));
    cans
}

#[derive(Serialize)]
pub(crate) struct CaptureStart {
    started_ms: u64,
    capture_id: u64,
}

pub struct CanManager {
    app_state: Arc<AppState>,
    shared: Arc<Mutex<ManagerShared>>,
    cans: BTreeMap<String, Can>,
    capture_start_ms: Option<u64>,
    opening_socketcand: HashMap<u32, OpeningSocketcand>,
    cancelled_socketcand: HashMap<u32, u32>,
}

struct OpeningSocketcand {
    attempt: Option<u32>,
    connection: Arc<crate::can_communication::SocketcandConnect>,
}

impl CanManager {
    pub fn new(app_state: Arc<AppState>) -> Self {
        let (wake_dispatcher, dispatch_ready) = sync_channel(1);
        let mut state = ManagerShared::new();
        state.uds.set_dispatch_wake(wake_dispatcher.clone());
        state.isotp.set_wake(wake_dispatcher.clone());
        state.capture_wake = Some(wake_dispatcher);
        let shared = Arc::new(Mutex::new(state));

        // Flusher: drain buffered frame events into one batched webview event per
        // tick. Lives for the whole app; the buffer is bounded by one tick of bus
        // traffic. Diagnostic sends can wake the worker between batches.
        let flush_shared = Arc::clone(&shared);
        let app = app_state.app.clone();
        let interval = Duration::from_millis(FLUSH_INTERVAL_MS);
        let mut next_flush = Instant::now() + interval;
        let mut next_wake = next_flush;
        std::thread::spawn(move || loop {
            if dispatch_ready.recv_timeout(next_wake.saturating_duration_since(Instant::now())) == Err(RecvTimeoutError::Disconnected) {
                break;
            }
            let (batch, sends, uds_changed) = {
                let Ok(mut lock) = flush_shared.lock() else { break };
                let now = Instant::now();
                lock.publish_captures(now, false);
                let (batch, mut sends, uds_changed) = if now >= next_flush {
                    next_flush = now + interval;
                    let diagnostic_time = lock.diagnostic_time(now);
                    let (sends, uds_changed) = lock.uds.tick(diagnostic_time);
                    lock.capture_deferred_isotp(now);
                    let batch = std::mem::take(&mut lock.pending_events);
                    (batch, sends, uds_changed)
                } else {
                    (Vec::new(), lock.uds.dispatch_due(now), None)
                };
                sends.extend(lock.advance_isotp(now));
                for channel in lock.channels.values_mut() {
                    sends.extend(channel.j1939.tick(now));
                }
                next_wake = lock.uds.next_send_at().into_iter().chain(lock.isotp.next_send_at())
                    .chain(lock.published_timeouts.front().map(|(deadline, _)| *deadline))
                    .chain(lock.pending_captures.front().map(|frame| frame.deadline().min(now + Duration::from_millis(1))))
                    .fold(next_flush, Instant::min);
                (batch, sends, uds_changed)
            };
            for send in sends {
                send.enqueue();
            }
            if !batch.is_empty() {
                let _ = app.emit("can-frame-batch", &batch);
            }
            if let Some(event) = uds_changed {
                let _ = app.emit("uds-changed", event);
            }
        });

        let cans = build_cans(&shared, &app_state.app);
        Self {
            app_state, shared, cans, capture_start_ms: None,
            opening_socketcand: HashMap::new(), cancelled_socketcand: HashMap::new(),
        }
    }

    pub fn start_recording(&self, path: String, start_ms: u64) -> Result<RecordingStatus, String> {
        let mut shared = self.shared.lock().map_err(|e| e.to_string())?;
        shared.publish_captures(Instant::now(), true);
        shared.recorder.start(path, start_ms)?;
        Ok(shared.recorder.status())
    }

    pub fn stop_recording(&self) -> RecordingStatus {
        let mut shared = self.shared.lock().unwrap();
        shared.publish_captures(Instant::now(), true);
        shared.recorder.stop()
    }

    pub fn recording_status(&self) -> RecordingStatus {
        self.shared.lock().unwrap().recorder.status()
    }

    // ── Channel lifecycle ─────────────────────────────────────────────────────

    pub fn timing_options(&self, backend: &str, name: &str, settings: ChannelSettings) -> Result<Vec<CalculatedTiming>, String> {
        let can = self.cans.get(backend).ok_or("CAN backend is unavailable")?;
        let index = can.channel_index(name).ok_or("CAN interface is no longer available")?;
        can.timing_options(index, settings)
    }

    /// List hardware channels available on all backends. The returned `ChannelInfo`
    /// items have `handle: 0` — they are not yet registered.
    pub fn list_channels(&self) -> Result<Vec<ChannelInfo>, String> {
        let mut out = Vec::new();
        for (backend_name, can) in &self.cans {
            for (index, ch) in can.list_channels() {
                debug!("Found channel '{ch}' on backend '{backend_name}'");
                out.push(ChannelInfo {
                    capabilities: Some(can.capabilities(index)),
                    backend: backend_name.clone(),
                    name: ch,
                });
            }
        }
        Ok(out)
    }

    /// Register a channel (allocate data stores) without opening the hardware.
    /// The channel is looked up by name in the hinted backend first, then in
    /// every other backend — the backend stored in a saved project can be
    /// stale (e.g. the same channel name moved to different hardware). Returns
    /// the handle used for all subsequent calls plus the backend the channel
    /// was actually found in. Missing interfaces are registered with
    /// `available: false`, so their configuration remains usable offline.
    /// The backend DBC is loaded later by `open_channel`.
    /// Calling `create_channel` again for the same channel returns the
    /// existing handle.
    pub fn create_channel(&mut self, backend_name: &str, channel_name: &str) -> Result<CreatedChannel, String> {
        if let Some(can) = self.cans.get_mut(backend_name) { can.register_channel(channel_name)?; }
        let found = if backend_name == "none" { None } else { self
            .cans
            .get(backend_name)
            .and_then(|can| can.channel_index(channel_name).map(|i| (backend_name.to_string(), i)))
            .or_else(|| {
                self.cans
                    .iter()
                    // A debug project must never bind a virtual endpoint to real
                    // hardware (including on release builds), or vice versa.
                    .filter(|(name, _)| backend_name != "virtual" && name.as_str() != "virtual" && name.as_str() != backend_name)
                    .find_map(|(name, can)| can.channel_index(channel_name).map(|i| (name.clone(), i)))
            })
        };
        let available = found.is_some();
        let capabilities = found.as_ref().and_then(|(backend, index)| Some(self.cans.get(backend)?.capabilities(*index)));
        let hinted_backend = backend_name;
        let backend_name = found.as_ref().map(|(name, _)| name.as_str()).unwrap_or(backend_name).to_string();

        let mut lock = self.shared.lock().map_err(|_| "Lock poisoned".to_string())?;

        if let Some((backend, index)) = &found {
            if backend == "socketcand" {
                if let Some(&handle) = lock.index_to_handle.get(&(backend.clone(), *index)) {
                    return Ok(CreatedChannel { handle, capabilities, backend: backend.clone(), available: true });
                }
            }
        }

        // Data and identity exist independently of the physical interface.
        let handle = lock
            .channels
            .iter()
            .find(|(_, ch)| ch.info.backend == backend_name && ch.info.name == channel_name)
            .or_else(|| {
                lock.channels
                    .iter()
                    .find(|(_, ch)| ch.info.backend == hinted_backend && ch.info.name == channel_name)
            })
            .map(|(&handle, _)| handle)
            .unwrap_or_else(|| NEXT_CHANNEL_HANDLE.fetch_add(1, Ordering::Relaxed));
        let info = ChannelInfo {
            capabilities,
            backend: backend_name.clone(),
            name: channel_name.to_string(),
        };
        if let Some((_, hw_index)) = found {
            lock.index_to_handle.insert((backend_name.clone(), hw_index), handle);
            lock.handle_to_index.insert(handle, (backend_name.clone(), hw_index));
        }
        lock.register_channel_info(handle, info);
        info!("Created {backend_name} channel {channel_name} (handle: {handle})");
        Ok(CreatedChannel {
            handle,
            capabilities,
            backend: backend_name,
            available,
        })
    }

    /// Atomically reassign hardware without replacing logical channel data.
    pub fn assign_channels(&mut self, assignments: Vec<(u32, ChannelInfo)>) -> Result<Vec<bool>, String> {
        validate_assignment_handles(&assignments)?;
        let shared = Arc::clone(&self.shared);
        let mut lock = shared.lock().map_err(|_| "Lock poisoned".to_string())?;
        for (handle, info) in &assignments {
            if !lock.channels.contains_key(handle) { return Err("Channel not found".into()); }
            if let Some((backend, index)) = lock.handle_to_index.get(handle) {
                if self.cans.get(backend).is_some_and(|can| can.is_open(*index)) {
                    return Err("Stop capture before changing channels".into());
                }
            }
            for (&other, channel) in &lock.channels {
                let target = assignments.iter().find(|(h, _)| *h == other).map(|(_, i)| i).unwrap_or(&channel.info);
                if other != *handle && target.backend == info.backend
                    && (target.name == info.name || (info.backend == "socketcand"
                        && crate::can_communication::SocketcandBackend::same_endpoint(&target.name, &info.name)))
                {
                    return Err("Interface already assigned".into());
                }
            }
        }

        let remote_targets: Vec<&str> = assignments.iter().filter_map(|(_, info)| {
            (info.backend == "socketcand").then_some(info.name.as_str())
        }).collect();
        let removed_remote_indices: Vec<u8> = assignments.iter().filter_map(|(handle, _)| {
            let (backend, index) = lock.handle_to_index.get(handle)?;
            let current_name = lock.channels.get(handle)?.info.name.as_str();
            (backend == "socketcand" && !remote_targets.contains(&current_name)).then_some(*index)
        }).collect();
        if !remote_targets.is_empty() || !removed_remote_indices.is_empty() {
            self.cans.get_mut("socketcand").ok_or("Socketcand backend not found")?
                .replace_registrations(&removed_remote_indices, &remote_targets)?;
        }

        let resolved: Vec<_> = assignments.iter().map(|(_, info)| {
            self.cans.get(&info.backend).and_then(|can| can.channel_index(&info.name))
        }).collect();
        for (handle, _) in &assignments {
            self.cancel_socketcand_open(*handle);
            if let Some(key) = lock.handle_to_index.remove(handle) {
                lock.index_to_handle.remove(&key);
            }
        }
        for ((handle, info), index) in assignments.into_iter().zip(&resolved) {
            if let Some(index) = index {
                let key = (info.backend.clone(), *index);
                lock.index_to_handle.insert(key.clone(), handle);
                lock.handle_to_index.insert(handle, key);
            }
            lock.register_channel_info(handle, info);
            lock.channels.get_mut(&handle).unwrap().open_attempt = None;
        }
        Ok(resolved.iter().map(Option::is_some).collect())
    }

    pub fn remove_channel(&mut self, handle: u32) -> Result<(), String> {
        let mut lock = self.shared.lock().map_err(|_| "Lock poisoned".to_string())?;

        if !lock.handle_to_index.contains_key(&handle) {
            lock.channels
                .remove(&handle)
                .ok_or_else(|| format!("channel handle {handle} not found"))?;
            lock.isotp.remove(handle);
            lock.uds.remove_channel(handle);
            self.cancelled_socketcand.remove(&handle);
            return Ok(());
        }

        let backend_name = lock
            .handle_to_index
            .get(&handle)
            .ok_or_else(|| format!("channel handle {handle} not found"))?
            .0
            .clone();

        let hw_index = lock
            .handle_to_index
            .get(&handle)
            .ok_or_else(|| format!("channel handle {handle} not found"))?
            .1;

        let can = self.cans.get_mut(&backend_name).ok_or("Backend not found")?;

        if can.is_open(hw_index) {
            return Err(format!(
                "Cannot remove channel {handle} ({backend_name}:{hw_index}) while it is open"
            ));
        }

        lock.index_to_handle.remove(&(backend_name.clone(), hw_index));
        lock.handle_to_index.remove(&handle);
        lock.channels.remove(&handle);
        lock.isotp.remove(handle);
        lock.uds.remove_channel(handle);
        if let Some(opening) = self.opening_socketcand.remove(&handle) {
            opening.connection.cancel();
        }
        self.cancelled_socketcand.remove(&handle);
        can.unregister_channel(hw_index);

        info!("Removed {backend_name} channel {hw_index} (handle: {handle})");

        Ok(())
    }

    /// Set or clear the user-chosen display name for a channel. Used wherever
    /// the channel is shown to the user (e.g. CSV exports); the hardware name
    /// in `info` remains the identity.
    pub fn set_channel_display_name(&self, handle: u32, display_name: Option<String>) -> Result<(), String> {
        let mut lock = self.shared.lock().map_err(|_| "Lock poisoned".to_string())?;
        let ch = lock
            .channels
            .get_mut(&handle)
            .ok_or_else(|| format!("channel handle {handle} not found"))?;
        ch.display_name = display_name.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
        let name = ch.display_name().to_owned();
        lock.uds.rename_channel(handle, &name);
        Ok(())
    }

    /// Open the hardware for a channel registered with `create_channel`, loading
    /// the given DBC (parsed fresh from disk) for decode/encode. Returns the
    /// parsed DBC so the frontend can populate its signal tree.
    pub fn open_channel(
        manager: &Mutex<Self>,
        handle: u32,
        settings: ChannelSettings,
        dbc_path: Option<&str>,
        protocol: Protocol,
        resume_capture: bool,
        open_attempt: Option<u32>,
    ) -> Result<Option<ParsedDbc>, String> {
        use crate::can_communication::{SocketcandBackend, SocketcandConnect, SOCKETCAND_OPEN_CANCELLED};

        let mut guard = manager.lock().map_err(|e| e.to_string())?;
        let (backend_name, hw_index) = guard.backend_index(handle)?;
        let remote = backend_name == "socketcand";
        if remote && open_attempt.is_some_and(|attempt| {
            guard.cancelled_socketcand.get(&handle).is_some_and(|&cancelled| attempt <= cancelled)
        }) {
            return Err(SOCKETCAND_OPEN_CANCELLED.into());
        }
        let can = guard.cans.get(&backend_name).ok_or("Backend not found")?;
        can.ensure_closed(hw_index).map_err(|e| e.to_string())?;
        let capabilities = can.capabilities(hw_index);
        capabilities.validate(settings)?;
        if guard.opening_socketcand.contains_key(&handle) {
            return Err("Socketcand channel is already connecting".into());
        }

        // Parse the DBC before touching hardware so a bad path fails fast.
        let mut dbc = dbc_path.map(|p| ParsedDbc::new(p).map(Arc::new)).transpose()?;

        let endpoint = {
            let mut lock = guard.shared.lock().map_err(|_| "Lock poisoned".to_string())?;
            let ch = lock.channels.get_mut(&handle).ok_or("Channel not found")?;
            ch.prepare_capture(resume_capture);
            dbc = dbc.map(|parsed| ch.dbc_for_open(parsed));
            ch.dbc = dbc.clone();
            ch.protocol = protocol;
            ch.listen_only = settings.listen_only;
            // Use this attempt for any errors emitted before open_channel returns.
            ch.open_attempt = open_attempt;
            ch.set_bus_bitrates(settings, capabilities)?;
            remote.then(|| ch.info.name.clone())
        };

        if let Some(endpoint) = endpoint {
            // Resolve and negotiate without blocking IPC or TX on other channels.
            let opening = Arc::new(SocketcandConnect::default());
            guard.opening_socketcand.insert(handle, OpeningSocketcand {
                attempt: open_attempt,
                connection: Arc::clone(&opening),
            });
            drop(guard);
            let connection = SocketcandBackend::connect(&endpoint, settings, &opening);
            let mut guard = manager.lock().map_err(|e| e.to_string())?;
            if !guard.opening_socketcand.get(&handle).is_some_and(|current| Arc::ptr_eq(&current.connection, &opening)) {
                return Err(SOCKETCAND_OPEN_CANCELLED.into());
            }
            guard.opening_socketcand.remove(&handle);
            let (tx, rx) = connection.map_err(|e| e.to_string())?;
            let can = guard.cans.get_mut(&backend_name).ok_or("Backend not found")?;
            let started_ms = can.start_channel(hw_index, settings, tx, rx).map_err(|e| e.to_string())?;
            guard.capture_start_ms.get_or_insert(started_ms);
            return guard.opened_channel_dbc(handle, dbc);
        }

        let manager = &mut *guard;
        let can = manager.cans.get_mut(&backend_name).ok_or("Backend not found")?;
        let started_ms = match can.open(hw_index, settings, None) {
            Ok(started_ms) => started_ms,
            Err(crate::can_communication::CanOpenError::PasswordRequired) => {
                info!("Backend '{backend_name}' requires admin password to open channel {handle}");
                let pw = manager.app_state.get_admin_password()?;
                can.open(hw_index, settings, Some(&pw)).map_err(|e| e.to_string())?
            }
            Err(e) => return Err(e.to_string()),
        };
        manager.capture_start_ms.get_or_insert(started_ms);

        manager.opened_channel_dbc(handle, dbc)
    }

    fn opened_channel_dbc(&self, handle: u32, dbc: Option<Arc<ParsedDbc>>) -> Result<Option<ParsedDbc>, String> {
        let dbc = self.shared.lock().map_err(|_| "Lock poisoned".to_string())?.set_editor_dbc(handle, dbc)?;
        Ok(dbc.map(|d| (*d).clone()))
    }

    /// Close the hardware but keep the channel registered, so it can be reopened
    /// on the next Start. Returns true if the channel had already started.
    pub fn close_channel(&mut self, handle: u32, socketcand_attempt: Option<u32>) -> Result<bool, String> {
        let (backend_name, hw_index) = self.backend_index(handle)?;
        if let Some(attempt) = socketcand_attempt {
            if backend_name != "socketcand" { return Ok(false); }
            // Stop can reach the manager before the open worker starts. Keep
            // the cancelled attempt number so that worker also declines to open.
            let cancelled = self.cancelled_socketcand.entry(handle).or_default();
            *cancelled = (*cancelled).max(attempt);
            if let Some(opening) = self.opening_socketcand.get(&handle) {
                if opening.attempt == Some(attempt) { self.cancel_socketcand_open(handle); }
                return Ok(false);
            }
            let shared = self.shared.lock().map_err(|e| e.to_string())?;
            if shared.channels.get(&handle).and_then(|ch| ch.open_attempt) != Some(attempt) {
                return Ok(false);
            }
        }
        if self.cancel_socketcand_open(handle) {
            return Ok(false);
        }
        let can = self.cans.get_mut(&backend_name).ok_or("Backend not found")?;
        if socketcand_attempt.is_some() && !can.is_open(hw_index) {
            return Ok(false);
        }
        {
            let mut shared = self.shared.lock().map_err(|e| e.to_string())?;
            shared.isotp.close(handle, None);
            shared.responses.close(handle, None);
            shared.uds.stopped(handle);
            shared.capture_deferred_isotp(Instant::now());
            if let Some(channel) = shared.channels.get_mut(&handle) {
                channel.j1939.close(None, "Channel closed");
            }
        }
        can.close(hw_index)?;
        ManagerShared::finish_channel_captures(&self.shared, handle)?;
        Ok(true)
    }

    fn cancel_socketcand_open(&mut self, handle: u32) -> bool {
        if let Some(opening) = self.opening_socketcand.remove(&handle) {
            opening.connection.cancel();
            return true;
        }
        false
    }

    /// Close all open hardware and drop every channel registration/data store.
    /// Used to give a reloading frontend a clean backend to rebuild from.
    pub fn reset(&mut self) {
        self.cancelled_socketcand.clear();
        self.capture_start_ms = None;
        self.reset_registrations(false);
    }

    fn reset_registrations(&mut self, keep_history: bool) {
        for (_, opening) in self.opening_socketcand.drain() {
            opening.connection.cancel();
        }
        let indices: Vec<(String, u8)> = match self.shared.lock() {
            Ok(mut lock) => {
                lock.isotp.close_all(keep_history);
                lock.responses = Default::default();
                lock.uds.clear_live(keep_history);
                lock.stop_j1939();
                lock.handle_to_index.values().cloned().collect()
            }
            Err(_) => return,
        };
        for (backend_name, hw_index) in indices {
            if let Some(can) = self.cans.get_mut(&backend_name) {
                if can.is_open(hw_index) {
                    let _ = can.close(hw_index);
                }
                can.unregister_channel(hw_index);
            }
        }
        if let Ok(mut lock) = self.shared.lock() {
            lock.publish_captures(Instant::now(), true);
            if !keep_history {
                #[cfg(feature = "demo")]
                { lock.demo_time = None; }
                lock.startup_first_frame_sequence = None;
                lock.channels.clear();
                lock.pending_events.clear();
            }
            lock.index_to_handle.clear();
            lock.handle_to_index.clear();
        }
    }

    /// Re-enumerate hardware in every backend and re-register all previously
    /// created channels (leaving them closed). Returns the old handle together
    /// with the re-registration result — the resolved backend can differ from
    /// the original when the channel name moved backends across the reload.
    /// On Kvaser this calls canUnloadLibrary()+canInitializeLibrary() which is the
    /// documented way to detect hardware connected after the initial library init.
    pub fn reload_backends(&mut self, start_capture: bool) -> Result<(Vec<(u32, CreatedChannel)>, Option<u64>), String> {
        let previous: Vec<(u32, ChannelInfo)> = self
            .shared
            .lock()
            .ok()
            .map(|lock| lock.channels.iter().map(|(&h, d)| (h, d.info.clone())).collect())
            .unwrap_or_default();

        // Keep handles and offline data stable so plots and simulation entries
        // continue referring to the same channel after a hardware refresh.
        self.reset_registrations(true);
        if start_capture {
            self.capture_start_ms = None;
        }
        let first_frame_sequence = {
            let mut lock = self.shared.lock().map_err(|_| "Lock poisoned".to_string())?;
            start_capture.then(|| lock.begin_capture())
        };

        // canUnloadLibrary() resets the "already initialised" flag inside CANlib
        // so the next canInitializeLibrary() performs a true hardware re-scan.
        // Must be called after all handles are closed (which reset() guarantees).
        for can in self.cans.values() {
            can.reinitialize();
        }

        let total = previous.len();
        let mut remapped = Vec::new();
        for (old_handle, info) in previous {
            match self.create_channel(&info.backend, &info.name) {
                Ok(created) => remapped.push((old_handle, created)),
                Err(e) => warn!("Could not re-register {} {} after reload: {e}", info.backend, info.name),
            }
        }
        info!("Reloaded backends; re-registered {}/{total} channels", remapped.len());
        Ok((remapped, first_frame_sequence))
    }

    pub fn created_channels_info(&self) -> Vec<ChannelInfo> {
        self.shared
            .lock()
            .map(|l| l.channels.values().map(|c| c.info.clone()).collect())
            .unwrap_or_default()
    }

    // ── Send ──────────────────────────────────────────────────────────────────

    /// Fails loudly instead of letting a listen-only channel silently drop (or
    /// disturb) a transmit attempt on the bus.
    fn ensure_not_listen_only(&self, handle: u32) -> Result<(), String> {
        let lock = self.shared.lock().map_err(|_| "Lock poisoned".to_string())?;
        if lock.channels.get(&handle).is_some_and(|c| c.listen_only) {
            return Err("Channel is listen-only — sending is disabled".to_string());
        }
        Ok(())
    }

    /// `is_extended: None` falls back to inferring the frame format from the id
    /// value (> 0x7FF ⇒ extended); pass an explicit value to send e.g. a 29-bit
    /// frame whose id fits in 11 bits.
    pub fn send_frame(&self, handle: u32, can_id: u32, data: Vec<u8>, is_extended: Option<bool>, tx: TxFormat) -> Result<(), String> {
        self.ensure_not_listen_only(handle)?;
        let (backend_name, hw_index) = self.backend_index(handle)?;
        self.cans.get(&backend_name).ok_or("Backend not found")?.send_once(
            hw_index,
            CanFrame {
                metadata: tx.metadata(FrameFormat::Classical),
                can_id,
                is_extended: is_extended.unwrap_or(can_id > 0x7FF),
                data,
                timestamp_ms: None,
                error: None,
            },
        )
    }

    pub fn send_message(
        &self,
        handle: u32,
        msg_id: u32,
        signal_values: &HashMap<String, f64>,
        generators: &HashMap<String, SignalGen>,
        tx: TxFormat,
    ) -> Result<(), String> {
        self.ensure_not_listen_only(handle)?;
        let (backend_name, hw_index) = self.backend_index(handle)?;
        let frame = ManagerShared::encode_message_once(&self.shared, handle, msg_id, signal_values, generators, tx, None)?;
        self.cans.get(&backend_name).ok_or("Backend not found")?.send_once(hw_index, frame)
    }

    pub fn add_periodic_frame(&self, handle: u32, frame: CanFrame, period_ms: u64) -> Result<u64, String> {
        self.ensure_not_listen_only(handle)?;
        let (backend_name, hw_index) = self.backend_index(handle)?;
        self.cans
            .get(&backend_name)
            .ok_or("Backend not found")?
            .add_periodic(hw_index, frame, period_ms, None)
    }

    /// Update a periodic raw frame while preserving its next deadline.
    pub fn update_periodic_frame(
        &self,
        handle: u32,
        periodic_handle: u64,
        replacement: FrameUpdate,
        period_ms: u64,
    ) -> Result<(), String> {
        self.ensure_not_listen_only(handle)?;
        let (backend_name, hw_index) = self.backend_index(handle)?;
        self.cans
            .get(&backend_name)
            .ok_or("Backend not found")?
            .update_periodic(hw_index, periodic_handle, replacement, None, period_ms)
    }

    pub fn remove_periodic(&self, handle: u32, periodic_handle: u64) -> Result<(), String> {
        let (backend_name, hw_index) = self.backend_index(handle)?;
        self.cans
            .get(&backend_name)
            .ok_or("Backend not found")?
            .remove_periodic(hw_index, periodic_handle)
    }

    pub fn add_periodic_message(
        &self,
        handle: u32,
        msg_id: u32,
        signal_values: &HashMap<String, f64>,
        generators: &HashMap<String, SignalGen>,
        period_ms: u64,
        tx: TxFormat,
    ) -> Result<u64, String> {
        self.ensure_not_listen_only(handle)?;
        let (backend_name, hw_index) = self.backend_index(handle)?;
        let (frame, source) = ManagerShared::message_payload(&self.shared, handle, msg_id, signal_values, generators, tx, None)?;
        self.cans.get(&backend_name).ok_or("Backend not found")?.add_periodic(hw_index, frame, period_ms, source)
    }

    pub fn update_periodic_message(
        &self,
        handle: u32,
        periodic_handle: u64,
        msg_id: u32,
        signal_values: &HashMap<String, f64>,
        generators: &HashMap<String, SignalGen>,
        period_ms: u64,
        tx: TxFormat,
    ) -> Result<(), String> {
        self.ensure_not_listen_only(handle)?;
        let (backend_name, hw_index) = self.backend_index(handle)?;
        let (frame, source) = ManagerShared::message_payload(&self.shared, handle, msg_id, signal_values, generators, tx, None)?;
        let replacement = FrameUpdate {
            data: frame.data,
            can_id: Some(frame.can_id),
            is_extended: Some(frame.is_extended),
            tx: TxFormat { format: Some(frame.metadata.format), brs: Some(frame.metadata.brs) },
        };
        self.cans.get(&backend_name).ok_or("Backend not found")?
            .update_periodic(hw_index, periodic_handle, replacement, source, period_ms)
    }

    // ── Queries ───────────────────────────────────────────────────────────────

    pub(crate) fn finish_capture_start(&mut self) -> Result<CaptureStart, String> {
        let mut shared = self.shared.lock().map_err(|e| e.to_string())?;
        shared.finish_capture();
        Ok(CaptureStart {
            started_ms: *self.capture_start_ms.get_or_insert_with(now_ms),
            capture_id: shared.capture_id,
        })
    }

    /// Trace can read retained frames while a hardware open holds the manager lock.
    pub(crate) fn capture_state(&self) -> Arc<Mutex<ManagerShared>> {
        Arc::clone(&self.shared)
    }

    /// Per-channel bus statistics for every currently open channel. Rates are
    /// computed against the counter snapshot taken by the previous call, so a
    /// single poller (the frontend, at ~1 Hz) gets rates over its own poll
    /// interval.
    pub fn get_bus_stats(&self) -> Vec<BusStats> {
        let Ok(mut lock) = self.shared.lock() else { return Vec::new() };
        #[cfg(feature = "demo")]
        if let Some(end) = lock.demo_time {
            return lock.channels.iter().map(|(&handle, ch)| ch.bus_stats(handle, end)).collect();
        }
        let now = Instant::now();
        let mut out = Vec::new();
        let ManagerShared { handle_to_index, channels, .. } = &mut *lock;
        for (&handle, (backend, index)) in handle_to_index.iter() {
            if !self.cans.get(backend).is_some_and(|can| can.is_open(*index)) { continue; }
            let Some(ch) = channels.get_mut(&handle) else { continue };
            out.push(ch.bus_stats(handle, now));
            ch.stats.last_query = Some((now, ch.stats.traffic));
        }
        out.sort_unstable_by_key(|s| s.channel_handle);
        out
    }

    pub fn set_window_ms(&self, ms: u64) -> Result<(), String> {
        let mut lock = self.shared.lock().map_err(|_| "Lock poisoned".to_string())?;
        lock.window_ms = ms;
        let now = Instant::now();
        let window = Duration::from_millis(ms);
        for ch in lock.channels.values_mut() {
            ChannelData::evict_expired(&mut ch.frames, now, window);
            if let Some(frames) = &mut ch.startup_frames {
                ChannelData::evict_expired(frames, now, window);
            }
        }
        Ok(())
    }

    /// Write all buffered frames across all channels to a CSV file, line by line.
    /// Frames are sorted by timestamp before writing.
    pub fn export_frames_csv(&self, path: &str, start_ms: u64) -> Result<usize, String> {
        use std::io::{BufWriter, Write};

        let lock = ManagerShared::published_snapshot(&self.shared, None)?;
        let mut frames: Vec<(&str, &StoredFrame)> = lock
            .channels
            .values()
            .flat_map(|ch| ch.frames.iter().map(move |frame| (ch.display_name(), frame)))
            .collect();
        frames.sort_unstable_by_key(|(_, frame)| (frame.timestamp_ms, frame.metadata.timestamp_sub_ms_us.unwrap_or(0), frame.sequence));

        let file = std::fs::File::create(path).map_err(|e| e.to_string())?;
        let mut writer = BufWriter::new(file);

        writer.write_all(recording::HEADER.as_bytes()).map_err(|e| e.to_string())?;
        for (ch_name, frame) in &frames {
            recording::write_frame(&mut writer, ch_name, frame, start_ms).map_err(|e| e.to_string())?;
        }

        writer.flush().map_err(|e| e.to_string())?;
        Ok(frames.len())
    }

    /// Write all buffered signal samples across all channels to a CSV file, line by line.
    /// Samples are sorted by timestamp before writing.
    pub fn export_signals_csv(&self, path: &str, start_ms: u64) -> Result<usize, String> {
        use std::io::{BufWriter, Write};

        let lock = ManagerShared::published_snapshot(&self.shared, None)?;
        let frames = lock.channels.values().flat_map(|ch| ch.frames.iter().map(move |f| (ch.display_name(), f)));
        let file = std::fs::File::create(path).map_err(|e| e.to_string())?;
        let mut writer = BufWriter::new(file);
        let count = recording::write_signals(&mut writer, frames, start_ms).map_err(|e| e.to_string())?;
        writer.flush().map_err(|e| e.to_string())?;
        Ok(count)
    }

    /// Returns (total_frame_count, estimated_heap_bytes) across all channels.
    pub fn frame_stats(&self) -> (usize, usize) {
        let Ok(lock) = self.shared.lock() else { return (0, 0) };
        let mut count = 0usize;
        let mut bytes = 0usize;
        for ch in lock.channels.values() {
            count += ch.frames.len();
            for f in &ch.frames {
                bytes += std::mem::size_of::<StoredFrame>();
                bytes += f.data.capacity();
                bytes += f.message_name.as_ref().map_or(0, |s| s.capacity());
                bytes += f.signals.capacity() * std::mem::size_of::<StoredSignal>();
                for s in &f.signals {
                    bytes += s.name.capacity() + s.unit.capacity();
                }
            }
        }
        (count, bytes)
    }

    fn backend_index(&self, handle: u32) -> Result<(String, u8), String> {
        self.shared
            .lock()
            .map_err(|_| "Lock poisoned".to_string())?
            .handle_to_index
            .get(&handle)
            .cloned()
            .ok_or_else(|| format!("channel handle {handle} not found; call create_channel first"))
    }
}

fn encode_dbc_transmission(
    msg: &ParsedMessage,
    signal_values: &HashMap<String, f64>,
    generators: &HashMap<String, SignalGen>,
    tx: TxFormat,
) -> Result<(CanFrame, Option<FrameDataSource>), String> {
    if msg.dlc > 8 && msg.wire_format().is_none() && tx.format.is_none() {
        return Err(format!("Select a transmit frame format for {}", msg.name));
    }
    let metadata = tx.metadata(msg.wire_format().unwrap_or_default());
    let wire_len = msg.transmit_length(metadata.format)?;
    for s in &msg.signals {
        if s.multiplexor && matches!(generators.get(&s.name), Some(SignalGen::Checksum { .. })) {
            return Err(format!("{}.{}: a checksum cannot select a multiplexing branch", msg.name, s.name));
        }
    }
    let mut data = msg.encode_signals(signal_values);
    data.resize(wire_len, 0);
    let source = (!generators.is_empty()).then(|| {
        build_frame_source(msg.clone(), signal_values.clone(), generators.clone(), wire_len)
    });
    let frame = CanFrame {
        metadata, can_id: msg.id, is_extended: msg.is_extended, data, timestamp_ms: None, error: None,
    };
    Ok((frame, source))
}

// ── Callback factories ────────────────────────────────────────────────────────

fn make_frame_callback(
    backend: String,
    shared: Arc<Mutex<ManagerShared>>,
    direction: &'static str,
) -> impl Fn(u8, CanFrame, crate::can_communication::FrameBoundary) + Send + Sync + 'static {
    let capture = make_capture_callback(backend, shared, direction);
    move |hw_index, raw, boundary| capture(hw_index, raw, boundary, None)
}

fn make_capture_callback(
    backend: String,
    shared: Arc<Mutex<ManagerShared>>,
    direction: &'static str,
) -> impl Fn(u8, CanFrame, crate::can_communication::FrameBoundary, Option<TxConfirmation>) + Send + Sync + 'static {
    move |hw_index, mut raw, boundary, confirmation| {
        let ts = *raw.timestamp_ms.get_or_insert_with(now_ms);

        // Advance protocol state immediately, even when the capture timestamp
        // will be finalized by the dispatcher.
        let mut lock = match shared.lock() {
            Ok(l) => l,
            Err(_) => return,
        };

        let handle = match lock.index_to_handle.get(&(backend.clone(), hw_index)).cloned() {
            Some(h) => h,
            None => return,
        };

        let (protocol, dbc) = match lock.channels.get(&handle) {
            Some(ch) => (ch.protocol, ch.dbc.clone()),
            None => return,
        };

        let sequence = lock.next_frame_sequence;
        let local = direction == "tx";
        let responses = if !local && raw.error.is_none() {
            lock.responses.receive(&shared, handle, boundary, sequence, &raw)
        } else {
            Vec::new()
        };
        let state = &mut *lock;
        let (standalone, payload) = state.isotp.frame(handle, &raw, boundary, local);
        if let Some(payload) = payload {
            state.uds.trace_standalone(handle, &raw, boundary, payload);
        } else if !standalone {
            state.uds.frame(handle, &raw, boundary, sequence, ts, local);
        }

        // J1939: feed transport-protocol frames to the reassembler. A completed
        // transfer yields a synthetic frame (announced PGN as id, data longer
        // than 8 bytes) ingested right after the raw frame that completed it.
        // Error frames have no identifier and are never J1939 traffic.
        let mut completed = None;
        if protocol == Protocol::J1939 && j1939::is_classical_j1939(&raw) {
            let pgn = j1939::decode_id(raw.can_id).pgn;
            if let Some(ch) = lock.channels.get_mut(&handle).filter(|channel| channel.j1939.is_current(boundary.instance)) {
                if !local {
                    ch.j1939.observe(&raw, None, boundary, sequence, ts);
                }
                if pgn == j1939::PGN_TP_CM || pgn == j1939::PGN_TP_DT {
                    completed = ch.tp.handle_frame(&raw, boundary.at);
                }
            }
        }

        let captured_at = Instant::now();
        let reassembled_confirmation = completed.as_ref().and_then(|_| confirmation.clone());
        lock.capture(PendingCapture {
            handle, protocol, dbc: dbc.clone(), raw, sequence, direction, reassembled: None,
            captured_at, confirmation,
        });
        if let Some(j1939::CompletedTransfer { frame, destination }) = completed {
            let sequence = lock.next_frame_sequence;
            if !local {
                if let Some(ch) = lock.channels.get_mut(&handle) {
                    ch.j1939.observe(&frame, Some(destination), boundary, sequence, ts);
                }
            }
            lock.capture(PendingCapture {
                handle, protocol, dbc, raw: frame, sequence, direction, reassembled: Some(Transport::J1939),
                captured_at, confirmation: reassembled_confirmation,
            });
        }
        drop(lock);
        for (output, ticket) in responses {
            output.enqueue_response(ticket);
        }
    }
}

/// Status callback for a backend: stores the ~1/s controller status report in
/// the channel's stats. The frontend picks it up on its next `get_bus_stats`
/// poll — no webview event needed at this cadence.
fn make_status_callback(backend: String, shared: Arc<Mutex<ManagerShared>>) -> impl Fn(u8, BusStatus) + Send + Sync + 'static {
    move |hw_index, status| {
        let Ok(mut lock) = shared.lock() else { return };
        let Some(&handle) = lock.index_to_handle.get(&(backend.clone(), hw_index)) else { return };
        if let Some(ch) = lock.channels.get_mut(&handle) {
            ch.stats.bus_status = Some(status);
        }
    }
}

/// Error callback for a backend: resolves the hardware index to the channel
/// handle and emits a "channel-error" event. The lock is held only for the
/// lookup — emitting happens outside it (the callback runs on the RX/TX
/// thread that is about to exit or keep sending).
fn make_error_callback(backend: String, shared: Arc<Mutex<ManagerShared>>, app: AppHandle) -> impl Fn(u8, String, bool, u64) + Send + Sync + 'static {
    move |hw_index, error, fatal, instance| {
        let (handle, open_attempt) = {
            let Ok(mut lock) = shared.lock() else { return };
            let Some(&handle) = lock.index_to_handle.get(&(backend.clone(), hw_index)) else { return };
            if fatal {
                lock.isotp.close(handle, Some(instance));
                lock.responses.close(handle, Some(instance));
                lock.uds.disconnected(handle, instance);
                lock.capture_deferred_isotp(Instant::now());
                if let Some(channel) = lock.channels.get_mut(&handle) {
                    channel.j1939.close(Some(instance), "Channel disconnected");
                }
            }
            let attempt = lock.channels.get(&handle).and_then(|ch| ch.open_attempt);
            (handle, attempt)
        };
        let _ = app.emit(
            "channel-error",
            &ChannelErrorEvent {
                channel_handle: handle,
                open_attempt,
                error,
                fatal,
            },
        );
    }
}

// Bound the sequence-ordered backlog even if the dispatcher is starved.
const MAX_PENDING_CAPTURES: usize = 4096;

/// Snapshot the decoder and capture identity before a delayed TX timestamp
/// becomes available. Protocols already processed this frame at the I/O boundary.
struct PendingCapture {
    handle: u32,
    protocol: Protocol,
    dbc: Option<Arc<ParsedDbc>>,
    raw: CanFrame,
    sequence: u64,
    direction: &'static str,
    reassembled: Option<Transport>,
    captured_at: Instant,
    confirmation: Option<TxConfirmation>,
}

impl PendingCapture {
    fn deadline(&self) -> Instant {
        self.confirmation.as_ref().map_or(self.captured_at, TxConfirmation::deadline)
    }
}

impl ManagerShared {
    fn finish_channel_captures(shared: &Mutex<Self>, handle: u32) -> Result<(), String> {
        let mut state = shared.lock().map_err(|e| e.to_string())?;
        // The channel's workers have exited. Resolve its remaining writes once
        // without forcing unrelated channels to give up their confirmations.
        let mut last = None;
        for frame in state.pending_captures.iter_mut().filter(|frame| frame.handle == handle) {
            if let Some(confirmation) = frame.confirmation.take() {
                confirmation.resolve(&mut frame.raw, false);
            }
            last = Some(frame.sequence);
        }
        if let Some(sequence) = last {
            drop(state);
            drop(Self::published_snapshot(shared, Some(sequence))?);
        }
        Ok(())
    }

    /// Diagnostics can reference a sequence before its timestamp is final.
    /// Wait only through the requested sequence (or the current tail for CSV),
    /// releasing the capture lock between polls so I/O and timers keep running.
    pub(crate) fn published_snapshot(
        shared: &Mutex<Self>,
        through: Option<u64>,
    ) -> Result<std::sync::MutexGuard<'_, Self>, String> {
        let mut state = shared.lock().map_err(|e| e.to_string())?;
        let through = through.unwrap_or(u64::MAX).min(state.last_frame_sequence());
        loop {
            state.publish_captures(Instant::now(), false);
            if state.pending_captures.front().is_none_or(|frame| frame.sequence > through) {
                return Ok(state);
            }
            drop(state);
            std::thread::sleep(Duration::from_millis(1));
            state = shared.lock().map_err(|e| e.to_string())?;
        }
    }

    fn capture(&mut self, frame: PendingCapture) {
        let completed = self.uds.take_completed();
        if completed.is_empty() {
            return self.enqueue_capture(frame);
        }
        let captured_at = frame.captured_at;
        let confirmation = frame.confirmation.clone();
        self.enqueue_capture(frame);
        self.capture_isotp(completed, captured_at, confirmation);
    }

    // The UDS monitor can release buffered replies on a tick or channel close,
    // after the callback for the last fragment has already returned.
    pub(crate) fn capture_deferred_isotp(&mut self, now: Instant) {
        let completed = self.uds.take_completed();
        self.capture_isotp(completed, now, None);
    }

    fn capture_isotp(&mut self, completed: Vec<crate::uds::CompletedTransfer>, captured_at: Instant, mut confirmation: Option<TxConfirmation>) {
        for message in completed {
            // A transfer shares the sender's CAN ID, but its payload is neither
            // a wire DBC message nor a J1939 PGN, even on a mixed channel.
            self.enqueue_capture(PendingCapture {
                handle: message.channel, protocol: Protocol::None, dbc: None, raw: message.frame,
                sequence: self.next_frame_sequence, direction: if message.local { "tx" } else { "rx" },
                reassembled: Some(Transport::IsoTp), captured_at,
                confirmation: if message.local { confirmation.take() } else { None },
            });
        }
    }

    fn enqueue_capture(&mut self, frame: PendingCapture) {
        self.next_frame_sequence += 1;
        if self.pending_captures.is_empty() && frame.confirmation.is_none() {
            ingest_frame(self, frame);
            return;
        }
        // The existing dispatcher polls confirmations only while work is
        // outstanding. A burst does not need a wakeup for every write.
        if self.pending_captures.is_empty() {
            if let Some(wake) = &self.capture_wake { let _ = wake.try_send(()); }
        }
        self.pending_captures.push_back(frame);
        if self.pending_captures.len() >= MAX_PENDING_CAPTURES {
            self.publish_captures(Instant::now(), false);
        }
    }

    // Protocol state has already advanced at the I/O boundary. Publish in
    // sequence order so history cursors, events and recording cannot skip a
    // delayed TX. At recording and channel boundaries keep the write estimate
    // for any outstanding frame instead of leaking it into the next session.
    fn publish_captures(&mut self, now: Instant, force: bool) {
        self.capture_deferred_isotp(now);
        // Forced publication ends the wait for display and recording only.
        // A missing echo must still time out before it can steal a later match.
        while self.published_timeouts.front().is_some_and(|(deadline, _)| *deadline <= now) {
            self.published_timeouts.pop_front().unwrap().1.expire();
        }
        while let Some(frame) = self.pending_captures.front() {
            let expired = now >= frame.deadline() || self.pending_captures.len() >= MAX_PENDING_CAPTURES;
            let frame = self.pending_captures.front_mut().unwrap();
            if let Some(confirmation) = &frame.confirmation {
                if !confirmation.resolve(&mut frame.raw, expired) {
                    if !force { break; }
                    // Across workers, registration order can differ from capture order.
                    let deadline = confirmation.deadline();
                    let index = self.published_timeouts.partition_point(|(at, _)| *at <= deadline);
                    self.published_timeouts.insert(index, (deadline, confirmation.timeout()));
                }
            }
            let frame = self.pending_captures.pop_front().unwrap();
            ingest_frame(self, frame);
        }
    }
}

/// Decode, store, record and queue one event with the finalized timestamp.
fn ingest_frame(lock: &mut ManagerShared, frame: PendingCapture) {
    let PendingCapture { handle, protocol, dbc, raw, sequence, direction, reassembled, captured_at, .. } = frame;
    let ts = raw.timestamp_ms.unwrap_or_else(now_ms);
    let dbc = dbc.as_deref();
    let window_ms = lock.window_ms;
    let is_error = raw.error.is_some();
    let direction = if is_error { "err" } else { direction };

    let key = TraceFrameKey {
        can_id: raw.can_id,
        is_extended: raw.is_extended,
        format: raw.metadata.format,
        direction,
        reassembled,
    };
    let time_us = raw.metadata.sample_time_us(ts);

    let j1939_info = (protocol == Protocol::J1939 && raw.metadata.format == FrameFormat::Classical && raw.is_extended && !is_error).then(|| j1939::decode_id(raw.can_id));

    // Error frames carry no decodable payload.
    let decoded = match protocol {
        _ if is_error => None,
        Protocol::J1939 => dbc.and_then(|d| d.decode_frame_j1939(&raw, reassembled.is_some())),
        Protocol::None => dbc.and_then(|d| d.decode_frame(&raw)).map(|m| (m, message_key(raw.can_id, raw.is_extended))),
    };
    let (decoded_msg, dbc_msg_id) = match decoded {
        Some((m, id)) => (Some(m), Some(id)),
        None => (None, None),
    };
    let message_name = decoded_msg.as_ref().map(|m| m.name.clone());
    let dbc_revision = dbc.filter(|_| dbc_msg_id.is_some()).map(|dbc| dbc.revision);
    let cycle_time_ms = lock.channels.get_mut(&handle).and_then(|ch| {
        // Only the original fragments contribute to wire traffic and load.
        if is_error {
            ch.stats.error_frames += 1;
        } else if reassembled.is_none() {
            ch.stats.traffic.record(&raw, direction);
        }
        let expected = dbc_msg_id.and_then(|id| dbc?.messages.get(&id)?.cycle_time_ms);
        ch.timing.record(key, sequence, time_us, raw.metadata.device_epoch, expected)
            .map(|us| us as f64 / 1000.0)
    });

    // Interleaved [value, raw] pairs covering *every* signal of the DBC message
    // (decode preserves order), so the frontend's position-based name lookup
    // stays aligned even for multiplexed messages. Signals of inactive mux
    // groups become NaN pairs — serde_json emits them as null. Storage keeps
    // only active signals: history/export must not contain garbage samples.
    let mut sig_data: Vec<f64> = Vec::new();
    let mut stored_signals: Vec<StoredSignal> = Vec::new();
    if let Some(m) = decoded_msg {
        sig_data.reserve(m.signals.len() * 2);
        for s in m.signals {
            if s.active {
                sig_data.push(s.physical);
                sig_data.push(s.raw as f64);
                stored_signals.push(StoredSignal {
                    name: s.name,
                    value: s.physical,
                    raw: s.raw,
                    unit: s.unit,
                });
            } else {
                sig_data.push(f64::NAN);
                sig_data.push(f64::NAN);
            }
        }
    }

    let stored = StoredFrame {
        sequence,
        captured_at,
        metadata: raw.metadata,
        can_id: raw.can_id,
        is_extended: raw.is_extended,
        data: raw.data.clone(),
        timestamp_ms: ts,
        cycle_time_ms,
        direction,
        message_name,
        j1939: j1939_info,
        reassembled,
        error: raw.error.clone(),
        dbc_msg_id,
        dbc_revision,
        signals: stored_signals,
    };

    let event = CanFrameEvent {
        sequence,
        metadata: raw.metadata,
        dbc_message_id: dbc_msg_id,
        dbc_revision,
        channel_handle: handle,
        open_attempt: lock.channels.get(&handle).and_then(|ch| ch.open_attempt),
        can_id: raw.can_id,
        is_extended: raw.is_extended,
        dlc: raw.data.len(),
        data: raw.data,
        timestamp_ms: ts,
        cycle_time_ms,
        direction,
        j1939: j1939_info,
        reassembled,
        error: raw.error,
        signals: sig_data,
    };

    if lock.recorder.enabled() {
        let name = lock.channels.get(&handle).map(|ch| ch.display_name().to_owned()).unwrap_or_default();
        lock.recorder.record(&name, &stored);
    }
    if let Some(ch) = lock.channels.get_mut(&handle) {
        ch.push(stored, Duration::from_millis(window_ms));
    }
    lock.pending_events.push(event);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn validate_assignment_handles(assignments: &[(u32, ChannelInfo)]) -> Result<(), String> {
    let mut handles = HashSet::with_capacity(assignments.len());
    if assignments.iter().any(|(handle, _)| !handles.insert(*handle)) {
        return Err("Channel assigned more than once".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(all(debug_assertions, not(feature = "demo")))]
    #[test]
    fn virtual_can_example_drives_both_capture_workers_and_received_plots() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../examples/debug/virtual-can.canvaz");
        let project = crate::project::Project::load(path).unwrap();
        assert!(!project.has_changes(path));
        let temp = tempfile::tempdir().unwrap();
        let session = temp.path().join("last-session.canvaz");
        project.save(session.to_str().unwrap()).unwrap();
        let project = crate::project::Project::load(session.to_str().unwrap()).unwrap();
        let shared = Arc::new(Mutex::new(ManagerShared::new()));
        let mut can = Can::new(
            crate::can_communication::VirtualBackend::default(),
            make_frame_callback("virtual".into(), shared.clone(), "rx"),
            make_capture_callback("virtual".into(), shared.clone(), "tx"),
            |_, message, _, _| panic!("{message}"),
            make_status_callback("virtual".into(), shared.clone()),
            diagnostics::channel_opened("virtual".into(), shared.clone()),
        );
        let mut nodes = HashMap::new();
        for channel in &project.channels {
            let index = can.channel_index(&channel.name).unwrap();
            let handle = u32::from(index) + 1;
            let settings = ChannelSettings {
                mode: channel.mode, bitrate: channel.bitrate.unwrap(), data_bitrate: channel.data_bitrate,
                timing: channel.timing, listen_only: channel.listen_only,
            };
            assert_eq!((settings.bitrate, settings.data_bitrate), (500_000, Some(2_000_000)));
            let dbc = Arc::new(ParsedDbc::new(channel.dbc_path.as_deref().unwrap()).unwrap());
            nodes.insert(format!("{}:{}", channel.backend, channel.name), (index, handle, dbc.clone()));
            let mut state = shared.lock().unwrap();
            state.index_to_handle.insert((channel.backend.clone(), index), handle);
            state.register_channel_info(handle, ChannelInfo {
                backend: channel.backend.clone(), name: channel.name.clone(), capabilities: Some(can.capabilities(index)),
            });
            let data = state.channels.get_mut(&handle).unwrap();
            data.dbc = Some(dbc);
            data.set_bus_bitrates(settings, can.capabilities(index)).unwrap();
            drop(state);
            can.open(index, settings, None).unwrap();
        }
        assert_eq!(nodes.len(), 2);
        let log = temp.path().join("traffic.csv");
        shared.lock().unwrap().recorder.start(log.to_str().unwrap().into(), now_ms()).unwrap();
        let mut schedules = Vec::new();
        for entry in &project.simulate_messages {
            let (index, _, dbc) = &nodes[&entry.channel];
            let msg = &dbc.messages[&entry.message_id];
            assert!(entry.running);
            assert_eq!(msg.wire_format(), entry.format);
            assert_eq!(msg.cycle_time_ms, Some(entry.period_ms as u32));
            let values = entry.signals.iter().map(|s| (s.name.clone(), s.value)).collect();
            let generators = entry.signals.iter().filter_map(|s| Some((s.name.clone(), s.generator.clone()?))).collect();
            let (frame, source) = encode_dbc_transmission(msg, &values, &generators, TxFormat {
                format: entry.format, brs: Some(entry.brs),
            }).unwrap();
            schedules.push((*index, can.add_periodic(*index, frame, entry.period_ms, source).unwrap()));
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            // Wait for each schedule on both endpoints, including the slower Bank message.
            let ready = shared.lock().unwrap().channels.values().all(|ch| {
                project.simulate_messages.iter().all(|entry| {
                    ch.frames.iter().filter(|f| f.can_id == entry.message_id).take(2).count() == 2
                })
            });
            if ready { break; }
            assert!(Instant::now() < deadline, "Missing periodic TX or peer RX");
            std::thread::sleep(Duration::from_millis(5));
        }
        for (index, schedule) in schedules {
            can.remove_periodic(index, schedule).unwrap();
        }
        for (index, _, _) in nodes.values() {
            can.close(*index).unwrap();
        }
        let mut state = shared.lock().unwrap();
        assert!(state.recorder.stop().error.is_none());
        for (&handle, ch) in &mut state.channels {
            let (start, _) = ch.stats.last_query.unwrap();
            let end = start + Duration::from_secs(1);
            let sample = ch.bus_stats(handle, end);
            let traffic = ch.stats.traffic;
            assert!(traffic.nominal_bits > 0 && traffic.data_bits > 0);
            let expected = 100.0 * (traffic.nominal_bits as f64 / 500_000.0 + traffic.data_bits as f64 / 2_000_000.0);
            assert!((sample.bus_load.unwrap() - expected).abs() < 1e-9);
            // Compare the same captured frames without scheduler jitter between runs.
            let slower = ChannelSettings {
                mode: FrameFormat::Fd, bitrate: 250_000, data_bitrate: Some(1_000_000), timing: Default::default(), listen_only: false,
            };
            ch.set_bus_bitrates(slower, ch.info.capabilities.unwrap()).unwrap();
            assert_eq!(ch.bus_stats(handle, end).bus_load.unwrap(), sample.bus_load.unwrap() * 2.0);
        }
        let csv = std::fs::read_to_string(log).unwrap();
        assert!(csv.contains(",100,rx,8,") && csv.contains(",200,rx,16,") && csv.contains(",fd,1,0"));
        assert!(csv.contains(",300,rx,4,"));
        for signal in project.plot_panes.iter().flat_map(|pane| &pane.signals) {
            let (_, handle, _) = &nodes[&signal.channel];
            let id = signal.message_id.unwrap();
            let history = state.get_signal_history(*handle, id, &signal.signal_name, 0, None);
            assert!(history.len() >= 2, "Missing {}", signal.signal_name);
            if id == 768 {
                assert!(history[0].value.is_nan(), "Mode 0 carries the checksum");
                assert!((36.0..=48.0).contains(&history[1].value), "Mode 1 carries the voltage");
            }
            for frame in state.channels[handle].frames.iter().filter(|f| f.can_id == id) {
                assert_eq!(frame.direction, "rx");
                assert_eq!(frame.metadata.brs, frame.can_id == 512);
            }
        }
    }

    #[test]
    fn duplicate_assignment_handles_are_rejected() {
        let info = ChannelInfo {
            capabilities: None, backend: "test".into(),
            name: "CAN 1".into(),
        };
        let assignments = vec![(7, info.clone()), (7, info)];

        assert_eq!(
            validate_assignment_handles(&assignments),
            Err("Channel assigned more than once".into())
        );
    }

    #[test]
    fn extended_mux_transmission_matches_received_trace_history_and_csv() {
        let dbc = Arc::new(ParsedDbc::new("../examples/debug/virtual-can.dbc").unwrap());
        let msg = &dbc.messages[&768];
        let mut state = ManagerShared::new();
        state.register_channel_info(1, ChannelInfo { capabilities: None, backend: "virtual".into(), name: "Peer".into() });
        let checksums = HashMap::from([("Mode".into(), SignalGen::Checksum {
            algorithm: crate::sim_generator::ChecksumAlgorithm::Sum8,
        })]);
        assert!(encode_dbc_transmission(msg, &HashMap::new(), &checksums, TxFormat::default()).is_err());
        for (mode, value, bytes) in [(1, 42, [1, 2, 42, 0]), (4, 99, [4, 0, 77, 0]), (7, 0, [7, 2, 0, 0])] {
            if mode == 7 {
                state.channels.get_mut(&1).unwrap().prepare_capture(true);
            }
            let values = HashMap::from([
                ("Mode".into(), f64::from(mode * 2 + 10)), ("Page".into(), 2.0),
                ("Reading".into(), f64::from(value)), ("Check".into(), 77.0),
            ]);
            let (mut raw, _) = encode_dbc_transmission(msg, &values, &HashMap::new(), TxFormat::default()).unwrap();
            assert_eq!(raw.data, bytes);
            raw.timestamp_ms = Some(100 + mode as u64);
            state.capture(PendingCapture {
                handle: 1, protocol: Protocol::None, dbc: Some(dbc.clone()), raw, sequence: state.next_frame_sequence,
                direction: "rx", reassembled: None, captured_at: Instant::now(), confirmation: None,
            });
        }
        let frames = state.get_frames(Some(1), 3);
        let history = state.get_signal_history(1, 768, "Reading", 0, Some(dbc.revision));
        assert_eq!(history.len(), 3);
        for (i, expected) in [Some(42.0), None, Some(0.0)].into_iter().enumerate() {
            let live = serde_json::to_value(&state.pending_events[i]).unwrap();
            let stored = frames[i].signals.iter().find(|s| s.name == "Reading");
            assert_eq!(stored.map(|s| s.value), expected);
            assert_eq!(live["signals"][0].as_f64(), expected);
            assert_eq!(serde_json::to_value(&history[i]).unwrap()["value"].as_f64(), expected);
        }
        let mut csv = Vec::new();
        recording::write_signals(&mut csv, state.channels[&1].frames.iter().map(|f| ("Peer", f)), 100).unwrap();
        let csv = String::from_utf8(csv).unwrap();
        assert_eq!(csv.lines().filter(|row| row.contains(",Reading,")).collect::<Vec<_>>(),
            ["101,0.001,Peer,Bank,Reading,42,V", "107,0.007,Peer,Bank,Reading,0,V"]);
        assert!(csv.contains("104,0.004,Peer,Bank,Check,77,"));
    }

    #[test]
    fn buffered_rx_keeps_source_cycles_and_host_time_in_live_and_stored_trace() {
        let mut shared = ManagerShared::new();
        shared.register_channel_info(1, ChannelInfo { capabilities: None, backend: "socketcand".into(), name: "test".into() });
        for (sample, fraction) in [(1000, 780), (1125, 120)] {
            let frame = CanFrame {
                metadata: FrameMetadata { sample_timestamp_ms: Some(sample), sample_sub_ms_us: Some(fraction), timestamp_sub_ms_us: Some(410), ..Default::default() },
                can_id: 0x123, is_extended: false, data: vec![42], timestamp_ms: Some(1000), error: None,
            };
            shared.capture(PendingCapture {
                handle: 1, protocol: Protocol::None, dbc: None, raw: frame, sequence: shared.next_frame_sequence,
                direction: "rx", reassembled: None, captured_at: Instant::now(), confirmation: None,
            });
        }
        let live = serde_json::to_value(&shared.pending_events[1]).unwrap();
        assert_eq!(live["sample_sub_ms_us"], 120);
        let history = serde_json::to_value(&shared.get_frames(Some(1), 2)[1]).unwrap();
        let timing = serde_json::to_value(shared.timing_snapshot()).unwrap();
        assert_eq!(timing["rows"][0]["last_us"], 124_340);
        for row in [live, history] {
            assert_eq!(row["timestamp_ms"], 1000);
            assert_eq!(row["timestamp_sub_ms_us"], 410);
            assert_eq!(row["sample_timestamp_ms"], 1125);
            assert_eq!(row["cycle_time_ms"], 124.34);
        }
    }

    #[test]
    fn trace_cycle_times_follow_frame_identity_and_capture_boundaries() {
        let info = ChannelInfo { capabilities: None, backend: "test".into(), name: "test".into() };
        let mut channel = ChannelData::new(info);
        let fd = TraceFrameKey {
            can_id: 0x123,
            is_extended: false,
            format: FrameFormat::Fd,
            direction: "rx",
            reassembled: None,
        };
        let classic = TraceFrameKey { format: FrameFormat::Classical, ..fd };
        let extended = TraceFrameKey { is_extended: true, ..fd };
        let transmitted = TraceFrameKey { direction: "tx", ..fd };
        let reassembled = TraceFrameKey { reassembled: Some(Transport::J1939), ..classic };

        let mut sequence = 0;
        let mut cycle = |ch: &mut ChannelData, key, time_us| {
            sequence += 1;
            ch.timing.record(key, sequence, time_us, None, None)
        };
        assert_eq!(cycle(&mut channel, fd, 10_000), None);
        assert_eq!(cycle(&mut channel, classic, 11_000), None);
        assert_eq!(cycle(&mut channel, extended, 12_000), None);
        assert_eq!(cycle(&mut channel, transmitted, 13_000), None);
        assert_eq!(cycle(&mut channel, reassembled, 14_000), None);
        assert_eq!(cycle(&mut channel, fd, 20_000), Some(10_000));
        assert_eq!(cycle(&mut channel, fd, 26_000), Some(6_000));
        assert_eq!(cycle(&mut channel, classic, 30_000), Some(19_000));

        channel.prepare_capture(true);
        assert_eq!(cycle(&mut channel, fd, 40_000), None, "exclude disconnected time");
        assert_eq!(cycle(&mut channel, fd, 40_000), Some(0));
        assert_eq!(cycle(&mut channel, fd, 35_000), None);
        assert_eq!(cycle(&mut channel, fd, 42_000), Some(7_000));
        channel.prepare_capture(false);
        assert_eq!(cycle(&mut channel, fd, 55_000), None);
    }

    #[test]
    fn signal_history_separates_frame_formats_and_keeps_j1939_matching() {
        let mut channel = ChannelData::new(ChannelInfo { capabilities: None, backend: "test".into(), name: "test".into() });
        for (can_id, extended, dbc_id, value) in [
            (0x123, false, 0x123, 1.0),
            (0x123, true, message_key(0x123, true), 2.0),
            (0x18F00400, true, 0x0CF00400, 3.0),
        ] {
            channel.frames.push_back(StoredFrame {
                sequence: channel.frames.len() as u64 + 1,
                captured_at: Instant::now(),
                metadata: Default::default(),
                can_id, is_extended: extended, data: vec![0; 8], timestamp_ms: 100, cycle_time_ms: None, direction: "rx",
                message_name: Some("Message".into()), j1939: None, reassembled: None, error: None,
                dbc_msg_id: Some(dbc_id),
                dbc_revision: None,
                signals: vec![StoredSignal { name: "Value".into(), value, raw: value as i64, unit: String::new() }],
            });
        }
        for (id, expected) in [(0x123, 1.0), (message_key(0x123, true), 2.0), (0x0CF00400, 3.0)] {
            let samples = channel.get_signal_history(id, "Value", 0, None);
            assert_eq!(samples.len(), 1);
            assert_eq!(samples[0].value, expected);
        }

        // A reconnect may keep old samples for the same key and signal name.
        channel.frames[0].dbc_revision = Some(1);
        channel.frames[0].metadata.timestamp_sub_ms_us = Some(790);
        let mut replacement = channel.frames[0].clone();
        replacement.sequence = 4;
        replacement.dbc_revision = Some(2);
        replacement.timestamp_ms = 200;
        replacement.metadata.sample_timestamp_ms = Some(175);
        replacement.metadata.sample_sub_ms_us = Some(450);
        replacement.signals[0].value = 10.0;
        channel.frames.push_back(replacement);
        let history = serde_json::to_value(channel.get_signal_history(0x123, "Value", 0, None)).unwrap();
        assert_eq!(history[0]["timestamp_sub_ms_us"], 790);
        assert_eq!(history[1]["timestamp_sub_ms_us"], 450);
        assert_eq!(channel.get_signal_history(0x123, "Value", 0, Some(1))[0].value, 1.0);
        assert_eq!(channel.get_signal_history(0x123, "Value", 0, Some(2))[0].value, 10.0);
        assert!(channel.get_signal_history(0x123, "Value", 150, Some(1)).is_empty());
        assert_eq!(channel.get_signal_history(0x123, "Value", 175, Some(2))[0].timestamp_ms, 175);
        assert!(channel.get_signal_history(0x123, "Value", 176, Some(2)).is_empty());
        assert_eq!(channel.get_frames(1, 1)[0].timestamp_ms, 200);

        channel.stats.error_frames = 2;
        channel.stats.last_query = Some((Instant::now(), channel.stats.traffic));
        channel.prepare_capture(true);
        assert_eq!(channel.get_signal_history(0x123, "Value", 0, None).len(), 2);
        assert_eq!(channel.stats.error_frames, 2);
        assert!(channel.stats.last_query.is_none());

        channel.prepare_capture(false);
        assert_eq!(channel.stats.error_frames, 0);
        assert_eq!(channel.get_signal_history(0x123, "Value", 0, None).len(), 2);

        // Startup traffic has its own retention window. A device clock jump
        // cannot evict recent frames or keep expired ones in that window.
        channel.begin_capture();
        let now = Instant::now();
        for (sequence, elapsed_ms, timestamp_ms) in [
            (5, 0, 1_000),
            (6, 20, 200_000),
            (7, 50, 900),
            (8, 110, 901),
        ] {
            let mut startup = channel.frames[0].clone();
            startup.sequence = sequence;
            startup.captured_at = now + Duration::from_millis(elapsed_ms);
            startup.timestamp_ms = timestamp_ms;
            startup.signals[0].value = 25.0;
            channel.push(startup, Duration::from_millis(100));
            if sequence == 7 {
                let startup = channel.startup_frames.as_ref().unwrap();
                assert_eq!(startup.iter().map(|frame| frame.sequence).collect::<Vec<_>>(), [5, 6, 7]);
            }
        }
        let sequences = |channel: &ChannelData| {
            channel.get_frames(1, 2).into_iter().map(|frame| frame.sequence).collect::<Vec<_>>()
        };
        assert_eq!(sequences(&channel), [3, 4]);
        assert_eq!(channel.get_signal_history(0x123, "Value", 0, None).len(), 2);
        let startup = channel.startup_frames.as_ref().unwrap();
        assert_eq!(startup.iter().map(|frame| frame.sequence).collect::<Vec<_>>(), [6, 7, 8]);

        // The channel went quiet while the rest of the capture was starting.
        channel.finish_capture(now + Duration::from_millis(121), Duration::from_millis(100));
        let history = channel.get_signal_history(0x123, "Value", 0, None);
        assert_eq!(
            history.iter().map(|sample| (sample.sequence, sample.timestamp_ms)).collect::<Vec<_>>(),
            [(7, 900), (8, 901)]
        );
        assert_eq!(history[0].value, 25.0);
        assert_eq!(sequences(&channel), [7, 8]);
    }

    #[test]
    fn message_conversion_uses_the_loaded_editor_dbc() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("editor.dbc");
        let definition = |start_bit| format!(
            "VERSION \"\"\n\nNS_ :\n\nBS_:\n\nBU_:\n\nBO_ 291 Status: 2 Vector__XXX\n SG_ Value : {start_bit}|8@1+ (1,0) [0|255] \"\" Vector__XXX\n"
        );
        std::fs::write(&path, definition(0)).unwrap();
        let loaded = Arc::new(ParsedDbc::new(path.to_str().unwrap()).unwrap());
        let mut shared = ManagerShared::new();
        let info = ChannelInfo { backend: "test".into(), name: "test".into(), capabilities: None };
        shared.channels.insert(1, ChannelData::new(info));
        shared.set_editor_dbc(1, Some(Arc::clone(&loaded))).unwrap();
        let reopened = Arc::new(ParsedDbc::new(path.to_str().unwrap()).unwrap());
        assert_ne!(reopened.revision, loaded.revision);
        assert_eq!(shared.channels[&1].dbc_for_open(reopened).revision, loaded.revision);
        // Saving an unrelated channel setting reparses the same file.
        let unchanged = Arc::new(ParsedDbc::new(path.to_str().unwrap()).unwrap());
        shared.set_editor_dbc(1, Some(unchanged)).unwrap();
        assert_eq!(shared.channels[&1].editor_dbc.as_ref().unwrap().revision, loaded.revision);
        let shared = Mutex::new(shared);

        std::fs::write(&path, definition(8)).unwrap();
        let from_disk = Arc::new(ParsedDbc::new(path.to_str().unwrap()).unwrap());
        assert_eq!(shared.lock().unwrap().channels[&1].dbc_for_open(from_disk.clone()).revision, from_disk.revision);
        let values = HashMap::from([("Value".into(), 42.0)]);
        let convert = |revision| {
            ManagerShared::encode_message_once(&shared, 1, 0x123, &values, &HashMap::new(), TxFormat::default(), Some(revision))
        };
        assert_eq!(convert(loaded.revision).unwrap().data, [42, 0]);

        shared.lock().unwrap().set_editor_dbc(1, Some(Arc::clone(&from_disk))).unwrap();
        assert!(convert(loaded.revision).is_err());
        assert_eq!(convert(from_disk.revision).unwrap().data, [0, 42]);
    }

    #[test]
    fn mixed_capture_preserves_fd_metadata_and_decodes_late_signals() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("fd.dbc");
        std::fs::write(&path, r#"VERSION ""

NS_ :

BS_:

BU_:

BO_ 2147483939 FdMessage: 10 Vector__XXX
 SG_ Late : 72|8@1+ (1,0) [0|255] "" Vector__XXX
 SG_ Crc : 0|8@1+ (1,0) [0|255] "" Vector__XXX

BA_DEF_ BO_ "VFrameFormat" ENUM "StandardCAN","ExtendedCAN_FD";
BA_ "VFrameFormat" BO_ 2147483939 1;
"#).unwrap();
        let dbc = Arc::new(ParsedDbc::new(path.to_str().unwrap()).unwrap());
        let mut channel = ChannelData::new(ChannelInfo { backend: "test".into(), name: "test".into(), capabilities: None });
        channel.dbc = Some(dbc);
        let dbc = channel.dbc.clone().unwrap();
        let message = &dbc.messages[&message_key(0x123, true)];
        let values = HashMap::from([("Late".into(), 42.0)]);
        let tx = TxFormat { format: None, brs: Some(true) };
        let (outgoing, source) = encode_dbc_transmission(message, &values, &HashMap::new(), tx).unwrap();
        assert!(source.is_none());
        assert_eq!(outgoing.metadata, FrameMetadata::fd(true, false));
        assert!(outgoing.is_extended);
        assert_eq!(outgoing.data, [0, 0, 0, 0, 0, 0, 0, 0, 0, 42, 0, 0]);
        let generators = HashMap::from([("Late".into(), SignalGen::Counter)]);
        let (_, source) = encode_dbc_transmission(message, &values, &generators, tx).unwrap();
        let mut source = source.unwrap();
        assert_eq!(&source()[9..], &[0, 0, 0]);
        assert_eq!(&source()[9..], &[1, 0, 0]);

        let generators = HashMap::from([("Crc".into(), SignalGen::Checksum {
            algorithm: crate::sim_generator::ChecksumAlgorithm::Crc8Sae,
        })]);
        let (_, source) = encode_dbc_transmission(message, &values, &generators, tx).unwrap();
        let mut source = source.unwrap();
        assert_eq!(source(), [0x8C, 0, 0, 0, 0, 0, 0, 0, 0, 42, 0, 0]);

        let mut fd = CanFrame {
            metadata: FrameMetadata::fd(true, true), can_id: 0x123, is_extended: true,
            data: vec![0; 64], timestamp_ms: None, error: None,
        };
        fd.data[9] = 42;
        let mut classic = fd.clone();
        classic.metadata = FrameMetadata::default();
        classic.data.truncate(8);
        for raw in [classic, fd] {
            let decoded = dbc.decode_frame(&raw);
            channel.push(StoredFrame {
                sequence: channel.frames.len() as u64 + 1,
                captured_at: Instant::now(),
                metadata: raw.metadata, can_id: raw.can_id, is_extended: raw.is_extended,
                data: raw.data, timestamp_ms: 100, cycle_time_ms: None, direction: "rx",
                message_name: decoded.as_ref().map(|message| message.name.clone()),
                j1939: None, reassembled: None, error: None,
                dbc_msg_id: decoded.as_ref().map(|_| message_key(raw.can_id, raw.is_extended)),
                dbc_revision: decoded.as_ref().map(|_| dbc.revision),
                signals: decoded.into_iter().flat_map(|message| message.signals).map(|signal| StoredSignal {
                    name: signal.name, value: signal.physical, raw: signal.raw, unit: signal.unit,
                }).collect(),
            }, Duration::from_secs(30));
        }
        let history = channel.get_frames(1, 2);
        assert_eq!(history[0].metadata.format, FrameFormat::Classical);
        assert!(history[0].message_name.is_none());
        assert_eq!(history[1].metadata, FrameMetadata::fd(true, true));
        assert_eq!(history[1].message_name.as_deref(), Some("FdMessage"));
        assert_eq!(history[1].signals[0].value, 42.0);
        assert_eq!(history[1].data.len(), 64);
        let samples = channel.get_signal_history(message.key, "Late", 0, Some(dbc.revision));
        assert_eq!(samples.len(), 1);
        assert_eq!(samples[0].sequence, history[1].sequence);
        let json = serde_json::to_value(&history[1]).unwrap();
        assert_eq!(json["sequence"], 2);
        assert_eq!(json["format"], "fd");
        assert_eq!(json["dbc_revision"], dbc.revision);
        assert_eq!(json["brs"], true);
        assert_eq!(json["esi"], true);
        assert_eq!(json["dlc"], 64);
        let mut csv = Vec::new();
        for frame in &channel.frames { recording::write_frame(&mut csv, "test", frame, 100).unwrap(); }
        let csv = String::from_utf8(csv).unwrap();
        assert!(csv.lines().next().unwrap().ends_with(",classical,0,0"));
        assert!(csv.lines().nth(1).unwrap().ends_with(",fd,1,1"));
        assert_eq!(csv.lines().nth(1).unwrap().split(',').nth(3), Some("00000123"));
    }

    #[test]
    fn fd_wire_lengths_cover_both_identifier_widths_and_crc_transition() {
        // Field sizes: https://github.com/torvalds/linux/blob/master/include/linux/can/length.h
        // Alternating IDs and payloads avoid dynamic stuffing. BRS and the CRC
        // delimiter together cost one bit in each phase. Include intermission.
        // Data phase = ESI + DLC + payload + 28 (CRC17) or 33 (CRC21).
        for (len, data_bits) in [(0, 33), (8, 97), (12, 129), (16, 161), (20, 198), (64, 550)] {
            for (is_extended, can_id, nominal_bits) in [(false, 0x555, 29), (true, 0x15555555, 48)] {
                let frame = CanFrame {
                    can_id, is_extended, data: vec![0x55; len], timestamp_ms: None,
                    metadata: FrameMetadata::fd(true, false), error: None,
                };
                assert_eq!(fd_frame_bits(&frame), (nominal_bits, data_bits), "id={can_id:x}, len={len}");
            }
        }
    }

    #[test]
    fn bus_rates_use_elapsed_time_payload_bytes_and_both_fd_phases() {
        let mut ch = ChannelData::new(ChannelInfo { backend: "test".into(), name: "can0".into(), capabilities: None });
        ch.bitrate = 500_000;
        ch.data_bitrate = 2_000_000;
        let start = Instant::now();
        ch.stats.last_query = Some((start, ch.stats.traffic));
        let mut frame = CanFrame {
            can_id: 0x123, is_extended: false, data: vec![0; 8], timestamp_ms: None,
            metadata: FrameMetadata::default(), error: None,
        };
        ch.stats.traffic.record(&frame, "rx");
        frame.metadata = FrameMetadata::fd(false, false);
        frame.can_id = 0x555;
        frame.data = vec![0xaa; 16];
        assert_eq!(fd_frame_bits(&frame), (29, 161));
        ch.stats.traffic.record(&frame, "rx");
        frame.metadata.brs = true;
        frame.is_extended = true;
        frame.can_id = 0x15555555;
        frame.data = vec![0x55; 64];
        assert_eq!(fd_frame_bits(&frame), (48, 550));
        ch.stats.traffic.record(&frame, "tx");
        frame.data.fill(0xff);
        assert!(fd_frame_bits(&frame).1 > 550, "repeated payload bits need dynamic stuffing");
        let end = start + Duration::from_secs(2);
        let sample = ch.bus_stats(7, end);
        assert_eq!((sample.channel_handle, sample.rx_fps, sample.tx_fps), (7, 1.0, 0.5));
        assert_eq!((sample.rx_bytes_per_sec, sample.tx_bytes_per_sec), (12.0, 32.0));
        let expected = ((130.0 + 190.0 + 48.0) / 500_000.0 + 550.0 / 2_000_000.0) * 50.0;
        assert!((sample.bus_load.unwrap() - expected).abs() < 1e-9);
        // Only the switched part of the 64-byte frame should cost more.
        ch.data_bitrate = 1_000_000;
        let extra = 550.0 / 2_000_000.0 * 50.0;
        assert!((ch.bus_stats(7, end).bus_load.unwrap() - expected - extra).abs() < 1e-9);
        assert_eq!(ch.bus_stats(7, start + Duration::from_micros(1)).bus_load, Some(100.0));
        ch.bitrate = 0;
        let external = ch.bus_stats(7, end);
        assert_eq!(external.bus_load, None);
        assert_eq!(external.tx_bytes_per_sec, 32.0);
        ch.stats.last_query = Some((end, ch.stats.traffic));
        let idle = ch.bus_stats(7, end + Duration::from_secs(1));
        assert_eq!((idle.rx_fps, idle.tx_fps, idle.rx_bytes_per_sec, idle.tx_bytes_per_sec), (0.0, 0.0, 0.0, 0.0));
        ch.prepare_capture(true);
        assert_eq!(ch.bus_stats(7, end).rx_fps, 0.0);
    }

    #[test]
    fn frame_bits_estimate_brackets_reality() {
        // A standard 8-byte frame is 111 bits before stuffing; with stuffing
        // it lands between that and the 135-bit worst case.
        let std8 = estimate_frame_bits(8, false);
        assert!((111..=135).contains(&std8), "std 8-byte estimate {std8}");
        // Extended 8-byte: 131 pre-stuffing, ~160 worst case.
        let ext8 = estimate_frame_bits(8, true);
        assert!((131..=160).contains(&ext8), "ext 8-byte estimate {ext8}");
        // More data ⇒ more bits; extended > standard at equal DLC.
        assert!(estimate_frame_bits(0, false) < std8);
        assert!(ext8 > std8);
        // Reassembled J1939 payloads (> 8 bytes) clamp at the 8-byte cost.
        assert_eq!(estimate_frame_bits(64, false), std8);
    }
}
