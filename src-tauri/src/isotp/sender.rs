use std::collections::{HashMap, VecDeque};
use std::sync::{mpsc::SyncSender, Arc};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::can_communication::{CanFrame, DiagnosticTx, FrameBoundary, FrameFormat, LiveChannel, TxFormat};

use super::{initial_frame, pad_frame, parse, tx_data_length, validate_tx_dl, Dispatch, Endpoint, Flow, Packet, RequestTransfer, FLOW_CONTROL_TIMEOUT, MAX_PAYLOAD};

// Keep standalone send tickets disjoint from UDS tickets on the same driver.
const SEND_TICKET: u64 = 1 << 63;
const RESULT_LIMIT: usize = 64;

#[derive(Clone, Deserialize)]
pub(crate) struct SendRequest {
    pub channel: u32,
    tx: Endpoint,
    rx: Endpoint,
    format: FrameFormat,
    brs: bool,
    #[serde(default)]
    tx_dl: Option<usize>,
    padding: Option<u8>,
    timeout_ms: u64,
    payload: Vec<u8>,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Sending,
    WaitingFlowControl,
    Sent,
    Failed,
    Cancelled,
}

#[derive(Clone, Serialize)]
pub(crate) struct SendResult {
    status: Status,
    done: bool,
    detail: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct PeriodicResult {
    current: Option<SendResult>,
    last: Option<SendResult>,
}

struct PeriodicSend {
    config: SendRequest,
    interval: Duration,
    next_at: Instant,
    last: Option<SendResult>,
}

impl PeriodicSend {
    fn take_due(&mut self, now: Instant) -> Option<Instant> {
        let due = self.next_at;
        if now < due {
            return None;
        }
        // Keep the original cadence when a tick runs late or the channel is busy.
        let remaining = self.interval.as_nanos() - (now - due).as_nanos() % self.interval.as_nanos();
        self.next_at = now + Duration::new((remaining / 1_000_000_000) as u64, (remaining % 1_000_000_000) as u32);
        Some(due)
    }
}

struct Job {
    id: u64,
    periodic: Option<u64>,
    config: SendRequest,
    live: LiveChannel,
    result: SendResult,
    transfer: RequestTransfer,
    expires: Instant,
    flow_window: Option<(Instant, Instant)>,
    ticket: Option<Arc<DiagnosticTx>>,
    // Keep the final fragment's identity even if the dispatcher sees the write
    // result before the capture callback gets the frame.
    final_fragment: Option<Arc<DiagnosticTx>>,
    early_flow: Vec<(Instant, Flow)>,
    dispatch: Option<Dispatch>,
}

impl Job {
    fn queue(&mut self, mut data: Vec<u8>) {
        pad_frame(self.config.format, &mut data, self.config.padding);
        let ticket = Arc::new(DiagnosticTx::new(self.id | SEND_TICKET, self.live.instance, self.expires));
        self.ticket = Some(ticket.clone());
        self.result.status = Status::Sending;
        self.dispatch = Some(Dispatch {
            live: self.live.clone(),
            ticket,
            frame: CanFrame {
                can_id: self.config.tx.id,
                is_extended: self.config.tx.extended,
                data,
                metadata: TxFormat { format: Some(self.config.format), brs: Some(self.config.brs) }.metadata(self.live.settings.mode),
                timestamp_ms: None,
                error: None,
            },
        });
    }

    fn finish(&mut self, status: Status, detail: Option<String>) {
        if self.result.done {
            return;
        }
        if let Some(ticket) = self.ticket.take() {
            ticket.cancel();
        }
        self.dispatch = None;
        self.result = SendResult { status, done: true, detail };
    }

    fn flow(&mut self, at: Instant, flow: Flow) -> bool {
        if self.result.done || !self.transfer.needs_flow() || self.transfer.complete(&self.config.payload) || at >= self.expires {
            return false;
        }
        if let Some(ticket) = &self.ticket {
            if ticket.state().started.is_some_and(|started| started <= at) {
                if self.early_flow.len() == 600 {
                    self.finish(Status::Failed, Some("Too many Flow Control frames arrived during transmission".into()));
                } else {
                    self.early_flow.push((at, flow));
                }
                return true;
            }
        }
        let Some((earliest, deadline)) = self.flow_window else { return false };
        if at < earliest || at >= deadline {
            return false;
        }
        match flow {
            Flow::Continue { block, separation } => {
                self.transfer.resume(block, separation, at);
                self.flow_window = None;
                self.result.status = Status::Sending;
            }
            Flow::Wait => self.flow_window = Some((at, (at + FLOW_CONTROL_TIMEOUT).min(self.expires))),
            Flow::Overflow => self.finish(Status::Failed, Some("Receiver reported Flow Control Overflow".into())),
            Flow::Reserved => self.finish(Status::Failed, Some("Reserved ISO-TP Flow Control status".into())),
        }
        true
    }

    fn sync_send(&mut self) {
        let Some(ticket) = &self.ticket else { return };
        let state = ticket.state();
        let Some((at, result)) = state.completed else { return };
        self.ticket = None;
        if at >= self.expires {
            self.finish(Status::Failed, Some("ISO-TP transfer timed out".into()));
        } else if let Err(error) = result {
            self.finish(Status::Failed, Some(error));
        } else if self.transfer.complete(&self.config.payload) {
            self.finish(Status::Sent, None);
        } else {
            self.transfer.frame_sent(at);
            if self.transfer.next_at.is_none() {
                self.result.status = Status::WaitingFlowControl;
                self.flow_window = Some((state.started.unwrap_or(at), (at + FLOW_CONTROL_TIMEOUT).min(self.expires)));
            }
            for (at, flow) in std::mem::take(&mut self.early_flow) {
                self.flow(at, flow);
            }
        }
    }

    fn advance(&mut self, now: Instant) {
        self.sync_send();
        if self.result.done {
            return;
        }
        let deadline = self.flow_window.map_or(self.expires, |(_, deadline)| deadline);
        let receiving_flow = self.flow_window.is_some() && self.live.pending_rx().is_some_and(|at| at < deadline);
        if now >= deadline && !receiving_flow {
            let detail = if deadline == self.expires { "ISO-TP transfer timed out" } else { "Timed out waiting for Flow Control" };
            self.finish(Status::Failed, Some(detail.into()));
        } else if now < self.expires && self.transfer.next_at.is_some_and(|at| at <= now) {
            let data = self.transfer.consecutive(&self.config.payload);
            self.queue(data);
            if self.transfer.complete(&self.config.payload) {
                self.final_fragment = self.ticket.clone();
            }
        }
    }
}

#[derive(Default)]
pub(crate) struct Sender {
    channels: HashMap<u32, LiveChannel>,
    jobs: HashMap<u32, Job>,
    periodic: HashMap<u64, PeriodicSend>,
    completed: VecDeque<(u32, u64, SendResult)>,
    next_id: u64,
    wake: Option<SyncSender<()>>,
    suspended: bool,
}

impl Sender {
    pub fn set_wake(&mut self, wake: SyncSender<()>) {
        self.wake = Some(wake);
    }

    fn wake(&self) {
        if let Some(wake) = &self.wake {
            let _ = wake.try_send(());
        }
    }

    pub fn open(&mut self, channel: u32, live: LiveChannel) {
        if self.suspended {
            return;
        }
        self.close(channel, None);
        self.channels.insert(channel, live);
    }

    pub fn close(&mut self, channel: u32, instance: Option<u64>) {
        if self.channels.get(&channel).is_some_and(|live| instance.is_none_or(|id| id == live.instance)) {
            self.channels.remove(&channel);
            if let Some(job) = self.jobs.get_mut(&channel) {
                job.finish(Status::Cancelled, Some("CAN channel closed".into()));
            }
        }
    }

    pub fn close_all(&mut self, keep_results: bool) {
        self.channels.clear();
        self.periodic.clear();
        for job in self.jobs.values_mut() {
            job.finish(Status::Cancelled, Some("Capture stopped or CAN interfaces reset".into()));
        }
        if !keep_results {
            self.jobs.clear();
            self.completed.clear();
        }
    }

    pub fn stop_capture(&mut self) {
        self.suspended = true;
        self.close_all(true);
    }

    pub fn start_capture(&mut self) {
        self.suspended = false;
    }

    pub fn remove(&mut self, channel: u32) {
        self.close(channel, None);
        self.periodic.retain(|_, send| send.config.channel != channel);
        if let Some(job) = self.jobs.remove(&channel) {
            self.remember(channel, job);
        }
    }

    fn remember(&mut self, channel: u32, job: Job) {
        if let Some(id) = job.periodic {
            if let Some(send) = self.periodic.get_mut(&id) {
                send.last = Some(job.result);
            }
            return;
        }
        self.completed.push_back((channel, job.id, job.result));
        if self.completed.len() > RESULT_LIMIT {
            self.completed.pop_front();
        }
    }

    pub fn busy(&self, channel: u32) -> bool {
        self.jobs.get(&channel).is_some_and(|job| !job.result.done)
            || self.channels.get(&channel).and_then(LiveChannel::diagnostic_in_driver)
                .is_some_and(|ticket| ticket.transaction & SEND_TICKET != 0)
    }

    fn validate(&self, config: &SendRequest) -> Result<LiveChannel, String> {
        config.tx.validate()?;
        config.rx.validate()?;
        validate_tx_dl(config.format, config.tx_dl)?;
        if config.tx == config.rx {
            return Err("Use different CAN IDs for transmit and Flow Control".into());
        }
        if !(1..=MAX_PAYLOAD).contains(&config.payload.len()) {
            return Err("Enter an ISO-TP payload of 1–65536 bytes".into());
        }
        if !(1..=120_000).contains(&config.timeout_ms) {
            return Err("Set a transfer timeout between 1 and 120000 ms".into());
        }
        let live = self.channels.get(&config.channel).ok_or("Start capture on the selected CAN channel")?;
        if live.settings.listen_only {
            return Err("This channel is listen-only".into());
        }
        if config.format == FrameFormat::Fd && live.settings.mode != FrameFormat::Fd {
            return Err("Select a CAN FD channel or send in CAN format".into());
        }
        if config.format == FrameFormat::Classical && config.brs {
            return Err("Bit rate switching requires CAN FD".into());
        }
        Ok(live.clone())
    }

    pub fn send(&mut self, config: SendRequest) -> Result<u64, String> {
        let live = self.validate(&config)?;
        if self.busy(config.channel) {
            return Err("An ISO-TP transfer is already active on this channel".into());
        }
        let id = self.queue(config, live, Instant::now(), None);
        self.wake();
        Ok(id)
    }

    fn queue(&mut self, config: SendRequest, live: LiveChannel, now: Instant, periodic: Option<u64>) -> u64 {
        let channel = config.channel;
        self.next_id += 1;
        let id = self.next_id;
        let tx_dl = tx_data_length(config.format, config.tx_dl);
        let (first, offset) = initial_frame(tx_dl, &config.payload);
        let mut job = Job {
            id,
            periodic,
            expires: now + Duration::from_millis(config.timeout_ms),
            config,
            live,
            result: SendResult { status: Status::Sending, done: false, detail: None },
            transfer: RequestTransfer::new(offset, tx_dl),
            flow_window: None,
            ticket: None,
            final_fragment: None,
            early_flow: Vec::new(),
            dispatch: None,
        };
        job.queue(first);
        if let Some(previous) = self.jobs.insert(channel, job) {
            self.remember(channel, previous);
        }
        id
    }

    pub fn start_periodic(&mut self, config: SendRequest, period_ms: u64, now: Instant) -> Result<u64, String> {
        self.validate(&config)?;
        let interval = Duration::from_millis(period_ms);
        if period_ms < 10 || now.checked_add(interval).is_none() {
            return Err("Enter a valid period of at least 10 ms".into());
        }
        self.next_id += 1;
        let id = self.next_id;
        self.periodic.insert(id, PeriodicSend { config, interval, next_at: now, last: None });
        self.wake();
        Ok(id)
    }

    pub fn periodic_result(&self, id: u64) -> Option<PeriodicResult> {
        let send = self.periodic.get(&id)?;
        let job = self.jobs.get(&send.config.channel).filter(|job| job.periodic == Some(id));
        Some(PeriodicResult {
            current: job.filter(|job| !job.result.done).map(|job| job.result.clone()),
            last: job.filter(|job| job.result.done).map(|job| job.result.clone()).or_else(|| send.last.clone()),
        })
    }

    pub fn stop_periodic(&mut self, id: u64) {
        let Some(send) = self.periodic.remove(&id) else { return };
        if let Some(job) = self.jobs.get_mut(&send.config.channel).filter(|job| job.periodic == Some(id)) {
            job.sync_send();
            job.finish(Status::Cancelled, None);
        }
    }

    pub fn result(&self, channel: u32, id: u64) -> Option<SendResult> {
        self.jobs.get(&channel).filter(|job| job.id == id).map(|job| job.result.clone()).or_else(|| {
            self.completed.iter().find(|(handle, transfer, _)| *handle == channel && *transfer == id)
                .map(|(_, _, result)| result.clone())
        })
    }

    pub fn cancel(&mut self, channel: u32, id: u64) {
        if let Some(job) = self.jobs.get_mut(&channel).filter(|job| job.id == id) {
            job.sync_send();
            job.finish(Status::Cancelled, None);
        }
    }

    // The first result says whether UDS should skip this frame. The second is
    // the original payload when the last fragment reached the capture callback.
    pub fn frame(&mut self, channel: u32, frame: &CanFrame, boundary: FrameBoundary, local: bool) -> (bool, Option<&[u8]>) {
        let own_send = local && boundary.diagnostic.is_some_and(|id| id & SEND_TICKET != 0);
        let Some(job) = self.jobs.get_mut(&channel).filter(|job| job.live.instance == boundary.instance) else {
            return (own_send, None);
        };
        let (handled, payload) = if own_send && boundary.diagnostic == Some(job.id | SEND_TICKET) {
            job.sync_send();
            let completed = job.final_fragment.take_if(|last| {
                job.live.diagnostic_in_driver().is_some_and(|active| Arc::ptr_eq(last, &active))
            }).is_some();
            (true, completed.then_some(job.config.payload.as_slice()))
        } else if !local && frame.error.is_none() && frame.can_id == job.config.rx.id
            && frame.is_extended == job.config.rx.extended && frame.metadata.format == job.config.format
        {
            let handled = if let Ok(Packet::Flow(flow)) = parse(job.config.format, &frame.data) {
                job.sync_send();
                job.flow(boundary.at, flow)
            } else {
                false
            };
            (handled, None)
        } else {
            (false, None)
        };
        if handled {
            if let Some(wake) = &self.wake {
                let _ = wake.try_send(());
            }
        }
        (own_send || handled, payload)
    }

    pub fn advance(&mut self, now: Instant, diagnostic_busy: impl Fn(u32) -> bool) -> Vec<Dispatch> {
        let mut sends: Vec<_> = self.jobs.values_mut().filter_map(|job| {
            job.advance(now);
            job.dispatch.take()
        }).collect();
        let mut due: Vec<_> = self.periodic.iter_mut()
            .filter_map(|(&id, send)| send.take_due(now).map(|at| (at, id)))
            .collect();
        due.sort_unstable();
        for (_, id) in due {
            let config = &self.periodic[&id].config;
            let channel = config.channel;
            if self.busy(channel) || diagnostic_busy(channel) {
                continue;
            }
            let Some(live) = self.channels.get(&channel).cloned() else { continue };
            self.queue(config.clone(), live, now, Some(id));
            sends.extend(self.jobs.get_mut(&channel).and_then(|job| job.dispatch.take()));
        }
        sends
    }

    pub fn next_send_at(&self) -> Option<Instant> {
        self.jobs.values().filter(|job| !job.result.done).filter_map(|job| job.transfer.next_at)
            .chain(self.periodic.values().map(|send| send.next_at))
            .min()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::can_communication::{ChannelSettings, FrameMetadata};

    fn channel() -> LiveChannel {
        LiveChannel::new(ChannelSettings {
            mode: FrameFormat::Classical,
            bitrate: 500_000,
            data_bitrate: None,
            timing: Default::default(),
            listen_only: false,
        })
    }

    fn request() -> SendRequest {
        SendRequest {
            channel: 1,
            tx: Endpoint { id: 0x700, extended: false },
            rx: Endpoint { id: 0x708, extended: false },
            format: FrameFormat::Classical,
            brs: false,
            tx_dl: None,
            padding: None,
            timeout_ms: 15_000,
            payload: (0..12).collect(),
        }
    }

    fn complete(dispatch: &Dispatch, at: Instant) {
        assert!(dispatch.ticket.begin(at));
        dispatch.ticket.complete(at, Ok(()));
    }

    #[test]
    fn reserved_flow_status_aborts_before_any_consecutive_frame() {
        let mut sender = Sender::default();
        let live = channel();
        let instance = live.instance;
        sender.open(1, live);
        let id = sender.send(request()).unwrap();
        let at = Instant::now();
        let first = sender.advance(at, |_| false).pop().unwrap();
        complete(&first, at);
        let flow = CanFrame {
            can_id: 0x708, is_extended: false, data: vec![0x33, 0, 0],
            metadata: FrameMetadata::default(), timestamp_ms: None, error: None,
        };
        let boundary = FrameBoundary { instance, at, diagnostic: None, send_started: None };
        sender.frame(1, &flow, boundary, false);
        assert!(sender.result(1, id).unwrap().status == Status::Failed);
        assert!(sender.advance(at, |_| false).is_empty());
    }

    #[test]
    fn one_shot_and_periodic_fd_sends_honor_tx_dl() {
        for periodic in [false, true] {
            let mut sender = Sender::default();
            let mut settings = channel().settings;
            settings.mode = FrameFormat::Fd;
            let live = LiveChannel::new(settings);
            let instance = live.instance;
            sender.open(1, live);

            let mut request = request();
            request.tx_dl = Some(16);
            assert!(sender.send(request.clone()).is_err(), "CAN requires an eight-byte TX_DL");
            request.format = FrameFormat::Fd;
            request.tx_dl = Some(9);
            assert!(sender.start_periodic(request.clone(), 100, Instant::now()).is_err());
            request.tx_dl = Some(16);
            request.payload = (0..35).collect();
            let now = if periodic {
                let now = Instant::now();
                sender.start_periodic(request.clone(), 100, now).unwrap();
                now
            } else {
                sender.send(request.clone()).unwrap();
                Instant::now()
            };
            let at = |ms| now + Duration::from_millis(ms);
            let first = sender.advance(now, |_| false).pop().unwrap();
            assert_eq!(first.frame.metadata.format, FrameFormat::Fd);
            assert_eq!(first.frame.data.len(), 16);
            assert_eq!(&first.frame.data[2..], &request.payload[..14]);
            complete(&first, at(1));
            let flow = CanFrame {
                can_id: request.rx.id, is_extended: false, data: vec![0x30, 0, 0],
                metadata: FrameMetadata::fd(false, false), timestamp_ms: None, error: None,
            };
            assert!(sender.frame(1, &flow, FrameBoundary {
                instance, at: at(2), diagnostic: None, send_started: None,
            }, false).0);
            let next = sender.advance(at(2), |_| false).pop().unwrap();
            assert_eq!(next.frame.data[0], 0x21);
            assert_eq!(&next.frame.data[1..], &request.payload[14..29]);
            complete(&next, at(3));
            let last = sender.advance(at(3), |_| false).pop().unwrap();
            assert_eq!(last.frame.data[0], 0x22);
            assert_eq!(&last.frame.data[1..], &request.payload[29..]);
        }
    }

    #[test]
    fn periodic_sends_skip_busy_ticks_and_stop_only_their_own_transfer() {
        let mut sender = Sender::default();
        let live = channel();
        let instance = live.instance;
        sender.open(1, live);
        let now = Instant::now();
        let at = |ms| now + Duration::from_millis(ms);
        assert!(sender.start_periodic(request(), 9, now).is_err());
        let id = sender.start_periodic(request(), 100, now).unwrap();
        let first = sender.advance(now, |_| false).pop().unwrap();
        assert_eq!(first.frame.data, [0x10, 12, 0, 1, 2, 3, 4, 5]);
        complete(&first, at(1));

        assert!(sender.advance(at(100), |_| false).is_empty());
        assert!(sender.advance(at(200), |_| false).is_empty());
        let current = sender.periodic_result(id).unwrap().current.unwrap();
        assert!(current.status == Status::WaitingFlowControl);

        let flow = CanFrame {
            can_id: 0x708,
            is_extended: false,
            data: vec![0x30, 0, 0],
            metadata: FrameMetadata::default(),
            timestamp_ms: None,
            error: None,
        };
        assert!(sender.frame(1, &flow, FrameBoundary {
            instance, at: at(225), diagnostic: None, send_started: None,
        }, false).0);
        let last = sender.advance(at(225), |_| false).pop().unwrap();
        assert_eq!(last.frame.data, [0x21, 6, 7, 8, 9, 10, 11]);
        complete(&last, at(226));
        assert!(sender.advance(at(299), |_| false).is_empty());
        assert_eq!(sender.next_send_at(), Some(at(300)));
        assert!(sender.periodic_result(id).unwrap().last.unwrap().status == Status::Sent);
        assert!(sender.advance(at(300), |channel| channel == 1).is_empty(), "A UDS exchange has priority");
        assert!(sender.advance(at(399), |_| false).is_empty());

        let next = sender.advance(at(400), |_| false).pop().unwrap();
        assert_eq!(next.frame.data, first.frame.data);
        sender.stop_periodic(id);
        assert!(!next.ticket.begin(at(401)), "Stopping cancels a send already dispatched to the worker");
        assert!(sender.advance(at(500), |_| false).is_empty());
        assert!(sender.periodic_result(id).is_none());

        let id = sender.start_periodic(request(), 100, at(600)).unwrap();
        let manual = sender.send(request()).unwrap();
        sender.stop_periodic(id);
        assert!(!sender.result(1, manual).unwrap().done, "Stopping a schedule leaves a manual send alone");
    }

    #[test]
    fn late_ticks_do_not_catch_up_and_capture_restart_leaves_schedules_stopped() {
        let mut sender = Sender::default();
        sender.open(1, channel());
        let now = Instant::now();
        let at = |ms| now + Duration::from_millis(ms);
        let id = sender.start_periodic(request(), 100, now).unwrap();
        let mut dispatches = sender.advance(at(350), |_| false);
        assert_eq!(dispatches.len(), 1);
        assert_eq!(sender.next_send_at(), Some(at(400)));
        let first = dispatches.pop().unwrap();
        complete(&first, at(351));
        assert!(sender.advance(at(400), |_| false).is_empty());

        let mut dispatches = sender.advance(at(1400), |_| false);
        assert_eq!(dispatches.len(), 1);
        let last = sender.periodic_result(id).unwrap().last.unwrap();
        assert!(last.status == Status::Failed);
        assert_eq!(last.detail.as_deref(), Some("Timed out waiting for Flow Control"));
        let next = dispatches.pop().unwrap();

        sender.stop_capture();
        assert!(!next.ticket.begin(at(1401)));
        assert!(sender.periodic_result(id).is_none());
        sender.start_capture();
        sender.open(1, channel());
        assert!(sender.advance(at(1500), |_| false).is_empty());
        assert!(sender.next_send_at().is_none());
    }

    #[test]
    fn periodic_schedules_survive_channel_reopen_but_not_channel_removal() {
        let mut sender = Sender::default();
        let original = channel();
        let original_instance = original.instance;
        sender.open(1, original);
        let now = Instant::now();
        let at = |ms| now + Duration::from_millis(ms);
        let mut request = request();
        request.payload = vec![0x22];
        let id = sender.start_periodic(request, 100, now).unwrap();
        let first = sender.advance(now, |_| false).pop().unwrap();
        complete(&first, at(1));
        assert!(sender.advance(at(1), |_| false).is_empty());

        sender.close(1, Some(original_instance));
        assert!(sender.periodic_result(id).is_some());
        assert!(sender.advance(at(100), |_| false).is_empty());

        let reopened = channel();
        sender.open(1, reopened.clone());
        assert!(sender.advance(at(199), |_| false).is_empty());
        let resumed = sender.advance(at(200), |_| false).pop().unwrap();
        assert_eq!(resumed.live.instance, reopened.instance);

        sender.remove(1);
        assert!(sender.periodic_result(id).is_none());
    }
}
