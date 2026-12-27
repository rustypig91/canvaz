use std::mem;
use std::sync::Arc;
use std::time::Instant;

use serde::Serialize;

use crate::can_communication::{CanFrame, DiagnosticTx, LiveChannel, TxFormat};
use crate::isotp::{self, Assembly, Dispatch, Flow, Packet, RequestTransfer, FLOW_CONTROL_TIMEOUT};

use super::decode::{Decoded, Read};
use super::{Input, TargetConfig};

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
    pub channel: u32,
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
    kind: SendKind,
}

enum SendKind {
    Request,
    Continue,
    Overflow(&'static str),
}

struct ReplyTransfer {
    assembly: Assembly,
    previous_status: Status,
    response_window: (Instant, Instant),
    previous_reply: Vec<u8>,
    previous_decoded: Option<Decoded>,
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
        let tx_dl = isotp::tx_data_length(config.format, config.tx_dl);
        let (first, offset) = isotp::initial_frame(tx_dl, &requested);
        let request_transfer = (offset < requested.len()).then(|| RequestTransfer::new(offset, tx_dl));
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
        transaction.send(first, SendKind::Request, transaction.overall);
        transaction
    }

    fn status(&mut self, status: Status) {
        self.changed |= self.view.status != status;
        self.view.status = status;
    }

    fn send(&mut self, mut data: Vec<u8>, kind: SendKind, deadline: Instant) {
        isotp::pad_frame(self.config.format, &mut data, self.config.timing.padding);
        let ticket = Arc::new(DiagnosticTx::new(self.view.id, self.live.instance, deadline));
        self.sending = Some(Send {
            ticket: ticket.clone(),
            early: Vec::new(),
            kind,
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
        let frame = transfer.consecutive(&self.view.requested);
        self.status(Status::Sending);
        self.send(frame, SendKind::Request, self.overall);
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
                match sending.kind {
                    SendKind::Request => self.request_frame_sent(started, completed),
                    SendKind::Continue => {
                        self.status(Status::Receiving);
                        self.timer = Some((started, (completed + self.config.timing.n_cr()).min(self.overall)));
                    }
                    SendKind::Overflow(reason) => {
                        self.finish(Status::Malformed, Some(reason.into()), completed);
                        return;
                    }
                }
                for frame in sending.early {
                    self.receive(frame.at, &frame.data);
                }
            }
        } else if progress.started.is_some() && matches!(sending.kind, SendKind::Request) {
            self.status(Status::Sending);
        }
    }

    fn request_frame_sent(&mut self, started: Instant, completed: Instant) {
        if let Some(transfer) = self.request_transfer.as_mut().filter(|tx| !tx.complete(&self.view.requested)) {
            transfer.frame_sent(completed);
            if transfer.next_at.is_none() {
                self.status(Status::WaitingFlowControl);
                self.timer = Some((started, (completed + FLOW_CONTROL_TIMEOUT).min(self.overall)));
            } else {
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
        let complete = self.request_transfer.as_ref().is_none_or(|tx| tx.complete(&self.view.requested));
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
        if input.stamp.local || input.metadata.format != self.config.format || input.endpoint != self.config.response {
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
            if let SendKind::Overflow(reason) = sending.kind {
                // A queued Overflow must not abort a newer transfer on the same address.
                if sending.ticket.state().started.is_none() && matches!(
                    isotp::parse(self.config.format, data),
                    Ok(Packet::First { .. } | Packet::Single(_))
                        | Err(isotp::Invalid { kind: isotp::InvalidKind::Overflow(_), .. })
                ) {
                    self.finish(Status::Malformed, Some(reason.into()), at);
                }
                return;
            }
            if sending.ticket.state().started.is_some_and(|started| started <= at) {
                if sending.early.len() == EARLY_RX_LIMIT {
                    self.finish(Status::Malformed, Some("Too many frames arrived before send completion".into()), at);
                } else {
                    sending.early.push(Received { at, data: data.to_vec() });
                }
                return;
            }
            if matches!(sending.kind, SendKind::Request) || at >= sending.ticket.deadline {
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
        if matches!(packet, Err(isotp::Invalid { kind: isotp::InvalidKind::Ignore, .. })) {
            return;
        }
        if self.reply_transfer.is_some() {
            // A new message on this address terminates the old reception even
            // if its UDS service differs. The monitor processes it separately.
            let interruption = match &packet {
                Ok(Packet::First { .. }) | Err(isotp::Invalid { kind: isotp::InvalidKind::Overflow(_), .. }) => {
                    Some("A second First Frame interrupted the ISO-TP reply")
                }
                Ok(Packet::Single(_)) => Some("A Single Frame interrupted the ISO-TP reply"),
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

        let (length, data, link_len) = match packet {
            Ok(Packet::Single(payload)) if self.view.read.identifies(payload) => {
                self.reply(payload.to_vec(), at);
                return;
            }
            Ok(Packet::First { length, data, link_len }) => (length, data, Ok(link_len)),
            Err(isotp::Invalid { kind: isotp::InvalidKind::Overflow(length), prefix, reason }) => (length, prefix, Err(reason)),
            _ => return,
        };
        if !self.view.read.identifies_first(data, length) {
            return;
        }
        if self.view.read.is_negative(data)
            || (matches!(&self.view.read, Read::Dtcs { .. }) && (length - 3) % 4 != 0)
        {
            self.malformed_reply(data, "Invalid length announced by the matching First Frame", at);
            return;
        }
        let previous_status = self.view.status;
        self.status(Status::FlowControlQueued);
        let flow_deadline = (at + FLOW_CONTROL_TIMEOUT).min(self.overall);
        match link_len {
            Ok(link_len) => {
                self.reply_transfer = Some(ReplyTransfer {
                    assembly: Assembly::new(length, link_len, data),
                    previous_status,
                    response_window: (earliest, deadline),
                    previous_reply: mem::take(&mut self.view.reply),
                    previous_decoded: self.view.decoded.take(),
                });
                self.send(vec![0x30, 0, 0], SendKind::Continue, flow_deadline);
            }
            Err(reason) => {
                self.view.reply = data.to_vec();
                self.view.decoded = None;
                self.send(vec![0x32, 0, 0], SendKind::Overflow(reason), flow_deadline);
            }
        }
    }

    fn receive_flow(&mut self, at: Instant, packet: Result<Packet<'_>, isotp::Invalid<'_>>) {
        match packet {
            Ok(Packet::Flow(Flow::Continue { block, separation })) => {
                let transfer = self.request_transfer.as_mut().unwrap();
                transfer.resume(block, separation, at);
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
            Ok(Packet::Flow(Flow::Reserved)) => {
                self.finish(Status::TxFailure, Some("Reserved ISO-TP Flow Control status".into()), at);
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
