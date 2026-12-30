use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};

use can_dbc::{
    AttributeDefinition, AttributeValue, AttributeValueType, ByteOrder, Comment, Dbc, MessageId, MultiplexIndicator, NumericValue, SignalExtendedValueType,
    ValueType,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::can_communication::{CanFrame, FrameFormat, FD_LENGTHS};

mod metadata;
mod multiplex;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParsedDbc {
    pub path: String,
    pub revision: u32,
    #[serde(skip)]
    source_digest: [u8; 32],
    /// Keyed by message_key: low extended IDs carry bit 31 to avoid standard-ID collisions.
    pub messages: HashMap<u32, ParsedMessage>,
    /// J1939 (PGN, source address) → keys into `messages`, for matching on J1939
    /// channels where the frame's priority bits (and destination address for
    /// PDU1 groups) vary while the DBC lists one fixed 29-bit id per message.
    /// The source address stays part of the identity: the same PGN sent by two
    /// nodes can be two different DBC messages. Keys are `(pgn << 8) | sa`.
    /// Rebuilt on load, never serialized.
    #[serde(skip)]
    pgn_index: HashMap<u32, Vec<u32>>,
    /// All CAN network nodes (`BU_`) declared in the DBC, including ones that
    /// transmit no messages. `#[serde(default)]` so projects saved before this
    /// field existed still deserialize.
    #[serde(default)]
    pub nodes: Vec<String>,
    #[serde(default)]
    pub metadata: metadata::Metadata,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DbcFrameFormat {
    Classical,
    Fd,
    J1939,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParsedMessage {
    /// Stable application identity; `id` remains the actual wire identifier.
    pub key: u32,
    pub id: u32,
    pub name: String,
    pub dlc: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_format: Option<DbcFrameFormat>,
    /// 29-bit (extended) frame format, from bit 31 of the DBC's raw id. Kept
    /// separate from the id value: a 29-bit message whose id happens to be
    /// ≤ 0x7FF is legal and must still be sent as an extended frame.
    #[serde(default)]
    pub is_extended: bool,
    pub signals: Vec<ParsedSignal>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transmitter: Option<String>,
    /// Other senders declared by BO_TX_BU_, excluding the primary BO_ sender.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub additional_transmitters: Vec<String>,
    /// `GenMsgCycleTime` attribute (`BA_`): the intended transmit period. A
    /// value of 0 in the DBC means "not cyclic" and is stored as `None`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cycle_time_ms: Option<u32>,
    /// `CM_ BO_` comment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParsedSignal {
    pub name: String,
    pub message_id: u32,
    pub message_name: String,
    pub start_bit: u64,
    pub length: u64,
    pub little_endian: bool,
    pub signed: bool,
    pub factor: f64,
    pub offset: f64,
    pub min: f64,
    pub max: f64,
    pub unit: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub receivers: Vec<String>,
    /// DBC `VAL_` value descriptions (enum entries). Empty when the signal has none.
    #[serde(default)]
    pub enum_values: Vec<SignalEnumValue>,
    /// True for a multiplexor switch signal (`M`, or the switch half of `m<v>M`).
    #[serde(default, skip_serializing_if = "is_false")]
    pub multiplexor: bool,
    /// Legacy mN hint, used only while resolving the message.
    #[serde(skip)]
    mux_value: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mux: Vec<multiplex::MuxCondition>,
    /// IEEE float width from `SIG_VALTYPE_`: 32 or 64. `None` = plain integer
    /// signal. Float signals reinterpret the extracted bits as f32/f64 before
    /// factor/offset scaling instead of treating them as an integer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub float_bits: Option<u8>,
    /// `GenSigStartValue` attribute (`BA_`), converted from the raw value the
    /// DBC stores to a physical value (× factor + offset) so consumers can use
    /// it directly as an initial signal value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_value: Option<f64>,
    /// `CM_ SG_` comment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignalEnumValue {
    /// Raw signal value this description applies to.
    pub value: i64,
    /// Preserve distinct VAL_ keys outside JavaScript's safe integer range.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exact_value: Option<String>,
    pub description: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DecodedCanSignal {
    pub name: String,
    pub physical: f64,
    /// Raw signal value, sign-extended for signed signals. This is what DBC VAL_
    /// tables map to labels, so it is what the frontend must key enum lookups off.
    pub raw: i64,
    pub unit: String,
    /// False when the signal belongs to a multiplexer group other than the one
    /// selected by this frame's switch value. Inactive entries are placeholders
    /// (empty name/unit, NaN physical) kept only so the decoded list stays
    /// index-aligned with the message's signal order.
    pub active: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct DecodedCanMessage {
    pub name: String,
    pub signals: Vec<DecodedCanSignal>,
}

/// IDs above 0x7FF are already unambiguously extended. Preserve their legacy
/// project keys; tag low extended IDs with the DBC format bit.
pub fn message_key(can_id: u32, is_extended: bool) -> u32 {
    if is_extended && can_id <= 0x7FF { can_id | 0x8000_0000 } else { can_id }
}

impl ParsedMessage {
    pub fn wire_format(&self) -> Option<FrameFormat> {
        match self.frame_format {
            Some(DbcFrameFormat::Classical | DbcFrameFormat::J1939) => Some(FrameFormat::Classical),
            Some(DbcFrameFormat::Fd) => Some(FrameFormat::Fd),
            None => None,
        }
    }

    pub fn transmit_length(&self, format: FrameFormat) -> Result<usize, String> {
        if self.wire_format().is_some_and(|declared| declared != format) {
            return Err(format!("The DBC specifies a different frame format for {}", self.name));
        }
        let len = self.dlc as usize;
        match format {
            FrameFormat::Classical if len <= 8 => Ok(len),
            FrameFormat::Classical => Err(format!("{} exceeds the 8-byte CAN frame limit", self.name)),
            FrameFormat::Fd => FD_LENGTHS.into_iter().find(|&wire_len| wire_len >= len)
                .ok_or_else(|| format!("{} exceeds the 64-byte CAN FD frame limit", self.name)),
        }
    }

    fn matches_payload(&self, frame: &CanFrame, reassembled: bool) -> bool {
        if reassembled {
            // A variable-length PGN can use the same DBC definition for a
            // single frame and for the leading bytes of a transport message.
            return self.frame_format != Some(DbcFrameFormat::Fd);
        }
        self.wire_format().is_none_or(|format| format == frame.metadata.format)
            && match frame.metadata.format {
                // Preserve decoding of shorter Classical CAN messages.
                FrameFormat::Classical => self.dlc <= 8,
                FrameFormat::Fd => self.dlc <= frame.data.len() as u64,
            }
    }

    pub fn decode_frame(&self, frame: &CanFrame) -> Result<DecodedCanMessage, String> {
        if frame.can_id != self.id || frame.is_extended != self.is_extended {
            return Err(format!("Frame CAN ID {} does not match message ID {}", frame.can_id, self.id));
        }
        if !self.matches_payload(frame, false) {
            return Err("Frame format or byte length does not match the DBC message".into());
        }
        Ok(self.decode_data(&frame.data))
    }

    /// Decode this message's signals out of a raw data buffer, without any CAN
    /// id check (J1939 frames match by PGN, not by exact id). Signals of
    /// inactive multiplexer groups are returned as inactive placeholders so the
    /// result stays index-aligned with `self.signals`.
    pub fn decode_data(&self, data: &[u8]) -> DecodedCanMessage {
        // A short Classical frame must not select a zero branch by accident.
        // Reverse the bit index within each byte for Motorola's MSB-first order.
        let fits = |s: &ParsedSignal| {
            let first = if s.little_endian { s.start_bit } else { s.start_bit ^ 7 };
            first + s.length <= data.len() as u64 * 8
        };
        let read = |s: &ParsedSignal| extract_bits(data, s.start_bit, s.length, s.little_endian);
        // Cache each switch once, even when many branches share it. No extra
        // allocation on ordinary messages.
        let switches: Vec<_> = if self.signals.iter().any(|s| s.multiplexor) {
            self.signals.iter().map(|s| (s.multiplexor && fits(s)).then(|| read(s))).collect()
        } else {
            Vec::new()
        };
        let mut decoded_signals = Vec::with_capacity(self.signals.len());
        for (i, sig) in self.signals.iter().enumerate() {
            if !sig.active(|index| switches[index]) || ((sig.multiplexor || !sig.mux.is_empty()) && !fits(sig)) {
                decoded_signals.push(DecodedCanSignal {
                    name: String::new(),
                    physical: f64::NAN,
                    raw: 0,
                    unit: String::new(),
                    active: false,
                });
                continue;
            }
            let bits = if sig.multiplexor { switches[i].unwrap() } else { read(sig) };
            let (physical, raw) = if let Some(width) = sig.float_bits {
                // SIG_VALTYPE_ float/double: the bit pattern IS an IEEE float,
                // not an integer. Reinterpret, then scale. There is no integer
                // raw value; report the unscaled float rounded so raw readouts
                // show something meaningful (float→int casts saturate).
                let base = if width == 32 {
                    f32::from_bits(bits as u32) as f64
                } else {
                    f64::from_bits(bits)
                };
                (base * sig.factor + sig.offset, base.round() as i64)
            } else {
                (
                    apply_scaling(bits, sig.length, sig.signed, sig.factor, sig.offset),
                    raw_signed(bits, sig.length, sig.signed),
                )
            };
            decoded_signals.push(DecodedCanSignal {
                name: sig.name.clone(),
                physical,
                raw,
                unit: sig.unit.clone(),
                active: true,
            });
        }
        DecodedCanMessage {
            name: self.name.clone(),
            signals: decoded_signals,
        }
    }

    /// Encode the given signal values into a buffer sized to this message's DLC.
    /// Only write active signals, since branches can share payload bits.
    pub fn encode_signals(&self, signal_values: &HashMap<String, f64>) -> Vec<u8> {
        self.encode_with_counters(signal_values, &HashMap::new()).0
    }

    /// Raw counter overrides must participate in branch selection before any
    /// shared bits are written. Return the same mask for post-encode checksums.
    pub(crate) fn encode_with_counters(
        &self,
        signal_values: &HashMap<String, f64>,
        counters: &HashMap<String, u64>,
    ) -> (Vec<u8>, Vec<bool>) {
        let mut buf = vec![0u8; self.dlc as usize];
        let mut active = Vec::with_capacity(self.signals.len());
        let bits = |s: &ParsedSignal| {
            let raw = counters.get(&s.name).copied().unwrap_or_else(|| {
                signal_values.get(&s.name).map_or(0, |&value| integer_raw(s, value))
            });
            raw & (u64::MAX >> (64 - s.length))
        };
        for sig in &self.signals {
            let selected = sig.active(|i| Some(bits(&self.signals[i])));
            active.push(selected);
            if !selected {
                continue;
            }
            if let Some(&raw) = counters.get(&sig.name) {
                pack_bits(&mut buf, raw, sig.start_bit, sig.length, sig.little_endian);
            } else if let Some(&v) = signal_values.get(&sig.name) {
                if let Some(width) = sig.float_bits {
                    // Float signal: unscale to the IEEE base value and pack its
                    // bit pattern — no integer rounding anywhere.
                    let base = if sig.factor == 0.0 { 0.0 } else { (v - sig.offset) / sig.factor };
                    let bits = if width == 32 {
                        f32::to_bits(base as f32) as u64
                    } else {
                        f64::to_bits(base)
                    };
                    pack_bits(&mut buf, bits, sig.start_bit, sig.length, sig.little_endian);
                } else {
                    pack_bits(&mut buf, integer_raw(sig, v), sig.start_bit, sig.length, sig.little_endian);
                }
            }
        }
        (buf, active)
    }
}

impl ParsedDbc {
    pub fn new(path: &str) -> Result<Self, String> {
        let mut dbc = Self {
            path: path.to_string(),
            revision: 0,
            source_digest: [0; 32],
            messages: HashMap::new(),
            pgn_index: HashMap::new(),
            nodes: Vec::new(),
            metadata: metadata::Metadata::default(),
        };
        dbc.reload()?;

        Ok(dbc)
    }

    pub fn same_source(&self, other: &Self) -> bool {
        self.path == other.path && self.source_digest == other.source_digest
    }

    fn reload(&mut self) -> Result<(), String> {
        static NEXT_REVISION: AtomicU32 = AtomicU32::new(1);
        let text = std::fs::read_to_string(self.path.as_str()).map_err(|e| format!("Failed to read DBC file: {e}"))?;
        let dbc = Dbc::try_from(text.as_str()).map_err(|e| format!("Failed to parse DBC: {e}"))?;
        multiplex::validate_source(&text, &dbc)?;

        // Attribute/comment lookups prebuilt once: the crate only offers linear
        // scans, which would make populating every signal O(n²) on large DBCs.
        let msg_cycle_times: HashMap<MessageId, f64> = dbc
            .attribute_values_message
            .iter()
            .filter(|a| a.name == "GenMsgCycleTime")
            .filter_map(|a| attribute_to_f64(&a.value).map(|v| (a.message_id, v)))
            .collect();
        let frame_formats = dbc.attribute_definitions.iter().find_map(|definition| match definition {
            AttributeDefinition::Message(name, AttributeValueType::Enum(variants)) if name == "VFrameFormat" =>
                Some(variants.as_slice()),
            _ => None,
        });
        let default_format = dbc.attribute_defaults.iter().find(|attribute| attribute.name == "VFrameFormat")
            .and_then(|attribute| dbc_frame_format(&attribute.value, frame_formats));
        let explicit_formats: HashMap<_, _> = dbc.attribute_values_message.iter()
            .filter(|attribute| attribute.name == "VFrameFormat")
            .map(|attribute| (attribute.message_id, dbc_frame_format(&attribute.value, frame_formats)))
            .collect();
        let sig_start_values: HashMap<(MessageId, &str), f64> = dbc
            .attribute_values_signal
            .iter()
            .filter(|a| a.name == "GenSigStartValue")
            .filter_map(|a| attribute_to_f64(&a.value).map(|v| ((a.message_id, a.signal_name.as_str()), v)))
            .collect();
        let mut msg_comments: HashMap<MessageId, &str> = HashMap::new();
        let mut sig_comments: HashMap<(MessageId, &str), &str> = HashMap::new();
        for c in &dbc.comments {
            match c {
                Comment::Message { id, comment } => {
                    msg_comments.insert(*id, comment.as_str());
                }
                Comment::Signal { message_id, name, comment } => {
                    sig_comments.insert((*message_id, name.as_str()), comment.as_str());
                }
                _ => {}
            }
        }

        let mut mappings = HashMap::<_, Vec<_>>::new();
        for mapping in &dbc.extended_multiplex {
            mappings.entry(mapping.message_id).or_default().push(mapping);
        }
        let mut messages = HashMap::new();
        for msg in &dbc.messages {
            // Vector stores unassigned signals in a zero-length pseudo-message.
            if msg.name == "VECTOR__INDEPENDENT_SIG_MSG" {
                continue;
            }
            // Classic CAN, CAN FD and J1939 TP messages share this decoder.
            // Bound allocations and bit arithmetic before accepting a DBC.
            if msg.size > 1785 {
                return Err(format!("Message {} exceeds the maximum supported payload (1785 bytes)", msg.name));
            }
            for sig in &msg.signals {
                if !(1..=64).contains(&sig.size) {
                    return Err(format!("Signal {}.{} must be between 1 and 64 bits", msg.name, sig.name));
                }
                let mut bit = sig.start_bit;
                for _ in 0..sig.size {
                    if bit >= msg.size * 8 {
                        return Err(format!("Signal {}.{} extends beyond its message payload", msg.name, sig.name));
                    }
                    bit = if sig.byte_order == ByteOrder::LittleEndian {
                        bit + 1
                    } else if bit % 8 == 0 {
                        bit + 15
                    } else {
                        bit - 1
                    };
                }
                let width = match dbc.extended_value_type_for_signal(msg.id, &sig.name) {
                    Some(SignalExtendedValueType::IEEEfloat32Bit) => Some(32),
                    Some(SignalExtendedValueType::IEEEdouble64bit) => Some(64),
                    _ => None,
                };
                if width.is_some_and(|width| sig.size != width) {
                    return Err(format!("Signal {}.{} has an invalid IEEE float width", msg.name, sig.name));
                }
            }
            let (raw_id, is_extended) = match msg.id {
                MessageId::Standard(id) => (u32::from(id), false),
                MessageId::Extended(id) => (id, true),
            };
            let key = message_key(raw_id, is_extended);
            let msg_name = msg.name.clone();

            let mut signals: Vec<_> = msg
                .signals
                .iter()
                .map(|sig| {
                    let enum_values = dbc
                        .value_descriptions_for_signal(msg.id, &sig.name)
                        .map(|descs| {
                            descs
                                .iter()
                                .map(|d| SignalEnumValue {
                                    value: d.id,
                                    exact_value: (d.id.unsigned_abs() >= 1 << 53).then(|| d.id.to_string()),
                                    description: d.description.clone(),
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    let (multiplexor, mux_value) = match sig.multiplexer_indicator {
                        MultiplexIndicator::Multiplexor => (true, None),
                        MultiplexIndicator::MultiplexedSignal(v) => (false, Some(v)),
                        MultiplexIndicator::MultiplexorAndMultiplexedSignal(v) => (true, Some(v)),
                        MultiplexIndicator::Plain => (false, None),
                    };
                    let float_bits = match dbc.extended_value_type_for_signal(msg.id, &sig.name) {
                        Some(SignalExtendedValueType::IEEEfloat32Bit) => Some(32),
                        Some(SignalExtendedValueType::IEEEdouble64bit) => Some(64),
                        _ => None,
                    };
                    // GenSigStartValue is a raw value (also for float signals,
                    // where "raw" is the IEEE base value) — scale it to physical.
                    let start_value = sig_start_values
                        .get(&(msg.id, sig.name.as_str()))
                        .map(|raw| raw * sig.factor + sig.offset);
                    ParsedSignal {
                        name: sig.name.clone(),
                        message_id: key,
                        message_name: msg_name.clone(),
                        start_bit: sig.start_bit,
                        length: sig.size,
                        little_endian: sig.byte_order == ByteOrder::LittleEndian,
                        signed: sig.value_type == ValueType::Signed,
                        factor: sig.factor,
                        offset: sig.offset,
                        min: numeric_to_f64(sig.min),
                        max: numeric_to_f64(sig.max),
                        unit: sig.unit.clone(),
                        receivers: sig.receivers.iter().filter(|name| *name != "Vector__XXX").cloned().collect(),
                        enum_values,
                        multiplexor,
                        mux_value,
                        mux: Vec::new(),
                        float_bits,
                        start_value,
                        comment: sig_comments.get(&(msg.id, sig.name.as_str())).map(|c| c.to_string()),
                    }
                })
                .collect();

            multiplex::resolve(&msg.name, &mut signals, mappings.remove(&msg.id).unwrap_or_default())?;
            if messages.contains_key(&key) {
                return Err(format!("Duplicate DBC message ID {} ({})", msg.id.raw(), msg.name));
            }
            let transmitter = match &msg.transmitter {
                can_dbc::Transmitter::NodeName(n) => Some(n.clone()),
                can_dbc::Transmitter::VectorXXX => None,
            };

            messages.insert(
                key,
                ParsedMessage {
                    key,
                    id: raw_id,
                    name: msg_name,
                    dlc: msg.size,
                    // A generic Classical default is common in DBCs
                    // containing long J1939 definitions. Only a per-message
                    // assignment can explicitly declare Classical for those.
                    frame_format: explicit_formats.get(&msg.id).copied().unwrap_or_else(|| {
                        default_format.filter(|format| msg.size <= 8 || *format != DbcFrameFormat::Classical)
                    }),
                    is_extended,
                    signals,
                    transmitter,
                    additional_transmitters: Vec::new(),
                    // Cycle time 0 means "not cyclic" per convention — treat as absent.
                    cycle_time_ms: msg_cycle_times
                        .get(&msg.id)
                        .filter(|&&v| v > 0.0)
                        .map(|&v| v.round() as u32),
                    comment: msg_comments.get(&msg.id).map(|c| c.to_string()),
                },
            );
        }

        if let Some((id, entries)) = mappings.into_iter().next() {
            return Err(format!("SG_MUL_VAL_ {}: unknown message ID {}", entries[0].signal_name, id.raw()));
        }

        for senders in &dbc.message_transmitters {
            let key = match senders.message_id {
                MessageId::Standard(id) => u32::from(id),
                MessageId::Extended(id) => message_key(id, true),
            };
            let Some(msg) = messages.get_mut(&key) else { continue };
            for sender in &senders.transmitter {
                let can_dbc::Transmitter::NodeName(node) = sender else { continue };
                if msg.transmitter.as_ref() != Some(node) && !msg.additional_transmitters.contains(node) {
                    msg.additional_transmitters.push(node.clone());
                }
            }
        }

        self.pgn_index.clear();
        for msg in messages.values().filter(|m| m.is_extended && m.wire_format() != Some(FrameFormat::Fd)) {
            let j = crate::j1939::decode_id(msg.id);
            self.pgn_index.entry((j.pgn << 8) | u32::from(j.sa)).or_default().push(msg.key);
        }
        self.messages = messages;
        self.nodes = dbc.nodes.iter().map(|n| n.0.clone()).collect();
        self.source_digest = Sha256::digest(text.as_bytes()).into();
        self.metadata = metadata::Metadata::new(dbc, text);
        self.revision = NEXT_REVISION.fetch_add(1, Ordering::Relaxed);

        Ok(())
    }

    /// Decode a raw frame against the matching message, if one exists.
    pub fn decode_frame(&self, frame: &CanFrame) -> Option<DecodedCanMessage> {
        self.messages.get(&message_key(frame.can_id, frame.is_extended)).and_then(|msg| msg.decode_frame(frame).ok())
    }

    /// Decode a frame on a J1939 channel. Single frames prefer the full ID.
    /// For reassembled payloads, match by (PGN, source address) and prefer a
    /// layout that fits the payload length. Return the matched DBC key for
    /// signal history lookups.
    pub fn decode_frame_j1939(&self, frame: &CanFrame, reassembled: bool) -> Option<(DecodedCanMessage, u32)> {
        let exact_key = message_key(frame.can_id, frame.is_extended);
        let exact = self.messages.get(&exact_key).filter(|msg| msg.matches_payload(frame, reassembled));
        let match_pgn = frame.is_extended && frame.metadata.format == FrameFormat::Classical;
        if let Some(msg) = exact.filter(|_| !reassembled || !match_pgn) {
            return Some((msg.decode_data(&frame.data), msg.key));
        }
        if !match_pgn {
            return None;
        }
        let j = crate::j1939::decode_id(frame.can_id);
        let key = (j.pgn << 8) | u32::from(j.sa);
        let len = frame.data.len() as u64;
        let msg = self.pgn_index.get(&key).into_iter().flatten()
            .filter_map(|id| self.messages.get(id))
            .filter(|msg| msg.matches_payload(frame, reassembled))
            // Prefer a fitting layout and the closest length. Use the full ID to break ties.
            .min_by_key(|msg| (msg.dlc > len, msg.dlc.abs_diff(len), msg.key != exact_key, msg.key))
            .or(exact)?;
        Some((msg.decode_data(&frame.data), msg.key))
    }

}

fn integer_raw(sig: &ParsedSignal, value: f64) -> u64 {
    if sig.factor == 0.0 {
        0
    } else if sig.signed {
        ((value - sig.offset) / sig.factor).round() as i64 as u64
    } else {
        ((value - sig.offset) / sig.factor).round() as u64
    }
}

/// Sign-extend a raw bit pattern into a signed integer for signed signals. DBC
/// VAL_ tables map the signal's (signed) raw value, so this is the value enum
/// lookups must compare against.
fn raw_signed(raw: u64, length: u64, signed: bool) -> i64 {
    if signed && length > 0 && length < 64 {
        let msb_mask = 1u64 << (length - 1);
        if raw & msb_mask != 0 {
            return (raw | !((1u64 << length) - 1)) as i64;
        }
    }
    raw as i64
}

fn apply_scaling(raw: u64, length: u64, signed: bool, factor: f64, offset: f64) -> f64 {
    let physical = if signed {
        raw_signed(raw, length, true) as f64
    } else {
        raw as f64
    };
    physical * factor + offset
}

fn extract_bits(data: &[u8], start_bit: u64, length: u64, little_endian: bool) -> u64 {
    let mut raw = 0u64;
    if little_endian {
        for i in 0..length {
            let bit_pos = start_bit + i;
            let byte_idx = (bit_pos / 8) as usize;
            let bit_in_byte = (bit_pos % 8) as u32;
            if byte_idx < data.len() {
                raw |= (((data[byte_idx] >> bit_in_byte) & 1) as u64) << i;
            }
        }
    } else {
        // Motorola/Big-endian: start_bit is MSB in DBC bit numbering
        let mut bit_pos = start_bit;
        for i in 0..length {
            let byte_idx = (bit_pos / 8) as usize;
            let bit_in_byte = (bit_pos % 8) as u32;
            if byte_idx < data.len() {
                raw |= (((data[byte_idx] >> bit_in_byte) & 1) as u64) << (length - 1 - i);
            }
            if bit_pos % 8 == 0 {
                bit_pos = bit_pos.saturating_add(15);
            } else {
                bit_pos -= 1;
            }
        }
    }
    raw
}

/// Write the low `length` bits of `raw` into the buffer at the signal's bit
/// position. Also used by the sim generator to stamp counters/checksums into an
/// already-encoded frame.
pub(crate) fn pack_bits(data: &mut [u8], raw: u64, start_bit: u64, length: u64, little_endian: bool) {
    if little_endian {
        for i in 0..length {
            let bit_pos = start_bit + i;
            let byte_idx = (bit_pos / 8) as usize;
            let bit_in_byte = (bit_pos % 8) as u32;
            if byte_idx < data.len() {
                if (raw >> i) & 1 == 1 {
                    data[byte_idx] |= 1 << bit_in_byte;
                } else {
                    data[byte_idx] &= !(1u8 << bit_in_byte);
                }
            }
        }
    } else {
        let mut bit_pos = start_bit;
        for i in 0..length {
            let byte_idx = (bit_pos / 8) as usize;
            let bit_in_byte = (bit_pos % 8) as u32;
            if byte_idx < data.len() {
                if (raw >> (length - 1 - i)) & 1 == 1 {
                    data[byte_idx] |= 1 << bit_in_byte;
                } else {
                    data[byte_idx] &= !(1u8 << bit_in_byte);
                }
            }
            if bit_pos % 8 == 0 {
                bit_pos = bit_pos.saturating_add(15);
            } else {
                bit_pos -= 1;
            }
        }
    }
}

/// Resolve the frame format from an enum label or index.
fn dbc_frame_format(value: &AttributeValue, variants: Option<&[String]>) -> Option<DbcFrameFormat> {
    let label: &str = match value {
        AttributeValue::String(value) => {
            let value = value.trim();
            match value.parse::<usize>() {
                Ok(index) => variants?.get(index)?,
                Err(_) => value,
            }
        }
        AttributeValue::Uint(index) => variants?.get(usize::try_from(*index).ok()?)?,
        AttributeValue::Int(index) => variants?.get(usize::try_from(*index).ok()?)?,
        _ => return None,
    };
    match label.to_ascii_lowercase().as_str() {
        "standardcan_fd" | "extendedcan_fd" | "standardcanfd" | "extendedcanfd" => Some(DbcFrameFormat::Fd),
        "standardcan" | "extendedcan" => Some(DbcFrameFormat::Classical),
        "j1939pg" | "j1939" => Some(DbcFrameFormat::J1939),
        _ => None,
    }
}

/// Numeric view of a `BA_` attribute, including quoted values.
fn attribute_to_f64(v: &AttributeValue) -> Option<f64> {
    match v {
        AttributeValue::Uint(n) => Some(*n as f64),
        AttributeValue::Int(n) => Some(*n as f64),
        AttributeValue::Double(n) => Some(*n),
        AttributeValue::String(s) => s.trim().parse().ok(),
    }
}

fn numeric_to_f64(v: NumericValue) -> f64 {
    match v {
        NumericValue::Uint(n) => n as f64,
        NumericValue::Int(n) => n as f64,
        NumericValue::Double(n) => n,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn integer_dbc(length: u64, start: u64, order: u8, sign: char, dlc: u64) -> Result<ParsedDbc, String> {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("integer.dbc");
        std::fs::write(&path, format!(
            "VERSION \"\"\n\nNS_ :\n\nBS_:\n\nBU_:\n\nBO_ 512 Integer: {dlc} Vector__XXX\n SG_ Value : {start}|{length}@{order}{sign} (1,0) [0|0] \"\" Vector__XXX\n"
        )).unwrap();
        ParsedDbc::new(path.to_str().unwrap())
    }

    #[test]
    fn signed_64_bit_values_decode_without_shift_overflow() {
        for (order, start) in [(1, 0), (0, 7)] {
            let dbc = integer_dbc(64, start, order, '-', 8).unwrap();
            let msg = &dbc.messages[&512];
            for value in [-1i64, i64::MIN, 0, 42] {
                let data = if order == 1 { value.to_le_bytes() } else { value.to_be_bytes() };
                let decoded = msg.decode_data(&data);
                assert_eq!(decoded.signals[0].raw, value);
                assert_eq!(decoded.signals[0].physical, value as f64);
            }
        }
    }

    #[test]
    fn unsigned_64_bit_encoding_preserves_values_above_i64_max() {
        for (order, start) in [(1, 0), (0, 7)] {
            let dbc = integer_dbc(64, start, order, '+', 8).unwrap();
            let msg = &dbc.messages[&512];
            let value = 1u64 << 63;
            let encoded = msg.encode_signals(&[("Value".into(), value as f64)].into());
            let expected = if order == 1 { value.to_le_bytes() } else { value.to_be_bytes() };
            assert_eq!(encoded, expected);
            assert_eq!(msg.decode_data(&encoded).signals[0].physical, value as f64);
        }
    }

    #[test]
    fn vector_independent_signals_do_not_prevent_loading_can_frames() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("independent-signals.dbc");
        std::fs::write(&path, r#"VERSION ""

NS_ :

BS_:

BU_:

BO_ 3221225472 VECTOR__INDEPENDENT_SIG_MSG: 0 Vector__XXX
 SG_ UnassignedValue : 0|8@1+ (1,0) [0|255] "" Vector__XXX

BO_ 512 Status: 8 Vector__XXX
 SG_ Value : 0|8@1+ (1,0) [0|255] "" Vector__XXX
"#).unwrap();

        let dbc = ParsedDbc::new(path.to_str().unwrap()).unwrap();
        assert_eq!(dbc.messages.len(), 1);
        assert_eq!(dbc.messages[&512].decode_data(&[42; 8]).signals[0].raw, 42);
    }

    #[test]
    fn invalid_signal_layouts_are_rejected_before_decoding() {
        for (length, start, order, dlc) in [
            (0, 0, 1, 8), (65, 0, 1, 16), (8, 64, 1, 8),
            (16, 7, 0, 1), (8, u64::MAX, 1, 8), (8, 0, 1, 1786),
        ] {
            assert!(integer_dbc(length, start, order, '+', dlc).is_err());
        }
        assert!(integer_dbc(8, 7, 0, '+', 1).is_ok());
        assert!(integer_dbc(64, 0, 1, '+', 1785).is_ok());
    }

    #[test]
    fn dbc_frame_format_distinguishes_fd_and_j1939_and_rounds_wire_size() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("mixed.dbc");
        std::fs::write(&path, r#"VERSION ""

NS_ :

BS_:

BU_:

BO_ 291 ShortFd: 2 Vector__XXX
 SG_ ShortValue : 8|8@1+ (1,0) [0|255] "" Vector__XXX

BO_ 292 LongFd: 10 Vector__XXX
 SG_ Late : 72|8@1+ (1,0) [0|255] "" Vector__XXX

BO_ 293 Classical: 8 Vector__XXX
 SG_ Early : 0|8@1+ (1,0) [0|255] "" Vector__XXX

BO_ 2364531712 Transport: 10 Vector__XXX
 SG_ Early : 0|8@1+ (1,0) [0|255] "" Vector__XXX
 SG_ Late : 72|8@1+ (1,0) [0|255] "" Vector__XXX

BA_DEF_ BO_ "VFrameFormat" ENUM "StandardCAN","StandardCAN_FD","J1939PG";
BA_DEF_DEF_ "VFrameFormat" "0";
BA_ "VFrameFormat" BO_ 291 "1";
BA_ "VFrameFormat" BO_ 292 1;
BA_ "VFrameFormat" BO_ 2364531712 2;
"#).unwrap();
        let dbc = ParsedDbc::new(path.to_str().unwrap()).unwrap();
        let mut short = CanFrame {
            metadata: Default::default(), can_id: 291, is_extended: false,
            data: vec![0xCA, 0xDB], timestamp_ms: None, error: None,
        };
        assert!(dbc.decode_frame(&short).is_none());
        short.metadata.format = FrameFormat::Fd;
        assert_eq!(dbc.decode_frame(&short).unwrap().signals[0].raw, 0xDB);
        short.data.truncate(1);
        assert!(dbc.decode_frame(&short).is_none());
        short.can_id = 293;
        short.metadata = Default::default();
        assert_eq!(dbc.messages[&293].wire_format(), Some(FrameFormat::Classical));
        assert_eq!(dbc.decode_frame(&short).unwrap().signals[0].raw, 0xCA);
        let long = &dbc.messages[&292];
        assert_eq!(long.transmit_length(FrameFormat::Fd).unwrap(), 12);
        assert!(long.transmit_length(FrameFormat::Classical).is_err());
        let bytes = long.encode_signals(&HashMap::from([("Late".into(), 0xAB as f64)]));
        assert_eq!(bytes[9], 0xAB);
        let id = 2364531712u32 & 0x1FFF_FFFF;
        let transport = &dbc.messages[&id];
        assert!(transport.transmit_length(FrameFormat::Fd).is_err());
        let mut reassembled = CanFrame {
            metadata: Default::default(), can_id: id, is_extended: true,
            data: bytes, timestamp_ms: None, error: None,
        };
        assert_eq!(dbc.decode_frame_j1939(&reassembled, true).unwrap().0.signals[1].raw, 0xAB);
        reassembled.data.truncate(9);
        reassembled.data[0] = 0xCA;
        assert_eq!(dbc.decode_frame_j1939(&reassembled, true).unwrap().0.signals[0].raw, 0xCA);
        reassembled.metadata.format = FrameFormat::Fd;
        assert!(dbc.decode_frame_j1939(&reassembled, false).is_none());
    }

    /// Parse a minimal J1939 DBC (one message, PGN 0xF004, SA 0x00) written to
    /// a temp file, since ParsedDbc only constructs from disk.
    fn j1939_dbc() -> ParsedDbc {
        let directory = tempfile::tempdir().expect("create fixture directory");
        let path = directory.path().join("pgn_sa.dbc");
        // BO_ id: 0x0CF00400 (prio 3, PGN F004, SA 00) with the DBC extended-id
        // flag (bit 31) set.
        let content = format!(
            "VERSION \"\"\n\nNS_ :\n\nBS_:\n\nBU_:\n\nBO_ {} EEC1: 8 Vector__XXX\n SG_ EngSpeed : 24|16@1+ (0.125,0) [0|8031.875] \"rpm\" Vector__XXX\n",
            0x8CF00400u32
        );
        std::fs::write(&path, content).expect("write temp dbc");
        ParsedDbc::new(path.to_str().unwrap()).expect("parse dbc")
    }

    fn frame(can_id: u32) -> CanFrame {
        CanFrame {
            metadata: Default::default(),
            can_id,
            is_extended: true,
            data: vec![0; 8],
            timestamp_ms: None,
            error: None,
        }
    }

    /// Parse a minimal multiplexed DBC: an 8-bit switch, one 16-bit signal per
    /// mux group 0/1 sharing bits 8–23, and a plain signal.
    fn mux_dbc() -> ParsedDbc {
        let directory = tempfile::tempdir().expect("create fixture directory");
        let path = directory.path().join("mux.dbc");
        let content = "VERSION \"\"\n\nNS_ :\n\nBS_:\n\nBU_:\n\nBO_ 512 MuxMsg: 8 Vector__XXX\n \
             SG_ Mode M : 0|8@1+ (1,0) [0|255] \"\" Vector__XXX\n \
             SG_ SigA m0 : 8|16@1+ (1,0) [0|65535] \"\" Vector__XXX\n \
             SG_ SigB m1 : 8|16@1+ (0.5,0) [0|100] \"\" Vector__XXX\n \
             SG_ Always : 24|8@1+ (1,0) [0|255] \"\" Vector__XXX\n";
        std::fs::write(&path, content).expect("write temp dbc");
        ParsedDbc::new(path.to_str().unwrap()).expect("parse dbc")
    }

    #[test]
    fn standard_and_extended_messages_with_same_id_decode_independently() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("collision.dbc");
        std::fs::write(&path, "VERSION \"\"\n\nNS_ :\n\nBS_:\n\nBU_:\n\nBO_ 291 Standard: 8 Vector__XXX\n SG_ Value : 0|8@1+ (1,0) [0|255] \"\" Vector__XXX\n\nBO_ 2147483939 Extended: 8 Vector__XXX\n SG_ Value : 0|8@1+ (2,0) [0|510] \"\" Vector__XXX\n").unwrap();
        let dbc = ParsedDbc::new(path.to_str().unwrap()).unwrap();
        assert_eq!(dbc.messages.len(), 2);
        for (extended, expected_name, expected_value) in [(false, "Standard", 5.0), (true, "Extended", 10.0)] {
            let mut raw = frame(0x123);
            raw.is_extended = extended;
            raw.data[0] = 5;
            let key = message_key(raw.can_id, extended);
            let msg = &dbc.messages[&key];
            assert_eq!(msg.id, 0x123, "the wire ID never includes the identity tag");
            assert_eq!(msg.signals[0].message_id, key);
            let decoded = dbc.decode_frame(&raw).unwrap();
            assert_eq!(decoded.name, expected_name);
            assert_eq!(decoded.signals[0].physical, expected_value);
            assert_eq!(dbc.decode_frame_j1939(&raw, false).unwrap().1, key);
            raw.is_extended = !extended;
            assert!(msg.decode_frame(&raw).is_err(), "opposite frame format must not decode");
        }
    }

    #[test]
    fn extended_flag_comes_from_dbc_bit31_not_id_value() {
        let directory = tempfile::tempdir().expect("create fixture directory");
        let path = directory.path().join("extid.dbc");
        // BO_ 0x80000123: extended-id flag (bit 31) set with a 29-bit id of
        // 0x123 — an id that would pass for standard if inferred from its value.
        let content = format!(
            "VERSION \"\"\n\nNS_ :\n\nBS_:\n\nBU_:\n\nBO_ {} ExtLow: 8 Vector__XXX\n \
             SG_ A : 0|8@1+ (1,0) [0|255] \"\" Vector__XXX\n\nBO_ 768 Std: 8 Vector__XXX\n \
             SG_ B : 0|8@1+ (1,0) [0|255] \"\" Vector__XXX\n",
            0x8000_0123u32
        );
        std::fs::write(&path, content).expect("write temp dbc");
        let dbc = ParsedDbc::new(path.to_str().unwrap()).expect("parse dbc");
        let ext = dbc.messages.get(&message_key(0x123, true)).expect("extended message keyed by its format and id");
        assert!(ext.is_extended, "29-bit message with id ≤ 0x7FF must keep the extended flag");
        assert!(!dbc.messages.get(&768).expect("standard message").is_extended);
    }

    /// One float32 signal (factor 2, offset 10) and one double64 signal in
    /// separate messages, declared via SIG_VALTYPE_.
    fn float_dbc() -> ParsedDbc {
        let directory = tempfile::tempdir().expect("create fixture directory");
        let path = directory.path().join("float.dbc");
        let content = "VERSION \"\"\n\nNS_ :\n\nBS_:\n\nBU_:\n\nBO_ 512 FMsg: 8 Vector__XXX\n \
             SG_ F32 : 0|32@1- (2,10) [0|0] \"V\" Vector__XXX\n\nBO_ 513 DMsg: 8 Vector__XXX\n \
             SG_ F64 : 0|64@1- (1,0) [0|0] \"\" Vector__XXX\n\n\
             SIG_VALTYPE_ 512 F32 : 1;\nSIG_VALTYPE_ 513 F64 : 2;\n";
        std::fs::write(&path, content).expect("write temp dbc");
        ParsedDbc::new(path.to_str().unwrap()).expect("parse dbc")
    }

    #[test]
    fn float_signals_decode_as_ieee_not_integer() {
        let dbc = float_dbc();

        // f32 1.5 = 0x3FC00000, little-endian bytes [00 00 C0 3F].
        // physical = 1.5 × 2 + 10 = 13. Integer decode of the same bytes would
        // give 0x3FC00000 × 2 + 10 — wildly wrong.
        let msg = dbc.messages.get(&512).expect("F32 message");
        assert_eq!(msg.signals[0].float_bits, Some(32));
        let d = msg.decode_data(&[0x00, 0x00, 0xC0, 0x3F, 0, 0, 0, 0]);
        assert_eq!(d.signals[0].physical, 13.0);

        // f64 2.5 = 0x4004000000000000, little-endian bytes.
        let msg = dbc.messages.get(&513).expect("F64 message");
        assert_eq!(msg.signals[0].float_bits, Some(64));
        let d = msg.decode_data(&[0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x40]);
        assert_eq!(d.signals[0].physical, 2.5);
    }

    #[test]
    fn float_signals_encode_roundtrip() {
        let dbc = float_dbc();
        let msg = dbc.messages.get(&512).expect("F32 message");
        let values: HashMap<String, f64> = [("F32".to_string(), 13.0)].into();
        let buf = msg.encode_signals(&values);
        assert_eq!(&buf[..4], &[0x00, 0x00, 0xC0, 0x3F], "13 unscales to f32 1.5");
        assert_eq!(msg.decode_data(&buf).signals[0].physical, 13.0);

        // Fractional physical values must survive without integer quantization.
        let msg = dbc.messages.get(&513).expect("F64 message");
        let values: HashMap<String, f64> = [("F64".to_string(), 0.123456789)].into();
        let buf = msg.encode_signals(&values);
        assert_eq!(msg.decode_data(&buf).signals[0].physical, 0.123456789);
    }

    #[test]
    fn wide_enum_keys_reach_the_inspector_without_rounding() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("wide.dbc");
        std::fs::write(&path, "VERSION \"\"\nNS_ :\nBS_:\nBU_:\n\
            BO_ 1 Counter: 8 Vector__XXX\n SG_ Count : 0|64@1+ (1,0) [0|0] \"\" Vector__XXX\n\
            VAL_ 1 Count 0 \"Reset\" 9007199254740993 \"Limit\";\n").unwrap();
        let db = ParsedDbc::new(path.to_str().unwrap()).unwrap();
        let values = serde_json::to_value(&db.messages[&1].signals[0].enum_values).unwrap();
        assert_eq!(values[0]["value"], 0);
        assert!(values[0].get("exact_value").is_none());
        assert_eq!(values[1]["exact_value"], "9007199254740993");
    }

    #[test]
    fn additional_transmitters_keep_standard_and_extended_messages_separate() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("senders.dbc");
        std::fs::write(&path, "VERSION \"\"\nNS_ :\nBS_:\nBU_: Main Backup Other\n\
            BO_ 1 Standard: 8 Main\nBO_ 2147483649 Extended: 8 Vector__XXX\n\
            BO_TX_BU_ 1 : Main,Backup;\nBO_TX_BU_ 2147483649 : Other;\n").unwrap();
        let db = ParsedDbc::new(path.to_str().unwrap()).unwrap();
        assert_eq!(db.messages[&1].additional_transmitters, ["Backup"]);
        assert_eq!(db.messages[&message_key(1, true)].additional_transmitters, ["Other"]);
    }

    #[test]
    fn attributes_and_comments_are_parsed() {
        let directory = tempfile::tempdir().expect("create fixture directory");
        let path = directory.path().join("attrs.dbc");
        // Temp signal: raw start 70 with (0.5, -40) → physical -5.
        // NoCycle has GenMsgCycleTime 0, which means "not cyclic" → None.
        let content = "VERSION \"\"\n\nNS_ :\n\nBS_:\n\nBU_:\n\nBO_ 512 Status: 8 Vector__XXX\n \
             SG_ Temp : 0|8@1+ (0.5,-40) [-40|87.5] \"degC\" Dash,Logger\n \
             SG_ Plain : 8|8@1+ (1,0) [0|255] \"\" Vector__XXX\n\n\
             BO_ 513 NoCycle: 8 Vector__XXX\n \
             SG_ X : 0|8@1+ (1,0) [0|255] \"\" Vector__XXX\n\n\
             CM_ BO_ 512 \"Periodic status frame\";\n\
             CM_ SG_ 512 Temp \"Coolant temperature\";\n\
             BA_DEF_ BO_ \"GenMsgCycleTime\" INT 0 60000;\n\
             BA_DEF_ SG_ \"GenSigStartValue\" INT 0 255;\n\
             BA_DEF_DEF_ \"GenMsgCycleTime\" 0;\n\
             BA_DEF_DEF_ \"GenSigStartValue\" 0;\n\
             BA_ \"GenMsgCycleTime\" BO_ 512 250;\n\
             BA_ \"GenMsgCycleTime\" BO_ 513 0;\n\
             BA_ \"GenSigStartValue\" SG_ 512 Temp 70;\n";
        std::fs::write(&path, content).expect("write temp dbc");
        let dbc = ParsedDbc::new(path.to_str().unwrap()).expect("parse dbc");

        let msg = dbc.messages.get(&512).expect("Status message");
        assert_eq!(msg.cycle_time_ms, Some(250));
        assert_eq!(msg.comment.as_deref(), Some("Periodic status frame"));
        let temp = &msg.signals[0];
        assert_eq!(temp.receivers, ["Dash", "Logger"]);
        assert_eq!(temp.start_value, Some(-5.0), "raw 70 × 0.5 − 40");
        assert_eq!(temp.comment.as_deref(), Some("Coolant temperature"));
        let plain = &msg.signals[1];
        assert!(plain.receivers.is_empty());
        assert_eq!(plain.start_value, None, "no GenSigStartValue set");
        assert_eq!(plain.comment, None);

        let no_cycle = dbc.messages.get(&513).expect("NoCycle message");
        assert_eq!(no_cycle.cycle_time_ms, None, "cycle time 0 means not cyclic");
        assert_eq!(no_cycle.comment, None);
    }

    #[test]
    fn extended_mux_vectors() {
        let dbc = ParsedDbc::new("../examples/debug/virtual-can.dbc").unwrap();
        let msg = &dbc.messages[&768];
        for mode in [0u8, 1, 2, 3, 4, 7, 8] {
            let selected = matches!(mode, 1..=3 | 7);
            for page in [1u8, 2, 3, 4] {
                let reading = selected && matches!(page, 2 | 3);
                let decoded = msg.decode_data(&[mode, page, 0xAB, 0xCD]);
                let raw: Vec<_> = decoded.signals.iter().map(|s| s.active.then_some(s.raw)).collect();
                assert_eq!(raw, [
                    reading.then_some(0xAB), (!selected).then_some(0xAB), selected.then_some(page.into()),
                    Some(mode.into()), selected.then_some(0xCD),
                ], "mode {mode}, page {page}");
                let bytes = msg.encode_signals(&HashMap::from([
                    ("Mode".into(), f64::from(mode) * 2.0 + 10.0), ("Page".into(), page.into()),
                    ("Reading".into(), 171.0), ("Check".into(), 85.0), ("Status".into(), 205.0),
                ]));
                assert_eq!(bytes, [mode, if selected { page } else { 0 },
                    if reading { 0xAB } else if selected { 0 } else { 0x55 },
                    if selected { 0xCD } else { 0 }]);
            }
        }
    }

    #[test]
    fn extended_mux_switches_are_local_to_the_full_message_id() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("ids.dbc");
        std::fs::write(&path, r#"VERSION ""

NS_ :

BS_:

BU_:

BO_ 512 Standard: 2 Vector__XXX
 SG_ Mode M : 0|8@1+ (1,0) [0|255] "" Vector__XXX
 SG_ Value m1 : 8|8@1+ (1,0) [0|255] "" Vector__XXX

BO_ 2147484160 Extended: 2 Vector__XXX
 SG_ Value m1 : 8|8@1+ (1,0) [0|255] "" Vector__XXX
 SG_ Other M : 0|4@1+ (1,0) [0|15] "" Vector__XXX
 SG_ Mode M : 7|4@0+ (1,0) [0|15] "" Vector__XXX

SG_MUL_VAL_ 2147484160 Value Mode 2-3;
SG_MUL_VAL_ 2147484160 Value Other 1-1;
"#).unwrap();
        let dbc = ParsedDbc::new(path.to_str().unwrap()).unwrap();
        let standard = &dbc.messages[&512];
        let extended = &dbc.messages[&message_key(512, true)];
        for (byte, simple, both) in [(0x01, true, false), (0x21, false, true), (0x30, false, false)] {
            assert_eq!(standard.decode_data(&[byte, 12]).signals[1].active, simple);
            assert_eq!(extended.decode_data(&[byte, 12]).signals[0].active, both);
        }
    }

    #[test]
    fn extended_mux_rejects_lossy_message_ids_and_missing_values() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("bank.dbc");
        let fixture = include_str!("../../examples/debug/virtual-can.dbc");
        for (from, to, expected) in [
            // 66304 aliases 768 when narrowed to u16.
            ("SG_MUL_VAL_ 768 Reading", "SG_MUL_VAL_ 66304 Reading", "66304"),
            ("BO_ 768 Bank", "BO_ 66304 Bank", "66304"),
            ("Enable :", "Enable m :", "Enable"),
        ] {
            std::fs::write(&path, fixture.replace(from, to)).unwrap();
            let result = ParsedDbc::new(path.to_str().unwrap());
            assert!(result.is_err(), "accepted {to}");
            assert!(result.unwrap_err().contains(expected));
        }
        let explicit = fixture.replace("Reading m2", "Reading m")
            .replace("Reading and Check", "SG_MUL_VAL_ 66304 is a comment. Reading and Check");
        std::fs::write(&path, explicit).unwrap();
        let dbc = ParsedDbc::new(path.to_str().unwrap()).unwrap();
        let msg = &dbc.messages[&768];
        assert!(msg.decode_data(&[1, 2, 42, 0]).signals[0].active);
        assert!(!msg.decode_data(&[4, 2, 42, 0]).signals[0].active);
    }

    #[test]
    fn extended_mux_multiple_dependencies_and_diagnostics() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("bank.dbc");
        let fixture = include_str!("../../examples/debug/virtual-can.dbc");
        let parse = |text: String| {
            std::fs::write(&path, text).unwrap();
            ParsedDbc::new(path.to_str().unwrap())
        };
        let dbc = parse(format!("{fixture}\nSG_MUL_VAL_ 768 Reading Mode 3-4;\nSG_MUL_VAL_ 768 Reading Page 6-6;\n")).unwrap();
        let msg = &dbc.messages[&768];
        for (mode, page, active) in [(1, 2, false), (3, 2, true), (3, 6, true), (3, 5, false), (4, 2, false)] {
            assert_eq!(msg.decode_data(&[mode, page, 0xFE, 1]).signals[0].active, active);
        }
        assert!(msg.decode_data(&[]).signals.iter().all(|s| !s.active));
        assert!(!msg.decode_data(&[3, 2]).signals[0].active);
        for (from, to, expected) in [
            ("Reading Page", "Reading Missing", "unknown switch Missing"),
            ("Reading Page", "Reading Check", "Check must be marked"),
            ("Reading Page", "Absent Page", "unknown signal Absent"),
            ("768 Reading", "769 Reading", "unknown message ID 769"),
            ("Page 2-3", "Page 3-2", "range 3-2"),
            ("Mode 1-3", "Mode 1-16", "range 1-16"),
            ("Mode M", "Mode", "Mode must be marked"),
            ("Mode M : 0|4@1+ (2,10)", "Mode M : 0|4@1+ (0,10)", "nonzero factor"),
        ] {
            let err = parse(fixture.replace(from, to)).unwrap_err();
            assert!(err.contains(expected), "{err}");
        }
        let err = parse(format!("{fixture}\nSG_MUL_VAL_ 768 Reading Mode 4-4;\n")).unwrap_err();
        assert!(err.contains("conflicting ranges"), "{err}");
        // Page already depends on Mode. Add the reverse dependency.
        let err = parse(format!("{fixture}\nSG_MUL_VAL_ 768 Mode Page 1-1;\n")).unwrap_err();
        assert!(err.contains("cycle") && err.contains("Bank"), "{err}");
    }

    #[test]
    fn mux_decode_gates_on_switch_value() {
        let dbc = mux_dbc();
        let msg = dbc.messages.get(&512).expect("message");

        // Mode = 0: SigA active, SigB inactive.
        let d = msg.decode_data(&[0x00, 0x34, 0x12, 0x07, 0, 0, 0, 0]);
        let by_idx = &d.signals;
        assert_eq!(by_idx.len(), 4, "one entry per DBC signal, placeholders included");
        assert!(by_idx[0].active && by_idx[0].raw == 0, "switch");
        assert!(by_idx[1].active, "SigA active for Mode=0");
        assert_eq!(by_idx[1].raw, 0x1234);
        assert!(!by_idx[2].active, "SigB inactive for Mode=0");
        assert!(by_idx[2].physical.is_nan());
        assert!(by_idx[3].active && by_idx[3].raw == 7, "plain signal always active");

        // Mode = 1: SigB active with its own scaling, SigA inactive.
        let d = msg.decode_data(&[0x01, 0x14, 0x00, 0x00, 0, 0, 0, 0]);
        assert!(!d.signals[1].active, "SigA inactive for Mode=1");
        assert!(d.signals[2].active, "SigB active for Mode=1");
        assert_eq!(d.signals[2].physical, 10.0, "raw 20 × factor 0.5");
    }

    #[test]
    fn mux_encode_skips_inactive_group() {
        let dbc = mux_dbc();
        let msg = dbc.messages.get(&512).expect("message");
        let values: HashMap<String, f64> = [
            ("Mode".to_string(), 1.0),
            ("SigA".to_string(), 999.0), // inactive — must not reach the buffer
            ("SigB".to_string(), 10.0),  // raw 20
            ("Always".to_string(), 5.0),
        ]
        .into();
        let buf = msg.encode_signals(&values);
        assert_eq!(buf, vec![0x01, 20, 0x00, 5, 0, 0, 0, 0]);
    }

    #[test]
    fn short_j1939_definition_decodes_the_start_of_a_reassembled_payload() {
        let mut dbc = j1939_dbc();
        let message_id = 0x0CF00400;
        let mut assembled = frame(message_id);
        assembled.data.resize(10, 0);
        assembled.data[3] = 0x12;
        let expected = dbc.decode_frame_j1939(&assembled, false).unwrap().0.signals[0].raw;

        for format in [None, Some(DbcFrameFormat::Classical), Some(DbcFrameFormat::J1939)] {
            dbc.messages.get_mut(&message_id).unwrap().frame_format = format;
            for can_id in [message_id, 0x18F00400] {
                assembled.can_id = can_id;
                let (decoded, key) = dbc.decode_frame_j1939(&assembled, true).unwrap();
                assert_eq!(key, message_id);
                assert_eq!(decoded.signals[0].raw, expected);
            }
        }
        dbc.messages.get_mut(&message_id).unwrap().frame_format = Some(DbcFrameFormat::Fd);
        assembled.can_id = message_id;
        assert!(dbc.decode_frame_j1939(&assembled, true).is_none());
    }

    #[test]
    fn j1939_fallback_considers_each_definition_for_a_pgn_and_source() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("variants.dbc");
        let single_id = 0x0CF00400;
        let transport_id = 0x18F00400;
        let content = format!(
            "VERSION \"\"\n\nNS_ :\n\nBS_:\n\nBU_:\n\nBO_ {} Single: 8 Vector__XXX\n\nBO_ {} Transport: 12 Vector__XXX\n",
            single_id | 0x8000_0000u32, transport_id | 0x8000_0000u32
        );
        std::fs::write(&path, content).unwrap();
        let dbc = ParsedDbc::new(path.to_str().unwrap()).unwrap();

        let mut incoming = frame(transport_id);
        let (_, key) = dbc.decode_frame_j1939(&incoming, false).unwrap();
        assert_eq!(key, single_id);

        incoming.data.resize(12, 0);
        for can_id in [single_id, transport_id, 0x1CF00400] {
            incoming.can_id = can_id;
            let (_, key) = dbc.decode_frame_j1939(&incoming, true).unwrap();
            assert_eq!(key, transport_id);
        }
    }

    #[test]
    fn j1939_match_ignores_priority_but_not_source_address() {
        let dbc = j1939_dbc();
        // Same PGN and SA, different priority (6 instead of 3): must match.
        let hit = dbc.decode_frame_j1939(&frame(0x18F00400), false);
        assert!(hit.is_some(), "same PGN+SA with different priority should match");
        assert_eq!(hit.unwrap().0.name, "EEC1");
        // Same PGN from a different source address: must NOT match.
        assert!(
            dbc.decode_frame_j1939(&frame(0x18F00417), false).is_none(),
            "same PGN from another source address must not match"
        );
    }
}
