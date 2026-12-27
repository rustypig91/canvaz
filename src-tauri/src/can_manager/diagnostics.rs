use super::{ManagerShared, Protocol, StoredFrame};
use crate::can_communication::{FrameFormat, LiveChannel};
use crate::j1939;
use crate::uds::{TargetConfig, MAX_SOURCE_FRAMES};
use serde::Serialize;
use std::sync::{Arc, Mutex};
use std::time::Instant;

#[derive(Serialize)]
pub(crate) struct TraceSourceFrame {
    sequence: u64,
    timestamp_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    timestamp_sub_ms_us: Option<u16>,
    direction: &'static str,
    can_id: u32,
    is_extended: bool,
    format: FrameFormat,
    data: Vec<u8>,
}

impl From<&StoredFrame> for TraceSourceFrame {
    fn from(frame: &StoredFrame) -> Self {
        Self {
            sequence: frame.sequence,
            timestamp_ms: frame.timestamp_ms,
            timestamp_sub_ms_us: frame.metadata.timestamp_sub_ms_us,
            direction: frame.direction,
            can_id: frame.can_id,
            is_extended: frame.is_extended,
            format: frame.metadata.format,
            data: frame.data.clone(),
        }
    }
}

impl ManagerShared {
    // Keep report freshness and UDS retention at the end of the fixed demo trace.
    pub(super) fn diagnostic_time(&self, now: Instant) -> Instant {
        #[cfg(feature = "demo")]
        if let Some(end) = self.demo_time {
            return end;
        }
        now
    }

    pub(crate) fn j1939_snapshot(&self) -> Vec<j1939::ChannelSnapshot> {
        let now = self.diagnostic_time(Instant::now());
        self.channels.iter().filter(|(_, channel)| channel.protocol == Protocol::J1939)
            .map(|(&handle, channel)| channel.j1939.snapshot(handle, now)).collect()
    }

    pub(crate) fn j1939_request(&mut self, request: j1939::Request) -> Result<(), String> {
        let channel = self.channels.get_mut(&request.channel).filter(|channel| channel.protocol == Protocol::J1939)
            .ok_or("Select a J1939 channel.")?;
        channel.j1939.request(request, Instant::now())
    }

    pub(crate) fn stop_j1939(&mut self) {
        self.j1939_suspended = true;
        for channel in self.channels.values_mut() {
            channel.j1939.close(None, "Capture stopped");
        }
    }

    pub(crate) fn j1939_trace_frame(&self, channel: u32, sequence: u64) -> Option<TraceSourceFrame> {
        let channel = self.channels.get(&channel)?;
        let index = channel.frames.binary_search_by_key(&sequence, |frame| frame.sequence).ok()?;
        let frame = channel.frames.get(index)?;
        frame.j1939.as_ref()?;
        Some(frame.into())
    }

    pub(crate) fn save_uds_target(&mut self, id: Option<u32>, config: TargetConfig) -> Result<u32, String> {
        let channel = self.channels.get(&config.channel).ok_or("CAN channel is no longer configured")?;
        self.uds.save_target(id, config, channel.display_name().to_owned())
    }

    pub(crate) fn uds_trace_frames(&self, channel: u32, mut sequences: Vec<u64>) -> Result<Vec<TraceSourceFrame>, String> {
        if sequences.len() > MAX_SOURCE_FRAMES {
            return Err("Too many UDS source frame references".into());
        }
        let Some(channel) = self.channels.get(&channel) else { return Ok(Vec::new()) };
        sequences.sort_unstable();
        sequences.dedup();
        // Both deques are ordered by capture sequence and already maintained by Trace.
        Ok(sequences
            .into_iter()
            .filter_map(|sequence| {
                let frame = std::iter::once(&channel.frames)
                    .chain(channel.startup_frames.as_ref())
                    .find_map(|frames| {
                        let index = frames.binary_search_by_key(&sequence, |frame| frame.sequence).ok()?;
                        frames.get(index)
                    })?;
                (frame.reassembled.is_none()).then(|| frame.into())
            })
            .collect())
    }
}

pub(super) fn channel_opened(backend: String, shared: Arc<Mutex<ManagerShared>>) -> impl Fn(u8, LiveChannel) + Send + 'static {
    move |index, live| {
        let Ok(mut shared) = shared.lock() else { return };
        if let Some(&handle) = shared.index_to_handle.get(&(backend.clone(), index)) {
            let suspended = shared.j1939_suspended;
            if let Some(channel) = shared.channels.get_mut(&handle) {
                channel.stats.last_query = Some((Instant::now(), channel.stats.traffic));
                if !suspended && channel.protocol == Protocol::J1939 {
                    channel.j1939.open(live.clone());
                }
            }
            shared.isotp.open(handle, live.clone());
            shared.responses.open(handle, live.clone());
            shared.uds.open(handle, live);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::can_communication::{CanFrame, ChannelSettings, FrameBoundary, FrameMetadata};
    use crate::can_manager::{make_capture_callback, make_frame_callback, ChannelData, ChannelInfo, Protocol};
    use serde_json::{json, Value};
    use std::time::{Duration, Instant};

    fn capture(backend: &str, name: &str, index: u8) -> Arc<Mutex<ManagerShared>> {
        let mut shared = ManagerShared::new();
        let info = ChannelInfo {
            backend: backend.into(),
            name: name.into(),
            capabilities: None,
        };
        let mut channel = ChannelData::new(info);
        channel.protocol = Protocol::J1939;
        shared.channels.insert(1, channel);
        shared.index_to_handle.insert((backend.into(), index), 1);
        Arc::new(Mutex::new(shared))
    }

    fn enable(shared: &mut ManagerShared, format: &str, request: u32, response: u32, extended: bool) -> u32 {
        let config = serde_json::from_value(json!({
            "name": format, "channel": 1, "format": format, "request": {"id": request, "extended": extended},
            "response": {"id": response, "extended": extended}
        }))
        .unwrap();
        shared.save_uds_target(None, config).unwrap()
    }

    fn snapshot(shared: &Arc<Mutex<ManagerShared>>) -> Value {
        serde_json::to_value(shared.lock().unwrap().uds.snapshot()).unwrap()
    }

    #[test]
    fn trace_adds_one_row_per_completed_uds_transfer_and_preserves_wire_frames() {
        let shared = capture("mock", "can0", 0);
        let rx = make_frame_callback("mock".into(), shared.clone(), "rx");
        let live = LiveChannel::new(settings());
        channel_opened("mock".into(), shared.clone())(0, live.clone());
        let send = |id, data: &[u8]| rx(0, CanFrame {
            can_id: id, is_extended: false, data: data.to_vec(), metadata: Default::default(),
            timestamp_ms: Some(100), error: None,
        }, FrameBoundary { instance: live.instance, at: Instant::now(), diagnostic: None, send_started: None });
        let first = &[0x10, 9, 0x62, 0xf1, 0x90, 1, 2, 3];
        let last = &[0x21, 4, 5, 6, 0xcc, 0xcc, 0xcc, 0xcc];
        send(0x7e8, first);
        send(0x7e8, last);
        {
            let mut state = shared.lock().unwrap();
            assert_eq!(state.pending_events.len(), 2);
            enable(&mut state, "classical", 0x7e0, 0x7e8, false);
            enable(&mut state, "classical", 0x7e1, 0x7e8, false);
        }
        send(0x7e0, &[3, 0x22, 0xf1, 0x90]);
        send(0x7e8, first);
        send(0x7e0, &[0x30, 0, 0]);
        send(0x7e8, last);
        let mut state = shared.lock().unwrap();
        let rows = state.get_frames(Some(1), 100);
        assert_eq!(rows.len(), 7);
        assert_eq!(rows[5].data, last);
        assert_eq!(rows[6].data, [0x62, 0xf1, 0x90, 1, 2, 3, 4, 5, 6]);
        assert_eq!(rows[6].sequence, 7);
        assert_eq!(rows[6].can_id, 0x7e8);
        assert_eq!(rows[6].cycle_time_ms, None);
        assert_eq!(rows[6].dlc, 9);
        assert_eq!(state.channels[&1].stats.traffic.rx_frames, 6);
        assert_eq!(state.channels[&1].stats.traffic.rx_bytes, 2 * (first.len() + last.len()) as u64 + 4 + 3);
        assert_eq!(state.pending_events.len(), rows.len());
        assert_eq!(serde_json::to_value(&state.pending_events[6]).unwrap()["reassembled"], "isotp");
        assert_eq!(state.uds_trace_frames(1, vec![4, 5, 6, 7]).unwrap().len(), 3);
        let mut csv = Vec::new();
        super::super::recording::write_frame(&mut csv, "can0", &state.channels[&1].frames[6], 100).unwrap();
        assert!(String::from_utf8(csv).unwrap().contains(",1,isotp,"));
        state.uds.stop_capture();
        assert_eq!(state.get_frames(Some(1), 100).len(), 7);
    }

    #[test]
    fn maximum_fd_transfer_keeps_its_length_and_final_tx_timestamp_in_trace() {
        use crate::can_communication::TxConfirmation;
        use crate::isotp;
        let shared = capture("mock", "can0", 0);
        let live = LiveChannel::new(settings());
        channel_opened("mock".into(), shared.clone())(0, live.clone());
        let tx = make_capture_callback("mock".into(), shared.clone(), "tx");
        let id = 0x18da10f1;
        enable(&mut shared.lock().unwrap(), "fd", id, 0x18daf110, true);
        let boundary = FrameBoundary { instance: live.instance, at: Instant::now(), diagnostic: None, send_started: None };
        let frame = |data| CanFrame {
            can_id: id, is_extended: true, data, metadata: FrameMetadata::fd(true, false),
            timestamp_ms: Some(100), error: None,
        };
        let payload = vec![0x36; isotp::MAX_PAYLOAD];
        let (first, consumed) = isotp::initial_frame(64, &payload);
        tx(0, frame(first), boundary, None);
        let mut transfer = isotp::RequestTransfer::new(consumed, 64);
        transfer.resume(0, 0, boundary.at);
        loop {
            let mut data = transfer.consecutive(&payload);
            isotp::pad_frame(FrameFormat::Fd, &mut data, None);
            let raw = frame(data);
            if transfer.complete(&payload) {
                let (confirmation, confirm) = TxConfirmation::simulated(&raw);
                tx(0, raw, boundary, Some(confirmation));
                confirm(123_456);
                break;
            }
            tx(0, raw, boundary, None);
        }
        let state = ManagerShared::published_snapshot(&shared, None).unwrap();
        let rows = state.get_frames(Some(1), 2);
        assert_eq!(rows[1].reassembled, Some(crate::can_manager::Transport::IsoTp));
        assert_eq!(rows[1].direction, "tx");
        assert_eq!(rows[1].data, payload);
        assert_eq!(rows[1].dlc, 65_536);
        assert_eq!(state.pending_events.last().unwrap().dlc, 65_536);
        assert_eq!(rows[1].timestamp_ms, 123);
        assert_eq!(rows[1].metadata.timestamp_sub_ms_us, Some(456));
        assert_eq!(rows[1].metadata, rows[0].metadata);
        assert!(rows[1].j1939.is_none());
    }

    #[test]
    fn a_saved_uds_target_can_be_restored_on_an_unassigned_channel() {
        let shared = capture("none", "saved-channel-id", 0);
        let target = {
            let mut state = shared.lock().unwrap();
            state.index_to_handle.clear();
            enable(&mut state, "classical", 0x7e0, 0x7e8, false)
        };

        let state = snapshot(&shared);
        assert_eq!(state["targets"][0]["id"], target);
        assert_eq!(state["targets"][0]["channel_name"], "Unassigned");
        assert_eq!(state["targets"][0]["live"], false);
        assert_eq!(state["targets"][0]["can_read"], false);
    }

    fn settings() -> ChannelSettings {
        ChannelSettings {
            mode: FrameFormat::Fd,
            bitrate: 500_000,
            data_bitrate: Some(2_000_000),
            timing: Default::default(),
            listen_only: false,
        }
    }

    #[test]
    fn j1939_reports_follow_capture_channels_and_link_to_the_exact_trace_sequence() {
        let shared = capture("mock", "Powertrain", 0);
        {
            let mut state = shared.lock().unwrap();
            let mut second = ChannelData::new(ChannelInfo { backend: "mock".into(), name: "Chassis".into(), capabilities: None });
            second.protocol = Protocol::J1939;
            state.channels.insert(2, second);
            state.index_to_handle.insert(("mock".into(), 1), 2);
        }
        let opened = channel_opened("mock".into(), shared.clone());
        let rx = make_frame_callback("mock".into(), shared.clone(), "rx");
        let first = LiveChannel::new(settings());
        let second = LiveChannel::new(settings());
        opened(0, first.clone());
        opened(1, second.clone());
        let now = Instant::now();
        let send = |index, instance, id, data: &[u8], format, is_extended| {
            let frame = CanFrame {
                can_id: id, is_extended, data: data.to_vec(), metadata: FrameMetadata { format, ..Default::default() },
                timestamp_ms: Some(100), error: None,
            };
            rx(index, frame, FrameBoundary { at: now, instance, diagnostic: None, send_started: None });
        };
        let classical = FrameFormat::Classical;
        let fault = [4, 255, 110, 0, 3, 1, 255, 255];
        let empty = [0, 255, 0, 0, 0, 0, 255, 255];
        send(0, first.instance, 0x18FECA21, &fault, classical, true);
        send(1, second.instance, 0x18FECA21, &empty, classical, true);
        send(0, first.instance, 0x18FECA21, &empty, FrameFormat::Fd, true);
        send(0, first.instance, 0x18FECA21, &empty, classical, false);
        send(0, first.instance, 0x18FECA21, &empty[..4], classical, true);
        send(0, first.instance, 0x1CEBFF21, &[1, 0, 0, 0, 0, 0, 0, 0], classical, true);
        let json_at = || {
            let state = shared.lock().unwrap();
            let value = serde_json::to_value(state.j1939_snapshot()).unwrap();
            let mut channels = value.as_array().unwrap().clone();
            channels.sort_by_key(|channel| channel["handle"].as_u64());
            channels
        };
        let snapshot = json_at();
        assert_eq!(snapshot[0]["ecus"][0]["dm1"]["dtcs"][0]["spn"], 110);
        assert_eq!(snapshot[1]["ecus"][0]["dm1"]["dtcs"], json!([]));

        // BAM DM2 from the same ECU, observed without a local request.
        send(0, first.instance, 0x1CECFF21, &[32, 10, 0, 2, 255, 0xCB, 0xFE, 0], classical, true);
        send(0, first.instance, 0x1CEBFF21, &[1, 0, 255, 1, 0, 2, 1, 2], classical, true);
        send(0, first.instance, 0x1CEBFF21, &[2, 0, 2, 1, 255, 255, 255, 255], classical, true);
        let snapshot = json_at();
        let dm2 = &snapshot[0]["ecus"][0]["dm2"];
        assert_eq!(dm2["dtcs"].as_array().unwrap().len(), 2);
        let sequence = dm2["sequence"].as_u64().unwrap();
        // A directed DM1 sent to a different tester stays passive and updates
        // the ECU's active snapshot independently of its DM2.
        send(0, first.instance, 0x1CECF821, &[16, 10, 0, 2, 2, 0xCA, 0xFE, 0], classical, true);
        send(0, first.instance, 0x1CEC21F8, &[17, 2, 1, 255, 255, 0xCA, 0xFE, 0], classical, true);
        send(0, first.instance, 0x1CEBF821, &[1, 0, 255, 4, 0, 2, 1, 5], classical, true);
        send(0, first.instance, 0x1CEBF821, &[2, 0, 2, 1, 255, 255, 255, 255], classical, true);
        assert_eq!(json_at()[0]["ecus"][0]["dm1"]["dtcs"].as_array().unwrap().len(), 2);
        {
            let mut state = shared.lock().unwrap();
            assert_ne!(state.j1939_trace_frame(1, sequence - 1).unwrap().can_id, 0x1CFECB21);
            let source = state.j1939_trace_frame(1, sequence).unwrap();
            assert_eq!(source.can_id, 0x1CFECB21);
            assert_eq!(source.data.len(), 10);
            let monitor = &mut state.channels.get_mut(&1).unwrap().j1939;
            assert!(monitor.tick(now).is_empty());
            let aged = serde_json::to_value(monitor.snapshot(1, now + Duration::from_secs(5))).unwrap();
            assert_eq!(aged["ecus"][0]["stale"], true);
            state.stop_j1939();
        }
        send(0, first.instance, 0x18FECA21, &empty, classical, true);
        let snapshot = json_at();
        assert_eq!(snapshot[0]["live"], false);
        assert_eq!(snapshot[0]["ecus"][0]["dm1"]["dtcs"].as_array().unwrap().len(), 2);
        shared.lock().unwrap().j1939_suspended = false;
        let reopened = LiveChannel::new(settings());
        opened(0, reopened.clone());
        send(0, first.instance, 0x18FECA21, &fault, classical, true);
        assert_eq!(json_at()[0]["ecus"], json!([]));
        send(0, reopened.instance, 0x18FECA21, &empty, classical, true);
        let snapshot = json_at();
        assert_eq!(snapshot[0]["ecus"][0]["dm1"]["dtcs"], json!([]));
        assert_eq!(snapshot[0]["ecus"][0]["dm2"], Value::Null);
    }

    #[test]
    fn resolving_a_channel_to_another_backend_discards_its_old_read() {
        let shared = capture("old-backend", "CAN 1", 0);
        let mut state = shared.lock().unwrap();
        let target = enable(&mut state, "classical", 0x7e0, 0x7e8, false);
        let live = LiveChannel::new(settings());
        state.uds.open(1, live.clone());
        let read = state.uds.read(target, crate::uds::Read::Did { did: 0xf190 }).unwrap();
        let request = state.uds.take_dispatches().pop().unwrap();
        let sent_at = Instant::now();
        assert!(request.ticket.begin(sent_at));
        request.ticket.complete(sent_at, Ok(()));
        state.uds.frame(1, &request.frame, FrameBoundary {
            at: sent_at, instance: live.instance, diagnostic: Some(read), send_started: Some(sent_at),
        }, 1, 100, true);
        let reply = CanFrame {
            can_id: 0x7e8, is_extended: false, data: vec![4, 0x62, 0xf1, 0x90, 0x41],
            metadata: FrameMetadata::default(), timestamp_ms: None, error: None,
        };
        state.uds.frame(1, &reply, FrameBoundary {
            at: sent_at + Duration::from_millis(1), instance: live.instance, diagnostic: None, send_started: None,
        }, 2, 101, false);
        state.uds.stop_capture();
        state.uds.clear_live(true);

        let info = |backend: &str| ChannelInfo { backend: backend.into(), name: "CAN 1".into(), capabilities: None };
        state.register_channel_info(1, info("old-backend"));
        let before = serde_json::to_value(state.uds.snapshot()).unwrap();
        assert_eq!(before["settled_read_ids"], json!([read]));
        assert_eq!(before["reads"][0]["reply"], json!([0x62, 0xf1, 0x90, 0x41]));

        state.register_channel_info(1, info("new-backend"));
        state.uds.start_capture();
        state.uds.open(1, LiveChannel::new(settings()));
        let after = serde_json::to_value(state.uds.snapshot()).unwrap();
        assert_eq!(after["targets"][0]["id"], target);
        assert_eq!(after["targets"][0]["can_read"], true);
        assert_eq!(after["reads"], json!([]));
        assert_eq!(after["settled_read_ids"], json!([]));
        assert_eq!(after["history"], before["history"]);
    }

    #[test]
    fn closing_one_channel_keeps_another_channels_pending_timestamp() {
        use crate::can_communication::TxConfirmation;
        let shared = capture("mock", "First", 0);
        {
            let mut state = shared.lock().unwrap();
            state.register_channel_info(2, ChannelInfo { backend: "mock".into(), name: "Second".into(), capabilities: None });
            state.index_to_handle.insert(("mock".into(), 1), 2);
        }
        let tx = make_capture_callback("mock".into(), shared.clone(), "tx");
        let boundary = FrameBoundary { instance: 1, at: Instant::now(), diagnostic: None, send_started: None };
        let frame = CanFrame {
            can_id: 0x123, is_extended: false, data: vec![42], metadata: Default::default(),
            timestamp_ms: Some(100), error: None,
        };
        let (first, _) = TxConfirmation::simulated(&frame);
        let (second, confirm) = TxConfirmation::simulated(&frame);
        tx(0, frame.clone(), boundary, Some(first));
        tx(1, frame, boundary, Some(second));
        ManagerShared::finish_channel_captures(&shared, 1).unwrap();
        assert_eq!(shared.lock().unwrap().get_frames(Some(1), 1)[0].timestamp_ms, 100);
        confirm(103_123);
        let mut state = shared.lock().unwrap();
        state.publish_captures(Instant::now(), false);
        assert_eq!(state.get_frames(Some(2), 1)[0].timestamp_ms, 103);
    }

    #[test]
    fn diagnostic_and_export_snapshots_include_frames_awaiting_publication() {
        use crate::can_communication::TxConfirmation;
        let shared = capture("mock", "Test", 0);
        let tx = make_capture_callback("mock".into(), shared.clone(), "tx");
        let rx = make_frame_callback("mock".into(), shared.clone(), "rx");
        let boundary = FrameBoundary { instance: 1, at: Instant::now(), diagnostic: None, send_started: None };
        let frame = CanFrame {
            can_id: 0x18FECA21, is_extended: true, data: vec![0; 8], metadata: Default::default(),
            timestamp_ms: Some(100), error: None,
        };
        let (first, confirm) = TxConfirmation::simulated(&frame);
        tx(0, frame.clone(), boundary, Some(first));
        rx(0, frame.clone(), boundary);
        confirm(101_007);
        {
            let state = ManagerShared::published_snapshot(&shared, Some(2)).unwrap();
            let uds = state.uds_trace_frames(1, vec![1, 2]).unwrap();
            assert_eq!(uds.len(), 2);
            let j1939 = state.j1939_trace_frame(1, 1).unwrap();
            for source in [&uds[0], &j1939] {
                let row = serde_json::to_value(source).unwrap();
                assert_eq!(row["timestamp_ms"], 101);
                assert_eq!(row["timestamp_sub_ms_us"], 7);
            }
            assert!(state.j1939_trace_frame(1, 2).is_some());
        }
        let (last, _) = TxConfirmation::simulated(&frame);
        tx(0, frame, boundary, Some(last));
        let state = ManagerShared::published_snapshot(&shared, None).unwrap();
        assert_eq!(state.get_frames(Some(1), 10).len(), 3);
    }

    #[test]
    fn recording_boundary_keeps_the_timeout_for_an_unconfirmed_write() {
        use crate::can_communication::TxConfirmation;
        let shared = capture("mock", "Test", 0);
        let tx = make_capture_callback("mock".into(), shared.clone(), "tx");
        let boundary = FrameBoundary { instance: 1, at: Instant::now(), diagnostic: None, send_started: None };
        let mut frame = CanFrame {
            can_id: 0x123, is_extended: false, data: vec![42], metadata: Default::default(),
            timestamp_ms: Some(100), error: None,
        };
        let (confirmation, _) = TxConfirmation::simulated(&frame);
        tx(0, frame.clone(), boundary, Some(confirmation.clone()));
        let mut state = shared.lock().unwrap();
        let deadline = state.pending_captures.front().unwrap().deadline();
        state.publish_captures(boundary.at, true);
        assert!(!confirmation.resolve(&mut frame, false));
        assert_eq!(state.get_frames(Some(1), 10)[0].timestamp_ms, 100);
        state.publish_captures(deadline, false);
        assert!(confirmation.resolve(&mut frame, false));
        assert_eq!(state.pending_events.len(), 1);
    }

    #[test]
    fn delayed_tx_confirmation_preserves_capture_order_recording_and_stop_boundaries() {
        use crate::can_communication::TxConfirmation;
        let shared = capture("mock", "Test", 0);
        let tx = make_capture_callback("mock".into(), shared.clone(), "tx");
        let rx = make_frame_callback("mock".into(), shared.clone(), "rx");
        let boundary = FrameBoundary { instance: 1, at: Instant::now(), diagnostic: None, send_started: None };
        let frame = CanFrame {
            can_id: 0x123, is_extended: false, data: vec![42], metadata: Default::default(),
            timestamp_ms: Some(100), error: None,
        };
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("async.csv");
        shared.lock().unwrap().recorder.start(path.to_string_lossy().into_owned(), 100).unwrap();
        let (first, confirm_first) = TxConfirmation::simulated(&frame);
        let (second, confirm_second) = TxConfirmation::simulated(&frame);
        tx(0, frame.clone(), boundary, Some(first));
        tx(0, frame.clone(), boundary, Some(second));
        confirm_second(105_999);
        rx(0, CanFrame { timestamp_ms: Some(106), ..frame.clone() }, boundary);
        assert!(shared.lock().unwrap().pending_events.is_empty());
        confirm_first(102_007);
        {
            let mut state = shared.lock().unwrap();
            state.publish_captures(Instant::now(), false);
            assert_eq!(state.pending_events.iter().map(|e| (e.sequence, e.timestamp_ms)).collect::<Vec<_>>(),
                [(1, 102), (2, 105), (3, 106)]);
            let history = state.get_frames(Some(1), 10);
            assert_eq!(history[0].metadata.timestamp_sub_ms_us, Some(7));
            assert_eq!(history[1].metadata.timestamp_sub_ms_us, Some(999));
            // 105.999 ms - 102.007 ms, including the confirmation's microseconds.
            assert_eq!(history[1].cycle_time_ms, Some(3.992));
            assert_eq!(state.pending_events[1].cycle_time_ms, Some(3.992));
        }
        let (last, late) = TxConfirmation::simulated(&frame);
        tx(0, frame.clone(), boundary, Some(last));
        {
            let mut state = shared.lock().unwrap();
            state.publish_captures(Instant::now(), true);
            assert_eq!(state.recorder.stop().frames, 4);
            assert_eq!(state.get_frames(Some(1), 10)[3].timestamp_ms, 100);
            assert!(state.pending_captures.is_empty());
            state.channels.get_mut(&1).unwrap().begin_capture();
        }
        late(999_999);
        rx(0, frame, FrameBoundary { instance: 2, ..boundary });
        let mut state = shared.lock().unwrap();
        state.channels.get_mut(&1).unwrap().finish_capture(Instant::now(), Duration::from_secs(1));
        let rows = state.get_frames(Some(1), 10);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].sequence, 5);
        assert_eq!(std::fs::read_to_string(path).unwrap().lines().skip(1)
            .map(|line| line.split(',').next().unwrap()).collect::<Vec<_>>(), ["102", "105", "106", "100"]);
    }

    #[test]
    fn standalone_iso_tp_uses_trace_and_cancels_on_capture_stop() {
        for (format, name, first_capacity) in [(FrameFormat::Classical, "classical", 6), (FrameFormat::Fd, "fd", 62)] {
            let shared = capture("mock", "Mixed CAN", 0);
            let opened = channel_opened("mock".into(), shared.clone());
            let tx = make_capture_callback("mock".into(), shared.clone(), "tx");
            let rx = make_frame_callback("mock".into(), shared.clone(), "rx");
            let live = LiveChannel::new(settings());
            opened(0, live.clone());
            let payload = vec![0x22; first_capacity + 2];
            let request = |payload: &[u8]| serde_json::from_value(json!({
                "channel": 1, "tx": {"id": 0x7e0, "extended": false}, "rx": {"id": 0x7e8, "extended": false},
                "format": name, "brs": false, "padding": 0xcc, "timeout_ms": 15000, "payload": payload
            })).unwrap();
            let start = || shared.lock().unwrap().isotp.send(request(&payload)).unwrap();
            let dispatch = || shared.lock().unwrap().advance_isotp(Instant::now());
            let status = |id| serde_json::to_value(shared.lock().unwrap().isotp.result(1, id)).unwrap()["status"].clone();
            let write = |frame: crate::isotp::Dispatch, confirmation| {
                let at = frame.live.begin_diagnostic(&frame.ticket).unwrap();
                frame.ticket.complete(at, Ok(()));
                // The dispatcher may see the successful write before Trace does.
                assert!(dispatch().is_empty());
                tx(0, frame.frame, FrameBoundary {
                    instance: frame.ticket.instance, at, diagnostic: Some(frame.ticket.transaction), send_started: Some(at),
                }, confirmation);
                frame.live.end_diagnostic();
            };
            let send = |frame| write(frame, None);
            let flow = |instance, can_id| rx(0, CanFrame {
                can_id, is_extended: false, data: vec![0x30, 0, 0],
                metadata: FrameMetadata { format, ..Default::default() }, timestamp_ms: None, error: None,
            }, FrameBoundary { instance, at: Instant::now(), diagnostic: None, send_started: None });

            let id = start();
            let first = dispatch().pop().unwrap();
            assert_eq!(first.frame.metadata.format, format);
            assert_eq!(first.frame.data, [&[0x10, payload.len() as u8], &payload[..first_capacity]].concat());
            // Withhold the first timestamp until after flow control and the
            // next send. Protocol progress must not depend on Trace publication.
            let (pending, _) = crate::can_communication::TxConfirmation::simulated(&first.frame);
            write(first, Some(pending));
            assert_eq!(status(id), "waiting_flow_control");
            flow(live.instance, 0x7e9);
            assert!(dispatch().is_empty());
            flow(live.instance, 0x7e8);
            let last = dispatch().pop().unwrap();
            assert_eq!(last.frame.data, [0x21, 0x22, 0x22, 0xcc, 0xcc, 0xcc, 0xcc, 0xcc]);
            send(last);
            assert_eq!(status(id), "sent");
            {
                let mut state = shared.lock().unwrap();
                assert!(state.pending_events.is_empty());
                let deadline = state.pending_captures.front().unwrap().deadline();
                state.publish_captures(deadline, false);
            }
            assert_eq!(shared.lock().unwrap().get_frames(Some(1), 10).len(), 4);

            // Standalone traffic stays out of UDS history even for a configured pair.
            enable(&mut shared.lock().unwrap(), name, 0x7e0, 0x7e8, false);
            let cancelled = start();
            send(dispatch().pop().unwrap());
            assert_eq!(status(cancelled), "waiting_flow_control");
            {
                let mut shared = shared.lock().unwrap();
                shared.isotp.stop_capture();
                shared.uds.stop_capture();
            }
            assert_eq!(status(cancelled), "cancelled");
            assert!(shared.lock().unwrap().get_frames(Some(1), 10).iter().all(|row| row.reassembled.is_none()));
            assert!(shared.lock().unwrap().isotp.send(request(&payload)).is_err());
            {
                let mut shared = shared.lock().unwrap();
                shared.isotp.start_capture();
                shared.uds.start_capture();
            }
            let reopened = LiveChannel::new(settings());
            opened(0, reopened.clone());
            let resumed = start();
            send(dispatch().pop().unwrap());
            flow(live.instance, 0x7e8);
            assert!(dispatch().is_empty());
            flow(reopened.instance, 0x7e8);
            send(dispatch().pop().unwrap());
            assert_eq!(status(resumed), "sent");
            {
                let state = shared.lock().unwrap();
                let rows = state.get_frames(Some(1), 10);
                let transfers = rows.iter().filter(|row| row.reassembled.is_some()).collect::<Vec<_>>();
                assert_eq!(transfers.len(), 1);
                let transfer = transfers[0];
                assert_eq!(transfer.reassembled, Some(crate::can_manager::Transport::IsoTp));
                assert_eq!(transfer.direction, "tx");
                assert_eq!(transfer.can_id, 0x7e0);
                assert_eq!(transfer.metadata.format, format);
                assert_eq!(transfer.data, payload);
                assert_eq!(rows[rows.len() - 2].data[0], 0x21);
                assert_eq!(transfer.sequence, rows[rows.len() - 2].sequence + 1);
            }

            let single = shared.lock().unwrap().isotp.send(request(&[0x22])).unwrap();
            assert_eq!(status(resumed), "sent");
            let frame = dispatch().pop().unwrap();
            assert_eq!(frame.frame.data, [1, 0x22, 0xcc, 0xcc, 0xcc, 0xcc, 0xcc, 0xcc]);
            send(frame);
            assert_eq!(status(single), "sent");
            assert_eq!(shared.lock().unwrap().get_frames(Some(1), 10).iter().filter(|row| row.reassembled.is_some()).count(), 1);
            assert_eq!(snapshot(&shared)["history"], json!([]));
        }
    }

    #[test]
    fn monitoring_mixed_traffic_preserves_recording_and_trace_identity() {
        let dir = tempfile::tempdir().unwrap();
        for enabled in [false, true] {
            let path = dir.path().join(if enabled { "with-uds.csv" } else { "baseline.csv" });
            let shared = capture("mock", "Mixed CAN", 0);
            let live = LiveChannel::new(settings());
            channel_opened("mock".into(), shared.clone())(0, live.clone());
            {
                let mut shared = shared.lock().unwrap();
                if enabled {
                    enable(&mut shared, "classical", 0x7e0, 0x7e8, false);
                }
                shared.recorder.start(path.to_string_lossy().into_owned(), 100).unwrap();
            }
            let receive = make_frame_callback("mock".into(), shared.clone(), "rx");
            let input = |id, extended, format, bytes: &[u8]| {
                receive(
                    0,
                    CanFrame {
                        metadata: FrameMetadata {
                            format,
                            ..Default::default()
                        },
                        can_id: id,
                        is_extended: extended,
                        data: bytes.to_vec(),
                        timestamp_ms: Some(100),
                        error: None,
                    },
                    FrameBoundary {
                        instance: live.instance,
                        at: Instant::now(),
                        diagnostic: None,
                        send_started: None,
                    },
                )
            };

            input(0x7e0, false, FrameFormat::Classical, &[3, 0x22, 0xf1, 0x90]);
            input(0x7e8, false, FrameFormat::Classical, &[4, 0x62, 0xf1, 0x90, 0x41]);
            input(0x7e8, false, FrameFormat::Classical, &[4, 0x62, 0xf1, 0x90, 0x42]);
            input(0x18ecff01, true, FrameFormat::Classical, &[0x20, 9, 0, 2, 0xff, 0x04, 0xf0, 0]);
            input(0x18ebff01, true, FrameFormat::Classical, &[1, 1, 2, 3, 4, 5, 6, 7]);
            input(0x18ebff01, true, FrameFormat::Classical, &[2, 8, 9, 0xff, 0xff, 0xff, 0xff, 0xff]);
            for frame in 0..4000 {
                input(0x123, false, FrameFormat::Fd, &[frame as u8; 12]);
            }
            let history = snapshot(&shared);
            if enabled {
                assert_eq!(history["history"].as_array().unwrap().len(), 3);
                assert_eq!(history["history"][1]["sequences"], json!([2]));
            }
            let mut shared = shared.lock().unwrap();
            assert!(shared.uds.tick(Instant::now()).0.is_empty());
            let exact = shared.uds_trace_frames(1, vec![3, 2, 7, 2, 99999]).unwrap();
            assert_eq!(exact.iter().map(|frame| frame.sequence).collect::<Vec<_>>(), [2, 3]);
            assert_eq!(exact[0].data[4], 0x41);
            assert_eq!(shared.get_frames(None, 5000).len(), 4007);
            // Stopping capture leaves retained frames available for inspection.
            shared.uds.stop_capture();
            let captured_at = Instant::now() - Duration::from_secs(2);
            let channel = shared.channels.get_mut(&1).unwrap();
            channel.frames[0].captured_at = captured_at;
            channel.frames[1].captured_at = captured_at;
            shared.window_ms = 1_000;
            assert!(shared.get_frames(Some(1), 5000).iter().any(|frame| frame.sequence == 2));
            assert_eq!(shared.uds_trace_frames(1, vec![2]).unwrap().len(), 1);
            let channel = shared.channels.get_mut(&1).unwrap();
            ChannelData::evict_expired(&mut channel.frames, Instant::now(), Duration::from_secs(1));
            assert!(shared.uds_trace_frames(1, vec![2]).unwrap().is_empty());
            let recording = shared.recorder.stop();
            assert_eq!(recording.frames, 4007);
            assert!(recording.error.is_none());
        }
        assert_eq!(
            std::fs::read(dir.path().join("with-uds.csv")).unwrap(),
            std::fs::read(dir.path().join("baseline.csv")).unwrap()
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires a configured vcan interface with MTU of at least 72"]
    fn uds_vcan_passive_and_active_round_trip() {
        use crate::can_communication::{lock_vcan_test_bus, Can, SocketCanBackend};
        use crate::uds::Read;
        use socketcan::embedded_can::{ExtendedId, Id, StandardId};
        use socketcan::{CanDataFrame, CanFdFrame, CanFdSocket, CanRemoteFrame, CanSocket, EmbeddedFrame, Frame, Socket};

        fn tx(socket: &CanSocket, id: u16, bytes: &[u8]) {
            let frame = CanDataFrame::new(Id::from(StandardId::new(id).unwrap()), bytes).unwrap();
            socket.write_frame(&frame).unwrap();
        }

        fn tx_fd(socket: &CanFdSocket, id: u32, bytes: &[u8]) {
            let frame = CanFdFrame::new(Id::from(ExtendedId::new(id).unwrap()), bytes).unwrap();
            socket.write_frame(&frame).unwrap();
        }

        fn wait(shared: &Arc<Mutex<ManagerShared>>, ready: impl Fn(&Value) -> bool) {
            let until = Instant::now() + Duration::from_secs(2);
            loop {
                let dispatches = shared.lock().unwrap().uds.tick(Instant::now()).0;
                dispatches.into_iter().for_each(|dispatch| dispatch.enqueue());
                let view = snapshot(shared);
                if ready(&view) {
                    return;
                }
                assert!(Instant::now() < until, "UDS did not reach expected state: {view}");
                std::thread::sleep(Duration::from_millis(2));
            }
        }

        let _bus = lock_vcan_test_bus();
        let name = std::env::var("CANVAZ_TEST_VCAN").expect("set CANVAZ_TEST_VCAN to the virtual interface name");
        let backend_name = "socketcan";
        let mut backend = SocketCanBackend::default();
        use crate::can_communication::CanBackend;
        backend.register_channel(&name).unwrap();
        let index = backend.channel_index(&name).unwrap();
        let shared = capture(backend_name, &name, index);
        let dir = tempfile::tempdir().unwrap();
        let record = dir.path().join("diagnostics.csv");
        shared
            .lock()
            .unwrap()
            .recorder
            .start(record.to_string_lossy().into_owned(), super::super::now_ms())
            .unwrap();

        let mut can = Can::new(
            backend,
            make_frame_callback(backend_name.into(), shared.clone(), "rx"),
            make_capture_callback(backend_name.into(), shared.clone(), "tx"),
            |_, error, _, _| panic!("Unexpected SocketCAN error: {error}"),
            |_, _| {},
            channel_opened(backend_name.into(), shared.clone()),
        );
        can.open(index, settings(), None).unwrap();
        let target = enable(&mut shared.lock().unwrap(), "classical", 0x7e0, 0x7e8, false);
        let fd_request = 0x18da10f1;
        let fd_response = 0x18daf110;
        enable(&mut shared.lock().unwrap(), "fd", fd_request, fd_response, true);
        let tester = CanSocket::open(&name).unwrap();
        let ecu = CanSocket::open(&name).unwrap();
        let fd_tester = CanFdSocket::open(&name).unwrap();
        let fd_ecu = CanFdSocket::open(&name).unwrap();
        let observer = CanFdSocket::open(&name).unwrap();

        tx(&tester, 0x7e0, &[3, 0x22, 0xf1, 0x90]);
        tx(&tester, 0x123, &[1, 2, 3]);
        let remote = CanRemoteFrame::new_remote(StandardId::new(0x7e8).unwrap(), 8).unwrap();
        tester.write_frame(&remote).unwrap();
        tx(&ecu, 0x7e8, &[4, 0x62, 0xf1, 0x90, 0x41]);
        tx_fd(
            &fd_tester,
            fd_request,
            &[0, 9, 0x22, 0xf1, 0x90, 0xf1, 0x91, 0xf1, 0x92, 0xf1, 0x93, 0xcc],
        );
        tx_fd(&fd_ecu, fd_response, &[0x10, 15, 0x62, 0xf1, 0x90, 1, 2, 3, 4, 5, 6, 7]);
        tx_fd(&fd_tester, fd_request, &[0x30, 0, 0]);
        tx_fd(&fd_ecu, fd_response, &[0x21, 8, 9, 10, 11, 12]);
        wait(&shared, |view| {
            view["history"][0]["pairing"] == "matched"
                && view["history"][0]["service_sid"] == 0x22
                && view["history"].as_array().unwrap().len() == 4
        });
        for id in [0x7e0, 0x123, 0x7e8, 0x7e8, fd_request, fd_response, fd_request, fd_response] {
            assert_eq!(observer.read_frame_timeout(Duration::from_secs(1)).unwrap().raw_id(), id);
        }
        assert!(observer.read_frame_timeout(Duration::from_millis(40)).is_err());
        let ecu = CanSocket::open(&name).unwrap();

        shared.lock().unwrap().uds.read(target, Read::Did { did: 0xf190 }).unwrap();
        wait(&shared, |view| view["reads"][0]["status"] == "waiting");
        let request = ecu.read_frame_timeout(Duration::from_secs(1)).unwrap();
        assert_eq!(request.raw_id(), 0x7e0);
        assert_eq!(request.data(), [3, 0x22, 0xf1, 0x90]);
        tx(&ecu, 0x7e8, &[0x10, 10, 0x62, 0xf1, 0x90, 0x41, 0x42, 0x43]);
        wait(&shared, |view| view["reads"][0]["status"] == "receiving");
        let flow = ecu.read_frame_timeout(Duration::from_secs(1)).unwrap();
        assert_eq!(flow.raw_id(), 0x7e0);
        assert_eq!(flow.data(), [0x30, 0, 0]);
        tx(&ecu, 0x7e8, &[0x21, 0x44, 0x45, 0x46, 0x47]);
        wait(&shared, |view| view["reads"][0]["status"] == "positive");
        can.close(index).unwrap();
        let view = snapshot(&shared);
        assert_eq!(
            view["reads"][0]["reply"],
            json!([0x62, 0xf1, 0x90, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47])
        );
        let mut sources = view["history"][0]["sequences"]
            .as_array()
            .unwrap()
            .iter()
            .map(|sequence| sequence.as_u64().unwrap())
            .collect::<Vec<_>>();
        sources.sort_unstable();
        assert_eq!(sources, [10, 11, 12]);
        let mut state = shared.lock().unwrap();
        let raw_trace = state.get_frames(None, 100);
        assert_eq!(raw_trace.len(), 13);
        assert_eq!(raw_trace.iter().filter(|frame| frame.reassembled == Some(crate::can_manager::Transport::IsoTp)).count(), 2);
        assert_eq!(raw_trace.iter().filter(|frame| frame.direction == "tx").count(), 2);
        assert_eq!(state.uds_trace_frames(1, sources).unwrap().len(), 3);
        assert_eq!(state.recorder.stop().frames, 13);
        let csv = std::fs::read_to_string(record).unwrap();
        assert_eq!(csv.lines().filter(|row| row.contains(",7E0,tx,")).count(), 2);
        assert!(csv.contains(",7E0,tx,4,\"03 22 F1 90\""));
        assert!(csv.contains(",7E0,tx,3,\"30 00 00\""));
    }
}
