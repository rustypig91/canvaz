use std::sync::{Arc, Mutex};
use std::time::Instant;

use libloading::Library;

use super::{TxConfirmation, TxTracker};
use super::{fd_dlc_to_len, fd_len_to_dlc, rank_timing_options, timing_candidates, BitTiming, BusState, BusStatus, CalculatedTiming, CanBackend, CanFrame, CanOpenError, ChannelCapabilities, ChannelSettings, ChannelTiming, FrameFormat, FrameMetadata, PhaseTiming, RxHandle, TimingLimits, TxHandle};

#[cfg(unix)]
const PCAN_LIB: &str = "libpcanbasic.so";
#[cfg(windows)]
const PCAN_LIB: &str = "PCANBasic.dll";

// ── Type aliases ──────────────────────────────────────────────────────────────

type TPCANHandle = u16;
type TPCANBaudrate = u16;
type TPCANStatus = u32;
type TPCANType = u8;

// ── Channel handle used when no specific channel is required ──────────────────
const PCAN_NONEBUS: TPCANHandle = 0x00;

// ── Constants ──────────────────────────────────────────────────────────────────

const PCAN_ERROR_OK: TPCANStatus = 0x00000;
const PCAN_ERROR_OVERRUN: TPCANStatus = 0x00002;
const PCAN_ERROR_QRCVEMPTY: TPCANStatus = 0x00020;
const PCAN_ERROR_QOVERRUN: TPCANStatus = 0x00040;
const PCAN_ERROR_ILLDATA: TPCANStatus = 0x20000;
const PCAN_ERROR_CAUTION: TPCANStatus = 0x0200_0000;
const PCAN_RX_OVERRUN: TPCANStatus = PCAN_ERROR_OVERRUN | PCAN_ERROR_QOVERRUN;

// Bus-error flags that may be OR'd into an otherwise-valid CAN_Read status.
const PCAN_ERROR_BUSLIGHT: TPCANStatus  = 0x00004;
const PCAN_ERROR_BUSHEAVY: TPCANStatus  = 0x00008;  // = PCAN_ERROR_BUSWARNING
const PCAN_ERROR_BUSOFF: TPCANStatus    = 0x00010;
const PCAN_ERROR_BUSPASSIVE: TPCANStatus = 0x40000;
const PCAN_ERROR_ANYBUSERR: TPCANStatus =
    PCAN_ERROR_BUSLIGHT | PCAN_ERROR_BUSHEAVY | PCAN_ERROR_BUSOFF | PCAN_ERROR_BUSPASSIVE;

// MSGTYPE flags in TPCANMsg
const PCAN_MESSAGE_EXTENDED: u8  = 0x02;
const PCAN_MESSAGE_RTR: u8       = 0x01;
const PCAN_MESSAGE_FD: u8 = 0x04;
const PCAN_MESSAGE_BRS: u8 = 0x08;
const PCAN_MESSAGE_ESI: u8 = 0x10;
const PCAN_FEATURE_FD_CAPABLE: u32 = 0x01;
const PCAN_MESSAGE_ECHO: u8      = 0x20;  // TX echo frame (self-reception)
const PCAN_MESSAGE_ERRFRAME: u8  = 0x40;
const PCAN_MESSAGE_STATUS: u8    = 0x80;

// CAN_GetValue parameters (from PCANBasic.h)
#[allow(dead_code)]
const PCAN_CHANNEL_CONDITION: u8      = 0x0D;
#[allow(dead_code)]
const PCAN_HARDWARE_NAME: u8          = 0x0E;
const PCAN_ATTACHED_CHANNELS_COUNT: u8 = 0x2A;
const PCAN_ATTACHED_CHANNELS: u8      = 0x2B;
const PCAN_BUSSPEED_NOMINAL: u8 = 0x1A;
const PCAN_BUSSPEED_FD: u8 = 0x1B;
const PCAN_BITRATE_INFO_BTR: u8 = 0x18;
const PCAN_BITRATE_INFO_FD: u8 = 0x19;
// CAN_SetValue parameter: listen-only mode (no ACKs, no error frames transmitted).
const PCAN_LISTEN_ONLY: u8 = 0x08;
// CAN_SetValue parameter: deliver bus error frames through CAN_Read
// (msg_type PCAN_MESSAGE_ERRFRAME) instead of suppressing them.
const PCAN_ALLOW_ERROR_FRAMES: u8 = 0x20;
const PCAN_ALLOW_ECHO_FRAMES: u8 = 0x2C;
const PCAN_PARAMETER_OFF: u32 = 0x00;
const PCAN_PARAMETER_ON: u32  = 0x01;

const PCAN_CHANNEL_AVAILABLE: u32 = 0x01;
const PCAN_CHANNEL_OCCUPIED: u32  = 0x02;

// Mirrors TPCANChannelInformation from PCANBasic.h (repr(C), 52 bytes total).
// Layout: u16 + u8 + u8 + u32 + [u8;33] + (3 pad) + u32 + u32 = 52.
const PCAN_HARDWARE_NAME_LEN: usize = 33;

#[repr(C)]
struct TPCANChannelInformation {
    channel_handle: TPCANHandle,
    device_type: u8,
    controller_number: u8,
    device_features: u32,
    device_name: [u8; PCAN_HARDWARE_NAME_LEN],
    device_id: u32,
    channel_condition: u32,
}

// ── Predefined baud rates (SJA1000 BTR0/BTR1) ────────────────────────────────

const PCAN_BAUD_1M: TPCANBaudrate = 0x0014;
const PCAN_BAUD_500K: TPCANBaudrate = 0x001C;
const PCAN_BAUD_250K: TPCANBaudrate = 0x011C;
const PCAN_BAUD_125K: TPCANBaudrate = 0x031C;
const PCAN_BAUD_100K: TPCANBaudrate = 0x432F;
const PCAN_BAUD_50K: TPCANBaudrate = 0x472F;
const PCAN_BAUD_20K: TPCANBaudrate = 0x532F;
const PCAN_BAUD_10K: TPCANBaudrate = 0x672F;
const PCAN_BAUD_5K: TPCANBaudrate = 0x7F7F;

// ── C structures ──────────────────────────────────────────────────────────────

#[repr(C)]
struct TPCANMsg {
    id: u32,
    msg_type: u8,
    len: u8,
    data: [u8; 8],
}

#[repr(C)]
struct TPCANMsgFd {
    id: u32,
    msg_type: u8,
    dlc: u8,
    data: [u8; 64],
}

#[derive(Clone, Copy)]
struct PcanFdApi {
    initialize: FnInitializeFd,
    read: FnReadFd,
    write: FnWriteFd,
}

type FnInitializeFd = unsafe extern "system" fn(TPCANHandle, *const std::ffi::c_char) -> TPCANStatus;
type FnReadFd = unsafe extern "system" fn(TPCANHandle, *mut TPCANMsgFd, *mut u64) -> TPCANStatus;
type FnWriteFd = unsafe extern "system" fn(TPCANHandle, *mut TPCANMsgFd) -> TPCANStatus;

// millis + millis_overflow give the milliseconds since CAN_Initialize, where
// millis wraps at 0xFFFFFFFF. total_ms = millis_overflow * 2^32 + millis.
#[repr(C)]
struct TPCANTimestamp {
    millis: u32,
    millis_overflow: u16,
    micros: u16,
}

impl TPCANTimestamp {
    fn as_micros(&self) -> u64 {
        ((u64::from(self.millis_overflow) << 32) + u64::from(self.millis)) * 1000 + u64::from(self.micros)
    }
}

// ── Function types ────────────────────────────────────────────────────────────

type FnInitialize = unsafe extern "system" fn(TPCANHandle, TPCANBaudrate, TPCANType, u32, u16) -> TPCANStatus;
type FnUninitialize = unsafe extern "system" fn(TPCANHandle) -> TPCANStatus;
type FnRead = unsafe extern "system" fn(TPCANHandle, *mut TPCANMsg, *mut TPCANTimestamp) -> TPCANStatus;
type FnWrite = unsafe extern "system" fn(TPCANHandle, *mut TPCANMsg) -> TPCANStatus;
type FnGetValue = unsafe extern "system" fn(TPCANHandle, u8, *mut u8, u32) -> TPCANStatus;
type FnSetValue = unsafe extern "system" fn(TPCANHandle, u8, *mut u8, u32) -> TPCANStatus;
type FnGetStatus = unsafe extern "system" fn(TPCANHandle) -> TPCANStatus;

// ── Library wrapper ───────────────────────────────────────────────────────────

struct PcanLib {
    _lib: Library,
    initialize: FnInitialize,
    fd: Option<PcanFdApi>,
    uninitialize: FnUninitialize,
    read: FnRead,
    write: FnWrite,
    get_value: FnGetValue,
    set_value: FnSetValue,
    get_status: FnGetStatus,
}

// SAFETY: PCAN-Basic is documented as thread-safe for concurrent CAN_Read +
// CAN_Write on the same handle from different threads.
unsafe impl Send for PcanLib {}
unsafe impl Sync for PcanLib {}

impl PcanLib {
    fn load() -> Result<Arc<Self>, String> {
        // SAFETY: loading named PCAN-Basic symbols with their correct C signatures.
        unsafe {
            let lib = Library::new(PCAN_LIB)
                .map_err(|e| format!("PCAN-Basic ({PCAN_LIB}) not found: {e}"))?;
            macro_rules! sym {
                ($b:literal, $t:ty) => {
                    *lib.get::<$t>($b).map_err(|e| e.to_string())?
                };
            }
            let fd = (|| Some(PcanFdApi {
                initialize: *lib.get(b"CAN_InitializeFD\0").ok()?,
                read: *lib.get(b"CAN_ReadFD\0").ok()?,
                write: *lib.get(b"CAN_WriteFD\0").ok()?,
            }))();
            Ok(Arc::new(Self {
                fd,
                initialize: sym!(b"CAN_Initialize\0", FnInitialize),
                uninitialize: sym!(b"CAN_Uninitialize\0", FnUninitialize),
                read: sym!(b"CAN_Read\0", FnRead),
                write: sym!(b"CAN_Write\0", FnWrite),
                get_value: sym!(b"CAN_GetValue\0", FnGetValue),
                set_value: sym!(b"CAN_SetValue\0", FnSetValue),
                get_status: sym!(b"CAN_GetStatus\0", FnGetStatus),
                _lib: lib,
            }))
        }
    }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

fn pcan_baud(hz: u32) -> Option<TPCANBaudrate> {
    match hz {
        1_000_000 => Some(PCAN_BAUD_1M),
        500_000 => Some(PCAN_BAUD_500K),
        250_000 => Some(PCAN_BAUD_250K),
        125_000 => Some(PCAN_BAUD_125K),
        100_000 => Some(PCAN_BAUD_100K),
        50_000 => Some(PCAN_BAUD_50K),
        20_000 => Some(PCAN_BAUD_20K),
        10_000 => Some(PCAN_BAUD_10K),
        5_000 => Some(PCAN_BAUD_5K),
        _ => None,
    }
}

fn pcan_err(s: TPCANStatus) -> String {
    let desc = match s {
        0x00001 => "TX buffer full",
        PCAN_ERROR_OVERRUN => "RX controller overrun",
        PCAN_ERROR_QOVERRUN => "RX queue overrun",
        PCAN_ERROR_BUSLIGHT => "bus light error",
        PCAN_ERROR_BUSHEAVY => "bus heavy error",
        PCAN_ERROR_BUSOFF => "bus off",
        PCAN_ERROR_BUSPASSIVE => "bus passive",
        0x00020 => "RX queue empty",
        0x00200 => "no driver loaded",
        0x00400 => "hardware in use",
        0x02000 => "resource error",
        0x04000 => "illegal parameter type",
        0x08000 => "illegal parameter value",
        0x10000 => "unknown error",
        0x4000000 => "not initialized",
        _ => "unknown",
    };
    format!("PCAN error 0x{s:05X} ({desc})")
}

fn verify_pcan_bitrates(
    settings: ChannelSettings,
    mut read: impl FnMut(u8) -> Result<u32, TPCANStatus>,
) -> Result<(), String> {
    let mut verify = |parameter, phase, expected| {
        let actual = read(parameter).map_err(|status| {
            format!("Could not verify PCAN {phase} bitrate after a driver warning: {}", pcan_err(status))
        })?;
        if actual != expected {
            return Err(format!("PCAN applied a {phase} bitrate of {actual} bit/s, expected {expected} bit/s"));
        }
        Ok(())
    };
    verify(PCAN_BUSSPEED_NOMINAL, "nominal", settings.bitrate)?;
    if settings.mode == FrameFormat::Fd {
        verify(PCAN_BUSSPEED_FD, "data", settings.data_bitrate()?)?;
    }
    Ok(())
}

/// Returns handle, display name, and device capabilities for every physically connected channel.
/// Uses PCAN_ATTACHED_CHANNELS (PCAN-Basic v4+) which asks the driver for the
/// current list of present devices, rather than probing 32 fixed handles.
fn enumerate_channels(lib: &PcanLib) -> Vec<(TPCANHandle, String, u32)> {
    let mut count: u32 = 0;
    // SAFETY: count is a valid u32; CAN_GetValue writes 4 bytes.
    let s = unsafe {
        (lib.get_value)(PCAN_NONEBUS, PCAN_ATTACHED_CHANNELS_COUNT, &mut count as *mut u32 as *mut u8, 4)
    };
    if s != PCAN_ERROR_OK || count == 0 {
        return Vec::new();
    }

    let struct_size = std::mem::size_of::<TPCANChannelInformation>();
    let total = count as usize * struct_size;
    let mut buf = vec![0u8; total];

    // SAFETY: buf is exactly count * struct_size bytes.
    let s = unsafe {
        (lib.get_value)(PCAN_NONEBUS, PCAN_ATTACHED_CHANNELS, buf.as_mut_ptr(), total as u32)
    };
    if s != PCAN_ERROR_OK {
        return Vec::new();
    }

    (0..count as usize)
        .filter_map(|i| {
            // SAFETY: the buffer contains count complete records. A byte buffer
            // need not be aligned for TPCANChannelInformation.
            let info = unsafe { buf[i * struct_size..].as_ptr().cast::<TPCANChannelInformation>().read_unaligned() };
            if info.channel_condition & (PCAN_CHANNEL_AVAILABLE | PCAN_CHANNEL_OCCUPIED) == 0 {
                return None;
            }
            let len = info.device_name.iter().position(|&b| b == 0).unwrap_or(PCAN_HARDWARE_NAME_LEN);
            let hw_name = String::from_utf8_lossy(&info.device_name[..len]);
            let ch = info.channel_handle;
            let bus: u16 = if ch >= 0x51 { ch - 0x50 } else if ch >= 0x41 { ch - 0x40 } else { ch };
            Some((ch, format!("{hw_name} {bus}"), info.device_features))
        })
        .collect()
}

// ── Shared channel state ──────────────────────────────────────────────────────
//
// A single PCAN channel handle is shared between the TX and RX threads via Arc.
// Only the RX worker reads the driver's queue, including our TX echoes.

fn pcan_echo(timing: &TxTracker, msg: &TPCANMsgFd, micros: u64, at: Instant) {
    if msg.msg_type & (PCAN_MESSAGE_RTR | PCAN_MESSAGE_ERRFRAME) != 0 { return; }
    let fd = msg.msg_type & PCAN_MESSAGE_FD != 0;
    let len = if fd { fd_dlc_to_len(msg.dlc) } else { Some(usize::from(msg.dlc)) };
    timing.confirm(None, |sent| {
        msg.id == sent.can_id && (msg.msg_type & PCAN_MESSAGE_EXTENDED != 0) == sent.is_extended
            && fd == (sent.metadata.format == FrameFormat::Fd)
            && (msg.msg_type & PCAN_MESSAGE_BRS != 0) == sent.metadata.brs
            && len == Some(sent.data.len()) && msg.data[..sent.data.len()] == sent.data
    }, micros, at);
}

struct PcanChannel {
    lib: Arc<PcanLib>,
    handle: TPCANHandle,
    fd: Option<PcanFdApi>,
    timing: Arc<TxTracker>,
}

// SAFETY: PCAN-Basic is thread-safe for concurrent CAN_Read + CAN_Write on the
// same handle from different threads.
unsafe impl Send for PcanChannel {}
unsafe impl Sync for PcanChannel {}

impl Drop for PcanChannel {
    fn drop(&mut self) {
        // SAFETY: handle was opened by open_channel; Drop runs exactly once.
        unsafe { (self.lib.uninitialize)(self.handle); }
    }
}

// ── TX handle ─────────────────────────────────────────────────────────────────

pub(crate) struct PcanTxHandle {
    channel: Arc<PcanChannel>,
    echo: Option<TxConfirmation>,
}

impl TxHandle for PcanTxHandle {
    fn send(&mut self, frame: &mut CanFrame) -> Result<(), String> {
        let ch = &self.channel;
        frame.validate_transmit()?;
        let len = frame.data.len();
        let id_flag = if frame.is_extended { PCAN_MESSAGE_EXTENDED } else { 0 };
        let (s, api, started) = if let Some(fd) = ch.fd {
            let mut msg = TPCANMsgFd { id: frame.can_id, msg_type: id_flag, dlc: len as u8, data: [0; 64] };
            if frame.metadata.format == FrameFormat::Fd {
                msg.msg_type |= PCAN_MESSAGE_FD;
                if frame.metadata.brs { msg.msg_type |= PCAN_MESSAGE_BRS; }
                msg.dlc = fd_len_to_dlc(len).ok_or("Invalid CAN FD payload length")?;
            }
            msg.data[..len].copy_from_slice(&frame.data);
            self.echo = ch.timing.register(frame);
            let started = Instant::now();
            (unsafe { (fd.write)(ch.handle, &mut msg) }, "CAN_WriteFD", started)
        } else {
            if frame.metadata.format == FrameFormat::Fd { return Err("PCAN channel requires CAN frames".into()); }
            let mut msg = TPCANMsg { id: frame.can_id, msg_type: id_flag, len: len as u8, data: [0; 8] };
            msg.data[..len].copy_from_slice(&frame.data);
            self.echo = ch.timing.register(frame);
            let started = Instant::now();
            (unsafe { (ch.lib.write)(ch.handle, &mut msg) }, "CAN_Write", started)
        };
        if s != PCAN_ERROR_OK {
            if let Some(echo) = self.echo.take() { echo.cancel(); }
            return Err(format!("{api} failed: {}", pcan_err(s)));
        }
        ch.timing.clock.host.stamp(frame, started);
        Ok(())
    }

    fn take_confirmation(&mut self) -> Option<TxConfirmation> {
        self.echo.take()
    }

    fn close(&mut self) {}
}

// ── RX handle ─────────────────────────────────────────────────────────────────

pub(crate) struct PcanRxHandle {
    channel: Arc<PcanChannel>,
}

unsafe impl Send for PcanRxHandle {}

impl RxHandle for PcanRxHandle {
    fn receive(&mut self, timeout_ms: u64) -> Result<Option<CanFrame>, String> {
        let ch = &self.channel;
        if let Some(fd) = ch.fd {
            Self::receive_pcan_frame(timeout_ms, &ch.timing, "CAN_ReadFD", |msg| {
                let mut micros = 0u64;
                let status = unsafe { (fd.read)(ch.handle, msg, &mut micros) };
                (status, micros)
            })
        } else {
            Self::receive_pcan_frame(timeout_ms, &ch.timing, "CAN_Read", |msg| {
                let mut classic = TPCANMsg { id: msg.id, msg_type: 0, len: 0, data: [0; 8] };
                let mut ts = TPCANTimestamp { millis: 0, millis_overflow: 0, micros: 0 };
                let status = unsafe { (ch.lib.read)(ch.handle, &mut classic, &mut ts) };
                msg.id = classic.id;
                msg.msg_type = classic.msg_type;
                msg.dlc = classic.len;
                msg.data[..8].copy_from_slice(&classic.data);
                (status, ts.as_micros())
            })
        }
    }

    fn poll_status(&mut self) -> Option<BusStatus> {
        let ch = &self.channel;
        // SAFETY: handle is a valid initialized channel.
        let s = unsafe { (ch.lib.get_status)(ch.handle) };
        Some(BusStatus {
            bus_state: Some(pcan_bus_state(s)),
            ..BusStatus::default()
        })
    }

    fn close(&mut self) {}
}

impl PcanRxHandle {
    fn receive_pcan_frame(
        timeout_ms: u64,
        timing: &TxTracker,
        api: &str,
        mut read: impl FnMut(&mut TPCANMsgFd) -> (TPCANStatus, u64),
    ) -> Result<Option<CanFrame>, String> {
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);

        loop {
            let mut msg = TPCANMsgFd { id: u32::MAX, msg_type: 0, dlc: 0, data: [0; 64] };
            let (s, hw_us) = read(&mut msg);
            let received_at = Instant::now();
            let mut s_primary = s & !PCAN_ERROR_ANYBUSERR;
            // A bus state can be reported without a frame in the output buffer.
            if s != PCAN_ERROR_OK && s_primary == PCAN_ERROR_OK && msg.id == u32::MAX && msg.msg_type == 0 {
                s_primary = PCAN_ERROR_QRCVEMPTY;
            }
            let is_status = msg.msg_type & PCAN_MESSAGE_STATUS != 0;
            let status = if is_status {
                // Some driver versions report the status only in the message.
                s_primary | u32::from_be_bytes(msg.data[..4].try_into().unwrap())
            } else {
                s_primary
            };
            if status & PCAN_RX_OVERRUN != 0 && s_primary & !(PCAN_RX_OVERRUN | PCAN_ERROR_QRCVEMPTY) == 0 {
                // Echoes share this queue and have no send ID. A lost echo
                // makes subsequent identical writes impossible to distinguish.
                if !timing.pending.lock().unwrap().is_empty() {
                    timing.fallback();
                }
                let mut notice = CanFrame {
                    metadata: Default::default(),
                    can_id: 0,
                    is_extended: false,
                    data: Vec::new(),
                    timestamp_ms: None,
                    error: Some("PCAN receive overrun: frames were dropped".into()),
                };
                timing.clock.host.stamp(&mut notice, received_at);
                return Ok(Some(notice));
            }

            // Other status frames are covered by bus polling.
            if !is_status && s_primary == PCAN_ERROR_OK && msg.msg_type & PCAN_MESSAGE_ECHO != 0 {
                pcan_echo(timing, &msg, hw_us, received_at);
            }
            let skip = is_status
                || (s_primary == PCAN_ERROR_OK && msg.msg_type & (PCAN_MESSAGE_RTR | PCAN_MESSAGE_ECHO) != 0);
            if skip {
                if std::time::Instant::now() >= deadline {
                    return Ok(None);
                }
                continue;
            }
            if s_primary == PCAN_ERROR_OK {
                let fd_frame = msg.msg_type & PCAN_MESSAGE_FD != 0 && msg.msg_type & PCAN_MESSAGE_ERRFRAME == 0;
                let len = if fd_frame {
                    fd_dlc_to_len(msg.dlc).ok_or_else(|| format!("PCAN returned invalid CAN FD DLC {}", msg.dlc))?
                } else { usize::from(msg.dlc).min(8) };
                let error = msg.msg_type & PCAN_MESSAGE_ERRFRAME != 0;
                let mut frame = CanFrame {
                    metadata: if fd_frame {
                        FrameMetadata::fd(msg.msg_type & PCAN_MESSAGE_BRS != 0, msg.msg_type & PCAN_MESSAGE_ESI != 0)
                    } else { FrameMetadata::default() },
                    can_id: if error { 0 } else { msg.id },
                    is_extended: !error && (msg.msg_type & PCAN_MESSAGE_EXTENDED) != 0,
                    data: msg.data[..len].to_vec(),
                    timestamp_ms: None,
                    error: error.then(|| "Bus error frame".to_string()),
                };
                timing.clock.stamp_rx(&mut frame, hw_us, received_at);
                return Ok(Some(frame));
            } else if s_primary & !(PCAN_ERROR_QRCVEMPTY | PCAN_ERROR_ILLDATA) == 0 {
                if std::time::Instant::now() >= deadline {
                    return Ok(None);
                }
                // ILLDATA indicates a discarded frame. Check the next queued
                // frame immediately and only wait when the queue is empty.
                if s_primary & PCAN_ERROR_QRCVEMPTY != 0 {
                    std::thread::sleep(std::time::Duration::from_millis(1));
                }
            } else {
                return Err(format!("{api} failed: {}", pcan_err(s)));
            }
        }
    }
}

fn pcan_bus_state(status: TPCANStatus) -> BusState {
    if status & PCAN_ERROR_BUSOFF != 0 {
        BusState::BusOff
    } else if status & PCAN_ERROR_BUSPASSIVE != 0 {
        BusState::Passive
    } else if status & (PCAN_ERROR_BUSLIGHT | PCAN_ERROR_BUSHEAVY) != 0 {
        BusState::Warning
    } else {
        BusState::Active
    }
}

// ── Backend ───────────────────────────────────────────────────────────────────

pub struct PcanBackend {
    lib: Arc<PcanLib>,
    // Configured channels retain their indices while attached devices change.
    channel_ids: Mutex<Vec<(TPCANHandle, String)>>,
}

impl PcanBackend {
    pub fn new() -> Result<Self, String> {
        Ok(Self { lib: PcanLib::load()?, channel_ids: Mutex::new(Vec::new()) })
    }

    fn find_channel(&self, index: u8) -> Option<(TPCANHandle, u32)> {
        let (handle, name) = self.channel_ids.lock().unwrap().get(usize::from(index))?.clone();
        enumerate_channels(&self.lib).into_iter().find_map(|(current, current_name, features)| {
            (current == handle && current_name == name).then_some((handle, features))
        })
    }
}

fn index_pcan_channels(
    known: &mut Vec<(TPCANHandle, String)>,
    attached: Vec<(TPCANHandle, String, u32)>,
) -> Vec<(u8, String)> {
    attached.into_iter().filter_map(|(handle, name, _)| {
        let index = known.iter()
            .position(|(known_handle, known_name)| *known_handle == handle && known_name == &name)
            .unwrap_or(known.len());
        let index = u8::try_from(index).ok()?;
        if usize::from(index) == known.len() {
            known.push((handle, name.clone()));
        }
        Some((index, name))
    }).collect()
}

impl CanBackend for PcanBackend {
    fn list_channels(&self) -> Vec<(u8, String)> {
        let attached = enumerate_channels(&self.lib);
        index_pcan_channels(&mut self.channel_ids.lock().unwrap(), attached)
    }

    fn reinitialize(&self) {
        self.channel_ids.lock().unwrap().clear();
    }

    fn capabilities(&self, index: u8) -> ChannelCapabilities {
        let (fd, fd_limitation) = if self.lib.fd.is_none() {
            (Some(false), Some("Installed PCAN-Basic driver does not expose CAN FD"))
        } else {
            let fd = self.find_channel(index).map(|(_, features)| features & PCAN_FEATURE_FD_CAPABLE != 0);
            (fd, (fd == Some(false)).then_some("This PCAN adapter does not support CAN FD"))
        };
        ChannelCapabilities { fd, external_timing: false, fd_limitation }
    }

    fn timing_options(&self, index: u8, settings: ChannelSettings) -> Result<Vec<CalculatedTiming>, String> {
        self.find_channel(index).ok_or("PCAN channel is no longer available")?;
        if settings.mode == FrameFormat::Fd {
            Ok(pcan_fd_options(settings.bitrate, settings.data_bitrate()?, settings.timing))
        } else {
            Ok(rank_timing_options(8_000_000, &pcan_classical_candidates(settings.bitrate, settings.timing.nominal), None, false))
        }
    }

    fn open_channel(
        &mut self,
        index: u8,
        settings: ChannelSettings,
        _admin_password: Option<&str>,
    ) -> Result<(Box<dyn TxHandle>, Box<dyn RxHandle>), CanOpenError> {
        let bitrate = settings.bitrate;
        let listen_only = settings.listen_only;
        let fd = if settings.mode == FrameFormat::Fd {
            let api = self.lib.fd.ok_or("Installed PCAN-Basic driver does not expose CAN FD")?;
            let timing = if let Some(selected) = settings.timing.calculated {
                format_pcan_fd_timing(selected)?
            } else {
                pcan_fd_bitrate(bitrate, settings.data_bitrate()?, settings.timing)?
            };
            Some((api, timing))
        } else {
            None
        };
        let baud = if fd.is_some() {
            0
        } else if let Some(selected) = settings.timing.calculated {
            pcan_registers(selected.nominal)
        } else if settings.timing.nominal.is_auto() {
            pcan_baud(bitrate).ok_or_else(|| format!(
                "Unsupported PCAN baud rate {bitrate} bps (supported: 5k, 10k, 20k, 50k, 100k, 125k, 250k, 500k, 1M)"
            ))?
        } else {
            pcan_classical_timing(bitrate, settings.timing.nominal)
                .ok_or_else(|| format!("Cannot compute PCAN nominal timing for {bitrate} bps with these settings"))?
        };

        let (pcan_handle, features) = self.find_channel(index).ok_or_else(|| {
            CanOpenError::ChannelIndexOutOfRange(format!("PCAN channel {index} is no longer available"))
        })?;
        if fd.is_some() && features & PCAN_FEATURE_FD_CAPABLE == 0 {
            return Err("This PCAN adapter does not support CAN FD".into());
        }

        // Uninitialize first in case the channel was left open by a previous
        // crash. CAN_Uninitialize on an already-closed channel is a no-op.
        let lib = Arc::clone(&self.lib);
        unsafe { (lib.uninitialize)(pcan_handle) };

        // PCAN_LISTEN_ONLY must be set before CAN_Initialize — it configures
        // the driver's transmit path at initialization time.
        let mut listen_only_val: u32 = if listen_only { PCAN_PARAMETER_ON } else { PCAN_PARAMETER_OFF };
        let s = unsafe { (lib.set_value)(pcan_handle, PCAN_LISTEN_ONLY, &mut listen_only_val as *mut u32 as *mut u8, 4) };
        if s & !PCAN_ERROR_ANYBUSERR != PCAN_ERROR_OK {
            let reason = format!("CAN_SetValue(PCAN_LISTEN_ONLY) failed: {}", pcan_err(s));
            if listen_only { return Err(reason.into()); }
            log::warn!("{reason}");
        }

        let (s, api) = match &fd {
            Some((api, timing)) => (unsafe { (api.initialize)(pcan_handle, timing.as_ptr()) }, "CAN_InitializeFD"),
            None => (unsafe { (lib.initialize)(pcan_handle, baud, 0, 0, 0) }, "CAN_Initialize"),
        };
        if s & !(PCAN_ERROR_ANYBUSERR | PCAN_ERROR_CAUTION) != PCAN_ERROR_OK {
            return Err(format!("{api} failed: {}", pcan_err(s)).into());
        }
        if s & PCAN_ERROR_CAUTION != 0 || !settings.timing.is_auto() {
            // Confirm requested overrides even when initialization reports
            // success. Linux can also report CAUTION before the bus is active.
            let read_number = |parameter| {
                let mut value = 0u32;
                let status = unsafe {
                    (lib.get_value)(pcan_handle, parameter, (&mut value as *mut u32).cast(), size_of::<u32>() as u32)
                };
                if status == PCAN_ERROR_OK { Ok(value) } else { Err(status) }
            };
            let verified = verify_pcan_bitrates(settings, read_number).and_then(|()| {
                if settings.timing.is_auto() { return Ok(()); }
                let read = |parameter, buffer: &mut [u8]| unsafe {
                    (lib.get_value)(pcan_handle, parameter, buffer.as_mut_ptr(), buffer.len() as u32) == PCAN_ERROR_OK
                };
                let matches = if let Some((_, requested)) = &fd {
                    let mut reported = [0; 256];
                    read(PCAN_BITRATE_INFO_FD, &mut reported)
                        && std::ffi::CStr::from_bytes_until_nul(&reported).ok().is_some_and(|reported| {
                            settings.timing.calculated.map_or_else(
                                || pcan_fd_overrides_match(settings.timing, requested, reported),
                                |selected| pcan_fd_timing_matches(selected, reported),
                            )
                        })
                } else {
                    read_number(PCAN_BITRATE_INFO_BTR) == Ok(u32::from(baud))
                };
                if matches { Ok(()) } else { Err("PCAN could not verify the requested bit timing".into()) }
            });
            if let Err(reason) = verified {
                let cleanup = unsafe { (lib.uninitialize)(pcan_handle) };
                if cleanup != PCAN_ERROR_OK {
                    return Err(format!("{reason}. CAN_Uninitialize could not release it ({})", pcan_err(cleanup)).into());
                }
                return Err(reason.into());
            }
            if s & PCAN_ERROR_CAUTION != 0 {
                log::warn!("{api} returned CAUTION with the requested bitrates applied");
            }
        }

        // Ask the driver to deliver bus error frames through CAN_Read (as
        // PCAN_MESSAGE_ERRFRAME) — off by default. Requires an initialized
        // channel, so this comes after CAN_Initialize.
        let mut err_frames_val: u32 = PCAN_PARAMETER_ON;
        let s = unsafe { (lib.set_value)(pcan_handle, PCAN_ALLOW_ERROR_FRAMES, &mut err_frames_val as *mut u32 as *mut u8, 4) };
        if s & !PCAN_ERROR_ANYBUSERR != PCAN_ERROR_OK {
            log::warn!("CAN_SetValue(PCAN_ALLOW_ERROR_FRAMES) failed: {} — error frames will not be shown", pcan_err(s));
        }

        let mut enable = PCAN_PARAMETER_ON;
        let hardware = settings.listen_only || unsafe {
            (lib.set_value)(pcan_handle, PCAN_ALLOW_ECHO_FRAMES, (&mut enable as *mut u32).cast(), 4)
        } == PCAN_ERROR_OK;
        if !hardware {
            log::debug!("PCAN TX echoes unsupported, using host timestamps");
        }
        let timing = TxTracker::new(hardware, None);
        let channel = Arc::new(PcanChannel { lib, handle: pcan_handle, fd: fd.map(|(api, _)| api), timing });

        Ok((
            Box::new(PcanTxHandle { channel: Arc::clone(&channel), echo: None }),
            Box::new(PcanRxHandle { channel }),
        ))
    }
}


fn pcan_classical_timing(bitrate: u32, timing: PhaseTiming) -> Option<TPCANBaudrate> {
    pcan_classical_candidates(bitrate, timing).first().map(|(timing, _)| pcan_registers(*timing))
}

fn pcan_classical_candidates(bitrate: u32, timing: PhaseTiming) -> Vec<super::RankedTiming> {
    let default_sample_point = pcan_baud(bitrate).map_or(875, |baud| {
        let sample = (baud & 0x0F) + 2;
        let tseg2 = ((baud >> 4) & 0x07) + 1;
        sample * 1000 / (sample + tseg2)
    });
    let timing = PhaseTiming { sjw: timing.sjw.or(Some(1)), ..timing };
    // The SJA1000 divides its 16 MHz oscillator by two before the prescaler.
    timing_candidates(8_000_000, bitrate, TimingLimits::from_max((64, 16, 8, 4)), timing, default_sample_point)
}

fn pcan_registers(BitTiming { brp, tseg1, tseg2, sjw, .. }: BitTiming) -> TPCANBaudrate {
    let btr0 = ((sjw - 1) << 6) | (brp - 1);
    let btr1 = ((tseg2 - 1) << 4) | (tseg1 - 1);
    ((btr0 << 8) | btr1) as u16
}

fn pcan_fd_options(nominal: u32, data: u32, timing: ChannelTiming) -> Vec<CalculatedTiming> {
    // Stay within FD timing limits of older PEAK controllers as well as
    // newer hardware. Use a common clock for both phases.
    [80, 60, 40, 30, 24, 20].into_iter().filter_map(|mhz| {
        let clock = mhz * 1_000_000;
        let nominal = timing_candidates(clock, nominal, TimingLimits::from_max((1024, 64, 16, 16)), timing.nominal, 800);
        let data = timing_candidates(clock, data, TimingLimits::from_max((1024, 16, 8, 4)), timing.data, 800);
        let (_, nominal_error) = *nominal.first()?;
        let (_, data_error) = *data.first()?;
        let error = timing.nominal.sample_point.map_or(0.0, |_| nominal_error)
            + timing.data.sample_point.map_or(0.0, |_| data_error);
        Some(((clock, nominal, data), error))
    }).min_by(|(_, a), (_, b)| a.total_cmp(b))
        .map_or_else(Vec::new, |((clock, nominal, data), _)| rank_timing_options(clock, &nominal, Some(&data), false))
}

fn pcan_fd_bitrate(nominal: u32, data: u32, timing: ChannelTiming) -> Result<std::ffi::CString, String> {
    let selected = pcan_fd_options(nominal, data, timing).into_iter().next()
        .ok_or_else(|| format!("Cannot compute PCAN CAN FD timing for {nominal} bps nominal and {data} bps data with these settings"))?;
    format_pcan_fd_timing(selected)
}

fn format_pcan_fd_timing(selected: CalculatedTiming) -> Result<std::ffi::CString, String> {
    let clock = selected.clock_hz / 1_000_000;
    let BitTiming { brp: nom_brp, tseg1: nom_tseg1, tseg2: nom_tseg2, sjw: nom_sjw, .. } = selected.nominal;
    let BitTiming { brp: data_brp, tseg1: data_tseg1, tseg2: data_tseg2, sjw: data_sjw, .. } =
        selected.data.ok_or("PCAN FD requires a calculated data phase")?;
    let timing = format!(
        "f_clock_mhz={clock},nom_brp={nom_brp},nom_tseg1={nom_tseg1},nom_tseg2={nom_tseg2},nom_sjw={nom_sjw},\
        data_brp={data_brp},data_tseg1={data_tseg1},data_tseg2={data_tseg2},data_sjw={data_sjw}"
    );
    std::ffi::CString::new(timing).map_err(|e| e.to_string())
}

fn pcan_fd_overrides_match(timing: ChannelTiming, requested: &std::ffi::CStr, reported: &std::ffi::CStr) -> bool {
    let read = pcan_timing_value;
    let matches = |phase: PhaseTiming, tseg1: &str, tseg2: &str, sjw: &str| {
        let sample_point = |value| {
            let sample = f64::from(read(value, tseg1)?) + 1.0;
            Some(sample / (sample + f64::from(read(value, tseg2)?)))
        };
        (phase.sample_point.is_none() || sample_point(requested).is_some_and(|point| sample_point(reported) == Some(point)))
            && (phase.sjw.is_none() || read(reported, sjw) == phase.sjw)
    };
    matches(timing.nominal, "nom_tseg1", "nom_tseg2", "nom_sjw")
        && matches(timing.data, "data_tseg1", "data_tseg2", "data_sjw")
}

fn pcan_timing_value(source: &std::ffi::CStr, key: &str) -> Option<u32> {
    source.to_str().ok()?.split(',').find_map(|field| {
        let (name, value) = field.split_once('=')?;
        (name.trim() == key).then(|| value.trim().parse::<u32>().ok()).flatten()
    })
}

fn pcan_fd_timing_matches(selected: CalculatedTiming, reported: &std::ffi::CStr) -> bool {
    let clock = pcan_timing_value(reported, "f_clock")
        .or_else(|| pcan_timing_value(reported, "f_clock_mhz")?.checked_mul(1_000_000));
    let matches = |prefix: &str, phase: BitTiming| {
        [("brp", phase.brp), ("tseg1", phase.tseg1), ("tseg2", phase.tseg2), ("sjw", phase.sjw)]
            .into_iter().all(|(name, value)| pcan_timing_value(reported, &format!("{prefix}_{name}")) == Some(value))
    };
    clock == Some(selected.clock_hz) && matches("nom", selected.nominal)
        && selected.data.is_some_and(|data| matches("data", data))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calculated_fd_options_rank_exact_rate_pairs_and_carry_through_to_the_driver() {
        let options = pcan_fd_options(500_000, 2_000_000, ChannelTiming::default());
        assert_eq!(options.len(), 5);
        assert_ne!(options[0], options[1]);
        for &option in &options {
            let data = option.data.unwrap();
            for phase in [option.nominal, data] {
                assert_eq!(phase.bitrate * phase.brp * (1 + phase.tseg1 + phase.tseg2), option.clock_hz);
            }
            let config = format_pcan_fd_timing(option).unwrap();
            assert!(pcan_fd_timing_matches(option, &config));
            let altered = std::ffi::CString::new(config.to_str().unwrap().replace(
                &format!("data_brp={}", data.brp), "data_brp=999",
            )).unwrap();
            assert!(!pcan_fd_timing_matches(option, &altered));
        }
    }

    #[test]
    fn custom_timing_encodes_classical_registers_and_independent_fd_phases() {
        let nominal = PhaseTiming { sample_point: Some(750), sjw: Some(2) };
        assert_eq!(pcan_classical_timing(500_000, nominal), Some(0x403A));
        assert_eq!(pcan_classical_timing(500_000, PhaseTiming { sjw: Some(5), ..nominal }), None);

        let timing = ChannelTiming { nominal, data: PhaseTiming { sample_point: Some(875), sjw: Some(1) }, calculated: None };
        let requested = pcan_fd_bitrate(500_000, 2_000_000, timing).unwrap();
        assert!(pcan_fd_overrides_match(timing, &requested, &requested));
        let values = requested.to_str().unwrap();
        assert!(values.ends_with("data_brp=5,data_tseg1=6,data_tseg2=1,data_sjw=1"));
        let different_sjw = std::ffi::CString::new(values.replace("nom_sjw=2", "nom_sjw=1")).unwrap();
        assert!(!pcan_fd_overrides_match(timing, &requested, &different_sjw));
    }

    #[test]
    fn pcan_indices_follow_registered_channels_across_discovery_changes() {
        let mut known = Vec::new();
        let fd = (0x51, "PCAN-USB FD 1".into(), PCAN_FEATURE_FD_CAPABLE);
        let classical = (0x52, "PCAN-USB 2".into(), 0);
        assert_eq!(index_pcan_channels(&mut known, vec![fd.clone(), classical.clone()]),
            [(0, fd.1.clone()), (1, classical.1.clone())]);
        assert_eq!(index_pcan_channels(&mut known, vec![classical.clone(), fd.clone()]),
            [(1, classical.1.clone()), (0, fd.1.clone())]);
        assert_eq!(index_pcan_channels(&mut known, vec![classical]), [(1, "PCAN-USB 2".into())]);
        assert_eq!(known[0], (fd.0, fd.1));
    }

    #[test]
    fn initializing_with_caution_requires_the_requested_pcan_bitrates() {
        let settings = ChannelSettings {
            mode: FrameFormat::Fd, bitrate: 500_000, data_bitrate: Some(2_000_000), timing: Default::default(), listen_only: true,
        };
        let rates = |parameter| match parameter {
            PCAN_BUSSPEED_NOMINAL => Ok(500_000),
            PCAN_BUSSPEED_FD => Ok(2_000_000),
            _ => unreachable!(),
        };
        assert!(verify_pcan_bitrates(settings, rates).is_ok());
        let different_data_rate = |parameter| {
            if parameter == PCAN_BUSSPEED_FD { Ok(4_000_000) } else { rates(parameter) }
        };
        assert!(verify_pcan_bitrates(settings, different_data_rate).unwrap_err().contains("4000000"));
        assert!(verify_pcan_bitrates(settings, |_| Err(0x08000)).unwrap_err().contains("Could not verify"));

        let classical = ChannelSettings { mode: FrameFormat::Classical, data_bitrate: None, ..settings };
        assert!(verify_pcan_bitrates(classical, |parameter| {
            assert_eq!(parameter, PCAN_BUSSPEED_NOMINAL);
            Ok(500_000)
        }).is_ok());
    }

    #[test]
    fn pcan_capture_reports_overruns_and_continues_reading() {
        const PCAN_ERROR_INITIALIZE: TPCANStatus = 0x0400_0000;
        let timing = TxTracker::new(false, None);
        let mut records = [
            (PCAN_ERROR_OVERRUN, Some(PCAN_ERROR_OVERRUN)),
            (PCAN_ERROR_OK, Some(PCAN_ERROR_OVERRUN)),
            (PCAN_ERROR_QOVERRUN | PCAN_ERROR_QRCVEMPTY, None),
            (PCAN_ERROR_BUSHEAVY, Some(PCAN_ERROR_BUSHEAVY)),
            (PCAN_ERROR_OK, None),
            (PCAN_ERROR_INITIALIZE, None),
        ].into_iter();
        let mut read = |msg: &mut TPCANMsgFd| {
            let (status, message_status) = records.next().unwrap();
            if let Some(message_status) = message_status {
                msg.msg_type = PCAN_MESSAGE_STATUS;
                // A status frame's own DLC is unspecified.
                msg.data[..4].copy_from_slice(&message_status.to_be_bytes());
            } else if status == PCAN_ERROR_OK {
                msg.id = 0x123;
                msg.msg_type = PCAN_MESSAGE_FD | PCAN_MESSAGE_BRS | PCAN_MESSAGE_EXTENDED;
                msg.dlc = 9;
                msg.data[..12].fill(0xAB);
            }
            (status, 1)
        };

        for _ in 0..3 {
            let notice = PcanRxHandle::receive_pcan_frame(100, &timing, "CAN_ReadFD", &mut read).unwrap().unwrap();
            assert_eq!(notice.error.as_deref(), Some("PCAN receive overrun: frames were dropped"));
            assert_eq!(notice.metadata.format, FrameFormat::Classical);
            assert!(notice.metadata.timestamp_sub_ms_us.is_some());
            assert!(timing.clock.anchor.lock().unwrap().is_none());
            assert!(notice.data.is_empty());
        }
        let frame = PcanRxHandle::receive_pcan_frame(100, &timing, "CAN_ReadFD", &mut read).unwrap().unwrap();
        assert_eq!(frame.can_id, 0x123);
        assert!(frame.is_extended);
        assert_eq!((frame.metadata.format, frame.metadata.brs, frame.metadata.esi), (FrameFormat::Fd, true, false));
        assert_eq!(frame.metadata.sample_timestamp_ms, frame.timestamp_ms);
        assert_eq!(frame.data, [0xAB; 12]);
        let failure = PcanRxHandle::receive_pcan_frame(100, &timing, "CAN_ReadFD", read).unwrap_err();
        assert!(failure.contains("not initialized"));
    }

    #[test]
    fn pcan_overrun_cannot_shift_echoes_between_identical_writes() {
        let timing = TxTracker::new(true, None);
        let mut frame = CanFrame {
            can_id: 0x123, is_extended: false, data: vec![42], metadata: Default::default(),
            timestamp_ms: Some(100), error: None,
        };
        let first = timing.register(&frame).unwrap();
        let second = timing.register(&frame).unwrap();
        let notice = PcanRxHandle::receive_pcan_frame(0, &timing, "CAN_Read", |_| {
            (PCAN_ERROR_QOVERRUN, 0)
        }).unwrap().unwrap();
        assert!(notice.error.is_some());
        // The first echo was dropped. The surviving echo belongs to the second write.
        let echo = PcanRxHandle::receive_pcan_frame(0, &timing, "CAN_Read", |msg| {
            msg.id = 0x123;
            msg.msg_type = PCAN_MESSAGE_ECHO;
            msg.dlc = 1;
            msg.data[0] = 42;
            (PCAN_ERROR_OK, 1200)
        }).unwrap();
        assert!(echo.is_none());
        for confirmation in [first, second] {
            assert!(confirmation.resolve(&mut frame, false));
            assert_eq!(frame.timestamp_ms, Some(100));
        }
        assert!(timing.register(&frame).is_none());
    }

    #[test]
    fn pcan_classical_timestamp_includes_overflow_and_micros() {
        let before = TPCANTimestamp { millis: u32::MAX, millis_overflow: 1, micros: 983 };
        let after = TPCANTimestamp { millis: 0, millis_overflow: 2, micros: 22 };
        assert_eq!(after.as_micros() - before.as_micros(), 39);
    }

    #[test]
    fn pcan_only_matching_echo_dates_tx_even_when_reply_is_read_first() {
        for fd in [false, true] {
            let timing = TxTracker::new(true, None);
            let mut tx = CanFrame {
                can_id: 0x123, is_extended: fd, data: vec![42; if fd { 12 } else { 8 }],
                metadata: if fd { FrameMetadata::fd(true, false) } else { FrameMetadata::default() },
                timestamp_ms: None, error: None,
            };
            let echo = timing.register(&tx).unwrap();
            let flags = if fd { PCAN_MESSAGE_FD | PCAN_MESSAGE_BRS | PCAN_MESSAGE_EXTENDED } else { 0 };
            let mut queue = [
                (flags, 42, 10_021), // Same data from a peer must remain RX.
                (flags | PCAN_MESSAGE_ECHO, 43, 9_000),
                (flags | PCAN_MESSAGE_ECHO, 42, 9_990),
                (flags, 44, 10_200),
            ].into_iter();
            let mut read = |msg: &mut TPCANMsgFd| {
                let (flags, byte, time) = queue.next().unwrap();
                msg.id = 0x123;
                msg.msg_type = flags;
                msg.dlc = if fd { 9 } else { 8 };
                msg.data.fill(byte);
                (PCAN_ERROR_OK, time)
            };
            let reply = PcanRxHandle::receive_pcan_frame(100, &timing, "read", &mut read).unwrap().unwrap();
            let next = PcanRxHandle::receive_pcan_frame(100, &timing, "read", read).unwrap().unwrap();
            assert!(echo.resolve(&mut tx, false));
            let us = |f: &CanFrame| f.timestamp_ms.unwrap() * 1000 + u64::from(f.metadata.timestamp_sub_ms_us.unwrap());
            assert_eq!(us(&reply) - us(&tx), 31);
            assert_eq!(us(&next) - us(&tx), 210);
            assert_eq!(next.data[0], 44);
        }
    }

    #[test]
    fn pcan_burst_matches_reordered_echoes_and_repeated_frames_once() {
        let tracker = TxTracker::new(true, None);
        let sent = CanFrame {
            can_id: 0x123, is_extended: false, data: vec![42], metadata: Default::default(),
            timestamp_ms: None, error: None,
        };
        let first = tracker.register(&sent).unwrap();
        tracker.register(&sent).unwrap().cancel(); // Rejected write.
        let second = tracker.register(&CanFrame { can_id: 0x100, ..sent.clone() }).unwrap();
        let third = tracker.register(&sent).unwrap();
        let echo = |id, time| pcan_echo(&tracker, &TPCANMsgFd {
            id, msg_type: PCAN_MESSAGE_ECHO, dlc: 1, data: [42; 64],
        }, time, tracker.clock.host.start);
        echo(0x100, 1000);
        echo(0x123, 1100);
        assert!(!third.resolve(&mut sent.clone(), false));
        echo(0x123, 1200);
        for (c, offset) in [(first, 100), (second, 0), (third, 200)] {
            assert_eq!(c.stamp.timestamp.get().copied(), Some((tracker.clock.host.epoch_us + offset, 0)));
        }
        assert!(tracker.pending.lock().unwrap().is_empty());
    }

    #[test]
    fn pcan_missing_echo_switches_both_directions_to_host_until_reopen() {
        let timing = TxTracker::new(true, None);
        let mut tx = CanFrame {
            can_id: 1, is_extended: false, data: vec![], metadata: Default::default(),
            timestamp_ms: None, error: None,
        };
        let echo = timing.register(&tx).unwrap();
        timing.clock.host.stamp(&mut tx, timing.clock.host.start);
        assert!(!echo.resolve(&mut tx, false));
        assert!(echo.resolve(&mut tx, true));
        assert_eq!(tx.timestamp_ms, Some(timing.clock.host.epoch_us / 1000));
        assert!(timing.register(&tx).is_none());
        let mut rx = tx.clone();
        timing.clock.stamp_rx(&mut rx, 1000, timing.clock.host.start);
        timing.clock.stamp_rx(&mut rx, 10_000_000, timing.clock.host.start + std::time::Duration::from_millis(5));
        assert_eq!(rx.timestamp_ms.unwrap() - tx.timestamp_ms.unwrap(), 5);
        assert!(rx.metadata.sample_timestamp_ms.is_some());
        let reopened = TxTracker::new(true, None);
        assert!(reopened.register(&tx).is_some());
        assert!(reopened.clock.anchor.lock().unwrap().is_none());
    }

    #[test]
    fn pcan_receive_keeps_microsecond_spacing() {
        let timing = TxTracker::new(true, None);
        let receive = |micros| {
            let frame = PcanRxHandle::receive_pcan_frame(100, &timing, "CAN_ReadFD", |msg| {
                msg.id = 0x123;
                (PCAN_ERROR_OK, micros)
            }).unwrap().unwrap();
            frame.timestamp_ms.unwrap() * 1000 + u64::from(frame.metadata.timestamp_sub_ms_us.unwrap_or(0))
        };
        let first = receive(9_980);
        assert_eq!(receive(10_023) - first, 43);
    }

    #[test]
    fn pcan_echo_is_skipped_and_device_clock_changes_do_not_reorder_trace() {
        let timing = TxTracker::new(false, None);
        let host = timing.clock.host;
        let mut queue = [(0, 9_000_000), (PCAN_MESSAGE_ECHO, 8_500_000), (PCAN_MESSAGE_ERRFRAME, 8_000_000)].into_iter();
        let mut read = |msg: &mut TPCANMsgFd| {
            let (flags, ts) = queue.next().unwrap();
            msg.id = 0x123;
            msg.msg_type = flags;
            (PCAN_ERROR_OK, ts)
        };
        let first = PcanRxHandle::receive_pcan_frame(100, &timing, "CAN_Read", &mut read).unwrap().unwrap();
        let mut tx = first.clone();
        let started = Instant::now();
        let error = PcanRxHandle::receive_pcan_frame(100, &timing, "CAN_Read", read).unwrap().unwrap();
        host.stamp(&mut tx, started);
        let time = |f: &CanFrame| (f.timestamp_ms.unwrap(), f.metadata.timestamp_sub_ms_us.unwrap());
        assert!(time(&first) <= time(&tx) && time(&tx) <= time(&error));
        assert!(tx.metadata.sample_timestamp_ms.is_none());
        assert!(error.error.is_some());
        assert_eq!(error.metadata.sample_timestamp_ms.unwrap() + 1000, first.metadata.sample_timestamp_ms.unwrap());
    }

    #[test]
    fn pcan_bus_state_without_a_message_does_not_create_a_zero_id_frame() {
        let timing = TxTracker::new(false, None);
        let idle = PcanRxHandle::receive_pcan_frame(0, &timing, "CAN_ReadFD", |_| (PCAN_ERROR_BUSOFF, 0)).unwrap();
        assert!(idle.is_none());
        assert!(timing.clock.anchor.lock().unwrap().is_none());

        let frame = PcanRxHandle::receive_pcan_frame(0, &timing, "CAN_ReadFD", |msg| {
            msg.id = 0;
            (PCAN_ERROR_BUSHEAVY, 0)
        }).unwrap().unwrap();
        assert_eq!(frame.can_id, 0);
        assert!(frame.data.is_empty());
    }

    #[test]
    fn pcan_bus_warning_is_distinct_from_error_passive() {
        assert_eq!(pcan_bus_state(PCAN_ERROR_BUSHEAVY), BusState::Warning);
        assert_eq!(pcan_bus_state(PCAN_ERROR_BUSHEAVY | PCAN_ERROR_BUSPASSIVE), BusState::Passive);
        assert_eq!(pcan_bus_state(PCAN_ERROR_BUSPASSIVE | PCAN_ERROR_BUSOFF), BusState::BusOff);
    }

    #[test]
    fn default_fd_rates_fit_older_peak_controller_limits() {
        let timing = pcan_fd_bitrate(500_000, 2_000_000, ChannelTiming::default()).unwrap();
        assert_eq!(timing.to_str().unwrap(),
            "f_clock_mhz=80,nom_brp=2,nom_tseg1=63,nom_tseg2=16,nom_sjw=16,data_brp=2,data_tseg1=15,data_tseg2=4,data_sjw=4");
        assert!(pcan_fd_bitrate(500_000, 8_000_000, ChannelTiming::default()).is_ok());
        assert!(pcan_fd_bitrate(0, 2_000_000, ChannelTiming::default()).is_err());
    }
}
