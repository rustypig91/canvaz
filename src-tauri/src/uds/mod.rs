mod active;
mod decode;
mod monitor;
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::mpsc::SyncSender;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::can_communication::{CanFrame, DiagnosticTx, FrameBoundary, FrameFormat, FrameMetadata, LiveChannel};

use crate::isotp::{Dispatch, Endpoint};
use active::{ResultView, Status, Transaction};
pub(crate) use decode::Read;
pub(crate) use monitor::MAX_SOURCE_FRAMES;
use monitor::{Message, Monitor, Pairing, Target};

const TARGET_LIMIT: usize = 32;
const RESULT_LIMIT: usize = 64;
const RESULT_AGE: Duration = Duration::from_secs(300);
const MAX_TIMING_MS: u64 = 120_000;

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct Timing {
    p2_ms: u64,
    p2_star_ms: u64,
    n_cr_ms: u64,
    pub(crate) overall_ms: u64,
    pub(crate) padding: Option<u8>,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            p2_ms: 1000,
            p2_star_ms: 5000,
            n_cr_ms: 1000,
            overall_ms: 15_000,
            padding: None,
        }
    }
}

impl Timing {
    fn validate(self) -> Result<(), String> {
        for value in [self.p2_ms, self.p2_star_ms, self.n_cr_ms, self.overall_ms] {
            if !(1..=MAX_TIMING_MS).contains(&value) {
                return Err("UDS timeouts must be between 1 and 120000 ms".into());
            }
        }
        Ok(())
    }

    fn p2(self) -> Duration {
        Duration::from_millis(self.p2_ms)
    }
    fn p2_star(self) -> Duration {
        Duration::from_millis(self.p2_star_ms)
    }
    fn n_cr(self) -> Duration {
        Duration::from_millis(self.n_cr_ms)
    }
    fn overall(self) -> Duration {
        Duration::from_millis(self.overall_ms)
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct TargetConfig {
    name: String,
    pub channel: u32,
    request: Endpoint,
    response: Endpoint,
    format: FrameFormat,
    #[serde(default)]
    brs: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tx_dl: Option<usize>,
    #[serde(default)]
    timing: Timing,
    #[serde(skip, default = "Instant::now")]
    enabled_at: Instant,
}

impl TargetConfig {
    fn same_pair(&self, other: &Self) -> bool {
        self.channel == other.channel
            && self.format == other.format
            && ((self.request == other.request && self.response == other.response)
                || (self.request == other.response && self.response == other.request))
    }
}

#[derive(Clone, Copy)]
struct Stamp {
    at: Instant,
    timestamp_ms: u64,
    sequence: u64,
    local: bool,
    send_started: Option<Instant>,
}

#[derive(Clone, Copy)]
struct Input<'a> {
    channel: u32,
    endpoint: Endpoint,
    metadata: FrameMetadata,
    stamp: Stamp,
    data: &'a [u8],
}

struct DeferredFrame {
    endpoint: Endpoint,
    metadata: FrameMetadata,
    stamp: Stamp,
    data: Vec<u8>,
}

pub(crate) struct CompletedTransfer {
    pub channel: u32,
    pub frame: CanFrame,
    pub local: bool,
}

struct Deferred {
    ticket: Arc<DiagnosticTx>,
    frames: Vec<DeferredFrame>,
}

#[derive(Serialize)]
struct TargetView {
    id: u32,
    config: TargetConfig,
    channel_name: String,
    live: bool,
    can_read: bool,
    busy: bool,
    seen: bool,
}

#[derive(Serialize)]
pub(crate) struct Snapshot {
    targets: Vec<TargetView>,
    history: Vec<Message>,
    history_pairings: Vec<(u64, Pairing)>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    history_sources: Vec<(u64, Vec<u64>)>,
    reads: Vec<ResultView>,
    settled_read_ids: Vec<u64>,
}

#[derive(Clone, Copy, Serialize)]
pub(crate) struct Changed {
    pub revision: u64,
}

#[derive(Default)]
pub(crate) struct Uds {
    monitor: Monitor,
    live: HashMap<u32, LiveChannel>,
    transactions: BTreeMap<u32, Transaction>,
    results: VecDeque<(Instant, ResultView)>,
    deferred: HashMap<u32, Deferred>,
    next_target: u32,
    next_transaction: u64,
    revision: u64,
    changed: bool,
    suspended: bool,
    dispatch_wake: Option<SyncSender<()>>,
}

impl Uds {
    pub fn take_completed(&mut self) -> Vec<CompletedTransfer> {
        std::mem::take(&mut self.monitor.completed)
    }

    pub fn trace_standalone(&mut self, channel: u32, raw: &CanFrame, boundary: FrameBoundary, payload: &[u8]) {
        let endpoint = Endpoint { id: raw.can_id, extended: raw.is_extended };
        if self.is_current(channel, boundary.instance) && self.monitor.observes(channel, raw.metadata.format, endpoint) {
            self.monitor.completed.push(CompletedTransfer {
                channel,
                frame: CanFrame { data: payload.to_vec(), ..raw.clone() },
                local: true,
            });
        }
    }

    pub fn set_dispatch_wake(&mut self, wake: SyncSender<()>) {
        self.dispatch_wake = Some(wake);
    }

    fn wake_dispatcher(&self) {
        if let Some(wake) = &self.dispatch_wake {
            let _ = wake.try_send(());
        }
    }

    pub fn open(&mut self, channel: u32, live: LiveChannel) {
        if self.suspended {
            return;
        }
        if self.live.contains_key(&channel) {
            self.close(channel, Instant::now(), "CAN channel reopened", Status::Disconnected);
        }
        self.live.insert(channel, live);
        self.changed = true;
    }

    pub fn is_current(&self, channel: u32, instance: u64) -> bool {
        self.live.get(&channel).is_some_and(|live| live.instance == instance)
    }

    pub fn stopped(&mut self, channel: u32) {
        self.close(channel, Instant::now(), "Capture stopped or channel closed", Status::Cancelled);
    }

    pub fn stop_capture(&mut self) {
        self.suspended = true;
        let now = Instant::now();
        for transaction in self.transactions.values_mut() {
            transaction.finish(Status::Cancelled, Some("Capture stopped".into()), now);
        }
        let channels: Vec<_> = self.live.keys().copied().collect();
        for channel in channels {
            self.stopped(channel);
        }
    }

    pub fn start_capture(&mut self) {
        self.suspended = false;
    }

    pub fn disconnected(&mut self, channel: u32, instance: u64) {
        if self.is_current(channel, instance) {
            self.close(channel, Instant::now(), "CAN channel disconnected", Status::Disconnected);
        }
    }

    pub fn clear_live(&mut self, keep_history: bool) {
        let now = Instant::now();
        for transaction in self.transactions.values_mut() {
            transaction.finish(Status::Disconnected, Some("CAN backend or project reset".into()), now);
        }
        let channels: Vec<_> = self.live.keys().copied().collect();
        for channel in channels {
            self.close(channel, now, "CAN backend or project reset", Status::Disconnected);
        }
        if !keep_history {
            let targets: Vec<_> = self.monitor.targets.keys().copied().collect();
            for id in targets {
                self.remove_target(id);
            }
            self.changed |= !self.monitor.history.is_empty() || !self.results.is_empty();
            self.monitor.history.clear();
            self.results.clear();
        }
    }

    pub fn remove_channel(&mut self, channel: u32) {
        self.close(channel, Instant::now(), "CAN channel removed", Status::Disconnected);
        let ids: Vec<_> = self
            .monitor
            .targets
            .iter()
            .filter_map(|(&id, target)| (target.config.channel == channel).then_some(id))
            .collect();
        for id in ids {
            self.remove_target(id);
        }
    }

    pub fn rename_channel(&mut self, channel: u32, name: &str) {
        for target in self.monitor.targets.values_mut().filter(|target| target.config.channel == channel) {
            target.channel_name = name.to_owned();
            self.changed = true;
        }
    }

    pub fn reassign_channel(&mut self, channel: u32, name: &str) {
        self.stopped(channel);
        // A retained result from the old interface would appear under the renamed target.
        self.results.retain(|(_, result)| result.channel != channel);
        self.rename_channel(channel, name);
    }

    fn close(&mut self, channel: u32, now: Instant, detail: &'static str, status: Status) {
        if let Some(transaction) = self.transactions.get_mut(&channel) {
            transaction.finish(status, Some(detail.into()), now);
        }
        self.live.remove(&channel);
        self.flush_deferred(channel);
        self.monitor.close(channel, now, detail);
        self.collect_finished();
        self.changed = true;
    }

    pub fn save_target(&mut self, id: Option<u32>, mut config: TargetConfig, channel_name: String) -> Result<u32, String> {
        let now = Instant::now();
        config.name = config.name.trim().to_owned();
        if config.name.is_empty() || config.name.len() > 100 {
            return Err("Enter a target name of up to 100 UTF-8 bytes".into());
        }
        config.request.validate()?;
        config.response.validate()?;
        crate::isotp::validate_tx_dl(config.format, config.tx_dl)?;
        if config.brs && config.format != FrameFormat::Fd {
            return Err("Bit rate switching requires CAN FD".into());
        }
        if config.request == config.response {
            return Err("The request and response must use distinct on-wire CAN identifiers".into());
        }
        config.timing.validate()?;
        if self
            .monitor
            .targets
            .iter()
            .any(|(&other, target)| Some(other) != id && config.same_pair(&target.config))
        {
            return Err("This endpoint pair already has a target on the channel".into());
        }
        if let Some(id) = id {
            let target = self.monitor.targets.get_mut(&id).ok_or("UDS target no longer exists")?;
            if self.transactions.values().any(|tx| tx.target_id() == id && !tx.view.done) {
                return Err("Cancel the active read before editing its target".into());
            }
            if target.config.same_pair(&config) && target.config.request == config.request {
                config.enabled_at = target.config.enabled_at;
                target.config = config;
                target.channel_name = channel_name;
                self.changed = true;
                return Ok(id);
            }
            // History and read results still refer to the original endpoints.
            self.monitor.remove(id, now, "UDS target changed");
        } else if self.monitor.targets.len() >= TARGET_LIMIT {
            return Err("Up to 32 UDS targets can be enabled".into());
        }
        self.next_target += 1;
        let id = self.next_target;
        config.enabled_at = now;
        self.monitor.insert(id, Target::new(config, channel_name));
        Ok(id)
    }

    pub fn remove_target(&mut self, id: u32) {
        let now = Instant::now();
        for tx in self.transactions.values_mut().filter(|tx| tx.target_id() == id) {
            tx.finish(Status::Cancelled, Some("UDS target disabled".into()), now);
        }
        self.collect_finished();
        self.monitor.remove(id, now, "UDS target disabled");
    }

    pub fn target_channel(&self, id: u32) -> Option<u32> {
        self.monitor.targets.get(&id).map(|target| target.config.channel)
    }

    pub fn active_on(&self, channel: u32) -> bool {
        self.transactions.contains_key(&channel)
    }

    pub fn read(&mut self, id: u32, read: Read) -> Result<u64, String> {
        read.validate()?;
        let now = Instant::now();
        self.collect_finished();
        self.flush_completed_sends();
        self.expire_monitor(now);
        let target = self.monitor.targets.get(&id).ok_or("UDS target no longer exists")?;
        let channel = target.config.channel;
        let live = self.live.get(&channel).ok_or("CAN channel is closed or offline")?;
        if live.settings.listen_only {
            return Err("Channel is listen-only — UDS reads are disabled".into());
        }
        if target.config.format == FrameFormat::Fd && live.settings.mode != FrameFormat::Fd {
            return Err("This UDS target requires a CAN FD channel".into());
        }
        if self.transactions.contains_key(&channel) {
            return Err("There is already a UDS read in flight on this channel".into());
        }
        if target.busy() {
            return Err("This UDS endpoint pair has an exchange in progress".into());
        }
        self.next_transaction += 1;
        let id_tx = self.next_transaction;
        self.transactions
            .insert(channel, Transaction::new(id_tx, id, target.config.clone(), live.clone(), read, now));
        self.changed = true;
        self.wake_dispatcher();
        Ok(id_tx)
    }

    pub fn cancel(&mut self, id: u64) {
        if let Some(tx) = self.transactions.values_mut().find(|tx| tx.view.id == id) {
            tx.finish(Status::Cancelled, None, Instant::now());
        }
        self.collect_finished();
    }

    pub fn frame(&mut self, channel: u32, raw: &CanFrame, boundary: FrameBoundary, sequence: u64, timestamp_ms: u64, local: bool) {
        if raw.error.is_some()
            || !self.is_current(channel, boundary.instance)
            || (self.monitor.targets.is_empty() && self.transactions.is_empty())
        {
            return;
        }
        let frame = Input {
            channel,
            endpoint: Endpoint {
                id: raw.can_id,
                extended: raw.is_extended,
            },
            metadata: raw.metadata,
            stamp: Stamp {
                at: boundary.at,
                timestamp_ms,
                local,
                sequence,
                send_started: boundary.send_started,
            },
            data: &raw.data,
        };
        let diagnostic = if local {
            boundary.diagnostic
        } else {
            self.transactions
                .get(&channel)
                .filter(|tx| tx.config.response == frame.endpoint && tx.config.format == frame.metadata.format)
                .map(|tx| tx.view.id)
        };
        let in_driver = diagnostic.and_then(|id| {
            self.live.get(&channel)?.diagnostic_in_driver().filter(|ticket| ticket.transaction == id)
        });
        let pending_send = in_driver.as_ref().filter(|ticket| {
            if local { return false; }
            let progress = ticket.state();
            !progress.recorded && progress.started.is_some_and(|at| at <= boundary.at)
        });
        if let Some(ticket) = pending_send {
            if self
                .deferred
                .get(&channel)
                .is_some_and(|buffer| !Arc::ptr_eq(&buffer.ticket, ticket))
            {
                self.flush_deferred(channel);
            }
            let buffer = self.deferred.entry(channel).or_insert_with(|| Deferred {
                ticket: ticket.clone(),
                frames: Vec::new(),
            });
            if buffer.frames.len() < 600 {
                buffer.frames.push(DeferredFrame {
                    endpoint: frame.endpoint,
                    metadata: frame.metadata,
                    stamp: frame.stamp,
                    data: frame.data.to_vec(),
                });
            } else {
                self.flush_deferred(channel);
                self.monitor.input(&frame, None);
            }
        } else {
            if !local
                && self
                    .deferred
                    .get(&channel)
                    .and_then(|buffer| buffer.frames.first())
                    .is_some_and(|first| first.endpoint == frame.endpoint && first.metadata.format == frame.metadata.format)
            {
                self.flush_deferred(channel);
            }
            if local && boundary.diagnostic.is_some() {
                if let Some(tx) = self.transactions.get(&channel).filter(|tx| boundary.diagnostic == Some(tx.view.id)) {
                    self.monitor.input(&frame, Some((tx.target_id(), tx.request())));
                }
            } else {
                self.monitor.input(&frame, None);
            }
        }
        if let Some(ticket) = in_driver.filter(|_| local) {
            // The TX worker still holds this ticket until the callback returns.
            // RX can proceed as soon as the monitor has seen the transmission.
            ticket.mark_recorded();
            self.flush_deferred(channel);
        }
        if let Some(tx) = self.transactions.get_mut(&channel) {
            if boundary.diagnostic == Some(tx.view.id) {
                tx.on_send_success(boundary.at);
            } else {
                tx.input(&frame);
            }
            if tx.has_dispatch() || tx.next_send_at().is_some() {
                self.wake_dispatcher();
            }
        }
    }

    fn flush_deferred(&mut self, channel: u32) {
        if let Some(buffer) = self.deferred.remove(&channel) {
            for frame in buffer.frames {
                self.monitor.input(
                    &Input {
                        channel,
                        endpoint: frame.endpoint,
                        metadata: frame.metadata,
                        stamp: frame.stamp,
                        data: &frame.data,
                    },
                    None,
                );
            }
        }
    }

    fn collect_finished(&mut self) {
        self.transactions.retain(|channel, transaction| {
            self.changed |= transaction.changed();
            let Some(at) = transaction.finished_at else { return true };
            // A cancelled or expired send can still succeed in the driver. Keep
            // its endpoint for passive reply ordering and keep the channel busy.
            if self
                .live
                .get(channel)
                .and_then(LiveChannel::diagnostic_in_driver)
                .is_some_and(|ticket| ticket.transaction == transaction.view.id)
            {
                return true;
            }
            self.results.push_front((at, transaction.view.clone()));
            self.changed = true;
            false
        });
        self.results.truncate(RESULT_LIMIT);
    }

    fn expire_monitor(&mut self, now: Instant) {
        let live = &self.live;
        let deferred = &self.deferred;
        self.monitor.expire(now, |channel| {
            let pending = live.get(&channel).and_then(LiveChannel::pending_rx).into_iter().chain(
                deferred
                    .get(&channel)
                    .and_then(|buffer| buffer.frames.first().map(|frame| frame.stamp.at)),
            );
            pending
                .min()
                .and_then(|at| at.checked_sub(Duration::from_nanos(1)))
                .unwrap_or(now)
                .min(now)
        });
    }

    pub fn take_dispatches(&mut self) -> Vec<Dispatch> {
        self.transactions.values_mut().filter_map(Transaction::take_dispatch).collect()
    }

    pub fn next_send_at(&self) -> Option<Instant> {
        self.transactions.values().filter_map(Transaction::next_send_at).min()
    }

    pub fn dispatch_due(&mut self, now: Instant) -> Vec<Dispatch> {
        for transaction in self.transactions.values_mut() {
            transaction.dispatch_due(now);
        }
        self.take_dispatches()
    }

    fn flush_completed_sends(&mut self) {
        let flush: Vec<_> = self
            .deferred
            .iter()
            .filter_map(|(&channel, buffer)| {
                let current = self.live.get(&channel).and_then(LiveChannel::diagnostic_in_driver);
                (!current.is_some_and(|ticket| Arc::ptr_eq(&ticket, &buffer.ticket))).then_some(channel)
            })
            .collect();
        for channel in flush {
            self.flush_deferred(channel);
        }
    }

    pub fn tick(&mut self, now: Instant) -> (Vec<Dispatch>, Option<Changed>) {
        for transaction in self.transactions.values_mut() {
            transaction.tick(now);
        }
        let dispatches = self.dispatch_due(now);
        self.collect_finished();
        self.flush_completed_sends();
        self.expire_monitor(now);
        let old_count = self.results.len();
        self.results.retain(|(at, _)| now.saturating_duration_since(*at) < RESULT_AGE);
        let changed = std::mem::take(&mut self.changed) | std::mem::take(&mut self.monitor.changed) | (self.results.len() != old_count);
        if changed {
            self.revision += 1;
        }
        (dispatches, changed.then_some(Changed { revision: self.revision }))
    }

    #[cfg(test)]
    pub fn snapshot(&self) -> Snapshot {
        self.snapshot_since(None, &[])
    }

    pub fn snapshot_since(&self, after_history_id: Option<u64>, known_settled_reads: &[u64]) -> Snapshot {
        let targets = self
            .monitor
            .targets
            .iter()
            .map(|(&id, target)| {
                let live = self.live.get(&target.config.channel);
                let compatible =
                    live.is_some_and(|live| target.config.format == FrameFormat::Classical || live.settings.mode == FrameFormat::Fd);
                TargetView {
                    id,
                    channel_name: target.channel_name.clone(),
                    config: target.config.clone(),
                    live: compatible,
                    can_read: compatible && live.is_some_and(|live| !live.settings.listen_only),
                    busy: target.busy() || self.transactions.contains_key(&target.config.channel),
                    seen: target.seen,
                }
            })
            .collect();
        let mut reads: Vec<_> = self.transactions.values().map(|tx| tx.view.clone()).collect();
        reads.extend(self.results.iter().filter(|(_, view)| !known_settled_reads.contains(&view.id))
            .map(|(_, view)| view.clone()));
        reads.sort_unstable_by_key(|view| std::cmp::Reverse(view.id));
        Snapshot {
            targets,
            // Send changes to retained entries without cloning their payloads.
            history: self.monitor.history.iter().take_while(|message| after_history_id.is_none_or(|id| message.id > id))
                .cloned().collect(),
            history_pairings: self.monitor.history.iter().map(|message| (message.id, message.pairing)).collect(),
            history_sources: self.monitor.history.iter()
                .filter(|message| after_history_id.is_some_and(|id| message.id <= id))
                .filter_map(Message::updated_sources)
                .collect(),
            reads,
            settled_read_ids: self.results.iter().map(|(_, view)| view.id).collect(),
        }
    }
}
