//! In-process CAN buses for debug builds. No OS interfaces or vendor drivers.
use super::{
    validate_channel_frame, BusStatus, CanBackend, CanFrame, CanOpenError, ChannelCapabilities, ChannelSettings, FrameFormat, HostClock,
    RxHandle, TxHandle,
};
use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const BUS_COUNT: usize = 2;
const NODES: usize = 4;
const CAPACITY: usize = 1024;

#[derive(Default)]
pub(crate) struct VirtualBackend {
    buses: [Arc<Bus>; BUS_COUNT],
}

struct Bus {
    clock: HostClock,
    // All senders use the same order and timestamp for every receiver.
    inboxes: Mutex<[Option<Inbox>; NODES]>,
    ready: [Condvar; NODES],
}

impl Default for Bus {
    fn default() -> Self {
        Self {
            clock: HostClock::new(),
            inboxes: Mutex::default(),
            ready: Default::default(),
        }
    }
}

struct Inbox {
    mode: FrameFormat,
    frames: VecDeque<(CanFrame, Instant)>,
    overruns: u32,
}

struct Sender {
    bus: Arc<Bus>,
    index: usize,
    settings: ChannelSettings,
}

struct Receiver {
    bus: Arc<Bus>,
    index: usize,
    closed: bool,
}

impl CanBackend for VirtualBackend {
    fn list_channels(&self) -> Vec<(u8, String)> {
        (0..BUS_COUNT * NODES)
            .map(|i| {
                let letter = char::from(b'A' + (i % NODES) as u8);
                (i as u8, format!("Virtual CAN {}{letter}", i / NODES + 1))
            })
            .collect()
    }

    fn capabilities(&self, _: u8) -> ChannelCapabilities {
        ChannelCapabilities {
            fd: Some(true),
            // The configured rates model bus load only. Delivery is immediate.
            external_timing: false,
            fd_limitation: None,
        }
    }

    fn open_channel(
        &mut self,
        channel: u8,
        settings: ChannelSettings,
        _: Option<&str>,
    ) -> Result<(Box<dyn TxHandle>, Box<dyn RxHandle>), CanOpenError> {
        if settings.bitrate == 0 {
            return Err("Virtual CAN requires a positive nominal bitrate".into());
        }
        if !settings.timing.is_auto() {
            return Err("Virtual CAN does not support controller bit timing overrides".into());
        }
        let bus = self
            .buses
            .get(channel as usize / NODES)
            .ok_or_else(|| CanOpenError::ChannelIndexOutOfRange(format!("Unknown virtual channel {channel}")))?;
        let index = channel as usize % NODES;
        let mut inboxes = bus.inboxes.lock().unwrap();
        if inboxes[index].is_some() {
            return Err(CanOpenError::AlreadyOpen(format!("Virtual channel {channel}")));
        }
        inboxes[index] = Some(Inbox {
            mode: settings.mode,
            frames: VecDeque::new(),
            overruns: 0,
        });
        Ok((
            Box::new(Sender {
                bus: bus.clone(),
                index,
                settings,
            }),
            Box::new(Receiver {
                bus: bus.clone(),
                index,
                closed: false,
            }),
        ))
    }
}

impl TxHandle for Sender {
    fn send(&mut self, frame: &mut CanFrame) -> Result<(), String> {
        validate_channel_frame(self.settings, frame.metadata)?;
        let mut inboxes = self.bus.inboxes.lock().unwrap();
        let at = Instant::now();
        self.bus.clock.stamp(frame, at);
        for (index, slot) in inboxes.iter_mut().enumerate() {
            let Some(peer) = slot else { continue };
            if index == self.index || (frame.metadata.format == FrameFormat::Fd && peer.mode != FrameFormat::Fd) {
                continue;
            }
            if peer.frames.len() == CAPACITY {
                peer.overruns = peer.overruns.saturating_add(1);
                continue;
            }
            peer.frames.push_back((frame.clone(), at));
            self.bus.ready[index].notify_one();
        }
        Ok(())
    }

    fn close(&mut self) {}
}

impl RxHandle for Receiver {
    fn receive(&mut self, timeout_ms: u64) -> Result<Option<CanFrame>, String> {
        Ok(self.receive_timed(timeout_ms)?.map(|(frame, _)| frame))
    }

    fn receive_timed(&mut self, timeout_ms: u64) -> Result<Option<(CanFrame, Instant)>, String> {
        let inboxes = self.bus.inboxes.lock().unwrap();
        let (mut inboxes, _) = self.bus.ready[self.index]
            .wait_timeout_while(inboxes, Duration::from_millis(timeout_ms), |slots| {
                slots[self.index].as_ref().is_some_and(|peer| peer.frames.is_empty())
            })
            .unwrap();
        Ok(inboxes[self.index].as_mut().and_then(|peer| peer.frames.pop_front()))
    }

    fn buffered_receive_at(&self) -> Option<Instant> {
        let inboxes = self.bus.inboxes.lock().unwrap();
        Some(inboxes[self.index].as_ref()?.frames.front()?.1)
    }

    fn poll_status(&mut self) -> Option<BusStatus> {
        let inboxes = self.bus.inboxes.lock().unwrap();
        Some(BusStatus {
            overrun: Some(inboxes[self.index].as_ref()?.overruns),
            ..Default::default()
        })
    }

    fn close(&mut self) {
        if !self.closed {
            self.closed = true;
            self.bus.inboxes.lock().unwrap()[self.index] = None;
        }
    }
}

impl Drop for Receiver {
    fn drop(&mut self) {
        // Also release the slot if startup failed before the RX worker ran.
        self.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::can_communication::FrameMetadata;

    fn settings(mode: FrameFormat, listen_only: bool) -> ChannelSettings {
        ChannelSettings {
            mode,
            bitrate: 500_000,
            data_bitrate: None,
            timing: Default::default(),
            listen_only,
        }
    }

    fn frame() -> CanFrame {
        CanFrame {
            can_id: 0x123,
            is_extended: true,
            data: vec![42; 8],
            error: None,
            timestamp_ms: None,
            metadata: Default::default(),
        }
    }

    #[test]
    fn only_compatible_peers_on_the_same_bus_receive_each_send() {
        let mut backend = VirtualBackend::default();
        let fd = settings(FrameFormat::Fd, false);
        let (mut a, mut a_rx) = backend.open_channel(0, fd, None).unwrap();
        let (mut b, mut b_rx) = backend.open_channel(1, fd, None).unwrap();
        let (mut silent, mut monitor) = backend.open_channel(2, settings(FrameFormat::Classical, true), None).unwrap();
        let (_, mut other) = backend.open_channel(NODES as u8, fd, None).unwrap();
        let mut request = frame();
        a.send(&mut request).unwrap();
        for rx in [&mut b_rx, &mut monitor] {
            let at = rx.buffered_receive_at().unwrap();
            let (received, when) = rx.receive_timed(0).unwrap().unwrap();
            assert_eq!(at, when);
            assert!(received.is_extended);
            assert_eq!(received.data, request.data);
            assert_eq!(received.metadata, request.metadata);
            assert_eq!(received.timestamp_ms, request.timestamp_ms);
            assert!(rx.receive(0).unwrap().is_none());
        }
        assert!(silent.send(&mut request).is_err());
        let mut reply = frame();
        reply.metadata = FrameMetadata::fd(true, false);
        reply.data = vec![0xA5; 64];
        b.send(&mut reply).unwrap();
        let received = a_rx.receive(0).unwrap().unwrap();
        assert_eq!(received.metadata, reply.metadata);
        assert_eq!(received.data, reply.data);
        for rx in [&mut a_rx, &mut b_rx, &mut monitor, &mut other] {
            assert!(rx.receive(0).unwrap().is_none());
        }
    }

    #[test]
    fn slow_receiver_is_bounded_and_reopening_discards_backlog() {
        let mut backend = VirtualBackend::default();
        let cfg = settings(FrameFormat::Classical, false);
        let (mut tx, _origin) = backend.open_channel(0, cfg, None).unwrap();
        let (_, mut slow) = backend.open_channel(1, cfg, None).unwrap();
        let (_, mut fast) = backend.open_channel(2, cfg, None).unwrap();
        assert!(backend.open_channel(1, cfg, None).is_err());
        let mut message = frame();
        for i in 0..CAPACITY + 3 {
            message.data[0] = i as u8;
            tx.send(&mut message).unwrap();
            assert_eq!(fast.receive(0).unwrap().unwrap().data, message.data);
        }
        assert_eq!(slow.poll_status().unwrap().overrun, Some(3));
        assert_eq!(fast.poll_status().unwrap().overrun, Some(0));
        slow.close();
        tx.send(&mut message).unwrap();
        let (_, mut reopened) = backend.open_channel(1, cfg, None).unwrap();
        drop(slow);
        assert!(reopened.receive(0).unwrap().is_none());
        assert_eq!(reopened.poll_status().unwrap().overrun, Some(0));
        tx.send(&mut message).unwrap();
        assert_eq!(reopened.receive(0).unwrap().unwrap().data, message.data);
        assert!(reopened.receive(0).unwrap().is_none());
    }
}
