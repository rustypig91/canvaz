use std::mem;
use std::sync::Arc;
use std::time::Instant;

use serde::Serialize;

use crate::can_communication::{CanFrame, DiagnosticTx, FrameFormat, LiveChannel};

use super::decode::{Decoded, Read};
use super::isotp::{self, Assembly, Packet};
use super::{Input, TargetConfig, FLOW_CONTROL_TIMEOUT};

// 4095 bytes can take up to 585 Classical CAN consecutive frames.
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
    requested: [u8; 3],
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
    assembly: Option<Assembly>,
    pub finished_at: Option<Instant>,
    pub changed: bool,
}

impl Transaction {
    pub fn new(id: u64, target: u32, config: TargetConfig, live: LiveChannel, read: Read, now: Instant) -> Self {
        let requested = read.payload();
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
            assembly: None,
            finished_at: None,
            changed: true,
        };
        transaction.send(vec![3, requested[0], requested[1], requested[2]], false, transaction.overall);
        transaction
    }

    fn status(&mut self, status: Status) {
        self.changed |= self.view.status != status;
        self.view.status = status;
    }

    fn send(&mut self, mut data: Vec<u8>, flow_control: bool, deadline: Instant) {
        if let Some(padding) = self.config.timing.padding {
            data.resize(8, padding);
        }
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
                metadata: Default::default(),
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

    pub fn target_id(&self) -> u32 {
        self.view.target
    }

    pub fn finish(&mut self, status: Status, detail: impl Into<Option<String>>, now: Instant) {
        if self.view.done {
            return;
        }
        if let Some(sending) = self.sending.take() {
            sending.ticket.cancel();
        }
        if let Some(assembly) = self.assembly.take() {
            self.view.reply = assembly.data;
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
                self.view.sent = true;
                let timeout = if sending.flow_control {
                    self.status(Status::Receiving);
                    self.config.timing.n_cr()
                } else {
                    self.status(Status::Waiting);
                    self.config.timing.p2()
                };
                self.timer = Some((started, (completed + timeout).min(self.overall)));
                for frame in sending.early {
                    self.receive(frame.at, &frame.data);
                }
            }
        } else if progress.started.is_some() && !sending.flow_control {
            self.status(Status::Sending);
        }
    }

    pub fn on_send_success(&mut self, now: Instant) {
        self.changed |= !self.view.sent;
        self.view.sent = true;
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
        } else if self.assembly.is_some() {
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
        if input.stamp.local || input.format != FrameFormat::Classical || input.endpoint != self.config.response {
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
        let packet = isotp::parse(FrameFormat::Classical, data);
        if self.assembly.is_some() {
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

        if let Some(assembly) = self.assembly.as_mut() {
            match packet {
                Ok(Packet::Consecutive { sequence, data }) => match assembly.push(sequence, data) {
                    Ok(true) => {
                        let reply = self.assembly.take().unwrap().data;
                        self.reply(reply, at);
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
            Ok(Packet::First { length, data, link_len }) if self.view.read.identifies(data) => {
                if data.first() == Some(&0x7f) || (data.starts_with(&[0x59]) && (length - 3) % 4 != 0) {
                    self.malformed_reply(data, "Invalid length announced by the matching First Frame", at);
                    return;
                }
                self.assembly = Some(Assembly::new(length, link_len, data));
                self.view.reply.clear();
                self.view.decoded = None;
                self.status(Status::FlowControlQueued);
                self.send(vec![0x30, 0, 0], true, (at + FLOW_CONTROL_TIMEOUT).min(self.overall));
            }
            Err(error) if self.view.read.identifies(error.prefix) => {
                self.malformed_reply(error.prefix, error.reason, at);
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
            Ok(decoded @ Decoded::Negative { code: 0x78, .. }) => {
                self.view.decoded = Some(decoded);
                self.status(Status::ResponsePending);
                self.changed = true;
                self.timer = Some((at, (at + self.config.timing.p2_star()).min(self.overall)));
            }
            Ok(decoded) => {
                let status = if matches!(decoded, Decoded::Negative { .. }) {
                    Status::Negative
                } else {
                    Status::Positive
                };
                self.view.decoded = Some(decoded);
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
