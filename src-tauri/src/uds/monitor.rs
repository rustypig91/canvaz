use std::collections::{BTreeMap, HashMap, VecDeque};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::can_communication::{CanFrame, FrameFormat};

use super::decode::{self, Decoded, Read};
use crate::isotp::{self, Assembly, Flow, Packet, FLOW_CONTROL_TIMEOUT};
use super::{CompletedTransfer, Endpoint, Input, Stamp, TargetConfig};

const HISTORY_LIMIT: usize = 256;
const HISTORY_AGE: Duration = Duration::from_secs(300);
pub(crate) const MAX_SOURCE_FRAMES: usize = 1280;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Direction {
    Request,
    Response,
}

impl Direction {
    fn index(self) -> usize {
        usize::from(self == Self::Response)
    }

    fn opposite(self) -> Self {
        match self {
            Self::Request => Self::Response,
            Self::Response => Self::Request,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum ResultKind {
    Request,
    Positive,
    Negative,
    Pending,
    Incomplete,
    Unknown,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Pairing {
    Awaiting,
    Matched,
    Suppressed,
    SendOnly,
    Unmatched,
    Uncertain,
}

#[derive(Clone, Serialize)]
pub(super) struct Message {
    pub id: u64,
    target: u32,
    target_name: String,
    channel: u32,
    channel_name: String,
    timestamp_ms: u64,
    endpoint: Endpoint,
    direction: Direction,
    local: bool,
    sid: Option<u8>,
    service: Option<&'static str>,
    service_sid: Option<u8>,
    result: ResultKind,
    pub pairing: Pairing,
    request_id: Option<u64>,
    latency_ms: Option<f64>,
    detail: Option<&'static str>,
    decoded: Option<Decoded>,
    payload: Vec<u8>,
    sequences: Vec<u64>,
    #[serde(skip)]
    sources_updated: bool,
    #[serde(skip)]
    retained_at: Instant,
}

impl Message {
    pub(super) fn updated_sources(&self) -> Option<(u64, Vec<u64>)> {
        self.sources_updated.then(|| (self.id, self.sequences.clone()))
    }
}

struct Transfer {
    assembly: Assembly,
    start: Stamp,
    last: Instant,
    sequences: Vec<u64>,
    sources_truncated: bool,
    block: Block,
    missing_flow: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Block {
    AwaitingFlow,
    // A CF arrived without a captured CTS. The next block boundary is unknown.
    Unknown,
    Unlimited,
    Remaining(u8),
}

impl Block {
    fn accepts_flow(self) -> bool {
        matches!(self, Self::AwaitingFlow | Self::Unknown)
    }
}

impl Transfer {
    fn record_source(&mut self, sequence: u64) {
        if self.sequences.len() < MAX_SOURCE_FRAMES {
            self.sequences.push(sequence);
        } else {
            self.sources_truncated = true;
        }
    }
}

struct Pending {
    id: u64,
    payload: Vec<u8>,
    end: Instant,
    earliest_reply: Instant,
    deadline: Instant,
    suppress_positive: bool,
    response_prefix: Option<Vec<u8>>,
}

struct OversizedFirstFrame {
    // Keep the History row available for Flow Control without allocating an Assembly.
    message_id: u64,
    deadline: Instant,
}

pub(super) struct Target {
    pub config: TargetConfig,
    pub channel_name: String,
    pub seen: bool,
    transfers: [Option<Transfer>; 2],
    oversized_first: [Option<OversizedFirstFrame>; 2],
    pending: Option<Pending>,
    unmatched_pending: HashMap<u8, Instant>,
    uncertain: Option<Instant>,
}

impl Target {
    pub fn new(config: TargetConfig, channel_name: String) -> Self {
        Self {
            config,
            channel_name,
            seen: false,
            transfers: [None, None],
            oversized_first: [None, None],
            pending: None,
            unmatched_pending: HashMap::new(),
            uncertain: None,
        }
    }

    pub fn busy(&self) -> bool {
        self.pending.is_some() || !self.unmatched_pending.is_empty() || self.uncertain.is_some() || self.transfers.iter().any(Option::is_some)
    }

    fn make_uncertain(&mut self, now: Instant, history: &mut VecDeque<Message>) {
        self.uncertain = Some(now + self.config.timing.p2_star());
        self.resolve_pending(history, Pairing::Uncertain);
    }

    fn resolve_pending(&mut self, history: &mut VecDeque<Message>, pairing: Pairing) {
        if let Some(pending) = self.pending.take() {
            let pairing = if pending.suppress_positive && matches!(pairing, Pairing::Unmatched) {
                Pairing::Suppressed
            } else {
                pairing
            };
            update_pairing(history, pending.id, pairing);
        }
    }

    fn observe_request_start(&mut self, sid: u8, now: Instant, log: &mut Log<'_>) {
        let response_in_progress = self.transfers[Direction::Response.index()].is_some();
        // A silent request can precede a different service before our P2
        // deadline. Keep overlap handling for the same SID: an NRC only echoes it.
        if !response_in_progress && self.pending.as_ref().is_some_and(|pending| pending.suppress_positive && pending.payload[0] != sid) {
            self.resolve_pending(log.history, Pairing::Suppressed);
        }
        if self.pending.is_some() || !self.unmatched_pending.is_empty() || response_in_progress {
            self.make_uncertain(now, log.history);
        }
    }

    fn timed_out(&self, transfer: &Transfer, now: Instant) -> bool {
        let timeout = if transfer.block == Block::AwaitingFlow { FLOW_CONTROL_TIMEOUT } else { self.config.timing.n_cr() };
        now >= transfer.last + timeout || now >= transfer.start.at + self.config.timing.overall()
    }

    fn expire(&mut self, now: Instant, log: &mut Log<'_>) {
        for direction in [Direction::Request, Direction::Response] {
            self.oversized_first[direction.index()].take_if(|first| now >= first.deadline);
            if let Some(transfer) = self.transfers[direction.index()]
                .as_ref()
                .filter(|transfer| self.timed_out(transfer, now))
            {
                let reason = if transfer.block == Block::AwaitingFlow {
                    "ISO-TP transfer expired waiting for Flow Control or further fragments"
                } else {
                    "ISO-TP transfer expired waiting for a Consecutive Frame"
                };
                self.interrupt(direction, reason, now, log);
            }
        }
        if self.pending.as_ref().is_some_and(|pending| now >= pending.deadline) && self.transfers[Direction::Response.index()].is_none() {
            self.resolve_pending(log.history, Pairing::Unmatched);
            *log.changed = true;
        }
        if self.uncertain.is_some_and(|until| now >= until) {
            self.uncertain = None;
            *log.changed = true;
        }
        let previous = self.unmatched_pending.len();
        self.unmatched_pending.retain(|_, until| now < *until);
        *log.changed |= self.unmatched_pending.len() != previous;
    }

    fn interrupt(&mut self, direction: Direction, reason: &'static str, now: Instant, log: &mut Log<'_>) {
        if let Some(transfer) = self.transfers[direction.index()].take() {
            self.make_uncertain(now, log.history);
            self.record(
                MessageInput {
                    direction,
                    start: transfer.start,
                    end: now,
                    sequences: transfer.sequences,
                    payload: transfer.assembly.data,
                    detail: Some(reason),
                    incomplete: true,
                },
                log,
            );
        }
    }

    fn close(&mut self, now: Instant, reason: &'static str, log: &mut Log<'_>) {
        self.interrupt(Direction::Request, reason, now, log);
        self.interrupt(Direction::Response, reason, now, log);
        self.oversized_first = [None, None];
        self.resolve_pending(log.history, Pairing::Unmatched);
        self.unmatched_pending.clear();
        self.uncertain = None;
        self.seen = false;
        *log.changed = true;
    }

    fn input(&mut self, direction: Direction, frame: &Input<'_>, packet: &Result<Packet<'_>, isotp::Invalid<'_>>,
        completed: &mut Option<Vec<u8>>, log: &mut Log<'_>) {
        self.expire(frame.stamp.at, log);
        if !self.seen {
            self.seen = true;
            *log.changed = true;
        }
        let stamp = frame.stamp;
        let slot = direction.index();
        let single = |payload: Vec<u8>, detail, incomplete| MessageInput {
            direction,
            start: stamp,
            end: stamp.at,
            sequences: vec![stamp.sequence],
            payload,
            detail,
            incomplete,
        };
        match packet {
            Ok(Packet::Single(payload)) => {
                self.oversized_first[slot] = None;
                self.interrupt(direction, "ISO-TP transfer interrupted by a Single Frame", stamp.at, log);
                self.record(single(payload.to_vec(), None, false), log);
            }
            Ok(Packet::First { length, data, link_len }) => {
                // Table 24 restarts transport reception. The interrupted UDS
                // exchange still cannot be paired with the new message.
                self.oversized_first[slot] = None;
                self.interrupt(direction, "ISO-TP transfer interrupted by another First Frame", stamp.at, log);
                if direction == Direction::Request {
                    self.observe_request_start(data[0], stamp.at, log);
                }
                self.transfers[slot] = Some(Transfer {
                    assembly: Assembly::new(*length, *link_len, data),
                    start: stamp,
                    last: stamp.at,
                    sequences: vec![stamp.sequence],
                    sources_truncated: false,
                    block: Block::AwaitingFlow,
                    missing_flow: false,
                });
                *log.changed = true;
            }
            Ok(Packet::Consecutive { sequence, data }) => {
                self.oversized_first[slot] = None;
                let Some(transfer) = self.transfers[slot].as_mut() else {
                    self.make_uncertain(stamp.at, log.history);
                    self.record(
                        single(Vec::new(), Some("Consecutive Frame without a captured First Frame"), true),
                        log,
                    );
                    return;
                };
                transfer.record_source(stamp.sequence);
                let complete = match transfer.assembly.push(*sequence, data) {
                    Ok(complete) => complete,
                    Err(reason) => {
                        self.interrupt(direction, reason, stamp.at, log);
                        return;
                    }
                };
                transfer.block = match transfer.block {
                    Block::AwaitingFlow => {
                        transfer.missing_flow = true;
                        Block::Unknown
                    }
                    Block::Remaining(1) => Block::AwaitingFlow,
                    Block::Remaining(n) => Block::Remaining(n - 1),
                    block => block,
                };
                transfer.last = transfer.last.max(stamp.at);
                if complete {
                    let transfer = self.transfers[slot].take().unwrap();
                    if transfer.missing_flow {
                        self.make_uncertain(stamp.at, log.history);
                    }
                    let payload = transfer.assembly.data;
                    // Several targets can share this endpoint. Emit one Trace
                    // row for the transfer, independently of UDS service decoding.
                    if completed.is_none() {
                        *completed = Some(payload.clone());
                    }
                    let detail = if transfer.missing_flow {
                        Some("Expected Flow Control was absent from the capture")
                    } else {
                        transfer.sources_truncated.then_some("Only the first 1280 source frames are linked")
                    };
                    self.record(
                        MessageInput {
                            direction,
                            start: transfer.start,
                            end: stamp.at,
                            sequences: transfer.sequences,
                            payload,
                            detail,
                            incomplete: false,
                        },
                        log,
                    );
                }
            }
            Ok(Packet::Flow(flow)) => {
                let sender = direction.opposite();
                let sender_slot = sender.index();
                let Some(transfer) = self.transfers[sender_slot].as_mut() else {
                    if let Some(first) = &self.oversized_first[sender_slot] {
                        if let Some(message) = log.history.iter_mut().find(|message| {
                            message.id == first.message_id && message.sequences.len() < MAX_SOURCE_FRAMES
                        }) {
                            message.sequences.push(stamp.sequence);
                            message.sources_updated = true;
                            *log.changed = true;
                        }
                        if matches!(flow, Flow::Overflow | Flow::Reserved) {
                            self.oversized_first[sender_slot] = None;
                        }
                        return;
                    }
                    if *flow != Flow::Overflow {
                        self.make_uncertain(stamp.at, log.history);
                    }
                    self.record(single(Vec::new(), Some("Flow Control without a captured First Frame"), true), log);
                    return;
                };
                if !transfer.block.accepts_flow() {
                    return;
                }
                transfer.record_source(stamp.sequence);
                transfer.last = transfer.last.max(stamp.at);
                match *flow {
                    Flow::Reserved => self.interrupt(sender, "Reserved ISO-TP Flow Control status", stamp.at, log),
                    Flow::Overflow => self.interrupt(sender, "Receiver reported ISO-TP Flow Control Overflow", stamp.at, log),
                    Flow::Wait => transfer.block = Block::AwaitingFlow,
                    Flow::Continue { block: 0, .. } => transfer.block = Block::Unlimited,
                    Flow::Continue { block, .. } => transfer.block = Block::Remaining(block),
                }
            }
            Err(error) if matches!(error.kind, isotp::InvalidKind::Ignore) => {}
            Err(error) if matches!(error.kind, isotp::InvalidKind::Overflow(_)) => {
                // This is a separate First Frame, even though we cannot buffer its message.
                self.interrupt(direction, "ISO-TP transfer interrupted by another First Frame", stamp.at, log);
                self.make_uncertain(stamp.at, log.history);
                let message_id = self.record(single(error.prefix.to_vec(), Some(error.reason), true), log);
                self.oversized_first[slot] = Some(OversizedFirstFrame {
                    message_id,
                    deadline: stamp.at + FLOW_CONTROL_TIMEOUT.min(self.config.timing.overall()),
                });
            }
            Err(error) => {
                let flow = frame.data.first().is_some_and(|pci| pci >> 4 == 3);
                let sender = if flow { direction.opposite() } else { direction };
                if let Some(transfer) = self.transfers[sender.index()].as_mut() {
                    if flow && !transfer.block.accepts_flow() {
                        return;
                    }
                    transfer.record_source(stamp.sequence);
                    self.interrupt(sender, error.reason, stamp.at, log);
                } else {
                    self.make_uncertain(stamp.at, log.history);
                    self.record(single(error.prefix.to_vec(), Some(error.reason), true), log);
                }
            }
        }
    }

    fn record(&mut self, message: MessageInput, log: &mut Log<'_>) -> u64 {
        let MessageInput {
            direction,
            start,
            end,
            sequences,
            payload,
            detail,
            incomplete,
        } = message;
        let id = *log.next;
        *log.next += 1;
        *log.changed = true;
        let sid = payload.first().copied();
        let mut service_sid = match (direction, sid) {
            (Direction::Request, _) => sid,
            (_, Some(0x7f)) => payload.get(1).copied(),
            (_, Some(sid)) => sid.checked_sub(0x40).filter(|sid| decode::service_name(*sid).is_some()),
            _ => None,
        };
        let mut pairing = if self.uncertain.is_some() {
            Pairing::Uncertain
        } else {
            Pairing::Unmatched
        };
        let mut request_id = None;
        let mut latency_ms = None;
        let mut decoded = None;
        let malformed = if incomplete {
            None
        } else {
            match (direction, payload.as_slice()) {
                (Direction::Request, [0x22, dids @ ..]) if dids.is_empty() || dids.len() % 2 != 0 => {
                    Some("Invalid ReadDataByIdentifier request length")
                }
                (Direction::Request, [0x19, sub, data @ ..]) if sub & 0x7f == 0x02 && data.len() != 1 => {
                    Some("Invalid ReadDTCInformation request length")
                }
                (Direction::Request, [0x19]) => Some("Missing ReadDTCInformation request subfunction"),
                (Direction::Response, [0x62, body @ ..]) if body.len() < 3 => Some("Invalid ReadDataByIdentifier response length"),
                (Direction::Response, [0x59]) => Some("Missing ReadDTCInformation response subfunction"),
                (Direction::Response, [0x59, 0x02, body @ ..]) if body.len() % 4 != 1 => Some("Invalid ReadDTCInformation response length"),
                (Direction::Response, [0x7f, body @ ..]) if body.len() != 2 => Some("Invalid UDS negative response length"),
                _ => None,
            }
        };
        let result = if incomplete || malformed.is_some() {
            if direction == Direction::Request && self.pending.is_some() {
                self.make_uncertain(end, log.history);
                pairing = Pairing::Uncertain;
            }
            ResultKind::Incomplete
        } else if direction == Direction::Request {
            decoded = decode::request_fields(&payload);
            self.observe_request_start(payload[0], end, log);
            if log.read.is_some_and(Read::send_only) {
                pairing = Pairing::SendOnly;
            } else if self.uncertain.is_none() {
                pairing = Pairing::Awaiting;
                self.pending = Some(Pending {
                    id,
                    suppress_positive: decode::suppresses_positive_response(&payload),
                    response_prefix: log.read.and_then(Read::custom_response_prefix).map(<[u8]>::to_vec),
                    payload: payload.clone(),
                    end,
                    earliest_reply: start.send_started.unwrap_or(end),
                    deadline: end + self.config.timing.p2(),
                });
            } else {
                pairing = Pairing::Uncertain;
            }
            ResultKind::Request
        } else {
            let matched = self.pending.as_ref().filter(|pending| {
                pending.earliest_reply <= start.at && start.at <= pending.deadline
                    && pending.response_prefix.as_ref().map_or_else(
                        || decode::relates(&pending.payload, &payload),
                        |prefix| match payload.as_slice() {
                            [0x7f, sid, _] => *sid == pending.payload[0],
                            [0x7f, ..] => false,
                            _ => payload.starts_with(prefix),
                        },
                    )
            });
            let result = match payload.as_slice() {
                [0x7f, _, 0x78] => ResultKind::Pending,
                [0x7f, _, _] => ResultKind::Negative,
                [0x7f, ..] => ResultKind::Incomplete,
                _ if service_sid.is_some() || matched.is_some() => ResultKind::Positive,
                _ => ResultKind::Unknown,
            };
            decoded = decode::response_fields(&payload, matched.map(|pending| pending.payload.as_slice()));
            if let Some(pending) = matched {
                pairing = Pairing::Matched;
                request_id = Some(pending.id);
                service_sid = pending.payload.first().copied();
                latency_ms = start
                    .at
                    .checked_duration_since(pending.end)
                    .map(|latency| latency.as_secs_f64() * 1000.0);
                update_pairing(log.history, pending.id, Pairing::Matched);
                if result == ResultKind::Pending {
                    let pending = self.pending.as_mut().unwrap();
                    pending.deadline = end + self.config.timing.p2_star();
                    pending.suppress_positive = false;
                } else {
                    self.pending = None;
                }
            } else if let [0x7f, service, 0x78] = payload.as_slice() {
                self.unmatched_pending.insert(*service, end + self.config.timing.p2_star());
            } else {
                self.unmatched_pending.retain(|service, _| !decode::matches_service(*service, &payload));
            }
            result
        };
        log.history.push_front(Message {
            id,
            target: log.target,
            target_name: self.config.name.clone(),
            channel: self.config.channel,
            channel_name: self.channel_name.clone(),
            timestamp_ms: start.timestamp_ms,
            endpoint: match direction {
                Direction::Request => self.config.request,
                Direction::Response => self.config.response,
            },
            direction,
            local: start.local,
            sid,
            service: service_sid.and_then(decode::service_name),
            service_sid,
            result,
            pairing,
            request_id,
            latency_ms,
            detail: detail.or(malformed),
            decoded,
            payload,
            sequences,
            sources_updated: false,
            retained_at: end,
        });
        log.history.truncate(HISTORY_LIMIT);
        id
    }
}

struct MessageInput {
    direction: Direction,
    start: Stamp,
    end: Instant,
    sequences: Vec<u64>,
    payload: Vec<u8>,
    detail: Option<&'static str>,
    incomplete: bool,
}

fn update_pairing(history: &mut VecDeque<Message>, id: u64, pairing: Pairing) {
    if let Some(message) = history.iter_mut().find(|message| message.id == id) {
        if !matches!((message.pairing, pairing), (Pairing::Matched, Pairing::Unmatched)) {
            message.pairing = pairing;
        }
    }
}

struct Log<'a> {
    read: Option<&'a Read>,
    history: &'a mut VecDeque<Message>,
    changed: &'a mut bool,
    next: &'a mut u64,
    target: u32,
}

#[derive(Default)]
pub(super) struct Monitor {
    pub completed: Vec<CompletedTransfer>,
    pub targets: BTreeMap<u32, Target>,
    endpoints: HashMap<(u32, FrameFormat, Endpoint), Vec<(u32, Direction)>>,
    pub history: VecDeque<Message>,
    next: u64,
    pub changed: bool,
}

impl Monitor {
    pub fn insert(&mut self, id: u32, target: Target) {
        let config = &target.config;
        for (endpoint, direction) in [(config.request, Direction::Request), (config.response, Direction::Response)] {
            self.endpoints
                .entry((config.channel, config.format, endpoint))
                .or_default()
                .push((id, direction));
        }
        self.targets.insert(id, target);
        self.changed = true;
    }

    pub fn remove(&mut self, id: u32, now: Instant, reason: &'static str) {
        if let Some(mut target) = self.targets.remove(&id) {
            target.close(now, reason, &mut self.log(id));
            self.endpoints.retain(|_, items| {
                items.retain(|(target, _)| *target != id);
                !items.is_empty()
            });
        }
    }

    pub fn close(&mut self, channel: u32, now: Instant, reason: &'static str) {
        for (&id, target) in self.targets.iter_mut().filter(|(_, target)| target.config.channel == channel) {
            target.close(
                now,
                reason,
                &mut Log {
                    read: None,
                    history: &mut self.history,
                    changed: &mut self.changed,
                    next: &mut self.next,
                    target: id,
                },
            );
        }
    }

    pub fn expire(&mut self, now: Instant, channel_time: impl Fn(u32) -> Instant) {
        for (&id, target) in &mut self.targets {
            target.expire(
                channel_time(target.config.channel),
                &mut Log {
                    read: None,
                    history: &mut self.history,
                    changed: &mut self.changed,
                    next: &mut self.next,
                    target: id,
                },
            );
        }
        let previous = self.history.len();
        self.history
            .retain(|item| now.saturating_duration_since(item.retained_at) < HISTORY_AGE);
        self.changed |= previous != self.history.len();
    }

    fn log(&mut self, target: u32) -> Log<'_> {
        Log {
            read: None,
            history: &mut self.history,
            changed: &mut self.changed,
            next: &mut self.next,
            target,
        }
    }

    pub(super) fn observes(&self, channel: u32, format: FrameFormat, endpoint: Endpoint) -> bool {
        self.endpoints.contains_key(&(channel, format, endpoint))
    }

    pub fn input(&mut self, frame: &Input<'_>, diagnostic: Option<(u32, &Read)>) {
        let Some(targets) = self.endpoints.get(&(frame.channel, frame.metadata.format, frame.endpoint)) else {
            return;
        };
        let packet = isotp::parse(frame.metadata.format, frame.data);
        let mut completed = None;
        for &(id, direction) in targets {
            if diagnostic.is_some_and(|(target, _)| target != id) {
                continue;
            }
            let target = self.targets.get_mut(&id).unwrap();
            if frame.stamp.at >= target.config.enabled_at {
                target.input(
                    direction,
                    frame,
                    &packet,
                    &mut completed,
                    &mut Log {
                        read: diagnostic.map(|(_, read)| read),
                        history: &mut self.history,
                        changed: &mut self.changed,
                        next: &mut self.next,
                        target: id,
                    },
                );
            }
        }
        if let Some(data) = completed {
            self.completed.push(CompletedTransfer {
                channel: frame.channel,
                local: frame.stamp.local,
                frame: CanFrame {
                    metadata: frame.metadata,
                    can_id: frame.endpoint.id,
                    is_extended: frame.endpoint.extended,
                    timestamp_ms: Some(frame.stamp.timestamp_ms),
                    data,
                    error: None,
                },
            });
        }
    }
}
