use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::diagnostics::ReportKind;
use super::{build_id, J1939Info, PGN_TP_CM, PGN_TP_DT, TP_CM_ABORT, TP_CM_BAM, TP_CM_RTS, TP_MAX_SIZE};
use crate::can_communication::{CanFrame, DiagnosticTx, LiveChannel};
use crate::isotp::Dispatch;

const PGN_ADDRESS_CLAIM: u32 = 0xEE00;
const PGN_REQUEST: u32 = 0xEA00;
const PGN_ACK: u32 = 0xE800;
const GLOBAL: u8 = 0xFF;
const NULL: u8 = 0xFE;
const CLAIM_WAIT: Duration = Duration::from_millis(250);
const QUEUE_TIMEOUT: Duration = Duration::from_secs(1);
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(2);
const TP_FIRST_PACKET_TIMEOUT: Duration = Duration::from_millis(1250);
const TP_PACKET_TIMEOUT: Duration = Duration::from_millis(750);
const TRANSFER_LIMIT: Duration = Duration::from_secs(30);
const CTS: u8 = 17;
const END_ACK: u8 = 19;

#[derive(Deserialize)]
pub(crate) struct Request {
    pub channel: u32,
    pub kind: ReportKind,
    source: u8,
    pub target: u8,
    name: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Address {
    source: u8,
    name: Option<u64>,
}

#[derive(Clone, Serialize)]
pub(crate) struct RequestView {
    kind: ReportKind,
    target: u8,
    pending: bool,
    message: &'static str,
    error: Option<String>,
}

struct Pending {
    kind: ReportKind,
    target: u8,
    phase: Phase,
    broadcast_dm1: bool,
    bam_deadline: Option<Instant>,
}

enum Phase {
    Probe(Arc<DiagnosticTx>),
    Claim(Arc<DiagnosticTx>),
    Reply(Arc<DiagnosticTx>),
    Transport(Transfer),
    Acknowledge { ticket: Arc<DiagnosticTx>, valid: bool },
}

struct Transfer {
    size: u16,
    packets: u8,
    sender_limit: u8,
    next: u16,
    window_end: u16,
    ticket: Arc<DiagnosticTx>,
    packet_deadline: Option<Instant>,
    limit: Instant,
}

#[derive(Default)]
pub(super) struct Tester {
    pub live: Option<LiveChannel>,
    occupied: BTreeSet<u8>,
    address: Option<Address>,
    pending: Option<Pending>,
    result: Option<RequestView>,
    sends: Vec<Dispatch>,
    tickets: Vec<Arc<DiagnosticTx>>,
}

impl Tester {
    pub fn close(&mut self, message: &'static str) {
        self.finish(message, None);
        self.cancel_sends();
        self.live = None;
        self.address = None;
    }

    fn cancel_sends(&mut self) {
        for ticket in self.tickets.drain(..) {
            ticket.cancel();
        }
        self.sends.clear();
    }

    pub fn request(&mut self, request: Request, now: Instant) -> Result<(), String> {
        let live = self.live.as_ref().ok_or("Start capture on the selected J1939 channel first.")?;
        if live.settings.listen_only {
            return Err("The channel is listen-only.".into());
        }
        if self.pending.is_some() {
            return Err("A J1939 request is already in progress on this channel.".into());
        }
        let Request {
            kind,
            target,
            source,
            name,
            ..
        } = request;
        if source >= NULL || target >= NULL || source == target {
            return Err("Use different tester and ECU addresses in the range 00–FD.".into());
        }
        let name = match name.trim() {
            "" => None,
            entered => {
                let hex = entered.trim_start_matches("0x").trim_start_matches("0X");
                Some(
                    u64::from_str_radix(hex, 16)
                        .ok()
                        .filter(|value| hex.len() == 16 && *value != 0 && *value != u64::MAX)
                        .ok_or("Enter a 16-digit hexadecimal tester NAME or leave the field blank.")?,
                )
            }
        };
        let address = Address { source, name };
        let same_binding = self.address == Some(address);
        if !same_binding {
            if name.is_some() && self.address.is_some_and(|current| current.name.is_some()) {
                return Err("Restart capture before changing the tester identity on this channel.".into());
            }
            if self.occupied.contains(&source) {
                return Err("That tester address is already in use on this channel.".into());
            }
            if name.is_none() {
                // Discard any queued Address Claimed response from the old binding.
                self.cancel_sends();
            }
            self.address = Some(address);
        }
        let phase = if same_binding || name.is_none() {
            Phase::Reply(self.send_request(address, target, kind, now))
        } else {
            let frame = build_id(6, PGN_REQUEST, GLOBAL, NULL);
            let payload = PGN_ADDRESS_CLAIM.to_le_bytes()[..3].to_vec();
            Phase::Probe(self.send(frame, payload, now + QUEUE_TIMEOUT))
        };
        let message = if matches!(phase, Phase::Probe(_)) {
            "Checking tester address…"
        } else {
            "Waiting for report…"
        };
        self.pending = Some(Pending {
            phase,
            kind,
            target,
            broadcast_dm1: false,
            bam_deadline: None,
        });
        self.result = Some(RequestView {
            kind,
            target,
            pending: true,
            message,
            error: None,
        });
        Ok(())
    }

    pub fn view(&self) -> Option<RequestView> {
        self.result.clone()
    }

    fn finish(&mut self, message: &'static str, error: Option<String>) {
        if let Some(pending) = self.pending.take() {
            self.result = Some(RequestView {
                kind: pending.kind,
                target: pending.target,
                pending: false,
                message,
                error,
            });
        }
    }

    fn send(&mut self, id: u32, data: Vec<u8>, deadline: Instant) -> Arc<DiagnosticTx> {
        let live = self.live.as_ref().expect("J1939 send requires an open channel").clone();
        // J1939 correlation uses these tickets directly; transaction zero is
        // reserved here so these writes cannot match a UDS/ISO-TP transaction.
        let ticket = Arc::new(DiagnosticTx::new(0, live.instance, deadline));
        let frame = CanFrame {
            can_id: id,
            is_extended: true,
            data,
            metadata: Default::default(),
            timestamp_ms: None,
            error: None,
        };
        self.sends.push(Dispatch {
            live,
            ticket: ticket.clone(),
            frame,
        });
        self.tickets.push(ticket.clone());
        ticket
    }

    fn send_claim(&mut self, source: u8, name: u64, now: Instant) -> Arc<DiagnosticTx> {
        self.send(
            build_id(6, PGN_ADDRESS_CLAIM, GLOBAL, source),
            name.to_le_bytes().to_vec(),
            now + QUEUE_TIMEOUT,
        )
    }

    fn send_request(&mut self, address: Address, target: u8, kind: ReportKind, now: Instant) -> Arc<DiagnosticTx> {
        self.send(
            build_id(6, PGN_REQUEST, target, address.source),
            kind.pgn().to_le_bytes()[..3].to_vec(),
            now + QUEUE_TIMEOUT,
        )
    }

    fn send_control(&mut self, target: u8, kind: ReportKind, fields: [u8; 5], now: Instant) -> Arc<DiagnosticTx> {
        let source = self.address.expect("diagnostic transport requires a tester address").source;
        let mut data = fields.to_vec();
        data.extend_from_slice(&kind.pgn().to_le_bytes()[..3]);
        self.send(build_id(7, PGN_TP_CM, target, source), data, now + Duration::from_millis(200))
    }

    fn change_phase(&mut self, phase: Phase, message: &'static str) {
        if let Some(pending) = self.pending.as_mut() {
            pending.phase = phase;
            if let Some(status) = self.result.as_mut() {
                status.message = message;
            }
        }
    }

    fn close_transfer(&mut self, message: &'static str, send_abort: Option<u8>, now: Instant) {
        self.cancel_sends();
        if let (Some(reason), Some(pending)) = (send_abort, self.pending.as_ref()) {
            self.send_control(pending.target, pending.kind, [TP_CM_ABORT, reason, 0xFF, 0xFF, 0xFF], now);
        }
        self.finish(message, None);
    }

    pub fn tick(&mut self, now: Instant) -> Vec<Dispatch> {
        self.tickets
            .retain(|ticket| ticket.state().completed.is_none() && now < ticket.deadline + QUEUE_TIMEOUT);
        self.advance(now);
        std::mem::take(&mut self.sends)
    }

    fn advance(&mut self, now: Instant) {
        let Some(pending) = self.pending.as_ref() else { return };
        let (ticket, claim) = match &pending.phase {
            Phase::Probe(ticket) | Phase::Claim(ticket) => (ticket, true),
            Phase::Reply(ticket) | Phase::Acknowledge { ticket, .. } => (ticket, false),
            Phase::Transport(transfer) => (&transfer.ticket, false),
        };
        let completed = match ticket.state().completed {
            Some((_, Err(error))) => {
                if claim {
                    self.address = None;
                }
                self.finish("Couldn’t send on this channel", Some(error));
                return;
            }
            Some((at, Ok(()))) => Some(at),
            None if now >= ticket.deadline + QUEUE_TIMEOUT || (now >= ticket.deadline && ticket.state().started.is_none()) => {
                ticket.cancel();
                if claim {
                    self.address = None;
                }
                self.finish("CAN transmit queue timed out", None);
                return;
            }
            None => None,
        };
        match &pending.phase {
            Phase::Probe(_) if completed.is_some_and(|at| now >= at + CLAIM_WAIT) => {
                let address = self.address.unwrap();
                if self.occupied.contains(&address.source) {
                    self.address = None;
                    self.finish("That tester address is already in use", None);
                } else {
                    let ticket = self.send_claim(address.source, address.name.expect("a NAME was supplied for the probe"), now);
                    self.change_phase(Phase::Claim(ticket), "Claiming tester address…");
                }
            }
            Phase::Claim(_) if completed.is_some_and(|at| now >= at + CLAIM_WAIT) => {
                let ticket = self.send_request(self.address.unwrap(), pending.target, pending.kind, now);
                self.change_phase(Phase::Reply(ticket), "Waiting for report…");
            }
            Phase::Reply(_) if completed.is_some_and(|at| now >= pending.bam_deadline.unwrap_or(at + RESPONSE_TIMEOUT)) => {
                let message = if pending.broadcast_dm1 {
                    "DM1 received after request"
                } else {
                    "No report received before timeout"
                };
                self.finish(message, None);
            }
            Phase::Transport(transfer)
                if now >= transfer.limit
                    || transfer
                        .packet_deadline
                        .or_else(|| completed.map(|at| at + TP_FIRST_PACKET_TIMEOUT))
                        .is_some_and(|deadline| now >= deadline) =>
            {
                self.close_transfer("Multi-packet reply timed out", Some(3), now);
            }
            Phase::Acknowledge { valid, .. } if completed.is_some() => {
                self.finish(if *valid { "Report received" } else { "Malformed report received" }, None);
            }
            _ => {}
        }
    }

    pub fn observe(&mut self, id: J1939Info, data: &[u8], now: Instant) {
        let probing = self.pending.as_ref().is_some_and(|p| matches!(p.phase, Phase::Probe(_)));
        // Some adapters can report the tester's sends back as RX traffic.
        if id.sa < NULL && (probing || self.address.is_none_or(|address| id.sa != address.source)) {
            self.occupied.insert(id.sa);
        }
        let Some(address) = self.address else { return };
        if id.pgn == PGN_ADDRESS_CLAIM && id.da == GLOBAL && id.sa < NULL && data.len() == 8 {
            let same_name = address.name.is_some_and(|name| data == name.to_le_bytes());
            let conflict = if id.sa == address.source && (probing || !same_name) {
                self.occupied.insert(id.sa);
                Some("Another device claimed the tester address")
            } else if id.sa != address.source && same_name {
                Some("The tester NAME is already in use")
            } else {
                None
            };
            if let Some(message) = conflict {
                self.address = None;
                self.cancel_sends();
                self.finish(message, None);
            }
            return;
        }
        if id.pgn == PGN_REQUEST && (id.da == GLOBAL || id.da == address.source) {
            if data == &PGN_ADDRESS_CLAIM.to_le_bytes()[..3]
                && !self
                    .pending
                    .as_ref()
                    .is_some_and(|p| matches!(p.phase, Phase::Probe(_) | Phase::Claim(_)))
            {
                if let Some(name) = address.name {
                    self.send_claim(address.source, name, now);
                }
            }
            return;
        }
        let Some(pending) = self.pending.as_ref().filter(|pending| pending.target == id.sa) else {
            return;
        };
        let kind = pending.kind;
        let pgn_matches = data.get(5..8) == Some(&kind.pgn().to_le_bytes()[..3]);
        match &pending.phase {
            Phase::Reply(ticket) if after_send(ticket, now, Some(RESPONSE_TIMEOUT)) => {
                if id.pgn == PGN_ACK
                    && data.len() == 8
                    && pgn_matches
                    && ((id.da == GLOBAL && data[4] == address.source)
                        || (id.da == address.source && (data[4] == GLOBAL || data[4] == address.source)))
                {
                    let message = match data[0] {
                        1 => "ECU does not support this request",
                        2 => "ECU denied the request",
                        3 => "ECU cannot respond right now",
                        _ => return,
                    };
                    self.finish(message, None);
                } else if id.pgn == PGN_TP_CM && id.da == GLOBAL && data.len() == 8 && pgn_matches && data[0] == TP_CM_BAM {
                    if let Some(pending) = self.pending.as_mut().filter(|pending| pending.bam_deadline.is_none()) {
                        let size = usize::from(u16::from_le_bytes([data[1], data[2]]));
                        if size > 8 && size <= TP_MAX_SIZE && (size - 2) % 4 == 0 && size.div_ceil(7) == usize::from(data[3]) {
                            let transfer_time = Duration::from_millis(200 * u64::from(data[3]));
                            pending.bam_deadline = Some(now + RESPONSE_TIMEOUT.max(transfer_time + TP_PACKET_TIMEOUT));
                        }
                    }
                } else if id.pgn == PGN_TP_CM && id.da == address.source && data.len() == 8 && pgn_matches && data[0] == TP_CM_RTS {
                    let size = u16::from_le_bytes([data[1], data[2]]);
                    let packets = data[3];
                    let sender_limit = data[4];
                    if usize::from(size) > TP_MAX_SIZE
                        || size <= 8
                        || (size - 2) % 4 != 0
                        || size.div_ceil(7) != u16::from(packets)
                        || sender_limit == 0
                    {
                        self.close_transfer("Invalid transport announcement", Some(250), now);
                        return;
                    }
                    let count = packets.min(sender_limit);
                    let ticket = self.send_control(id.sa, kind, [CTS, count, 1, 0xFF, 0xFF], now);
                    self.change_phase(
                        Phase::Transport(Transfer {
                            size,
                            packets,
                            sender_limit,
                            next: 1,
                            window_end: u16::from(count),
                            ticket,
                            packet_deadline: None,
                            limit: now + TRANSFER_LIMIT,
                        }),
                        "Receiving multi-packet reply…",
                    );
                }
            }
            Phase::Transport(_) if id.da == address.source => {
                if id.pgn == PGN_TP_CM && data.len() == 8 {
                    if pgn_matches && data[0] == TP_CM_ABORT {
                        self.close_transfer("ECU aborted the multi-packet reply", None, now);
                    } else if data[0] == TP_CM_RTS {
                        self.close_transfer("ECU restarted an active transfer", Some(1), now);
                    }
                } else if id.pgn == PGN_TP_DT {
                    self.packet(id.sa, kind, data, now);
                }
            }
            _ => {}
        }
    }

    fn packet(&mut self, target: u8, kind: ReportKind, data: &[u8], now: Instant) {
        let Some(Pending {
            phase: Phase::Transport(transfer),
            ..
        }) = self.pending.as_mut()
        else {
            return;
        };
        let deadline = transfer
            .packet_deadline
            .or_else(|| transfer.ticket.state().completed.map(|(at, _)| at + TP_FIRST_PACKET_TIMEOUT));
        if now >= transfer.limit || deadline.is_some_and(|deadline| now >= deadline) {
            self.close_transfer("Multi-packet reply timed out", Some(3), now);
        } else if data.len() != 8 || u16::from(data[0]) != transfer.next || !after_send(&transfer.ticket, now, None) {
            self.close_transfer("Invalid multi-packet sequence", Some(7), now);
        } else {
            transfer.next += 1;
            transfer.packet_deadline = Some(now + TP_PACKET_TIMEOUT);
            if transfer.next > transfer.window_end && transfer.next <= u16::from(transfer.packets) {
                let count = (u16::from(transfer.packets) - transfer.next + 1).min(u16::from(transfer.sender_limit));
                transfer.window_end += count;
                transfer.packet_deadline = None;
                let next = transfer.next as u8;
                let ticket = self.send_control(target, kind, [CTS, count as u8, next, 0xFF, 0xFF], now);
                if let Some(Pending {
                    phase: Phase::Transport(transfer),
                    ..
                }) = self.pending.as_mut()
                {
                    transfer.ticket = ticket;
                }
            }
        }
    }

    pub fn report(&mut self, kind: ReportKind, source: u8, destination: Option<u8>, valid: bool, now: Instant) {
        let Some(pending) = self.pending.as_mut().filter(|p| p.target == source && p.kind == kind) else {
            return;
        };
        match &pending.phase {
            Phase::Transport(transfer)
                if self.address.is_some_and(|address| Some(address.source) == destination)
                    && transfer.next > u16::from(transfer.packets) =>
            {
                let [low, high] = transfer.size.to_le_bytes();
                let packets = transfer.packets;
                let ticket = self.send_control(source, kind, [END_ACK, low, high, packets, 0xFF], now);
                self.change_phase(Phase::Acknowledge { ticket, valid }, "Finishing multi-packet reply…");
            }
            Phase::Reply(ticket)
                if valid
                    && destination.is_none_or(|da| da == GLOBAL)
                    && (after_send(ticket, now, Some(RESPONSE_TIMEOUT))
                        || (destination == Some(GLOBAL) && pending.bam_deadline.is_some_and(|deadline| now < deadline))) =>
            {
                if kind == ReportKind::Dm1 {
                    pending.broadcast_dm1 = true;
                    if let Some(result) = self.result.as_mut() {
                        result.message = "DM1 received after request";
                    }
                } else {
                    self.finish("DM2 received", None);
                }
            }
            _ => {}
        }
    }
}

fn after_send(ticket: &DiagnosticTx, at: Instant, response_timeout: Option<Duration>) -> bool {
    let state = ticket.state();
    state.started.is_some_and(|started| at >= started)
        && state
            .completed
            .is_none_or(|(sent, result)| result.is_ok() && response_timeout.is_none_or(|timeout| at < sent + timeout))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::can_communication::{ChannelSettings, FrameFormat};
    use crate::j1939::decode_id;

    fn tester(listen_only: bool) -> Tester {
        Tester {
            live: Some(LiveChannel::new(ChannelSettings {
                bitrate: 250_000,
                mode: FrameFormat::Classical,
                data_bitrate: None,
                timing: Default::default(),
                listen_only,
            })),
            ..Tester::default()
        }
    }

    fn request(kind: ReportKind) -> Request {
        Request {
            channel: 1,
            kind,
            source: 0xF9,
            target: 0x21,
            name: "0000000000001005".into(),
        }
    }

    fn sent(tester: &mut Tester, now: Instant, id: u32, bytes: &[u8]) {
        let sends = tester.tick(now);
        assert_eq!(sends.len(), 1);
        let send = &sends[0];
        assert_eq!(send.frame.can_id, id);
        assert_eq!(send.frame.data, bytes);
        assert!(send.ticket.begin(now));
        send.ticket.complete(now, Ok(()));
    }

    fn start(tester: &mut Tester, kind: ReportKind, now: Instant) -> Instant {
        tester.request(request(kind), now).unwrap();
        sent(tester, now, 0x18EAFFFE, &[0x00, 0xEE, 0]);
        let claim_at = now + CLAIM_WAIT;
        sent(tester, claim_at, 0x18EEFFF9, &0x1005u64.to_le_bytes());
        let request_at = claim_at + CLAIM_WAIT;
        sent(tester, request_at, 0x18EA21F9, &kind.pgn().to_le_bytes()[..3]);
        request_at
    }

    #[test]
    fn blank_name_sends_a_diagnostic_request_without_claiming_an_address() {
        for kind in [ReportKind::Dm1, ReportKind::Dm2] {
            let mut tester = tester(false);
            let now = Instant::now();
            let mut request = request(kind);
            request.name.clear();
            tester.request(request, now).unwrap();
            sent(&mut tester, now, 0x18EA21F9, &kind.pgn().to_le_bytes()[..3]);
            let later = now + Duration::from_millis(10);
            tester.observe(decode_id(0x18EAFF18), &[0, 0xEE, 0], later);
            assert!(
                tester.tick(later).is_empty(),
                "direct requests do not participate in address claiming"
            );
            tester.report(kind, 0x21, None, true, later);
            assert!(tester.tick(later + RESPONSE_TIMEOUT).is_empty());
            assert_eq!(
                tester.view().unwrap().message,
                if kind == ReportKind::Dm1 {
                    "DM1 received after request"
                } else {
                    "DM2 received"
                }
            );
        }
    }

    #[test]
    fn clearing_the_name_stops_address_claim_replies_and_keeps_direct_transport() {
        let mut tester = tester(false);
        let now = start(&mut tester, ReportKind::Dm1, Instant::now());
        assert!(tester.tick(now + RESPONSE_TIMEOUT).is_empty());
        let now = now + RESPONSE_TIMEOUT + Duration::from_millis(1);
        tester.observe(decode_id(0x18EAFF18), &[0, 0xEE, 0], now);
        let mut request = request(ReportKind::Dm1);
        request.name.clear();
        tester.request(request, now).unwrap();
        sent(&mut tester, now, 0x18EA21F9, &[0xCA, 0xFE, 0]);

        let later = now + Duration::from_millis(10);
        tester.observe(decode_id(0x18EAFF18), &[0, 0xEE, 0], later);
        tester.observe(decode_id(0x1CECF921), &[16, 10, 0, 2, 2, 0xCA, 0xFE, 0], later);
        sent(&mut tester, later, 0x1CEC21F9, &[17, 2, 1, 0xFF, 0xFF, 0xCA, 0xFE, 0]);
    }

    #[test]
    fn direct_requests_reject_an_address_already_seen_on_the_bus() {
        let mut tester = tester(false);
        let now = Instant::now();
        tester.observe(decode_id(0x18FECAF9), &[0, 255, 0, 0, 0, 0, 255, 255], now);
        let mut request = request(ReportKind::Dm1);
        request.name.clear();
        assert!(tester.request(request, now).is_err());
        assert!(tester.tick(now).is_empty());
    }

    #[test]
    fn directed_dm2_honors_sender_window_and_preserves_receiver_address() {
        let mut tester = tester(false);
        let request_at = start(&mut tester, ReportKind::Dm2, Instant::now());
        let now = request_at + Duration::from_millis(5);
        let rts = [16, 10, 0, 2, 1, 0xCB, 0xFE, 0];
        tester.observe(decode_id(0x1CECFA21), &rts, now);
        assert!(tester.tick(now).is_empty(), "other tester’s transfer remains passive");
        tester.observe(decode_id(0x1CECF921), &rts, now);
        sent(&mut tester, now, 0x1CEC21F9, &[17, 1, 1, 0xFF, 0xFF, 0xCB, 0xFE, 0]);
        let now = now + Duration::from_millis(10);
        let dt = decode_id(0x1CEBF921);
        tester.observe(dt, &[1, 0, 0xFF, 1, 0, 4, 1, 2], now);
        sent(&mut tester, now, 0x1CEC21F9, &[17, 1, 2, 0xFF, 0xFF, 0xCB, 0xFE, 0]);
        let now = now + Duration::from_millis(10);
        tester.observe(dt, &[2, 0, 4, 1, 0xFF, 0xFF, 0xFF, 0xFF], now);
        tester.report(ReportKind::Dm2, 0x21, Some(0xFA), true, now);
        assert!(tester.tick(now).is_empty());
        tester.report(ReportKind::Dm2, 0x21, Some(0xF9), true, now);
        sent(&mut tester, now, 0x1CEC21F9, &[19, 10, 0, 2, 0xFF, 0xCB, 0xFE, 0]);
        assert!(tester.tick(now).is_empty());
        assert_eq!(tester.view().unwrap().message, "Report received");
    }

    #[test]
    fn periodic_dm1_does_not_hide_a_matching_negative_response() {
        let mut tester = tester(false);
        let now = start(&mut tester, ReportKind::Dm1, Instant::now()) + Duration::from_millis(20);
        tester.report(ReportKind::Dm1, 0x21, None, true, now);
        assert!(tester.view().unwrap().pending);
        tester.observe(decode_id(0x18E8FF21), &[1, 0xFF, 0xFF, 0xFF, 0xFA, 0xCA, 0xFE, 0], now);
        assert!(tester.view().unwrap().pending);
        tester.observe(decode_id(0x18E8FF21), &[1, 0xFF, 0xFF, 0xFF, 0xF9, 0xCA, 0xFE, 0], now);
        assert_eq!(tester.view().unwrap().message, "ECU does not support this request");
    }

    #[test]
    fn probes_for_existing_address_and_listen_only_never_transmits() {
        let now = Instant::now();
        let mut passive = tester(true);
        assert!(passive.request(request(ReportKind::Dm1), now).is_err());
        assert!(passive.tick(now).is_empty());
        let mut active = tester(false);
        active.request(request(ReportKind::Dm1), now).unwrap();
        sent(&mut active, now, 0x18EAFFFE, &[0x00, 0xEE, 0]);
        active.observe(decode_id(0x18EEFFF9), &0x1234u64.to_le_bytes(), now + Duration::from_millis(2));
        assert!(active.tick(now + CLAIM_WAIT).is_empty());
        assert_eq!(active.view().unwrap().message, "Another device claimed the tester address");
    }

    #[test]
    fn incomplete_transport_aborts_and_stop_cancels_pending_flow_control() {
        let mut tester = tester(false);
        let start_at = start(&mut tester, ReportKind::Dm2, Instant::now());
        let now = start_at + Duration::from_millis(5);
        let rts = [16, 10, 0, 2, 2, 0xCB, 0xFE, 0];
        tester.observe(decode_id(0x1CECF921), &rts, now);
        sent(&mut tester, now, 0x1CEC21F9, &[17, 2, 1, 0xFF, 0xFF, 0xCB, 0xFE, 0]);
        sent(
            &mut tester,
            now + TP_FIRST_PACKET_TIMEOUT,
            0x1CEC21F9,
            &[255, 3, 0xFF, 0xFF, 0xFF, 0xCB, 0xFE, 0],
        );
        assert_eq!(tester.view().unwrap().message, "Multi-packet reply timed out");

        let now = now + TRANSFER_LIMIT;
        tester.request(request(ReportKind::Dm2), now).unwrap();
        sent(&mut tester, now, 0x18EA21F9, &[0xCB, 0xFE, 0]);
        tester.observe(decode_id(0x1CECF921), &rts, now);
        let queued = tester.tick(now).pop().unwrap();
        tester.close("Capture stopped");
        assert!(!queued.ticket.begin(now));
        assert_eq!(tester.view().unwrap().message, "Capture stopped");
    }

    #[test]
    fn bam_started_on_time_can_finish_after_the_single_frame_deadline() {
        let mut tester = tester(false);
        let now = start(&mut tester, ReportKind::Dm2, Instant::now());
        tester.observe(decode_id(0x1CECFF21), &[32, 142, 0, 21, 255, 0xCB, 0xFE, 0], now);
        let later = now + Duration::from_secs(3);
        assert!(tester.tick(later).is_empty());
        assert!(tester.view().unwrap().pending);
        tester.report(ReportKind::Dm2, 0x21, Some(GLOBAL), true, later);
        assert_eq!(tester.view().unwrap().message, "DM2 received");
    }
}
