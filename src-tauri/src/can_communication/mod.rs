mod socketcand;
#[cfg(all(debug_assertions, not(feature = "demo")))]
mod virtual_can;
#[cfg(all(debug_assertions, not(feature = "demo")))]
pub(crate) use virtual_can::VirtualBackend;
pub use socketcand::SocketcandBackend;
pub(crate) use socketcand::{SocketcandConnect, SOCKETCAND_OPEN_CANCELLED};
#[cfg(feature = "kvaser")]
mod kvaser;
#[cfg(feature = "pcan")]
mod pcan;
// SocketCAN is always compiled in on Linux (the socketcan crate is a
// non-optional target dependency there); the feature only exists to force it
// on elsewhere.
#[cfg(any(feature = "linux-can", target_os = "linux"))]
mod socketcan;

#[cfg(all(test, any(feature = "linux-can", target_os = "linux")))]
pub(crate) fn lock_vcan_test_bus() -> std::sync::MutexGuard<'static, ()> {
    static BUS: Mutex<()> = Mutex::new(());
    BUS.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

use log::{debug, error, info};
use serde::{Deserialize, Serialize};

#[cfg(feature = "kvaser")]
pub use kvaser::KvaserBackend;
#[cfg(feature = "pcan")]
pub use pcan::PcanBackend;
#[cfg(any(feature = "linux-can", target_os = "linux"))]
pub use socketcan::SocketCanBackend;

use std::collections::HashMap;
use std::fmt;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Condvar, Mutex,
};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

// ── Frame ─────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FrameFormat {
    #[default]
    Classical,
    Fd,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct FrameMetadata {
    /// None for host time. A new device clock origin breaks timing intervals
    /// even if the mapped timestamps continue to increase.
    #[serde(skip)]
    pub(crate) device_epoch: Option<u32>,
    pub format: FrameFormat,
    pub brs: bool,
    /// Received error state indicator. TX backends leave this unset.
    pub esi: bool,
    /// Microseconds within timestamp_ms, when the backend provides finer timing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp_sub_ms_us: Option<u16>,
    /// Adapter/server RX timing for signal samples and cycle intervals when
    /// the frame itself is timestamped at the host I/O boundary.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sample_timestamp_ms: Option<u64>,
    /// Fraction of sample_timestamp_ms when Trace uses host time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sample_sub_ms_us: Option<u16>,
}

impl FrameMetadata {
    pub fn fd(brs: bool, esi: bool) -> Self {
        Self { format: FrameFormat::Fd, brs, esi, ..Default::default() }
    }

    pub fn sample_time_us(&self, timestamp_ms: u64) -> u64 {
        let ms = self.sample_timestamp_ms.unwrap_or(timestamp_ms);
        let us = if self.sample_timestamp_ms.is_some() { self.sample_sub_ms_us } else { self.timestamp_sub_ms_us };
        ms.saturating_mul(1000).saturating_add(u64::from(us.unwrap_or(0)))
    }

    fn set_sample_time_us(&mut self, sample: u64) {
        self.sample_timestamp_ms = Some(sample / 1000);
        self.sample_sub_ms_us = Some((sample % 1000) as u16);
    }
}

#[derive(Debug, Clone, Copy, Default, Deserialize)]
pub struct TxFormat {
    pub format: Option<FrameFormat>,
    pub brs: Option<bool>,
}

impl TxFormat {
    pub fn metadata(self, default: FrameFormat) -> FrameMetadata {
        let brs = self.brs.unwrap_or(false);
        match self.format.unwrap_or(default) {
            FrameFormat::Classical => FrameMetadata { brs, ..FrameMetadata::default() },
            FrameFormat::Fd => FrameMetadata::fd(brs, false),
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct ChannelSettings {
    pub mode: FrameFormat,
    pub bitrate: u32,
    pub data_bitrate: Option<u32>,
    pub timing: ChannelTiming,
    pub listen_only: bool,
}

impl ChannelSettings {
    pub fn data_bitrate(self) -> Result<u32, String> {
        let rate = self.data_bitrate.unwrap_or(2_000_000);
        if self.bitrate == 0 || rate < self.bitrate {
            return Err("CAN FD requires positive nominal and data bitrates, with data bitrate at least the nominal bitrate".into());
        }
        Ok(rate)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct ChannelTiming {
    #[serde(default, skip_serializing_if = "PhaseTiming::is_auto")]
    pub nominal: PhaseTiming,
    #[serde(default, skip_serializing_if = "PhaseTiming::is_auto")]
    pub data: PhaseTiming,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calculated: Option<CalculatedTiming>,
}

impl ChannelTiming {
    pub fn is_auto(&self) -> bool {
        self.nominal.is_auto() && self.data.is_auto() && self.calculated.is_none()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
pub struct BitTiming {
    pub bitrate: u32,
    pub brp: u32,
    pub tseg1: u32,
    pub tseg2: u32,
    pub sjw: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
pub struct CalculatedTiming {
    pub clock_hz: u32,
    pub nominal: BitTiming,
    pub data: Option<BitTiming>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct PhaseTiming {
    /// Sample point in thousandths of a bit (875 means 87.5%).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample_point: Option<u16>,
    /// Synchronization jump width in time quanta.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sjw: Option<u32>,
}

impl PhaseTiming {
    pub fn is_auto(&self) -> bool {
        self.sample_point.is_none() && self.sjw.is_none()
    }

    #[cfg(any(feature = "kvaser", feature = "pcan", feature = "linux-can", target_os = "linux"))]
    fn sample_point_matches(self, error: f64) -> bool {
        // A controller can only sample at whole time quanta.
        self.sample_point.is_none() || error <= 50.0
    }

    fn validate(self, phase: &str) -> Result<(), String> {
        if self.sample_point.is_some_and(|point| !(1..=999).contains(&point)) {
            return Err(format!("The {phase} sample point must be between 0.1% and 99.9%"));
        }
        if self.sjw == Some(0) {
            return Err(format!("The {phase} synchronization jump width must be at least one time quantum"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct ChannelCapabilities {
    /// Unknown until the driver configures the controller, when None.
    pub fd: Option<bool>,
    pub external_timing: bool,
    pub fd_limitation: Option<&'static str>,
}

impl ChannelCapabilities {
    pub fn validate(self, settings: ChannelSettings) -> Result<(), String> {
        if self.external_timing && !settings.timing.is_auto() {
            return Err("Bit timing is configured outside Canvaz for this channel".into());
        }
        settings.timing.nominal.validate("nominal")?;
        if settings.mode == FrameFormat::Classical && !settings.timing.data.is_auto() {
            return Err("Data-phase timing requires CAN FD".into());
        }
        if settings.mode == FrameFormat::Fd {
            if self.fd == Some(false) {
                return Err(self.fd_limitation.unwrap_or("This channel does not support ISO CAN FD").into());
            }
            if !self.external_timing {
                settings.data_bitrate()?;
                settings.timing.data.validate("data")?;
            }
        }
        Ok(())
    }
}

#[cfg(feature = "kvaser")]
fn solve_bit_timing(
    clock_hz: u32,
    bitrate: u32,
    limits: TimingLimits,
    timing: PhaseTiming,
    default_sample_point: u16,
) -> Option<(u32, u32, u32, u32)> {
    let (timing, _) = timing_candidates(clock_hz, bitrate, limits, timing, default_sample_point).into_iter().next()?;
    Some((timing.brp, timing.tseg1, timing.tseg2, timing.sjw))
}

#[cfg(any(feature = "kvaser", feature = "pcan", feature = "linux-can", target_os = "linux"))]
struct TimingLimits {
    brp: (u32, u32),
    tseg1: (u32, u32),
    tseg2: (u32, u32),
    brp_inc: u32,
    max_sjw: u32,
    min_prop: u32,
}

#[cfg(any(feature = "kvaser", feature = "pcan"))]
impl TimingLimits {
    fn from_max((brp, tseg1, tseg2, max_sjw): (u32, u32, u32, u32)) -> Self {
        Self { brp: (1, brp), tseg1: (1, tseg1), tseg2: (1, tseg2), brp_inc: 1, max_sjw, min_prop: 0 }
    }
}

#[cfg(any(feature = "kvaser", feature = "pcan", feature = "linux-can", target_os = "linux"))]
type RankedTiming = (BitTiming, f64);

#[cfg(any(feature = "kvaser", feature = "pcan", feature = "linux-can", target_os = "linux"))]
fn timing_candidates(
    clock_hz: u32,
    bitrate: u32,
    limits: TimingLimits,
    timing: PhaseTiming,
    default_sample_point: u16,
) -> Vec<RankedTiming> {
    let min_segment = timing.sjw.unwrap_or(1);
    if bitrate == 0 || clock_hz % bitrate != 0 || limits.brp_inc == 0 || !(1..=limits.max_sjw).contains(&min_segment) {
        return Vec::new();
    }
    let divisor = clock_hz / bitrate;
    let point = u32::from(timing.sample_point.unwrap_or(default_sample_point));
    let mut candidates: Vec<_> = (3..=divisor.min(1 + limits.tseg1.1 + limits.tseg2.1))
        .rev()
        .filter_map(|tq| {
            let brp = divisor / tq;
            let first = ((min_segment + limits.min_prop).max(limits.tseg1.0) + 1).max(tq.saturating_sub(limits.tseg2.1));
            let last = tq.saturating_sub(min_segment.max(limits.tseg2.0)).min(limits.tseg1.1 + 1);
            if !(limits.brp.0..=limits.brp.1).contains(&brp)
                || brp % limits.brp_inc != 0 || divisor % tq != 0 || first > last
            {
                return None;
            }
            let sample = ((tq * point + 500) / 1000).clamp(first, last);
            let tseg1 = sample - 1;
            let tseg2 = tq - sample;
            let error = f64::from((sample * 1000).abs_diff(tq * point)) / f64::from(tq);
            let sjw = timing.sjw.unwrap_or_else(|| (tseg1 - limits.min_prop).min(tseg2).min(limits.max_sjw));
            timing.sample_point_matches(error).then_some((BitTiming { bitrate, brp, tseg1, tseg2, sjw }, error))
        })
        .collect();
    candidates.sort_by(|(_, a), (_, b)| a.total_cmp(b));
    candidates
}

#[cfg(any(feature = "kvaser", feature = "pcan", feature = "linux-can", target_os = "linux"))]
fn rank_timing_options(
    clock_hz: u32,
    nominal: &[RankedTiming],
    data: Option<&[RankedTiming]>,
    shared_prescaler: bool,
) -> Vec<CalculatedTiming> {
    let mut options = Vec::new();
    for &(nominal, nominal_error) in nominal {
        if let Some(data) = data {
            options.extend(data.iter()
                .filter(|(data, _)| !shared_prescaler || data.brp == nominal.brp)
                .take(5)
                .map(|&(data, data_error)| {
                    (CalculatedTiming { clock_hz, nominal, data: Some(data) }, nominal_error + data_error)
                }));
        } else {
            options.push((CalculatedTiming { clock_hz, nominal, data: None }, nominal_error));
        }
    }
    // The candidates for each phase are ordered by sample-point error and then
    // by descending quanta per bit. A stable sort preserves that tie-break.
    options.sort_by(|(_, a), (_, b)| a.total_cmp(b));
    options.into_iter().take(5).map(|(timing, _)| timing).collect()
}

pub const FD_LENGTHS: [usize; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64];

pub fn fd_len_to_dlc(len: usize) -> Option<u8> {
    FD_LENGTHS.iter().position(|&size| size == len).map(|code| code as u8)
}

#[cfg(any(feature = "pcan", test))]
pub fn fd_dlc_to_len(dlc: u8) -> Option<usize> {
    FD_LENGTHS.get(usize::from(dlc)).copied()
}

#[derive(Debug, Clone)]
pub struct CanFrame {
    pub metadata: FrameMetadata,
    pub can_id: u32,
    pub is_extended: bool,
    pub data: Vec<u8>,
    /// Capture timestamp in milliseconds since the Unix epoch. Each channel
    /// uses one time base for both transmitted and received frames.
    /// `None` on frames that have not yet been sent or received.
    pub timestamp_ms: Option<u64>,
    /// `Some(description)` marks a bus error frame rather than a data frame.
    /// `data` then carries the backend's raw error payload (if any) and
    /// `can_id` is 0 — error frames have no meaningful identifier.
    pub error: Option<String>,
}

/// Copy the same origin to both workers when opening a channel. Subsequent
/// wall-clock adjustments cannot move one direction relative to the other.
#[derive(Clone, Copy)]
struct HostClock {
    start: Instant,
    epoch_us: u64,
}

impl HostClock {
    fn new() -> Self {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
        Self { start: Instant::now(), epoch_us: now.as_micros() as u64 }
    }

    fn timestamp_us(self, at: Instant) -> u64 {
        self.epoch_us + at.saturating_duration_since(self.start).as_micros() as u64
    }

    fn stamp(self, frame: &mut CanFrame, at: Instant) {
        frame.set_timestamp_us(self.timestamp_us(at));
    }
}

/// A TX acknowledgement can arrive after an RX frame with a later timestamp.
/// Anchor the device clock once per open and allow signed offsets on both sides.
struct HardwareClock {
    host: HostClock,
    enabled: AtomicBool,
    anchor: Mutex<Option<(u64, u64)>>,
}

impl HardwareClock {
    const CONFIRM_TIMEOUT: Duration = Duration::from_millis(25);

    fn new(enabled: bool) -> Self {
        Self { host: HostClock::new(), enabled: AtomicBool::new(enabled), anchor: Mutex::new(None) }
    }

    fn enabled(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
    }

    // Never resume mid-capture. A late confirmation could match a repeated send.
    fn fallback(&self) -> bool {
        self.enabled.swap(false, Ordering::AcqRel)
    }

    fn map(&self, device_us: u64, at: Instant) -> u64 {
        let (base, local) = *self.anchor.lock().unwrap().get_or_insert_with(|| (device_us, self.host.timestamp_us(at)));
        if device_us >= base { local.saturating_add(device_us - base) } else { local.saturating_sub(base - device_us) }
    }

    fn stamp_rx(&self, frame: &mut CanFrame, device_us: u64, at: Instant) {
        let sample = self.map(device_us, at);
        if self.enabled() {
            frame.set_timestamp_us(sample);
        } else {
            self.host.stamp(frame, at);
            frame.metadata.set_sample_time_us(sample);
        }
        frame.metadata.device_epoch = Some(0);
    }
}

/// PCAN pushes echoes from the RX worker. SocketCAN has a separate queue
/// which can be drained without waiting or consuming a normal RX frame.
trait TxRecords: Send + Sync {
    fn drain(&self, tracker: &TxTracker);
    fn disable(&self);
}

struct TxStamp {
    id: u32,
    deadline: Instant,
    /// Publish the timestamp and device clock origin together.
    timestamp: std::sync::OnceLock<(u64, u32)>,
}

const MAX_TX_CONFIRMATIONS: usize = 512;

struct TxTracker {
    clock: HardwareClock,
    next_id: std::sync::atomic::AtomicU32,
    pending: Mutex<std::collections::VecDeque<(CanFrame, Arc<TxStamp>)>>,
    records: Option<Arc<dyn TxRecords>>,
}

impl TxTracker {
    fn new(enabled: bool, records: Option<Arc<dyn TxRecords>>) -> Arc<Self> {
        Arc::new(Self { clock: HardwareClock::new(enabled), next_id: Default::default(), pending: Mutex::default(), records })
    }

    fn fallback(&self) {
        if self.clock.fallback() {
            self.pending.lock().unwrap().clear();
            if let Some(records) = &self.records { records.disable(); }
            log::debug!("Hardware timing unavailable, using host timestamps until reopen");
        }
    }

    fn register(self: &Arc<Self>, frame: &CanFrame) -> Option<TxConfirmation> {
        let mut pending = self.pending.lock().unwrap();
        // Fallback can clear the queue on the RX worker or dispatcher.
        // Check under the same lock so no new write can outlive that clear.
        if !self.clock.enabled() { return None; }
        if pending.len() >= MAX_TX_CONFIRMATIONS {
            drop(pending);
            self.fallback();
            return None;
        }
        let stamp = Arc::new(TxStamp {
            id: self.next_id.fetch_add(1, Ordering::Relaxed),
            deadline: Instant::now() + TxConfirmation::TIMEOUT,
            timestamp: Default::default(),
        });
        pending.push_back((frame.clone(), stamp.clone()));
        Some(TxConfirmation { tracker: self.clone(), stamp })
    }

    fn confirm(&self, id: Option<u32>, matches: impl Fn(&CanFrame) -> bool, us: u64, at: Instant) {
        self.confirm_with(id, at, matches, || (self.clock.map(us, at), 0));
    }

    // SocketCAN supplies a per-write ID. CANlib and PCAN identify the frame,
    // so consume the oldest matching write once for identical payloads.
    fn confirm_with(&self, id: Option<u32>, at: Instant, matches: impl Fn(&CanFrame) -> bool, timestamp: impl FnOnce() -> (u64, u32)) {
        let mut pending = self.pending.lock().unwrap();
        if !self.clock.enabled() { return; }
        // The dispatcher may not have polled yet. Once the oldest write has
        // expired, an identical echo could belong to a later transmission.
        // SocketCAN records have unique IDs and may already be queued when
        // the dispatcher drains the socket at the deadline.
        if id.is_none() && pending.front().is_some_and(|(_, stamp)| at >= stamp.deadline) {
            drop(pending);
            self.fallback();
            return;
        }
        if let Some(i) = pending.iter().position(|(frame, stamp)| id.is_none_or(|id| id == stamp.id) && matches(frame)) {
            let (_, stamp) = pending.remove(i).unwrap();
            let _ = stamp.timestamp.set(timestamp());
        }
    }
}

#[derive(Clone)]
pub struct TxConfirmation {
    tracker: Arc<TxTracker>,
    stamp: Arc<TxStamp>,
}

// A recording boundary can publish a write before its echo arrives. Keep
// checking its deadline without keeping a closed channel's socket alive.
pub(crate) struct TxTimeout {
    tracker: std::sync::Weak<TxTracker>,
    stamp: std::sync::Weak<TxStamp>,
}

impl TxTimeout {
    pub(crate) fn expire(self) {
        if let (Some(tracker), Some(stamp)) = (self.tracker.upgrade(), self.stamp.upgrade()) {
            TxConfirmation { tracker, stamp }.poll(true);
        }
    }
}

/// History keeps just the stamp. The tracker can own a live driver socket.
#[derive(Clone)]
pub(crate) struct TxReceipt(Arc<TxStamp>);

impl TxReceipt {
    pub(crate) fn confirmed(&self) -> bool { self.0.timestamp.get().is_some() }
}

impl TxConfirmation {
    pub(crate) fn receipt(&self) -> TxReceipt { TxReceipt(self.stamp.clone()) }

    pub(crate) const TIMEOUT: Duration = HardwareClock::CONFIRM_TIMEOUT;

    pub(crate) fn deadline(&self) -> Instant {
        self.stamp.deadline
    }

    #[cfg(test)]
    pub(crate) fn simulated(frame: &CanFrame) -> (Self, impl FnOnce(u64)) {
        let confirmation = TxTracker::new(true, None).register(frame).unwrap();
        let stamp = confirmation.stamp.clone();
        (confirmation, move |us| stamp.timestamp.set((us, 0)).unwrap())
    }

    #[cfg(feature = "pcan")]
    fn cancel(self) {
        self.tracker.pending.lock().unwrap().retain(|(_, stamp)| !Arc::ptr_eq(stamp, &self.stamp));
    }

    pub(crate) fn timeout(&self) -> TxTimeout {
        TxTimeout { tracker: Arc::downgrade(&self.tracker), stamp: Arc::downgrade(&self.stamp) }
    }

    fn poll(&self, expired: bool) -> bool {
        if self.stamp.timestamp.get().is_none() && self.tracker.clock.enabled() {
            if let Some(records) = &self.tracker.records { records.drain(&self.tracker); }
        }
        if self.stamp.timestamp.get().is_some() { return true; }
        if expired { self.tracker.fallback(); }
        !self.tracker.clock.enabled()
    }

    /// Poll only. Unconfirmed writes retain their original write-start stamp
    /// when either direction has to fall back to the host clock.
    pub(crate) fn resolve(&self, frame: &mut CanFrame, expired: bool) -> bool {
        if !self.poll(expired) { return false; }
        if let Some(&(us, epoch)) = self.stamp.timestamp.get() {
            frame.set_timestamp_us(us);
            frame.metadata.device_epoch = Some(epoch);
        }
        true
    }
}

/// Socketcand provides source timestamps on reads but not writes.
/// Preserve RX intervals separately so buffering does not distort plots.
struct ReceiveClock {
    host: HostClock,
    listen_only: bool,
    source_anchor: Option<(u64, u64)>,
}

impl ReceiveClock {
    fn new(host: HostClock, listen_only: bool) -> Self {
        Self { host, listen_only, source_anchor: None }
    }

    fn stamp(&mut self, frame: &mut CanFrame, at: Instant) {
        let source = frame.timestamp_ms.map(|ms| frame.metadata.sample_time_us(ms));
        let host_us = self.host.timestamp_us(at);
        frame.set_timestamp_us(host_us);
        let Some(source) = source else { return };
        let (base, local) = *self.source_anchor.get_or_insert((source, host_us));
        let sample = if source >= base { local.saturating_add(source - base) } else { local.saturating_sub(base - source) };
        if self.listen_only {
            frame.set_timestamp_us(sample);
        } else {
            frame.metadata.set_sample_time_us(sample);
        }
        frame.metadata.device_epoch = Some(0);
    }
}

impl CanFrame {
    fn set_timestamp_us(&mut self, timestamp_us: u64) {
        self.metadata.device_epoch = None;
        self.timestamp_ms = Some(timestamp_us / 1000);
        self.metadata.timestamp_sub_ms_us = Some((timestamp_us % 1000) as u16);
        self.metadata.sample_timestamp_ms = None;
        self.metadata.sample_sub_ms_us = None;
    }

    pub(crate) fn validate_transmit(&self) -> Result<(), String> {
        let max_id = if self.is_extended { 0x1FFF_FFFF } else { 0x7FF };
        if self.can_id > max_id {
            return Err("CAN ID is outside the selected frame format's range".into());
        }
        match self.metadata.format {
            FrameFormat::Classical if self.data.len() > 8 => return Err("CAN payloads cannot exceed 8 bytes".into()),
            FrameFormat::Classical if self.metadata.brs => return Err("Bit rate switch requires CAN FD".into()),
            FrameFormat::Fd if fd_len_to_dlc(self.data.len()).is_none() =>
                return Err("CAN FD payload length must be 0–8, 12, 16, 20, 24, 32, 48, or 64 bytes".into()),
            _ => {}
        }
        if self.metadata.esi {
            return Err("ESI is set by the CAN controller on transmission".into());
        }
        if self.error.is_some() {
            return Err("Error frames cannot be transmitted".into());
        }
        Ok(())
    }
}

fn validate_period(period_ms: u64) -> Result<(), String> {
    if period_ms == 0 || Instant::now().checked_add(Duration::from_millis(period_ms)).is_none() {
        return Err("Transmit period must be positive and fit the system clock".into());
    }
    Ok(())
}

// ── Bus status ────────────────────────────────────────────────────────────────

/// CAN controller fault-confinement state, as reported by the backend.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum BusState {
    Active,
    Warning,
    Passive,
    BusOff,
}

/// Controller health snapshot polled from the backend about once a second.
/// Fields are `None` where the underlying API does not expose the value.
#[derive(Debug, Clone, Copy, Default, Serialize)]
pub struct BusStatus {
    pub bus_state: Option<BusState>,
    /// Transmit error counter (TEC).
    pub tx_err: Option<u32>,
    /// Receive error counter (REC).
    pub rx_err: Option<u32>,
    /// Number of RX overruns.
    pub overrun: Option<u32>,
}

// ── Error ─────────────────────────────────────────────────────────────────────

// Some variants are only constructed by platform-specific backends (e.g.
// PasswordRequired on Linux), so they read as dead on other targets.
#[derive(Debug)]
pub enum CanOpenError {
    #[allow(dead_code)]
    AlreadyOpen(String),
    #[allow(dead_code)]
    ChannelIndexOutOfRange(String),
    #[allow(dead_code)]
    PasswordRequired,
    Other(String),
}

impl fmt::Display for CanOpenError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CanOpenError::AlreadyOpen(s) => write!(f, "channel already open: {s}"),
            CanOpenError::ChannelIndexOutOfRange(s) => write!(f, "{s}"),
            CanOpenError::PasswordRequired => write!(f, "password required"),
            CanOpenError::Other(s) => write!(f, "{s}"),
        }
    }
}

impl From<String> for CanOpenError {
    fn from(s: String) -> Self {
        CanOpenError::Other(s)
    }
}

// ── Backend traits ────────────────────────────────────────────────────────────

pub trait TxHandle: Send + 'static {
    /// Send `frame`, setting `frame.timestamp_ms` to the transmit time in
    /// milliseconds since the Unix epoch. Without a timestamped transmission
    /// acknowledgement, use the start of the successful write.
    fn send(&mut self, frame: &mut CanFrame) -> Result<(), String>;
    /// Transfer the confirmation to capture without waiting for the adapter.
    fn take_confirmation(&mut self) -> Option<TxConfirmation> { None }
    /// Drain already available acknowledgements on a thread-bound TX handle.
    /// Return true while another nonblocking poll is needed between sends.
    fn poll_confirmations(&mut self) -> bool { false }
    fn close(&mut self);
}

pub trait RxHandle: Send + 'static {
    /// False if the driver failed to suppress indistinguishable local echoes.
    fn response_safe(&self) -> bool { true }
    /// Block for at most `timeout_ms` milliseconds. Return `None` on timeout.
    fn receive(&mut self, timeout_ms: u64) -> Result<Option<CanFrame>, String>;
    /// Return the local monotonic receive time, preserving it across backend buffering.
    fn receive_timed(&mut self, timeout_ms: u64) -> Result<Option<(CanFrame, Instant)>, String> {
        Ok(self.receive(timeout_ms)?.map(|frame| (frame, Instant::now())))
    }
    /// Oldest receive time among complete messages already buffered by the backend.
    fn buffered_receive_at(&self) -> Option<Instant> {
        None
    }
    /// Controller status (error counters, bus state), polled ~1/s by the RX
    /// loop. Default: not supported by this backend.
    fn poll_status(&mut self) -> Option<BusStatus> {
        None
    }
    fn close(&mut self);
}

type OpenWorker<H> = Box<dyn FnOnce() -> Result<Box<H>, CanOpenError> + Send>;
type WorkerOpeners = (OpenWorker<dyn TxHandle>, OpenWorker<dyn RxHandle>);

// Keep the handle on this worker from open through drop. The second channel
// gates I/O until both opens and the manager's on_open callback have succeeded.
fn open_worker<H: ?Sized + 'static>(
    open: OpenWorker<H>,
    run: impl FnOnce(Box<H>, LiveChannel) + Send + 'static,
) -> Result<(JoinHandle<()>, std::sync::mpsc::Sender<LiveChannel>), CanOpenError> {
    let (ready, result) = std::sync::mpsc::channel();
    let (start, gate) = std::sync::mpsc::channel();
    let thread = std::thread::spawn(move || match open() {
        Ok(handle) => {
            if ready.send(Ok(())).is_ok() {
                if let Ok(live) = gate.recv() { run(handle, live); }
            }
        }
        Err(error) => { let _ = ready.send(Err(error)); }
    });
    result.recv().map_err(|_| "CAN worker exited during initialization")??;
    Ok((thread, start))
}

pub trait CanBackend: Send + 'static {
    /// Drivers with thread-affine handles open TX first (initialization access)
    /// and then RX on their respective I/O workers.
    fn worker_openers(&self, _index: u8, _settings: ChannelSettings) -> Option<WorkerOpeners> { None }
    fn register_channel(&mut self, _name: &str) -> Result<(), String> { Ok(()) }
    fn unregister_channel(&mut self, _index: u8) {}
    fn replace_registrations(&mut self, _removed: &[u8], _names: &[&str]) -> Result<(), String> { Ok(()) }
    fn list_channels(&self) -> Vec<(u8, String)>;
    fn capabilities(&self, _index: u8) -> ChannelCapabilities {
        ChannelCapabilities { fd: None, external_timing: false, fd_limitation: None }
    }
    fn timing_options(&self, _index: u8, _settings: ChannelSettings) -> Result<Vec<CalculatedTiming>, String> {
        Err("Calculated timing is unavailable for this interface".into())
    }
    fn channel_index(&self, name: &str) -> Option<u8> {
        self.list_channels().into_iter().find_map(|(index, channel)| (channel == name).then_some(index))
    }
    /// `listen_only`: open the channel silent (no ACKs, no error flags injected)
    /// so the tool cannot disturb the bus. Backends with external timing and
    /// controller configuration enforce receive-only at the application layer.
    fn open_channel(
        &mut self,
        index: u8,
        settings: ChannelSettings,
        _admin_password: Option<&str>,
    ) -> Result<(Box<dyn TxHandle>, Box<dyn RxHandle>), CanOpenError> {
        let (tx, rx) = self.worker_openers(index, settings).ok_or("Backend has no channel opener")?;
        Ok((tx()?, rx()?))
    }
    /// Reset and re-enumerate hardware. Call only after all channels are closed.
    /// Default is a no-op; backends that support hot-plug override this.
    fn reinitialize(&self) {}
}

// Allow backends that return String errors to use ? directly.
impl From<&str> for CanOpenError {
    fn from(s: &str) -> Self {
        CanOpenError::Other(s.to_owned())
    }
}

// ── Send queue ────────────────────────────────────────────────────────────────

static NEXT_HANDLE: AtomicU64 = AtomicU64::new(1);
static NEXT_INSTANCE: AtomicU64 = AtomicU64::new(1);

/// Produces the data bytes for one transmission of a periodic entry. Runs on
/// the TX thread right before each send, so time-varying payloads (signal
/// generators, counters, checksums) stay jitter-free even when the UI is busy.
pub type FrameDataSource = Box<dyn FnMut() -> Vec<u8> + Send>;

use crate::can_manager::response_rules::Ticket;

enum SendEntry {
    Response(Ticket),
    OneShot(CanFrame, Option<Arc<DiagnosticTx>>),
    Periodic {
        handle: u64,
        frame: CanFrame,
        period_ms: u64,
        next: Instant,
        /// When set, called per tick to regenerate `frame.data`; `None` sends
        /// the static `frame.data` unchanged.
        source: Option<FrameDataSource>,
    },
}

pub struct FrameUpdate {
    pub data: Vec<u8>,
    pub can_id: Option<u32>,
    pub is_extended: Option<bool>,
    pub tx: TxFormat,
}

impl FrameUpdate {
    fn apply(self, previous: &CanFrame) -> CanFrame {
        let format = self.tx.format.unwrap_or(previous.metadata.format);
        let brs = self.tx.brs.unwrap_or(format == FrameFormat::Fd && previous.metadata.brs);
        CanFrame {
            can_id: self.can_id.unwrap_or(previous.can_id),
            is_extended: self.is_extended.unwrap_or(previous.is_extended),
            metadata: FrameMetadata { format, brs, ..Default::default() },
            data: self.data,
            timestamp_ms: None,
            error: None,
        }
    }
}

type SendQueue = Arc<(Mutex<Vec<SendEntry>>, Condvar)>;

#[derive(Clone, Copy)]
pub(crate) struct FrameBoundary {
    pub instance: u64,
    pub at: Instant,
    pub diagnostic: Option<u64>,
    pub send_started: Option<Instant>,
}

#[derive(Clone, Default)]
pub(crate) struct DiagnosticTxState {
    pub started: Option<Instant>,
    pub completed: Option<(Instant, Result<(), String>)>,
    pub recorded: bool,
    cancelled: bool,
}

pub(crate) struct DiagnosticTx {
    pub transaction: u64,
    pub instance: u64,
    pub deadline: Instant,
    state: Mutex<DiagnosticTxState>,
}

impl DiagnosticTx {
    pub fn new(transaction: u64, instance: u64, deadline: Instant) -> Self {
        Self { transaction, instance, deadline, state: Mutex::default() }
    }

    pub fn state(&self) -> DiagnosticTxState {
        self.state.lock().unwrap().clone()
    }

    pub fn cancel(&self) {
        self.state.lock().unwrap().cancelled = true;
    }

    pub fn mark_recorded(&self) {
        self.state.lock().unwrap().recorded = true;
    }

    pub(super) fn begin(&self, now: Instant) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.cancelled || state.started.is_some() || now >= self.deadline {
            return false;
        }
        state.started = Some(now);
        true
    }

    pub(super) fn complete(&self, now: Instant, result: Result<(), String>) {
        self.state.lock().unwrap().completed = Some((now, result));
    }
}

#[derive(Clone)]
pub(crate) struct LiveChannel {
    pub instance: u64,
    pub settings: ChannelSettings,
    queue: SendQueue,
    stop: Arc<AtomicBool>,
    response_safe: Arc<AtomicBool>,
    pending_rx: Arc<Mutex<Option<Instant>>>,
    diagnostic_in_driver: Arc<Mutex<Option<Arc<DiagnosticTx>>>>,
}

impl LiveChannel {
    pub(crate) fn new(settings: ChannelSettings) -> Self {
        Self {
            instance: NEXT_INSTANCE.fetch_add(1, Ordering::Relaxed),
            settings,
            queue: Arc::new((Mutex::new(Vec::new()), Condvar::new())),
            stop: Arc::new(AtomicBool::new(false)),
            response_safe: Arc::new(AtomicBool::new(true)),
            pending_rx: Arc::new(Mutex::new(None)),
            diagnostic_in_driver: Arc::new(Mutex::new(None)),
        }
    }

    pub(crate) fn running(&self) -> bool {
        !self.stop.load(Ordering::Acquire)
    }

    pub(crate) fn response_safe(&self) -> bool {
        self.response_safe.load(Ordering::Acquire) && self.running()
    }

    pub(crate) fn enqueue_response(&self, ticket: Ticket) {
        let (lock, wake) = &*self.queue;
        let mut queue = lock.lock().unwrap();
        // Cancelled deadlines must not accumulate across rapid rearming.
        queue.retain(|entry| !matches!(entry, SendEntry::Response(t) if t.cancelled()));
        if !ticket.cancelled() && !self.stop.load(Ordering::Acquire) {
            queue.push(SendEntry::Response(ticket));
            wake.notify_one();
        }
    }

    pub fn pending_rx(&self) -> Option<Instant> {
        *self.pending_rx.lock().unwrap()
    }

    pub fn diagnostic_in_driver(&self) -> Option<Arc<DiagnosticTx>> {
        self.diagnostic_in_driver.lock().unwrap().clone()
    }

    pub(crate) fn begin_diagnostic(&self, ticket: &Arc<DiagnosticTx>) -> Option<Instant> {
        let mut in_driver = self.diagnostic_in_driver.lock().unwrap();
        let started = Instant::now();
        if !ticket.begin(started) {
            return None;
        }
        *in_driver = Some(ticket.clone());
        Some(started)
    }

    pub(crate) fn end_diagnostic(&self) {
        *self.diagnostic_in_driver.lock().unwrap() = None;
    }

    pub fn enqueue_diagnostic(&self, frame: CanFrame, ticket: Arc<DiagnosticTx>) -> Result<(), String> {
        if ticket.instance != self.instance {
            return Err("Diagnostic send belongs to a previous channel instance".into());
        }
        self.enqueue_once(frame, Some(ticket))
    }

    fn enqueue_once(&self, frame: CanFrame, ticket: Option<Arc<DiagnosticTx>>) -> Result<(), String> {
        validate_channel_frame(self.settings, frame.metadata)?;
        frame.validate_transmit()?;
        let (lock, cvar) = &*self.queue;
        let mut queue = lock.lock().map_err(|_| "Queue lock poisoned".to_string())?;
        if self.stop.load(Ordering::Acquire) {
            return Err("Channel is closed".into());
        }
        queue.push(SendEntry::OneShot(frame, ticket));
        cvar.notify_one();
        Ok(())
    }
}

// ── Per-channel open state ────────────────────────────────────────────────────

struct OpenChannel {
    live: LiveChannel,
    rx_thread: JoinHandle<()>,
    tx_thread: JoinHandle<()>,
}

// ── Can ───────────────────────────────────────────────────────────────────────

pub struct Can {
    backend: Box<dyn CanBackend>,
    channels: HashMap<u8, OpenChannel>,
    on_rx: FrameCallback,
    on_tx: TxCallback,
    /// Called with (channel, error, fatal). `fatal = true` means the RX loop
    /// died and the channel no longer receives; `fatal = false` is a TX send
    /// failure on an otherwise live channel.
    on_error: ErrorCallback,
    /// Called ~1/s with the controller status on backends that support it.
    on_status: Arc<dyn Fn(u8, BusStatus) + Send + Sync + 'static>,
    on_open: Box<dyn Fn(u8, LiveChannel) + Send + 'static>,
    admin_password: Option<String>,
}

impl Can {
    pub fn new(
        backend: impl CanBackend,
        on_rx: impl Fn(u8, CanFrame, FrameBoundary) + Send + Sync + 'static,
        on_tx: impl Fn(u8, CanFrame, FrameBoundary, Option<TxConfirmation>) + Send + Sync + 'static,
        on_error: impl Fn(u8, String, bool, u64) + Send + Sync + 'static,
        on_status: impl Fn(u8, BusStatus) + Send + Sync + 'static,
        on_open: impl Fn(u8, LiveChannel) + Send + 'static,
    ) -> Self {
        Self {
            backend: Box::new(backend),
            channels: HashMap::new(),
            on_rx: Arc::new(on_rx),
            on_tx: Arc::new(on_tx),
            on_error: Arc::new(on_error),
            on_status: Arc::new(on_status),
            on_open: Box::new(on_open),
            admin_password: None,
        }
    }

    pub fn register_channel(&mut self, name: &str) -> Result<(), String> {
        self.backend.register_channel(name)
    }

    pub fn unregister_channel(&mut self, index: u8) {
        self.backend.unregister_channel(index);
    }

    pub fn replace_registrations(&mut self, removed: &[u8], names: &[&str]) -> Result<(), String> {
        self.backend.replace_registrations(removed, names)
    }

    pub fn channel_index(&self, name: &str) -> Option<u8> {
        self.backend.channel_index(name)
    }

    pub fn list_channels(&self) -> Vec<(u8, String)> {
        self.backend.list_channels()
    }

    pub fn capabilities(&self, index: u8) -> ChannelCapabilities {
        self.backend.capabilities(index)
    }

    pub fn timing_options(&self, index: u8, settings: ChannelSettings) -> Result<Vec<CalculatedTiming>, String> {
        self.capabilities(index).validate(settings)?;
        self.backend.timing_options(index, settings)
    }

    pub fn reinitialize(&self) {
        self.backend.reinitialize();
    }

    pub(crate) fn ensure_closed(&self, channel: u8) -> Result<(), CanOpenError> {
        if self.is_open(channel) {
            return Err(CanOpenError::AlreadyOpen(format!("Channel {channel} is already open")));
        }
        Ok(())
    }

    pub fn open(&mut self, channel: u8, settings: ChannelSettings, admin_password: Option<&str>) -> Result<u64, CanOpenError> {
        self.ensure_closed(channel)?;
        self.capabilities(channel).validate(settings)?;
        if let Some(selected) = settings.timing.calculated {
            if !self.backend.timing_options(channel, settings)?.contains(&selected) {
                return Err("The calculated timing no longer matches this interface or bitrate. Choose a new option.".into());
            }
        }

        if self.admin_password.is_none() && admin_password.is_some() {
            self.admin_password = Some(admin_password.unwrap().to_string());
        }

        if let Some((tx, rx)) = self.backend.worker_openers(channel, settings) {
            return self.start_workers(channel, settings, tx, rx);
        }
        let (tx_handle, rx_handle) = self.backend.open_channel(channel, settings, self.admin_password.as_deref())?;
        self.start_channel(channel, settings, tx_handle, rx_handle)
    }

    pub(crate) fn start_channel(&mut self, channel: u8, settings: ChannelSettings, tx: Box<dyn TxHandle>, rx: Box<dyn RxHandle>) -> Result<u64, CanOpenError> {
        self.start_workers(channel, settings, Box::new(move || Ok(tx)), Box::new(move || Ok(rx)))
    }

    fn start_workers(&mut self, channel: u8, settings: ChannelSettings, tx: OpenWorker<dyn TxHandle>, rx: OpenWorker<dyn RxHandle>) -> Result<u64, CanOpenError> {
        debug_assert!(!self.is_open(channel));
        let on_tx = self.on_tx.clone();
        let on_error = self.on_error.clone();
        let (tx_thread, start_tx) = open_worker(tx, move |tx, live| tx_loop(tx, live, channel, on_tx, on_error))?;
        let on_rx = self.on_rx.clone();
        let on_error = self.on_error.clone();
        let on_status = self.on_status.clone();
        let live = LiveChannel::new(settings);
        // Check the thread-bound RX handle before on_open publishes the channel.
        let safe = live.response_safe.clone();
        let open_rx: OpenWorker<dyn RxHandle> = Box::new(move || {
            let handle = rx()?;
            safe.store(handle.response_safe(), Ordering::Release);
            Ok(handle)
        });
        let (rx_thread, start_rx) = match open_worker(open_rx, move |rx, live| rx_loop(rx, live, channel, on_rx, on_error, on_status)) {
            Ok(worker) => worker,
            Err(error) => {
                drop(start_tx);
                let _ = tx_thread.join();
                return Err(error);
            }
        };
        // Establish the capture clock before either worker can publish frames.
        let started_ms = std::time::UNIX_EPOCH.elapsed().unwrap_or_default().as_millis() as u64;
        (self.on_open)(channel, live.clone());
        start_rx.send(live.clone()).map_err(|_| "RX worker exited before start")?;
        start_tx.send(live.clone()).map_err(|_| "TX worker exited before start")?;
        self.channels.insert(channel, OpenChannel { live, rx_thread, tx_thread });
        Ok(started_ms)
    }

    pub fn close(&mut self, channel: u8) -> Result<(), String> {
        let state = self.channels.remove(&channel).ok_or_else(|| {
            error!("Attempted to close channel {channel} which is not open");
            format!("Channel {channel} is not open")
        })?;
        state.live.stop.store(true, Ordering::Release);
        let _ = state.rx_thread.join();
        // Synchronize with the TX worker's stop check and entry into the
        // condition wait. RX closes the shared socket before we take the lock.
        {
            let (lock, cvar) = state.live.queue.as_ref();
            let _queue = lock.lock();
            cvar.notify_one();
        }
        let _ = state.tx_thread.join();
        info!("Closed channel {channel}");
        Ok(())
    }

    pub fn is_open(&self, channel: u8) -> bool {
        self.channels.contains_key(&channel)
    }

    /// Enqueue a frame to be sent exactly once.
    pub fn send_once(&self, channel: u8, frame: CanFrame) -> Result<(), String> {
        debug!("Enqueuing one-shot frame on channel {channel}: id=0x{:X}", frame.can_id);
        self.live(channel)?.enqueue_once(frame, None)
    }

    /// Enqueue a frame to be sent repeatedly every `period_ms` milliseconds.
    /// `source`, when given, regenerates the frame data before every send.
    /// Returns a unique handle that can be passed to `update_periodic` /
    /// `remove_periodic`.
    pub fn add_periodic(
        &self,
        channel: u8,
        frame: CanFrame,
        period_ms: u64,
        source: Option<FrameDataSource>,
    ) -> Result<u64, String> {
        self.validate_channel_frame(channel, frame.metadata)?;
        frame.validate_transmit()?;
        validate_period(period_ms)?;
        let handle = NEXT_HANDLE.fetch_add(1, Ordering::Relaxed);
        debug!(
            "Adding periodic frame on channel {channel}: id=0x{:X}, period={}ms, handle={handle}",
            frame.can_id, period_ms
        );
        let q = self.queue(channel)?;
        let (lock, cvar) = q.as_ref();
        lock.lock().map_err(|_| "Queue lock poisoned".to_string())?.push(SendEntry::Periodic {
            handle,
            frame,
            period_ms,
            next: Instant::now(),
            source,
        });
        cvar.notify_one();
        Ok(handle)
    }

    /// Update an existing periodic frame and period in place.
    /// Unlike remove + add, the entry's `next` deadline is preserved, so there
    /// is no transmission gap or phase reset; a shortened period only pulls the
    /// deadline earlier.
    pub fn update_periodic(
        &self,
        channel: u8,
        handle: u64,
        replacement: FrameUpdate,
        source: Option<FrameDataSource>,
        period_ms: u64,
    ) -> Result<(), String> {
        validate_period(period_ms)?;
        debug!("Updating periodic frame on channel {channel}: handle={handle}, period={period_ms}ms");
        let q = self.queue(channel)?;
        let (lock, cvar) = q.as_ref();
        let mut entries = lock.lock().map_err(|_| "Queue lock poisoned".to_string())?;
        let found = entries.iter_mut().find_map(|e| match e {
            SendEntry::Periodic {
                handle: h,
                frame,
                period_ms: p,
                next,
                source: s,
            } if *h == handle => Some((frame, p, next, s)),
            _ => None,
        });
        let Some((frame, p, next, s)) = found else {
            return Err(format!("Periodic handle {handle} not found on channel {channel}"));
        };
        let candidate = replacement.apply(frame);
        self.validate_channel_frame(channel, candidate.metadata)?;
        candidate.validate_transmit()?;
        *frame = candidate;
        *s = source;
        *next = (*next).min(Instant::now() + Duration::from_millis(period_ms));
        *p = period_ms;
        drop(entries);
        // Wake the TX loop so a shortened period takes effect immediately
        // instead of after the previously computed sleep.
        cvar.notify_one();
        Ok(())
    }

    /// Remove the periodic entry identified by `handle`.
    pub fn remove_periodic(&self, channel: u8, handle: u64) -> Result<(), String> {
        debug!("Removing periodic frame on channel {channel}: handle={handle}");
        let q = self.queue(channel)?;
        let (lock, _) = q.as_ref();
        lock.lock().map_err(|_| "Queue lock poisoned".to_string())?.retain(|e| match e {
            SendEntry::Periodic { handle: h, .. } => *h != handle,
            _ => true,
        });
        Ok(())
    }

    fn validate_channel_frame(&self, channel: u8, metadata: FrameMetadata) -> Result<(), String> {
        validate_channel_frame(self.live(channel)?.settings, metadata)
    }

    fn queue(&self, channel: u8) -> Result<&SendQueue, String> {
        Ok(&self.live(channel)?.queue)
    }

    fn live(&self, channel: u8) -> Result<&LiveChannel, String> {
        self.channels
            .get(&channel)
            .map(|s| &s.live)
            .ok_or_else(|| format!("Channel {channel} is not open"))
    }
}

pub(crate) fn validate_channel_frame(settings: ChannelSettings, metadata: FrameMetadata) -> Result<(), String> {
    if settings.listen_only {
        return Err("Channel is listen-only — sending is disabled".into());
    }
    if metadata.format == FrameFormat::Fd && settings.mode != FrameFormat::Fd {
        return Err("Enable CAN FD on the channel before sending CAN FD frames".into());
    }
    Ok(())
}

impl Drop for Can {
    fn drop(&mut self) {
        for state in self.channels.values() {
            state.live.stop.store(true, Ordering::Release);
            state.live.queue.1.notify_one();
        }
        // Threads will notice the flag and exit on their next iteration;
        // we don't join here to avoid blocking the drop caller.
    }
}

// ── Thread loops ──────────────────────────────────────────────────────────────

/// How often the RX loop polls the backend for controller status.
const STATUS_POLL_INTERVAL: Duration = Duration::from_secs(1);
type FrameCallback = Arc<dyn Fn(u8, CanFrame, FrameBoundary) + Send + Sync>;
type TxCallback = Arc<dyn Fn(u8, CanFrame, FrameBoundary, Option<TxConfirmation>) + Send + Sync>;
type ErrorCallback = Arc<dyn Fn(u8, String, bool, u64) + Send + Sync>;

enum ReadyTx {
    Response(Ticket),
    Once(CanFrame, Option<Arc<DiagnosticTx>>),
    Periodic(u64),
}

fn rx_loop(
    mut rx: Box<dyn RxHandle>,
    live: LiveChannel,
    channel: u8,
    on_rx: FrameCallback,
    on_error: ErrorCallback,
    on_status: Arc<dyn Fn(u8, BusStatus) + Send + Sync>,
) {
    let mut last_status_poll = Instant::now();
    *live.pending_rx.lock().unwrap() = rx.buffered_receive_at();
    while !live.stop.load(Ordering::Acquire) {
        match rx.receive_timed(50) {
            Ok(Some((frame, at))) => {
                *live.pending_rx.lock().unwrap() = Some(at);
                on_rx(channel, frame, FrameBoundary { instance: live.instance, at, diagnostic: None, send_started: None });
            }
            Ok(None) => {}
            Err(e) => {
                if live.stop.load(Ordering::Acquire) { break; }
                error!("RX error on channel {channel}: {e}");
                // Fatal: this loop is the channel's only receive path, so the
                // channel is dead from here on — let the app surface it.
                on_error(channel, e, true, live.instance);
                break;
            }
        }
        // A later frame from the same socket read may already be available.
        *live.pending_rx.lock().unwrap() = rx.buffered_receive_at();
        // receive() returns at least every 50 ms, so this fires close to the
        // intended cadence even on a quiet bus.
        if last_status_poll.elapsed() >= STATUS_POLL_INTERVAL {
            last_status_poll = Instant::now();
            if let Some(status) = rx.poll_status() {
                on_status(channel, status);
            }
        }
    }
    *live.pending_rx.lock().unwrap() = None;
    rx.close();
}

fn tx_loop(
    mut tx: Box<dyn TxHandle>,
    live: LiveChannel,
    channel: u8,
    on_tx: TxCallback,
    on_error: ErrorCallback,
) {
    let (lock, cvar) = &*live.queue;
    // Report a TX failure once per distinct error, re-arming after a successful
    // send — a bus-off makes every periodic send fail, and one event per queued
    // frame per tick would flood the app.
    let mut last_tx_err: Option<String> = None;
    let mut ready = Vec::new();
    while !live.stop.load(Ordering::Acquire) {
        let now = Instant::now();
        let mut next_deadline = tx.poll_confirmations().then(|| now + Duration::from_millis(1));

        let mut q = match lock.lock() {
            Ok(q) => q,
            Err(_) => break,
        };
        let mut i = 0;
        while i < q.len() {
            match &mut q[i] {
                SendEntry::Response(ticket) => {
                    if ticket.cancelled() {
                        q.remove(i);
                    } else if now >= ticket.due {
                        if let SendEntry::Response(ticket) = q.remove(i) {
                            ready.push(ReadyTx::Response(ticket));
                        }
                    } else {
                        next_deadline = Some(next_deadline.map_or(ticket.due, |t| t.min(ticket.due)));
                        i += 1;
                    }
                }
                SendEntry::OneShot(..) => {
                    if let SendEntry::OneShot(frame, ticket) = q.remove(i) {
                        ready.push(ReadyTx::Once(frame, ticket));
                    }
                }
                SendEntry::Periodic { handle, next, .. } => {
                    if now >= *next {
                        ready.push(ReadyTx::Periodic(*handle));
                    }
                    next_deadline = Some(match next_deadline {
                        Some(t) => t.min(*next),
                        None => *next,
                    });
                    i += 1;
                }
            }
        }

        if ready.is_empty() {
            if live.stop.load(Ordering::Acquire) { break; }
            let timeout = next_deadline
                .map(|t| t.saturating_duration_since(Instant::now()))
                .unwrap_or(Duration::from_secs(1));
            let _ = cvar.wait_timeout(q, timeout);
            continue;
        }
        // Driver calls and callbacks must not hold the queue lock.
        drop(q);
        for (index, ready) in ready.drain(..).enumerate() {
            if live.stop.load(Ordering::Acquire) { break; }
            if index != 0 && index % 16 == 0 { tx.poll_confirmations(); }
            let mut response = None;
            let (mut frame, ticket) = match ready {
                ReadyTx::Response(ticket) => {
                    let Some(frame) = ticket.begin(live.instance, Instant::now()) else { continue };
                    response = Some(ticket);
                    (frame, None)
                }
                ReadyTx::Once(frame, ticket) => (frame, ticket),
                ReadyTx::Periodic(handle) => {
                    let Ok(mut queue) = lock.lock() else { break };
                    let Some(frame) = queue.iter_mut().find_map(|entry| match entry {
                        SendEntry::Periodic { handle: current, frame, period_ms, next, source }
                            if *current == handle && now >= *next =>
                        {
                            if let Some(source) = source {
                                frame.data = source();
                            }
                            *next = now + Duration::from_millis(*period_ms);
                            Some(frame.clone())
                        }
                        _ => None,
                    }) else { continue };
                    (frame, None)
                }
            };
            let validation = frame.validate_transmit();
            let send_started = if let Some(ticket) = &ticket {
                let Some(started) = live.begin_diagnostic(ticket) else { continue };
                Some(started)
            } else {
                None
            };
            let result = validation.and_then(|()| tx.send(&mut frame));
            let at = Instant::now();
            if let Some(ticket) = ticket.as_ref() {
                ticket.complete(at, result.clone());
            }
            let confirmation = result.is_ok().then(|| tx.take_confirmation()).flatten();
            if let Some(response) = response {
                response.complete(&result, confirmation.as_ref());
            }
            if result.is_ok() {
                last_tx_err = None;
                let diagnostic = ticket.as_ref().map(|ticket| ticket.transaction);
                on_tx(channel, frame, FrameBoundary { instance: live.instance, at, diagnostic, send_started }, confirmation);
            }
            if ticket.is_some() {
                live.end_diagnostic();
            } else if let Err(error) = result {
                if !live.stop.load(Ordering::Acquire) && last_tx_err.as_deref() != Some(error.as_str()) {
                    debug!("TX error on channel {channel}: {error}");
                    on_error(channel, error.clone(), false, live.instance);
                    last_tx_err = Some(error);
                }
            }
        }
    }
    tx.close();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fd_data_bitrate_defaults_to_two_megabits_without_following_nominal() {
        let mut settings = ChannelSettings {
            mode: FrameFormat::Fd,
            bitrate: 500_000,
            data_bitrate: None,
            timing: ChannelTiming::default(),
            listen_only: false,
        };
        assert_eq!(settings.data_bitrate().unwrap(), 2_000_000);
        settings.bitrate = 2_500_000;
        assert!(settings.data_bitrate().is_err());
        settings.data_bitrate = Some(3_000_000);
        assert_eq!(settings.data_bitrate().unwrap(), 3_000_000);
    }

    fn frame(id: u32, extended: bool, size: usize) -> CanFrame {
        CanFrame { metadata: Default::default(), can_id: id, is_extended: extended, data: vec![0; size], timestamp_ms: None, error: None }
    }

    #[test]
    fn validates_classic_can_transmit_boundaries() {
        for f in [frame(0x7FF, false, 8), frame(0x1FFF_FFFF, true, 8), frame(0, true, 0)] {
            assert!(f.validate_transmit().is_ok());
        }
        for f in [frame(0x800, false, 8), frame(0x2000_0000, true, 8), frame(0, false, 9)] {
            assert!(f.validate_transmit().is_err());
        }
        assert!(validate_period(0).is_err());
        assert!(validate_period(1).is_ok());
    }

    #[test]
    fn fd_dlc_maps_every_wire_length_and_rejects_gaps() {
        for (dlc, length) in [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64].into_iter().enumerate() {
            assert_eq!(fd_dlc_to_len(dlc as u8), Some(length));
            assert_eq!(fd_len_to_dlc(length), Some(dlc as u8));
            let mut fd = frame(0x123, true, length);
            fd.metadata = FrameMetadata::fd(true, false);
            assert!(fd.validate_transmit().is_ok());
        }
        assert_eq!(fd_dlc_to_len(16), None);
        for length in [9, 10, 11, 13, 63, 65] {
            let mut fd = frame(0x123, false, length);
            fd.metadata = FrameMetadata::fd(false, false);
            assert!(fd.validate_transmit().is_err());
        }
        let mut fd = frame(0x123, false, 8);
        fd.metadata = FrameMetadata::fd(false, true);
        assert!(fd.validate_transmit().is_err());
    }

    #[test]
    fn generated_payloads_are_validated_before_reaching_the_driver() {
        struct NoSend;
        impl TxHandle for NoSend {
            fn send(&mut self, _: &mut CanFrame) -> Result<(), String> {
                panic!("oversized generated payload reached the driver");
            }
            fn close(&mut self) {}
        }
        let live = LiveChannel::new(ChannelSettings {
            mode: FrameFormat::Fd, bitrate: 500_000, data_bitrate: None, timing: Default::default(), listen_only: false,
        });
        let error_stop = live.stop.clone();
        let mut fd = frame(1, false, 8);
        fd.metadata = FrameMetadata::fd(false, false);
        live.queue.0.lock().unwrap().push(SendEntry::Periodic {
            handle: 1,
            frame: fd,
            period_ms: 1,
            next: Instant::now(),
            source: Some(Box::new(|| vec![0; 9])),
        });
        tx_loop(Box::new(NoSend), live.clone(), 0,
            Arc::new(|_, _, _, _| panic!("invalid payload reported as transmitted")),
            Arc::new(move |_, error, fatal, _| {
                assert!(error.contains("CAN FD payload length"));
                assert!(!fatal);
                error_stop.store(true, Ordering::Relaxed);
            }));
        assert!(live.stop.load(Ordering::Relaxed));
    }

    struct UnusedBackend;
    impl CanBackend for UnusedBackend {
        fn list_channels(&self) -> Vec<(u8, String)> { vec![] }
        fn open_channel(&mut self, _: u8, _: ChannelSettings, _: Option<&str>)
            -> Result<(Box<dyn TxHandle>, Box<dyn RxHandle>), CanOpenError> { unreachable!() }
    }

    #[test]
    fn thread_bound_handles_poll_while_idle_and_release_on_open_failure() {
        use std::{sync::mpsc, thread};
        struct Driver {
            owner: thread::ThreadId,
            polls: u8,
            events: mpsc::Sender<&'static str>,
        }
        impl Drop for Driver {
            fn drop(&mut self) {
                assert_eq!(thread::current().id(), self.owner);
                self.events.send("released").unwrap();
            }
        }
        impl TxHandle for Driver {
            fn send(&mut self, _: &mut CanFrame) -> Result<(), String> {
                assert_eq!(thread::current().id(), self.owner);
                self.polls = 2;
                Ok(())
            }
            fn poll_confirmations(&mut self) -> bool {
                assert_eq!(thread::current().id(), self.owner);
                if self.polls == 0 { return false; }
                self.polls -= 1;
                if self.polls == 0 { self.events.send("ack").unwrap(); }
                self.polls != 0
            }
            fn close(&mut self) {}
        }
        struct Idle;
        impl RxHandle for Idle {
            fn response_safe(&self) -> bool { false }
            fn receive(&mut self, _: u64) -> Result<Option<CanFrame>, String> {
                thread::sleep(Duration::from_millis(1));
                Ok(None)
            }
            fn close(&mut self) {}
        }
        let (events, rx) = mpsc::channel();
        let tx = || -> OpenWorker<dyn TxHandle> {
            let events = events.clone();
            Box::new(move || Ok(Box::new(Driver { owner: thread::current().id(), polls: 0, events })))
        };
        let settings = ChannelSettings {
            mode: FrameFormat::Classical, bitrate: 500_000, data_bitrate: None, timing: Default::default(), listen_only: false,
        };
        let opened = events.clone();
        let mut can = Can::new(UnusedBackend, |_, _, _| {}, |_, _, _, _| {}, |_, _, _, _| {}, |_, _| {},
            move |_, live| {
                assert!(!live.response_safe(), "The RX echo policy must be known before publishing the channel");
                opened.send("opened").unwrap();
            });
        let failure = can.start_workers(0, settings, tx(), Box::new(|| Err("RX failed".into())));
        assert!(failure.unwrap_err().to_string().contains("RX failed"));
        assert!(!can.is_open(0));
        assert_eq!(rx.try_recv().unwrap(), "released");
        for _ in 0..2 {
            can.start_workers(0, settings, tx(), Box::new(|| Ok(Box::new(Idle)))).unwrap();
            assert_eq!(rx.try_recv().unwrap(), "opened");
            can.send_once(0, frame(1, false, 1)).unwrap();
            assert_eq!(rx.recv_timeout(Duration::from_secs(2)).unwrap(), "ack");
            can.close(0).unwrap();
            assert_eq!(rx.try_recv().unwrap(), "released");
        }
    }

    #[test]
    fn invalid_updates_leave_the_previous_periodic_entry_intact() {
        let mut can = Can::new(UnusedBackend, |_, _, _| {}, |_, _, _, _| {}, |_, _, _, _| {}, |_, _| {}, |_, _| {});
        let live = LiveChannel::new(ChannelSettings {
            mode: FrameFormat::Classical, bitrate: 500_000, data_bitrate: None, timing: Default::default(), listen_only: false,
        });
        let queue = live.queue.clone();
        can.channels.insert(0, OpenChannel {
            live,
            rx_thread: std::thread::spawn(|| {}), tx_thread: std::thread::spawn(|| {}),
        });
        let mut fd = frame(0x123, true, 64);
        fd.metadata = FrameMetadata::fd(true, false);
        assert!(can.send_once(0, fd.clone()).is_err());
        can.channels.get_mut(&0).unwrap().live.settings.mode = FrameFormat::Fd;
        can.channels.get_mut(&0).unwrap().live.settings.listen_only = true;
        assert!(can.add_periodic(0, fd.clone(), 100, None).unwrap_err().contains("listen-only"));
        can.channels.get_mut(&0).unwrap().live.settings.listen_only = false;
        assert!(can.send_once(0, frame(0x800, false, 1)).is_err());
        assert!(can.add_periodic(0, frame(1, false, 1), 0, None).is_err());
        assert!(queue.0.lock().unwrap().is_empty());
        let handle = can.add_periodic(0, frame(1, false, 1), 100, None).unwrap();
        let update = |data| FrameUpdate { data, can_id: None, is_extended: None, tx: TxFormat::default() };
        assert!(can.update_periodic(0, handle, update(vec![1]), None, 0).is_err());
        assert!(can.update_periodic(0, handle, update(vec![1; 9]), None, 100).is_err());
        let entries = queue.0.lock().unwrap();
        match &entries[0] {
            SendEntry::Periodic { frame, period_ms, .. } => {
                assert_eq!(frame.data, [0]);
                assert_eq!(*period_ms, 100);
            }
            _ => panic!("expected unchanged periodic entry"),
        }
        let deadline = match &entries[0] {
            SendEntry::Periodic { next, .. } => *next,
            _ => unreachable!(),
        };
        drop(entries);
        let update_fd = |data| FrameUpdate {
            data, can_id: Some(fd.can_id), is_extended: Some(true),
            tx: TxFormat { format: Some(FrameFormat::Fd), brs: Some(true) },
        };
        can.update_periodic(0, handle, update_fd(vec![0xAB; 64]), None, 200).unwrap();
        assert!(can.update_periodic(0, handle, update_fd(vec![1; 63]), None, 300).is_err());
        match &queue.0.lock().unwrap()[0] {
            SendEntry::Periodic { frame, period_ms, next, .. } => {
                assert_eq!(frame.metadata, fd.metadata);
                assert!(frame.is_extended);
                assert_eq!(frame.data, vec![0xAB; 64]);
                assert_eq!(*period_ms, 200);
                assert_eq!(*next, deadline);
            }
            _ => panic!("expected updated periodic entry"),
        }
        can.close(0).unwrap();
    }

    #[test]
    fn late_echo_cannot_claim_an_expired_write_before_the_dispatcher_polls() {
        let tracker = TxTracker::new(true, None);
        let mut sent = frame(1, false, 1);
        tracker.clock.host.stamp(&mut sent, tracker.clock.host.start);
        let first = tracker.register(&sent).unwrap();
        let second = tracker.register(&sent).unwrap();
        // The dispatcher may still be busy with another channel or a CSV export.
        let late = Instant::now() + TxConfirmation::TIMEOUT;
        tracker.confirm(None, |_| true, 123, late);
        assert!(first.resolve(&mut sent, false));
        assert_eq!(sent.timestamp_ms, Some(tracker.clock.host.epoch_us / 1000));
        assert!(second.resolve(&mut sent, false));
        assert!(tracker.register(&sent).is_none());

        // A kernel record drained at the deadline still identifies its write.
        let tracker = TxTracker::new(true, None);
        let write = tracker.register(&sent).unwrap();
        tracker.confirm(Some(write.stamp.id), |_| true, 123, write.deadline());
        assert!(write.resolve(&mut sent, true));
        assert!(tracker.clock.enabled());
    }

    #[test]
    fn tx_worker_sends_a_burst_and_completes_diagnostics_before_any_confirmation() {
        struct Driver(Arc<TxTracker>, Option<TxConfirmation>);
        impl TxHandle for Driver {
            fn send(&mut self, frame: &mut CanFrame) -> Result<(), String> {
                self.1 = self.0.register(frame);
                self.0.clock.host.stamp(frame, Instant::now());
                Ok(())
            }
            fn take_confirmation(&mut self) -> Option<TxConfirmation> { self.1.take() }
            fn close(&mut self) {}
        }
        let live = LiveChannel::new(ChannelSettings {
            mode: FrameFormat::Classical, bitrate: 500_000, data_bitrate: None, timing: Default::default(), listen_only: false,
        });
        let tracker = TxTracker::new(true, None);
        let ticket = Arc::new(DiagnosticTx::new(1, live.instance, Instant::now() + Duration::from_secs(2)));
        live.enqueue_once(frame(1, false, 1), None).unwrap();
        live.enqueue_diagnostic(frame(2, false, 1), ticket.clone()).unwrap();
        live.enqueue_once(frame(1, false, 1), None).unwrap();
        let (sender, received) = std::sync::mpsc::channel();
        let stop = live.stop.clone();
        tx_loop(Box::new(Driver(tracker.clone(), None)), live, 0,
            Arc::new(move |_, frame, boundary, confirmation| {
                let confirmation = confirmation.unwrap();
                if confirmation.stamp.id == 2 { stop.store(true, Ordering::Release); }
                sender.send((frame, boundary, confirmation)).unwrap();
            }),
            Arc::new(|_, error, _, _| panic!("{error}")));
        let mut rows: Vec<_> = received.try_iter().collect();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[1].1.diagnostic, Some(1));
        assert_eq!(ticket.state().completed, Some((rows[1].1.at, Ok(()))));
        assert!(rows.iter_mut().all(|(f, _, c)| !c.resolve(f, false)));

        // The last write is identical to the first, but has its own kernel ID.
        let at = tracker.clock.host.start;
        tracker.confirm(Some(2), |f| f.can_id == 1, 1500, at);
        assert!(rows[0].2.stamp.timestamp.get().is_none());
        tracker.confirm(Some(0), |f| f.can_id == 1, 1000, at);
        tracker.confirm(Some(1), |f| f.can_id == 2, 1250, at);
        for ((frame, _, confirmation), offset) in rows.iter_mut().zip([500, 250, 0]) {
            assert!(confirmation.resolve(frame, false));
            let us = frame.timestamp_ms.unwrap() * 1000 + u64::from(frame.metadata.timestamp_sub_ms_us.unwrap());
            assert_eq!(us + offset, tracker.clock.host.epoch_us);
        }
    }

    #[test]
    fn cancelled_and_expired_diagnostic_sends_never_reach_a_busy_driver() {
        use std::sync::mpsc;

        struct Driver {
            writes: mpsc::Sender<u32>,
            release: mpsc::Receiver<()>,
        }

        impl TxHandle for Driver {
            fn send(&mut self, frame: &mut CanFrame) -> Result<(), String> {
                self.writes.send(frame.can_id).unwrap();
                if frame.can_id == 1 {
                    self.release.recv_timeout(Duration::from_secs(2)).unwrap();
                }
                Ok(())
            }

            fn close(&mut self) {}
        }

        let live = LiveChannel::new(ChannelSettings {
            mode: FrameFormat::Fd, bitrate: 500_000, data_bitrate: None, timing: Default::default(), listen_only: false,
        });
        let (writes, observed) = mpsc::channel();
        let (unblock, release) = mpsc::channel();
        let (captured, rows) = mpsc::channel();
        let worker = {
            let live = live.clone();
            std::thread::spawn(move || tx_loop(Box::new(Driver { writes, release }), live, 0,
                Arc::new(move |_, frame, boundary, _| captured.send((frame.can_id, boundary.diagnostic)).unwrap()),
                Arc::new(|_, error, _, _| panic!("Unexpected TX error: {error}")),
            ))
        };
        let wait = Duration::from_secs(2);
        live.enqueue_once(frame(1, false, 1), None).unwrap();
        assert_eq!(observed.recv_timeout(wait).unwrap(), 1);
        assert!(live.queue.0.try_lock().is_ok());
        let cancelled = Arc::new(DiagnosticTx::new(2, live.instance, Instant::now() + wait));
        live.enqueue_diagnostic(frame(2, false, 1), cancelled.clone()).unwrap();
        cancelled.cancel();
        let expired = Arc::new(DiagnosticTx::new(3, live.instance, Instant::now()));
        live.enqueue_diagnostic(frame(3, false, 1), expired.clone()).unwrap();
        let valid = Arc::new(DiagnosticTx::new(4, live.instance, Instant::now() + wait));
        live.enqueue_diagnostic(frame(4, false, 1), valid.clone()).unwrap();
        unblock.send(()).unwrap();
        assert_eq!(observed.recv_timeout(wait).unwrap(), 4);
        assert_eq!(rows.recv_timeout(wait).unwrap(), (1, None));
        assert_eq!(rows.recv_timeout(wait).unwrap(), (4, Some(4)));
        assert!(cancelled.state().started.is_none());
        assert!(expired.state().started.is_none());
        assert!(matches!(valid.state().completed, Some((_, Ok(())))));
        {
            let _queue = live.queue.0.lock().unwrap();
            live.stop.store(true, Ordering::Release);
            live.queue.1.notify_one();
        }
        worker.join().unwrap();
    }
}
