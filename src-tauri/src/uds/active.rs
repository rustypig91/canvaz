use std::mem;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::can_communication::{CanFrame, DiagnosticTx, FrameFormat, LiveChannel, TxFormat};

use super::decode::{Decoded, Read};
use super::isotp::{self, Assembly, Flow, Packet};
use super::{Input, TargetConfig, FLOW_CONTROL_TIMEOUT};

const EARLY_RX_LIMIT: usize = 600;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Status {
    Queued,
    Sending,
    Waiting,
    ResponsePending,
    FlowControlQueued,
    Receiving,
    WaitingFlowControl,
    Sent,
    Positive,
    Negative,
    ResponseTimeout,
    Stalled,
    OverallExpired,
    TxFailure,
    Malformed,
    Cancelled,
    Disconnected,
}

#[derive(Clone, Serialize)]
pub(super) struct ResultView {
    pub id: u64,
    target: u32,
    channel: u32,
    instance: u64,
    read: Read,
    requested: Vec<u8>,
    pub status: Status,
    pub done: bool,
    sent: bool,
    pub reply: Vec<u8>,
    decoded: Option<Decoded>,
    detail: Option<String>,
}

struct Received {
    at: Instant,
    data: Vec<u8>,
}

struct Send {
    ticket: Arc<DiagnosticTx>,
    early: Vec<Received>,
    flow_control: bool,
}

struct RequestTransfer {
    offset: usize,
    sequence: u8,
    block_remaining: Option<u8>,
    separation: Duration,
    next_at: Option<Instant>,
    last_consecutive_at: Option<Instant>,
}

struct ReplyTransfer {
    assembly: Assembly,
    previous_status: Status,
    response_window: (Instant, Instant),
    previous_reply: Vec<u8>,
    previous_decoded: Option<Decoded>,
}

pub(crate) struct Dispatch {
    pub(super) live: LiveChannel,
    pub(super) ticket: Arc<DiagnosticTx>,
    pub(super) frame: CanFrame,
}

impl Dispatch {
    pub fn enqueue(self) {
        if let Err(error) = self.live.enqueue_diagnostic(self.frame, self.ticket.clone()) {
            self.ticket.complete(Instant::now(), Err(error));
        }
    }
}

pub(super) struct Transaction {
    pub view: ResultView,
    pub config: TargetConfig,
    pub live: LiveChannel,
    overall: Instant,
    timer: Option<(Instant, Instant)>,
    sending: Option<Send>,
    dispatch: Option<Dispatch>,
    request_transfer: Option<RequestTransfer>,
    reply_transfer: Option<ReplyTransfer>,
    pub finished_at: Option<Instant>,
    pub changed: bool,
}

impl Transaction {
    pub fn new(id: u64, target: u32, config: TargetConfig, live: LiveChannel, read: Read, now: Instant) -> Self {
        let requested = read.payload();
        let (first, offset) = isotp::initial_frame(config.format, &requested);
        let request_transfer = (offset < requested.len()).then_some(RequestTransfer {
            offset,
            sequence: 1,
            block_remaining: Some(0),
            separation: Duration::ZERO,
            next_at: None,
            last_consecutive_at: None,
        });
        let mut transaction = Self {
            overall: now + config.timing.overall(),
            view: ResultView {
                id,
                target,
                channel: config.channel,
                instance: live.instance,
                read,
                requested,
                sent: false,
                status: Status::Queued,
                done: false,
                reply: Vec::new(),
                decoded: None,
                detail: None,
            },
            config,
            live,
            timer: None,
            sending: None,
            dispatch: None,
            request_transfer,
            reply_transfer: None,
            finished_at: None,
            changed: true,
        };
        transaction.send(first, false, transaction.overall);
        transaction
    }

    fn status(&mut self, status: Status) {
        self.changed |= self.view.status != status;
        self.view.status = status;
    }

    fn send(&mut self, mut data: Vec<u8>, flow_control: bool, deadline: Instant) {
        isotp::pad_frame(self.config.format, &mut data, self.config.timing.padding);
        let ticket = Arc::new(DiagnosticTx::new(self.view.id, self.live.instance, deadline));
        self.sending = Some(Send {
            ticket: ticket.clone(),
            early: Vec::new(),
            flow_control,
        });
        self.dispatch = Some(Dispatch {
            live: self.live.clone(),
            ticket,
            frame: CanFrame {
                can_id: self.config.request.id,
                is_extended: self.config.request.extended,
                data,
                metadata: TxFormat { format: Some(self.config.format), brs: Some(self.config.brs) }.metadata(self.live.settings.mode),
                timestamp_ms: None,
                error: None,
            },
        });
        self.timer = None;
    }

    pub fn take_dispatch(&mut self) -> Option<Dispatch> {
        self.dispatch.take()
    }

    pub fn has_dispatch(&self) -> bool {
        self.dispatch.is_some()
    }

    pub fn next_send_at(&self) -> Option<Instant> {
        if self.view.done {
            return None;
        }
        self.request_transfer.as_ref()?.next_at
    }

    pub fn dispatch_due(&mut self, now: Instant) {
        if self.next_send_at().is_none_or(|at| now < at) {
            return;
        }
        if now >= self.overall {
            self.finish(Status::OverallExpired, None, now);
            return;
        }
        let transfer = self.request_transfer.as_mut().unwrap();
        let capacity = if self.config.format == FrameFormat::Fd { 63 } else { 7 };
        let end = (transfer.offset + capacity).min(self.view.requested.len());
        let mut frame = vec![0x20 | transfer.sequence];
        frame.extend_from_slice(&self.view.requested[transfer.offset..end]);
        transfer.offset = end;
        transfer.sequence = (transfer.sequence + 1) & 0x0f;
        transfer.next_at = None;
        if let Some(remaining) = transfer.block_remaining.as_mut() {
            *remaining -= 1;
        }
        self.status(Status::Sending);
        self.send(frame, false, self.overall);
    }

    pub fn target_id(&self) -> u32 {
        self.view.target
    }

    pub fn request(&self) -> &Read {
        &self.view.read
    }

    pub fn finish(&mut self, status: Status, detail: impl Into<Option<String>>, now: Instant) {
        if self.view.done {
            return;
        }
        if let Some(sending) = self.sending.take() {
            sending.ticket.cancel();
        }
        if let Some(transfer) = self.reply_transfer.take() {
            self.view.reply = transfer.assembly.data;
        }
        self.dispatch = None;
        self.status(status);
        self.view.detail = detail.into();
        self.view.done = true;
        self.finished_at = Some(now);
    }

    fn send_timeout(&mut self, deadline: Instant, now: Instant) {
        if deadline < self.overall {
            self.finish(Status::TxFailure, Some("Flow Control transmit deadline expired".into()), now);
        } else {
            self.finish(Status::OverallExpired, None, now);
        }
    }

    pub fn sync_send(&mut self, now: Instant) {
        let Some(sending) = self.sending.as_ref() else { return };
        let progress = sending.ticket.state();
        if let Some((completed, result)) = progress.completed {
            let sending = self.sending.take().unwrap();
            if completed >= sending.ticket.deadline {
                self.send_timeout(sending.ticket.deadline, now);
            } else if let Err(error) = result {
                self.finish(Status::TxFailure, Some(error), now);
            } else if let Some(started) = progress.started {
                if sending.flow_control {
                    self.status(Status::Receiving);
                    self.timer = Some((started, (completed + self.config.timing.n_cr()).min(self.overall)));
                } else {
                    self.request_frame_sent(started, completed);
                }
                for frame in sending.early {
                    self.receive(frame.at, &frame.data);
                }
            }
        } else if progress.started.is_some() && !sending.flow_control {
            self.status(Status::Sending);
        }
    }

    fn request_frame_sent(&mut self, started: Instant, completed: Instant) {
        if let Some(transfer) = self.request_transfer.as_mut().filter(|tx| tx.offset < self.view.requested.len()) {
            if transfer.last_consecutive_at.is_some() || transfer.sequence != 1 {
                transfer.last_consecutive_at = Some(completed);
            }
            if transfer.block_remaining == Some(0) {
                self.status(Status::WaitingFlowControl);
                self.timer = Some((started, (completed + FLOW_CONTROL_TIMEOUT).min(self.overall)));
            } else {
                transfer.next_at = Some(completed + transfer.separation);
                self.dispatch_due(completed);
            }
            return;
        }
        self.request_transfer = None;
        self.view.sent = true;
        if self.view.read.send_only() {
            self.finish(Status::Sent, None, completed);
        } else {
            self.status(Status::Waiting);
            self.timer = Some((started, (completed + self.config.timing.p2()).min(self.overall)));
        }
    }

    pub fn on_send_success(&mut self, now: Instant) {
        let complete = self.request_transfer.as_ref().is_none_or(|tx| tx.offset == self.view.requested.len());
        self.changed |= complete && !self.view.sent;
        self.view.sent |= complete;
        self.sync_send(now);
    }

    pub fn tick(&mut self, now: Instant) {
        self.sync_send(now);
        if self.view.done {
            return;
        }
        if let Some(sending) = &self.sending {
            let deadline = sending.ticket.deadline;
            if now >= deadline && (deadline < self.overall || !self.has_pending_rx_before(deadline)) {
                self.send_timeout(deadline, now);
            }
            return;
        }

        let deadline = self.timer.map_or(self.overall, |(_, deadline)| deadline);
        if now < deadline || self.has_pending_rx_before(deadline) {
            return;
        }
        let status = if deadline == self.overall {
            Status::OverallExpired
        } else if self.view.status == Status::WaitingFlowControl || self.reply_transfer.is_some() {
            Status::Stalled
        } else {
            Status::ResponseTimeout
        };
        self.finish(status, None, now);
    }

    fn has_pending_rx_before(&self, deadline: Instant) -> bool {
        self.live.pending_rx().is_some_and(|at| at < deadline)
    }

    pub fn input(&mut self, input: &Input<'_>) {
        if input.stamp.local || input.format != self.config.format || input.endpoint != self.config.response {
            return;
        }
        let at = input.stamp.at;
        self.sync_send(at);
        self.receive(at, input.data);
    }

    fn receive(&mut self, at: Instant, data: &[u8]) {
        if self.view.done || at >= self.overall {
            return;
        }
        if let Some(sending) = self.sending.as_mut() {
            if sending.ticket.state().started.is_some_and(|started| started <= at) {
                if sending.early.len() == EARLY_RX_LIMIT {
                    self.finish(Status::Malformed, Some("Too many frames arrived before send completion".into()), at);
                } else {
                    sending.early.push(Received { at, data: data.to_vec() });
                }
                return;
            }
            if !sending.flow_control || at >= sending.ticket.deadline {
                return;
            }
        }
        if self.timer.is_some_and(|(_, deadline)| at >= deadline) {
            return;
        }
        let packet = isotp::parse(self.config.format, data);
        if self.request_transfer.is_some() {
            if self.view.status == Status::WaitingFlowControl && self.timer.is_some_and(|(earliest, _)| at >= earliest) {
                self.receive_flow(at, packet);
            }
            return;
        }
        if self.reply_transfer.is_some() {
            // A new reply can interrupt the transfer before Flow Control starts.
            let interruption = match &packet {
                _ if data.first().is_some_and(|pci| pci >> 4 == 1) => Some("A second First Frame interrupted the ISO-TP reply"),
                Ok(Packet::Single(payload)) if self.view.read.identifies(payload) => Some("A matching reply interrupted the ISO-TP transfer"),
                Err(error) if self.view.read.identifies(error.prefix) => Some(error.reason),
                _ => None,
            };
            if let Some(reason) = interruption {
                self.finish(Status::Malformed, Some(reason.into()), at);
                return;
            }
        }
        let Some((earliest, deadline)) = self.timer else { return };
        if at < earliest {
            return;
        }

        if let Some(transfer) = self.reply_transfer.as_mut() {
            match packet {
                Ok(Packet::Consecutive { sequence, data }) => match transfer.assembly.push(sequence, data) {
                    Ok(true) => {
                        let transfer = self.reply_transfer.take().unwrap();
                        if self.view.read.identifies(&transfer.assembly.data) {
                            self.reply(transfer.assembly.data, at);
                        } else {
                            self.status(transfer.previous_status);
                            self.timer = Some(transfer.response_window);
                            self.view.reply = transfer.previous_reply;
                            self.view.decoded = transfer.previous_decoded;
                        }
                    }
                    Ok(false) => {
                        // An early fragment can arrive before the driver's Flow Control completion.
                        let deadline = deadline.max(at + self.config.timing.n_cr()).min(self.overall);
                        self.timer = Some((at, deadline));
                    }
                    Err(reason) => self.finish(Status::Malformed, Some(reason.into()), at),
                },
                Err(error) if data.first().is_none_or(|pci| pci >> 4 == 2) => self.finish(Status::Malformed, Some(error.reason.into()), at),
                _ => {}
            }
            return;
        }

        match packet {
            Ok(Packet::Single(payload)) if self.view.read.identifies(payload) => self.reply(payload.to_vec(), at),
            Ok(Packet::First { length, data, link_len }) if self.view.read.identifies_first(data, length) => {
                if self.view.read.is_negative(data)
                    || (matches!(&self.view.read, Read::Dtcs { .. }) && (length - 3) % 4 != 0)
                {
                    self.malformed_reply(data, "Invalid length announced by the matching First Frame", at);
                    return;
                }
                self.reply_transfer = Some(ReplyTransfer {
                    assembly: Assembly::new(length, link_len, data),
                    previous_status: self.view.status,
                    response_window: (earliest, deadline),
                    previous_reply: mem::take(&mut self.view.reply),
                    previous_decoded: self.view.decoded.take(),
                });
                self.status(Status::FlowControlQueued);
                self.send(vec![0x30, 0, 0], true, (at + FLOW_CONTROL_TIMEOUT).min(self.overall));
            }
            Err(error) if self.view.read.identifies(error.prefix) => {
                self.malformed_reply(error.prefix, error.reason, at);
            }
            _ => {}
        }
    }

    fn receive_flow(&mut self, at: Instant, packet: Result<Packet<'_>, isotp::Invalid<'_>>) {
        match packet {
            Ok(Packet::Flow(Flow::Continue { block, separation })) => {
                let transfer = self.request_transfer.as_mut().unwrap();
                transfer.block_remaining = (block != 0).then_some(block);
                transfer.separation = match separation {
                    0..=0x7f => Duration::from_millis(separation.into()),
                    0xf1..=0xf9 => Duration::from_micros(u64::from(separation - 0xf0) * 100),
                    _ => Duration::from_millis(127),
                };
                transfer.next_at = Some(transfer.last_consecutive_at.map_or(at, |last| at.max(last + transfer.separation)));
                self.status(Status::Sending);
                self.timer = None;
                self.dispatch_due(at);
            }
            Ok(Packet::Flow(Flow::Wait)) => {
                self.timer = Some((at, (at + FLOW_CONTROL_TIMEOUT).min(self.overall)));
            }
            Ok(Packet::Flow(Flow::Overflow)) => {
                self.finish(Status::TxFailure, Some("ECU reported ISO-TP Flow Control Overflow".into()), at);
            }
            _ => {}
        }
    }

    fn malformed_reply(&mut self, prefix: &[u8], reason: &str, at: Instant) {
        self.view.reply = prefix.to_vec();
        self.view.decoded = None;
        self.finish(Status::Malformed, Some(reason.into()), at);
    }

    fn reply(&mut self, reply: Vec<u8>, at: Instant) {
        self.view.reply = reply;
        match self.view.read.reply(&self.view.reply) {
            Ok(decoded @ Some(Decoded::Negative { code: 0x78, .. })) => {
                self.view.decoded = decoded;
                self.status(Status::ResponsePending);
                self.changed = true;
                self.timer = Some((at, (at + self.config.timing.p2_star()).min(self.overall)));
            }
            Ok(decoded) => {
                let status = if matches!(decoded, Some(Decoded::Negative { .. })) {
                    Status::Negative
                } else {
                    Status::Positive
                };
                self.view.decoded = decoded;
                self.finish(status, None, at);
            }
            Err(reason) => {
                self.view.decoded = None;
                self.finish(Status::Malformed, Some(reason.into()), at);
            }
        }
    }

    pub fn changed(&mut self) -> bool {
        mem::take(&mut self.changed)
    }
}
