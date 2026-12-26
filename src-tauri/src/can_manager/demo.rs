//! Deterministic, hardware-free trace and diagnostic reports for the demo feature.
use super::*;
use crate::can_communication::{FrameBoundary, LiveChannel};
use serde_json::json;

impl CanManager {
    pub fn seed_demo(&mut self, dbc: ParsedDbc, start_ms: u64) -> Result<(), String> {
        let mut state = self.shared.lock().map_err(|e| e.to_string())?;
        seed_scene(&mut state, dbc, start_ms)
    }
}

// Milliseconds from the beginning of the trace, CAN ID and wire bytes.
// The external tester reads a VIN over ISO-TP, reads DTCs after a pending
// response, and receives an out-of-range NRC for a different identifier.
const DIAGNOSTICS: &[(u64, u32, &[u8])] = &[
    (3_010, 0x7E0, &[2, 0x10, 0x03]),
    (3_018, 0x7E8, &[6, 0x50, 0x03, 0, 50, 1, 244]),
    (7_010, 0x7E0, &[3, 0x22, 0xF1, 0x90]),
    (7_021, 0x7E8, &[0x10, 20, 0x62, 0xF1, 0x90, b'W', b'V', b'W']),
    (7_022, 0x7E0, &[0x30, 0, 0]),
    (7_025, 0x7E8, &[0x21, b'Z', b'Z', b'Z', b'1', b'J', b'Z', b'X']),
    (7_028, 0x7E8, &[0x22, b'W', b'0', b'0', b'0', b'0', b'0', b'1']),
    (12_010, 0x7E1, &[3, 0x22, 0xF1, 0x89]),
    (12_016, 0x7E9, &[6, 0x62, 0xF1, 0x89, b'2', b'.', b'4']),
    (16_010, 0x7E0, &[3, 0x19, 0x02, 0xFF]),
    (16_024, 0x7E8, &[3, 0x7F, 0x19, 0x78]),
    (16_113, 0x7E8, &[7, 0x59, 0x02, 0xFF, 0x01, 0x17, 0, 0x09]),
    (21_010, 0x7E1, &[3, 0x19, 0x02, 0x08]),
    (21_022, 0x7E9, &[3, 0x59, 0x02, 0xFF]),
    (25_010, 0x7E0, &[3, 0x22, 0xF1, 0x87]),
    (25_017, 0x7E8, &[7, 0x62, 0xF1, 0x87, b'A', b'1', b'0', b'2']),
    (29_710, 0x7E0, &[3, 0x22, 0xF1, 0x91]),
    (29_718, 0x7E8, &[3, 0x7F, 0x22, 0x31]),
    // DM1 and DM2 from four ECUs. Source 0x21 stopped reporting before the end.
    (19_510, 0x18FECA21, &[4, 255, 190, 0, 2, 1, 255, 255]),
    (24_110, 0x18FECB00, &[0, 255, 100, 0, 1, 4, 255, 255]),
    (24_210, 0x18FECB03, &[0, 255, 0, 0, 0, 0, 255, 255]),
    (24_310, 0x18FECB0B, &[0, 255, 168, 0, 4, 2, 255, 255]),
    (29_220, 0x18FECA00, &[4, 255, 110, 0, 3, 3, 255, 255]),
    (29_420, 0x18FECA03, &[0, 255, 0, 0, 0, 0, 255, 255]),
    (29_620, 0x18FECA0B, &[4, 255, 84, 0, 2, 1, 255, 255]),
];

fn seed_scene(state: &mut ManagerShared, dbc: ParsedDbc, start_ms: u64) -> Result<(), String> {
    let dbc = Arc::new(dbc);
    let mut channel = ChannelData::new(ChannelInfo {
        capabilities: None,
        backend: "CAN".into(),
        name: "Powertrain CAN".into(),
    });
    let live = LiveChannel::new(ChannelSettings {
        mode: FrameFormat::Classical,
        bitrate: 500_000,
        data_bitrate: None,
        timing: Default::default(),
        listen_only: true,
    });
    channel.bitrate = live.settings.bitrate;
    channel.listen_only = true;
    channel.protocol = Protocol::J1939;
    channel.dbc = Some(dbc.clone());
    channel.editor_dbc = Some(dbc.clone());
    channel.j1939.open(live.clone());
    state.channels.insert(1, channel);
    state.uds.start_capture();
    state.uds.open(1, live.clone());
    for (name, request) in [("Engine ECU", 0x7E0), ("Transmission", 0x7E1)] {
        let config = serde_json::from_value(json!({
            "name": name, "channel": 1, "format": "classical",
            "request": {"id": request, "extended": false}, "response": {"id": request + 8, "extended": false}
        })).map_err(|e| e.to_string())?;
        state.save_uds_target(None, config)?;
    }

    let mut frames = Vec::new();
    for tick in 0..=300 {
        let t = tick as f64 / 10.0;
        let wave = (t * 0.55).sin();
        let rpm = 2400.0 + 1000.0 * wave + 180.0 * (t * 1.4).sin();
        let values = HashMap::from([
            ("EngineRPM".into(), rpm),
            ("CoolantTemp".into(), 86.0 + 3.0 * (t * 0.12).sin()),
            ("GearState".into(), 5.0),
            ("EngineState".into(), 2.0),
            ("ThrottlePercent".into(), 45.0 + 25.0 * wave),
            ("VehicleSpeed".into(), 72.0 + 18.0 * wave),
            ("IgnitionState".into(), 2.0),
            ("DoorStatus".into(), 0.0),
            ("HeadlightMode".into(), 4.0),
            ("AmbientTemp".into(), 21.5),
            ("RequestedGear".into(), 3.0),
            ("TurnSignal".into(), 0.0),
            ("WiperSpeed".into(), 0.0),
        ]);
        for id in [256, 512, 768] {
            let data = dbc.messages[&id].encode_signals(&values);
            frames.push((tick * 100, id, data));
        }
    }
    for second in (5..=29).step_by(2) {
        frames.push((second * 1000 + 50, 0x7E0, vec![2, 0x3E, 0]));
        frames.push((second * 1000 + 53, 0x7E8, vec![2, 0x7E, 0]));
    }
    frames.extend(DIAGNOSTICS.iter().map(|&(offset, id, data)| (offset, id, data.to_vec())));
    frames.sort_by_key(|frame| frame.0);

    // Advance a virtual clock after target registration. The frontend fetches
    // this batch with get_frames, so don't also emit it as live traffic.
    let start = Instant::now();
    for (offset, can_id, data) in frames {
        // Freeze the same one-second bus sample as a paused live capture.
        if offset > 29_000 {
            let stats = &mut state.channels.get_mut(&1).unwrap().stats;
            stats.last_query.get_or_insert((start + Duration::from_secs(29), stats.traffic));
        }
        let at = start + Duration::from_millis(offset);
        let timestamp = start_ms + offset;
        let sequence = state.next_frame_sequence;
        let raw = CanFrame {
            can_id, is_extended: can_id > 0x7FF, data, timestamp_ms: Some(timestamp), metadata: FrameMetadata::default(), error: None,
        };
        let boundary = FrameBoundary { instance: live.instance, at, diagnostic: None, send_started: None };
        let direction = if can_id == 768 { "tx" } else { "rx" };
        if raw.is_extended {
            state.channels.get_mut(&1).unwrap().j1939.observe(&raw, None, boundary, sequence, timestamp);
        } else {
            state.uds.frame(1, &raw, boundary, sequence, timestamp, direction == "tx");
        }
        state.capture(PendingCapture {
            handle: 1, protocol: Protocol::J1939, dbc: Some(dbc.clone()), raw, sequence, direction,
            reassembled: None, captured_at: at, confirmation: None,
        });
    }
    state.pending_events.clear();
    state.demo_time = Some(start + Duration::from_secs(30));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demo_dbc_encodes_and_decodes_engine_signals_and_enums() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("powertrain.dbc");
        std::fs::write(&path, include_str!("../../../demo/powertrain.dbc")).unwrap();
        let dbc = ParsedDbc::new(path.to_str().unwrap()).unwrap();
        assert_eq!(dbc.messages.len(), 3);
        let msg = &dbc.messages[&256];
        let bytes = msg.encode_signals(&HashMap::from([
            ("EngineRPM".into(), 2500.0),
            ("ThrottlePercent".into(), 65.0),
            ("EngineState".into(), 2.0),
        ]));
        let decoded = msg.decode_data(&bytes);
        assert_eq!(decoded.signals[0].physical, 2500.0);
        assert_eq!(decoded.signals[4].physical, 65.0);
        assert!(msg.signals[3].enum_values.iter().any(|v| v.description == "Running"));
        assert_eq!(dbc.messages[&768].signals.len(), 3);
        let mut state = ManagerShared::new();
        seed_scene(&mut state, dbc, 1000).unwrap();
        let channel = &state.channels[&1];
        let stats = channel.bus_stats(1, state.demo_time.unwrap());
        assert_eq!(stats.tx_fps, 10.0);
        assert!(stats.rx_bytes_per_sec > 0.0 && stats.bus_load.unwrap() > 0.0);
        assert_eq!(channel.frames.iter().filter(|frame| frame.dbc_msg_id.is_some()).count(), 903);
        assert_eq!(channel.frames.front().unwrap().timestamp_ms, 1000);
        assert_eq!(channel.frames.back().unwrap().timestamp_ms, 31000);
        assert!(channel.frames.iter().filter(|f| f.dbc_msg_id.is_some()).all(|f| f.message_name.is_some() && !f.signals.is_empty()));
        let rpm = channel.get_signal_history(256, "EngineRPM", 0, None);
        assert_eq!(rpm.len(), 301);
        assert!(rpm.iter().any(|sample| sample.value > 3500.0));
        assert!(rpm.iter().any(|sample| sample.value < 1500.0));
        assert_eq!(channel.get_frames(1, 1)[0].direction, "tx");
    }

    #[test]
    fn demo_diagnostics_use_retained_frames_and_stay_frozen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("powertrain.dbc");
        std::fs::write(&path, include_str!("../../../demo/powertrain.dbc")).unwrap();
        let mut state = ManagerShared::new();
        seed_scene(&mut state, ParsedDbc::new(path.to_str().unwrap()).unwrap(), 1000).unwrap();
        let later = state.diagnostic_time(Instant::now() + Duration::from_secs(600));
        assert!(state.uds.tick(later).0.is_empty());
        let uds = serde_json::to_value(state.uds.snapshot()).unwrap();
        let reports = serde_json::to_value(state.j1939_snapshot()).unwrap();
        let messages = uds["history"].as_array().unwrap();
        assert_eq!(uds["targets"].as_array().unwrap().len(), 2);
        assert!(uds["targets"].as_array().unwrap().iter().all(|target| target["can_read"] == false));
        assert_eq!(messages.iter().filter(|m| m["direction"] == "request").count(), 20);
        assert_eq!(messages[0]["decoded"]["code"], 0x31);
        assert!(messages.iter().all(|m| m["pairing"] == "matched"));
        assert!(messages.iter().any(|m| m["result"] == "pending"));
        assert!(messages.iter().any(|m| m["decoded"]["data"].as_array().is_some_and(|data| data.len() == 17)));
        for message in messages {
            let sequences: Vec<u64> = serde_json::from_value(message["sequences"].clone()).unwrap();
            assert!(!sequences.is_empty());
            assert_eq!(state.uds_trace_frames(1, sequences.clone()).unwrap().len(), sequences.len());
            if sequences.len() > 1 {
                let row = state.channels[&1].frames.iter().find(|f| f.sequence == sequences.last().unwrap() + 1).unwrap();
                assert_eq!(row.reassembled, Some(Transport::IsoTp));
                assert_eq!(json!(row.data), message["payload"]);
                assert!(row.j1939.is_none());
            }
        }
        assert_eq!(reports[0]["can_request"], false);
        assert_eq!(reports[0]["ecus"][0]["stale"], false);
        assert_eq!(reports[0]["ecus"][0]["dm1"]["dtcs"][0]["spn"], 110);
        assert_eq!(reports[0]["ecus"][1]["dm1"]["dtcs"], json!([]));
        assert_eq!(reports[0]["ecus"][3]["stale"], true);
        let dm2 = &reports[0]["ecus"][0]["dm2"];
        assert!(state.j1939_trace_frame(1, dm2["sequence"].as_u64().unwrap()).is_some());
        assert!(state.pending_events.is_empty());
    }
}
