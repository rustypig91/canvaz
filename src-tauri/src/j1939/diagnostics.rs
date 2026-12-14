use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ReportKind {
    Dm1,
    Dm2,
}

impl ReportKind {
    pub fn from_pgn(pgn: u32) -> Option<Self> {
        match pgn {
            0xFECA => Some(Self::Dm1),
            0xFECB => Some(Self::Dm2),
            _ => None,
        }
    }

    pub fn pgn(self) -> u32 {
        match self {
            Self::Dm1 => 0xFECA,
            Self::Dm2 => 0xFECB,
        }
    }
}

const DM1_FRESHNESS: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
struct Dtc {
    spn: Option<u32>,
    fmi: Option<u8>,
    occurrence_count: Option<u8>,
    raw: [u8; 4],
}

#[derive(Clone, Debug, Serialize)]
pub(super) struct Payload {
    lamps: u8,
    flash: u8,
    dtcs: Vec<Dtc>,
}

pub(super) fn decode(data: &[u8], transported: bool) -> Option<Payload> {
    // The logical record is two lamp bytes followed by whole four-byte DTCs.
    // Classical frames can carry the six-byte record padded to eight bytes.
    let codes = match (transported, data) {
        (false, [_, _, codes @ .., 0xFF, 0xFF]) if data.len() == 8 => codes,
        (false, [_, _, codes @ ..]) if data.len() == 6 => codes,
        (true, [_, _, codes @ ..]) if data.len() > 8 && codes.len() % 4 == 0 => codes,
        _ => return None,
    };
    let mut dtcs = Vec::new();
    let mut seen = BTreeSet::new();
    // Older J1939-73 revisions documented an all-ones empty record. Support
    // it only in the same single-code position as the current zero marker.
    if codes != [0; 4] && codes != [0xFF; 4] {
        for bytes in codes.chunks_exact(4) {
            let raw = <[u8; 4]>::try_from(bytes).ok()?;
            if raw == [0; 4] || raw == [0xFF; 4] {
                return None;
            }
            let [low, middle, high_fmi, cm_oc] = raw;
            let legacy = cm_oc & 0x80 != 0;
            // CM=1 covers three older layouts. Their SPN/FMI cannot be inferred
            // from the flag. Preserve the three code bytes and the CM bit.
            if seen.insert((low, middle, high_fmi, legacy)) {
                let spn = u32::from(low) | u32::from(middle) << 8 | u32::from(high_fmi & 0xE0) << 11;
                let occurrence = cm_oc & 0x7F;
                dtcs.push(Dtc {
                    spn: (!legacy).then_some(spn),
                    fmi: (!legacy).then_some(high_fmi & 0x1F),
                    occurrence_count: (occurrence != 0x7F).then_some(occurrence),
                    raw,
                });
            }
        }
    }
    Some(Payload {
        lamps: data[0],
        flash: data[1],
        dtcs,
    })
}

#[derive(Clone, Serialize)]
pub(crate) struct Report {
    sequence: u64,
    timestamp_ms: u64,
    #[serde(flatten)]
    payload: Payload,
    #[serde(skip)]
    received_at: Instant,
}

impl Report {
    pub(super) fn new(sequence: u64, timestamp_ms: u64, payload: Payload, received_at: Instant) -> Self {
        Self {
            sequence,
            timestamp_ms,
            payload,
            received_at,
        }
    }
}

#[derive(Default)]
pub(super) struct Ecu {
    dm1: Option<Report>,
    dm2: Option<Report>,
}

impl Ecu {
    pub fn set(&mut self, kind: ReportKind, report: Report) {
        *match kind {
            ReportKind::Dm1 => &mut self.dm1,
            ReportKind::Dm2 => &mut self.dm2,
        } = Some(report);
    }
}

#[derive(Serialize)]
pub(crate) struct EcuView {
    source: u8,
    dm1: Option<Report>,
    dm2: Option<Report>,
    stale: bool,
}

pub(super) fn ecu_views(ecus: &BTreeMap<u8, Ecu>, now: Instant) -> impl Iterator<Item = EcuView> + '_ {
    ecus.iter().map(move |(&source, ecu)| EcuView {
        source,
        dm1: ecu.dm1.clone(),
        dm2: ecu.dm2.clone(),
        stale: ecu
            .dm1
            .as_ref()
            .is_some_and(|report| now.saturating_duration_since(report.received_at) >= DM1_FRESHNESS),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_reports_require_the_zero_dtc_marker_and_valid_length() {
        for data in [[0, 0xFF, 0, 0, 0, 0, 0xFF, 0xFF], [0xFF, 0xFF, 0, 0, 0, 0, 0xFF, 0xFF]] {
            assert!(decode(&data, false).unwrap().dtcs.is_empty());
        }
        assert!(decode(&[0, 0xFF], false).is_none());
        assert!(decode(&[0, 0xFF, 0, 0, 0, 0, 0, 0], false).is_none());
        assert!(decode(&[0, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF], false)
            .unwrap()
            .dtcs
            .is_empty());
        assert!(decode(&[0xFF; 10], true).is_none());
        assert!(decode(&[0; 12], true).is_none());
    }

    #[test]
    fn decodes_high_spn_bits_legacy_and_unavailable_occurrence_count() {
        let payload = decode(&[0x44, 0xFF, 0xBC, 0x9A, 0xA0, 0x7F, 1, 2, 3, 0x84], true).unwrap();
        assert_eq!(payload.lamps, 0x44);
        assert_eq!(payload.flash, 0xFF);
        assert_eq!(
            payload.dtcs[0],
            Dtc {
                spn: Some(0x59ABC),
                fmi: Some(0),
                occurrence_count: None,
                raw: [0xBC, 0x9A, 0xA0, 0x7F]
            }
        );
        assert_eq!(
            payload.dtcs[1],
            Dtc {
                spn: None,
                fmi: None,
                occurrence_count: Some(4),
                raw: [1, 2, 3, 0x84]
            }
        );
    }

    #[test]
    fn identical_codes_with_different_occurrence_counts_are_one_fault() {
        assert_eq!(decode(&[0, 0xFF, 1, 0, 2, 4, 1, 0, 2, 99], true).unwrap().dtcs.len(), 1);
    }
}
