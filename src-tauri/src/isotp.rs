mod sender;

pub(crate) use sender::{PeriodicResult, SendRequest, SendResult, Sender};

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::can_communication::{fd_len_to_dlc, CanFrame, DiagnosticTx, FrameFormat, LiveChannel, FD_LENGTHS};

pub(crate) const MAX_PAYLOAD: usize = 65_536;
pub(crate) const FLOW_CONTROL_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize)]
pub(crate) struct Endpoint {
    pub id: u32,
    pub extended: bool,
}

impl Endpoint {
    pub fn validate(self) -> Result<(), String> {
        let max = if self.extended { 0x1fff_ffff } else { 0x7ff };
        if self.id > max {
            return Err("CAN ID is outside the selected 11-bit or 29-bit range".into());
        }
        Ok(())
    }
}

pub(crate) struct Dispatch {
    pub live: LiveChannel,
    pub ticket: Arc<DiagnosticTx>,
    pub frame: CanFrame,
}

impl Dispatch {
    pub fn enqueue(self) {
        if let Err(error) = self.live.enqueue_diagnostic(self.frame, self.ticket.clone()) {
            self.ticket.complete(Instant::now(), Err(error));
        }
    }
}

pub(crate) struct RequestTransfer {
    offset: usize,
    sequence: u8,
    block_remaining: Option<u8>,
    separation: Duration,
    pub next_at: Option<Instant>,
    last_consecutive_at: Option<Instant>,
}

impl RequestTransfer {
    pub fn new(offset: usize) -> Self {
        Self {
            offset,
            sequence: 1,
            block_remaining: Some(0),
            separation: Duration::ZERO,
            next_at: None,
            last_consecutive_at: None,
        }
    }

    pub fn complete(&self, payload: &[u8]) -> bool {
        self.offset == payload.len()
    }

    pub fn needs_flow(&self) -> bool {
        self.block_remaining == Some(0)
    }

    pub fn frame_sent(&mut self, completed: Instant) {
        if self.last_consecutive_at.is_some() || self.sequence != 1 {
            self.last_consecutive_at = Some(completed);
        }
        if !self.needs_flow() {
            self.next_at = Some(completed + self.separation);
        }
    }

    pub fn resume(&mut self, block: u8, separation: u8, at: Instant) {
        self.block_remaining = (block != 0).then_some(block);
        self.separation = match separation {
            0..=0x7f => Duration::from_millis(separation.into()),
            0xf1..=0xf9 => Duration::from_micros(u64::from(separation - 0xf0) * 100),
            _ => Duration::from_millis(127),
        };
        self.next_at = Some(self.last_consecutive_at.map_or(at, |last| at.max(last + self.separation)));
    }

    pub fn consecutive(&mut self, format: FrameFormat, payload: &[u8]) -> Vec<u8> {
        let capacity = if format == FrameFormat::Fd { 63 } else { 7 };
        let end = (self.offset + capacity).min(payload.len());
        let mut frame = vec![0x20 | self.sequence];
        frame.extend_from_slice(&payload[self.offset..end]);
        self.offset = end;
        self.sequence = (self.sequence + 1) & 0x0f;
        self.next_at = None;
        if let Some(remaining) = self.block_remaining.as_mut() {
            *remaining -= 1;
        }
        frame
    }
}

pub(crate) fn initial_frame(format: FrameFormat, payload: &[u8]) -> (Vec<u8>, usize) {
    let link_len = if format == FrameFormat::Fd { 64 } else { 8 };
    let single_capacity = if format == FrameFormat::Fd { 62 } else { 7 };
    let mut frame = Vec::new();
    if payload.len() <= single_capacity {
        if payload.len() > 7 {
            frame.push(0);
        }
        frame.push(payload.len() as u8);
        frame.extend_from_slice(payload);
        return (frame, payload.len());
    }

    if payload.len() <= 4095 {
        frame.extend_from_slice(&(0x1000 | payload.len() as u16).to_be_bytes());
    } else {
        frame.extend_from_slice(&[0x10, 0]);
        frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    }
    let consumed = link_len - frame.len();
    frame.extend_from_slice(&payload[..consumed]);
    (frame, consumed)
}

pub(crate) fn pad_frame(format: FrameFormat, frame: &mut Vec<u8>, padding: Option<u8>) {
    let minimum = frame.len().max(if padding.is_some() { 8 } else { 0 });
    let length = if format == FrameFormat::Fd {
        *FD_LENGTHS.iter().find(|&&length| length >= minimum).unwrap()
    } else {
        minimum
    };
    frame.resize(length, padding.unwrap_or(0));
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Flow {
    Continue { block: u8, separation: u8 },
    Wait,
    Overflow,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Packet<'a> {
    Single(&'a [u8]),
    First { length: usize, data: &'a [u8], link_len: usize },
    Consecutive { sequence: u8, data: &'a [u8] },
    Flow(Flow),
}

#[derive(Debug)]
pub(crate) struct Invalid<'a> {
    pub reason: &'static str,
    // Available UDS prefix, even if the announced length or link frame is invalid.
    pub prefix: &'a [u8],
}

pub(crate) fn parse(format: FrameFormat, bytes: &[u8]) -> Result<Packet<'_>, Invalid<'_>> {
    let pci = bytes.first().copied().unwrap_or(0xff);
    let nibble = usize::from(pci & 0x0f);
    let has_escape = pci == 0 && format == FrameFormat::Fd && bytes.len() > 8;
    let first_escape = pci == 0x10 && bytes.get(1) == Some(&0);
    let offset = match pci >> 4 {
        0 => {
            if has_escape {
                2
            } else {
                1
            }
        }
        1 => {
            if first_escape {
                6
            } else {
                2
            }
        }
        _ => bytes.len(),
    };
    let prefix = bytes.get(offset..).unwrap_or_default();
    let invalid = |reason| Invalid { reason, prefix };
    let Some(dlc) = fd_len_to_dlc(bytes.len()) else {
        return Err(invalid("Invalid ISO-TP link-layer length"));
    };
    if bytes.is_empty() || (format == FrameFormat::Classical && bytes.len() > 8) {
        return Err(invalid("Invalid ISO-TP link-layer length"));
    }

    match pci >> 4 {
        0 => {
            let length = if has_escape { usize::from(bytes[1]) } else { nibble };
            // Normal addressing uses the smallest CAN FD length that fits the payload and PCI.
            let minimum = if has_escape { (FD_LENGTHS[usize::from(dlc) - 1] - 1).max(8) } else { 1 };
            if length < minimum || (bytes.len() > 8 && !has_escape) || length > prefix.len() {
                return Err(invalid("Invalid ISO-TP Single Frame length"));
            }
            Ok(Packet::Single(&prefix[..length]))
        }
        1 => {
            let Some(&low) = bytes.get(1) else {
                return Err(invalid("Truncated ISO-TP First Frame header"));
            };
            let length = if first_escape {
                let Some(encoded) = bytes.get(2..6) else {
                    return Err(invalid("Truncated 32-bit ISO-TP length"));
                };
                let length = u32::from_be_bytes(encoded.try_into().unwrap());
                if length > MAX_PAYLOAD as u32 {
                    return Err(invalid("ISO-TP payload exceeds 65536 bytes"));
                }
                if length <= 4095 {
                    return Err(invalid("Invalid ISO-TP 32-bit length escape"));
                }
                length as usize
            } else {
                (nibble << 8) | usize::from(low)
            };
            let single_capacity = bytes.len().saturating_sub(if bytes.len() > 8 { 2 } else { 1 });
            if bytes.len() < 8 || length <= single_capacity {
                return Err(invalid("Invalid ISO-TP First Frame length"));
            }
            Ok(Packet::First {
                length,
                data: prefix,
                link_len: bytes.len(),
            })
        }
        2 if bytes.len() >= 2 => Ok(Packet::Consecutive {
            sequence: nibble as u8,
            data: &bytes[1..],
        }),
        2 => Err(invalid("Empty ISO-TP Consecutive Frame")),
        3 if bytes.len() >= 3 => match nibble {
            // Reserved STmin values are treated as 127 ms by ISO-TP senders.
            0 => Ok(Packet::Flow(Flow::Continue {
                block: bytes[1],
                separation: bytes[2],
            })),
            1 => Ok(Packet::Flow(Flow::Wait)),
            2 => Ok(Packet::Flow(Flow::Overflow)),
            _ => Err(invalid("Unknown ISO-TP Flow Control status")),
        },
        3 => Err(invalid("Truncated ISO-TP Flow Control")),
        _ => Err(invalid("Unknown ISO-TP frame type")),
    }
}

pub(crate) struct Assembly {
    length: usize,
    link_len: usize,
    next: u8,
    pub data: Vec<u8>,
}

impl Assembly {
    pub fn new(length: usize, link_len: usize, data: &[u8]) -> Self {
        let mut payload = Vec::with_capacity(length);
        payload.extend_from_slice(data);
        Self {
            length,
            link_len,
            next: 1,
            data: payload,
        }
    }

    pub fn push(&mut self, sequence: u8, data: &[u8]) -> Result<bool, &'static str> {
        if sequence != self.next {
            return Err("Missing or out-of-order ISO-TP Consecutive Frame");
        }
        let remaining = self.length - self.data.len();
        let capacity = self.link_len - 1;
        if !(remaining.min(capacity)..=capacity).contains(&data.len()) {
            return Err("Invalid ISO-TP Consecutive Frame length");
        }
        self.data.extend_from_slice(&data[..remaining.min(data.len())]);
        self.next = (self.next + 1) & 0x0f;
        Ok(self.data.len() == self.length)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_frame_fd_escape_and_padding() {
        let bytes = [0, 9, 0x62, 1, 2, 3, 4, 5, 6, 7, 8, 0xcc];
        assert_eq!(parse(FrameFormat::Fd, &bytes).unwrap(), Packet::Single(&bytes[2..11]));
        assert!(parse(FrameFormat::Fd, &bytes[..11]).is_err());
        assert!(parse(FrameFormat::Classical, &bytes).is_err());
        assert_eq!(
            parse(FrameFormat::Classical, &[2, 0x10, 1, 0xcc]).unwrap(),
            Packet::Single(&[0x10, 1])
        );
    }

    #[test]
    fn fd_single_frame_escape_requires_the_payload_range_for_its_dlc() {
        for (link_len, minimum, maximum) in [(12, 8, 10), (16, 11, 14), (20, 15, 18), (24, 19, 22), (32, 23, 30), (48, 31, 46), (64, 47, 62)] {
            let mut frame = vec![0; link_len];
            for length in [minimum - 1, minimum, maximum, maximum + 1] {
                frame[1] = length as u8;
                assert_eq!(parse(FrameFormat::Fd, &frame).is_ok(), (minimum..=maximum).contains(&length), "CAN_DL {link_len}, SF_DL {length}");
            }
        }
    }

    #[test]
    fn first_frame_rejects_escape_before_allocation_and_sequence_rolls_over() {
        let invalid = parse(FrameFormat::Classical, &[0x10, 0, 0, 1, 0, 1, 0x62, 0]).unwrap_err();
        assert_eq!(invalid.prefix, [0x62, 0]);
        assert!(invalid.reason.contains("65536"));
        let mut message = Assembly::new(120, 8, &[0; 6]);
        for count in 1..=16 {
            assert!(!message.push(count & 0x0f, &[count; 7]).unwrap());
        }
        assert!(message.push(1, &[0xaa, 0xbb, 0xcc]).unwrap());
        assert_eq!(&message.data[118..], [0xaa, 0xbb]);
        let mut message = Assembly::new(18, 8, &[0; 6]);
        assert!(message.push(2, &[2; 7]).is_err());
        assert!(message.push(1, &[1; 6]).is_err());
        assert_eq!(message.data.len(), 6);
    }

    #[test]
    fn encodes_and_parses_single_and_first_frames_at_length_boundaries() {
        for (format, single_max) in [(FrameFormat::Classical, 7), (FrameFormat::Fd, 62)] {
            for length in [1, single_max, single_max + 1, 4095, 4096, MAX_PAYLOAD] {
                let payload = vec![0xb2; length];
                let (mut frame, consumed) = initial_frame(format, &payload);
                pad_frame(format, &mut frame, None);
                match parse(format, &frame).unwrap() {
                    Packet::Single(data) if length <= single_max => assert_eq!(data, payload),
                    Packet::First { length: announced, data, .. } if length > single_max => {
                        assert_eq!(announced, length);
                        assert_eq!(data, &payload[..consumed]);
                        assert_eq!(frame[1] == 0 && frame[0] == 0x10, length >= 4096);
                    }
                    packet => panic!("Unexpected packet for {format:?} at {length} bytes: {packet:?}"),
                }
            }
        }
    }
}
