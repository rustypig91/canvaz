use log::{debug, info};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, path::Path};

use crate::can_communication::{ChannelTiming, FrameFormat};
use crate::sim_generator::SignalGen;
use crate::isotp::Endpoint;
use crate::uds::Timing;

const PROJECT_VERSION: u32 = 3;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Project {
    pub version: u32,
    pub channels: Vec<ChannelConfig>,
    /// Each entry is one plot pane; each pane holds its signal list.
    pub plot_panes: Vec<PlotPaneConfig>,
    /// One entry per simulated message instance. Allows the same message to be
    /// simulated multiple times with independent values/period.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub simulate_messages: Vec<SimulateMessage>,
    #[serde(default)]
    pub simulate_raw_frames: Vec<SimulateRawFrame>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub response_rules: Vec<ResponseRule>,
    #[serde(default)]
    pub trace_filters: Option<TraceFiltersConfig>,
    /// Data-retention window in seconds; samples older than this are discarded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_size_sec: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trace_columns: Option<TraceColumnsConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uds: Option<UdsSettings>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub simulate_isotp_frames: Vec<IsoTpSettings>,
    #[serde(default, rename = "isotp", skip_serializing)]
    legacy_isotp: Option<IsoTpSettings>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IsoTpSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    channel: String,
    tx_id: String,
    tx_width: String,
    rx_id: String,
    rx_width: String,
    format: String,
    brs: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tx_dl: Option<usize>,
    padding: String,
    timeout_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    period_ms: Option<u64>,
    payload: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UdsSettings {
    targets: Vec<UdsTargetSettings>,
    selected: i32,
    service: String,
    did: String,
    mask: String,
    custom: UdsDraft,
    templates: Vec<UdsTemplate>,
    #[serde(default, rename = "iso_tp_payload", skip_serializing)]
    legacy_iso_tp_payload: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct UdsTargetSettings {
    channel: String,
    name: String,
    request: Endpoint,
    response: Endpoint,
    format: FrameFormat,
    #[serde(default)]
    brs: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tx_dl: Option<usize>,
    #[serde(default)]
    timing: Timing,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct UdsTemplate {
    name: String,
    draft: UdsDraft,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct UdsDraft {
    sid: String,
    subfunction: String,
    dids: String,
    data: String,
    payload: String,
    reply: String,
    prefix: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelConfig {
    pub name: String,
    /// Optional user-chosen display name shown in the UI and used in CSV
    /// exports; `name` stays the hardware identity.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default = "default_backend")]
    pub backend: String,
    pub dbc_path: Option<String>,
    /// Unspecified for SocketCAN vcan and server-configured Socketcand buses.
    #[serde(default = "default_bitrate")]
    pub bitrate: Option<u32>,
    #[serde(default)]
    pub mode: FrameFormat,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_bitrate: Option<u32>,
    #[serde(default, skip_serializing_if = "ChannelTiming::is_auto")]
    pub timing: ChannelTiming,
    /// Protocol interpretation for received frames ("j1939"); None = raw CAN.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
    /// Disable sending locally and request silent mode on supported hardware.
    #[serde(default, skip_serializing_if = "is_false")]
    pub listen_only: bool,
    /// Whether this channel participates in live capture. Older projects enable all channels.
    #[serde(default = "default_channel_enabled")]
    pub enabled: bool,
}

fn default_channel_enabled() -> bool {
    true
}

fn default_bitrate() -> Option<u32> {
    Some(500_000)
}

fn default_backend() -> String {
    "socketcan".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PlotPaneConfig {
    pub signals: Vec<PlotSignalEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interpolation: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub show_points: bool,
    /// Manual Y-axis lock; both present = locked, absent = auto-scale.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y_min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y_max: Option<f64>,
}

fn is_false(b: &bool) -> bool {
    !b
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlotSignalEntry {
    pub signal_name: String,
    pub channel: String,
    /// DBC message id the signal belongs to; disambiguates same-named signals
    /// in different messages when a pane is restored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_is_extended: Option<bool>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub legacy_dbc_key: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimulateMessage {
    #[serde(default)]
    pub entry_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default)]
    pub format: Option<FrameFormat>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub brs: bool,
    pub channel: String,
    pub message_id: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_is_extended: Option<bool>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub legacy_dbc_key: bool,
    pub period_ms: u64,
    #[serde(default, skip_serializing_if = "is_false")]
    pub running: bool,
    pub signals: Vec<SimulateMessageSignal>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimulateMessageSignal {
    pub name: String,
    pub value: f64,
    /// Value generator (ramp/sine/toggle/counter/checksum); None = constant.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generator: Option<SignalGen>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SimulateRawFrame {
    #[serde(default)]
    pub entry_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default)]
    pub format: FrameFormat,
    #[serde(default, skip_serializing_if = "is_false")]
    pub brs: bool,
    pub channel: String,
    pub can_id: u32,
    pub is_extended: bool,
    pub dlc: u8,
    pub data: Vec<u8>,
    pub period_ms: u64,
    #[serde(default, skip_serializing_if = "is_false")]
    pub running: bool,
}

/// Saved arming is intent only. Each capture validates the rule and creates a fresh run.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResponseRule {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub armed: bool,
    pub channel: String,
    pub can_id: u32,
    pub id_mask: u32,
    pub is_extended: bool,
    pub format: FrameFormat,
    pub value: Vec<u8>,
    pub mask: Vec<u8>,
    pub entry_id: String,
    pub delay_ms: u32,
    pub cooldown_ms: u32,
    pub max_rate: u32,
    pub max_pending: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TraceFiltersConfig {
    #[serde(default)]
    pub channels: Option<Vec<String>>,
    #[serde(default)]
    pub can_ids: Option<Vec<u32>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub can_id_mask: Option<(u32, u32)>,
    #[serde(default)]
    pub msg_names: Option<Vec<String>>,
    #[serde(default)]
    pub dir: Option<Vec<String>>,
    #[serde(default)]
    pub formats: Option<Vec<String>>,
    #[serde(default)]
    pub uds_types: Option<Vec<String>>,
    #[serde(default)]
    pub uds_all_frames: bool,
    /// J1939 column filters; -1 stands for frames without J1939 info.
    #[serde(default)]
    pub pgns: Option<Vec<i64>>,
    #[serde(default)]
    pub prios: Option<Vec<i64>>,
    #[serde(default)]
    pub sas: Option<Vec<i64>>,
    #[serde(default)]
    pub das: Option<Vec<i64>>,
    /// true = broadcast (PDU2) PGNs only, false = destination-specific only.
    #[serde(default)]
    pub broadcast: Option<bool>,
    #[serde(default)]
    pub dlc_min: Option<u32>,
    #[serde(default)]
    pub dlc_max: Option<u32>,
    #[serde(default)]
    pub cycle_min: Option<f64>,
    #[serde(default)]
    pub cycle_max: Option<f64>,
    #[serde(default)]
    pub data: Vec<Option<u8>>,
    #[serde(default = "default_data_format")]
    pub data_format: String,
    #[serde(default = "default_true")]
    pub overwrite: bool,
    #[serde(default)]
    pub max_rows: Option<u32>,
}

fn default_data_format() -> String {
    "hex".to_string()
}
fn default_true() -> bool {
    true
}

/// Column widths are intentionally not part of this: sessions always start at
/// the default widths (a `widths` key in older project files is ignored).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TraceColumnsConfig {
    #[serde(default)]
    pub order: Vec<String>,
    #[serde(default)]
    pub hidden: Vec<String>,
}

#[allow(dead_code)]
impl Project {
    pub fn new() -> Self {
        Self {
            version: PROJECT_VERSION,
            ..Default::default()
        }
    }

    pub fn has_changes(&self, path: &str) -> bool {
        let json = match serde_json::to_string_pretty(self) {
            Ok(j) => j,
            Err(_) => return true,  // If we can't serialize, assume there are changes to save.
        };
        let current_json = std::fs::read_to_string(path).unwrap_or_default();
        if json == current_json {
            return false;
        }
        let Ok(mut current) = serde_json::from_str::<Self>(&current_json) else { return true };
        // Match load() even for v3 files containing the old ISO-TP draft.
        current.migrate();
        if current.resolve_dbc_paths(path).is_err() { return true; }
        serde_json::to_string_pretty(&current).map_or(true, |current| current != json)
    }

    pub fn save(&self, path: &str) -> Result<(), String> {
        let p = Path::new(path);
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("Dir error: {e}"))?;
        }
        let current_json = std::fs::read_to_string(path).unwrap_or_default();
        let mut saved = self.clone();
        if let (Ok(current), Ok(location)) = (serde_json::from_str::<Self>(&current_json), std::path::absolute(p)) {
            if let Some(dir) = location.parent() {
                // Keep the existing portable spellings when a DBC still points to the same file.
                let relative_paths: HashMap<_, _> = current.channels.into_iter().filter_map(|ch| ch.dbc_path)
                    .filter(|dbc| !dbc.is_empty() && Path::new(dbc).is_relative())
                    .map(|dbc| (dir.join(&dbc), dbc)).collect();
                for dbc in saved.channels.iter_mut().filter_map(|ch| ch.dbc_path.as_mut()) {
                    if let Some(relative) = relative_paths.get(Path::new(dbc)) {
                        dbc.clone_from(relative);
                    }
                }
            }
        }
        let json = serde_json::to_string_pretty(&saved).map_err(|e| format!("Serialize error: {e}"))?;

        if json == current_json {
            debug!("Project file at '{}' unchanged, skipping write", path);
            return Ok(());
        }
        debug!("Saving project to '{}'", path);
        std::fs::write(path, json).map_err(|e| format!("Write error: {e}"))
    }

    pub fn load(path: &str) -> Result<Self, String> {
        info!("Loading project from '{}'", path);
        let json = std::fs::read_to_string(path).map_err(|e| format!("Read error: {e}"))?;
        let mut project: Self = serde_json::from_str(&json).map_err(|e| format!("Parse error: {e}"))?;
        project.migrate();
        project.resolve_dbc_paths(path).map_err(|e| format!("Project path error: {e}"))?;
        Ok(project)
    }

    // Resolve beside the opened project before autosave moves it to the app data directory.
    fn resolve_dbc_paths(&mut self, path: &str) -> std::io::Result<()> {
        let path = std::path::absolute(path)?;
        let Some(dir) = path.parent() else { return Ok(()) };
        for dbc in self.channels.iter_mut().filter_map(|ch| ch.dbc_path.as_mut()) {
            if !dbc.is_empty() && Path::new(dbc).is_relative() {
                *dbc = dir.join(&*dbc).to_string_lossy().into_owned();
            }
        }
        Ok(())
    }

    fn migrate(&mut self) {
        // Deterministic for has_changes(). Never reuse an orphaned rule reference.
        let mut used: std::collections::HashSet<_> = self.response_rules.iter().map(|r| r.entry_id.clone())
            .chain(self.simulate_messages.iter().map(|m| m.entry_id.clone()))
            .chain(self.simulate_raw_frames.iter().map(|m| m.entry_id.clone())).collect();
        let mut next = 0;
        for id in self.simulate_messages.iter_mut().map(|m| &mut m.entry_id)
            .chain(self.simulate_raw_frames.iter_mut().map(|m| &mut m.entry_id))
            .filter(|id| id.is_empty()) {
            loop {
                next += 1;
                *id = format!("legacy-{next}");
                if used.insert(id.clone()) { break; }
            }
        }
        if self.simulate_isotp_frames.is_empty() {
            self.simulate_isotp_frames.extend(self.legacy_isotp.take());
        }
        if let Some(uds) = &mut self.uds {
            if uds.service == "iso_tp" {
                uds.service = "did".into();
            }
            if self.simulate_isotp_frames.is_empty() && !uds.legacy_iso_tp_payload.is_empty() {
                let target = usize::try_from(uds.selected).ok().and_then(|index| uds.targets.get(index)).or_else(|| uds.targets.first());
                let (tx_id, tx_width) = project_endpoint(target.map(|target| target.request));
                let (rx_id, rx_width) = project_endpoint(target.map(|target| target.response));
                self.simulate_isotp_frames.push(IsoTpSettings {
                    name: None,
                    channel: target.map_or_else(String::new, |target| target.channel.clone()),
                    tx_id,
                    tx_width,
                    rx_id,
                    rx_width,
                    format: if target.is_some_and(|target| target.format == FrameFormat::Fd) { "fd" } else { "classical" }.into(),
                    brs: target.is_some_and(|target| target.brs),
                    tx_dl: target.and_then(|target| target.tx_dl),
                    padding: target.and_then(|target| target.timing.padding).map_or_else(String::new, |byte| format!("{byte:02X}")),
                    timeout_ms: target.map_or_else(|| Timing::default().overall_ms, |target| target.timing.overall_ms),
                    period_ms: None,
                    payload: std::mem::take(&mut uds.legacy_iso_tp_payload),
                });
            }
        }
        if self.version < 2 {
            // Socketcand was receive-only in v1 regardless of the saved flag.
            for channel in &mut self.channels {
                if channel.backend == "socketcand" {
                    channel.listen_only = true;
                    channel.bitrate = None;
                }
            }
        }
        if self.version == 2 {
            // A bare v2 key usually refers to a standard ID, but v2 could also
            // resave an unresolved v1 reference to a low extended ID.
            for signal in self.plot_panes.iter_mut().flat_map(|pane| &mut pane.signals) {
                if signal.message_is_extended.is_none() {
                    signal.legacy_dbc_key = signal.message_id.is_some_and(|id| id <= 0x7FF);
                    signal.message_is_extended = signal.message_id.map(|id| id > 0x7FF);
                }
            }
            for message in &mut self.simulate_messages {
                if message.message_is_extended.is_none() {
                    message.legacy_dbc_key = message.message_id <= 0x7FF;
                    message.message_is_extended = Some(message.message_id > 0x7FF);
                }
            }
        }
        self.version = self.version.max(PROJECT_VERSION);
    }
}

fn project_endpoint(endpoint: Option<Endpoint>) -> (String, String) {
    match endpoint {
        Some(Endpoint { id, extended }) => (format!("{id:X}"), if extended { "29" } else { "11" }.into()),
        None => (String::new(), "11".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relative_project_path_keeps_the_dbc_location_when_saved_to_the_session() {
        let project_dir = tempfile::tempdir_in(".").unwrap();
        let project_path = project_dir.path().join("project.canvaz");
        std::fs::write(&project_path, r#"{"version":3,"channels":[{"name":"can0","dbc_path":"example.dbc"}],"plot_panes":[]}"#).unwrap();
        let project_path = project_path.strip_prefix(std::env::current_dir().unwrap()).unwrap_or(&project_path);
        assert!(project_path.is_relative());

        let project = Project::load(project_path.to_str().unwrap()).unwrap();
        let session_dir = tempfile::tempdir().unwrap();
        let session = session_dir.path().join("last-session.canvaz");
        project.save(session.to_str().unwrap()).unwrap();
        let restored = Project::load(session.to_str().unwrap()).unwrap();

        let dbc = std::path::Path::new(restored.channels[0].dbc_path.as_deref().unwrap());
        assert_eq!(dbc, std::path::absolute(project_path.parent().unwrap()).unwrap().join("example.dbc"));
        assert!(!restored.has_changes(project_path.to_str().unwrap()));
    }

    #[test]
    fn saving_an_edited_project_keeps_its_portable_dbc_path() {
        let project_dir = tempfile::tempdir().unwrap();
        let path = project_dir.path().join("project.canvaz");
        let example = r#"{"version":3,"channels":[{"name":"can0","dbc_path":"example.dbc"}],"plot_panes":[]}"#;
        std::fs::write(&path, example).unwrap();
        let mut project = Project::load(path.to_str().unwrap()).unwrap();
        project.channels[0].bitrate = Some(250_000);
        project.save(path.to_str().unwrap()).unwrap();

        let saved: Project = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved.channels[0].dbc_path.as_deref(), Some("example.dbc"));
        assert_eq!(saved.channels[0].bitrate, Some(250_000));
        assert!(!project.has_changes(path.to_str().unwrap()));

        let other_dbc = project_dir.path().join("another.dbc");
        project.channels[0].dbc_path = Some(other_dbc.to_str().unwrap().into());
        project.save(path.to_str().unwrap()).unwrap();
        let saved: Project = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved.channels[0].dbc_path.as_deref(), other_dbc.to_str());
    }

    #[test]
    fn migrates_the_old_iso_tp_draft_without_requiring_a_uds_target_after_load() {
        let old = serde_json::json!({
            "version": 3, "channels": [], "plot_panes": [],
            "uds": {
                "selected": 0, "service": "iso_tp", "did": "", "mask": "FF", "templates": [],
                "custom": {"sid": "", "subfunction": "", "dids": "", "data": "", "payload": "", "reply": "standard", "prefix": ""},
                "iso_tp_payload": "00 AA",
                "targets": [{
                    "channel": "socketcan:vcan0", "name": "Target", "format": "fd", "brs": true,
                    "timing": {"overall_ms": 3000, "padding": 204},
                    "request": {"id": 0x7e0, "extended": false}, "response": {"id": 0x7e8, "extended": true}
                }]
            }
        });
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("legacy.canvaz");
        std::fs::write(&path, old.to_string()).unwrap();
        let project = Project::load(path.to_str().unwrap()).unwrap();
        assert!(!project.has_changes(path.to_str().unwrap()));
        let data = serde_json::to_value(project).unwrap();
        assert_eq!(data["simulate_isotp_frames"][0], serde_json::json!({
            "channel": "socketcan:vcan0", "tx_id": "7E0", "tx_width": "11", "rx_id": "7E8", "rx_width": "29",
            "format": "fd", "brs": true, "padding": "CC", "timeout_ms": 3000, "payload": "00 AA"
        }));
        assert_eq!(data["uds"]["service"], "did");
        assert!(data["uds"].get("iso_tp_payload").is_none());
    }

    #[test]
    fn migrates_the_sender_draft_to_a_transmit_entry() {
        let draft = serde_json::json!({
            "channel": "socketcan:vcan0", "tx_id": "700", "tx_width": "11", "rx_id": "708", "rx_width": "11",
            "format": "classical", "brs": false, "padding": "CC", "timeout_ms": 15000, "payload": "01 02"
        });
        let mut project: Project = serde_json::from_value(serde_json::json!({
            "version": 3, "channels": [], "plot_panes": [], "isotp": draft
        })).unwrap();
        project.migrate();
        project.migrate();
        let data = serde_json::to_value(project).unwrap();
        assert_eq!(data["simulate_isotp_frames"], serde_json::json!([draft]));
        assert!(data.get("isotp").is_none());
    }

    #[test]
    fn projects_round_trip_iso_tp_and_uds_tx_dl() {
        let project: Project = serde_json::from_value(serde_json::json!({
            "version": 3, "channels": [], "plot_panes": [],
            "simulate_isotp_frames": [{
                "channel": "socketcan:vcan0", "tx_id": "700", "tx_width": "11", "rx_id": "708", "rx_width": "11",
                "format": "fd", "brs": false, "tx_dl": 16, "padding": "", "timeout_ms": 15000, "payload": "01 02"
            }],
            "uds": {
                "selected": 0, "service": "did", "did": "", "mask": "FF", "templates": [],
                "custom": {"sid": "", "subfunction": "", "dids": "", "data": "", "payload": "", "reply": "standard", "prefix": ""},
                "targets": [{
                    "channel": "socketcan:vcan0", "name": "Target", "format": "fd", "tx_dl": 24,
                    "request": {"id": 0x7e0, "extended": false}, "response": {"id": 0x7e8, "extended": false}
                }]
            }
        })).unwrap();
        let data = serde_json::to_value(project).unwrap();
        assert_eq!(data["simulate_isotp_frames"][0]["tx_dl"], 16);
        assert_eq!(data["uds"]["targets"][0]["tx_dl"], 24);
    }

    #[test]
    fn trace_format_filters_round_trip_and_default_for_older_projects() {
        let legacy: TraceFiltersConfig = serde_json::from_str("{}").unwrap();
        assert!(legacy.formats.is_none());
        assert!(legacy.uds_types.is_none());
        assert!(!legacy.uds_all_frames);
        for formats in [vec![], vec!["FD · BRS".to_string(), "J1939 TP".to_string()]] {
            let filters = TraceFiltersConfig {
                formats: Some(formats.clone()),
                uds_types: Some(vec!["First frame".into(), "".into()]),
                uds_all_frames: true,
                ..Default::default()
            };
            let json = serde_json::to_string(&filters).unwrap();
            let restored: TraceFiltersConfig = serde_json::from_str(&json).unwrap();
            assert_eq!(restored.formats, Some(formats));
            assert_eq!(restored.uds_types, filters.uds_types);
            assert!(restored.uds_all_frames);
        }
    }

    #[test]
    fn legacy_socketcand_channels_stay_receive_only_until_sending_is_enabled() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("legacy.canvaz");
        std::fs::write(&path, r#"{
            "version": 1,
            "channels": [
                {"backend": "socketcand", "name": "can://localhost/can0", "bitrate": 250000, "listen_only": false},
                {"backend": "socketcand", "name": "can://localhost/can1"},
                {"name": "can0", "bitrate": 250000}
            ],
            "plot_panes": []
        }"#).unwrap();
        let path = path.to_str().unwrap();

        let mut project = Project::load(path).unwrap();
        assert_eq!(project.version, PROJECT_VERSION);
        assert!(project.channels[..2].iter().all(|channel| channel.listen_only && channel.bitrate.is_none()));
        assert!(!project.channels[2].listen_only);
        assert_eq!(project.channels[2].bitrate, Some(250_000));
        assert!(!project.has_changes(path));

        project.channels[0].listen_only = false;
        assert!(project.has_changes(path));
        project.save(path).unwrap();
        let reopened = Project::load(path).unwrap();
        assert!(!reopened.channels[0].listen_only);
        assert!(reopened.channels[1].listen_only);
    }

    #[test]
    fn project_migration_preserves_dbc_key_widths() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy.canvaz");
        for (version, standard, extended) in [(1, None, None), (2, Some(false), Some(true))] {
            let json = serde_json::json!({
                "version": version,
                "channels": [],
                "plot_panes": [{"signals": [
                    {"signal_name": "Value", "channel": "test", "message_id": 0x123},
                    {"signal_name": "Value", "channel": "test", "message_id": 0x80000123_u32}
                ]}],
                "simulate_messages": [
                    {"channel": "test", "message_id": 0x123, "running": true, "period_ms": 100, "signals": []},
                    {"channel": "test", "message_id": 0x80000123_u32, "running": true, "period_ms": 100, "signals": []}
                ]
            });
            std::fs::write(&path, json.to_string()).unwrap();
            let project = Project::load(path.to_str().unwrap()).unwrap();
            assert_eq!(project.version, PROJECT_VERSION);
            project.save(path.to_str().unwrap()).unwrap();
            let reopened = Project::load(path.to_str().unwrap()).unwrap();
            for (index, width) in [standard, extended].into_iter().enumerate() {
                assert_eq!(reopened.plot_panes[0].signals[index].message_is_extended, width);
                assert_eq!(reopened.simulate_messages[index].message_is_extended, width);
                assert_eq!(reopened.plot_panes[0].signals[index].legacy_dbc_key, version == 2 && index == 0);
                assert_eq!(reopened.simulate_messages[index].legacy_dbc_key, version == 2 && index == 0);
                assert!(reopened.simulate_messages[index].running);
            }
        }
    }

    #[test]
    fn fd_channel_and_armed_simulations_round_trip_with_legacy_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("fd.canvaz");
        let bytes = (0..64).collect::<Vec<u8>>();
        let project: Project = serde_json::from_value(serde_json::json!({
            "version": PROJECT_VERSION,
            "channels": [
                {"name": "CAN FD", "backend": "pcan", "bitrate": 500000, "data_bitrate": 2000000, "mode": "fd",
                    "timing": {"nominal": {"sample_point": 875}, "data": {"sample_point": 750, "sjw": 2}}},
                {"name": "legacy"}
            ],
            "plot_panes": [{"signals": [{
                "signal_name": "Counter", "channel": "pcan:CAN FD", "message_id": 291, "message_is_extended": false
            }]}],
            "simulate_messages": [{
                "name": "Engine request",
                "channel": "pcan:CAN FD", "message_id": 0x80000123_u32, "message_is_extended": true,
                "format": "fd", "brs": true, "period_ms": 123,
                "running": true, "signals": [{"name": "Counter", "value": 10, "generator": {"mode": "counter"}}]
            }],
            "simulate_raw_frames": [{
                "name": "Wake up",
                "channel": "pcan:CAN FD", "can_id": 291, "is_extended": true, "format": "fd", "brs": true,
                "dlc": 64, "data": bytes, "period_ms": 200, "running": true
            }, {
                "channel": "socketcan:legacy", "can_id": 291, "is_extended": false,
                "dlc": 0, "data": [], "period_ms": 100
            }]
        })).unwrap();
        project.save(path.to_str().unwrap()).unwrap();
        let reopened = Project::load(path.to_str().unwrap()).unwrap();
        assert_eq!(reopened.channels[0].timing.nominal.sample_point, Some(875));
        assert_eq!(reopened.channels[0].timing.data.sjw, Some(2));
        assert!(reopened.channels[1].timing.is_auto());
        assert_eq!(reopened.channels[1].mode, FrameFormat::Classical);
        assert_eq!(reopened.simulate_raw_frames[1].format, FrameFormat::Classical);
        assert_eq!(reopened.plot_panes[0].signals[0].message_is_extended, Some(false));
        assert_eq!(reopened.simulate_messages[0].message_is_extended, Some(true));
        assert_eq!(reopened.simulate_raw_frames[0].data.len(), 64);
        assert_eq!(reopened.simulate_messages[0].name.as_deref(), Some("Engine request"));
        assert_eq!(reopened.simulate_raw_frames[0].name.as_deref(), Some("Wake up"));
        assert_eq!(reopened.simulate_raw_frames[1].name, None);
        assert_eq!(reopened.simulate_messages[0].entry_id, "legacy-1");
        assert_eq!(reopened.simulate_raw_frames[0].entry_id, "legacy-2");
        assert_eq!(reopened.simulate_raw_frames[1].entry_id, "legacy-3");
        assert!(!reopened.has_changes(path.to_str().unwrap()));
        let mut project = project;
        project.migrate();
        assert_eq!(serde_json::to_value(&reopened).unwrap(), serde_json::to_value(&project).unwrap());
    }

    #[test]
    fn channel_enabled_defaults_true_and_round_trips_disabled() {
        let legacy: ChannelConfig = serde_json::from_value(serde_json::json!({"name": "can0"})).unwrap();
        assert!(legacy.enabled);
        let project: Project = serde_json::from_value(serde_json::json!({
            "version": PROJECT_VERSION, "channels": [{"name": "can0", "enabled": false}, {"name": "can1"}], "plot_panes": []
        })).unwrap();
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("disabled.canvaz");
        project.save(path.to_str().unwrap()).unwrap();
        let loaded = Project::load(path.to_str().unwrap()).unwrap();
        assert!(!loaded.channels[0].enabled);
        assert!(loaded.channels[1].enabled);
    }

    #[test]
    fn project_round_trip_accepts_unknown_virtual_and_physical_bitrates() {
        let project: Project = serde_json::from_value(serde_json::json!({
            "version": PROJECT_VERSION,
            "channels": [
                { "backend": "socketcand", "name": "can://localhost/vcan0", "bitrate": null },
                { "backend": "socketcan", "name": "vcan0", "bitrate": null },
                { "backend": "pcan", "name": "USB", "bitrate": 250000 },
                { "name": "can0" }
            ],
            "plot_panes": []
        })).unwrap();
        assert_eq!(project.channels.iter().map(|ch| ch.bitrate).collect::<Vec<_>>(), [None, None, Some(250000), Some(500000)]);
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("socketcand.canvaz");
        project.save(path.to_str().unwrap()).unwrap();
        let loaded = Project::load(path.to_str().unwrap()).unwrap();
        assert_eq!(serde_json::to_value(&loaded).unwrap(), serde_json::to_value(&project).unwrap());
        for invalid in [serde_json::json!(-1), serde_json::json!(1.5), serde_json::json!(4294967296u64)] {
            let mut value = serde_json::to_value(&project.channels[0]).unwrap();
            value["bitrate"] = invalid;
            assert!(serde_json::from_value::<ChannelConfig>(value).is_err());
        }
    }
}
