//! Capture-wide interval statistics, independent of Trace retention and bus-rate polling.
use super::{ManagerShared, TraceFrameKey};
use serde::Serialize;
use std::collections::{HashMap, VecDeque};

const GROUP_LIMIT: usize = 4096;
const BINS: usize = 16;

#[derive(Clone, Default, Serialize)]
struct Histogram {
    start_us: u64,
    width_us: u64,
    counts: [u64; BINS],
}

impl Histogram {
    fn add(&mut self, us: u64) {
        // Aligned power-of-two bins can be merged exactly when the range grows.
        // No samples or approximate bin centers need to be retained.
        if self.width_us == 0 {
            self.start_us = us;
            self.width_us = 1;
        } else if us < self.start_us || (us - self.start_us) / self.width_us >= BINS as u64 {
            let first = us.min(self.start_us);
            let last = self.counts.iter().rposition(|&n| n != 0).unwrap();
            let end = us.max(self.start_us + last as u64 * self.width_us);
            let mut width = self.width_us;
            while end / width - first / width >= BINS as u64 {
                width *= 2;
            }
            let start = first / width * width;
            let old = std::mem::take(&mut self.counts);
            for (i, n) in old.into_iter().enumerate().take(last + 1) {
                let offset = self.start_us + i as u64 * self.width_us - start;
                self.counts[(offset / width) as usize] += n;
            }
            self.start_us = start;
            self.width_us = width;
        }
        self.counts[((us - self.start_us) / self.width_us) as usize] += 1;
    }
}

#[derive(Clone, Copy, Serialize)]
struct Gap {
    us: u64,
    sequences: [u64; 2],
}

#[derive(Clone, Default, Serialize)]
struct Series {
    #[serde(skip)]
    previous: Option<(u64, u64)>,
    expected_ms: Option<u32>,
    frames: u64,
    intervals: u64,
    last_us: Option<u64>,
    min: Option<Gap>,
    max: Option<Gap>,
    mean_us: f64,
    #[serde(skip)]
    m2: f64,
    histogram: Histogram,
}

impl Series {
    fn observe(&mut self, sequence: u64, time_us: u64, clock_start: u64) {
        self.frames += 1;
        let previous = self.previous.replace((sequence, time_us));
        self.last_us = None;
        let Some((from, then)) = previous else { return };
        if from < clock_start {
            return;
        }
        let Some(us) = time_us.checked_sub(then) else { return };
        self.last_us = Some(us);
        let gap = Gap {
            us,
            sequences: [from, sequence],
        };
        // Prefer the newest equal gap so its source survives rolling Trace eviction.
        if self.min.is_none_or(|min| us <= min.us) {
            self.min = Some(gap);
        }
        if self.max.is_none_or(|max| us >= max.us) {
            self.max = Some(gap);
        }
        // Welford's online population variance, in microseconds squared.
        self.intervals += 1;
        let delta = us as f64 - self.mean_us;
        self.mean_us += delta / self.intervals as f64;
        self.m2 += delta * (us as f64 - self.mean_us);
        self.histogram.add(us);
    }
}

// A clock step can be visible only on a different ID. Keep the sequence
// boundary so a reset doesn't require scanning every group on the RX thread.
#[derive(Default)]
struct StreamClock {
    previous: Option<(u64, Option<u32>)>,
    start: u64,
}

impl StreamClock {
    fn observe(&mut self, sequence: u64, time_us: u64, device_epoch: Option<u32>, ordered: bool) -> u64 {
        let previous = self.previous.replace((time_us, device_epoch));
        if previous.is_none_or(|(then, epoch)| epoch != device_epoch || (ordered && time_us < then)) {
            self.start = sequence;
        }
        self.start
    }
}

#[derive(Default)]
pub(super) struct Timing {
    groups: HashMap<TraceFrameKey, Series>,
    // Trace also shows cycles for error rows, reassembly and IDs beyond the
    // statistics limit. Only these rows need a separate previous timestamp.
    trace_only: HashMap<TraceFrameKey, (u64, u64, Option<u32>)>,
    trace_order: VecDeque<(TraceFrameKey, u64)>,
    rx: StreamClock,
    tx: StreamClock,
    limited: bool,
    cleared_through: u64,
}

impl Timing {
    pub(super) fn disconnect(&mut self) {
        self.rx = StreamClock::default();
        self.tx = StreamClock::default();
        self.trace_only.clear();
        self.trace_order.clear();
    }

    /// Return the same interval for Trace that feeds Message Timing.
    pub(super) fn record(
        &mut self,
        key: TraceFrameKey,
        sequence: u64,
        time_us: u64,
        device_epoch: Option<u32>,
        expected_ms: Option<u32>,
    ) -> Option<u64> {
        if sequence <= self.cleared_through {
            return None;
        }
        let mut clock_start = 0;
        if key.direction == "err" {
            // A device-stamped bus error is part of the ordered RX stream.
            // A host-stamped error has no information about the device clock.
            if device_epoch.is_some() {
                clock_start = self.rx.observe(sequence, time_us, device_epoch, true);
            }
        } else if key.reassembled.is_none() {
            // TX is published in submission order. A confirmation can predate
            // intervening RX frames or even an earlier write with another ID.
            let rx = key.direction == "rx";
            let clock = if rx { &mut self.rx } else { &mut self.tx };
            clock_start = clock.observe(sequence, time_us, device_epoch, rx);
            if self.groups.len() < GROUP_LIMIT || self.groups.contains_key(&key) {
                let series = self.groups.entry(key).or_default();
                series.expected_ms = expected_ms;
                series.observe(sequence, time_us, clock_start);
                return series.last_us;
            }
            self.limited = true;
        }
        // Bound the extra Trace references even on a stream of unique extended
        // IDs. Expiring an older occurrence must preserve a more recent one.
        let previous = self.trace_only.insert(key, (sequence, time_us, device_epoch));
        if self.trace_order.len() == GROUP_LIMIT {
            let (old, seq) = self.trace_order.pop_front().unwrap();
            if self.trace_only.get(&old).is_some_and(|&(last, ..)| last == seq) {
                self.trace_only.remove(&old);
            }
        }
        self.trace_order.push_back((key, sequence));
        let (from, then, epoch) = previous?;
        if from < clock_start || epoch != device_epoch { return None; }
        time_us.checked_sub(then)
    }
}

#[derive(Serialize)]
pub(crate) struct TimingSnapshot {
    rows: Vec<Reading>,
    limited: bool,
}

#[derive(Serialize)]
struct Reading {
    channel: u32,
    #[serde(flatten)]
    key: TraceFrameKey,
    #[serde(flatten)]
    series: Series,
    jitter_us: Option<f64>,
    hz: Option<f64>,
}

impl ManagerShared {
    pub(crate) fn timing_snapshot(&self) -> TimingSnapshot {
        let mut rows = Vec::new();
        let mut limited = false;
        for (&channel, data) in &self.channels {
            let timing = data.stopped_timing.as_ref().unwrap_or(&data.timing);
            limited |= timing.limited;
            for (&key, series) in &timing.groups {
                rows.push(Reading {
                    channel,
                    key,
                    series: series.clone(),
                    jitter_us: (series.intervals > 0).then(|| (series.m2 / series.intervals as f64).sqrt()),
                    hz: (series.mean_us > 0.0).then(|| 1_000_000.0 / series.mean_us),
                });
            }
        }
        TimingSnapshot { rows, limited }
    }

    pub(crate) fn clear_timing(&mut self, capture_id: u64) -> u64 {
        if capture_id != self.capture_id {
            // A restart committed after the user cleared the stopped Trace.
            return 0;
        }
        // Include pending confirmations in the same boundary used by Trace Clear.
        let cleared_through = self.startup_first_frame_sequence
            .map_or_else(|| self.last_frame_sequence(), |first| first - 1);
        for data in self.channels.values_mut() {
            *data.stopped_timing.as_mut().unwrap_or(&mut data.timing) = Timing {
                cleared_through,
                ..Timing::default()
            };
        }
        cleared_through
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::can_manager::{CanFrame, ChannelInfo, FrameFormat, FrameMetadata, ParsedDbc, PendingCapture, Protocol, Transport};
    use std::{
        sync::Arc,
        time::{Duration, Instant},
    };

    fn setup() -> ManagerShared {
        let mut state = ManagerShared::new();
        for handle in [1, 2] {
            state.register_channel_info(
                handle,
                ChannelInfo {
                    name: format!("can{handle}"),
                    backend: "test".into(),
                    capabilities: None,
                },
            );
        }
        state
    }

    fn frame(state: &ManagerShared, us: u64) -> PendingCapture {
        PendingCapture {
            sequence: state.next_frame_sequence,
            handle: 1,
            direction: "rx",
            protocol: Protocol::None,
            reassembled: None,
            dbc: None,
            captured_at: Instant::now(),
            confirmation: None,
            raw: CanFrame {
                can_id: 0x123,
                is_extended: false,
                data: vec![0; 8],
                error: None,
                timestamp_ms: Some(us / 1000),
                metadata: FrameMetadata {
                    timestamp_sub_ms_us: Some((us % 1000) as u16),
                    ..Default::default()
                },
            },
        }
    }

    #[test]
    fn capture_statistics_use_only_matching_wire_frames_and_locate_both_ends() {
        let mut state = setup();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("timing.dbc");
        std::fs::write(&path, "VERSION \"\"\nNS_ :\nBS_:\nBU_: ECU\n\nBO_ 291 Heartbeat: 8 ECU\n SG_ Speed : 0|8@1+ (1,0) [0|255] \"\" ECU\n\nBA_DEF_ BO_ \"GenMsgCycleTime\" INT 0 60000;\nBA_ \"GenMsgCycleTime\" BO_ 291 10;\n").unwrap();
        let dbc = Arc::new(ParsedDbc::new(path.to_str().unwrap()).unwrap());
        for us in [0, 10_000, 22_000, 30_000] {
            let mut f = frame(&state, us);
            f.dbc = Some(dbc.clone());
            state.capture(f);
        }
        for i in 0..7 {
            let mut f = frame(&state, 40_000);
            match i {
                0 => f.handle = 2,
                1 => f.raw.is_extended = true,
                2 => f.raw.metadata.format = FrameFormat::Fd,
                3 => f.direction = "tx",
                4 => f.raw.error = Some("error".into()),
                5 => f.reassembled = Some(Transport::IsoTp),
                _ => f.reassembled = Some(Transport::J1939),
            }
            state.capture(f);
        }
        let snapshot = state.timing_snapshot();
        assert_eq!(snapshot.rows.len(), 5);
        let r = snapshot.rows.iter().find(|r| r.series.frames == 4).unwrap();
        let s = &r.series;
        assert_eq!((s.intervals, s.expected_ms, s.last_us), (3, Some(10), Some(8000)));
        assert_eq!((s.min.unwrap().us, s.mean_us, s.max.unwrap().us), (8000, 10_000., 12_000));
        assert_eq!(r.hz, Some(100.));
        assert!((r.jitter_us.unwrap() - 1632.993).abs() < 0.001);
        assert_eq!(s.histogram.counts.iter().sum::<u64>(), 3);
        assert_eq!(s.min.unwrap().sequences, [3, 4]);
        let gap = s.max.unwrap().sequences;
        assert_eq!(gap, [2, 3]);
        assert_eq!(state.uds_trace_frames(1, gap.to_vec()).unwrap().len(), 2);
        state.channels.get_mut(&1).unwrap().frames.clear();
        assert!(state.uds_trace_frames(1, gap.to_vec()).unwrap().is_empty());
        assert!(state.channels[&1].stats.last_query.is_none());
        let rows = state.timing_snapshot().rows;
        assert_eq!(
            rows.iter()
                .filter(|r| r.series.intervals == 0 && r.hz.is_none() && r.jitter_us.is_none())
                .count(),
            4
        );
        assert!(rows.iter().any(|r| r.series.max.is_some()));
    }

    #[test]
    fn repeated_extrema_point_to_the_retained_pair() {
        let mut state = setup();
        state.window_ms = 15;
        let start = Instant::now();
        for ms in [0, 10, 20, 30] {
            let mut f = frame(&state, ms * 1000);
            f.captured_at = start + Duration::from_millis(ms);
            state.capture(f);
        }
        let row = state.timing_snapshot().rows.pop().unwrap();
        assert_eq!((row.series.frames, row.series.intervals), (4, 3));
        for gap in [row.series.min.unwrap(), row.series.max.unwrap()] {
            assert_eq!(gap.us, 10_000);
            assert_eq!(state.uds_trace_frames(1, gap.sequences.to_vec()).unwrap().len(), 2);
            assert_eq!(gap.sequences, [3, 4]);
        }
    }

    #[test]
    fn clock_rollback_breaks_other_ids_without_mixing_rx_and_tx_clocks() {
        let mut state = setup();
        // The server clock steps back between two frames of a faster ID.
        // By the next slow frame its timestamp has already caught up.
        for (id, us, direction) in [
            (1, 1000, "rx"), (2, 2000, "rx"), (1, 500, "tx"),
            (2, 900, "rx"), (1, 1100, "rx"), (2, 400, "tx"),
            (1, 600, "tx"), (1, 1300, "rx"),
        ] {
            let mut f = frame(&state, us);
            f.raw.can_id = id;
            f.raw.metadata.device_epoch = Some(0);
            f.direction = direction;
            state.capture(f);
        }
        let rows = state.timing_snapshot().rows;
        let slow = &rows.iter().find(|r| r.key.can_id == 1 && r.key.direction == "rx").unwrap().series;
        assert_eq!((slow.frames, slow.intervals, slow.last_us), (3, 1, Some(200)));
        assert_eq!(slow.min.unwrap().sequences, [5, 8]);
        let tx = &rows.iter().find(|r| r.key.can_id == 1 && r.key.direction == "tx").unwrap().series;
        assert_eq!((tx.intervals, tx.last_us), (1, Some(100)));
    }

    #[test]
    fn trace_cycles_and_timing_skip_the_same_clock_discontinuities() {
        let mut state = setup();
        for (id, us, epoch) in [
            (1, 1000, Some(0)), (2, 2000, Some(0)), (2, 900, Some(0)),
            (1, 1100, Some(0)), (1, 1300, Some(0)), (1, 1500, Some(1)),
            (1, 1800, None), (1, 1900, None),
        ] {
            let mut f = frame(&state, us);
            f.raw.can_id = id;
            f.raw.metadata.device_epoch = epoch;
            state.capture(f);
        }
        let cycles = state.channels[&1].frames.iter().map(|f| f.cycle_time_ms).collect::<Vec<_>>();
        assert_eq!(cycles, [None, None, None, None, Some(0.2), None, None, Some(0.1)]);
        let row = state.timing_snapshot().rows.into_iter().find(|r| r.key.can_id == 1).unwrap();
        assert_eq!((row.series.intervals, row.series.mean_us), (2, 150.0));
    }

    #[test]
    fn timestamped_bus_errors_can_reveal_a_receive_clock_rollback() {
        let mut state = setup();
        // Socketcand can report errors with a server timestamp or without one.
        // Only the former shares the data frames' sample clock.
        for (us, error, epoch) in [
            (1000, false, Some(0)), (2000, true, Some(0)), (1500, false, Some(0)),
            (9000, true, None), (1600, false, Some(0)),
        ] {
            let mut f = frame(&state, us);
            f.raw.error = error.then(|| "Bus error".into());
            f.raw.metadata.device_epoch = epoch;
            state.capture(f);
        }
        let rows = state.timing_snapshot().rows;
        assert_eq!(rows.len(), 1);
        let series = &rows[0].series;
        assert_eq!((series.frames, series.intervals, series.last_us), (3, 1, Some(100)));
        assert_eq!(series.max.unwrap().sequences, [3, 5]);
    }

    #[test]
    fn trace_error_cycles_do_not_mix_host_and_device_timestamps() {
        let mut state = setup();
        for (us, epoch) in [(1_000, Some(0)), (8_000, None), (8_200, None), (9_000, Some(0)), (9_300, Some(0))] {
            let mut f = frame(&state, us);
            f.raw.error = Some("Bus error".into());
            f.raw.metadata.device_epoch = epoch;
            state.capture(f);
        }
        let cycles: Vec<_> = state.channels[&1].frames.iter().map(|f| f.cycle_time_ms).collect();
        assert_eq!(cycles, [None, None, Some(0.2), None, Some(0.3)]);
        assert!(state.timing_snapshot().rows.is_empty());
    }

    #[test]
    fn simultaneous_samples_clock_changes_reopen_clear_and_restart() {
        let mut state = setup();
        for us in [1234, 1234] {
            state.capture(frame(&state, us));
        }
        let row = state.timing_snapshot().rows.pop().unwrap();
        assert_eq!((row.series.last_us, row.hz, row.jitter_us), (Some(0), None, Some(0.)));
        for us in [1000, 1125] {
            state.capture(frame(&state, us));
        }
        for (us, epoch) in [(5000, 0), (6000, 1), (6125, 1)] {
            let mut switched = frame(&state, us);
            switched.raw.metadata.device_epoch = Some(epoch);
            state.capture(switched);
        }
        state.channels.get_mut(&1).unwrap().prepare_capture(true);
        state.capture(frame(&state, 10_000));
        state.capture(frame(&state, 10_125));
        let row = state.timing_snapshot().rows.pop().unwrap();
        assert_eq!((row.series.frames, row.series.intervals, row.series.max.unwrap().us), (9, 4, 125));

        assert_eq!(state.clear_timing(0), 9);
        assert!(state.timing_snapshot().rows.is_empty());
        state.capture(frame(&state, 11_000));
        state.channels.get_mut(&1).unwrap().begin_capture();
        for us in [100, 200] {
            state.capture(frame(&state, us));
        }
        assert_eq!(state.timing_snapshot().rows[0].series.frames, 1);
        state
            .channels
            .get_mut(&1)
            .unwrap()
            .finish_capture(Instant::now(), Duration::from_secs(30));
        let fresh = state.timing_snapshot().rows.pop().unwrap();
        assert_eq!((fresh.series.frames, fresh.series.last_us), (2, Some(100)));
    }

    #[test]
    fn clear_excludes_late_confirmations_without_removing_trace_history() {
        let mut state = setup();
        let mut pending = frame(&state, 1000);
        pending.direction = "tx";
        let (ticket, confirm) = crate::can_communication::TxConfirmation::simulated(&pending.raw);
        pending.confirmation = Some(ticket);
        state.capture(pending);
        state.capture(frame(&state, 1500));
        assert_eq!(state.clear_timing(0), 2);
        confirm(1050);
        state.publish_captures(Instant::now(), false);
        assert_eq!(state.channels[&1].frames.len(), 2);
        assert!(state.timing_snapshot().rows.is_empty());
        state.capture(frame(&state, 2000));
        let snapshot = serde_json::to_value(state.timing_snapshot()).unwrap();
        let row = &snapshot["rows"][0];
        assert_eq!(row["can_id"], 0x123);
        assert_eq!(row["format"], "classical");
        assert_eq!(row["frames"], 1);
        assert_eq!(row["intervals"], 0);
        assert!(row["last_us"].is_null());
    }

    #[test]
    fn clearing_the_stopped_capture_cannot_erase_the_new_capture_timing() {
        let mut state = setup();
        state.capture(frame(&state, 1000));
        assert_eq!(state.begin_capture(), 2);
        state.capture(frame(&state, 3000));
        state.register_channel_info(3, ChannelInfo { name: "can3".into(), backend: "test".into(), capabilities: None });
        let mut discovered = frame(&state, 3200);
        discovered.handle = 3;
        state.capture(discovered);
        assert_eq!(state.timing_snapshot().rows.len(), 1);
        assert_eq!(state.clear_timing(0), 1);
        assert!(state.timing_snapshot().rows.is_empty());
        state.capture(frame(&state, 4000));
        state.finish_capture();

        assert_eq!(state.clear_timing(0), 0);

        let snapshot = state.timing_snapshot();
        assert_eq!(snapshot.rows.len(), 2);
        let series = &snapshot.rows.iter().find(|row| row.channel == 1).unwrap().series;
        assert_eq!((series.frames, series.intervals), (2, 1));
        assert_eq!(series.max.unwrap().sequences, [2, 4]);
        assert_eq!(state.clear_timing(1), 4);
        assert!(state.timing_snapshot().rows.is_empty());
    }

    #[test]
    fn group_limit_keeps_existing_ids_and_reports_omissions_until_clear() {
        let mut state = setup();
        for id in 0..=GROUP_LIMIT * 2 {
            let mut f = frame(&state, id as u64);
            f.raw.is_extended = true;
            f.raw.can_id = id as u32;
            state.capture(f);
        }
        let mut overflow = frame(&state, (GROUP_LIMIT * 2) as u64 + 500);
        overflow.raw.is_extended = true;
        overflow.raw.can_id = (GROUP_LIMIT * 2) as u32;
        state.capture(overflow);
        assert_eq!(state.pending_events.last().unwrap().cycle_time_ms, Some(0.5));
        assert!(state.channels[&1].timing.trace_only.len() <= GROUP_LIMIT);
        let mut existing = frame(&state, 10_000);
        existing.raw.is_extended = true;
        state.capture(existing);
        let snapshot = state.timing_snapshot();
        assert!(snapshot.limited);
        assert_eq!(snapshot.rows.len(), GROUP_LIMIT);
        assert!(snapshot.rows.iter().any(|r| r.key.can_id == 0x123 && r.series.frames == 2));
        state.clear_timing(0);
        assert!(!state.timing_snapshot().limited);
    }

    #[test]
    fn rebucketing_large_series_preserves_exact_bin_counts() {
        let mut s = Series::default();
        let mut now = 0;
        s.observe(1, now, 1);
        let gaps = [10_000, 10_001, 9999, 0, 90_000, 1_000_000];
        for i in 0..600_000 {
            now += gaps[i % gaps.len()];
            s.observe(i as u64 + 2, now, 1);
        }
        let mut expected = [0; BINS];
        for us in gaps {
            expected[((us - s.histogram.start_us) / s.histogram.width_us) as usize] += 100_000;
        }
        assert_eq!(s.histogram.counts, expected);
        assert!((s.mean_us - now as f64 / 600_000.0).abs() < 1e-6);
    }
}
