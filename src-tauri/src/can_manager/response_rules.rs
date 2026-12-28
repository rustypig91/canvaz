//! One-shot responses. Only original RX callbacks enter receive(). The TX worker
//! takes the capture lock only after releasing its queue, never during a write.
use super::{encode_dbc_transmission, CanFrame, FrameFormat, ManagerShared, TxConfirmation, TxFormat};
use crate::can_communication::{validate_channel_frame, FrameBoundary, LiveChannel, TxReceipt};
use crate::project::ResponseRule;
use crate::sim_generator::SignalGen;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

const MAX_RULES: usize = 32;
const MAX_PENDING: u32 = 128;
const HISTORY: usize = 16;

#[derive(Deserialize)]
pub(crate) struct Arm {
    rule: ResponseRule,
    capture_id: u64,
    source: u32,
    output: u32,
    entry_id: String,
    #[serde(flatten)]
    tx: TxFormat,
    target: Target,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Target {
    Raw {
        can_id: u32,
        is_extended: bool,
        data: Vec<u8>,
    },
    Message {
        revision: u32,
        message_id: u32,
        signal_values: HashMap<String, f64>,
        generators: HashMap<String, SignalGen>,
    },
}

#[derive(Default)]
pub(crate) struct Responses {
    running: bool,
    live: HashMap<u32, LiveChannel>,
    rules: HashMap<String, Run>,
}

struct Run {
    rule: ResponseRule,
    source: u32,
    output: u32,
    revision: Option<u32>,
    frame: CanFrame,
    armed_at: Instant,
    active: Arc<AtomicBool>,
    admitted: VecDeque<Instant>,
    dispatched: VecDeque<Instant>,
    last: Option<Instant>,
    status: Snapshot,
}

#[derive(Clone, Serialize, Default)]
pub(crate) struct Snapshot {
    id: String,
    armed: bool,
    reason: String,
    matched: u64,
    accepted: u64,
    throttled: u64,
    failed: u64,
    pending: u32,
    events: VecDeque<Event>,
}

#[derive(Clone, Serialize)]
struct Event {
    sequence: u64,
    source: u32,
    can_id: u32,
    data: Vec<u8>,
    result: String,
    #[serde(skip)]
    confirmation: Option<TxReceipt>,
}

pub(crate) struct Ticket {
    shared: Weak<Mutex<ManagerShared>>,
    active: Arc<AtomicBool>,
    id: String,
    request: Box<Event>,
    pub(crate) due: Instant,
}

impl ResponseRule {
    fn validate(&self) -> Result<(), String> {
        let max = if self.is_extended { 0x1fff_ffff } else { 0x7ff };
        if self.id.is_empty() || self.id.len() > 128 || self.entry_id.is_empty() {
            return Err("Missing or invalid rule or frame reference".into());
        }
        if self.can_id > max || self.id_mask > max {
            return Err("CAN ID or mask is outside the selected width".into());
        }
        if self.value.len() != self.mask.len() || self.mask.len() > if self.format == FrameFormat::Fd { 64 } else { 8 } {
            return Err("Check the payload length and byte masks".into());
        }
        if self.delay_ms > 60000
            || self.cooldown_ms > 60000
            || !(1..=1000).contains(&self.max_rate)
            || !(1..=64).contains(&self.max_pending)
        {
            return Err("Use 0–60000 ms, 1–1000 replies/s and 1–64 pending replies".into());
        }
        Ok(())
    }

    fn matches(&self, frame: &CanFrame) -> bool {
        frame.error.is_none()
            && self.is_extended == frame.is_extended
            && self.format == frame.metadata.format
            && (frame.can_id ^ self.can_id) & self.id_mask == 0
            && self
                .mask
                .iter()
                .zip(&self.value)
                .enumerate()
                .all(|(i, (&mask, &value))| mask == 0 || frame.data.get(i).is_some_and(|byte| (byte ^ value) & mask == 0))
    }
}

impl ManagerShared {
    pub(crate) fn arm_response(&mut self, cmd: Arm) -> Result<(), String> {
        let Arm {
            rule,
            capture_id,
            source,
            output,
            entry_id,
            tx,
            target,
        } = cmd;
        rule.validate()?;
        if !self.responses.running || self.capture_id != capture_id {
            return Err("Start capture before arming a rule".into());
        }
        let input = self.channels.get(&source).ok_or("Source channel missing")?;
        let out = self.channels.get(&output).ok_or("Output channel missing")?;
        if entry_id != rule.entry_id || rule.channel != format!("{}:{}", input.info.backend, input.info.name) {
            return Err("The channel or response frame changed. Review the rule.".into());
        }
        let rx = self.responses.live.get(&source).ok_or("Source channel closed or disabled")?;
        if !rx.response_safe() {
            return Err("Cannot exclude local echoes on this source".into());
        }
        if rule.format == FrameFormat::Fd && rx.settings.mode != FrameFormat::Fd {
            return Err("Enable CAN FD on the source channel".into());
        }
        let live = self.responses.live.get(&output).ok_or("Output channel closed or disabled")?;
        if !live.running() {
            return Err("Output channel closed".into());
        }
        let (frame, revision) = match target {
            Target::Raw { can_id, is_extended, data } => (
                CanFrame {
                    can_id,
                    is_extended,
                    data,
                    error: None,
                    timestamp_ms: None,
                    metadata: tx.metadata(FrameFormat::Classical),
                },
                None,
            ),
            Target::Message {
                revision,
                message_id,
                signal_values,
                generators,
            } => {
                let dbc = self.message_dbc(output, Some(revision))?;
                if out.dbc.as_ref().map(|d| d.revision) != Some(revision) {
                    return Err("DBC changed. Restart capture and review the frame.".into());
                }
                let message = dbc.messages.get(&message_id).ok_or("Response message is missing")?;
                let (mut frame, generator) = encode_dbc_transmission(message, &signal_values, &generators, tx)?;
                // Match manual Send once, including t=0 counters and checksums.
                if let Some(mut generate) = generator {
                    frame.data = generate();
                }
                (frame, Some(revision))
            }
        };
        validate_channel_frame(live.settings, frame.metadata)?;
        frame.validate_transmit()?;
        let same_bus = source == output
            || (input.info.backend == "virtual"
                && out.info.backend == "virtual"
                && input.info.name.strip_suffix(['A', 'B', 'C', 'D']) == out.info.name.strip_suffix(['A', 'B', 'C', 'D']));
        if same_bus && rule.matches(&frame) {
            return Err("This reply matches its own request. Change the ID or payload filter.".into());
        }
        let rules = &mut self.responses.rules;
        if rules.get(&rule.id).is_some_and(|r| r.status.armed) {
            return Err("Rule already armed".into());
        }
        if rules.len() >= MAX_RULES && !rules.contains_key(&rule.id) {
            let old = rules
                .iter()
                .find(|(_, r)| !r.status.armed)
                .map(|(id, _)| id.clone())
                .ok_or("At most 32 rules can be armed")?;
            rules.remove(&old);
        }
        let status = Snapshot {
            id: rule.id.clone(),
            armed: true,
            ..Default::default()
        };
        rules.insert(
            rule.id.clone(),
            Run {
                rule,
                source,
                output,
                revision,
                frame,
                armed_at: Instant::now(),
                active: Arc::new(AtomicBool::new(true)),
                admitted: VecDeque::new(),
                dispatched: VecDeque::new(),
                last: None,
                status,
            },
        );
        Ok(())
    }
}

impl Run {
    fn cancel(&mut self, reason: &str) {
        if !self.status.armed {
            return;
        }
        self.active.store(false, Ordering::Release);
        self.status.armed = false;
        self.status.reason = reason.into();
        self.status.pending = 0;
        for event in &mut self.status.events {
            if event.result == "Pending" {
                event.result = "Cancelled".into();
            }
        }
    }

    fn outcome(&mut self, request: &Event, result: &str, confirmation: Option<TxReceipt>) {
        // A burst can rotate a pending request out of the visible history.
        // Keep its source when the write completes after that burst.
        let events = &mut self.status.events;
        if let Some(index) = events.iter().position(|e| e.sequence == request.sequence) {
            events.remove(index);
        }
        events.truncate(HISTORY - 1);
        events.push_front(Event {
            result: result.into(),
            confirmation,
            ..request.clone()
        });
    }
}

fn at_limit(times: &mut VecDeque<Instant>, at: Instant, max: u32) -> bool {
    while times
        .front()
        .is_some_and(|t| at.saturating_duration_since(*t) >= Duration::from_secs(1))
    {
        times.pop_front();
    }
    times.len() >= max as usize
}

impl Responses {
    pub(super) fn start(&mut self) {
        self.rules.clear();
        self.running = true;
    }

    // Only the user's armed selection survives a deliberate stop. Take it under
    // the same lock as cancellation so a stale UI poll cannot revive a lost channel.
    pub(crate) fn stop(&mut self) -> Vec<String> {
        self.running = false;
        let mut armed = Vec::new();
        for run in self.rules.values_mut().filter(|run| run.status.armed) {
            armed.push(run.rule.id.clone());
            run.cancel("Capture stopped");
        }
        armed
    }

    pub(super) fn open(&mut self, handle: u32, live: LiveChannel) {
        self.close(handle, None);
        self.live.insert(handle, live);
    }

    pub(crate) fn close(&mut self, handle: u32, instance: Option<u64>) {
        if instance.is_some_and(|id| self.live.get(&handle).is_none_or(|live| live.instance != id)) {
            return;
        }
        self.live.remove(&handle);
        for run in self.rules.values_mut().filter(|r| r.source == handle || r.output == handle) {
            run.cancel("Channel disconnected or disabled");
        }
    }

    pub(super) fn dbc_changed(&mut self, handle: u32) {
        for run in self.rules.values_mut().filter(|r| r.output == handle && r.revision.is_some()) {
            run.cancel("DBC changed. Review the response.");
        }
    }

    pub(crate) fn disarm(&mut self, id: Option<&str>) {
        for run in self.rules.values_mut().filter(|r| id.is_none_or(|id| r.rule.id == id)) {
            run.cancel("");
        }
    }

    pub(crate) fn snapshot(&self) -> Vec<Snapshot> {
        self.rules
            .values()
            .map(|run| {
                let mut s = run.status.clone();
                for e in &mut s.events {
                    if e.confirmation.take().is_some_and(|c| c.confirmed()) {
                        e.result = "Adapter confirmed".into();
                    }
                }
                s
            })
            .collect()
    }

    pub(super) fn receive(
        &mut self,
        shared: &Arc<Mutex<ManagerShared>>,
        source: u32,
        boundary: FrameBoundary,
        sequence: u64,
        raw: &CanFrame,
    ) -> Vec<(LiveChannel, Ticket)> {
        let mut tickets = Vec::new();
        if !self.running || self.rules.is_empty() {
            return tickets;
        }
        let Some(input) = self.live.get(&source).filter(|live| live.instance == boundary.instance) else {
            return tickets;
        };
        let mut pending = self.rules.values().map(|r| r.status.pending).sum::<u32>();
        let at = boundary.at;
        for run in self
            .rules
            .values_mut()
            .filter(|r| r.status.armed && r.source == source && at >= r.armed_at)
        {
            if !input.response_safe() {
                run.cancel("Cannot exclude local echoes");
                continue;
            }
            let rule = &run.rule;
            if !rule.matches(raw) {
                continue;
            }
            let status = &mut run.status;
            status.matched += 1;
            let result = if run
                .last
                .is_some_and(|t| at.saturating_duration_since(t) < Duration::from_millis(rule.cooldown_ms.into()))
            {
                "Cooldown"
            } else if pending >= MAX_PENDING || status.pending >= rule.max_pending {
                "Queue full"
            } else if at_limit(&mut run.admitted, at, rule.max_rate) {
                "Rate limit"
            } else {
                "Pending"
            };
            status.events.truncate(HISTORY - 1);
            status.events.push_front(Event {
                sequence,
                source,
                can_id: raw.can_id,
                data: raw.data.clone(),
                result: result.into(),
                confirmation: None,
            });
            if result != "Pending" {
                status.throttled += 1;
                continue;
            }
            run.last = Some(at);
            run.admitted.push_back(at);
            status.pending += 1;
            pending += 1;
            tickets.push((
                self.live[&run.output].clone(),
                Ticket {
                    shared: Arc::downgrade(shared),
                    active: run.active.clone(),
                    id: rule.id.clone(),
                    request: Box::new(status.events[0].clone()),
                    due: at + Duration::from_millis(rule.delay_ms.into()),
                },
            ));
        }
        tickets
    }
}

impl Ticket {
    pub(crate) fn cancelled(&self) -> bool {
        !self.active.load(Ordering::Acquire)
    }

    /// The transition from pending to in-driver is serialized with disarm,
    /// channel teardown and DBC replacement, including jobs already in ReadyTx.
    pub(crate) fn begin(&self, instance: u64, now: Instant) -> Option<CanFrame> {
        let shared = self.shared.upgrade()?;
        let mut state = shared.lock().ok()?;
        let state = &mut *state;
        let responses = &mut state.responses;
        let run = responses.rules.get_mut(&self.id)?;
        if self.cancelled() || !Arc::ptr_eq(&run.active, &self.active) || !responses.running || now < self.due {
            return None;
        }
        let output = responses.live.get(&run.output)?;
        let valid = instance == output.instance
            && output.running()
            && responses.live.get(&run.source)?.response_safe()
            && validate_channel_frame(output.settings, run.frame.metadata).is_ok()
            && run.revision.is_none_or(|rev| {
                state
                    .channels
                    .get(&run.output)
                    .and_then(|c| c.dbc.as_ref())
                    .is_some_and(|dbc| dbc.revision == rev)
            });
        if !valid {
            run.status.failed += 1;
            run.outcome(&self.request, "Channel or DBC changed", None);
            run.cancel("Channel or DBC changed");
            return None;
        }
        run.status.pending -= 1;
        if at_limit(&mut run.dispatched, now, run.rule.max_rate) {
            run.status.throttled += 1;
            run.outcome(&self.request, "Dispatch rate limit", None);
            return None;
        }
        run.dispatched.push_back(now);
        run.outcome(&self.request, "Writing", None);
        Some(run.frame.clone())
    }

    pub(crate) fn complete(self, result: &Result<(), String>, confirmation: Option<&TxConfirmation>) {
        let Some(shared) = self.shared.upgrade() else { return };
        let Ok(mut state) = shared.lock() else { return };
        let Some(run) = state
            .responses
            .rules
            .get_mut(&self.id)
            .filter(|r| Arc::ptr_eq(&r.active, &self.active))
        else {
            return;
        };
        match result {
            Ok(()) => {
                run.status.accepted += 1;
                run.outcome(&self.request, "TX accepted", confirmation.map(TxConfirmation::receipt));
            }
            Err(error) => {
                run.status.failed += 1;
                run.outcome(&self.request, &format!("Failed · {error}"), None);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::can_communication::{ChannelSettings, FrameMetadata};
    use crate::can_manager::{make_frame_callback, ChannelInfo, PendingCapture, Protocol, Transport};
    use crate::project::Project;
    use serde_json::json;

    type Shared = Arc<Mutex<ManagerShared>>;

    fn project() -> Project {
        Project::load(concat!(env!("CARGO_MANIFEST_DIR"), "/../examples/debug/response-rules.canvaz")).unwrap()
    }

    fn arm() -> Arm {
        let project = project();
        let reply = &project.simulate_raw_frames[2];
        // Saved frames can include unused editor bytes. Match Transmit's wire payload.
        let data = &reply.data[..usize::from(reply.dlc)];
        serde_json::from_value(json!({
            "rule": project.response_rules[0], "capture_id": 1, "source": 2, "output": 2,
            "entry_id": reply.entry_id, "format": "classical", "brs": false,
            "target": {"kind":"raw", "can_id":reply.can_id, "is_extended":reply.is_extended, "data":data}
        }))
        .unwrap()
    }

    fn request() -> CanFrame {
        CanFrame {
            can_id: 0x100,
            is_extended: false,
            data: vec![1, 0],
            metadata: Default::default(),
            timestamp_ms: None,
            error: None,
        }
    }

    fn settings() -> ChannelSettings {
        ChannelSettings {
            mode: FrameFormat::Fd,
            listen_only: false,
            bitrate: 500000,
            data_bitrate: Some(2000000),
            timing: Default::default(),
        }
    }

    fn fixture() -> Shared {
        let mut state = ManagerShared::new();
        for (i, ch) in project().channels.into_iter().enumerate() {
            let handle = i as u32 + 1;
            state.register_channel_info(
                handle,
                ChannelInfo {
                    backend: ch.backend.clone(),
                    name: ch.name,
                    capabilities: None,
                },
            );
            state.index_to_handle.insert((ch.backend, i as u8), handle);
            state.responses.open(handle, LiveChannel::new(settings()));
        }
        state.finish_capture();
        Arc::new(Mutex::new(state))
    }

    fn receive(shared: &Shared, at: Instant, sequence: u64) -> Option<Ticket> {
        let mut state = shared.lock().unwrap();
        let instance = state.responses.live[&2].instance;
        let boundary = FrameBoundary {
            instance,
            at,
            diagnostic: None,
            send_started: None,
        };
        state
            .responses
            .receive(shared, 2, boundary, sequence, &request())
            .pop()
            .map(|(_, t)| t)
    }

    #[test]
    fn exact_width_format_mask_and_missing_bytes() {
        let mut r = arm().rule;
        let mut f = request();
        r.can_id = 0x10f;
        r.id_mask = 0x7f0;
        r.mask = vec![0x0f, 0, 0x80];
        r.value = vec![1, 42, 0];
        assert!(!r.matches(&f));
        f.data = vec![0xf1, 1, 0x7f];
        assert!(r.matches(&f));
        f.data[2] = 128;
        assert!(!r.matches(&f));
        r.mask[2] = 0;
        f.data.truncate(1);
        assert!(r.matches(&f));
        f.is_extended = true;
        assert!(!r.matches(&f));
        r.is_extended = true;
        f.metadata = FrameMetadata::fd(true, false);
        assert!(!r.matches(&f));
        r.format = FrameFormat::Fd;
        r.id_mask = 0x1fffffff;
        r.can_id = 0x1fffffff;
        f.can_id = r.can_id;
        r.mask.resize(64, 0);
        r.value.resize(64, 0);
        r.mask[63] = 255;
        assert!(r.validate().is_ok());
        assert!(!r.matches(&f));
        f.data.resize(64, 0);
        assert!(r.matches(&f));
        r.is_extended = false;
        assert!(r.validate().is_err());
    }

    #[test]
    fn callbacks_only_count_original_rx_once() {
        let shared = fixture();
        shared.lock().unwrap().arm_response(arm()).unwrap();
        let instance = shared.lock().unwrap().responses.live[&2].instance;
        let boundary = FrameBoundary {
            instance,
            at: Instant::now(),
            diagnostic: None,
            send_started: None,
        };
        let rx = make_frame_callback("virtual".into(), shared.clone(), "rx");
        make_frame_callback("virtual".into(), shared.clone(), "tx")(1, request(), boundary);
        rx(0, request(), boundary);
        rx(
            1,
            CanFrame {
                error: Some("Bus error".into()),
                ..request()
            },
            boundary,
        );
        rx(
            1,
            CanFrame {
                data: vec![2],
                ..request()
            },
            boundary,
        );
        rx(1, request(), boundary);
        let mut state = shared.lock().unwrap();
        for transport in [Transport::IsoTp, Transport::J1939] {
            let sequence = state.next_frame_sequence;
            state.capture(PendingCapture {
                handle: 2,
                protocol: Protocol::None,
                dbc: None,
                raw: request(),
                sequence,
                direction: "rx",
                reassembled: Some(transport),
                captured_at: Instant::now(),
                confirmation: None,
            });
        }
        let status = &state.responses.snapshot()[0];
        assert_eq!((status.matched, status.pending, status.events[0].sequence), (1, 1, 5));
    }

    #[test]
    fn fake_clock_bounds_bursts_and_distinguishes_driver_outcomes() {
        let shared = fixture();
        let mut cmd = arm();
        cmd.rule.cooldown_ms = 10;
        cmd.rule.max_rate = 2;
        cmd.rule.max_pending = 2;
        shared.lock().unwrap().arm_response(cmd).unwrap();
        let instance = shared.lock().unwrap().responses.live[&2].instance;
        let now = Instant::now();
        let ms = |n| now + Duration::from_millis(n);
        let a = receive(&shared, now, 1).unwrap();
        assert!(receive(&shared, ms(9), 2).is_none());
        let b = receive(&shared, ms(10), 3).unwrap();
        for seq in 4..1004 {
            assert!(receive(&shared, ms(20), seq).is_none());
        }
        let snapshot = shared.lock().unwrap().responses.snapshot().pop().unwrap();
        assert_eq!((snapshot.pending, snapshot.throttled, snapshot.events.len()), (2, 1001, HISTORY));
        assert_eq!(snapshot.events[0].result, "Queue full");
        let mut writes = Vec::new();
        assert!(a.begin(instance, ms(499)).is_none());
        writes.push(a.begin(instance, ms(500)).unwrap().data);
        a.complete(&Ok(()), None);
        writes.push(b.begin(instance, ms(510)).unwrap().data);
        b.complete(&Err("driver busy".into()), None);
        let recent = shared.lock().unwrap().responses.snapshot().pop().unwrap().events;
        assert_eq!((recent[0].sequence, recent[1].sequence), (3, 1));
        assert!(recent[0].result.contains("driver busy"));
        assert_eq!(writes, vec![vec![129, 0]; 2]);
        assert!(receive(&shared, ms(999), 1004).is_none());
        let c = receive(&shared, ms(1000), 1005).unwrap();
        let frame = c.begin(instance, ms(1500)).unwrap();
        let (confirmation, confirm) = TxConfirmation::simulated(&frame);
        c.complete(&Ok(()), Some(&confirmation));
        let snapshot = || shared.lock().unwrap().responses.snapshot().pop().unwrap();
        assert_eq!(snapshot().events[0].result, "TX accepted");
        confirm(123);
        assert_eq!(snapshot().events[0].result, "Adapter confirmed");
        assert_eq!((snapshot().accepted, snapshot().failed, snapshot().pending), (2, 1, 0));
    }

    #[test]
    fn aggregate_limit_survives_rearming_and_dispatch_rate_bounds_late_jobs() {
        let shared = fixture();
        let instance = shared.lock().unwrap().responses.live[&2].instance;
        for id in ["one", "two", "three"] {
            let mut cmd = arm();
            cmd.rule.id = id.into();
            cmd.rule.max_pending = 64;
            cmd.rule.cooldown_ms = 0;
            cmd.rule.max_rate = 100;
            shared.lock().unwrap().arm_response(cmd).unwrap();
        }
        let now = Instant::now();
        for seq in 1..=100 {
            receive(&shared, now, seq);
        }
        let status = shared.lock().unwrap().responses.snapshot();
        assert_eq!(status.iter().map(|s| s.pending).sum::<u32>(), MAX_PENDING);
        assert_eq!(status.iter().map(|s| s.throttled).sum::<u64>(), 300 - u64::from(MAX_PENDING));
        shared.lock().unwrap().responses.disarm(None);
        let mut cmd = arm();
        cmd.rule.max_rate = 1;
        shared.lock().unwrap().arm_response(cmd).unwrap();
        let now = Instant::now();
        let first = receive(&shared, now, 101).unwrap();
        let second = receive(&shared, now + Duration::from_secs(1), 102).unwrap();
        assert!(first.begin(instance, second.due).is_some());
        first.complete(&Ok(()), None);
        assert!(second.begin(instance, second.due).is_none());
        assert_eq!(shared.lock().unwrap().responses.rules["reply"].status.throttled, 1);
    }

    #[test]
    fn restart_only_resumes_armed_rules_and_never_replays_pending_requests() {
        let shared = fixture();
        let mut cmd = arm();
        cmd.rule.delay_ms = 500;
        let id = cmd.rule.id.clone();
        let instance = {
            let mut state = shared.lock().unwrap();
            let mut other = arm();
            other.rule.id = "other".into();
            state.arm_response(other).unwrap();
            state.responses.disarm(Some("other"));
            state.arm_response(cmd).unwrap();
            state.responses.live[&2].instance
        };
        let before_stop = Instant::now();
        let pending = receive(&shared, before_stop, 1).unwrap();
        {
            let mut state = shared.lock().unwrap();
            assert_eq!(state.responses.stop(), [id.clone()]);
            let stopped = &state.responses.rules[&id].status;
            assert_eq!(stopped.pending, 0);
            assert_eq!(stopped.events[0].result, "Cancelled");
            state.begin_capture();
            state.finish_capture();
            let mut next = arm();
            next.capture_id = state.capture_id;
            next.rule.delay_ms = 500;
            state.arm_response(next).unwrap();
        }
        assert!(receive(&shared, before_stop, 1).is_none());
        let fresh = receive(&shared, Instant::now(), 2).unwrap();
        assert!(pending.begin(instance, pending.due).is_none());
        assert!(fresh.begin(instance, fresh.due).is_some());
        let mut state = shared.lock().unwrap();
        state.responses.close(2, Some(instance));
        assert!(state.responses.stop().is_empty());
    }

    #[test]
    fn stale_jobs_never_cross_disarm_stop_disconnect_or_dbc_replacement() {
        let shared = fixture();
        let live = shared.lock().unwrap().responses.live[&2].clone();
        for mode in 0..4 {
            let mut cmd = arm();
            if mode == 3 {
                let dbc = Arc::new(
                    crate::dbc_parser::ParsedDbc::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../examples/debug/virtual-can.dbc")).unwrap(),
                );
                let mut state = shared.lock().unwrap();
                state.channels.get_mut(&2).unwrap().dbc = Some(dbc.clone());
                state.set_editor_dbc(2, Some(dbc.clone())).unwrap();
                cmd.target = Target::Message {
                    revision: dbc.revision,
                    message_id: 512,
                    signal_values: HashMap::new(),
                    generators: HashMap::new(),
                };
                cmd.tx.format = Some(FrameFormat::Fd);
            }
            shared.lock().unwrap().arm_response(cmd).unwrap();
            let ticket = receive(&shared, Instant::now(), 1).unwrap();
            {
                let mut state = shared.lock().unwrap();
                match mode {
                    0 => state.responses.disarm(None),
                    1 => {
                        state.responses.stop();
                        state.responses.start();
                    }
                    2 => {
                        state.responses.close(2, Some(live.instance));
                        state.responses.open(2, live.clone());
                    }
                    _ => {
                        state.channels.get_mut(&2).unwrap().dbc = None;
                    }
                }
            }
            assert!(ticket.begin(live.instance, ticket.due).is_none());
            assert!(shared.lock().unwrap().responses.snapshot().iter().all(|s| !s.armed));
        }
    }

    #[test]
    fn reject_invalid_limits_loops_and_unwritable_outputs() {
        let shared = fixture();
        let mut state = shared.lock().unwrap();
        let mut cmd = arm();
        cmd.rule.max_rate = 0;
        assert!(state.arm_response(cmd).is_err());
        let mut cmd = arm();
        cmd.rule.max_pending = 65;
        assert!(state.arm_response(cmd).is_err());
        for output in [1, 2] {
            let mut cmd = arm();
            cmd.output = output;
            cmd.rule.can_id = 0x200;
            cmd.rule.mask.clear();
            cmd.rule.value.clear();
            assert!(state.arm_response(cmd).unwrap_err().contains("own request"));
        }
        state.responses.open(
            2,
            LiveChannel::new(ChannelSettings {
                listen_only: true,
                ..settings()
            }),
        );
        assert!(state.arm_response(arm()).unwrap_err().contains("listen-only"));
        let mut cmd = arm();
        cmd.output = 1;
        state.arm_response(cmd).unwrap();
        state.responses.close(1, None);
        assert!(!state.responses.snapshot()[0].armed);
    }

    #[test]
    fn project_session_round_trip_preserves_arming_without_runtime_state() {
        let mut config = project();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("last-session.canvaz");
        assert!(!config.response_rules[0].armed);
        config.response_rules[0].armed = true;
        config.save(path.to_str().unwrap()).unwrap();
        let mut reopened = Project::load(path.to_str().unwrap()).unwrap();
        let rule = &reopened.response_rules[0];
        assert_eq!(rule.entry_id, reopened.simulate_raw_frames[2].entry_id);
        assert!(!reopened.has_changes(path.to_str().unwrap()));
        let saved = serde_json::to_value(rule).unwrap();
        assert_eq!(saved["armed"], true);
        assert!(saved.get("events").is_none() && saved.get("pending").is_none());
        assert!(serde_json::to_value(&reopened.response_rules[1]).unwrap().get("armed").is_none());
        assert!(reopened.simulate_raw_frames.iter().all(|f| !f.running));
        assert!(reopened.simulate_messages.iter().all(|m| !m.running));
        assert_eq!(reopened.response_rules[1].entry_id, reopened.simulate_messages[1].entry_id);
        reopened.response_rules[0].armed = false;
        assert!(reopened.has_changes(path.to_str().unwrap()));
        reopened.save(path.to_str().unwrap()).unwrap();
        assert!(!Project::load(path.to_str().unwrap()).unwrap().response_rules[0].armed);
    }

    #[cfg(all(debug_assertions, not(feature = "demo")))]
    fn virtual_pair(shared: &Shared) -> crate::can_communication::Can {
        use crate::can_communication::{Can, VirtualBackend};
        use crate::can_manager::{diagnostics, make_capture_callback, make_status_callback};
        let mut can = Can::new(
            VirtualBackend::default(),
            make_frame_callback("virtual".into(), shared.clone(), "rx"),
            make_capture_callback("virtual".into(), shared.clone(), "tx"),
            |_, message, _, _| panic!("{message}"),
            make_status_callback("virtual".into(), shared.clone()),
            diagnostics::channel_opened("virtual".into(), shared.clone()),
        );
        for index in 0..2 {
            can.open(index, settings(), None).unwrap();
        }
        can
    }

    #[cfg(all(debug_assertions, not(feature = "demo")))]
    fn wait_for_frames(shared: &Shared, count: u64) {
        let end = Instant::now() + Duration::from_secs(3);
        while shared.lock().unwrap().last_frame_sequence() < count {
            assert!(Instant::now() < end, "Expected {count} virtual CAN frames");
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    #[cfg(all(debug_assertions, not(feature = "demo")))]
    #[test]
    fn virtual_pair_is_silent_until_armed_and_replies_exactly_once() {
        let shared = fixture();
        let mut can = virtual_pair(&shared);
        can.send_once(0, request()).unwrap();
        wait_for_frames(&shared, 2);
        let mut cmd = arm();
        cmd.rule.delay_ms = 10;
        shared.lock().unwrap().arm_response(cmd).unwrap();
        can.send_once(0, request()).unwrap();
        wait_for_frames(&shared, 6);
        for index in 0..2 {
            can.close(index).unwrap();
        }
        let state = shared.lock().unwrap();
        assert_eq!(state.last_frame_sequence(), 6);
        let status = &state.responses.snapshot()[0];
        assert_eq!((status.matched, status.accepted), (1, 1));
        assert_eq!(state.channels[&1].frames.back().unwrap().data, [129, 0]);
    }

    #[cfg(all(debug_assertions, not(feature = "demo")))]
    #[test]
    fn example_dbc_request_triggers_one_decoded_fd_reply_for_the_motor_only() {
        use crate::dbc_parser::ParsedDbc;
        let project = project();
        let shared = fixture();
        let mut can = virtual_pair(&shared);
        for (index, channel) in project.channels.iter().enumerate() {
            let handle = index as u32 + 1;
            let dbc = Arc::new(ParsedDbc::new(channel.dbc_path.as_deref().unwrap()).unwrap());
            let mut state = shared.lock().unwrap();
            state.channels.get_mut(&handle).unwrap().dbc = Some(dbc.clone());
            state.set_editor_dbc(handle, Some(dbc)).unwrap();
        }
        let request = &project.simulate_messages[0];
        let reply = &project.simulate_messages[1];
        let rule = &project.response_rules[1];
        assert_eq!(request.channel, "virtual:Virtual CAN 1A");
        assert_eq!(reply.channel, rule.channel);
        let values =
            |entry: &crate::project::SimulateMessage| entry.signals.iter().map(|s| (s.name.clone(), s.value)).collect::<HashMap<_, _>>();
        let send = |signals| {
            let tx = TxFormat {
                format: request.format,
                brs: Some(request.brs),
            };
            let frame = ManagerShared::encode_message_once(&shared, 1, request.message_id, &signals, &HashMap::new(), tx, None).unwrap();
            can.send_once(0, frame).unwrap();
        };
        send(values(request));
        wait_for_frames(&shared, 2);
        let revision = shared.lock().unwrap().channels[&2].dbc.as_ref().unwrap().revision;
        let cmd = serde_json::from_value(json!({
            "rule": rule, "capture_id": 1, "source": 2, "output": 2, "entry_id": reply.entry_id,
            "format": reply.format, "brs": reply.brs,
            "target": {"kind":"message", "revision":revision, "message_id":reply.message_id,
                       "signal_values":values(reply), "generators":{}}
        }))
        .unwrap();
        shared.lock().unwrap().arm_response(cmd).unwrap();
        let mut inverter = values(request);
        inverter.insert("Sensor".into(), 2.0);
        send(inverter);
        wait_for_frames(&shared, 4);
        assert_eq!(shared.lock().unwrap().responses.snapshot()[0].matched, 0);
        send(values(request));
        wait_for_frames(&shared, 8);
        for index in 0..2 {
            can.close(index).unwrap();
        }
        let state = shared.lock().unwrap();
        let status = &state.responses.snapshot()[0];
        assert_eq!((status.matched, status.accepted), (1, 1));
        let frame = state.channels[&1].frames.back().unwrap();
        assert_eq!(frame.message_name.as_deref(), Some("MotorTemperature"));
        assert_eq!(
            (frame.can_id, frame.metadata.format, frame.metadata.brs),
            (0x301, FrameFormat::Fd, true)
        );
        assert_eq!(frame.data, [0x8a, 0x02]);
        assert_eq!(frame.signals[0].value, 65.0);
    }
}
