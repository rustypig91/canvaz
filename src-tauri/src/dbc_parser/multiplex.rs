use super::ParsedSignal;
use can_dbc::{Dbc, ExtendedMultiplex};
use can_dbc_pest::{DbcParser, Parser, Rule};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

type Ranges = Vec<[u64; 2]>;

/// can-dbc narrows unmarked IDs to u16, masks extended IDs and turns a
/// bare `m` into a plain signal. Check the original tokens before resolving
/// dependencies so a malformed definition cannot select the wrong branch.
pub(super) fn validate_source(text: &str, dbc: &Dbc) -> Result<(), String> {
    // Only revisit the grammar for potentially lossy tokens. The grammar
    // distinguishes declarations from quoted comments and the NS_ list.
    let invalid_id = |id: u32| !matches!(id, 0..=0x7ff | 0x8000_0000..=0x9fff_ffff);
    let suspect_id = |tail: &str| {
        let digits = tail.trim_start().split(|c: char| !c.is_ascii_digit()).next()?;
        digits.parse::<u32>().ok()
    };
    let check_ids = !dbc.extended_multiplex.is_empty()
        && ["SG_MUL_VAL_", "BO_"].iter().any(|key| {
            text.split(key).skip(1).filter_map(suspect_id).any(invalid_id)
        });
    if !check_ids && !text.split_ascii_whitespace().any(|s| s == "m" || s.starts_with("m:")) {
        return Ok(());
    }

    let mapped: HashSet<_> = dbc.extended_multiplex.iter()
        .map(|m| (m.message_id.raw(), m.signal_name.as_str()))
        .collect();
    let file = DbcParser::parse(Rule::file, text).map_err(|e| format!("Failed to parse DBC: {e}"))?;
    for item in file.flatten().filter(|p| matches!(p.as_rule(), Rule::message | Rule::sg_mul_val)) {
        let message = item.as_rule() == Rule::message;
        let mut tokens = item.into_inner().flatten();
        let id = tokens.find(|p| p.as_rule() == Rule::message_id)
            .and_then(|p| p.as_str().parse::<u32>().ok())
            .ok_or("Invalid multiplexing message ID")?;
        let name = tokens.next().ok_or("Missing DBC message or signal name")?.as_str();
        if message && name == "VECTOR__INDEPENDENT_SIG_MSG" {
            continue;
        }
        if check_ids && invalid_id(id) {
            return Err(format!("{name}: invalid DBC message ID {id}, use bit 31 for extended IDs"));
        }
        let mut signal = "";
        for token in tokens {
            match token.as_rule() {
                Rule::signal_name => signal = token.as_str(),
                Rule::multiplexer_indicator if token.as_str() == "m" && !mapped.contains(&(id, signal)) => {
                    return Err(format!("{name}.{signal}: missing switch value after m, specify mN or SG_MUL_VAL_"));
                }
                _ => {}
            }
        }
    }
    Ok(())
}

/// All conditions must match. Within one switch any inclusive raw range matches.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MuxCondition {
    pub switch: usize,
    pub ranges: Ranges,
}

impl ParsedSignal {
    pub(super) fn active(&self, mut raw: impl FnMut(usize) -> Option<u64>) -> bool {
        self.mux.iter().all(|gate| {
            raw(gate.switch).is_some_and(|value| {
                let i = gate.ranges.partition_point(|&[_, end]| end < value);
                gate.ranges.get(i).is_some_and(|&[start, _]| start <= value)
            })
        })
    }
}

fn normalize(ranges: &mut Ranges) {
    ranges.sort_unstable();
    let mut count = 0;
    for i in 0..ranges.len() {
        let [lo, hi] = ranges[i];
        if count > 0 && lo <= ranges[count - 1][1] + 1 {
            ranges[count - 1][1] = ranges[count - 1][1].max(hi);
        } else {
            ranges[count] = [lo, hi];
            count += 1;
        }
    }
    ranges.truncate(count);
}

fn intersect(left: &Ranges, right: &Ranges) -> Ranges {
    let mut result = Vec::new();
    let (mut i, mut j) = (0, 0);
    while i < left.len() && j < right.len() {
        let lo = left[i][0].max(right[j][0]);
        let hi = left[i][1].min(right[j][1]);
        if lo <= hi {
            result.push([lo, hi]);
        }
        if left[i][1] < right[j][1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    result
}

/// Compile the graph once at load time. Keep DBC signal order for live events,
/// and include ancestor conditions in the same form for Rust and the webview.
pub(super) fn resolve(
    message: &str,
    signals: &mut [ParsedSignal],
    mappings: Vec<&ExtendedMultiplex>,
) -> Result<(), String> {
    if mappings.is_empty() && signals.iter().all(|s| !s.multiplexor && s.mux_value.is_none()) {
        return Ok(());
    }
    let mut indices = HashMap::new();
    for (i, s) in signals.iter().enumerate() {
        if indices.insert(s.name.as_str(), i).is_some() {
            return Err(format!(
                "{message}: ambiguous multiplexing, duplicate signal {}",
                s.name
            ));
        }
        if s.multiplexor && (s.float_bits.is_some() || s.factor == 0.0) {
            return Err(format!(
                "{message}.{}: a switch must be an integer with nonzero factor",
                s.name
            ));
        }
    }
    let mut direct = vec![BTreeMap::<usize, Ranges>::new(); signals.len()];
    for mapping in mappings {
        let name = &mapping.signal_name;
        let parent = &mapping.multiplexor_signal_name;
        let Some(&child) = indices.get(name.as_str()) else {
            return Err(format!("SG_MUL_VAL_ {message}: unknown signal {name}"));
        };
        let Some(&switch) = indices.get(parent.as_str()) else {
            return Err(format!("SG_MUL_VAL_ {message}.{name}: unknown switch {parent}"));
        };
        if !signals[switch].multiplexor {
            return Err(format!(
                "SG_MUL_VAL_ {message}.{name}: {parent} must be marked M or mNM"
            ));
        }
        let ranges = direct[child].entry(switch).or_default();
        ranges.extend(mapping.mappings.iter().map(|m| [m.min_value, m.max_value]));
    }
    // SG_MUL_VAL_ replaces the mN hint entirely. Only infer a legacy
    // dependency when there is a unique unconditional switch.
    let roots: Vec<_> = signals
        .iter()
        .enumerate()
        .filter(|(i, s)| s.multiplexor && s.mux_value.is_none() && direct[*i].is_empty())
        .map(|(i, _)| i)
        .collect();
    let mut children = vec![Vec::new(); signals.len()];
    let mut pending = Vec::new();
    let mut ready = VecDeque::new();
    for (i, gates) in direct.iter_mut().enumerate() {
        let name = &signals[i].name;
        if gates.is_empty() {
            if let Some(value) = signals[i].mux_value {
                let [switch] = roots.as_slice() else {
                    return Err(format!(
                        "{message}.{name}: missing or ambiguous M switch, specify SG_MUL_VAL_"
                    ));
                };
                gates.insert(*switch, vec![[value, value]]);
            }
        }
        for (&switch, ranges) in gates.iter_mut() {
            let parent = &signals[switch];
            let bits = parent.length - u64::from(parent.signed);
            for &[lo, hi] in ranges.iter() {
                if lo > hi || (bits < 64 && hi >= 1 << bits) || hi >= 1 << 53 {
                    return Err(format!("{message}.{name}: invalid raw range {lo}-{hi} for switch {} (must fit the switch and be below 2^53)", parent.name));
                }
            }
            normalize(ranges);
            children[switch].push(i);
        }
        pending.push(gates.len());
        if gates.is_empty() {
            ready.push_back(i);
        }
    }

    // Kahn's algorithm avoids recursion on malformed or deeply nested files.
    // Bound inherited range expansion even on a highly connected graph.
    let mut budget = 65_536usize;
    let mut rank = vec![0; signals.len()];
    let mut visited = 0;
    while let Some(i) = ready.pop_front() {
        rank[i] = visited;
        visited += 1;
        let mut effective = std::mem::take(&mut direct[i]);
        let parents: Vec<_> = effective.keys().copied().collect();
        for parent in parents {
            for gate in &signals[parent].mux {
                budget = budget
                    .checked_sub(gate.ranges.len())
                    .ok_or_else(|| format!("{message}: too many inherited multiplexing ranges"))?;
                if let Some(ranges) = effective.get_mut(&gate.switch) {
                    *ranges = intersect(ranges, &gate.ranges);
                    if ranges.is_empty() {
                        return Err(format!(
                            "{message}.{}: conflicting ranges for switch {}",
                            signals[i].name, signals[gate.switch].name
                        ));
                    }
                } else {
                    effective.insert(gate.switch, gate.ranges.clone());
                }
            }
        }
        let mut mux: Vec<_> = effective
            .into_iter()
            .map(|(switch, ranges)| MuxCondition { switch, ranges })
            .collect();
        mux.sort_unstable_by_key(|gate| rank[gate.switch]);
        signals[i].mux = mux;
        for &child in &children[i] {
            pending[child] -= 1;
            if pending[child] == 0 {
                ready.push_back(child);
            }
        }
    }
    if let Some(i) = pending.iter().position(|&n| n > 0) {
        return Err(format!(
            "{message}.{}: multiplexing cycle, check SG_MUL_VAL_ switches",
            signals[i].name
        ));
    }
    Ok(())
}
