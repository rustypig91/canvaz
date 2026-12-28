use std::os::raw::{c_long, c_ulong};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use libloading::Library;
use super::{HostClock, TxConfirmation, TxTracker, WorkerOpeners};

use super::{rank_timing_options, solve_bit_timing, timing_candidates, BitTiming, BusState, BusStatus, CalculatedTiming, CanBackend, CanFrame, CanOpenError, ChannelCapabilities, ChannelSettings, FrameFormat, FrameMetadata, PhaseTiming, RxHandle, TimingLimits, TxHandle};

#[cfg(unix)]
const CANLIB: &str = "libcanlib.so.1";
#[cfg(windows)]
const CANLIB: &str = "canlib32.dll";

const CAN_OPEN_REQUIRE_INIT_ACCESS: i32 = 0x0080;
const CAN_OPEN_NO_INIT_ACCESS: i32 = 0x0100;
const CAN_OPEN_FD: i32 = 0x0400;
const CANLIB_CHANNEL_DATA_CAP: i32 = 1;
const CANLIB_CHANNEL_DATA_CAP_MASK: i32 = 38;
const CANLIB_CHANNEL_DATA_BUS_PARAM_LIMITS: i32 = 45;
const CANLIB_CHANNEL_DATA_CLOCK_INFO: i32 = 46;
const CAN_CHANNEL_CAP_FD: u32 = 0x0008_0000;
const CAN_FD_MSG_FDF: u32 = 0x01_0000;
const CAN_FD_MSG_BRS: u32 = 0x02_0000;
const CAN_FD_MSG_ESI: u32 = 0x04_0000;
const CAN_OPEN_ACCEPT_VIRTUAL: i32 = 0x0020;
const CANLIB_CHANNEL_DATA_NAME: i32 = 13;

const BAUD_1M: c_long = -1;
const BAUD_500K: c_long = -2;
const BAUD_250K: c_long = -3;
const BAUD_125K: c_long = -4;
const BAUD_100K: c_long = -5;
const BAUD_62K: c_long = -6;
const BAUD_50K: c_long = -7;

const CAN_MSG_EXT: u32 = 0x0004;
const CAN_MSG_RTR: u32 = 0x0001;
const CAN_MSG_ERROR_FRAME: u32 = 0x0020;
// Only the sending handle's TXACK identifies our own transmission.
const CAN_MSG_TXACK: u32 = 0x0040;
const CAN_MSG_TXRQ: u32 = 0x0080;
const CAN_MSG_TXNACK: u32 = 0x0200_0000;
const CAN_MSGERR_OVERRUN: u32 = 0x0600;
const CAN_MSG_LOCAL_TXACK: u32 = 0x1000_0000;

const CAN_OK: i32 = 0;
const CAN_ERR_NOMSG: i32 = -2;

const CANIOCTL_SET_TIMER_SCALE: u32 = 6;
const CANIOCTL_SET_TXACK: u32 = 7;
const CANIOCTL_FLUSH_RX_BUFFER: u32 = 10;
const CANIOCTL_SET_BUSON_TIME_AUTO_RESET: u32 = 30;
const CANIOCTL_SET_LOCAL_TXECHO: u32 = 32;

// Driver types for canSetBusOutputControl. canDRIVER_SILENT puts the CAN
// controller's transceiver in listen-only mode: no ACK bit is driven and no
// error frames are transmitted. Must be set before canBusOn().
const CAN_DRIVER_NORMAL: u32 = 4;
const CAN_DRIVER_SILENT: u32 = 1;

// canSTAT_xxx flags returned by canReadStatus (defined in canstat.h).
const CANSTAT_ERROR_PASSIVE: c_ulong = 0x0000_0001;
const CANSTAT_BUS_OFF: c_ulong = 0x0000_0002;
const CANSTAT_ERROR_WARNING: c_ulong = 0x0000_0004;
// canSTAT_ERROR_ACTIVE (0x08) is the normal state — implied when no fault flag
// is set, so it has no constant here.

type FnInit = unsafe extern "system" fn();
type FnUnload = unsafe extern "system" fn() -> i32;
type FnGetCount = unsafe extern "system" fn(*mut i32) -> i32;
type FnOpen = unsafe extern "system" fn(i32, i32) -> i32;
type FnClose = unsafe extern "system" fn(i32) -> i32;
type FnSetBus = unsafe extern "system" fn(i32, c_long, u32, u32, u32, u32, u32) -> i32;
type FnSetBusC200 = unsafe extern "system" fn(i32, u8, u8) -> i32;
type FnSetBusFd = unsafe extern "system" fn(i32, c_long, u32, u32, u32) -> i32;
type FnGetBus = unsafe extern "system" fn(i32, *mut c_long, *mut u32, *mut u32, *mut u32, *mut u32, *mut u32) -> i32;
type FnGetBusFd = unsafe extern "system" fn(i32, *mut c_long, *mut u32, *mut u32, *mut u32) -> i32;
type FnSetBusTq = unsafe extern "system" fn(i32, BusParamsTq) -> i32;
type FnSetBusFdTq = unsafe extern "system" fn(i32, BusParamsTq, BusParamsTq) -> i32;
type FnGetBusTq = unsafe extern "system" fn(i32, *mut BusParamsTq) -> i32;
type FnGetBusFdTq = unsafe extern "system" fn(i32, *mut BusParamsTq, *mut BusParamsTq) -> i32;
type FnBusOn = unsafe extern "system" fn(i32) -> i32;
type FnBusOff = unsafe extern "system" fn(i32) -> i32;
type FnIoCtl = unsafe extern "system" fn(i32, u32, *mut std::ffi::c_void, u32) -> i32;
type FnSetBusOutputControl = unsafe extern "system" fn(i32, u32) -> i32;
type FnReadWait = unsafe extern "system" fn(i32, *mut c_long, *mut u8, *mut u32, *mut u32, *mut c_ulong, c_ulong) -> i32;
type FnWrite = unsafe extern "system" fn(i32, c_long, *const u8, u32, u32) -> i32;
type FnWriteSync = unsafe extern "system" fn(i32, c_ulong) -> i32;
type FnGetChannelData = unsafe extern "system" fn(i32, i32, *mut u8, usize) -> i32;
type FnReadStatus = unsafe extern "system" fn(i32, *mut c_ulong) -> i32;
type FnReadErrorCounters = unsafe extern "system" fn(i32, *mut u32, *mut u32, *mut u32) -> i32;

// CANlib's kvBusParamsTq.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct BusParamsTq {
    tq: i32,
    phase1: i32,
    phase2: i32,
    sjw: i32,
    prop: i32,
    prescaler: i32,
}

impl BusParamsTq {
    fn from_timing(timing: BitTiming, prop: u32) -> Self {
        Self {
            tq: (1 + timing.tseg1 + timing.tseg2) as i32,
            phase1: (timing.tseg1 - prop) as i32,
            phase2: timing.tseg2 as i32,
            sjw: timing.sjw as i32,
            prop: prop as i32,
            prescaler: timing.brp as i32,
        }
    }

    fn matches(self, timing: BitTiming) -> bool {
        self.tq == (1 + timing.tseg1 + timing.tseg2) as i32
            && self.phase1.checked_add(self.prop) == Some(timing.tseg1 as i32)
            && self.phase2 == timing.tseg2 as i32
            && self.sjw == timing.sjw as i32
            && self.prescaler == timing.brp as i32
    }
}

// CANlib's kvBusParamLimits.
#[repr(C)]
#[derive(Default)]
struct BusParamLimits {
    version: i32,
    nominal_min: BusParamsTq,
    nominal_max: BusParamsTq,
    data_min: BusParamsTq,
    data_max: BusParamsTq,
}

#[derive(Clone, Copy)]
struct TqLimits {
    min: BusParamsTq,
    max: BusParamsTq,
}

impl TqLimits {
    fn timing_limits(self, data: bool) -> TimingLimits {
        let min_prop = if data { 0 } else { self.min.prop as u32 };
        let max_prop = if data { 0 } else { self.max.prop as u32 };
        TimingLimits {
            brp: (self.min.prescaler as u32, self.max.prescaler as u32),
            tseg1: (self.min.phase1 as u32 + min_prop, self.max.phase1 as u32 + max_prop),
            tseg2: (self.min.phase2 as u32, self.max.phase2 as u32),
            brp_inc: 1,
            max_sjw: self.max.sjw.min(self.max.phase1) as u32,
            min_prop,
        }
    }

    fn nominal_propagation(self, timing: BitTiming) -> Option<u32> {
        let min = (self.min.prop as u32).max(timing.tseg1.saturating_sub(self.max.phase1 as u32));
        let max = (self.max.prop as u32).min(timing.tseg1.checked_sub(timing.sjw.max(self.min.phase1 as u32))?);
        (min <= max).then(|| (timing.tseg1 / 2).clamp(min, max))
    }
}

impl BusParamLimits {
    fn phase(&self, data: bool) -> Option<TqLimits> {
        let (min, max) = if data { (self.data_min, self.data_max) } else { (self.nominal_min, self.nominal_max) };
        (min.prescaler >= 1 && min.phase1 >= 1 && min.phase2 >= 1 && min.sjw == 1 && min.prop >= 0
            && max.prescaler >= min.prescaler && max.phase1 >= min.phase1 && max.phase2 >= min.phase2
            && max.sjw >= min.sjw && max.prop >= min.prop && (!data || min.prop == 0))
            .then_some(TqLimits { min, max })
    }
}

#[repr(C)]
#[derive(Default)]
struct ClockInfo {
    version: i32,
    numerator: i32,
    denominator: i32,
    power_of_ten: i32,
    accuracy_ppm: i32,
}

impl ClockInfo {
    fn frequency_hz(&self) -> Option<u32> {
        if self.numerator <= 0 || self.denominator <= 0 {
            return None;
        }
        let scale = 10u64.checked_pow(self.power_of_ten.unsigned_abs())?;
        let (mut numerator, mut denominator) = (self.numerator as u64, self.denominator as u64);
        if self.power_of_ten >= 0 {
            numerator = numerator.checked_mul(scale)?;
        } else {
            denominator = denominator.checked_mul(scale)?;
        }
        (numerator % denominator == 0).then(|| u32::try_from(numerator / denominator).ok()).flatten()
    }
}

struct CanLib {
    _lib: Library,
    init: FnInit,
    unload: FnUnload,
    get_count: FnGetCount,
    get_channel_data: FnGetChannelData,
    get_handle_data: Option<FnGetChannelData>,
    open: FnOpen,
    close: FnClose,
    set_bus: FnSetBus,
    set_bus_c200: Option<FnSetBusC200>,
    set_bus_fd: Option<FnSetBusFd>,
    get_bus: Option<FnGetBus>,
    get_bus_fd: Option<FnGetBusFd>,
    set_bus_tq: Option<FnSetBusTq>,
    set_bus_fd_tq: Option<FnSetBusFdTq>,
    get_bus_tq: Option<FnGetBusTq>,
    get_bus_fd_tq: Option<FnGetBusFdTq>,
    bus_on: FnBusOn,
    bus_off: FnBusOff,
    ioctl: FnIoCtl,
    set_bus_output_control: FnSetBusOutputControl,
    read_wait: FnReadWait,
    write: FnWrite,
    write_sync: FnWriteSync,
    read_status: FnReadStatus,
    read_error_counters: FnReadErrorCounters,
}

// SAFETY: all fields are function pointers or a library handle kept for lifetime.
unsafe impl Send for CanLib {}
unsafe impl Sync for CanLib {}

impl CanLib {
    fn apply_calculated_timing(&self, handle: i32, selected: CalculatedTiming, limits: Option<&BusParamLimits>) -> Result<(), String> {
        let unavailable = "This CANlib driver cannot apply and verify calculated timing";
        let mismatch = "CANlib could not apply the selected timing exactly. Choose another option or use custom timing.";
        let check_status = |api, status| {
            if status < CAN_OK { Err(format!("{api} failed: {}", canlib_err(status))) } else { Ok(()) }
        };
        if selected.data.is_none() && selected.clock_hz == CLASSICAL_REFERENCE_CLOCK_HZ {
            // CANlib translates the 82C200 reference timing to the hardware clock.
            if let Some(set_c200) = self.set_bus_c200 {
                let (btr0, btr1) = c200_registers(selected.nominal);
                check_status("canSetBusParamsC200", unsafe { set_c200(handle, btr0, btr1) })?;
            } else {
                let (rate, tseg1, tseg2, sjw) = timing_parameters(selected.nominal);
                check_status("canSetBusParams", unsafe { (self.set_bus)(handle, rate, tseg1, tseg2, sjw, 1, 0) })?;
            }
            return (self.read_timing(handle, false) == Some(timing_parameters(selected.nominal)))
                .then_some(()).ok_or_else(|| mismatch.into());
        }
        let timing = selected.nominal;
        let prop = if let Some(limits) = limits.and_then(|limits| limits.phase(false)) {
            limits.nominal_propagation(timing).ok_or(mismatch)?
        } else {
            (timing.tseg1 / 2).min(timing.tseg1 - timing.sjw)
        };
        let nominal = BusParamsTq::from_timing(timing, prop);
        let mut applied_nominal = BusParamsTq::default();
        if let Some(data) = selected.data {
            let (set, get) = self.set_bus_fd_tq.zip(self.get_bus_fd_tq).ok_or(unavailable)?;
            let mut applied_data = BusParamsTq::default();
            check_status("canSetBusParamsFdTq", unsafe { set(handle, nominal, BusParamsTq::from_timing(data, 0)) })?;
            check_status("canGetBusParamsFdTq", unsafe { get(handle, &mut applied_nominal, &mut applied_data) })?;
            if !applied_data.matches(data) { return Err(mismatch.into()); }
        } else {
            let (set, get) = self.set_bus_tq.zip(self.get_bus_tq).ok_or(unavailable)?;
            check_status("canSetBusParamsTq", unsafe { set(handle, nominal) })?;
            check_status("canGetBusParamsTq", unsafe { get(handle, &mut applied_nominal) })?;
        }
        applied_nominal.matches(selected.nominal).then_some(()).ok_or_else(|| mismatch.into())
    }

    fn read_timing(&self, handle: i32, data_phase: bool) -> Option<(c_long, u32, u32, u32)> {
        let (mut rate, mut tseg1, mut tseg2, mut sjw) = (0, 0, 0, 0);
        let status = if data_phase {
            let get = self.get_bus_fd?;
            unsafe { get(handle, &mut rate, &mut tseg1, &mut tseg2, &mut sjw) }
        } else {
            let get = self.get_bus?;
            let (mut samples, mut syncmode) = (0, 0);
            unsafe { get(handle, &mut rate, &mut tseg1, &mut tseg2, &mut sjw, &mut samples, &mut syncmode) }
        };
        (status == CAN_OK).then_some((rate, tseg1, tseg2, sjw))
    }

    fn read_clock(query: FnGetChannelData, identifier: i32) -> Result<u32, String> {
        let mut clock = ClockInfo::default();
        let status = unsafe {
            query(identifier, CANLIB_CHANNEL_DATA_CLOCK_INFO, (&mut clock as *mut ClockInfo).cast(), size_of::<ClockInfo>())
        };
        if status != CAN_OK {
            return Err(canlib_err(status));
        }
        clock.frequency_hz().ok_or_else(|| "invalid clock information".into())
    }

    fn bus_param_limits(&self, channel: i32) -> Option<BusParamLimits> {
        let mut limits = BusParamLimits::default();
        let status = unsafe {
            (self.get_channel_data)(channel, CANLIB_CHANNEL_DATA_BUS_PARAM_LIMITS,
                (&mut limits as *mut BusParamLimits).cast(), size_of::<BusParamLimits>())
        };
        (status == CAN_OK).then_some(limits)
    }

    fn clock_hz(&self, channel: i32, fd: bool) -> Result<u32, String> {
        Self::read_clock(self.get_channel_data, channel).or_else(|channel_error| {
            let Some(get) = self.get_handle_data else { return Err(channel_error) };
            // Use the handle-based query illustrated in the CANlib guide. The
            // probe has no init access and is never brought on-bus.
            let flags = CAN_OPEN_ACCEPT_VIRTUAL | CAN_OPEN_NO_INIT_ACCESS | if fd { CAN_OPEN_FD } else { 0 };
            let handle = unsafe { (self.open)(channel, flags) };
            if handle < 0 {
                return Err(format!("canGetChannelData: {channel_error}. canOpenChannel: {}", canlib_err(handle)));
            }
            let result = Self::read_clock(get, handle);
            unsafe { (self.close)(handle) };
            result.map_err(|handle_error| format!("canGetChannelData: {channel_error}. canGetHandleData: {handle_error}"))
        })
    }

    fn load() -> Result<Arc<Self>, String> {
        // SAFETY: loading named CANlib symbols with their correct C signatures.
        unsafe {
            let lib = Library::new(CANLIB).map_err(|e| format!("CANlib ({CANLIB}) not found: {e}"))?;
            let init: FnInit = *lib.get(b"canInitializeLibrary\0").map_err(|e| e.to_string())?;
            let unload: FnUnload = *lib.get(b"canUnloadLibrary\0").map_err(|e| e.to_string())?;
            init();
            macro_rules! sym {
                ($b:literal, $t:ty) => {
                    *lib.get::<$t>($b).map_err(|e| e.to_string())?
                };
            }
            Ok(Arc::new(Self {
                init,
                unload,
                get_count: sym!(b"canGetNumberOfChannels\0", FnGetCount),
                get_channel_data: sym!(b"canGetChannelData\0", FnGetChannelData),
                get_handle_data: lib.get::<FnGetChannelData>(b"canGetHandleData\0").ok().map(|symbol| *symbol),
                open: sym!(b"canOpenChannel\0", FnOpen),
                close: sym!(b"canClose\0", FnClose),
                set_bus: sym!(b"canSetBusParams\0", FnSetBus),
                set_bus_c200: lib.get::<FnSetBusC200>(b"canSetBusParamsC200\0").ok().map(|symbol| *symbol),
                set_bus_fd: lib.get::<FnSetBusFd>(b"canSetBusParamsFd\0").ok().map(|symbol| *symbol),
                get_bus: lib.get::<FnGetBus>(b"canGetBusParams\0").ok().map(|symbol| *symbol),
                get_bus_fd: lib.get::<FnGetBusFd>(b"canGetBusParamsFd\0").ok().map(|symbol| *symbol),
                set_bus_tq: lib.get::<FnSetBusTq>(b"canSetBusParamsTq\0").ok().map(|symbol| *symbol),
                set_bus_fd_tq: lib.get::<FnSetBusFdTq>(b"canSetBusParamsFdTq\0").ok().map(|symbol| *symbol),
                get_bus_tq: lib.get::<FnGetBusTq>(b"canGetBusParamsTq\0").ok().map(|symbol| *symbol),
                get_bus_fd_tq: lib.get::<FnGetBusFdTq>(b"canGetBusParamsFdTq\0").ok().map(|symbol| *symbol),
                bus_on: sym!(b"canBusOn\0", FnBusOn),
                bus_off: sym!(b"canBusOff\0", FnBusOff),
                ioctl: sym!(b"canIoCtl\0", FnIoCtl),
                set_bus_output_control: sym!(b"canSetBusOutputControl\0", FnSetBusOutputControl),
                read_wait: sym!(b"canReadWait\0", FnReadWait),
                write: sym!(b"canWrite\0", FnWrite),
                write_sync: sym!(b"canWriteSync\0", FnWriteSync),
                read_status: sym!(b"canReadStatus\0", FnReadStatus),
                read_error_counters: sym!(b"canReadErrorCounters\0", FnReadErrorCounters),
                _lib: lib,
            }))
        }
    }
}

fn bitrate_params(hz: u32) -> Option<(c_long, u32, u32, u32)> {
    let predefined = match hz {
        1_000_000 => Some(BAUD_1M),
        500_000 => Some(BAUD_500K),
        250_000 => Some(BAUD_250K),
        125_000 => Some(BAUD_125K),
        100_000 => Some(BAUD_100K),
        62_500 | 62_000 => Some(BAUD_62K),
        50_000 => Some(BAUD_50K),
        _ => None,
    };
    if let Some(freq) = predefined {
        return Some((freq, 0, 0, 0));
    }
    solve_timing(hz)
}

const NOMINAL_LIMITS: (u32, u32, u32, u32) = (1024, 256, 128, 128);
const DATA_LIMITS: (u32, u32, u32, u32) = (1024, 32, 16, 16);
const LEGACY_LIMITS: (u32, u32, u32, u32) = (64, 16, 8, 4);
// CANlib's 82C200 timing uses a 16 MHz reference oscillator divided by two.
const CLASSICAL_REFERENCE_CLOCK_HZ: u32 = 8_000_000;

fn classical_timing_basis(controller_clock: Option<u32>) -> (u32, (u32, u32, u32, u32)) {
    match controller_clock {
        Some(clock) if clock > 16_000_000 => (clock, NOMINAL_LIMITS),
        _ => (CLASSICAL_REFERENCE_CLOCK_HZ, LEGACY_LIMITS),
    }
}

fn calculated_options(settings: ChannelSettings, controller_clock: Result<u32, String>, controller_limits: Option<&BusParamLimits>) -> Result<Vec<CalculatedTiming>, String> {
    let fd = settings.mode == FrameFormat::Fd;
    let (clock, limits) = if fd {
        let clock = controller_clock.map_err(|error| format!("CANlib did not report the controller clock for this channel. {error}"))?;
        (clock, NOMINAL_LIMITS)
    } else {
        classical_timing_basis(controller_clock.ok())
    };
    let nominal_limits = controller_limits.filter(|_| fd || clock != CLASSICAL_REFERENCE_CLOCK_HZ)
        .and_then(|limits| limits.phase(false)).map_or_else(|| TimingLimits::from_max(limits), |limits| limits.timing_limits(false));
    let nominal = timing_candidates(clock, settings.bitrate, nominal_limits,
        settings.timing.nominal, if fd { 800 } else { 700 });
    let data = if fd {
        let data_limits = controller_limits.and_then(|limits| limits.phase(true))
            .map_or_else(|| TimingLimits::from_max(DATA_LIMITS), |limits| limits.timing_limits(true));
        Some(timing_candidates(clock, settings.data_bitrate()?, data_limits,
            settings.timing.data, 800))
    } else {
        None
    };
    // CANlib's explicit FD timing requires the same prescaler for both phases.
    Ok(rank_timing_options(clock, &nominal, data.as_deref(), true))
}

fn c200_registers(timing: BitTiming) -> (u8, u8) {
    let btr0 = ((timing.sjw - 1) << 6) | (timing.brp - 1);
    let btr1 = ((timing.tseg2 - 1) << 4) | (timing.tseg1 - 1);
    (btr0 as u8, btr1 as u8)
}

fn timing_parameters(timing: BitTiming) -> (c_long, u32, u32, u32) {
    (timing.bitrate as c_long, timing.tseg1, timing.tseg2, timing.sjw)
}

fn custom_timing_matches(bitrate: u32, timing: PhaseTiming, (rate, tseg1, tseg2, sjw): (c_long, u32, u32, u32)) -> bool {
    u32::try_from(rate).ok() == Some(bitrate)
        && timing.sjw.is_none_or(|value| sjw == value)
        && timing.sample_point.is_none_or(|point| {
            let sample = 1.0 + f64::from(tseg1);
            timing.sample_point_matches((sample * 1000.0 / (sample + f64::from(tseg2)) - f64::from(point)).abs())
        })
}

fn fd_timing(hz: u32, data_phase: bool, timing: PhaseTiming, clock: Option<u32>, limits: Option<TqLimits>) -> Result<(c_long, u32, u32, u32), String> {
    let preset = match hz {
        500_000 => -1000,
        1_000_000 => -1001,
        2_000_000 => -1002,
        4_000_000 => -1003,
        8_000_000 => -1005,
        _ => 0,
    };
    if preset != 0 && timing.is_auto() { return Ok((preset, 0, 0, 0)); }
    let limits = limits.filter(|_| clock.is_some() && !timing.is_auto())
        .map_or_else(|| TimingLimits::from_max(if data_phase { DATA_LIMITS } else { NOMINAL_LIMITS }),
            |limits| limits.timing_limits(data_phase));
    let phase = if data_phase { "data" } else { "nominal" };
    let clock = clock.filter(|_| !timing.is_auto()).unwrap_or(80_000_000);
    solve_bit_timing(clock, hz, limits, timing, 800)
        .map(|(_, tseg1, tseg2, sjw)| (hz as c_long, tseg1, tseg2, sjw))
        .ok_or_else(|| format!("Cannot compute Kvaser CAN FD {phase} timing for {hz} bps with these settings"))
}

fn solve_timing(hz: u32) -> Option<(c_long, u32, u32, u32)> {
    const CLOCK: u32 = 80_000_000;
    const SP: f32 = 0.70;
    if hz == 0 || CLOCK % hz != 0 {
        return None;
    }
    let divisor = CLOCK / hz;
    let mut best: Option<((u32, u32, u32), f32)> = None;
    for total_tq in 3..=385u32 {
        if total_tq > divisor {
            break;
        }
        if divisor % total_tq != 0 {
            continue;
        }
        let prescaler = divisor / total_tq;
        if prescaler > 1024 {
            continue;
        }
        let tseg1 = ((total_tq as f32 * SP).round() as u32).saturating_sub(1);
        if tseg1 < 1 || tseg1 > 256 {
            continue;
        }
        let tseg2 = total_tq.saturating_sub(1 + tseg1);
        if tseg2 < 2 || tseg2 > 128 {
            continue;
        }
        let sjw = tseg1.min(tseg2).min(4);
        let actual = (1 + tseg1) as f32 / total_tq as f32;
        let err = (actual - SP).abs();
        if best.as_ref().map_or(true, |(_, e)| err < *e) {
            best = Some(((tseg1, tseg2, sjw), err));
        }
    }
    best.map(|((t1, t2, sjw), _)| (hz as c_long, t1, t2, sjw))
}

fn canlib_err(status: i32) -> String {
    let desc = match status {
        -1 => "error in parameter",
        -2 => "no messages available",
        -3 => "hardware not found",
        -4 => "out of memory",
        -5 => "no channels available",
        -7 => "timeout",
        -8 => "not properly initialized",
        -9 => "out of handles",
        -10 => "invalid handle",
        -13 => "transmit queue full",
        -19 => "operation not supported by hardware or firmware",
        -32 => "operation not implemented",
        _ => "unknown error",
    };
    format!("CANlib error {status} ({desc})")
}

fn kvaser_channel_name(lib: &CanLib, index: i32) -> Option<String> {
    let mut buf = [0u8; 256];
    let s = unsafe { (lib.get_channel_data)(index, CANLIB_CHANNEL_DATA_NAME, buf.as_mut_ptr(), buf.len()) };
    if s != CAN_OK {
        return None;
    }
    let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    String::from_utf8(buf[..len].to_vec()).ok()
}

// ── Per-thread OS handle ──────────────────────────────────────────────────────
//
// CANlib docs: "A handle to a CAN circuit should be used in only one thread."
// The TX and RX threads therefore each hold their own OS-level handle. TX echo
// is suppressed via canIOCTL_SET_LOCAL_TXECHO so the RX handle does not receive
// frames that were sent by the TX handle on the same physical channel.

struct KvaserOsHandle {
    echo_suppressed: bool,
    lib: Arc<CanLib>,
    handle: i32,
    clock: Arc<Mutex<KvaserClock>>,
    tracker: Arc<TxTracker>,
    last_us: u64,
}

impl KvaserOsHandle {
    fn stamp(&mut self, frame: &mut CanFrame, tick: Option<u32>, at: Instant) {
        let mut clock = self.clock.lock().unwrap();
        let us = clock.timestamp(tick, at, self.last_us);
        if tick.is_some() { self.last_us = us; }
        frame.set_timestamp_us(us);
        frame.metadata.device_epoch = tick.map(|_| clock.generation);
    }

    fn read(&self, timeout_ms: u64) -> Result<CanlibMessage, i32> {
        let mut msg = CanlibMessage { id: 0, data: [0; 64], dlc: 0, flags: 0, timestamp: 0 };
        let status = unsafe {
            (self.lib.read_wait)(self.handle, &mut msg.id, msg.data.as_mut_ptr(), &mut msg.dlc,
                &mut msg.flags, &mut msg.timestamp, timeout_ms as c_ulong)
        };
        if status == CAN_OK { Ok(msg) } else { Err(status) }
    }
}

struct CanlibMessage {
    id: c_long,
    data: [u8; 64],
    dlc: u32,
    flags: u32,
    timestamp: c_ulong,
}

impl Drop for KvaserOsHandle {
    fn drop(&mut self) {
        unsafe {
            (self.lib.bus_off)(self.handle);
            (self.lib.close)(self.handle);
        }
    }
}

// ── TX handle ─────────────────────────────────────────────────────────────────

pub(crate) struct KvaserTxHandle {
    os: KvaserOsHandle,
    confirmation: Option<TxConfirmation>,
    last_write: Option<Instant>,
}

fn transmit_flags(frame: &CanFrame) -> u32 {
    let mut flags = if frame.is_extended { CAN_MSG_EXT } else { 0 };
    if frame.metadata.format == FrameFormat::Fd {
        flags |= CAN_FD_MSG_FDF;
        if frame.metadata.brs { flags |= CAN_FD_MSG_BRS; }
    }
    flags
}

fn acknowledge(tracker: &TxTracker, clock: &Mutex<KvaserClock>, ack: CanlibMessage, at: Instant) {
    // A lost ACK could shift every subsequent identical write by one.
    if ack.flags & CAN_MSGERR_OVERRUN != 0 {
        tracker.fallback();
        return;
    }
    let mask = CAN_MSG_TXACK | CAN_MSG_LOCAL_TXACK | CAN_MSG_TXRQ | CAN_MSG_TXNACK
        | CAN_MSG_ERROR_FRAME | CAN_MSG_RTR | CAN_MSG_EXT | CAN_FD_MSG_FDF | CAN_FD_MSG_BRS;
    if ack.flags & CAN_MSG_TXACK == 0 { return; }
    tracker.confirm_with(None, at, |frame| {
        ack.flags & mask == (transmit_flags(frame) | CAN_MSG_TXACK)
            && ack.id == frame.can_id as c_long
            && ack.data.get(..ack.dlc as usize) == Some(frame.data.as_slice())
    }, || {
        let mut clock = clock.lock().unwrap();
        // ACKs share their own CANlib read queue. Compare against its last
        // timestamp so a delayed ACK can still predate an RX from the other handle.
        let last = clock.last_ack_us;
        let timestamp = clock.timestamp(Some(ack.timestamp as u32), at, last);
        clock.last_ack_us = timestamp;
        (timestamp, clock.generation)
    });
}

impl KvaserTxHandle {
    fn pending(&self) -> bool {
        self.os.tracker.clock.enabled() && !self.os.tracker.pending.lock().unwrap().is_empty()
    }
}

impl TxHandle for KvaserTxHandle {
    fn send(&mut self, frame: &mut CanFrame) -> Result<(), String> {
        let h = &self.os;
        let flags = transmit_flags(frame);
        // During idle periods the TX handle also collects unrelated traffic.
        // Never flush an outstanding ACK from a preceding write in a burst.
        if h.tracker.clock.enabled() && !self.pending() {
            unsafe { (h.lib.ioctl)(h.handle, CANIOCTL_FLUSH_RX_BUFFER, std::ptr::null_mut(), 0) };
        }
        let started = Instant::now();
        let status = unsafe {
            (h.lib.write)(h.handle, frame.can_id as c_long, frame.data.as_ptr(), frame.data.len() as u32, flags)
        };
        if status < CAN_OK {
            return Err(format!("canWrite failed: {}", canlib_err(status)));
        }
        self.last_write = Some(Instant::now());
        // Only this worker can consume the ACK, so register after acceptance.
        self.confirmation = h.tracker.register(frame);
        self.os.stamp(frame, None, started);
        Ok(())
    }

    fn take_confirmation(&mut self) -> Option<TxConfirmation> {
        self.confirmation.take()
    }

    fn poll_confirmations(&mut self) -> bool {
        if !self.pending() { return false; }
        // Bound work on a saturated bus. A zero timeout never waits for an ACK.
        for _ in 0..256 {
            match self.os.read(0) {
                Ok(msg) => {
                    let ack = msg.flags & (CAN_MSG_TXACK | CAN_MSGERR_OVERRUN) != 0;
                    if ack {
                        acknowledge(&self.os.tracker, &self.os.clock, msg, Instant::now());
                        if !self.pending() { return false; }
                    }
                }
                Err(CAN_ERR_NOMSG) => break,
                Err(status) => {
                    log::warn!("Kvaser TX acknowledgement read failed: {}", canlib_err(status));
                    self.os.tracker.fallback();
                    return false;
                }
            }
        }
        // A recording boundary can publish the estimate and drop the last
        // waiter before its deadline. Don't poll a lost ACK forever when idle.
        if self.pending() && self.last_write.is_some_and(|at| at.elapsed() >= TxConfirmation::TIMEOUT) {
            self.os.tracker.fallback();
        }
        self.pending()
    }

    fn close(&mut self) {
        // Only shutdown may wait for queued writes before canBusOff.
        if self.last_write.is_some() && (self.pending() || !self.os.tracker.clock.enabled()) {
            let status = unsafe { (self.os.lib.write_sync)(self.os.handle, 100) };
            if status < CAN_OK {
                log::warn!("Kvaser transmit queue did not drain before close: {}", canlib_err(status));
            }
            self.poll_confirmations();
        }
    }
}

// ── RX handle ─────────────────────────────────────────────────────────────────

pub(crate) struct KvaserRxHandle(KvaserOsHandle);

// Both handles use the same free-running CANlib timer. Never clamp a
// delayed TX acknowledgement to the timestamp of a newer RX (or vice versa).
struct KvaserClock {
    host: HostClock,
    tick: Option<u32>,
    generation: u32,
    last_ack_us: u64,
    epoch_us: u64,
    at: Instant,
    stalled: bool,
}

impl KvaserClock {
    fn new(host: HostClock) -> Self {
        Self { host, tick: None, generation: 0, last_ack_us: 0, epoch_us: host.epoch_us, at: host.start, stalled: false }
    }

    fn timestamp(&mut self, tick: Option<u32>, at: Instant, last_us: u64) -> u64 {
        // Buffered reads move the device anchor relative to the host. Write
        // estimates and fallback RX must always use the fixed host origin.
        let Some(tick) = tick else { return self.host.timestamp_us(at) };
        let elapsed = if at >= self.at { (at - self.at).as_micros() as i64 } else { -((self.at - at).as_micros() as i64) };
        let estimate = self.epoch_us.saturating_add_signed(elapsed);
        let mut timestamp = estimate;
        if let Some(previous) = self.tick {
            // CANlib's unsigned long is 32 bits on Windows. Select the wrap
            // nearest the elapsed monotonic time, even after a long idle period.
            let expected = previous.wrapping_add(elapsed as u32);
            let error = tick.wrapping_sub(expected) as i32;
            let device_us = estimate.saturating_add_signed(i64::from(error));
            if device_us == self.epoch_us {
                if elapsed >= 20_000 && !self.stalled {
                    self.stalled = true;
                    self.generation = self.generation.wrapping_add(1);
                }
                return if self.stalled { estimate.max(last_us) } else { device_us };
            }
            if !self.stalled && device_us >= last_us {
                if device_us < self.epoch_us {
                    return device_us; // Older event from the other handle.
                }
                timestamp = device_us;
            } else {
                // A backwards jump within one handle, or a stalled timer
                // resuming, requires a new shared origin.
                self.generation = self.generation.wrapping_add(1);
                timestamp = estimate.max(last_us);
            }
        }
        *self = Self { tick: Some(tick), epoch_us: timestamp, at, stalled: false, ..*self };
        timestamp
    }
}

impl RxHandle for KvaserRxHandle {
    fn response_safe(&self) -> bool { self.0.echo_suppressed }
    fn receive(&mut self, timeout_ms: u64) -> Result<Option<CanFrame>, String> {
        let h = &mut self.0;
        let CanlibMessage { id, data, dlc, flags, timestamp } = match h.read(timeout_ms) {
            Ok(message) => message,
            Err(CAN_ERR_NOMSG) => return Ok(None),
            Err(s) => return Err(format!("canReadWait failed: {}", canlib_err(s))),
        };
        if flags & (CAN_MSG_RTR | CAN_MSG_TXACK | CAN_MSG_LOCAL_TXACK | CAN_MSG_TXRQ | CAN_MSG_TXNACK) != 0 {
            return Ok(None);
        }
        let at = Instant::now();
        let fd = flags & CAN_FD_MSG_FDF != 0;
        let len = (dlc as usize).min(if fd { 64 } else { 8 });
        let error = flags & CAN_MSG_ERROR_FRAME != 0;
        let mut frame = CanFrame {
            metadata: if fd && !error {
                FrameMetadata::fd(flags & CAN_FD_MSG_BRS != 0, flags & CAN_FD_MSG_ESI != 0)
            } else { FrameMetadata::default() },
            can_id: if error { 0 } else { id as u32 },
            is_extended: !error && flags & CAN_MSG_EXT != 0,
            data: data[..len].to_vec(),
            timestamp_ms: None,
            error: error.then(|| "Bus error frame".to_string()),
        };
        h.stamp(&mut frame, h.tracker.clock.enabled().then_some(timestamp as u32), at);
        Ok(Some(frame))
    }

    fn poll_status(&mut self) -> Option<BusStatus> {
        let h = &self.0;
        let (mut tx_err, mut rx_err, mut ov_err) = (0u32, 0u32, 0u32);
        let s = unsafe { (h.lib.read_error_counters)(h.handle, &mut tx_err, &mut rx_err, &mut ov_err) };
        let counters_ok = s >= CAN_OK;

        let mut flags: c_ulong = 0;
        let s = unsafe { (h.lib.read_status)(h.handle, &mut flags) };
        let bus_state = (s >= CAN_OK).then(|| {
            if flags & CANSTAT_BUS_OFF != 0 {
                BusState::BusOff
            } else if flags & CANSTAT_ERROR_PASSIVE != 0 {
                BusState::Passive
            } else if flags & CANSTAT_ERROR_WARNING != 0 {
                BusState::Warning
            } else {
                BusState::Active
            }
        });

        if !counters_ok && bus_state.is_none() {
            return None;
        }
        Some(BusStatus {
            bus_state,
            tx_err: counters_ok.then_some(tx_err),
            rx_err: counters_ok.then_some(rx_err),
            overrun: counters_ok.then_some(ov_err),
        })
    }

    fn close(&mut self) {}
}

// ── Backend ───────────────────────────────────────────────────────────────────

pub struct KvaserBackend {
    lib: Arc<CanLib>,
}

impl KvaserBackend {
    pub fn new() -> Result<Self, String> {
        Ok(Self { lib: CanLib::load()? })
    }
}

impl CanBackend for KvaserBackend {
    fn list_channels(&self) -> Vec<(u8, String)> {
        let mut n: i32 = 0;
        unsafe { (self.lib.get_count)(&mut n) };
        (0..n.min(256))
            .map(|i| (i as u8, kvaser_channel_name(&self.lib, i).unwrap_or_else(|| format!("Channel {i}"))))
            .collect()
    }

    fn capabilities(&self, index: u8) -> ChannelCapabilities {
        let read_capability = |item| {
            let mut value = 0u32;
            let status = unsafe {
                (self.lib.get_channel_data)(i32::from(index), item, (&mut value as *mut u32).cast(), size_of::<u32>())
            };
            (status == CAN_OK).then_some(value & CAN_CHANNEL_CAP_FD != 0)
        };
        if self.lib.set_bus_fd.is_none() {
            return ChannelCapabilities {
                fd: Some(false), external_timing: false,
                fd_limitation: Some("Installed Kvaser CANlib driver does not expose CAN FD"),
            };
        }
        let fd = match read_capability(CANLIB_CHANNEL_DATA_CAP_MASK) {
            Some(true) => read_capability(CANLIB_CHANNEL_DATA_CAP),
            Some(false) => None,
            // Drivers without a mask can still report a known positive capability.
            None => read_capability(CANLIB_CHANNEL_DATA_CAP).filter(|&supported| supported),
        };
        let fd_limitation = (fd == Some(false)).then_some("This Kvaser channel does not support ISO CAN FD");
        ChannelCapabilities { fd, external_timing: false, fd_limitation }
    }

    fn timing_options(&self, index: u8, settings: ChannelSettings) -> Result<Vec<CalculatedTiming>, String> {
        let fd = settings.mode == FrameFormat::Fd;
        if fd {
            if self.lib.set_bus_fd_tq.zip(self.lib.get_bus_fd_tq).is_none() {
                return Err("This CANlib driver cannot apply and verify calculated CAN FD timing".into());
            }
        } else if self.lib.set_bus_tq.zip(self.lib.get_bus_tq).is_none() {
            if self.lib.get_bus.is_none() {
                return Err("This CANlib driver cannot verify calculated timing".into());
            }
            return calculated_options(settings, Ok(CLASSICAL_REFERENCE_CLOCK_HZ), None);
        }
        let clock = self.lib.clock_hz(i32::from(index), fd);
        if !fd && self.lib.get_bus.is_none()
            && classical_timing_basis(clock.as_ref().ok().copied()).0 == CLASSICAL_REFERENCE_CLOCK_HZ
        {
            return Err("This CANlib driver cannot verify calculated timing".into());
        }
        calculated_options(settings, clock, self.lib.bus_param_limits(i32::from(index)).as_ref())
    }

    fn worker_openers(&self, index: u8, settings: ChannelSettings) -> Option<WorkerOpeners> {
        let tracker = TxTracker::new(true, None);
        let tx = Arc::new(KvaserChannel {
            lib: self.lib.clone(), index, settings,
            clock: Arc::new(Mutex::new(KvaserClock::new(tracker.clock.host))), tracker,
        });
        let rx = tx.clone();
        Some((
            Box::new(move || Ok(Box::new(KvaserTxHandle { os: tx.open(true)?, confirmation: None, last_write: None }))),
            Box::new(move || Ok(Box::new(KvaserRxHandle(rx.open(false)?)))),
        ))
    }

    fn reinitialize(&self) {
        // canUnloadLibrary() resets CANlib's internal "already initialised" flag
        // and device list. The subsequent canInitializeLibrary() then performs a
        // true fresh enumeration and picks up hardware connected since the last
        // call. This is the documented API path for hot-plug support within a
        // running process; see Kvaser CANlib user guide, "Initialization" chapter.
        // Must only be called when all channel handles are closed.
        unsafe {
            (self.lib.unload)();
            (self.lib.init)();
        }
    }
}

struct KvaserChannel {
    lib: Arc<CanLib>,
    index: u8,
    settings: ChannelSettings,
    clock: Arc<Mutex<KvaserClock>>,
    tracker: Arc<TxTracker>,
}

impl KvaserChannel {
    fn open(&self, tx: bool) -> Result<KvaserOsHandle, CanOpenError> {
        let settings = self.settings;
        let index = self.index;
        let bitrate = settings.bitrate;
        let listen_only = settings.listen_only;
        let lib = &self.lib;
        let idx = i32::from(index);
        let fd = settings.mode == FrameFormat::Fd;
        let clock = if !tx || settings.timing.is_auto() || settings.timing.calculated.is_some() {
            None
        } else {
            lib.clock_hz(idx, fd).ok()
        };
        let limits = (tx && !settings.timing.is_auto()).then(|| lib.bus_param_limits(idx)).flatten();
        let nominal_limits = limits.as_ref().and_then(|limits| limits.phase(false));
        let data_bitrate = fd.then(|| settings.data_bitrate()).transpose()?;
        let configure = |handle| -> Result<(), String> {
            if let Some(selected) = settings.timing.calculated {
                return lib.apply_calculated_timing(handle, selected, limits.as_ref());
            }
            let data_timing = data_bitrate.map(|rate| {
                let set_fd = lib.set_bus_fd.ok_or("Installed Kvaser CANlib driver does not expose CAN FD")?;
                fd_timing(rate, true, settings.timing.data, clock, limits.as_ref().and_then(|limits| limits.phase(true)))
                    .map(|timing| (set_fd, timing))
            }).transpose()?;
            let (freq, tseg1, tseg2, sjw) = if fd {
                fd_timing(bitrate, false, settings.timing.nominal, clock, nominal_limits)?
            } else if settings.timing.nominal.is_auto() {
                bitrate_params(bitrate).ok_or_else(|| format!("Cannot compute CANlib timing for {bitrate} bps"))?
            } else {
                let (clock, limits) = classical_timing_basis(clock);
                let limits = nominal_limits.filter(|_| clock != CLASSICAL_REFERENCE_CLOCK_HZ)
                    .map_or_else(|| TimingLimits::from_max(limits), |limits| limits.timing_limits(false));
                solve_bit_timing(clock, bitrate, limits, settings.timing.nominal, 700)
                    .map(|(_, tseg1, tseg2, sjw)| (bitrate as c_long, tseg1, tseg2, sjw))
                    .ok_or_else(|| format!("Cannot compute Kvaser nominal timing for {bitrate} bps with these settings"))?
            };
            let status = unsafe { (lib.set_bus)(handle, freq, tseg1, tseg2, sjw, 1, 0) };
            if status < CAN_OK {
                return Err(format!("canSetBusParams failed: {}", canlib_err(status)));
            }
            if let Some((set_fd, (freq, tseg1, tseg2, sjw))) = data_timing {
                let status = unsafe { set_fd(handle, freq, tseg1, tseg2, sjw) };
                if status < CAN_OK {
                    return Err(format!("Kvaser CAN FD data timing failed: {}", canlib_err(status)));
                }
            }
            let verify = |rate, timing: PhaseTiming, data_phase| timing.is_auto()
                || lib.read_timing(handle, data_phase).is_some_and(|reported| custom_timing_matches(rate, timing, reported));
            if !verify(bitrate, settings.timing.nominal, false)
                || data_bitrate.is_some_and(|rate| !verify(rate, settings.timing.data, true))
            {
                return Err("CANlib could not verify the requested bitrate, sample point, or synchronization jump width.".into());
            }
            Ok(())
        };
        let open_flags = CAN_OPEN_ACCEPT_VIRTUAL | if fd { CAN_OPEN_FD } else { 0 };

        // Clear LOCAL_TXECHO on a handle. CANlib documents the setting from the
        // receiving side — "when on, messages sent from another handle on the
        // same channel appear as received messages on this handle" — so it must
        // be OFF on the RX handle; we clear it on both handles to be robust
        // across driver versions. The buffer must be a 1-byte unsigned char per
        // the docs (a wrong size fails with canERR_PARAM and echo stays on).
        let set_echo_off = |h: i32| {
            let mut echo_off: u8 = 0;
            let s = unsafe { (lib.ioctl)(h, CANIOCTL_SET_LOCAL_TXECHO, &mut echo_off as *mut u8 as *mut _, 1) };
            if s < CAN_OK {
                log::warn!("canIoCtl(SET_LOCAL_TXECHO) failed: {} — sent frames may echo as RX", canlib_err(s));
            }
            s >= CAN_OK
        };

        // CANlib normally zeroes each handle's timer independently at bus-on.
        // Keep the channel clock running and request microsecond ticks on both.
        let set_option = |h, option, mut value: u32| {
            unsafe { (lib.ioctl)(h, option, (&mut value as *mut u32).cast(), 4) == CAN_OK }
        };
        let configure_clock = |h| set_option(h, CANIOCTL_SET_BUSON_TIME_AUTO_RESET, 0)
            && set_option(h, CANIOCTL_SET_TIMER_SCALE, 1);

        // Selects normal vs. silent transceiver mode. Must be called before canBusOn().
        let set_driver_mode = |h: i32| -> Result<(), CanOpenError> {
            let mode = if listen_only { CAN_DRIVER_SILENT } else { CAN_DRIVER_NORMAL };
            let s = unsafe { (lib.set_bus_output_control)(h, mode) };
            if s < CAN_OK {
                let reason = format!("canSetBusOutputControl failed: {}", canlib_err(s));
                if listen_only { return Err(reason.into()); }
                log::warn!("{reason}");
            }
            Ok(())
        };

        let access = if tx { CAN_OPEN_REQUIRE_INIT_ACCESS } else { CAN_OPEN_NO_INIT_ACCESS };
        let direction = if tx { "TX" } else { "RX" };
        let handle = unsafe { (lib.open)(idx, open_flags | access) };
        if handle < 0 {
            return Err(format!("Failed to open Kvaser channel {idx} ({direction}, {:?}): {}", settings.mode, canlib_err(handle)).into());
        }
        let mut echo_suppressed = false;
        let mut start = || -> Result<(), CanOpenError> {
            if tx { configure(handle)?; }
            echo_suppressed = set_echo_off(handle);
            if !(tx && listen_only) && self.tracker.clock.enabled()
                && (!configure_clock(handle) || (tx && !set_option(handle, CANIOCTL_SET_TXACK, 1)))
            {
                log::warn!("Kvaser channel {idx} cannot share CANlib timestamps, using monotonic host timing for TX and RX");
                self.tracker.fallback();
            }
            if tx { set_driver_mode(handle)?; }
            let status = unsafe { (lib.bus_on)(handle) };
            if status < CAN_OK {
                return Err(format!("canBusOn ({direction}) failed: {}", canlib_err(status)).into());
            }
            Ok(())
        };
        if let Err(error) = start() {
            unsafe { (lib.close)(handle) };
            return Err(error);
        }
        Ok(KvaserOsHandle {
            echo_suppressed,
            lib: lib.clone(), handle, clock: self.clock.clone(), tracker: self.tracker.clone(), last_us: 0,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn test_clock() -> KvaserClock {
        KvaserClock::new(HostClock { start: Instant::now(), epoch_us: 1_000_000 })
    }

    #[test]
    fn only_a_matching_tx_ack_supplies_the_send_time() {
        let frame = CanFrame {
            metadata: FrameMetadata::fd(true, false), can_id: 0x123, is_extended: true,
            data: vec![42; 12], timestamp_ms: None, error: None,
        };
        let flags = CAN_MSG_EXT | CAN_FD_MSG_FDF | CAN_FD_MSG_BRS;
        let message = |id, extra, byte, timestamp| CanlibMessage {
            id, flags: flags ^ extra, data: [byte; 64], dlc: 12, timestamp,
        };
        let tracker = TxTracker::new(true, None);
        let clock = Mutex::new(test_clock());
        let at = clock.lock().unwrap().at;
        let first = tracker.register(&frame).unwrap();
        let second = tracker.register(&frame).unwrap();
        let other = tracker.register(&CanFrame { can_id: 0x125, ..frame.clone() }).unwrap();
        for msg in [
            message(0x123, 0, 42, 10),
            message(0x123, CAN_MSG_LOCAL_TXACK, 42, 20),
            message(0x123, CAN_MSG_TXACK | CAN_MSG_LOCAL_TXACK, 42, 21),
            message(0x123, CAN_MSG_TXACK | CAN_MSG_TXNACK, 42, 22),
            message(0x123, CAN_MSG_TXRQ, 42, 23),
            message(0x124, CAN_MSG_TXACK, 42, 30),
            message(0x123, CAN_MSG_TXACK | CAN_MSG_EXT, 42, 40),
            message(0x123, CAN_MSG_TXACK, 13, 50),
        ] {
            acknowledge(&tracker, &clock, msg, at);
        }
        assert!(clock.lock().unwrap().tick.is_none());
        let reply = clock.lock().unwrap().timestamp(Some(500), at, 0);
        acknowledge(&tracker, &clock, message(0x125, CAN_MSG_TXACK, 42, 60), at);
        acknowledge(&tracker, &clock, message(0x123, CAN_MSG_TXACK, 42, 100), at);
        assert!(!second.resolve(&mut frame.clone(), false));
        acknowledge(&tracker, &clock, message(0x123, CAN_MSG_TXACK, 42, 450), at);
        for (confirmation, offset) in [(first, 400), (second, 50), (other, 440)] {
            assert_eq!(confirmation.stamp.timestamp.get().copied(), Some((reply - offset, 0)));
        }
        assert!(tracker.pending.lock().unwrap().is_empty());
    }

    #[test]
    fn confirmations_do_not_bridge_a_reanchored_canlib_timer() {
        let tracker = TxTracker::new(true, None);
        let clock = Mutex::new(test_clock());
        let start = clock.lock().unwrap().at;
        let confirmed = |tick, ms| {
            let mut frame = CanFrame {
                can_id: 0x123, is_extended: false, data: vec![42], metadata: Default::default(),
                timestamp_ms: None, error: None,
            };
            let ticket = tracker.register(&frame).unwrap();
            let ack = CanlibMessage { id: 0x123, flags: CAN_MSG_TXACK, data: [42; 64], dlc: 1, timestamp: tick };
            acknowledge(&tracker, &clock, ack, start + Duration::from_millis(ms));
            assert!(ticket.resolve(&mut frame, false));
            frame.metadata.device_epoch
        };
        let before = confirmed(100_000, 0);
        let mut rx = clock.lock().unwrap();
        let previous = rx.timestamp(Some(101_000), start + Duration::from_millis(1), 0);
        // A reset is hidden by the CANlib mapping to increasing host timestamps.
        assert!(rx.timestamp(Some(100), start + Duration::from_millis(2), previous) > previous);
        drop(rx);
        let after = confirmed(1_100, 3);
        assert_ne!(before, after);
        assert_eq!(after, confirmed(2_100, 4));
    }

    #[test]
    fn tx_acknowledgements_can_detect_a_timer_reset_without_any_rx_frames() {
        let tracker = TxTracker::new(true, None);
        let clock = Mutex::new(test_clock());
        let start = clock.lock().unwrap().at;
        let mut frame = CanFrame {
            can_id: 0x123, is_extended: false, data: vec![42], metadata: Default::default(),
            timestamp_ms: None, error: None,
        };
        let mut confirmed = |tick, ms| {
            let ticket = tracker.register(&frame).unwrap();
            let ack = CanlibMessage { id: 0x123, flags: CAN_MSG_TXACK, data: [42; 64], dlc: 1, timestamp: tick };
            acknowledge(&tracker, &clock, ack, start + Duration::from_millis(ms));
            assert!(ticket.resolve(&mut frame, false));
            let us = frame.metadata.sample_time_us(frame.timestamp_ms.unwrap());
            (us, frame.metadata.device_epoch)
        };
        let before = confirmed(100_000, 0);
        assert_eq!(confirmed(101_000, 1), (before.0 + 1000, before.1));
        let reset = confirmed(100, 2);
        assert_ne!(before.1, reset.1);
        assert!(reset.0 > before.0 + 1000);
        assert_eq!(confirmed(1100, 3), (reset.0 + 1000, reset.1));
    }

    #[test]
    fn kvaser_lost_ack_does_not_shift_identical_transmits() {
        for overrun in [false, true] {
            let tracker = TxTracker::new(true, None);
            let clock = Mutex::new(test_clock());
            let at = clock.lock().unwrap().at;
            let mut frame = CanFrame {
                metadata: Default::default(), can_id: 0x123, is_extended: false,
                data: vec![42], timestamp_ms: Some(999), error: None,
            };
            let ack = |flags| CanlibMessage { id: 0x123, flags, data: [42; 64], dlc: 1, timestamp: 55 };
            let first = tracker.register(&frame).unwrap();
            let second = tracker.register(&frame).unwrap();
            if overrun { acknowledge(&tracker, &clock, ack(CAN_MSGERR_OVERRUN | CAN_MSG_TXACK), at); }
            assert!(first.resolve(&mut frame, !overrun));
            acknowledge(&tracker, &clock, ack(CAN_MSG_TXACK), at);
            assert!(second.resolve(&mut frame, false));
            assert_eq!(frame.timestamp_ms, Some(999));
            assert!(tracker.register(&frame).is_none());
            assert!(clock.lock().unwrap().tick.is_none());
        }
    }

    #[test]
    fn late_tx_ack_keeps_its_device_time_before_the_reply() {
        let mut clock = test_clock();
        let started = clock.at;
        let reply = clock.timestamp(Some(150_000), started, 0);
        let request = clock.timestamp(Some(149_330), started + Duration::from_millis(5), 0);
        assert_eq!(request, reply - 670);
        assert_eq!(clock.timestamp(Some(150_100), started + Duration::from_millis(6), reply), reply + 100);
    }

    #[test]
    fn shared_timer_wraps_across_handles_and_long_idle_periods() {
        let mut clock = test_clock();
        let started = clock.at;
        let request = clock.timestamp(Some(u32::MAX - 99), started, 0);
        let reply = clock.timestamp(Some(200), started + Duration::from_millis(1), 0);
        assert_eq!(reply, request + 300);
        let idle = 2 * (1u64 << 32) + 10;
        assert_eq!(clock.timestamp(Some(210), started + Duration::from_micros(idle), request), reply + idle);
    }

    #[test]
    fn buffered_rx_does_not_move_unconfirmed_writes_backwards() {
        let mut clock = test_clock();
        let start = clock.at;
        let first = clock.timestamp(Some(1000), start, 0);
        let write = clock.timestamp(None, start + Duration::from_millis(10), 0);
        // The adapter queued this frame 1 ms after the first but delivered it 10 ms late.
        let rx = clock.timestamp(Some(2000), start + Duration::from_millis(11), first);
        assert_eq!(rx, first + 1000);
        let next_write = clock.timestamp(None, start + Duration::from_millis(12), 0);
        assert_eq!(next_write, write + 2000);
    }

    #[test]
    fn missing_ack_estimates_send_start_on_the_same_timeline() {
        let mut clock = test_clock();
        let started = clock.at;
        let reply = clock.timestamp(Some(4500), started + Duration::from_millis(2), 0);
        assert_eq!(clock.timestamp(None, started, 0), reply - 2000);
        assert_eq!(clock.timestamp(Some(5000), started + Duration::from_millis(4), reply), reply + 500);
    }

    fn rx_timestamps() -> impl FnMut(u32, u64) -> u64 {
        let mut clock = test_clock();
        let started = clock.at;
        let mut last_us = 0;
        move |hardware_ms, elapsed_ms| {
            last_us = clock.timestamp(Some(hardware_ms * 1000), started + Duration::from_millis(elapsed_ms), last_us);
            last_us / 1000
        }
    }

    #[test]
    fn stalled_rx_clock_uses_receipt_time_and_resumes_hardware_timing() {
        let mut timestamp = rx_timestamps();
        assert_eq!(timestamp(150, 0), 1000);
        assert_eq!(timestamp(150, 1), 1000);
        assert_eq!(timestamp(150, 40), 1040);
        assert_eq!(timestamp(150, 70), 1070);
        assert_eq!(timestamp(155, 80), 1080);
        assert_eq!(timestamp(158, 85), 1083);
    }

    #[test]
    fn rx_clock_reanchors_after_the_device_timer_moves_backward() {
        let mut timestamp = rx_timestamps();
        assert_eq!(timestamp(10_000, 0), 1000);
        assert_eq!(timestamp(10_010, 10), 1010);
        assert_eq!(timestamp(1, 15), 1015);
        assert_eq!(timestamp(8, 24), 1022);
    }

    #[test]
    fn missing_controller_clock_uses_c200_reference_for_classical_can() {
        unsafe extern "system" fn unsupported_clock(_: i32, _: i32, _: *mut u8, _: usize) -> i32 {
            -32 // canERR_NOT_IMPLEMENTED
        }

        let settings = ChannelSettings {
            mode: FrameFormat::Classical,
            bitrate: 500_000,
            data_bitrate: None,
            timing: super::super::ChannelTiming {
                nominal: PhaseTiming { sample_point: Some(875), sjw: Some(1) },
                ..Default::default()
            },
            listen_only: false,
        };
        let clock = CanLib::read_clock(unsupported_clock, 0);
        let options = calculated_options(settings, clock.clone(), None).unwrap();
        let selected = options[0];
        assert_eq!(selected.clock_hz, 8_000_000);
        assert_eq!(timing_parameters(selected.nominal), (500_000, 13, 2, 1));
        assert_eq!(c200_registers(selected.nominal), (0x00, 0x1C));

        let reported_clock = calculated_options(settings, Ok(80_000_000), None).unwrap();
        assert_eq!(reported_clock[0].clock_hz, 80_000_000);

        let fd = ChannelSettings { mode: FrameFormat::Fd, ..settings };
        let error = calculated_options(fd, clock, None).unwrap_err();
        assert!(error.contains("CANlib did not report the controller clock"));
        assert!(error.contains("CANlib error -32"));
    }

    #[test]
    fn fd_overrides_apply_to_each_phase_without_replacing_automatic_presets() {
        let timing = PhaseTiming { sample_point: Some(750), sjw: Some(2) };
        assert_eq!(fd_timing(500_000, false, PhaseTiming::default(), None, None).unwrap(), (-1000, 0, 0, 0));
        assert_eq!(fd_timing(500_000, false, timing, Some(80_000_000), None).unwrap(), (500_000, 119, 40, 2));
        assert_eq!(fd_timing(2_000_000, true, timing, Some(80_000_000), None).unwrap(), (2_000_000, 29, 10, 2));
        assert!(fd_timing(2_000_000, true, PhaseTiming { sjw: Some(17), ..timing }, None, None).is_err());
    }

    #[test]
    fn fd_timing_respects_the_adapters_reported_segments_and_sjw() {
        let limits = BusParamLimits {
            version: 2,
            nominal_min: BusParamsTq { phase1: 1, phase2: 2, sjw: 1, prop: 1, prescaler: 1, tq: 0 },
            nominal_max: BusParamsTq { phase1: 32, phase2: 32, sjw: 32, prop: 64, prescaler: 1024, tq: 0 },
            data_min: BusParamsTq { phase1: 1, phase2: 2, sjw: 1, prop: 0, prescaler: 1, tq: 0 },
            data_max: BusParamsTq { phase1: 8, phase2: 8, sjw: 8, prop: 31, prescaler: 1024, tq: 0 },
        };
        let settings = ChannelSettings {
            mode: FrameFormat::Fd,
            bitrate: 500_000,
            data_bitrate: Some(2_000_000),
            timing: Default::default(),
            listen_only: false,
        };
        let nominal_limits = limits.phase(false).unwrap();
        let options = calculated_options(settings, Ok(80_000_000), Some(&limits)).unwrap();
        assert!(!options.is_empty());
        for option in options {
            let prop = nominal_limits.nominal_propagation(option.nominal).unwrap();
            let nominal = BusParamsTq::from_timing(option.nominal, prop);
            let data = BusParamsTq::from_timing(option.data.unwrap(), 0);
            assert!((1..=64).contains(&nominal.prop));
            assert!((nominal.sjw..=32).contains(&nominal.phase1));
            assert!((2..=32).contains(&nominal.phase2));
            assert!((data.sjw..=8).contains(&data.phase1));
            assert!((2..=8).contains(&data.phase2));
            assert_eq!(nominal.prescaler, data.prescaler);
        }

        let target = PhaseTiming { sample_point: Some(800), sjw: Some(2) };
        assert_eq!(fd_timing(2_000_000, true, target, Some(80_000_000), limits.phase(true)).unwrap(), (2_000_000, 7, 2, 2));
        let too_wide = PhaseTiming { sjw: Some(9), ..target };
        assert!(fd_timing(2_000_000, true, too_wide, Some(80_000_000), limits.phase(true)).is_err());
    }

    #[test]
    fn calculated_canlib_timing_encodes_and_checks_the_prescaler() {
        let nominal = BitTiming { bitrate: 500_000, brp: 2, tseg1: 63, tseg2: 16, sjw: 16 };
        let data = BitTiming { bitrate: 2_000_000, brp: 2, tseg1: 15, tseg2: 4, sjw: 4 };
        let encoded_nominal = BusParamsTq::from_timing(nominal, 31);
        let encoded_data = BusParamsTq::from_timing(data, 0);

        assert!(encoded_nominal.phase1 >= encoded_nominal.sjw);
        assert_eq!(encoded_data.prop, 0);
        assert_eq!(encoded_data.prescaler, encoded_nominal.prescaler);
        assert!(encoded_nominal.matches(nominal));
        assert!(encoded_data.matches(data));
        assert!(!BusParamsTq { prescaler: 4, ..encoded_data }.matches(data));
    }

    #[test]
    fn custom_timing_readback_checks_the_requested_fields() {
        let timing = PhaseTiming { sample_point: Some(750), sjw: Some(2) };
        assert!(custom_timing_matches(500_000, timing, (500_000, 11, 4, 2)));
        assert!(!custom_timing_matches(500_000, timing, (500_000, 11, 4, 1)));
        assert!(!custom_timing_matches(500_000, timing, (500_000, 13, 2, 2)));
        assert!(!custom_timing_matches(500_000, timing, (250_000, 11, 4, 2)));
    }
}
