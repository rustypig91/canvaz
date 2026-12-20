use std::collections::{BinaryHeap, HashSet};

use serde::{Deserialize, Serialize};

use super::{FrameFormat, FrameInfo, ManagerShared, StoredFrame, Transport};

const SCAN_LIMIT: usize = 16_384;
const PAGE_LIMIT: usize = 1_024;

#[derive(Deserialize)]
pub(crate) struct TraceHistoryQuery {
    first_sequence: u64,
    before_sequence: Option<u64>,
    limit: usize,
    filter: TraceHistoryFilter,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct TraceHistoryFilter {
    channels: Option<HashSet<u32>>,
    can_ids: Option<HashSet<u32>>,
    can_id_mask: Option<(u32, u32)>,
    msg_names: Option<HashSet<String>>,
    dir: Option<HashSet<String>>,
    formats: Option<HashSet<String>>,
    uds: Option<UdsFrameFilter>,
    pgns: Option<HashSet<i64>>,
    prios: Option<HashSet<i64>>,
    sas: Option<HashSet<i64>>,
    das: Option<HashSet<i64>>,
    broadcast: Option<bool>,
    dlc_min: Option<f64>,
    dlc_max: Option<f64>,
    cycle_min: Option<f64>,
    cycle_max: Option<f64>,
    data: Vec<(usize, u8)>,
}

#[derive(Deserialize)]
struct UdsFrameFilter {
    // ISO-TP PCI high nibble (0–3), or -1 for an unlabeled frame.
    types: HashSet<i8>,
    // Omitted for all frames. An empty set means no UDS targets are configured.
    endpoints: Option<HashSet<(u32, FrameFormat, u32, bool)>>,
}

impl UdsFrameFilter {
    fn matches(&self, handle: u32, frame: &StoredFrame) -> bool {
        let endpoint = (handle, frame.metadata.format, frame.can_id, frame.is_extended);
        let in_scope = self.endpoints.as_ref().is_none_or(|targets| targets.contains(&endpoint));
        let kind = match frame.data.first() {
            Some(&pci) if in_scope && frame.reassembled.is_none() && frame.direction != "err" && pci < 0x40 => (pci >> 4) as i8,
            _ => -1,
        };
        self.types.contains(&kind)
    }
}

impl TraceHistoryFilter {
    fn matches(&self, handle: u32, frame: &StoredFrame) -> bool {
        let j1939 = frame.j1939;
        let dlc = frame.data.len() as f64;
        self.channels.as_ref().is_none_or(|values| values.contains(&handle))
            && self.can_ids.as_ref().is_none_or(|values| values.contains(&frame.can_id))
            && self
                .can_id_mask
                .is_none_or(|(id, mask)| frame.direction != "err" && (frame.can_id & mask) == (id & mask))
            && self
                .msg_names
                .as_ref()
                .is_none_or(|values| values.contains(frame.message_name.as_deref().unwrap_or("")))
            && self.dir.as_ref().is_none_or(|values| values.contains(frame.direction))
            && self.formats.as_ref().is_none_or(|values| values.contains(trace_format(frame)))
            && self.uds.as_ref().is_none_or(|uds| uds.matches(handle, frame))
            && self
                .pgns
                .as_ref()
                .is_none_or(|values| values.contains(&j1939.map_or(-1, |info| i64::from(info.pgn))))
            && self
                .prios
                .as_ref()
                .is_none_or(|values| values.contains(&j1939.map_or(-1, |info| i64::from(info.priority))))
            && self
                .sas
                .as_ref()
                .is_none_or(|values| values.contains(&j1939.map_or(-1, |info| i64::from(info.sa))))
            && self
                .das
                .as_ref()
                .is_none_or(|values| values.contains(&j1939.map_or(-1, |info| i64::from(info.da))))
            && self
                .broadcast
                .is_none_or(|expected| j1939.is_some_and(|info| (((info.pgn >> 8) & 0xFF) >= 240) == expected))
            && self.dlc_min.is_none_or(|min| dlc >= min)
            && self.dlc_max.is_none_or(|max| dlc <= max)
            && self
                .cycle_min
                .is_none_or(|min| frame.cycle_time_ms.is_some_and(|cycle| cycle >= min))
            && self
                .cycle_max
                .is_none_or(|max| frame.cycle_time_ms.is_some_and(|cycle| cycle <= max))
            && self.data.iter().all(|&(index, value)| frame.data.get(index) == Some(&value))
    }

    fn matches_nothing(&self) -> bool {
        self.channels.as_ref().is_some_and(HashSet::is_empty)
            || self.can_ids.as_ref().is_some_and(HashSet::is_empty)
            || self.msg_names.as_ref().is_some_and(HashSet::is_empty)
            || self.dir.as_ref().is_some_and(HashSet::is_empty)
            || self.formats.as_ref().is_some_and(HashSet::is_empty)
            || self.uds.as_ref().is_some_and(|uds| uds.types.is_empty())
            || [&self.pgns, &self.prios, &self.sas, &self.das]
                .into_iter()
                .any(|values| values.as_ref().is_some_and(HashSet::is_empty))
    }
}

fn trace_format(frame: &StoredFrame) -> &'static str {
    if let Some(transport) = frame.reassembled {
        match transport {
            Transport::J1939 => "J1939 TP",
            Transport::IsoTp => "ISO-TP",
        }
    } else if frame.direction == "err" {
        "Error"
    } else {
        match (frame.metadata.format, frame.metadata.brs, frame.metadata.esi) {
            (FrameFormat::Classical, _, _) => "Classical CAN",
            (FrameFormat::Fd, false, false) => "FD",
            (FrameFormat::Fd, true, false) => "FD · BRS",
            (FrameFormat::Fd, false, true) => "FD · ESI",
            (FrameFormat::Fd, true, true) => "FD · BRS · ESI",
        }
    }
}

#[derive(Serialize)]
pub(crate) struct TraceHistoryPage {
    frames: Vec<FrameInfo>,
    latest_sequence: Option<u64>,
    next_before_sequence: Option<u64>,
}

impl ManagerShared {
    pub(crate) fn trace_history_page(&self, query: TraceHistoryQuery) -> TraceHistoryPage {
        // Walk each channel backward in global capture order. The cursor is
        // a sequence so it stays valid as new frames arrive or old ones expire.
        let mut pending = BinaryHeap::new();
        for (&handle, channel) in &self.channels {
            let end = query.before_sequence.map_or(channel.frames.len(), |before| {
                channel.frames.partition_point(|frame| frame.sequence < before)
            });
            if let Some(index) = end.checked_sub(1) {
                let sequence = channel.frames[index].sequence;
                if sequence >= query.first_sequence {
                    pending.push((sequence, handle, index));
                }
            }
        }
        let mut page = TraceHistoryPage {
            frames: Vec::new(),
            latest_sequence: pending.peek().map(|&(sequence, _, _)| sequence),
            next_before_sequence: None,
        };
        let limit = query.limit.min(PAGE_LIMIT);
        if limit == 0 || query.filter.matches_nothing() {
            return page;
        }
        for _ in 0..SCAN_LIMIT {
            let Some((sequence, handle, index)) = pending.pop() else { break };
            let channel = &self.channels[&handle];
            if let Some(previous) = index.checked_sub(1) {
                let previous_sequence = channel.frames[previous].sequence;
                if previous_sequence >= query.first_sequence {
                    pending.push((previous_sequence, handle, previous));
                }
            }
            if query.filter.matches(handle, &channel.frames[index]) {
                page.frames.push(channel.frames[index].to_frame_info(handle));
            }
            page.next_before_sequence = pending.peek().map(|_| sequence);
            if page.frames.len() == limit {
                break;
            }
        }
        page
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;
    use crate::can_communication::FrameMetadata;
    use crate::can_manager::{ChannelData, ChannelInfo};
    use serde_json::json;

    fn frame(sequence: u64, can_id: u32) -> StoredFrame {
        StoredFrame {
            sequence,
            captured_at: Instant::now(),
            metadata: FrameMetadata::fd(true, false),
            can_id,
            is_extended: false,
            data: vec![0xAA, 0xBB],
            timestamp_ms: 100,
            cycle_time_ms: Some(5.5),
            direction: "rx",
            message_name: Some("Status".into()),
            j1939: None,
            reassembled: None,
            error: None,
            dbc_msg_id: Some(can_id),
            dbc_revision: None,
            signals: Vec::new(),
        }
    }

    #[test]
    fn sparse_matches_page_across_channels_and_respect_capture_boundaries() {
        let mut capture = ManagerShared::new();
        let end = SCAN_LIMIT as u64 + 9;
        for handle in 1..=2 {
            let mut channel = ChannelData::new(ChannelInfo {
                name: format!("can{handle}"),
                backend: "test".into(),
                capabilities: None,
            });
            for sequence in (handle as u64..=end).step_by(2) {
                channel
                    .frames
                    .push_back(frame(sequence, if sequence <= 8 || sequence == end { 7 } else { 42 }));
            }
            capture.channels.insert(handle, channel);
        }
        let query = |before_sequence| TraceHistoryQuery {
            first_sequence: 4,
            before_sequence,
            limit: 3,
            filter: TraceHistoryFilter {
                can_ids: Some(HashSet::from([7])),
                ..Default::default()
            },
        };
        let first = capture.trace_history_page(query(Some(end)));
        assert!(first.frames.is_empty());
        assert_eq!(first.latest_sequence, Some(end - 1));
        assert_eq!(first.next_before_sequence, Some(9));
        let second = capture.trace_history_page(query(first.next_before_sequence));
        assert_eq!(second.frames.iter().map(|f| f.sequence).collect::<Vec<_>>(), [8, 7, 6]);
        let last = capture.trace_history_page(query(second.next_before_sequence));
        assert_eq!(last.frames.iter().map(|f| f.sequence).collect::<Vec<_>>(), [5, 4]);
        assert_eq!(last.next_before_sequence, None);
    }

    #[test]
    fn uds_type_matches_only_selected_endpoints_unless_scope_is_all_frames() {
        let filter = |uds| serde_json::from_value::<TraceHistoryFilter>(json!({ "uds": uds })).unwrap();
        let targets = filter(json!({ "types": [2], "endpoints": [[1, "fd", 7, false]] }));
        let all = filter(json!({ "types": [2] }));
        let unlabeled = filter(json!({ "types": [-1] }));
        let mut candidate = frame(1, 7);
        candidate.data[0] = 0x2F;
        assert!(targets.matches(1, &candidate));
        assert!(!targets.matches(2, &candidate));
        assert!(all.matches(2, &candidate));
        assert!(!filter(json!({ "types": [2], "endpoints": [] })).matches(1, &candidate));
        assert!(filter(json!({ "types": [-1], "endpoints": [] })).matches(1, &candidate));
        assert!(filter(json!({ "types": [] })).matches_nothing());
        candidate.is_extended = true;
        assert!(!targets.matches(1, &candidate));
        assert!(all.matches(1, &candidate));
        candidate.is_extended = false;
        candidate.metadata.format = FrameFormat::Classical;
        assert!(!targets.matches(1, &candidate));
        candidate.reassembled = Some(Transport::J1939);
        assert!(unlabeled.matches(1, &candidate));
        let isotp: TraceHistoryFilter = serde_json::from_value(json!({"formats": ["ISO-TP"]})).unwrap();
        assert!(!isotp.matches(1, &candidate));
        candidate.reassembled = Some(Transport::IsoTp);
        assert!(isotp.matches(1, &candidate));
        assert!(unlabeled.matches(1, &candidate));
        assert!(!all.matches(1, &candidate));
        candidate.reassembled = None;
        assert!(!isotp.matches(1, &candidate));
        candidate.direction = "err";
        assert!(unlabeled.matches(1, &candidate));
        candidate.direction = "rx";
        candidate.data[0] = 0x40;
        assert!(unlabeled.matches(1, &candidate));
        candidate.data.clear();
        assert!(unlabeled.matches(1, &candidate));
    }

    #[test]
    fn masked_ids_match_the_same_bits_as_live_trace() {
        let filter: TraceHistoryFilter = serde_json::from_value(json!({
            "can_id_mask": [0x18ff00ab, 0x1fff0000],
            "can_ids": [0x18ff1234, 0x18fe1234]
        }))
        .unwrap();
        assert!(filter.matches(1, &frame(1, 0x18ff1234)));
        assert!(!filter.matches(1, &frame(1, 0x18fe1234)));
        assert!(!filter.matches(1, &frame(1, 0x18ff5678)));
        let any: TraceHistoryFilter = serde_json::from_value(json!({"can_id_mask": [1, 0]})).unwrap();
        assert!(any.matches(1, &frame(1, 0)));
        let mut error = frame(1, 0);
        error.direction = "err";
        assert!(!any.matches(1, &error));
    }

    #[test]
    fn retained_filter_uses_frame_format_names_ranges_and_byte_positions() {
        let filter: TraceHistoryFilter = serde_json::from_value(json!({
            "channels": [1], "formats": ["FD · BRS"], "msg_names": ["Status"],
            "pgns": [-1], "dir": ["rx"], "dlc_min": 1.5, "dlc_max": 2.0,
            "cycle_min": 5.0, "cycle_max": 5.5, "data": [[1, 0xBB]]
        }))
        .unwrap();
        let mut candidate = frame(1, 7);
        assert!(filter.matches(1, &candidate));
        assert!(!filter.matches(2, &candidate));
        candidate.data[1] = 0;
        assert!(!filter.matches(1, &candidate));
        candidate.data[1] = 0xBB;
        candidate.cycle_time_ms = None;
        assert!(!filter.matches(1, &candidate));
    }
}
