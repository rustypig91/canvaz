use super::*;
use crate::can_communication::{ChannelSettings, FrameMetadata};
use serde_json::{json, Value};

fn settings(listen_only: bool) -> ChannelSettings {
    ChannelSettings {
        mode: FrameFormat::Fd,
        bitrate: 500_000,
        data_bitrate: Some(2_000_000),
        timing: Default::default(),
        listen_only,
    }
}

fn config(channel: u32, format: FrameFormat, extended: bool) -> TargetConfig {
    TargetConfig {
        name: format!("ECU {channel}"),
        channel,
        format,
        brs: false,
        tx_dl: None,
        timing: Timing::default(),
        enabled_at: Instant::now(),
        request: Endpoint { id: 0x7e0, extended },
        response: Endpoint { id: 0x7e8, extended },
    }
}

struct Clock(Instant);

impl Clock {
    fn new() -> Self {
        Self(Instant::now() + Duration::from_millis(10))
    }
    fn at(&self, ms: u64) -> Instant {
        self.0 + Duration::from_millis(ms)
    }
}

fn receive(tx: &mut Transaction, clock: &Clock, ms: u64, data: &[u8]) {
    tx.input(&Input {
        channel: tx.config.channel,
        endpoint: tx.config.response,
        metadata: FrameMetadata { format: tx.config.format, ..Default::default() },
        stamp: Stamp {
            at: clock.at(ms),
            timestamp_ms: 0,
            sequence: ms,
            local: false,
            send_started: None,
        },
        data,
    });
}

fn read_transaction(clock: &Clock, read: Read) -> (Transaction, Arc<DiagnosticTx>) {
    let mut target = config(1, FrameFormat::Classical, true);
    target.timing.padding = Some(0xcc);
    let live = LiveChannel::new(settings(false));
    let expected = read.payload();
    let mut tx = Transaction::new(1, 1, target, live, read, clock.at(0));
    let dispatch = tx.take_dispatch().unwrap();
    assert_eq!(dispatch.frame.can_id, 0x7e0);
    assert!(dispatch.frame.is_extended);
    assert_eq!(dispatch.frame.metadata.format, FrameFormat::Classical);
    assert_eq!(dispatch.frame.data[0], 3);
    assert_eq!(&dispatch.frame.data[1..4], expected);
    assert_eq!(&dispatch.frame.data[4..], &[0xcc; 4]);
    (tx, dispatch.ticket)
}

const DID: Read = Read::Did { did: 0xf190 };
const DID_REPLY: &[u8] = &[4, 0x62, 0xf1, 0x90, 0x41, 0xcc, 0xcc, 0xcc];
const DID_FIRST: &[u8] = &[0x10, 10, 0x62, 0xf1, 0x90, 0x41, 0x42, 0x43];
const DID_LAST: &[u8] = &[0x21, 0x44, 0x45, 0x46, 0x47, 0xcc, 0xcc, 0xcc];

#[test]
fn a_uds_target_controls_outgoing_fd_frame_sizes() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    bus.uds.open(1, live.clone());
    let mut target = config(1, FrameFormat::Fd, false);
    target.tx_dl = Some(10);
    assert!(bus.uds.save_target(None, target.clone(), "CAN FD".into()).is_err());
    target.tx_dl = Some(12);
    target.timing.padding = Some(0xcc);
    let id = bus.uds.save_target(None, target.clone(), "CAN FD".into()).unwrap();
    let payload: Vec<u8> = (0..25).map(|byte| 0xb2 + byte).collect();
    bus.uds.read(id, Read::Custom {
        payload: payload.clone(), response_prefix: vec![0xab], send_only: false,
    }).unwrap();
    let first = bus.uds.take_dispatches().pop().unwrap();
    assert_eq!(first.frame.data.len(), 12);
    assert_eq!(&first.frame.data[2..], &payload[..10]);
    assert!(first.ticket.begin(bus.clock.at(1)));
    bus.sent(&first, bus.clock.at(1), 2);
    bus.input(1, live.instance, 3, &target, true, &[0x30, 0, 0]);
    let next = bus.uds.dispatch_due(bus.clock.at(3)).pop().unwrap();
    assert_eq!(next.frame.data[0], 0x21);
    assert_eq!(&next.frame.data[1..], &payload[10..21]);
    assert!(next.ticket.begin(bus.clock.at(4)));
    bus.sent(&next, bus.clock.at(4), 5);
    let last = bus.uds.dispatch_due(bus.clock.at(5)).pop().unwrap();
    assert_eq!(last.frame.data[0], 0x22);
    assert_eq!(&last.frame.data[1..5], &payload[21..]);
    assert_eq!(&last.frame.data[5..], &[0xcc; 3]);
}

#[test]
fn fd_reply_uses_the_peer_first_frame_size_and_ignores_invalid_single_frames() {
    for (tx_dl, rx_dl) in [(12, 64), (64, 12)] {
        let mut bus = Bus::new();
        let live = LiveChannel::new(settings(false));
        bus.uds.open(1, live.clone());
        let mut target = config(1, FrameFormat::Fd, false);
        target.tx_dl = Some(tx_dl);
        let id = bus.uds.save_target(None, target.clone(), "CAN FD".into()).unwrap();
        bus.uds.read(id, DID).unwrap();
        let request = bus.uds.take_dispatches().pop().unwrap();
        assert_eq!(request.frame.data, [3, 0x22, 0xf1, 0x90]);
        assert!(request.ticket.begin(bus.clock.at(1)));
        bus.sent(&request, bus.clock.at(1), 2);

        // Two full frames and nine final bytes. The last CF needs CAN_DL 12 in both cases.
        let length = (rx_dl - 2) + (rx_dl - 1) + 9;
        let mut payload: Vec<u8> = (0..length as u8).collect();
        payload[..3].copy_from_slice(&[0x62, 0xf1, 0x90]);
        let mut first = vec![0x10, length as u8];
        first.extend_from_slice(&payload[..rx_dl - 2]);
        bus.input(1, live.instance, 3, &target, true, &first);
        let flow = bus.uds.take_dispatches().pop().unwrap();
        assert_eq!(flow.frame.data, [0x30, 0, 0]);
        assert_eq!(flow.frame.metadata.format, FrameFormat::Fd);
        assert!(flow.ticket.begin(bus.clock.at(4)));
        bus.sent(&flow, bus.clock.at(4), 5);

        // CAN_DL 12 requires an escape and SF_DL in 8..=10 (Table 14).
        bus.input(1, live.instance, 6, &target, true, &[4, 0x62, 0xf1, 0x90, 1, 0, 0, 0, 0, 0, 0, 0]);
        bus.input(1, live.instance, 7, &target, true, &[0, 7, 0x62, 0xf1, 0x90, 1, 2, 3, 4, 0, 0, 0]);
        let mut middle = vec![0x21];
        middle.extend_from_slice(&payload[rx_dl - 2..length - 9]);
        bus.input(1, live.instance, 8, &target, true, &middle);
        let mut last = vec![0x22];
        last.extend_from_slice(&payload[length - 9..]);
        last.extend_from_slice(&[0xcc, 0xcc]);
        bus.input(1, live.instance, 9, &target, true, &last);
        let view = bus.snapshot();
        assert_eq!(view["reads"][0]["status"], "positive");
        assert_eq!(view["reads"][0]["reply"], json!(payload));
        assert_eq!(view["history"][0]["pairing"], "matched");
        assert_eq!(view["history"][0]["sequences"], json!([2, 3, 6, 7]));
        let completed = bus.uds.take_completed();
        assert_eq!(completed.len(), 1);
        assert_eq!(completed[0].frame.data, payload);
    }
}

#[test]
fn custom_fd_request_obeys_flow_control_and_reassembles_a_proprietary_reply() {
    let clock = Clock::new();
    let mut target = config(1, FrameFormat::Fd, false);
    target.brs = true;
    target.timing.padding = Some(0xcc);
    let live = LiveChannel::new(settings(false));
    let request = Read::Custom {
        payload: (0..200).map(|i| (i + 0xb2) as u8).collect(),
        response_prefix: vec![0xab, 0x42],
        send_only: false,
    };
    let payload = request.payload();
    let mut tx = Transaction::new(1, 1, target, live, request, clock.at(0));
    let first = tx.take_dispatch().unwrap();
    assert_eq!(first.frame.metadata, FrameMetadata::fd(true, false));
    assert_eq!(&first.frame.data[..2], &[0x10, 200]);
    assert_eq!(&first.frame.data[2..], &payload[..62]);
    assert!(first.ticket.begin(clock.at(1)));
    receive(&mut tx, &clock, 2, &[0x31, 0, 0]);
    first.ticket.complete(clock.at(3), Ok(()));
    tx.tick(clock.at(3));
    assert!(tx.view.status == Status::WaitingFlowControl);
    assert!(tx.take_dispatch().is_none());
    receive(&mut tx, &clock, 4, &[0x30, 1, 5]);
    let cf1 = tx.take_dispatch().unwrap();
    assert_eq!(cf1.frame.data[0], 0x21);
    assert_eq!(&cf1.frame.data[1..], &payload[62..125]);
    assert!(cf1.ticket.begin(clock.at(5)));
    cf1.ticket.complete(clock.at(6), Ok(()));
    tx.tick(clock.at(6));
    assert!(tx.view.status == Status::WaitingFlowControl);

    receive(&mut tx, &clock, 7, &[0x30, 0, 5]);
    assert_eq!(tx.next_send_at(), Some(clock.at(11)));
    tx.dispatch_due(clock.at(10));
    assert!(tx.take_dispatch().is_none());
    tx.dispatch_due(clock.at(11));
    let cf2 = tx.take_dispatch().unwrap();
    assert_eq!(cf2.frame.data[0], 0x22);
    assert_eq!(&cf2.frame.data[1..], &payload[125..188]);
    assert!(cf2.ticket.begin(clock.at(11)));
    cf2.ticket.complete(clock.at(12), Ok(()));
    tx.tick(clock.at(12));
    assert_eq!(tx.next_send_at(), Some(clock.at(17)));
    tx.dispatch_due(clock.at(17));
    let last = tx.take_dispatch().unwrap();
    assert_eq!(last.frame.data[0], 0x23);
    assert_eq!(&last.frame.data[1..13], &payload[188..]);
    assert_eq!(&last.frame.data[13..], &[0xcc; 3]);
    assert!(last.ticket.begin(clock.at(18)));
    receive(&mut tx, &clock, 19, &[3, 0x7f, 0xb2, 0x78]);
    last.ticket.complete(clock.at(20), Ok(()));
    tx.tick(clock.at(20));
    assert!(tx.view.status == Status::ResponsePending);

    receive(&mut tx, &clock, 21, &[2, 0xab, 0x41]);
    assert!(!tx.view.done);
    let mut reply_first = vec![0x10, 66, 0xab, 0x42];
    reply_first.resize(64, 0x55);
    receive(&mut tx, &clock, 22, &reply_first);
    let flow = tx.take_dispatch().unwrap();
    assert_eq!(flow.frame.metadata, FrameMetadata::fd(true, false));
    assert_eq!(&flow.frame.data[..3], &[0x30, 0, 0]);
    assert!(flow.ticket.begin(clock.at(23)));
    flow.ticket.complete(clock.at(24), Ok(()));
    receive(&mut tx, &clock, 25, &[0x21, 1, 2, 3, 4]);
    assert!(tx.view.status == Status::Positive);
    assert_eq!(tx.view.reply.len(), 66);
    assert_eq!(&tx.view.reply[..2], &[0xab, 0x42]);
    assert_eq!(&tx.view.reply[62..], &[1, 2, 3, 4]);
}

#[test]
fn built_in_reads_use_can_fd_and_decode_standard_replies() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    bus.uds.open(1, live.clone());
    let target = config(1, FrameFormat::Fd, false);
    let id = bus.uds.save_target(None, target.clone(), "CAN FD".into()).unwrap();

    bus.uds.read(id, DID).unwrap();
    let send = bus.uds.take_dispatches().pop().unwrap();
    assert_eq!(send.frame.metadata, FrameMetadata::fd(false, false));
    assert_eq!(send.frame.data, [3, 0x22, 0xf1, 0x90]);
    assert!(send.ticket.begin(bus.clock.at(1)));
    bus.sent(&send, bus.clock.at(1), 2);
    bus.input(1, live.instance, 3, &target, true, &[0, 10, 0x62, 0xf1, 0x90, 1, 2, 3, 4, 5, 6, 7]);
    let result = bus.snapshot();
    assert_eq!(result["reads"][0]["status"], "positive");
    assert_eq!(result["reads"][0]["decoded"]["data"], json!([1, 2, 3, 4, 5, 6, 7]));
    assert_eq!(result["history"][0]["pairing"], "matched");

    bus.uds.read(id, Read::Dtcs { mask: 8 }).unwrap();
    let send = bus.uds.take_dispatches().pop().unwrap();
    assert_eq!(send.frame.metadata, FrameMetadata::fd(false, false));
    assert_eq!(send.frame.data, [3, 0x19, 2, 8]);
    assert!(send.ticket.begin(bus.clock.at(4)));
    bus.sent(&send, bus.clock.at(4), 5);
    bus.input(1, live.instance, 6, &target, true, &[3, 0x59, 2, 0xff]);
    let result = bus.snapshot();
    assert_eq!(result["reads"][0]["status"], "positive");
    assert_eq!(result["reads"][0]["decoded"]["records"], json!([]));
    assert_eq!(result["history"][0]["pairing"], "matched");
}

#[test]
fn custom_prefix_ignores_negative_replies_for_other_services() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    bus.uds.open(1, live.clone());
    let target = config(1, FrameFormat::Classical, false);
    let id = bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    bus.uds.read(id, Read::Custom {
        payload: vec![0xb2], response_prefix: vec![0x7f], send_only: false,
    }).unwrap();
    let send = bus.uds.take_dispatches().pop().unwrap();
    assert!(send.ticket.begin(bus.clock.at(1)));
    bus.sent(&send, bus.clock.at(1), 2);
    bus.input(1, live.instance, 3, &target, true, &[3, 0x7f, 0xb3, 0x31]);
    assert_eq!(bus.snapshot()["reads"][0]["status"], "waiting");
    assert_eq!(bus.snapshot()["history"][0]["pairing"], "unmatched");
    bus.input(1, live.instance, 4, &target, true, &[3, 0x7f, 0xb2, 0x31]);
    assert_eq!(bus.snapshot()["reads"][0]["status"], "negative");
    assert_eq!(bus.snapshot()["history"][0]["pairing"], "matched");
}

#[test]
fn mismatched_segmented_reply_preserves_the_pending_response_window() {
    let clock = Clock::new();
    let target = config(1, FrameFormat::Classical, false);
    let live = LiveChannel::new(settings(false));
    let mut tx = Transaction::new(1, 1, target, live, Read::Custom {
        payload: vec![0xb2], response_prefix: vec![0xf2, 1, 2, 3, 4, 5, 6], send_only: false,
    }, clock.at(0));
    let send = tx.take_dispatch().unwrap();
    assert!(send.ticket.begin(clock.at(1)));
    send.ticket.complete(clock.at(2), Ok(()));
    receive(&mut tx, &clock, 3, &[3, 0x7f, 0xb2, 0x78]);
    receive(&mut tx, &clock, 4, &[0x10, 8, 0xf2, 1, 2, 3, 4, 5]);
    let flow = tx.take_dispatch().unwrap();
    assert!(flow.ticket.begin(clock.at(5)));
    flow.ticket.complete(clock.at(6), Ok(()));
    receive(&mut tx, &clock, 7, &[0x21, 0xff, 0xff]);
    assert!(tx.view.status == Status::ResponsePending);
    let restored = serde_json::to_value(&tx.view).unwrap();
    assert_eq!(restored["reply"], json!([0x7f, 0xb2, 0x78]));
    assert_eq!(restored["decoded"]["code"], 0x78);
    tx.tick(clock.at(2000));
    assert!(!tx.view.done);
    receive(&mut tx, &clock, 2001, &[7, 0xf2, 1, 2, 3, 4, 5, 6]);
    assert!(tx.view.status == Status::Positive);
}

#[test]
fn raw_request_matches_the_standard_session_control_echo() {
    let clock = Clock::new();
    let target = config(1, FrameFormat::Classical, false);
    let live = LiveChannel::new(settings(false));
    let mut tx = Transaction::new(1, 1, target, live, Read::Custom {
        payload: vec![0x10, 0x03], response_prefix: Vec::new(), send_only: false,
    }, clock.at(0));
    let request = tx.take_dispatch().unwrap();
    assert_eq!(request.frame.data[..3], [2, 0x10, 0x03]);
    assert!(request.ticket.begin(clock.at(1)));
    request.ticket.complete(clock.at(2), Ok(()));
    receive(&mut tx, &clock, 3, &[6, 0x50, 0x01, 0, 0x32, 1, 0xf4]);
    assert!(tx.view.status == Status::Waiting);
    receive(&mut tx, &clock, 4, &[6, 0x50, 0x03, 0, 0x32, 1, 0xf4]);
    assert!(tx.view.status == Status::Positive);
}

#[test]
fn standard_reply_with_a_segmented_exact_echo_matches_after_reassembly() {
    let clock = Clock::new();
    let target = config(1, FrameFormat::Classical, false);
    let live = LiveChannel::new(settings(false));
    let request = Read::Custom {
        payload: vec![0x3d, 0x24, 0x11, 0x22, 0x33, 0x44, 0, 1, 0x5a],
        response_prefix: Vec::new(),
        send_only: false,
    };
    let mut tx = Transaction::new(1, 1, target, live, request, clock.at(0));
    let first = tx.take_dispatch().unwrap();
    assert!(first.ticket.begin(clock.at(1)));
    first.ticket.complete(clock.at(2), Ok(()));
    receive(&mut tx, &clock, 3, &[0x30, 0, 0]);
    let last = tx.take_dispatch().unwrap();
    assert!(last.ticket.begin(clock.at(4)));
    last.ticket.complete(clock.at(5), Ok(()));

    receive(&mut tx, &clock, 6, &[0x10, 9, 0x7d, 0x24, 0x11, 0x22, 0x33, 0x44]);
    receive(&mut tx, &clock, 7, &[0x10, 8, 0x7d, 0x24, 0x11, 0x22, 0x33, 0x45]);
    assert!(tx.take_dispatch().is_none());

    for (at, size) in [(8, 2), (12, 1)] {
        receive(&mut tx, &clock, at, &[0x10, 8, 0x7d, 0x24, 0x11, 0x22, 0x33, 0x44]);
        let flow = tx.take_dispatch().expect("send Flow Control for the matching First Frame");
        assert_eq!(flow.frame.data, [0x30, 0, 0]);
        assert!(flow.ticket.begin(clock.at(at + 1)));
        flow.ticket.complete(clock.at(at + 2), Ok(()));
        receive(&mut tx, &clock, at + 3, &[0x21, 0, size]);
        if size == 2 {
            assert!(tx.view.status == Status::Waiting);
        }
    }
    assert!(tx.view.status == Status::Positive);
    assert_eq!(tx.view.reply, [0x7d, 0x24, 0x11, 0x22, 0x33, 0x44, 0, 1]);
}

#[test]
fn send_only_custom_requests_do_not_leave_the_target_busy() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    bus.uds.open(1, live.clone());
    let target = config(1, FrameFormat::Classical, false);
    let id = bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    let request = Read::Custom { payload: vec![0xb2], response_prefix: Vec::new(), send_only: true };
    let tx_id = bus.uds.read(id, request.clone()).unwrap();
    let send = bus.uds.take_dispatches().pop().unwrap();
    assert_eq!(&send.frame.data, &[1, 0xb2]);
    assert!(send.ticket.begin(bus.clock.at(1)));
    send.ticket.complete(bus.clock.at(2), Ok(()));
    bus.uds.frame(1, &send.frame, FrameBoundary {
        instance: live.instance, at: bus.clock.at(2), diagnostic: Some(tx_id), send_started: Some(bus.clock.at(1)),
    }, 1, 2, true);
    bus.uds.tick(bus.clock.at(3));
    let snapshot = bus.snapshot();
    assert_eq!(snapshot["reads"][0]["status"], "sent");
    assert_eq!(snapshot["history"][0]["pairing"], "send_only");
    assert!(bus.uds.read(id, request).is_ok());
}

#[test]
fn classical_custom_request_and_reply_cross_the_12_bit_length_boundary() {
    let clock = Clock::new();
    let target = config(1, FrameFormat::Classical, false);
    let live = LiveChannel::new(settings(false));
    let mut payload: Vec<u8> = (0..4096).map(|i| i as u8).collect();
    payload[0] = 0xb2;
    let mut tx = Transaction::new(1, 1, target, live, Read::Custom {
        payload: payload.clone(), response_prefix: Vec::new(), send_only: false,
    }, clock.at(0));
    let first = tx.take_dispatch().unwrap();
    assert_eq!(&first.frame.data[..6], &[0x10, 0, 0, 0, 0x10, 0]);
    assert_eq!(&first.frame.data[6..], &payload[..2]);
    assert!(first.ticket.begin(clock.at(1)));
    first.ticket.complete(clock.at(2), Ok(()));
    receive(&mut tx, &clock, 3, &[0x30, 0, 0]);
    let mut at = 4;
    for (index, chunk) in payload[2..].chunks(7).enumerate() {
        let frame = tx.take_dispatch().unwrap();
        assert_eq!(frame.frame.data[0], 0x20 | ((index + 1) & 0x0f) as u8);
        assert_eq!(&frame.frame.data[1..], chunk);
        assert!(frame.ticket.begin(clock.at(at)));
        frame.ticket.complete(clock.at(at + 1), Ok(()));
        at += 2;
        tx.tick(clock.at(at));
    }
    assert!(tx.take_dispatch().is_none());
    assert!(tx.view.status == Status::Waiting);

    payload[0] = 0xf2;
    receive(&mut tx, &clock, at, &[0x10, 0, 0, 0, 0x10, 0, payload[0], payload[1]]);
    let flow = tx.take_dispatch().unwrap();
    assert_eq!(flow.frame.data, [0x30, 0, 0]);
    assert!(flow.ticket.begin(clock.at(at + 1)));
    flow.ticket.complete(clock.at(at + 2), Ok(()));
    at += 3;
    for (index, chunk) in payload[2..].chunks(7).enumerate() {
        let mut frame = vec![0x20 | ((index + 1) & 0x0f) as u8];
        frame.extend_from_slice(chunk);
        receive(&mut tx, &clock, at, &frame);
        at += 1;
    }
    assert!(tx.view.status == Status::Positive);
    assert_eq!(tx.view.reply, payload);
}

#[test]
fn p2_and_p2_star_use_send_and_receive_boundaries_and_accept_fast_segmented_replies() {
    let clock = Clock::new();
    let (mut tx, send) = read_transaction(&clock, DID);
    receive(&mut tx, &clock, 49, DID_REPLY);
    assert!(send.begin(clock.at(50)));
    receive(&mut tx, &clock, 49, DID_REPLY);
    receive(&mut tx, &clock, 55, &[3, 0x7f, 0x22, 0x78]);
    assert!(!tx.view.done);
    send.complete(clock.at(80), Ok(()));
    tx.tick(clock.at(100));
    assert_eq!(serde_json::to_value(&tx.view).unwrap()["status"], "response_pending");
    receive(&mut tx, &clock, 5_000, &[3, 0x7f, 0x22, 0x78]);
    receive(&mut tx, &clock, 9_999, DID_FIRST);
    let flow = tx.take_dispatch().unwrap();
    assert_eq!(flow.frame.data, [0x30, 0, 0, 0xcc, 0xcc, 0xcc, 0xcc, 0xcc]);
    assert_eq!(flow.frame.can_id, 0x7e0);
    assert!(flow.frame.is_extended);
    assert!(flow.ticket.begin(clock.at(10_001)));
    receive(&mut tx, &clock, 10_000, DID_LAST);
    receive(&mut tx, &clock, 10_003, DID_LAST);
    assert!(!tx.view.done);
    flow.ticket.complete(clock.at(10_010), Ok(()));
    tx.tick(clock.at(10_020));
    assert!(tx.view.status == Status::Positive);
    assert_eq!(tx.view.reply, [0x62, 0xf1, 0x90, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47]);
}

#[test]
fn short_consecutive_frame_timeout_starts_after_flow_control_transmission() {
    let clock = Clock::new();
    let mut target = config(1, FrameFormat::Classical, false);
    target.timing.n_cr_ms = 5;
    let live = LiveChannel::new(settings(false));
    let mut tx = Transaction::new(1, 1, target, live, DID, clock.at(0));
    let request = tx.take_dispatch().unwrap().ticket;
    assert!(request.begin(clock.at(1)));
    request.complete(clock.at(2), Ok(()));
    receive(&mut tx, &clock, 3, DID_FIRST);

    let flow = tx.take_dispatch().unwrap().ticket;
    tx.tick(clock.at(30));
    assert!(tx.view.status == Status::FlowControlQueued);
    assert!(flow.begin(clock.at(31)));
    flow.complete(clock.at(32), Ok(()));
    receive(&mut tx, &clock, 36, DID_LAST);
    assert!(tx.view.status == Status::Positive);
}

#[test]
fn early_consecutive_frame_preserves_receive_window_after_flow_control_completion() {
    let clock = Clock::new();
    let mut target = config(1, FrameFormat::Classical, false);
    target.timing.n_cr_ms = 5;
    let live = LiveChannel::new(settings(false));
    let mut tx = Transaction::new(1, 1, target, live, DID, clock.at(0));
    let request = tx.take_dispatch().unwrap().ticket;
    assert!(request.begin(clock.at(1)));
    request.complete(clock.at(2), Ok(()));
    receive(&mut tx, &clock, 3, &[0x10, 14, 0x62, 0xf1, 0x90, 1, 2, 3]);

    let flow = tx.take_dispatch().unwrap().ticket;
    assert!(flow.begin(clock.at(10)));
    receive(&mut tx, &clock, 11, &[0x21, 4, 5, 6, 7, 8, 9, 10]);
    flow.complete(clock.at(30), Ok(()));
    tx.tick(clock.at(33));
    assert!(tx.view.status == Status::Receiving);
    receive(&mut tx, &clock, 34, &[0x22, 11]);
    assert!(tx.view.status == Status::Positive);
    assert_eq!(&tx.view.reply[3..], &[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
}

#[test]
fn late_and_unrelated_first_frames_cannot_generate_flow_control() {
    let clock = Clock::new();
    let (mut tx, send) = read_transaction(&clock, DID);
    assert!(send.begin(clock.at(30)));
    send.complete(clock.at(40), Ok(()));
    receive(&mut tx, &clock, 1039, &[0x10, 10, 0x62, 0xf1, 0x91, 1, 2, 3]);
    receive(&mut tx, &clock, 1040, DID_FIRST);
    assert!(tx.take_dispatch().is_none());
    tx.tick(clock.at(1040));
    assert!(tx.view.status == Status::ResponseTimeout);

    let (mut tx, send) = read_transaction(&clock, DID);
    assert!(send.begin(clock.at(30)));
    send.complete(clock.at(40), Ok(()));
    receive(&mut tx, &clock, 1039, DID_FIRST);
    let flow = tx.take_dispatch().unwrap();
    assert!(flow.ticket.begin(clock.at(1042)));
    flow.ticket.complete(clock.at(1050), Ok(()));
    tx.tick(clock.at(2049));
    assert!(tx.view.status == Status::Receiving);
    tx.tick(clock.at(2050));
    assert!(tx.view.status == Status::Stalled);
}

#[test]
fn reserved_flow_status_aborts_a_segmented_uds_request() {
    let clock = Clock::new();
    let read = Read::Custom { payload: vec![0x36; 8], response_prefix: vec![], send_only: false };
    let mut tx = Transaction::new(1, 1, config(1, FrameFormat::Classical, false), LiveChannel::new(settings(false)), read, clock.at(0));
    let first = tx.take_dispatch().unwrap();
    assert!(first.ticket.begin(clock.at(1)));
    first.ticket.complete(clock.at(2), Ok(()));
    receive(&mut tx, &clock, 3, &[0x3f, 0, 0]);
    assert!(tx.view.status == Status::TxFailure);
    assert!(tx.take_dispatch().is_none());
}

#[test]
fn oversized_matching_first_frame_gets_flow_control_overflow_without_allocating_the_message() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    bus.uds.open(1, live.clone());
    let mut target = config(1, FrameFormat::Classical, false);
    target.timing.padding = Some(0xcc);
    let id = bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    bus.uds.read(id, DID).unwrap();
    let request = bus.uds.take_dispatches().pop().unwrap();
    assert!(request.ticket.begin(bus.clock.at(1)));
    bus.sent(&request, bus.clock.at(1), 2);
    bus.input(1, live.instance, 3, &target, true, &[0x10, 0, 0, 1, 0, 1, 0x62, 0xf2]);
    assert!(bus.uds.take_dispatches().is_empty());
    bus.input(1, live.instance, 4, &target, true, &[0x10, 0, 0, 1, 0, 1, 0x62, 0xf1]);
    let initial = bus.snapshot();
    let history_id = initial["history"][0]["id"].as_u64().unwrap();
    assert_eq!(initial["history"][0]["sequences"], json!([3]));
    let flow = bus.uds.take_dispatches().pop().unwrap();
    assert_eq!(flow.frame.data, [0x32, 0, 0, 0xcc, 0xcc, 0xcc, 0xcc, 0xcc]);
    bus.input(1, live.instance, 5, &target, false, &[0x31, 0, 0]);
    assert!(flow.ticket.begin(bus.clock.at(6)));
    bus.sent(&flow, bus.clock.at(6), 7);
    bus.uds.tick(bus.clock.at(8));
    let view = bus.snapshot();
    assert_eq!(view["reads"][0]["status"], "malformed");
    assert_eq!(view["reads"][0]["reply"], json!([0x62, 0xf1]));
    assert_eq!(view["history"][0]["detail"], "ISO-TP payload exceeds 65536 bytes");
    assert_eq!(view["history"][0]["sequences"], json!([3, 4, 5]));
    let update = serde_json::to_value(bus.uds.snapshot_since(Some(history_id), &[])).unwrap();
    assert_eq!(update["history"], json!([]));
    assert_eq!(update["history_sources"], json!([[history_id, [3, 4, 5]]]));
    assert!(bus.uds.take_completed().is_empty());
}

#[test]
fn oversized_first_frames_with_impossible_uds_lengths_do_not_get_flow_control() {
    let clock = Clock::new();
    for (read, prefix) in [(DID, [0x7f, 0x22]), (Read::Dtcs { mask: 8 }, [0x59, 0x02])] {
        let (mut tx, send) = read_transaction(&clock, read);
        assert!(send.begin(clock.at(1)));
        send.complete(clock.at(2), Ok(()));
        // A negative response is three bytes. A DTC reply is 3 + 4n bytes.
        receive(&mut tx, &clock, 3, &[0x10, 0, 0, 1, 0, 1, prefix[0], prefix[1]]);
        assert!(tx.take_dispatch().is_none());
        assert!(tx.view.status == Status::Malformed);
        assert_eq!(tx.view.reply, prefix);
    }
}

#[test]
fn custom_reads_check_available_echo_bytes_before_sending_overflow() {
    let clock = Clock::new();
    for (format, unrelated, matching) in [
        (FrameFormat::Classical, &[0x62, 0xf2][..], &[0x62, 0xf1][..]),
        (FrameFormat::Fd, &[0x62, 0xf1, 0x91, 1, 2, 3][..], &[0x62, 0xf1, 0x90, 1, 2, 3][..]),
    ] {
        let read = Read::Custom { payload: DID.payload(), response_prefix: vec![], send_only: false };
        let mut tx = Transaction::new(1, 1, config(1, format, false), LiveChannel::new(settings(false)), read, clock.at(0));
        let request = tx.take_dispatch().unwrap();
        assert!(request.ticket.begin(clock.at(1)));
        request.ticket.complete(clock.at(2), Ok(()));
        let header = &[0x10, 0, 0, 1, 0, 1][..];
        receive(&mut tx, &clock, 3, &[header, unrelated].concat());
        assert!(tx.take_dispatch().is_none(), "{format:?}");
        assert!(tx.view.status == Status::Waiting);
        receive(&mut tx, &clock, 4, &[header, matching].concat());
        assert_eq!(tx.take_dispatch().unwrap().frame.data, [0x32, 0, 0]);
    }
}

#[test]
fn standard_first_frame_matching_distinguishes_partial_and_exact_echoes() {
    let standard = |payload| Read::Custom { payload, response_prefix: vec![], send_only: false };
    let routine = standard(vec![0x31, 0x81, 0x12, 0x34]);
    assert!(routine.identifies_first(&[0x71, 0x01], 4096));
    assert!(!routine.identifies_first(&[0x71, 0x02], 4096));
    assert!(!routine.identifies(&[0x71, 0x01]));

    let clear = standard(vec![0x2c, 0x03]);
    assert!(clear.identifies(&[0x6c, 0x03]));
    assert!(!clear.identifies_first(&[0x6c, 0x03], 65537));
}

#[test]
fn a_replacement_message_cancels_queued_overflow() {
    let clock = Clock::new();
    for replacement in [DID_FIRST, DID_REPLY] {
        let (mut tx, send) = read_transaction(&clock, DID);
        assert!(send.begin(clock.at(1)));
        send.complete(clock.at(2), Ok(()));
        receive(&mut tx, &clock, 3, &[0x10, 0, 0, 1, 0, 1, 0x62, 0xf1]);
        let overflow = tx.take_dispatch().unwrap();
        receive(&mut tx, &clock, 4, &[0x10, 7, 0x62, 0xf1, 0x90, 1, 2, 3]);
        assert!(tx.view.status == Status::FlowControlQueued);
        receive(&mut tx, &clock, 5, replacement);
        assert!(!overflow.ticket.begin(clock.at(6)));
        assert!(tx.view.status == Status::Malformed);
        assert_eq!(tx.view.reply, [0x62, 0xf1]);
    }
}

#[test]
fn oversized_replacement_has_its_own_history_entry() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(true));
    bus.uds.open(1, live.clone());
    let target = config(1, FrameFormat::Classical, false);
    bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    bus.input(1, live.instance, 1, &target, true, DID_FIRST);
    bus.input(1, live.instance, 2, &target, true, &[0x10, 0, 0, 1, 0, 1, 0x62, 0xf2]);
    let view = bus.snapshot();
    let history = &view["history"];
    assert_eq!(history[0]["sequences"], json!([2]));
    assert_eq!(history[0]["payload"], json!([0x62, 0xf2]));
    assert_eq!(history[0]["detail"], "ISO-TP payload exceeds 65536 bytes");
    assert_eq!(history[1]["sequences"], json!([1]));
    assert_eq!(history[1]["payload"], json!(&DID_FIRST[2..]));
    assert_eq!(history[1]["result"], "incomplete");
    assert!(bus.uds.take_dispatches().is_empty());
    assert!(bus.uds.take_completed().is_empty());
}

#[test]
fn passive_overflow_links_to_the_oversized_first_frame_in_the_opposite_direction() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(true));
    bus.uds.open(1, live.clone());
    let target = config(1, FrameFormat::Classical, false);
    bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    bus.input(1, live.instance, 1, &target, false, &[0x10, 0, 0, 1, 0, 1, 0x2e, 0xf1]);
    bus.input(1, live.instance, 2, &target, true, &[0x10, 0, 0, 1, 0, 1, 0x62, 0xf2]);
    bus.input(1, live.instance, 3, &target, false, &[0x32, 0, 0]);
    bus.input(1, live.instance, 4, &target, true, &[0x32, 0, 0]);
    let view = bus.snapshot();
    let history = view["history"].as_array().unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0]["sequences"], json!([2, 3]));
    assert_eq!(history[1]["sequences"], json!([1, 4]));
    for message in history {
        assert_eq!(message["result"], "incomplete");
        assert_eq!(message["detail"], "ISO-TP payload exceeds 65536 bytes");
    }
    assert!(bus.uds.take_dispatches().is_empty());
    assert!(bus.uds.take_completed().is_empty());
}

#[test]
fn passive_overflow_links_to_the_latest_first_frame() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(true));
    bus.uds.open(1, live.clone());
    let target = config(1, FrameFormat::Classical, false);
    bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    bus.input(1, live.instance, 1, &target, true, &[0x10, 0, 0, 1, 0, 1, 0x62, 0xf2]);
    bus.input(1, live.instance, 2, &target, true, DID_FIRST);
    bus.input(1, live.instance, 3, &target, false, &[0x32, 0, 0]);
    let view = bus.snapshot();
    assert_eq!(view["history"][0]["sequences"], json!([2, 3]));
    assert_eq!(view["history"][0]["detail"], "Receiver reported ISO-TP Flow Control Overflow");
    assert_eq!(view["history"][1]["sequences"], json!([1]));

    bus.input(1, live.instance, 4, &target, false, &[0x32, 0, 0]);
    let view = bus.snapshot();
    assert_eq!(view["history"][0]["detail"], "Flow Control without a captured First Frame");
    assert_eq!(view["history"][0]["sequences"], json!([4]));
    assert_eq!(view["history"][2]["sequences"], json!([1]));
}

#[test]
fn oversized_replacement_does_not_assign_its_length_error_to_the_active_reply() {
    let clock = Clock::new();
    let (mut tx, send) = read_transaction(&clock, DID);
    assert!(send.begin(clock.at(1)));
    send.complete(clock.at(2), Ok(()));
    receive(&mut tx, &clock, 3, DID_FIRST);
    let flow = tx.take_dispatch().unwrap();
    receive(&mut tx, &clock, 4, &[0x10, 0, 0, 1, 0, 1, 0x62, 0xf2]);
    assert!(!flow.ticket.begin(clock.at(5)));
    assert!(tx.take_dispatch().is_none());
    let view = serde_json::to_value(&tx.view).unwrap();
    assert_eq!(view["status"], "malformed");
    assert_eq!(view["reply"], json!(&DID_FIRST[2..]));
    assert_eq!(view["detail"], "A second First Frame interrupted the ISO-TP reply");
}

#[test]
fn unrelated_single_frame_prevents_splicing_a_later_fragment_into_an_active_reply() {
    let clock = Clock::new();
    let (mut tx, send) = read_transaction(&clock, DID);
    assert!(send.begin(clock.at(1)));
    send.complete(clock.at(2), Ok(()));
    receive(&mut tx, &clock, 3, DID_FIRST);
    let flow = tx.take_dispatch().unwrap();
    assert!(flow.ticket.begin(clock.at(4)));
    flow.ticket.complete(clock.at(5), Ok(()));
    receive(&mut tx, &clock, 6, &[4, 0x62, 0xf1, 0x91, 0x41]);
    receive(&mut tx, &clock, 7, DID_LAST);
    assert!(tx.view.status == Status::Malformed);
    assert_eq!(tx.view.reply, &DID_FIRST[2..]);
}

#[test]
fn overlapping_first_frames_cannot_supply_fragments_to_an_active_read() {
    let clock = Clock::new();
    for (flow_started, flow_completed) in [(true, true), (true, false), (false, false)] {
        let (mut tx, send) = read_transaction(&clock, DID);
        assert!(send.begin(clock.at(1)));
        send.complete(clock.at(2), Ok(()));
        receive(&mut tx, &clock, 3, DID_FIRST);
        let flow = tx.take_dispatch().unwrap().ticket;
        if flow_started {
            assert!(flow.begin(clock.at(4)));
        }
        if flow_completed {
            flow.complete(clock.at(5), Ok(()));
        }

        receive(&mut tx, &clock, 6, &[0x10, 10, 0x62, 0xf1, 0x91, 1, 2, 3]);
        receive(&mut tx, &clock, 7, &[0x21, 4, 5, 6, 7]);
        if flow_started && !flow_completed {
            flow.complete(clock.at(8), Ok(()));
            tx.tick(clock.at(8));
        }

        let view = serde_json::to_value(&tx.view).unwrap();
        assert_eq!(view["status"], "malformed", "Flow Control started={flow_started}, completed={flow_completed}");
        assert_eq!(view["reply"], json!(&DID_FIRST[2..]));
        assert_eq!(view["decoded"], Value::Null);
        assert!(tx.take_dispatch().is_none());
        if !flow_started {
            assert!(!flow.begin(clock.at(8)));
        }
    }
}

#[test]
fn single_frames_interrupt_a_reply_before_flow_control_starts() {
    let clock = Clock::new();
    let negative_reply: &[u8] = &[3, 0x7f, 0x22, 0x31];
    let malformed_reply: &[u8] = &[3, 0x62, 0xf1, 0x90];
    let other_reply: &[u8] = &[4, 0x62, 0xf1, 0x91, 0x41];
    for interruption in [DID_REPLY, negative_reply, malformed_reply, other_reply] {
        let (mut tx, send) = read_transaction(&clock, DID);
        assert!(send.begin(clock.at(1)));
        send.complete(clock.at(2), Ok(()));
        receive(&mut tx, &clock, 3, DID_FIRST);
        let flow = tx.take_dispatch().unwrap().ticket;

        receive(&mut tx, &clock, 4, &[7, 0x62, 0xf1, 0x90]);
        assert!(tx.view.status == Status::FlowControlQueued);
        receive(&mut tx, &clock, 5, interruption);

        let view = serde_json::to_value(&tx.view).unwrap();
        assert_eq!(view["status"], "malformed", "interrupting frame: {interruption:02x?}");
        assert_eq!(view["reply"], json!(&DID_FIRST[2..]));
        assert!(!flow.begin(clock.at(6)));
    }
}

#[test]
fn early_rx_cannot_hide_a_tx_failure_and_queued_sends_expire() {
    let clock = Clock::new();
    let (mut tx, send) = read_transaction(&clock, DID);
    assert!(send.begin(clock.at(30)));
    receive(&mut tx, &clock, 31, DID_REPLY);
    send.complete(clock.at(40), Err("driver rejected frame".into()));
    tx.tick(clock.at(42));
    assert!(tx.view.status == Status::TxFailure);
    assert!(tx.view.reply.is_empty());

    let (mut tx, send) = read_transaction(&clock, DID);
    tx.tick(clock.at(15_000));
    assert!(tx.view.status == Status::OverallExpired);
    assert!(!send.begin(clock.at(15_001)));

    let (mut tx, send) = read_transaction(&clock, DID);
    assert!(send.begin(clock.at(30)));
    send.complete(clock.at(40), Ok(()));
    receive(&mut tx, &clock, 51, DID_FIRST);
    let flow = tx.take_dispatch().unwrap();
    tx.tick(clock.at(1051));
    assert!(tx.view.status == Status::TxFailure);
    assert!(!flow.ticket.begin(clock.at(1052)));
}

#[test]
fn delayed_ticks_report_the_first_expired_read_deadline() {
    let clock = Clock::new();
    for (reply, flow_result, expected) in [
        (None, None, "response_timeout"),
        (Some(&[3, 0x7f, 0x22, 0x78][..]), None, "response_timeout"),
        (Some(DID_FIRST), None, "tx_failure"),
        (Some(DID_FIRST), Some(5), "stalled"),
        (Some(DID_FIRST), Some(15_001), "tx_failure"),
    ] {
        let (mut tx, send) = read_transaction(&clock, DID);
        assert!(send.begin(clock.at(1)));
        send.complete(clock.at(2), Ok(()));
        if let Some(reply) = reply {
            receive(&mut tx, &clock, 3, reply);
        }
        if let Some(completed) = flow_result {
            let flow = tx.take_dispatch().unwrap().ticket;
            assert!(flow.begin(clock.at(4)));
            flow.complete(clock.at(completed), Ok(()));
        }

        tx.tick(clock.at(15_002));
        let view = serde_json::to_value(&tx.view).unwrap();
        assert_eq!(view["status"], expected, "reply={reply:?}, flow completion={flow_result:?}");
    }
}

#[test]
fn repeated_pending_and_ongoing_transfers_share_the_original_overall_deadline() {
    let clock = Clock::new();
    for finish_with_ff in [false, true] {
        let (mut tx, send) = read_transaction(&clock, DID);
        assert!(send.begin(clock.at(30)));
        send.complete(clock.at(50), Ok(()));
        for ms in [500, 5000, 9950, 14_900] {
            receive(&mut tx, &clock, ms, &[3, 0x7f, 0x22, 0x78]);
        }
        if finish_with_ff {
            receive(&mut tx, &clock, 14_950, DID_FIRST);
            let flow = tx.take_dispatch().unwrap();
            assert!(flow.ticket.begin(clock.at(14_965)));
            flow.ticket.complete(clock.at(14_970), Ok(()));
            receive(&mut tx, &clock, 15_000, DID_LAST);
        }
        tx.tick(clock.at(15_000));
        assert!(tx.view.status == Status::OverallExpired);
    }
}

#[test]
fn decodes_empty_and_populated_dtcs_and_distinguishes_bad_payload_and_terminal_nrc() {
    let clock = Clock::new();
    for (reply, result, decoded) in [
        (
            &[3, 0x59, 2, 0xaa][..],
            "positive",
            json!({"kind":"dtc_data", "subfunction":2, "availability":170, "records":[]}),
        ),
        (
            &[7, 0x59, 2, 0xaa, 0x12, 0x34, 0x56, 8],
            "positive",
            json!({"kind":"dtc_data", "subfunction":2, "availability":170, "records":[{"code":0x123456, "status":8}]}),
        ),
        (&[4, 0x59, 2, 0xaa, 0], "malformed", Value::Null),
        (
            &[3, 0x7f, 0x19, 0x31],
            "negative",
            json!({"kind":"negative", "code":49, "name":"Request out of range"}),
        ),
    ] {
        let (mut tx, send) = read_transaction(&clock, Read::Dtcs { mask: 8 });
        assert!(send.begin(clock.at(30)));
        send.complete(clock.at(40), Ok(()));
        receive(&mut tx, &clock, 49, &[3, 0x59, 0x03, 0x00]);
        assert!(!tx.view.done);
        receive(&mut tx, &clock, 50, reply);
        let view = serde_json::to_value(&tx.view).unwrap();
        assert_eq!(view["status"], result);
        assert_eq!(view["decoded"], decoded);
    }
    let (mut tx, send) = read_transaction(&clock, DID);
    assert!(send.begin(clock.at(30)));
    send.complete(clock.at(40), Ok(()));
    receive(&mut tx, &clock, 50, &[3, 0x62, 0xf1, 0x90]);
    assert!(tx.view.status == Status::Malformed);
    assert_eq!(tx.view.reply, [0x62, 0xf1, 0x90]);
}

#[test]
fn malformed_reply_replaces_response_pending_details() {
    let clock = Clock::new();
    for (frame, prefix) in [
        (&[4, 0x59, 0x02, 0xaa, 1][..], &[0x59, 0x02, 0xaa, 1][..]),
        (&[0x10, 8, 0x59, 0x02, 0xaa, 1, 2, 3][..], &[0x59, 0x02, 0xaa, 1, 2, 3][..]),
    ] {
        let (mut tx, send) = read_transaction(&clock, Read::Dtcs { mask: 8 });
        assert!(send.begin(clock.at(1)));
        send.complete(clock.at(2), Ok(()));
        receive(&mut tx, &clock, 3, &[3, 0x7f, 0x19, 0x78]);
        assert!(tx.view.status == Status::ResponsePending);

        receive(&mut tx, &clock, 4, frame);
        let view = serde_json::to_value(&tx.view).unwrap();
        assert_eq!(view["status"], "malformed");
        assert_eq!(view["reply"], json!(prefix));
        assert_eq!(view["decoded"], Value::Null);
        assert!(tx.take_dispatch().is_none());
    }
}

#[test]
fn incomplete_echoes_leave_the_active_read_waiting_for_a_matching_reply() {
    let clock = Clock::new();
    for (read, short, malformed, matching) in [
        (DID, &[2, 0x62, 0xf1, 0x90][..], &[4, 0x62, 0xf1][..], DID_REPLY),
        (Read::Dtcs { mask: 8 }, &[1, 0x59, 2][..], &[3, 0x59][..], &[3, 0x59, 2, 0xff][..]),
    ] {
        let (mut tx, send) = read_transaction(&clock, read);
        assert!(send.begin(clock.at(1)));
        send.complete(clock.at(2), Ok(()));
        receive(&mut tx, &clock, 3, short);
        assert!(tx.view.status == Status::Waiting);
        receive(&mut tx, &clock, 4, malformed);
        assert!(tx.view.status == Status::Waiting);
        receive(&mut tx, &clock, 5, matching);
        assert!(tx.view.status == Status::Positive);
    }
}

struct Bus {
    uds: Uds,
    clock: Clock,
    sequence: u64,
}

impl Bus {
    fn new() -> Self {
        Self {
            uds: Uds::default(),
            clock: Clock::new(),
            sequence: 0,
        }
    }

    fn input(&mut self, channel: u32, instance: u64, ms: u64, target: &TargetConfig, response: bool, data: &[u8]) {
        self.sequence += 1;
        let endpoint = if response { target.response } else { target.request };
        let raw = CanFrame {
            metadata: FrameMetadata {
                format: target.format,
                ..Default::default()
            },
            can_id: endpoint.id,
            is_extended: endpoint.extended,
            data: data.to_vec(),
            timestamp_ms: Some(100),
            error: None,
        };
        self.uds.frame(
            channel,
            &raw,
            FrameBoundary {
                instance,
                at: self.clock.at(ms),
                diagnostic: None,
                send_started: None,
            },
            self.sequence,
            100,
            false,
        );
    }

    fn snapshot(&self) -> Value {
        serde_json::to_value(self.uds.snapshot()).unwrap()
    }

    fn sent(&mut self, dispatch: &Dispatch, started: Instant, ms: u64) {
        self.sent_on(1, dispatch, started, ms);
    }

    fn sent_on(&mut self, channel: u32, dispatch: &Dispatch, started: Instant, ms: u64) {
        self.sequence += 1;
        let at = self.clock.at(ms);
        dispatch.ticket.complete(at, Ok(()));
        self.uds.frame(
            channel,
            &dispatch.frame,
            FrameBoundary {
                instance: dispatch.ticket.instance,
                at,
                diagnostic: Some(dispatch.ticket.transaction),
                send_started: Some(started),
            },
            self.sequence,
            100,
            true,
        );
    }
}

#[test]
fn monitor_matches_channel_width_frame_format_and_both_transport_directions() {
    let mut bus = Bus::new();
    let a = LiveChannel::new(settings(false));
    let b = LiveChannel::new(settings(true));
    bus.uds.open(1, a.clone());
    bus.uds.open(2, b.clone());
    let classic = config(1, FrameFormat::Classical, false);
    let fd = config(2, FrameFormat::Fd, true);
    let other = config(2, FrameFormat::Classical, false);
    bus.uds.save_target(None, classic.clone(), "mixed".into()).unwrap();
    bus.uds.save_target(None, fd.clone(), "remote".into()).unwrap();
    bus.uds.save_target(None, other.clone(), "remote".into()).unwrap();
    bus.input(1, a.instance, 1, &fd, false, &[0, 8, 0x22, 1, 2, 3, 4, 5, 6, 7, 0, 0]);
    bus.input(2, b.instance, 2, &other, true, DID_REPLY);
    bus.input(1, a.instance, 3, &classic, false, &[3, 0x22, 0xf1, 0x90]);
    bus.input(
        2,
        b.instance,
        4,
        &fd,
        false,
        &[0x10, 13, 0x22, 0xf1, 0x01, 0xf1, 0x02, 0xf1, 0x03, 0xf1, 0x04, 0xf1],
    );
    bus.input(1, a.instance, 5, &classic, true, DID_FIRST);
    bus.input(2, b.instance, 6, &fd, true, &[0x31, 0, 0]);
    bus.input(2, b.instance, 7, &fd, true, &[0x30, 1, 0]);
    bus.input(2, b.instance, 8, &fd, false, &[0x21, 0x05, 0xf1, 0x06]);
    bus.input(1, a.instance, 9, &classic, false, &[0x30, 0, 0]);
    bus.input(1, a.instance, 10, &classic, true, DID_LAST);
    bus.input(2, b.instance, 11, &fd, true, &[0, 8, 0x62, 0xf1, 0x01, 1, 2, 3, 4, 5, 0, 0]);
    assert!(bus.uds.tick(bus.clock.at(11)).0.is_empty());

    let snapshot = bus.snapshot();
    let history = snapshot["history"].as_array().unwrap();
    assert_eq!(history.len(), 5);
    assert_eq!(history[0]["decoded"]["kind"], "did_header");
    assert_eq!(history[1]["sequences"], json!([5, 9, 10]));
    assert_eq!(history[1]["decoded"]["data"], json!([65, 66, 67, 68, 69, 70, 71]));
    assert_eq!(history[1]["pairing"], "matched");
    assert_eq!(history[1]["latency_ms"], 2.0);
    assert_eq!(history[2]["sequences"], json!([4, 6, 7, 8]));
    let completed = bus.uds.take_completed();
    assert_eq!(completed.len(), 2);
    assert_eq!(completed[0].channel, 2);
    assert_eq!(completed[0].frame.metadata.format, FrameFormat::Fd);
    assert_eq!(json!(completed[0].frame.data), history[2]["payload"]);
    assert_eq!(json!(completed[1].frame.data), history[1]["payload"]);
    assert_eq!(history[3]["pairing"], "matched");
    assert_eq!(history[4]["pairing"], "unmatched");
    assert!(bus.uds.read(3, DID).unwrap_err().contains("listen-only"));
}

#[test]
fn passive_pairing_checks_requested_dids_and_requires_the_dtc_subfunction() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    let target = config(1, FrameFormat::Classical, false);
    bus.uds.open(1, live.clone());
    bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    let history = |bus: &Bus| bus.snapshot()["history"][0].clone();

    bus.input(1, live.instance, 1, &target, false, &[5, 0x22, 0xf1, 0x90, 0xf1, 0x91]);
    bus.input(1, live.instance, 2, &target, true, &[4, 0x62, 0xf1, 0x92, 0x41]);
    assert_eq!(history(&bus)["pairing"], "unmatched");
    bus.input(1, live.instance, 3, &target, true, DID_REPLY);
    assert_eq!(history(&bus)["pairing"], "matched");
    assert_eq!(history(&bus)["decoded"]["kind"], "did_header");

    bus.input(1, live.instance, 4, &target, false, &[3, 0x19, 0x02, 0xff]);
    bus.input(1, live.instance, 5, &target, true, &[1, 0x59]);
    assert_eq!(history(&bus)["result"], "incomplete");
    assert_eq!(history(&bus)["pairing"], "unmatched");
    bus.input(1, live.instance, 6, &target, true, &[3, 0x59, 0x02, 0xff]);
    assert_eq!(history(&bus)["pairing"], "matched");
}

#[test]
fn passive_pairing_keeps_waiting_when_positive_reply_echo_does_not_match() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    let target = config(1, FrameFormat::Classical, false);
    bus.uds.open(1, live.clone());
    bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();

    bus.input(1, live.instance, 1, &target, false, &[2, 0x10, 0x03]);
    bus.input(1, live.instance, 2, &target, true, &[6, 0x50, 0x01, 0, 50, 0x01, 0xf4]);
    assert_eq!(bus.snapshot()["history"][0]["pairing"], "unmatched");
    bus.input(1, live.instance, 3, &target, true, &[6, 0x50, 0x03, 0, 50, 0x01, 0xf4]);
    let snapshot = bus.snapshot();
    assert_eq!(snapshot["history"][0]["request_id"], snapshot["history"][2]["id"]);
    assert_eq!(snapshot["history"][0]["latency_ms"], 2.0);

    bus.input(1, live.instance, 4, &target, false, &[4, 0x31, 0x81, 0x01, 0x23]);
    bus.input(1, live.instance, 5, &target, true, &[3, 0x7f, 0x31, 0x78]);
    assert_eq!(bus.snapshot()["history"][0]["pairing"], "matched");
    bus.input(1, live.instance, 6, &target, true, &[4, 0x71, 0x01, 0x01, 0x24]);
    assert_eq!(bus.snapshot()["history"][0]["pairing"], "unmatched");
    bus.input(1, live.instance, 7, &target, true, &[4, 0x71, 0x02, 0x01, 0x23]);
    assert_eq!(bus.snapshot()["history"][0]["pairing"], "unmatched");
    bus.input(1, live.instance, 8, &target, true, &[4, 0x71, 0x01, 0x01, 0x23]);
    let snapshot = bus.snapshot();
    assert_eq!(snapshot["history"][0]["request_id"], snapshot["history"][4]["id"]);
    assert_eq!(snapshot["history"][0]["latency_ms"], 4.0);
}

#[test]
fn passive_pairing_checks_echoed_identifiers_and_block_counters() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    let target = config(1, FrameFormat::Classical, false);
    bus.uds.open(1, live.clone());
    bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();

    let cases: &[(&[u8], &[u8], &[u8])] = &[
        (&[3, 0x24, 0xf1, 0x90], &[4, 0x64, 0xf1, 0x91, 0x01], &[4, 0x64, 0xf1, 0x90, 0x01]),
        (&[4, 0x2e, 0xf1, 0x90, 0x41], &[3, 0x6e, 0xf1, 0x91], &[3, 0x6e, 0xf1, 0x90]),
        (&[4, 0x2f, 0xf1, 0x90, 0x00], &[4, 0x6f, 0xf1, 0x91, 0x00], &[4, 0x6f, 0xf1, 0x90, 0x00]),
        (&[3, 0x36, 0x02, 0x41], &[2, 0x76, 0x01], &[2, 0x76, 0x02]),
        (&[5, 0x38, 0x02, 0x00, 0x01, b'a'], &[2, 0x78, 0x05], &[2, 0x78, 0x02]),
        (&[5, 0x3d, 0x11, 0x80, 0x01, 0x41], &[4, 0x7d, 0x11, 0x81, 0x01], &[4, 0x7d, 0x11, 0x80, 0x01]),
        (&[2, 0x29, 0x00], &[3, 0x69, 0x08, 0x02], &[3, 0x69, 0x00, 0x10]),
        (&[4, 0x2c, 0x03, 0xf2, 0x01], &[4, 0x6c, 0x03, 0xf2, 0x02], &[4, 0x6c, 0x03, 0xf2, 0x01]),
        (&[2, 0x2c, 0x03], &[4, 0x6c, 0x03, 0xf2, 0x01], &[2, 0x6c, 0x03]),
        (&[2, 0x83, 0x02], &[2, 0xc3, 0x03], &[2, 0xc3, 0x02]),
        (&[2, 0x85, 0x01], &[2, 0xc5, 0x02], &[2, 0xc5, 0x01]),
        (&[3, 0x86, 0x45, 0x02], &[4, 0xc6, 0x05, 0, 0x02], &[4, 0xc6, 0x45, 0, 0x02]),
        (&[2, 0x87, 0x03], &[2, 0xc7, 0x01], &[2, 0xc7, 0x03]),
    ];
    for (index, &(request, wrong_reply, reply)) in cases.iter().enumerate() {
        let at = 1 + index as u64 * 3;
        bus.input(1, live.instance, at, &target, false, request);
        bus.input(1, live.instance, at + 1, &target, true, wrong_reply);
        assert_eq!(bus.snapshot()["history"][0]["pairing"], "unmatched", "{wrong_reply:02x?}");
        bus.input(1, live.instance, at + 2, &target, true, reply);
        let snapshot = bus.snapshot();
        assert_eq!(snapshot["history"][0]["request_id"], snapshot["history"][2]["id"]);
    }
}

#[test]
fn a_suppressed_positive_response_leaves_a_later_service_pairable() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    let target = config(1, FrameFormat::Classical, false);
    bus.uds.open(1, live.clone());
    bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();

    bus.input(1, live.instance, 1, &target, false, &[2, 0x3e, 0x80]);
    bus.input(1, live.instance, 60, &target, false, &[3, 0x22, 0xf1, 0x90]);
    bus.input(1, live.instance, 69, &target, true, DID_REPLY);
    let snapshot = bus.snapshot();
    assert_eq!(snapshot["history"][0]["pairing"], "matched");
    assert_eq!(snapshot["history"][0]["request_id"], snapshot["history"][1]["id"]);
    assert_eq!(snapshot["history"][2]["pairing"], "suppressed");

    bus.input(1, live.instance, 100, &target, false, &[2, 0x3e, 0x80]);
    bus.uds.tick(bus.clock.at(1100));
    let snapshot = bus.snapshot();
    assert_eq!(snapshot["history"][0]["pairing"], "suppressed");
    assert_eq!(snapshot["targets"][0]["busy"], false);

    bus.input(1, live.instance, 1200, &target, false, &[2, 0x3e, 0x80]);
    bus.input(1, live.instance, 1210, &target, true, &[3, 0x7f, 0x3e, 0x22]);
    let snapshot = bus.snapshot();
    assert_eq!(snapshot["history"][0]["request_id"], snapshot["history"][1]["id"]);
    assert_eq!(snapshot["history"][1]["pairing"], "matched");

    bus.input(1, live.instance, 1300, &target, false, &[2, 0x85, 0x81]);
    bus.input(1, live.instance, 1310, &target, false, &[3, 0x22, 0xf1, 0x90]);
    bus.input(1, live.instance, 1320, &target, true, DID_REPLY);
    let snapshot = bus.snapshot();
    assert_eq!(snapshot["history"][0]["request_id"], snapshot["history"][1]["id"]);
    assert_eq!(snapshot["history"][2]["pairing"], "suppressed");

    bus.input(1, live.instance, 1400, &target, false, &[2, 0x87, 0x83]);
    bus.input(1, live.instance, 1410, &target, false, &[3, 0x22, 0xf1, 0x90]);
    bus.input(1, live.instance, 1420, &target, true, DID_REPLY);
    let snapshot = bus.snapshot();
    assert_eq!(snapshot["history"][0]["request_id"], snapshot["history"][1]["id"]);
    assert_eq!(snapshot["history"][2]["pairing"], "suppressed");
}

#[test]
fn response_pending_requires_a_final_reply_even_with_positive_suppression() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    let target = config(1, FrameFormat::Classical, false);
    bus.uds.open(1, live.clone());
    bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();

    bus.input(1, live.instance, 1, &target, false, &[3, 0x19, 0x82, 0xff]);
    bus.input(1, live.instance, 60, &target, true, &[3, 0x7f, 0x19, 0x78]);
    assert_eq!(bus.snapshot()["history"][0]["pairing"], "matched");

    bus.input(1, live.instance, 70, &target, false, &[3, 0x22, 0xf1, 0x90]);
    bus.input(1, live.instance, 80, &target, true, DID_REPLY);
    let snapshot = bus.snapshot();
    assert_eq!(snapshot["history"][0]["pairing"], "uncertain");
    assert_eq!(snapshot["history"][3]["pairing"], "uncertain");
}

#[test]
fn initial_request_and_flow_control_wake_dispatcher_without_a_batch_tick() {
    let mut bus = Bus::new();
    let (wake, ready) = std::sync::mpsc::sync_channel(1);
    bus.uds.set_dispatch_wake(wake);
    let live = LiveChannel::new(settings(false));
    let target = config(1, FrameFormat::Classical, false);
    bus.uds.open(1, live.clone());
    let id = bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    let tx_id = bus.uds.read(id, DID).unwrap();
    assert!(ready.try_recv().is_ok());
    let request = bus.uds.take_dispatches().pop().unwrap();
    assert!(request.ticket.begin(bus.clock.at(1)));

    bus.input(1, live.instance, 2, &target, true, DID_FIRST);
    assert!(ready.try_recv().is_err());
    request.ticket.complete(bus.clock.at(3), Ok(()));
    bus.uds.frame(
        1,
        &request.frame,
        FrameBoundary {
            instance: live.instance,
            at: bus.clock.at(3),
            diagnostic: Some(tx_id),
            send_started: Some(bus.clock.at(1)),
        },
        2,
        100,
        true,
    );
    assert!(ready.try_recv().is_ok());
    let flow = bus.uds.take_dispatches().pop().unwrap();
    assert_eq!(flow.frame.data, [0x30, 0, 0]);
    assert_eq!(flow.ticket.transaction, tx_id);
    assert!(bus.uds.take_dispatches().is_empty());
}

#[test]
fn passive_partial_and_overlapping_messages_never_become_a_false_match() {
    let mut bus = Bus::new();
    let channel = LiveChannel::new(settings(false));
    bus.uds.open(1, channel.clone());
    let target = config(1, FrameFormat::Classical, false);
    let id = bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    let instance = channel.instance;
    bus.input(1, instance, 1, &target, true, DID_REPLY);
    bus.input(1, instance, 2, &target, true, DID_FIRST);
    bus.input(1, instance, 3, &target, false, &[0x32, 0, 0]);
    bus.input(1, instance, 4, &target, true, DID_LAST);
    bus.input(1, instance, 5, &target, true, &[0x10, 0, 0, 1, 0, 1, 0x62, 0xf1]);
    bus.uds.tick(bus.clock.at(6000));
    bus.input(1, instance, 6001, &target, false, &[3, 0x22, 0xf1, 0x90]);
    assert!(bus.uds.read(id, DID).unwrap_err().contains("progress"));
    bus.input(1, instance, 6002, &target, false, &[3, 0x22, 0xf1, 0x90]);
    bus.input(1, instance, 6003, &target, true, DID_REPLY);
    let snapshot = bus.snapshot();
    let history = snapshot["history"].as_array().unwrap();
    assert_eq!(history[0]["pairing"], "uncertain");
    assert_eq!(history[0]["latency_ms"], Value::Null);
    assert_eq!(history[3]["detail"], "ISO-TP payload exceeds 65536 bytes");
    assert_eq!(history[4]["result"], "incomplete");
    assert_eq!(history[5]["sequences"], json!([2, 3]));
    assert_eq!(history[6]["result"], "positive");
    assert_eq!(history[6]["pairing"], "unmatched");
    for at in 7000..7300 {
        bus.input(1, instance, at, &target, true, &[2, 0x70, 0xde]);
    }
    assert_eq!(bus.snapshot()["history"].as_array().unwrap().len(), HISTORY_FOR_TESTS);
    bus.uds.tick(bus.clock.at(308_000));
    assert!(bus.snapshot()["history"].as_array().unwrap().is_empty());
}

const HISTORY_FOR_TESTS: usize = 256;

#[test]
fn reply_after_request_callback_is_visible_before_flow_control() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    let target = config(1, FrameFormat::Classical, false);
    bus.uds.open(1, live.clone());
    let id = bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    bus.uds.read(id, DID).unwrap();
    let request = bus.uds.take_dispatches().pop().unwrap();
    let started = live.begin_diagnostic(&request.ticket).unwrap();
    bus.clock = Clock(started);
    bus.sent(&request, started, 1);

    // RX can acquire the capture lock before the TX worker releases its ticket.
    bus.input(1, live.instance, 2, &target, true, DID_FIRST);
    live.end_diagnostic();
    let flow = bus.uds.take_dispatches().pop().unwrap();
    let flow_started = live.begin_diagnostic(&flow.ticket).unwrap();
    let flow_ms = (flow_started.duration_since(started).as_millis() as u64 + 1).max(3);
    bus.sent(&flow, flow_started, flow_ms);
    live.end_diagnostic();
    bus.input(1, live.instance, flow_ms + 1, &target, true, DID_LAST);
    bus.uds.tick(bus.clock.at(flow_ms + 2));

    let snapshot = bus.snapshot();
    assert_eq!(snapshot["reads"][0]["status"], "positive");
    assert_eq!(snapshot["history"].as_array().unwrap().len(), 2);
    assert_eq!(snapshot["history"][0]["pairing"], "matched");
    assert_eq!(snapshot["history"][0]["sequences"], json!([2, 3, 4]));
}

#[test]
fn new_read_checks_buffered_response_pending_after_failed_send() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    let target = config(1, FrameFormat::Classical, false);
    bus.uds.open(1, live.clone());
    let id = bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    let read = bus.uds.read(id, DID).unwrap();
    let request = bus.uds.take_dispatches().pop().unwrap();
    bus.clock = Clock(live.begin_diagnostic(&request.ticket).unwrap());
    bus.uds.cancel(read);
    bus.input(1, live.instance, 1, &target, true, &[3, 0x7f, 0x22, 0x78]);
    request.ticket.complete(bus.clock.at(2), Err("Send failed".into()));
    live.end_diagnostic();

    assert!(bus.uds.read(id, DID).unwrap_err().contains("exchange in progress"));
    assert_eq!(bus.snapshot()["history"][0]["result"], "pending");
    bus.input(1, live.instance, 3, &target, true, DID_REPLY);
    assert!(bus.uds.read(id, DID).is_ok());
}

#[test]
fn malformed_overlapping_request_keeps_negative_reply_uncertain() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    let target = config(1, FrameFormat::Classical, false);
    bus.uds.open(1, live.clone());
    bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    bus.input(1, live.instance, 1, &target, false, &[3, 0x22, 0xf1, 0x90]);
    bus.input(1, live.instance, 2, &target, false, &[2, 0x22, 0xf1]);
    bus.input(1, live.instance, 3, &target, true, &[3, 0x7f, 0x22, 0x13]);

    let snapshot = bus.snapshot();
    assert_eq!(snapshot["history"][0]["result"], "negative");
    assert_eq!(snapshot["history"][0]["pairing"], "uncertain");
    assert_eq!(snapshot["history"][0]["request_id"], Value::Null);
    assert_eq!(snapshot["history"][1]["result"], "incomplete");
    assert_eq!(snapshot["history"][2]["pairing"], "uncertain");
}

#[test]
fn cancelled_reads_hold_the_channel_until_the_driver_finishes() {
    for success in [true, false] {
        let mut bus = Bus::new();
        let live = LiveChannel::new(settings(false));
        let target = config(1, FrameFormat::Classical, false);
        bus.uds.open(1, live.clone());
        let id = bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
        let cancelled = bus.uds.read(id, DID).unwrap();
        let send = bus.uds.take_dispatches().pop().unwrap();
        let started = live.begin_diagnostic(&send.ticket).unwrap();
        bus.clock = Clock(started);

        bus.uds.cancel(cancelled);
        assert_eq!(bus.snapshot()["reads"][0]["status"], "cancelled");
        assert_eq!(bus.snapshot()["targets"][0]["busy"], true);
        assert!(bus.uds.read(id, DID).is_err());

        bus.input(1, live.instance, 2, &target, true, DID_REPLY);
        assert_eq!(bus.snapshot()["history"], json!([]));
        let completed = bus.clock.at(3);
        if success {
            send.ticket.complete(completed, Ok(()));
            bus.uds.frame(
                1,
                &send.frame,
                FrameBoundary {
                    instance: live.instance,
                    at: completed,
                    diagnostic: Some(cancelled),
                    send_started: Some(started),
                },
                2,
                100,
                true,
            );
            let snapshot = bus.snapshot();
            assert_eq!(snapshot["history"][0]["pairing"], "matched");
            assert_eq!(snapshot["history"][0]["sequences"], json!([1]));
            assert_eq!(snapshot["history"][1]["sequences"], json!([2]));
        } else {
            send.ticket.complete(completed, Err("Send failed".into()));
        }
        live.end_diagnostic();
        bus.uds.tick(bus.clock.at(4));

        let snapshot = bus.snapshot();
        assert_eq!(snapshot["reads"][0]["status"], "cancelled");
        assert_eq!(snapshot["reads"][0]["sent"], success);
        assert_eq!(snapshot["targets"][0]["busy"], false);
        if !success {
            assert_eq!(snapshot["history"].as_array().unwrap().len(), 1);
            assert_eq!(snapshot["history"][0]["pairing"], "unmatched");
        }
        assert!(bus.uds.read(id, DID).is_ok());
    }
}

#[test]
fn a_new_first_frame_restarts_reassembly_without_pairing_the_interrupted_exchange() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    bus.uds.open(1, live.clone());
    let target = config(1, FrameFormat::Classical, false);
    bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    bus.input(1, live.instance, 1, &target, true, DID_FIRST);
    bus.input(1, live.instance, 2, &target, true, &[0x10, 10, 0x62, 0xf1, 0x91, 1, 2, 3]);
    bus.input(1, live.instance, 3, &target, false, &[0x30, 0, 0]);
    bus.input(1, live.instance, 4, &target, true, DID_LAST);
    let view = bus.snapshot();
    assert_eq!(view["history"][0]["pairing"], "uncertain");
    assert_eq!(view["history"][0]["result"], "positive");
    let payload = [0x62, 0xf1, 0x91, 1, 2, 3, 0x44, 0x45, 0x46, 0x47];
    assert_eq!(view["history"][0]["payload"], json!(payload));
    assert_eq!(view["history"][0]["sequences"], json!([2, 3, 4]));
    let completed = bus.uds.take_completed();
    assert_eq!(completed.len(), 1);
    assert_eq!(completed[0].frame.data, payload);
    assert_eq!(view["history"][1]["result"], "incomplete");
    assert_eq!(view["history"][1]["payload"], json!(&DID_FIRST[2..]));
    assert_eq!(view["history"][1]["sequences"], json!([1]));
}

#[test]
fn invalid_frames_and_unexpected_flow_do_not_break_reassembly() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    bus.uds.open(1, live.clone());
    let target = config(1, FrameFormat::Classical, false);
    let id = bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    bus.uds.read(id, DID).unwrap();
    let request = bus.uds.take_dispatches().pop().unwrap();
    assert!(request.ticket.begin(bus.clock.at(1)));
    bus.sent(&request, bus.clock.at(1), 2);
    bus.input(1, live.instance, 3, &target, true, DID_FIRST);
    bus.input(1, live.instance, 4, &target, true, &[4, 0x62, 0xf1, 0x91, 0x41, 0xcc]);
    let flow = bus.uds.take_dispatches().pop().unwrap();
    assert!(flow.ticket.begin(bus.clock.at(5)));
    bus.sent(&flow, bus.clock.at(5), 6);
    bus.input(1, live.instance, 6, &target, true, &[0x10, 7, 0x62, 0xf1, 0x90, 1, 2, 3]);
    bus.input(1, live.instance, 7, &target, true, &[0x40, 0]);
    // Block size zero authorized the entire response. No more FC is expected.
    bus.input(1, live.instance, 8, &target, false, &[0x32, 0, 0]);
    bus.input(1, live.instance, 8, &target, false, &[0x30]);
    bus.input(1, live.instance, 9, &target, true, DID_LAST);
    bus.uds.tick(bus.clock.at(10));
    let view = bus.snapshot();
    assert_eq!(view["history"][0]["pairing"], "matched");
    assert_eq!(view["history"][0]["sequences"], json!([2, 4, 9]));
    assert_eq!(view["reads"][0]["status"], "positive");
    let completed = bus.uds.take_completed();
    assert_eq!(completed.len(), 1);
    assert_eq!(json!(completed[0].frame.data), view["reads"][0]["reply"]);
}

#[test]
fn orphaned_response_pending_marks_the_pair_busy_until_a_terminal_reply() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    bus.uds.open(1, live.clone());
    let target = config(1, FrameFormat::Classical, false);
    let id = bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    bus.input(1, live.instance, 1, &target, true, &[3, 0x7f, 0x22, 0x78]);
    assert!(bus.uds.read(id, DID).unwrap_err().contains("progress"));
    assert_eq!(bus.snapshot()["history"][0]["pairing"], "unmatched");
    bus.input(1, live.instance, 2, &target, true, DID_REPLY);
    assert!(bus.uds.read(id, DID).is_ok());
}

#[test]
fn orphaned_pending_replies_for_different_services_remain_busy_independently() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    let target = config(1, FrameFormat::Classical, false);
    let id = bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    bus.uds.open(1, live.clone());
    bus.input(1, live.instance, 1, &target, true, &[3, 0x7f, 0x22, 0x78]);
    bus.input(1, live.instance, 2, &target, true, &[3, 0x7f, 0x19, 0x78]);
    bus.input(1, live.instance, 3, &target, true, &[3, 0x59, 0x02, 0xff]);
    assert!(bus.uds.read(id, DID).unwrap_err().contains("exchange in progress"));

    bus.input(1, live.instance, 4, &target, true, DID_REPLY);
    assert!(bus.uds.read(id, DID).is_ok());
}

#[test]
fn editing_target_settings_keeps_an_observed_exchange_in_progress() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    let mut target = config(1, FrameFormat::Classical, false);
    bus.uds.open(1, live.clone());
    let id = bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    bus.input(1, live.instance, 1, &target, false, &[3, 0x22, 0xf1, 0x90]);

    target.name = "Renamed ECU".into();
    assert_eq!(bus.uds.save_target(Some(id), target.clone(), "CAN".into()).unwrap(), id);
    assert!(bus.uds.read(id, DID).unwrap_err().contains("exchange in progress"));
    bus.input(1, live.instance, 2, &target, true, DID_REPLY);

    let snapshot = bus.snapshot();
    assert_eq!(snapshot["history"][0]["pairing"], "matched");
    assert_eq!(snapshot["targets"][0]["seen"], true);
    assert_eq!(snapshot["targets"][0]["config"]["name"], "Renamed ECU");
    assert!(bus.uds.read(id, DID).is_ok());
}

#[test]
fn local_diagnostic_sends_belong_to_the_selected_target() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    let target = config(1, FrameFormat::Classical, false);
    let mut sibling = target.clone();
    sibling.response.id += 1;
    bus.uds.open(1, live.clone());
    let id = bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    let sibling_id = bus.uds.save_target(None, sibling, "CAN".into()).unwrap();

    bus.uds.read(id, DID).unwrap();
    let request = bus.uds.take_dispatches().pop().unwrap();
    let started = live.begin_diagnostic(&request.ticket).unwrap();
    bus.clock = Clock(started);
    bus.sent(&request, started, 1);
    live.end_diagnostic();
    bus.input(1, live.instance, 2, &target, true, DID_FIRST);
    let flow = bus.uds.take_dispatches().pop().unwrap();
    let flow_started = live.begin_diagnostic(&flow.ticket).unwrap();
    let flow_ms = (flow_started.duration_since(started).as_millis() as u64 + 1).max(3);
    bus.sent(&flow, flow_started, flow_ms);
    live.end_diagnostic();
    bus.input(1, live.instance, flow_ms + 1, &target, true, DID_LAST);
    bus.uds.tick(bus.clock.at(flow_ms + 2));

    let snapshot = bus.snapshot();
    let history = snapshot["history"].as_array().unwrap();
    assert_eq!(history.len(), 2);
    assert!(history.iter().all(|message| message["target"] == id));
    assert_eq!(history[0]["pairing"], "matched");
    assert_eq!(history[0]["sequences"], json!([2, 3, 4]));
    assert_eq!(snapshot["targets"][1]["seen"], false);
    assert!(bus.uds.read(sibling_id, DID).is_ok());
}

#[test]
fn changing_target_endpoints_keeps_previous_reads_bound_to_the_original_target() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    let mut target = config(1, FrameFormat::Classical, false);
    let id = bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    bus.uds.open(1, live);
    let read = bus.uds.read(id, DID).unwrap();
    bus.uds.cancel(read);

    target.name = "Renamed".into();
    assert_eq!(bus.uds.save_target(Some(id), target.clone(), "CAN".into()).unwrap(), id);
    target.response.id += 1;
    let retargeted = bus.uds.save_target(Some(id), target, "CAN".into()).unwrap();
    assert_ne!(retargeted, id);
    let view = bus.snapshot();
    assert_eq!(view["targets"][0]["id"], retargeted);
    assert_eq!(view["reads"][0]["id"], read);
    assert_eq!(view["reads"][0]["target"], id);
}

#[test]
fn passive_monitor_recovers_block_boundaries_after_a_missed_flow_control() {
    let mut bus = Bus::new();
    let channel = LiveChannel::new(settings(true));
    bus.uds.open(1, channel.clone());
    let mut target = config(1, FrameFormat::Classical, false);
    target.timing.n_cr_ms = 10;
    bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();

    // The first CTS was lost. The next block starts with Wait, then CTS.
    bus.input(1, channel.instance, 1, &target, true, &[0x10, 14, 0x62, 0xf1, 0x90, 1, 2, 3]);
    bus.input(1, channel.instance, 2, &target, true, &[0x21, 4, 5, 6, 7, 8, 9, 10]);
    bus.input(1, channel.instance, 3, &target, false, &[0x31, 0, 0]);
    bus.input(1, channel.instance, 30, &target, false, &[0x30, 1, 0]);
    bus.input(1, channel.instance, 31, &target, false, &[0x32, 0, 0]);
    bus.input(1, channel.instance, 32, &target, true, &[0x22, 11]);

    let completed = bus.uds.take_completed();
    assert_eq!(completed.len(), 1);
    assert_eq!(completed[0].frame.data, [0x62, 0xf1, 0x90, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    let view = bus.snapshot();
    assert_eq!(view["history"][0]["pairing"], "uncertain");
    assert_eq!(view["history"][0]["sequences"], json!([1, 2, 3, 4, 6]));
    assert_eq!(view["history"][0]["detail"], "Expected Flow Control was absent from the capture");
    assert!(bus.uds.take_dispatches().is_empty());
}

#[test]
fn passive_flow_control_blocks_and_wait_keep_the_exact_capture_sequences() {
    let mut bus = Bus::new();
    let channel = LiveChannel::new(settings(false));
    bus.uds.open(1, channel.clone());
    let target = config(1, FrameFormat::Classical, false);
    bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    let frames: &[(bool, &[u8])] = &[
        (false, &[3, 0x22, 0xf1, 0x90]),
        (true, &[0x10, 26, 0x62, 0xf1, 0x90, 1, 2, 3]),
        (false, &[0x30, 1, 5]),
        (true, &[0x21, 4, 5, 6, 7, 8, 9, 10]),
        (false, &[0x31, 0, 0]),
        (false, &[0x30, 1, 5]),
        (true, &[0x22, 11, 12, 13, 14, 15, 16, 17]),
        (false, &[0x30, 1, 5]),
        (true, &[0x23, 18, 19, 20, 21, 22, 23, 0xcc]),
    ];
    for (index, (reply, data)) in frames.iter().enumerate() {
        bus.input(1, channel.instance, index as u64, &target, *reply, data);
    }
    let snapshot = bus.snapshot();
    let reply = &snapshot["history"][0];
    assert_eq!(reply["pairing"], "matched");
    assert_eq!(reply["sequences"], json!([2, 3, 4, 5, 6, 7, 8, 9]));
    assert_eq!(reply["decoded"]["data"], json!((1..=23).collect::<Vec<_>>()));
}

#[test]
fn a_full_reset_discards_uds_history_and_reads_but_a_backend_reload_retains_them() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    let target = config(1, FrameFormat::Classical, false);
    bus.uds.open(1, live.clone());
    let id = bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    let read = bus.uds.read(id, DID).unwrap();
    let queued = bus.uds.take_dispatches().pop().unwrap();
    bus.input(1, live.instance, 1, &target, true, DID_REPLY);

    bus.uds.clear_live(true);
    assert!(!queued.ticket.begin(bus.clock.at(2)));
    let view = bus.snapshot();
    assert_eq!(view["targets"][0]["id"], id);
    assert_eq!(view["targets"][0]["live"], false);
    assert_eq!(view["history"][0]["result"], "positive");
    assert_eq!(view["reads"][0]["id"], read);
    assert_eq!(view["reads"][0]["status"], "disconnected");

    bus.uds.clear_live(false);
    bus.input(1, live.instance, 3, &target, true, DID_REPLY);
    assert_eq!(bus.snapshot(), json!({"targets": [], "history": [], "history_pairings": [], "reads": [], "settled_read_ids": []}));
}

#[test]
fn reassigning_a_channel_preserves_targets_and_history_but_clears_its_read_results() {
    let mut bus = Bus::new();
    let mut targets = Vec::new();
    let mut reads = Vec::new();
    for channel in [1, 2] {
        let live = LiveChannel::new(settings(false));
        let target = config(channel, FrameFormat::Classical, false);
        bus.uds.open(channel, live.clone());
        let id = bus.uds.save_target(None, target.clone(), format!("CAN {channel}")).unwrap();
        targets.push(id);
        reads.push(bus.uds.read(id, DID).unwrap());
        let request = bus.uds.take_dispatches().pop().unwrap();
        assert!(request.ticket.begin(bus.clock.at(1)));
        bus.sent_on(channel, &request, bus.clock.at(1), 2);
        bus.input(channel, live.instance, 3, &target, true, DID_REPLY);
    }
    bus.uds.tick(bus.clock.at(4));
    bus.uds.stop_capture();
    let stopped = bus.snapshot();
    assert_eq!(stopped["settled_read_ids"], json!([reads[1], reads[0]]));
    assert_eq!(stopped["history"].as_array().unwrap().len(), 4);

    bus.uds.reassign_channel(1, "New CAN interface");
    bus.uds.start_capture();
    bus.uds.open(1, LiveChannel::new(settings(false)));
    let reassigned = bus.snapshot();
    assert_eq!(reassigned["targets"][0]["id"], targets[0]);
    assert_eq!(reassigned["targets"][0]["channel_name"], "New CAN interface");
    assert_eq!(reassigned["targets"][0]["can_read"], true);
    assert_eq!(reassigned["history"], stopped["history"]);
    assert_eq!(reassigned["settled_read_ids"], json!([reads[1]]));
    assert_eq!(reassigned["reads"].as_array().unwrap().len(), 1);
}

#[test]
fn snapshots_send_new_payloads_and_keep_pairing_and_retention_current() {
    let mut bus = Bus::new();
    let live = LiveChannel::new(settings(false));
    let target = config(1, FrameFormat::Classical, false);
    bus.uds.open(1, live.clone());
    let id = bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    let read = bus.uds.read(id, DID).unwrap();
    let request = bus.uds.take_dispatches().pop().unwrap();
    assert!(request.ticket.begin(bus.clock.at(1)));
    bus.sent(&request, bus.clock.at(1), 2);

    let initial = bus.uds.snapshot_since(None, &[read]);
    assert_eq!(initial.history[0].id, 0);
    assert_eq!(serde_json::to_value(&initial.history[0]).unwrap()["endpoint"], json!(target.request));
    assert_eq!(initial.reads[0].id, read, "active reads are always included");
    assert!(initial.settled_read_ids.is_empty());

    bus.input(1, live.instance, 3, &target, true, DID_REPLY);
    bus.uds.tick(bus.clock.at(4));
    let update = serde_json::to_value(bus.uds.snapshot_since(Some(0), &[])).unwrap();
    assert_eq!(update["history"].as_array().unwrap().len(), 1);
    assert_eq!(update["history"][0]["id"], 1);
    assert_eq!(update["history"][0]["endpoint"], json!(target.response));
    assert_eq!(update["history_pairings"], json!([[1, "matched"], [0, "matched"]]));
    assert_eq!(update["reads"][0]["id"], read);
    assert_eq!(update["settled_read_ids"], json!([read]));

    let unchanged = bus.uds.snapshot_since(Some(1), &[read]);
    assert!(unchanged.history.is_empty());
    assert!(unchanged.reads.is_empty());
    assert_eq!(unchanged.history_pairings.len(), 2);
    assert_eq!(unchanged.settled_read_ids, [read]);

    bus.uds.tick(bus.clock.at(300_005));
    let expired = bus.uds.snapshot_since(Some(1), &[read]);
    assert!(expired.history_pairings.is_empty());
    assert!(expired.settled_read_ids.is_empty());
}

#[test]
fn stopping_and_reopening_cancel_reads_and_ignore_stale_results_or_fragments() {
    let mut bus = Bus::new();
    let original = LiveChannel::new(settings(false));
    let target = config(1, FrameFormat::Classical, false);
    bus.uds.open(1, original.clone());
    let id = bus.uds.save_target(None, target.clone(), "CAN".into()).unwrap();
    let old_read = bus.uds.read(id, DID).unwrap();
    let mut sends = bus.uds.tick(bus.clock.at(0)).0;
    let old_send = sends.pop().unwrap();
    bus.uds.cancel(old_read);
    assert!(!old_send.ticket.begin(bus.clock.at(1)));
    bus.input(1, original.instance, 2, &target, true, DID_FIRST);
    bus.uds.stop_capture();
    assert!(bus.uds.read(id, DID).unwrap_err().contains("closed"));
    let reopened = LiveChannel::new(settings(false));
    bus.uds.start_capture();
    bus.uds.open(1, reopened.clone());
    let fresh = bus.uds.read(id, DID).unwrap();
    old_send.ticket.complete(bus.clock.at(3), Ok(()));
    bus.input(1, original.instance, 4, &target, true, DID_LAST);
    assert!(bus.uds.take_completed().is_empty());
    assert_eq!(bus.snapshot()["reads"][0]["id"], fresh);
    assert_eq!(bus.snapshot()["reads"][0]["status"], "queued");
    bus.uds.disconnected(1, original.instance);
    assert_eq!(bus.snapshot()["reads"][0]["status"], "queued");
    bus.uds.disconnected(1, reopened.instance);
    assert_eq!(bus.snapshot()["reads"][0]["status"], "disconnected");
    assert_eq!(bus.snapshot()["reads"][1]["status"], "cancelled");
    assert_eq!(bus.snapshot()["history"][0]["result"], "incomplete");
}
