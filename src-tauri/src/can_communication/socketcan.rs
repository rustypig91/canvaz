use std::io::{IoSliceMut, Write as _};
use std::os::fd::{AsFd, AsRawFd, BorrowedFd};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use nix::libc;
#[cfg(test)]
use nix::poll::{poll, PollFd, PollFlags};
use nix::sys::socket::{recvmsg, ControlMessageOwned, MsgFlags};
use nix::sys::time::TimeSpec;
use socketcan::embedded_can::{ExtendedId, Id, StandardId};
use socketcan::frame::FdFlags;
use socketcan::nl::InterfaceCanParams;
use socketcan::{SOF_TIMESTAMPING_OPT_CMSG, SOF_TIMESTAMPING_RAW_HARDWARE, SOF_TIMESTAMPING_RX_HARDWARE, SOF_TIMESTAMPING_TX_HARDWARE};
use socketcan::{CanAnyFrame, CanDataFrame, CanError, CanFdFrame, CanFdSocket, CanInterface, CanSocket, EmbeddedFrame, Frame, Socket, SocketOptions};

use super::{rank_timing_options, timing_candidates, BitTiming, BusState, BusStatus, CalculatedTiming, CanBackend, CanFrame, CanOpenError, ChannelCapabilities, ChannelSettings, FrameFormat, FrameMetadata, TxConfirmation, TxRecords, TxTracker, PhaseTiming, RankedTiming, RxHandle, TimingLimits, TxHandle};

const CAN_FD_MTU: u32 = 72;

enum SocketCanSocket {
    Classical(CanSocket),
    Fd(CanFdSocket),
}

impl SocketCanSocket {
    fn read_frame(&self) -> std::io::Result<(CanAnyFrame, Option<u64>)> {
        let (frame, stamps) = match self {
            Self::Classical(socket) => socket.read_frame_with_timestamps().map(|(frame, ts)| (frame.into(), ts)),
            Self::Fd(socket) => socket.read_frame_with_timestamps(),
        }?;
        Ok((frame, stamps.hw.map(|ts| ts.as_micros() as u64)))
    }

    fn set_timestamping(&self, flags: u32) -> std::io::Result<()> {
        match self {
            Self::Classical(socket) => socket.set_timestamping(flags),
            Self::Fd(socket) => socket.set_timestamping(flags),
        }
    }

    fn fd(&self) -> BorrowedFd<'_> {
        match self {
            Self::Classical(socket) => socket.as_fd(),
            Self::Fd(socket) => socket.as_fd(),
        }
    }

    fn write_frame(&self, frame: &CanAnyFrame) -> std::io::Result<()> {
        match (self, frame) {
            (Self::Classical(socket), CanAnyFrame::Normal(frame)) => socket.write_frame(frame),
            (Self::Fd(socket), frame) => socket.write_frame(frame),
            _ => Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "SocketCAN channel requires Classical CAN data frames")),
        }
    }
}

// Linux returns the original CAN packet with a TX timestamp on the socket's
// error queue. Ignore padding, the kernel's FDF bit and the controller's ESI.
fn matches_tx(packet: &[u8], frame: &CanFrame) -> bool {
    let fd = frame.metadata.format == FrameFormat::Fd;
    let id = frame.can_id | if frame.is_extended { socketcan::frame::CAN_EFF_FLAG } else { 0 };
    packet.len() == (if fd { CAN_FD_MTU as usize } else { 16 })
        && packet[..4] == id.to_ne_bytes()
        && usize::from(packet[4]) == frame.data.len()
        && (!fd || (packet[5] & FdFlags::BRS.bits() != 0) == frame.metadata.brs)
        && packet.get(8..8 + frame.data.len()) == Some(frame.data.as_slice())
}

impl TxRecords for SocketCanSocket {
    fn drain(&self, tracker: &TxTracker) {
        let mut packet = [0; CAN_FD_MTU as usize];
        // Never block a capture callback or touch the normal RX queue.
        for _ in 0..super::MAX_TX_CONFIRMATIONS {
            let Some((bytes, raw, id)) = read_tx_record(self.fd(), &mut packet) else { break };
            let Some(us) = hardware_us(raw) else {
                tracker.fallback();
                break;
            };
            tracker.confirm(Some(id), |sent| matches_tx(&packet[..bytes], sent), us, Instant::now());
        }
    }

    fn disable(&self) {
        let _ = self.set_timestamping(0);
    }
}

// nix exposes SCM_CAN_RAW_ERRQUEUE as an opaque unknown message. Walk the
// aligned Linux control headers to read sock_extended_err.ee_data safely.
fn tx_record_id(mut control: &[u8]) -> Option<u32> {
    const SCM_CAN_RAW_ERRQUEUE: i32 = 1;
    let header = size_of::<libc::cmsghdr>();
    let word = size_of::<usize>();
    while control.len() >= header {
        let len = usize::from_ne_bytes(control[..word].try_into().ok()?);
        let data = control.get(header..len)?;
        let level = i32::from_ne_bytes(control[word..word + 4].try_into().ok()?);
        let kind = i32::from_ne_bytes(control[word + 4..word + 8].try_into().ok()?);
        if level == socketcan::socket::SOL_CAN_RAW && kind == SCM_CAN_RAW_ERRQUEUE {
            if *data.get(std::mem::offset_of!(libc::sock_extended_err, ee_origin))? != libc::SO_EE_ORIGIN_TIMESTAMPING {
                return None;
            }
            let offset = std::mem::offset_of!(libc::sock_extended_err, ee_data);
            return Some(u32::from_ne_bytes(data.get(offset..offset + 4)?.try_into().ok()?));
        }
        control = control.get(len.next_multiple_of(word)..)?;
    }
    None
}

fn read_tx_record(fd: BorrowedFd<'_>, packet: &mut [u8]) -> Option<(usize, TimeSpec, u32)> {
    let mut control = vec![0; 128];
    let mut iov = [IoSliceMut::new(packet)];
    let msg = recvmsg::<()>(fd.as_raw_fd(), &mut iov, Some(&mut control),
        MsgFlags::MSG_ERRQUEUE | MsgFlags::MSG_DONTWAIT).ok()?;
    let bytes = msg.bytes;
    let raw = msg.cmsgs().ok()?.find_map(|cmsg| match cmsg {
        ControlMessageOwned::ScmTimestampsns(ts) => Some(ts.hw_raw),
        _ => None,
    })?;
    Some((bytes, raw, tx_record_id(&control)?))
}

fn hardware_us(raw: TimeSpec) -> Option<u64> {
    let time = Duration::new(raw.tv_sec().try_into().ok()?, raw.tv_nsec().try_into().ok()?);
    (!time.is_zero()).then_some(time.as_micros() as u64)
}

// Error-frame class bits in the error frame's CAN id (linux/can/error.h).
const CAN_ERR_CRTL: u32 = 0x0000_0004; // controller problems; detail in data[1]
const CAN_ERR_BUSOFF: u32 = 0x0000_0040;
const CAN_ERR_RESTARTED: u32 = 0x0000_0100;
const CAN_ERR_CNT: u32 = 0x0000_0200; // TEC/REC in data[6]/data[7]

// data[1] detail bits of a CAN_ERR_CRTL error frame.
const CAN_ERR_CRTL_RX_WARNING: u8 = 0x04;
const CAN_ERR_CRTL_TX_WARNING: u8 = 0x08;
const CAN_ERR_CRTL_RX_PASSIVE: u8 = 0x10;
const CAN_ERR_CRTL_TX_PASSIVE: u8 = 0x20;
const CAN_ERR_CRTL_ACTIVE: u8 = 0x40;

// ── RX handle ─────────────────────────────────────────────────────────────────

pub(crate) struct SocketCanRxHandle {
    socket: Arc<SocketCanSocket>,
    timing: Arc<TxTracker>,
    configured_timeout_ms: u64,
    /// Latest controller state gleaned from kernel error frames. SocketCAN has
    /// no polling API for this on a plain RAW socket, so the state is only as
    /// fresh as the last error frame (the kernel emits one on each state
    /// change, so a healthy-again bus is reported too via CRTL_ACTIVE).
    last_status: BusStatus,
}

impl RxHandle for SocketCanRxHandle {
    fn receive(&mut self, timeout_ms: u64) -> Result<Option<CanFrame>, String> {
        if self.configured_timeout_ms != timeout_ms {
            let timeout = Duration::from_millis(timeout_ms);
            match self.socket.as_ref() {
                SocketCanSocket::Classical(socket) => socket.set_read_timeout(timeout),
                SocketCanSocket::Fd(socket) => socket.set_read_timeout(timeout),
            }.map_err(|e| format!("set_read_timeout failed: {e}"))?;
            self.configured_timeout_ms = timeout_ms;
        }
        let received = self.socket.read_frame();
        let at = Instant::now();
        let (received, hw_us) = match received {
            Ok(pair) => pair,
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => return Ok(None),
            Err(e) => return Err(e.to_string()),
        };
        let mut frame = match received {
            CanAnyFrame::Normal(df) => CanFrame {
                metadata: Default::default(),
                can_id: df.raw_id(),
                is_extended: df.is_extended(),
                data: df.data().to_vec(),
                timestamp_ms: None,
                error: None,
            },
            CanAnyFrame::Fd(fd) => CanFrame {
                metadata: FrameMetadata::fd(fd.is_brs(), fd.is_esi()),
                can_id: fd.raw_id(),
                is_extended: fd.is_extended(),
                data: fd.data().to_vec(),
                timestamp_ms: None,
                error: None,
            },
            CanAnyFrame::Error(ef) => {
                let bits = ef.error_bits();
                let data = ef.data().to_vec();
                self.update_status(bits, &data);
                let desc = format!("{}", CanError::from(ef));
                CanFrame {
                    metadata: Default::default(),
                    can_id: 0,
                    is_extended: false,
                    data,
                    timestamp_ms: None,
                    error: Some(desc),
                }
            }
            _ => return Ok(None),
        };
        if let Some(us) = hw_us {
            self.timing.clock.stamp_rx(&mut frame, us, at);
        } else {
            // Kernel-generated controller notices may have no device time.
            if frame.error.is_none() { self.timing.fallback(); }
            self.timing.clock.host.stamp(&mut frame, at);
        }
        Ok(Some(frame))
    }

    fn poll_status(&mut self) -> Option<BusStatus> {
        // Report only once something is known — before the first error frame
        // there is nothing to say (and most captures never see one).
        (self.last_status.bus_state.is_some() || self.last_status.tx_err.is_some()).then_some(self.last_status)
    }

    fn close(&mut self) {}
}

impl SocketCanRxHandle {
    fn update_status(&mut self, bits: u32, data: &[u8]) {
        if bits & CAN_ERR_BUSOFF != 0 {
            self.last_status.bus_state = Some(BusState::BusOff);
        } else if bits & CAN_ERR_RESTARTED != 0 {
            self.last_status.bus_state = Some(BusState::Active);
        } else if bits & CAN_ERR_CRTL != 0 {
            if let Some(&d) = data.get(1) {
                if d & (CAN_ERR_CRTL_RX_PASSIVE | CAN_ERR_CRTL_TX_PASSIVE) != 0 {
                    self.last_status.bus_state = Some(BusState::Passive);
                } else if d & (CAN_ERR_CRTL_RX_WARNING | CAN_ERR_CRTL_TX_WARNING) != 0 {
                    self.last_status.bus_state = Some(BusState::Warning);
                } else if d & CAN_ERR_CRTL_ACTIVE != 0 {
                    self.last_status.bus_state = Some(BusState::Active);
                }
            }
        }
        // Kernels ≥ 5.16 piggyback the error counters on every error frame.
        if bits & CAN_ERR_CNT != 0 {
            self.last_status.tx_err = data.get(6).map(|&b| b as u32);
            self.last_status.rx_err = data.get(7).map(|&b| b as u32);
        }
    }
}

// ── TX handle ─────────────────────────────────────────────────────────────────

pub(crate) struct SocketCanTxHandle {
    socket: Arc<SocketCanSocket>,
    timing: Arc<TxTracker>,
    confirmation: Option<TxConfirmation>,
}

impl TxHandle for SocketCanTxHandle {
    fn send(&mut self, frame: &mut CanFrame) -> Result<(), String> {
        let id = if frame.is_extended {
            ExtendedId::new(frame.can_id).map(Id::from)
        } else {
            u16::try_from(frame.can_id).ok().and_then(StandardId::new).map(Id::from)
        }.ok_or("Invalid CAN identifier")?;
        let native = match frame.metadata.format {
            FrameFormat::Classical => CanDataFrame::new(id, &frame.data).map(CanAnyFrame::Normal),
            FrameFormat::Fd => {
                let flags = if frame.metadata.brs { FdFlags::BRS } else { FdFlags::empty() };
                CanFdFrame::with_flags(id, &frame.data, flags).map(CanAnyFrame::Fd)
            }
        }.ok_or("Failed to build SocketCAN frame")?;
        self.confirmation = self.timing.register(frame);
        let started = Instant::now();
        if let Err(e) = self.socket.write_frame(&native) {
            // A failed send may or may not have consumed a kernel timestamp ID.
            if self.confirmation.take().is_some() { self.timing.fallback(); }
            return Err(format!("Write failed: {e}"));
        }
        self.timing.clock.host.stamp(frame, started);
        Ok(())
    }

    fn take_confirmation(&mut self) -> Option<TxConfirmation> {
        self.confirmation.take()
    }

    fn close(&mut self) {}
}

// ── Backend ───────────────────────────────────────────────────────────────────

#[derive(Default)]
pub struct SocketCanBackend {
    // Registered handles use these indices for both opening and routing frames.
    // Keep each slot tied to its name across hot-plug and enumeration changes.
    channel_names: Mutex<Vec<String>>,
}

impl SocketCanBackend {
    fn index_interfaces(&self, names: impl IntoIterator<Item = String>) -> Vec<(u8, String)> {
        let mut known = self.channel_names.lock().unwrap();
        names.into_iter().filter_map(|name| {
            let index = known.iter().position(|existing| existing == &name).unwrap_or(known.len());
            let index = u8::try_from(index).ok()?;
            if usize::from(index) == known.len() {
                known.push(name.clone());
            }
            Some((index, name))
        }).collect()
    }

    fn channel_name(&self, index: u8) -> Option<String> {
        self.channel_names.lock().unwrap().get(usize::from(index)).cloned()
    }
}

impl CanBackend for SocketCanBackend {
    fn list_channels(&self) -> Vec<(u8, String)> {
        let mut channels = can_links("can");
        for name in can_links("vcan") {
            if !channels.contains(&name) {
                channels.push(name);
            }
        }
        self.index_interfaces(channels)
    }

    fn reinitialize(&self) {
        self.channel_names.lock().unwrap().clear();
    }

    fn capabilities(&self, index: u8) -> ChannelCapabilities {
        let Some(name) = self.channel_name(index) else {
            return ChannelCapabilities { fd: None, external_timing: false, fd_limitation: None };
        };
        if is_vcan(&name) {
            // MTU can be changed independently of Canvaz; report the exact
            // constraint when opening, so a new configuration is retryable.
            return ChannelCapabilities { fd: Some(true), external_timing: true, fd_limitation: None };
        }
        let fd = socketcan_fd_capability(&name);
        ChannelCapabilities {
            fd, external_timing: false,
            fd_limitation: (fd == Some(false)).then_some("This SocketCAN interface or driver does not support ISO CAN FD"),
        }
    }

    fn timing_options(&self, index: u8, settings: ChannelSettings) -> Result<Vec<CalculatedTiming>, String> {
        let name = self.channel_name(index).ok_or("Unknown SocketCAN interface")?;
        let controller = controller_params(&name)?;
        let clock = controller.clock.filter(|clock| clock.freq > 0)
            .ok_or("SocketCAN did not report the controller clock")?.freq;
        let nominal = socketcan_candidates(clock, settings.bitrate, settings.timing.nominal,
            controller.bit_timing_const.ok_or("SocketCAN did not report nominal timing limits")?);
        let data = if settings.mode == FrameFormat::Fd {
            Some(socketcan_candidates(clock, settings.data_bitrate()?, settings.timing.data,
                controller.data_bit_timing_const.ok_or("SocketCAN did not report data-phase timing limits")?))
        } else {
            None
        };
        Ok(rank_timing_options(clock, &nominal, data.as_deref(), false))
    }

    fn open_channel(
        &mut self,
        index: u8,
        settings: ChannelSettings,
        admin_password: Option<&str>,
    ) -> Result<(Box<dyn TxHandle>, Box<dyn RxHandle>), CanOpenError> {
        let name = self.channel_name(index).ok_or_else(|| {
            CanOpenError::ChannelIndexOutOfRange(format!("Unknown SocketCAN channel index {index}"))
        })?;

        let details = link_details(&name).ok_or_else(|| format!("Cannot inspect SocketCAN interface '{name}'"))?;
        let virtual_link = is_vcan_details(&details);
        let fd = settings.mode == FrameFormat::Fd;
        if virtual_link && fd && !link_mtu(&details).is_some_and(|mtu| mtu >= CAN_FD_MTU) {
            return Err(format!("Virtual interface '{name}' requires an MTU of at least {CAN_FD_MTU} for CAN FD").into());
        }

        // Share one raw socket to avoid receiving our own TX entries as RX.
        let open_socket = || {
            let open_error = |e| CanOpenError::Other(format!("Failed to open SocketCAN on '{name}': {e}"));
            if fd {
                let socket = CanFdSocket::open(&name).map_err(open_error)?;
                enable_error_frames(&socket, &name);
                Ok(SocketCanSocket::Fd(socket))
            } else {
                let socket = CanSocket::open(&name).map_err(open_error)?;
                enable_error_frames(&socket, &name);
                Ok(SocketCanSocket::Classical(socket))
            }
        };
        let run_ip = |args: &[&str]| run_ip_auto(args, admin_password);
        let controller = if !virtual_link && settings.timing.calculated.is_none()
            && (settings.timing.nominal.sjw.is_some() || settings.timing.data.sjw.is_some())
        {
            controller_params(&name).ok()
        } else {
            None
        };
        let socket = if !virtual_link && !configured_timing_matches(&details, settings, controller.as_ref()) {
            open_reconfigured_socket(&name, &details, settings, controller.as_ref(), run_ip, || link_details(&name), open_socket)?
        } else if link_is_up(&details) {
            open_socket()?
        } else {
            open_inactive_socket(&name, run_ip, open_socket)?
        };
        let socket = Arc::new(socket);
        let flags = SOF_TIMESTAMPING_RAW_HARDWARE | SOF_TIMESTAMPING_RX_HARDWARE | SOF_TIMESTAMPING_OPT_CMSG
            | if settings.listen_only { 0 } else { SOF_TIMESTAMPING_TX_HARDWARE | libc::SOF_TIMESTAMPING_OPT_ID };
        // Drivers may support timestamps without implementing ethtool queries.
        // Verify actual records on first use, leaving interface settings alone.
        let timing = TxTracker::new(!virtual_link && socket.set_timestamping(flags).is_ok(), Some(socket.clone()));

        Ok((
            Box::new(SocketCanTxHandle { socket: Arc::clone(&socket), timing: timing.clone(), confirmation: None }),
            Box::new(SocketCanRxHandle {
                socket,
                timing,
                configured_timeout_ms: 0,
                last_status: BusStatus::default(),
            }),
        ))
    }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/// Try running `ip <args>`. If the command fails with a permission error and no
/// password was supplied, return `PasswordRequired`. If a password is supplied,
/// retry under `sudo -S`.
fn run_ip_auto(args: &[&str], admin_password: Option<&str>) -> Result<(), CanOpenError> {
    match run_ip(args, None) {
        Ok(()) => Ok(()),
        Err(e) if e.starts_with("needs-sudo:") => match admin_password {
            Some(pw) => run_ip(args, Some(pw)).map_err(CanOpenError::Other),
            None => Err(CanOpenError::PasswordRequired),
        },
        Err(e) => Err(CanOpenError::Other(e)),
    }
}

fn is_perm(msg: &str) -> bool {
    let lo = msg.to_lowercase();
    lo.contains("operation not permitted") || lo.contains("permission denied")
}

fn run_ip(args: &[&str], sudo_password: Option<&str>) -> Result<(), String> {
    if let Some(pass) = sudo_password {
        let mut child = std::process::Command::new("sudo")
            .arg("-S")
            .arg("ip")
            .args(args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed to spawn sudo: {e}"))?;
        if let Some(stdin) = child.stdin.as_mut() {
            let _ = writeln!(stdin, "{pass}");
        }
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        if out.status.success() {
            return Ok(());
        }
        let raw = String::from_utf8_lossy(&out.stderr);
        let msg = raw
            .lines()
            .filter(|l| {
                let lo = l.to_lowercase();
                !lo.contains("[sudo]") && !lo.starts_with("password")
            })
            .collect::<Vec<_>>()
            .join("\n");
        Err(if msg.trim().is_empty() {
            raw.trim().to_string()
        } else {
            msg.trim().to_string()
        })
    } else {
        let out = std::process::Command::new("ip")
            .args(args)
            .output()
            .map_err(|e| format!("Failed to run 'ip': {e}"))?;
        if out.status.success() {
            return Ok(());
        }
        let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if is_perm(&msg) { format!("needs-sudo: {msg}") } else { msg })
    }
}

fn can_links(kind: &str) -> Vec<String> {
    let Ok(output) = std::process::Command::new("ip").args(["-o", "link", "show", "type", kind]).output() else {
        return Vec::new();
    };
    if !output.status.success() { return Vec::new(); }
    String::from_utf8_lossy(&output.stdout).lines()
        .filter_map(|line| line.split_whitespace().nth(1)?.strip_suffix(':').map(str::to_string))
        .collect()
}

// Recent iproute2 reports supported and fixed controller modes in JSON.
fn socketcan_fd_capability(name: &str) -> Option<bool> {
    let output = std::process::Command::new("ip").args(["-json", "-details", "link", "show", "dev", name]).output().ok()?;
    if !output.status.success() { return None; }
    let links: serde_json::Value = serde_json::from_slice(&output.stdout).ok()?;
    let info = &links[0]["linkinfo"]["info_data"];
    let has_mode = |modes: &[serde_json::Value], name: &str| modes.iter().any(|flag| flag.as_str() == Some(name));
    let fixed = info["ctrlmode_static"].as_array();
    if fixed.is_some_and(|modes| has_mode(modes, "FD-NON-ISO")) { return Some(false); }
    if fixed.is_some_and(|modes| has_mode(modes, "FD")) { return Some(true); }
    info["ctrlmode_supported"].as_array().map(|modes| has_mode(modes, "FD"))
}

fn is_vcan(name: &str) -> bool {
    link_details(name).is_some_and(|details| is_vcan_details(&details))
}

fn is_vcan_details(details: &str) -> bool {
    details.lines().skip(1).any(|line| line.split_whitespace().next() == Some("vcan"))
}

fn link_mtu(details: &str) -> Option<u32> {
    let mut fields = details.lines().next()?.split_whitespace();
    fields.find(|field| *field == "mtu")?;
    fields.next()?.parse().ok()
}

fn link_details(name: &str) -> Option<String> {
    let output = std::process::Command::new("ip").args(["-details", "link", "show", "dev", name]).output().ok()?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

fn enable_error_frames(socket: &impl SocketOptions, name: &str) {
    if let Err(e) = socket.set_error_filter_accept_all() {
        log::warn!("set_error_filter failed on '{name}': {e} — error frames will not be shown");
    }
}

fn controller_flag(details: &str, expected: &str) -> bool {
    details.lines()
        .filter_map(|line| line.trim().strip_prefix("can <"))
        .filter_map(|line| line.split_once('>'))
        .any(|(flags, _)| flags.split(',').any(|flag| flag.trim() == expected))
}

fn link_is_up(details: &str) -> bool {
    details.lines().next().and_then(|line| line.split_once('<'))
        .and_then(|(_, rest)| rest.split_once('>')).is_some_and(|(flags, _)| flags.split(',').any(|flag| flag == "UP"))
}

fn timing_fields<'a>(details: &'a str, key: &str) -> Option<Vec<&'a str>> {
    details.lines().find_map(|line| {
        let mut fields = line.split_whitespace();
        let field = fields.next()?;
        if field != key {
            return None;
        }
        let value = fields.next()?;
        value.parse::<u32>().ok()?;
        Some([field, value].into_iter().chain(fields).collect())
    })
}

fn controller_params(name: &str) -> Result<InterfaceCanParams, String> {
    let interface = CanInterface::open(name).map_err(|error| format!("Cannot find '{name}': {error}"))?;
    interface.details().map(|details| details.can).map_err(|error| format!("Cannot read timing limits on '{name}': {error}"))
}

fn configured_timing_matches(details: &str, settings: ChannelSettings, controller: Option<&InterfaceCanParams>) -> bool {
    configured_mode_matches(details, settings) && bitrates_match(details, settings)
        && SocketCanPhase::Nominal.configured(details, settings, controller)
        && SocketCanPhase::Data.configured(details, settings, controller)
}

fn configured_bitrate(details: &str, key: &str) -> Option<u32> {
    timing_fields(details, key).and_then(|fields| fields[1].parse().ok())
}

fn fd_mode_matches(details: &str, settings: ChannelSettings) -> bool {
    let fd = settings.mode == FrameFormat::Fd;
    controller_flag(details, "FD") == fd && (!fd || !controller_flag(details, "FD-NON-ISO"))
}

fn configured_mode_matches(details: &str, settings: ChannelSettings) -> bool {
    controller_flag(details, "LISTEN-ONLY") == settings.listen_only && fd_mode_matches(details, settings)
}

fn bitrates_match(details: &str, settings: ChannelSettings) -> bool {
    configured_bitrate(details, "bitrate") == Some(settings.bitrate)
        && (settings.mode != FrameFormat::Fd || configured_bitrate(details, "dbitrate") == settings.data_bitrate().ok())
}

#[derive(Clone, Copy)]
enum SocketCanPhase {
    Nominal,
    Data,
}

fn socketcan_candidates(clock: u32, bitrate: u32, timing: PhaseTiming, limits: socketcan::nl::CanBitTimingConst) -> Vec<RankedTiming> {
    let default_sample_point = match bitrate {
        0..=500_000 => 875,
        500_001..=800_000 => 800,
        _ => 750,
    };
    timing_candidates(clock, bitrate, TimingLimits {
        brp: (limits.brp_min, limits.brp_max),
        tseg1: (limits.tseg1_min, limits.tseg1_max),
        tseg2: (limits.tseg2_min, limits.tseg2_max),
        brp_inc: limits.brp_inc,
        max_sjw: limits.sjw_max,
        min_prop: 0,
    }, timing, default_sample_point)
}

impl SocketCanPhase {
    fn keys(self) -> (&'static str, &'static str, &'static str, &'static str) {
        match self {
            Self::Nominal => ("bitrate", "sample-point", "tq", "sjw"),
            Self::Data => ("dbitrate", "dsample-point", "dtq", "dsjw"),
        }
    }

    fn parameter<'a>(details: &'a str, field: &str, key: &str) -> Option<&'a str> {
        timing_fields(details, field)?.windows(2).find_map(|pair| (pair[0] == key).then_some(pair[1]))
    }

    fn exact_keys(self) -> [&'static str; 6] {
        match self {
            Self::Nominal => ["tq", "prop-seg", "phase-seg1", "phase-seg2", "sjw", "brp"],
            Self::Data => ["dtq", "dprop-seg", "dphase-seg1", "dphase-seg2", "dsjw", "dbrp"],
        }
    }

    fn exact_timing(self, settings: ChannelSettings) -> Option<(u32, BitTiming)> {
        let selected = settings.timing.calculated?;
        let timing = match self {
            Self::Nominal => selected.nominal,
            Self::Data => selected.data?,
        };
        Some((selected.clock_hz, timing))
    }

    fn matches(self, details: &str, settings: ChannelSettings, allow_rounding: bool) -> bool {
        if let Some((clock, requested)) = self.exact_timing(settings) {
            return self.matches_explicit(details, clock, requested);
        }
        let timing = match self {
            Self::Nominal => settings.timing.nominal,
            Self::Data => settings.timing.data,
        };
        self.overrides_match(details, timing, allow_rounding)
    }

    fn matches_explicit(self, details: &str, clock: u32, requested: BitTiming) -> bool {
        let [quantum, prop, phase1, phase2, sjw, brp] = self.exact_keys();
        let read = |key| Self::parameter(details, quantum, key).and_then(|value| value.parse::<u32>().ok());
        // Older iproute2 versions omit the prescaler from the readback.
        let prescaler_matches = match Self::parameter(details, quantum, brp) {
            Some(value) => value.parse::<u32>().ok() == Some(requested.brp),
            None => timing_fields(details, quantum).and_then(|fields| fields[1].parse::<u64>().ok()).is_some_and(|ns| {
                let scaled = u64::from(requested.brp) * 1_000_000_000;
                let clock = u64::from(clock);
                clock > 0 && (ns == scaled / clock || ns == (scaled + clock / 2) / clock)
            }),
        };
        read(prop).zip(read(phase1)).and_then(|(prop, phase1)| prop.checked_add(phase1)) == Some(requested.tseg1)
            && read(phase2) == Some(requested.tseg2)
            && read(sjw) == Some(requested.sjw)
            && prescaler_matches
    }

    fn configured(self, details: &str, settings: ChannelSettings, controller: Option<&InterfaceCanParams>) -> bool {
        // Reuse the same rounded sample points that verification accepts after
        // configuration. Otherwise each Start would reconfigure the link.
        self.matches(details, settings, true) || (settings.timing.calculated.is_none()
            && controller.and_then(|controller| self.solve_sjw(controller, settings))
                .is_some_and(|(clock, timing)| self.matches_explicit(details, clock, timing)))
    }

    fn configure_args(self, settings: ChannelSettings, controller: Option<&InterfaceCanParams>) -> Result<Vec<String>, String> {
        if let Some((clock, timing)) = self.exact_timing(settings)
            .or_else(|| controller.and_then(|controller| self.solve_sjw(controller, settings)))
        {
            return Ok(self.explicit_args(clock, timing));
        }
        let (bitrate, timing) = match self {
            Self::Nominal => (settings.bitrate, settings.timing.nominal),
            Self::Data => (settings.data_bitrate()?, settings.timing.data),
        };
        Ok(self.rate_args(bitrate, timing))
    }

    fn solve_sjw(self, controller: &InterfaceCanParams, settings: ChannelSettings) -> Option<(u32, BitTiming)> {
        let (bitrate, timing, limits) = match self {
            Self::Nominal => (settings.bitrate, settings.timing.nominal, controller.bit_timing_const?),
            Self::Data => (settings.data_bitrate().ok()?, settings.timing.data, controller.data_bit_timing_const?),
        };
        timing.sjw?;
        let clock = controller.clock.filter(|clock| clock.freq > 0)?.freq;
        // The kernel chooses the segments without considering the requested SJW.
        // Solve for both together when the driver reports its timing limits.
        let (timing, _) = socketcan_candidates(clock, bitrate, timing, limits).into_iter().next()?;
        Some((clock, timing))
    }

    fn explicit_args(self, clock: u32, timing: BitTiming) -> Vec<String> {
        let [quantum, prop, phase1, phase2, sjw, _] = self.exact_keys();
        let clock = u64::from(clock);
        let nanoseconds = (u64::from(timing.brp) * 1_000_000_000 + clock / 2) / clock;
        let propagation = (timing.tseg1 / 2).min(timing.tseg1 - timing.sjw);
        vec![
            quantum.into(), nanoseconds.to_string(), prop.into(), propagation.to_string(),
            phase1.into(), (timing.tseg1 - propagation).to_string(),
            phase2.into(), timing.tseg2.to_string(), sjw.into(), timing.sjw.to_string(),
        ]
    }

    fn sjw_matches(self, details: &str, timing: PhaseTiming) -> bool {
        let (_, _, quantum, sjw) = self.keys();
        timing.sjw.is_none_or(|value| {
            Self::parameter(details, quantum, sjw).and_then(|value| value.parse().ok()) == Some(value)
        })
    }

    fn overrides_match(self, details: &str, timing: PhaseTiming, allow_rounding: bool) -> bool {
        let (rate, sample, _, _) = self.keys();
        let sample_matches = timing.sample_point.is_none_or(|value| {
            Self::parameter(details, rate, sample).and_then(|value| value.parse::<f64>().ok()).is_some_and(|actual| {
                let error = ((actual * 1000.0).round() - f64::from(value)).abs();
                if allow_rounding { timing.sample_point_matches(error) } else { error == 0.0 }
            })
        });
        sample_matches && self.sjw_matches(details, timing)
    }

    fn rate_args(self, bitrate: u32, timing: PhaseTiming) -> Vec<String> {
        let (rate, sample, _, _) = self.keys();
        let mut args = vec![rate.to_owned(), bitrate.to_string()];
        if let Some(point) = timing.sample_point {
            args.extend([sample.to_owned(), format!("0.{point:03}")]);
        }
        args
    }

    fn sjw_fallback(self, details: &str, timing: PhaseTiming) -> Result<Vec<String>, String> {
        let Some(width) = timing.sjw.filter(|_| !self.sjw_matches(details, timing)) else {
            return Ok(Vec::new());
        };
        // Apply SJW with explicit segments. Older kernels ignore it alongside a
        // bitrate, and newer kernels can reject it against their initial segment split.
        let [quantum, prop, phase1, phase2, sjw, _] = self.exact_keys();
        let read_error = || format!("Cannot read SocketCAN time quanta to apply {sjw}");
        let fields = timing_fields(details, quantum).ok_or_else(read_error)?;
        let read = |key| fields.windows(2).find(|pair| pair[0] == key).and_then(|pair| pair[1].parse::<u32>().ok());
        let propagation = read(prop).ok_or_else(read_error)?;
        let tseg1 = read(phase1).and_then(|phase1| propagation.checked_add(phase1)).ok_or_else(read_error)?;
        let tseg2 = read(phase2).ok_or_else(read_error)?;
        if width > tseg1.min(tseg2) {
            return Err(format!("SocketCAN {sjw} of {width} exceeds the segments calculated for this bitrate and sample point"));
        }
        let propagation = propagation.min(tseg1 - width);
        Ok(vec![
            quantum.into(), fields[1].into(), prop.into(), propagation.to_string(),
            phase1.into(), (tseg1 - propagation).to_string(), phase2.into(), tseg2.to_string(),
            sjw.into(), width.to_string(),
        ])
    }
}

fn previous_timing<'a>(details: &'a str, rate: &str, quantum: &str) -> Option<Vec<&'a str>> {
    if let Some(fields) = timing_fields(details, quantum).filter(|fields| fields.len() >= 10 && fields[1] != "0") {
        // ip prints the five settable timing parameters first, then the computed prescaler.
        return Some(fields[..10].to_vec());
    }
    timing_fields(details, rate).filter(|fields| fields[1] != "0")
}

fn previous_tdc(details: &str) -> Option<Vec<&str>> {
    // ip reports several TDC settings on one line and lists supported ranges separately.
    let fields: Vec<_> = details.split_whitespace().collect();
    let value = |key| fields.windows(2).find_map(|pair| {
        (pair[0] == key && pair[1].parse::<u32>().is_ok()).then_some(pair[1])
    });
    let mut args = if controller_flag(details, "TDC-MANUAL") {
        vec!["tdc-mode", "manual", "tdcv", value("tdcv")?]
    } else if controller_flag(details, "TDC-AUTO") {
        // In auto mode an adapter can report a measured delay. Only manual mode accepts it as input.
        vec!["tdc-mode", "auto"]
    } else {
        // Without an explicit off, the kernel can enable TDC when applying the old timing.
        return Some(if fields.windows(2).any(|pair| pair[0] == "tdco" && pair[1].contains("..")) {
            vec!["tdc-mode", "off"]
        } else {
            Vec::new()
        });
    };
    args.extend(["tdco", value("tdco")?]);
    if let Some(filter) = value("tdcf") {
        args.extend(["tdcf", filter]);
    }
    Some(args)
}

fn open_reconfigured_socket<S>(
    name: &str,
    details: &str,
    settings: ChannelSettings,
    controller: Option<&InterfaceCanParams>,
    mut run_ip: impl FnMut(&[&str]) -> Result<(), CanOpenError>,
    mut inspect_link: impl FnMut() -> Option<String>,
    open_socket: impl FnOnce() -> Result<S, CanOpenError>,
) -> Result<S, CanOpenError> {
    let base = ["link", "set", name, "type", "can"];
    let down = ["link", "set", name, "down"];
    let up = ["link", "set", name, "up"];
    let fd = settings.mode == FrameFormat::Fd;
    let was_fd = controller_flag(details, "FD");
    let was_non_iso = controller_flag(details, "FD-NON-ISO");
    let on_off = |enabled| if enabled { "on" } else { "off" };
    let nominal_changed = configured_bitrate(details, "bitrate") != Some(settings.bitrate)
        || !SocketCanPhase::Nominal.configured(details, settings, controller);
    let data_changed = fd && (configured_bitrate(details, "dbitrate") != settings.data_bitrate().ok()
        || !SocketCanPhase::Data.configured(details, settings, controller));
    let timing_changed = !fd_mode_matches(details, settings) || nominal_changed || data_changed;
    let old_nominal = previous_timing(details, "bitrate", "tq");
    let old_data = was_fd.then(|| previous_timing(details, "dbitrate", "dtq")).flatten();
    let timing_error = || CanOpenError::Other(format!("Cannot read the previous CAN timing on '{name}'"));
    let tdc_error = || format!("Cannot read the previous CAN FD transmitter delay compensation on '{name}'");
    let nominal_args;
    let mut args = base.to_vec();
    if nominal_changed {
        nominal_args = SocketCanPhase::Nominal.configure_args(settings, controller)?;
        args.extend(nominal_args.iter().map(String::as_str));
    } else if fd && timing_changed {
        // Enabling FD requires both phases even when one bitrate is unchanged.
        args.extend(old_nominal.as_deref().ok_or_else(timing_error)?);
    }
    args.extend(["listen-only", on_off(settings.listen_only)]);
    let data;
    if timing_changed {
        if fd {
            if was_fd && !data_changed {
                args.extend(old_data.as_deref().ok_or_else(timing_error)?);
                args.extend(previous_tdc(details).ok_or_else(tdc_error)?);
            } else {
                data = SocketCanPhase::Data.configure_args(settings, controller)?;
                args.extend(data.iter().map(String::as_str));
            }
            args.extend(["fd", "on"]);
            if was_non_iso {
                args.extend(["fd-non-iso", "off"]);
            }
        } else if was_fd {
            args.extend(["fd", "off"]);
        }
    }

    let mut restore = base.to_vec();
    let was_up = link_is_up(details);
    let restore_controller = was_up || !was_fd || (old_nominal.is_some() && old_data.is_some());
    if restore_controller {
        // The kernel can apply part of a failed netlink request. Restore the
        // previous mode even on a new interface, where no prior bitrate is set.
        if timing_changed && (was_fd || nominal_changed) {
            if let Some(timing) = old_nominal {
                restore.extend(timing);
            } else if was_up {
                return Err(timing_error());
            }
        }
        restore.extend(["listen-only", on_off(controller_flag(details, "LISTEN-ONLY"))]);
        if timing_changed {
            if was_fd {
                restore.extend(old_data.ok_or_else(timing_error)?);
                restore.extend(["fd", "on"]);
                if was_non_iso {
                    restore.extend(["fd-non-iso", "on"]);
                }
                restore.extend(previous_tdc(details).ok_or_else(tdc_error)?);
            } else if fd {
                restore.extend(["fd", "off"]);
                if was_non_iso {
                    restore.extend(["fd-non-iso", "on"]);
                }
            }
        }
    }
    if was_up {
        run_ip(&down)?;
    }

    let configured = run_ip(&args);
    if !was_up && matches!(configured, Err(CanOpenError::PasswordRequired)) {
        return Err(CanOpenError::PasswordRequired);
    }

    let mut raised = false;
    let result = configured.map_err(|error| match error {
        CanOpenError::Other(message) if fd && timing_changed => CanOpenError::Other(format!(
            "Cannot configure ISO CAN FD on '{name}'. Check adapter and driver support and both bitrates: {message}"
        )),
        error => error,
    }).and_then(|()| {
        let verify_error = || format!("Cannot verify the CAN configuration on '{name}'");
        let mut applied = inspect_link().ok_or_else(verify_error)?;
        if settings.timing.calculated.is_none() {
            let nominal_sjw = SocketCanPhase::Nominal.sjw_fallback(&applied, settings.timing.nominal)?;
            let data_sjw = SocketCanPhase::Data.sjw_fallback(&applied, settings.timing.data)?;
            if !nominal_sjw.is_empty() || !data_sjw.is_empty() {
                let mut args = base.to_vec();
                if nominal_sjw.is_empty() {
                    args.extend(previous_timing(&applied, "bitrate", "tq").ok_or_else(verify_error)?);
                } else {
                    args.extend(nominal_sjw.iter().map(String::as_str));
                }
                if !data_sjw.is_empty() {
                    // A request that includes data timing must enable FD and include both phases.
                    args.extend(data_sjw.iter().map(String::as_str));
                    args.extend(["fd", "on"]);
                    args.extend(previous_tdc(&applied).ok_or_else(tdc_error)?);
                }
                run_ip(&args)?;
                applied = inspect_link().ok_or_else(verify_error)?;
            }
        }
        if !configured_mode_matches(&applied, settings) {
            return Err(format!("SocketCAN '{name}' did not apply the requested CAN mode or listen-only setting").into());
        }
        if !bitrates_match(&applied, settings) {
            let rate = |key| configured_bitrate(&applied, key).map_or_else(|| "unknown".into(), |value| value.to_string());
            let reported = if fd {
                format!("nominal {} bit/s, data {} bit/s", rate("bitrate"), rate("dbitrate"))
            } else {
                format!("{} bit/s", rate("bitrate"))
            };
            return Err(format!("SocketCAN '{name}' did not apply the requested CAN timing (reported {reported}). Use bitrates supported by the adapter.").into());
        }
        if !SocketCanPhase::Nominal.matches(&applied, settings, true)
            || !SocketCanPhase::Data.matches(&applied, settings, true)
        {
            return Err(format!("SocketCAN '{name}' could not apply the requested sample point or synchronization jump width").into());
        }
        run_ip(&up)?;
        raised = true;
        open_socket()
    });
    let Err(error) = result else { return result };
    let restore_result = (|| {
        if raised {
            run_ip(&down)?;
        }
        if restore_controller {
            run_ip(&restore)?;
        }
        if was_up {
            run_ip(&up)?;
        }
        Ok::<(), CanOpenError>(())
    })();
    if let Err(restore_error) = restore_result {
        return Err(format!("{error}. Could not restore the previous SocketCAN configuration on '{name}': {restore_error}").into());
    }
    Err(error)
}

fn open_inactive_socket<S>(
    name: &str,
    mut run_ip: impl FnMut(&[&str]) -> Result<(), CanOpenError>,
    open_socket: impl FnOnce() -> Result<S, CanOpenError>,
) -> Result<S, CanOpenError> {
    run_ip(&["link", "set", name, "up"])?;
    open_socket().map_err(|error| {
        match run_ip(&["link", "set", name, "down"]) {
            Ok(()) => error,
            Err(restore_error) => format!("{error}. Could not bring '{name}' back down: {restore_error}").into(),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calculated_timing_uses_explicit_segments_and_checks_the_applied_prescaler() {
        let settings = ChannelSettings {
            mode: FrameFormat::Classical,
            bitrate: 500_000,
            data_bitrate: None,
            listen_only: false,
            timing: super::super::ChannelTiming {
                calculated: Some(CalculatedTiming {
                    clock_hz: 80_000_000,
                    nominal: BitTiming { bitrate: 500_000, brp: 2, tseg1: 63, tseg2: 16, sjw: 4 },
                    data: None,
                }),
                ..Default::default()
            },
        };
        assert_eq!(SocketCanPhase::Nominal.configure_args(settings, None).unwrap().join(" "),
            "tq 25 prop-seg 31 phase-seg1 32 phase-seg2 16 sjw 4");
        let details = "can state STOPPED\nbitrate 500000 sample-point 0.800\n\
            tq 25 prop-seg 31 phase-seg1 32 phase-seg2 16 sjw 4 brp 2";
        assert!(configured_timing_matches(details, settings, None));
        assert!(!configured_timing_matches(&details.replace("brp 2", "brp 3"), settings, None));
        let legacy = details.replace(" brp 2", "");
        assert!(configured_timing_matches(&legacy, settings, None));
        assert!(!configured_timing_matches(&legacy.replace("tq 25", "tq 38"), settings, None));

        let mut fd = ChannelSettings { mode: FrameFormat::Fd, ..settings };
        fd.timing.calculated.as_mut().unwrap().data = Some(BitTiming {
            bitrate: 2_000_000, brp: 1, tseg1: 31, tseg2: 8, sjw: 2,
        });
        let legacy_fd = format!("{}\ndbitrate 2000000 dsample-point 0.800\ndtq 12 dprop-seg 15 dphase-seg1 16 dphase-seg2 8 dsjw 2",
            legacy.replace("can state", "can <FD> state"));
        assert!(configured_timing_matches(&legacy_fd, fd, None));
        assert!(configured_timing_matches(&legacy_fd.replace("dtq 12", "dtq 13"), fd, None));
        assert!(!configured_timing_matches(&legacy_fd.replace("dtq 12", "dtq 25"), fd, None));
    }

    #[test]
    fn socketcan_indices_keep_the_same_interface_after_discovery_changes() {
        let backend = SocketCanBackend::default();
        let discover = |names: &[&str]| backend.index_interfaces(names.iter().map(|name| (*name).into()));

        assert_eq!(discover(&["vcan0"]), [(0, "vcan0".into())]);
        assert_eq!(discover(&["can0", "vcan0"]), [(1, "can0".into()), (0, "vcan0".into())]);
        assert_eq!(discover(&["can0"]), [(1, "can0".into())]);
        assert_eq!(backend.channel_name(0).as_deref(), Some("vcan0"));
        assert_eq!(backend.channel_name(1).as_deref(), Some("can0"));
        assert_eq!(discover(&["can0", "vcan0"]), [(1, "can0".into()), (0, "vcan0".into())]);
    }

    #[test]
    fn socketcan_only_accepts_matching_raw_hardware_confirmations() {
        use socketcan::frame::AsPtr;
        for fd in [false, true] {
            let id = ExtendedId::new(0x123).unwrap();
            let mut sent = CanFrame {
                can_id: 0x123, is_extended: true, data: vec![42; 8],
                metadata: if fd { FrameMetadata::fd(true, false) } else { FrameMetadata::default() },
                timestamp_ms: None, error: None,
            };
            let native = if fd {
                CanAnyFrame::Fd(CanFdFrame::with_flags(id, &sent.data, FdFlags::BRS).unwrap())
            } else {
                CanAnyFrame::Normal(CanDataFrame::new(id, &sent.data).unwrap())
            };
            let packet = native.as_bytes();
            let raw = TimeSpec::new(1, 123_456_789);
            assert_eq!(hardware_us(TimeSpec::new(0, 0)), None);
            assert!(matches_tx(packet, &sent));
            let tx_us = hardware_us(raw).unwrap();
            assert_eq!(tx_us, 1_123_456);
            let clock = super::super::HardwareClock::new(true);
            let mut reply = sent.clone();
            clock.stamp_rx(&mut reply, tx_us + 53, clock.host.start);
            assert_eq!(clock.map(tx_us, Instant::now()) + 53, clock.host.epoch_us);
            sent.is_extended = false;
            assert!(!matches_tx(packet, &sent));
            sent.is_extended = true;
            sent.data[1] = 4;
            assert!(!matches_tx(packet, &sent));
        }
    }

    #[test]
    fn socketcan_reads_and_writes_share_the_channel_clock() {
        // A datagram pair exercises the native frame reads/writes without
        // configuring a CAN interface or transmitting on a real bus.
        use std::os::{fd::OwnedFd, unix::net::UnixDatagram};
        for fd in [false, true] {
            let (local, peer) = UnixDatagram::pair().unwrap();
            let socket = Arc::new(if fd {
                SocketCanSocket::Fd(CanFdSocket::from(OwnedFd::from(local)))
            } else {
                SocketCanSocket::Classical(CanSocket::from(OwnedFd::from(local)))
            });
            let timing = TxTracker::new(true, Some(socket.clone()));
            let host = timing.clock.host;
            let mut tx = SocketCanTxHandle { socket: socket.clone(), timing: timing.clone(), confirmation: None };
            let mut rx = SocketCanRxHandle { socket, timing, configured_timeout_ms: 0, last_status: BusStatus::default() };
            let mut sent = CanFrame {
                can_id: 0x123, is_extended: false, data: vec![42; if fd { 12 } else { 8 }],
                metadata: if fd { FrameMetadata::fd(true, false) } else { FrameMetadata::default() },
                timestamp_ms: None, error: None,
            };
            tx.send(&mut sent).unwrap();
            let mut bytes = [0; 72];
            let count = peer.recv(&mut bytes).unwrap();
            peer.send(&bytes[..count]).unwrap();
            let reply = rx.receive(100).unwrap().unwrap();
            let us = |f: &CanFrame| f.timestamp_ms.unwrap() * 1000 + u64::from(f.metadata.timestamp_sub_ms_us.unwrap());
            assert!(tx.take_confirmation().unwrap().resolve(&mut sent, false));
            assert!(!tx.timing.clock.enabled());
            assert!((host.epoch_us..=us(&reply)).contains(&us(&sent)));
            assert!(us(&reply) <= host.timestamp_us(Instant::now()));
        }
    }

    #[test]
    #[ignore = "requires vcan with kernel TX software timestamp support and MTU of at least 72"]
    fn socketcan_vcan_tx_queue_keeps_software_time_out_of_hardware_clock() {
        let _bus = super::super::lock_vcan_test_bus();
        let name = std::env::var("CANVAZ_TEST_VCAN").unwrap();
        let socket = Arc::new(SocketCanSocket::Fd(CanFdSocket::open(&name).unwrap()));
        socket.set_timestamping(socketcan::SOF_TIMESTAMPING_TX_SOFTWARE | socketcan::SOF_TIMESTAMPING_SOFTWARE
            | SOF_TIMESTAMPING_OPT_CMSG | libc::SOF_TIMESTAMPING_OPT_ID).unwrap();
        let mut tx = SocketCanTxHandle { timing: TxTracker::new(true, Some(socket.clone())), socket, confirmation: None };
        let mut writes = Vec::new();
        for fd in [false, true, false, true] {
            let mut frame = CanFrame {
                can_id: 0x123, is_extended: fd, data: vec![42; if fd { 12 } else { 8 }],
                metadata: if fd { FrameMetadata::fd(true, false) } else { FrameMetadata::default() },
                timestamp_ms: None, error: None,
            };
            tx.send(&mut frame).unwrap();
            writes.push((frame, tx.take_confirmation().unwrap()));
        }
        for (frame, confirmation) in writes {
            let mut packet = [0; CAN_FD_MTU as usize];
            let mut fds = [PollFd::new(tx.socket.fd(), PollFlags::POLLERR)];
            assert_eq!(poll(&mut fds, 100u16).unwrap(), 1);
            let (len, raw, id) = read_tx_record(tx.socket.fd(), &mut packet).expect("TX timestamp record");
            assert_eq!(id, confirmation.stamp.id);
            assert!(matches_tx(&packet[..len], &frame));
            assert_eq!(hardware_us(raw), None);
        }
    }

    #[test]
    #[ignore = "requires a configured vcan interface with MTU of at least 72"]
    fn socketcan_vcan_mixed_classical_and_fd() {
        let _bus = super::super::lock_vcan_test_bus();
        let name = std::env::var("CANVAZ_TEST_VCAN").expect("set CANVAZ_TEST_VCAN to the virtual interface name");
        let mut backend = SocketCanBackend::default();
        let index = backend.channel_index(&name).expect("virtual interface should be listed");
        let settings = ChannelSettings { mode: FrameFormat::Fd, bitrate: 0, data_bitrate: None, timing: Default::default(), listen_only: false };
        let (mut tx, mut rx) = backend.open_channel(index, settings, None).unwrap();
        let peer = CanFdSocket::open(&name).unwrap();
        let id = ExtendedId::new(0x123).unwrap();
        for (len, metadata) in [(8, FrameMetadata::default()), (8, FrameMetadata::fd(false, false)), (64, FrameMetadata::fd(true, false))] {
            let mut frame = CanFrame {
                metadata, can_id: 0x123, is_extended: true, data: (0..len).collect(),
                timestamp_ms: None, error: None,
            };
            tx.send(&mut frame).unwrap();
            let received = peer.read_frame_timeout(Duration::from_secs(1)).unwrap();
            assert_eq!(received.raw_id(), frame.can_id);
            assert!(received.is_extended());
            assert_eq!(received.data(), frame.data);
            match received {
                CanAnyFrame::Normal(_) => assert_eq!(metadata.format, FrameFormat::Classical),
                CanAnyFrame::Fd(native) => {
                    assert_eq!(metadata.format, FrameFormat::Fd);
                    assert_eq!(native.is_brs(), metadata.brs);
                }
                _ => panic!("unexpected frame kind"),
            }

            if metadata.format == FrameFormat::Fd {
                let flags = FdFlags::ESI | if metadata.brs { FdFlags::BRS } else { FdFlags::empty() };
                peer.write_frame(&CanFdFrame::with_flags(id, &frame.data, flags).unwrap()).unwrap();
            } else {
                peer.write_frame(&CanDataFrame::new(id, &frame.data).unwrap()).unwrap();
            }
            let received = rx.receive(1_000).unwrap().unwrap();
            let time = |f: &CanFrame| (f.timestamp_ms.unwrap(), f.metadata.timestamp_sub_ms_us.unwrap());
            assert!(time(&frame) <= time(&received));
            assert_eq!(received.can_id, frame.can_id);
            assert!(received.is_extended);
            assert_eq!(received.metadata.format, frame.metadata.format);
            assert_eq!(received.metadata.brs, frame.metadata.brs);
            assert_eq!(received.metadata.esi, metadata.format == FrameFormat::Fd);
            assert_eq!(received.data, frame.data);
        }
        drop((tx, rx));

        let mut channel = super::super::Can::new(backend, |_, _, _| {}, |_, _, _, _| {}, |_, _, _, _| {}, |_, _| {}, |_, _| {});
        channel.open(index, settings, None).unwrap();
        let outgoing = CanFrame {
            metadata: FrameMetadata::fd(true, false),
            can_id: 0x123,
            is_extended: true,
            data: vec![0xAB; 64],
            timestamp_ms: None,
            error: None,
        };
        let handle = channel.add_periodic(index, outgoing.clone(), 1_000, None).unwrap();
        let received = peer.read_frame_timeout(Duration::from_secs(1)).unwrap();
        assert_eq!(received.data(), outgoing.data);
        let replacement = super::super::FrameUpdate {
            data: vec![0x12; 12],
            can_id: None,
            is_extended: None,
            tx: Default::default(),
        };
        channel.update_periodic(index, handle, replacement, None, 40).unwrap();
        let received = peer.read_frame_timeout(Duration::from_secs(1)).unwrap();
        assert_eq!(received.data(), [0x12; 12]);
        channel.remove_periodic(index, handle).unwrap();
        channel.close(index).unwrap();

        channel.open(index, settings, None).unwrap();
        channel.send_once(index, outgoing.clone()).unwrap();
        let received = peer.read_frame_timeout(Duration::from_secs(1)).unwrap();
        assert_eq!(received.data(), outgoing.data);
        channel.close(index).unwrap();
    }

    #[test]
    fn fd_timing_match_reads_each_controller_flag_with_or_without_spaces() {
        let settings = ChannelSettings {
            mode: FrameFormat::Fd,
            bitrate: 500_000,
            data_bitrate: Some(2_000_000),
            timing: Default::default(),
            listen_only: true,
        };
        for separator in [",", ", "] {
            let details = format!(
                "can <LISTEN-ONLY{separator}BERR-REPORTING{separator}FD> state ERROR-ACTIVE\n\
                 bitrate 500000 sample-point 0.875\n\
                 dbitrate 2000000 dsample-point 0.800"
            );
            assert!(configured_timing_matches(&details, settings, None));

            let non_iso = details.replace("FD>", &format!("FD{separator}FD-NON-ISO>"));
            assert!(controller_flag(&non_iso, "FD-NON-ISO"));
            assert!(!configured_timing_matches(&non_iso, settings, None));
        }
    }

    #[test]
    fn fd_timing_overrides_retry_ignored_sjw_and_restore_on_mismatch() {
        let settings = ChannelSettings {
            mode: FrameFormat::Fd,
            bitrate: 500_000,
            data_bitrate: None,
            timing: super::super::ChannelTiming {
                nominal: PhaseTiming { sample_point: Some(750), sjw: None },
                data: PhaseTiming { sample_point: Some(750), sjw: Some(2) },
                calculated: None,
            },
            listen_only: false,
        };
        let previous = "2: can0: <NOARP,UP> mtu 72\n\
            can <FD> state ERROR-ACTIVE\n\
            bitrate 500000 sample-point 0.875\n\
            dbitrate 2000000 dsample-point 0.800";
        let applied = "can <FD,TDC-AUTO> state STOPPED\n\
            bitrate 500000 sample-point 0.750\n\
            tq 25 prop-seg 29 phase-seg1 30 phase-seg2 20 sjw 1 brp 2\n\
            dbitrate 2000000 dsample-point 0.750\n\
            dtq 25 dprop-seg 7 dphase-seg1 7 dphase-seg2 5 dsjw 1 dbrp 2\n\
            tdco 12 tdcf 3";
        assert!(!configured_timing_matches(previous, settings, None));
        assert!(!configured_timing_matches(applied, settings, None));

        for accepts_sjw in [true, false] {
            let verified = applied.replace("dsjw 1", if accepts_sjw { "dsjw 2" } else { "dsjw 1" });
            let mut inspections = [applied, &verified].into_iter();
            let mut commands = Vec::new();
            let result = open_reconfigured_socket(
                "can0", previous, settings, None,
                |args| { commands.push(args.join(" ")); Ok(()) },
                || inspections.next().map(str::to_owned),
                || { assert!(accepts_sjw); Ok(()) },
            );
            assert_eq!(result.is_ok(), accepts_sjw);
            assert_eq!(commands[0], "link set can0 down");
            assert_eq!(commands[1], "link set can0 type can bitrate 500000 sample-point 0.750 listen-only off dbitrate 2000000 dsample-point 0.750 fd on");
            assert_eq!(commands[2], "link set can0 type can tq 25 prop-seg 29 phase-seg1 30 phase-seg2 20 sjw 1 dtq 25 dprop-seg 7 dphase-seg1 7 dphase-seg2 5 dsjw 2 fd on tdc-mode auto tdco 12 tdcf 3");
            if accepts_sjw {
                assert!(configured_timing_matches(&verified, settings, None));
                assert_eq!(commands.len(), 4);
            } else {
                assert!(result.unwrap_err().to_string().contains("could not apply the requested sample point or synchronization jump width"));
                assert_eq!(commands[3], "link set can0 type can bitrate 500000 sample-point 0.875 listen-only off dbitrate 2000000 dsample-point 0.800 fd on");
            }
            assert_eq!(commands.last().unwrap(), "link set can0 up");
        }
    }

    #[test]
    fn rounded_sample_points_are_reused_after_successful_configuration() {
        let settings = ChannelSettings {
            mode: FrameFormat::Fd,
            bitrate: 500_000,
            data_bitrate: None,
            timing: super::super::ChannelTiming {
                nominal: PhaseTiming { sample_point: Some(875), sjw: None },
                data: PhaseTiming { sample_point: Some(800), sjw: Some(2) },
                calculated: None,
            },
            listen_only: false,
        };
        let previous = "2: can0: <NOARP,UP> mtu 72\n\
            can <FD> state ERROR-ACTIVE\n\
            bitrate 500000 sample-point 0.750\n\
            dbitrate 2000000 dsample-point 0.750";
        let applied = "can <FD> state STOPPED\n\
            bitrate 500000 sample-point 0.833\n\
            dbitrate 2000000 dsample-point 0.833\n\
            dtq 42 dprop-seg 4 dphase-seg1 5 dphase-seg2 2 dsjw 2";
        // The same readback accepted while opening must also be accepted on
        // the next Start, without taking the shared interface down again.
        let mut commands = Vec::new();
        open_reconfigured_socket("can0", previous, settings, None, |args| {
            commands.push(args.join(" "));
            Ok(())
        }, || Some(applied.into()), || Ok(())).unwrap();
        assert_eq!(commands.len(), 3);
        assert!(configured_timing_matches(applied, settings, None));
        assert!(!configured_timing_matches(&applied.replace("dsjw 2", "dsjw 1"), settings, None));
        assert!(!configured_timing_matches(&applied.replace("0.833", "0.700"), settings, None));
    }

    #[test]
    fn socketcan_solves_fd_segments_for_sjw_before_configuring_the_link() {
        use socketcan::nl::{CanBitTimingConst, CanClock};

        let limits = CanBitTimingConst {
            brp_min: 1, brp_max: 512, brp_inc: 1,
            tseg1_min: 1, tseg1_max: 256, tseg2_min: 1, tseg2_max: 128, sjw_max: 128,
            ..Default::default()
        };
        let controller = InterfaceCanParams {
            clock: Some(CanClock { freq: 80_000_000 }),
            bit_timing_const: Some(limits),
            data_bit_timing_const: Some(CanBitTimingConst { tseg1_max: 32, tseg2_max: 16, sjw_max: 16, ..limits }),
            ..Default::default()
        };
        let settings = ChannelSettings {
            mode: FrameFormat::Fd,
            bitrate: 500_000,
            data_bitrate: None,
            timing: super::super::ChannelTiming {
                nominal: PhaseTiming { sample_point: Some(875), sjw: Some(22) },
                data: PhaseTiming { sample_point: Some(875), sjw: Some(7) },
                calculated: None,
            },
            listen_only: false,
        };
        let previous = "2: can0: <NOARP,UP> mtu 72\n\
            can <FD> state ERROR-ACTIVE\n\
            bitrate 500000 sample-point 0.875\n\
            tq 13 prop-seg 69 phase-seg1 70 phase-seg2 20 sjw 10 brp 1\n\
            dbitrate 2000000 dsample-point 0.850\n\
            dtq 25 dprop-seg 8 dphase-seg1 8 dphase-seg2 3 dsjw 1 dbrp 2";
        let applied = "can <FD> state STOPPED\n\
            bitrate 500000 sample-point 0.862\n\
            tq 13 prop-seg 68 phase-seg1 69 phase-seg2 22 sjw 22 brp 1\n\
            dbitrate 2000000 dsample-point 0.825\n\
            dtq 13 dprop-seg 16 dphase-seg1 16 dphase-seg2 7 dsjw 7 dbrp 1";
        let mut commands = Vec::new();
        open_reconfigured_socket("can0", previous, settings, Some(&controller), |args| {
            commands.push(args.join(" "));
            Ok(())
        }, || Some(applied.into()), || Ok(())).unwrap();
        assert_eq!(commands, [
            "link set can0 down",
            "link set can0 type can tq 13 prop-seg 68 phase-seg1 69 phase-seg2 22 sjw 22 listen-only off \
             dtq 13 dprop-seg 16 dphase-seg1 16 dphase-seg2 7 dsjw 7 fd on",
            "link set can0 up",
        ]);
        assert!(configured_timing_matches(applied, settings, Some(&controller)));
        assert!(!configured_timing_matches(previous, settings, Some(&controller)));
    }

    #[test]
    fn socketcan_sjw_uses_propagation_quanta_without_moving_the_sample_point() {
        let details = "tq 125 prop-seg 3 phase-seg1 3 phase-seg2 7 sjw 1";
        let timing = PhaseTiming { sample_point: None, sjw: Some(5) };
        let args = SocketCanPhase::Nominal.sjw_fallback(details, timing).unwrap();
        assert_eq!(args.join(" "), "tq 125 prop-seg 1 phase-seg1 5 phase-seg2 7 sjw 5");
        let too_wide = PhaseTiming { sjw: Some(7), ..timing };
        assert!(SocketCanPhase::Nominal.sjw_fallback(details, too_wide).is_err());
    }

    #[test]
    fn failed_fd_reconfiguration_restores_the_active_link() {
        let details = "2: can0: <NOARP,UP,LOWER_UP> mtu 72\n\
            can <LISTEN-ONLY,FD,FD-NON-ISO> state ERROR-ACTIVE\n\
            bitrate 500000 sample-point 0.875\n\
            tq 125 prop-seg 6 phase-seg1 7 phase-seg2 2 sjw 1 brp 10\n\
            dbitrate 2000000 dsample-point 0.800\n\
            dtq 50 dprop-seg 3 dphase-seg1 4 dphase-seg2 2 dsjw 1 dbrp 4";
        let settings = ChannelSettings {
            mode: FrameFormat::Fd,
            bitrate: 250_000,
            data_bitrate: Some(3_000_000),
            timing: Default::default(),
            listen_only: false,
        };
        for failing_step in [1, 2, 3] {
            let mut commands = Vec::new();
            let result = open_reconfigured_socket("can0", details, settings, None, |args| {
                commands.push(args.join(" "));
                if failing_step != 3 && commands.len() - 1 == failing_step {
                    Err("Invalid timing".into())
                } else {
                    Ok(())
                }
            }, || Some("can <FD> state STOPPED\nbitrate 250000\ndbitrate 3000000".into()), || {
                assert_eq!(failing_step, 3);
                Err::<(), _>("Socket open failed".into())
            });
            let (restore_at, error) = if failing_step == 3 {
                assert_eq!(commands[2], "link set can0 up");
                assert_eq!(commands[3], "link set can0 down");
                (4, "Socket open failed")
            } else {
                (failing_step + 1, "Invalid timing")
            };
            assert!(result.unwrap_err().to_string().contains(error));
            assert_eq!(commands[0], "link set can0 down");
            assert_eq!(commands[1], "link set can0 type can bitrate 250000 listen-only off dbitrate 3000000 fd on fd-non-iso off");
            assert_eq!(commands[restore_at], "link set can0 type can tq 125 prop-seg 6 phase-seg1 7 phase-seg2 2 sjw 1 listen-only on dtq 50 dprop-seg 3 dphase-seg1 4 dphase-seg2 2 dsjw 1 fd on fd-non-iso on");
            assert_eq!(commands[restore_at + 1], "link set can0 up");
        }
    }

    #[test]
    fn failed_fd_reconfiguration_preserves_transmitter_delay_compensation() {
        let settings = ChannelSettings {
            mode: FrameFormat::Fd,
            bitrate: 500_000,
            data_bitrate: Some(3_000_000),
            timing: Default::default(),
            listen_only: false,
        };
        for (mode, values, expected) in [
            (",TDC-MANUAL", "tdcv 3 tdco 9 tdcf 12", "tdc-mode manual tdcv 3 tdco 9 tdcf 12"),
            (",TDC-AUTO", "tdcv 4 tdco 9 tdcf 12", "tdc-mode auto tdco 9 tdcf 12"),
            ("", "", "tdc-mode off"),
        ] {
            let details = format!(
                "2: can0: <NOARP,UP,LOWER_UP> mtu 72\n\
                 can <FD{mode}> state ERROR-ACTIVE\n\
                 bitrate 500000 sample-point 0.875\n\
                 dbitrate 4000000 dsample-point 0.800\n\
                 {values}\n\
                 tdcv 0..63 tdco 0..127 tdcf 0..127"
            );
            let mut commands = Vec::new();
            let error = open_reconfigured_socket("can0", &details, settings, None, |args| {
                commands.push(args.join(" "));
                if commands.len() == 2 { Err("Invalid timing".to_string().into()) } else { Ok(()) }
            }, || panic!("timing rejected by ip"), || Ok(())).unwrap_err();
            assert!(error.to_string().contains("Invalid timing"));
            assert_eq!(commands[2], format!("link set can0 type can bitrate 500000 sample-point 0.875 listen-only off dbitrate 4000000 dsample-point 0.800 fd on {expected}"));
            assert_eq!(commands[3], "link set can0 up");
        }

        let incomplete = "2: can0: <NOARP,UP,LOWER_UP> mtu 72\n\
            can <FD,TDC-MANUAL> state ERROR-ACTIVE\n\
            bitrate 500000 sample-point 0.875\n\
            dbitrate 4000000 dsample-point 0.800\n\
            tdcv 3\n\
            tdcv 0..63 tdco 0..127";
        let error = open_reconfigured_socket("can0", incomplete, settings, None, |_| {
            panic!("the link must stay up when its active TDC settings cannot be read");
        }, || panic!("configuration must stay intact"), || Ok(())).unwrap_err();
        assert!(error.to_string().contains("transmitter delay compensation"));
    }

    #[test]
    fn changing_listen_only_leaves_existing_fd_timing_intact() {
        let details = "2: can0: <NOARP,UP,LOWER_UP> mtu 72\n\
            can <FD,TDC-MANUAL> state ERROR-ACTIVE\n\
            bitrate 500000 sample-point 0.875\n\
            dbitrate 2000000 dsample-point 0.700\n\
            tdcv 3 tdco 9 tdcf 12";
        let settings = ChannelSettings {
            mode: FrameFormat::Fd,
            bitrate: 500_000,
            data_bitrate: Some(2_000_000),
            timing: Default::default(),
            listen_only: true,
        };
        let mut commands = Vec::new();
        open_reconfigured_socket("can0", details, settings, None, |args| {
            commands.push(args.join(" "));
            Ok(())
        }, || Some(details.replace("<FD,", "<LISTEN-ONLY,FD,")), || Ok(())).unwrap();
        assert_eq!(commands, [
            "link set can0 down",
            "link set can0 type can listen-only on",
            "link set can0 up",
        ]);
    }

    #[test]
    fn fd_rate_changes_reuse_the_unchanged_phases_timing() {
        let details = "2: can0: <NOARP,UP,LOWER_UP> mtu 72\n\
            can <FD,TDC-MANUAL> state ERROR-ACTIVE\n\
            bitrate 500000 sample-point 0.875\n\
            tq 125 prop-seg 6 phase-seg1 7 phase-seg2 2 sjw 1 brp 10\n\
            dbitrate 2000000 dsample-point 0.800\n\
            dtq 50 dprop-seg 3 dphase-seg1 4 dphase-seg2 2 dsjw 1 dbrp 4\n\
            tdcv 3 tdco 9 tdcf 12";
        for (nominal, data, expected) in [
            (500_000, 3_000_000, "tq 125 prop-seg 6 phase-seg1 7 phase-seg2 2 sjw 1 listen-only off dbitrate 3000000 fd on"),
            (250_000, 2_000_000, "bitrate 250000 listen-only off dtq 50 dprop-seg 3 dphase-seg1 4 dphase-seg2 2 dsjw 1 tdc-mode manual tdcv 3 tdco 9 tdcf 12 fd on"),
        ] {
            let settings = ChannelSettings {
                mode: FrameFormat::Fd,
                bitrate: nominal,
                data_bitrate: Some(data),
                timing: Default::default(),
                listen_only: false,
            };
            let mut commands = Vec::new();
            open_reconfigured_socket("can0", details, settings, None, |args| {
                commands.push(args.join(" "));
                Ok(())
            }, || Some(format!("can <FD> state STOPPED\nbitrate {nominal}\ndbitrate {data}")), || Ok(())).unwrap();
            assert_eq!(commands, ["link set can0 down".into(), format!("link set can0 type can {expected}"), "link set can0 up".into()]);
        }
    }

    #[test]
    fn failed_first_fd_configuration_restores_controller_mode() {
        let settings = ChannelSettings {
            mode: FrameFormat::Fd,
            bitrate: 500_000,
            data_bitrate: Some(3_000_000),
            timing: Default::default(),
            listen_only: true,
        };
        for (flags, configure, restore) in [
            ("", "", ""),
            (" <FD-NON-ISO>", " fd-non-iso off", " fd-non-iso on"),
        ] {
            let details = format!("2: can0: <NOARP> mtu 16\ncan{flags} state STOPPED\nbitrate 0 sample-point 0.000");
            let mut commands = Vec::new();
            let result = open_reconfigured_socket("can0", &details, settings, None, |args| {
                commands.push(args.join(" "));
                if commands.len() == 1 { Err("Invalid data timing".into()) } else { Ok(()) }
            }, || panic!("configuration rejected"), || Ok(()));
            assert!(result.unwrap_err().to_string().contains("Invalid data timing"));
            assert_eq!(commands, [
                format!("link set can0 type can bitrate 500000 listen-only on dbitrate 3000000 fd on{configure}"),
                format!("link set can0 type can listen-only off fd off{restore}"),
            ]);
        }
    }

    #[test]
    fn down_configured_link_preserves_the_password_prompt() {
        let details = "2: can0: <NOARP> mtu 72\n\
            can <FD> state STOPPED\n\
            bitrate 500000 sample-point 0.875\n\
            dbitrate 2000000 dsample-point 0.800";
        let settings = ChannelSettings {
            mode: FrameFormat::Fd,
            bitrate: 500_000,
            data_bitrate: Some(3_000_000),
            timing: Default::default(),
            listen_only: false,
        };
        let mut commands = 0;
        let error = open_reconfigured_socket("can0", details, settings, None, |_| {
            commands += 1;
            Err(CanOpenError::PasswordRequired)
        }, || panic!("configuration requires privileges"), || Ok(())).unwrap_err();
        assert!(matches!(error, CanOpenError::PasswordRequired));
        assert_eq!(commands, 1);
    }

    #[test]
    fn unchanged_socketcan_mode_is_rejected_before_bringing_the_link_up() {
        let details = "2: can0: <NOARP,UP,LOWER_UP> mtu 72\n\
            can <FD> state ERROR-ACTIVE\n\
            bitrate 500000 sample-point 0.875\n\
            dbitrate 2000000 dsample-point 0.800";
        let settings = ChannelSettings {
            mode: FrameFormat::Classical,
            bitrate: 500_000,
            data_bitrate: None,
            timing: Default::default(),
            listen_only: true,
        };
        for controller in ["can <LISTEN-ONLY,FD>", "can"] {
            let mut commands = Vec::new();
            let error = open_reconfigured_socket("can0", details, settings, None, |args| {
                commands.push(args.join(" "));
                Ok(())
            }, || Some(details.replace("can <FD>", controller)), || -> Result<(), CanOpenError> {
                panic!("a socket must not open in the wrong mode")
            }).unwrap_err();
            assert!(error.to_string().contains("did not apply the requested CAN mode or listen-only setting"));
            assert_eq!(commands, [
                "link set can0 down",
                "link set can0 type can listen-only on fd off",
                "link set can0 type can bitrate 500000 sample-point 0.875 listen-only off dbitrate 2000000 dsample-point 0.800 fd on",
                "link set can0 up",
            ]);
        }
    }

    #[test]
    fn rounded_fd_bitrate_is_rejected_before_bringing_the_link_up() {
        let details = "2: can0: <NOARP> mtu 72\n\
            can <FD> state STOPPED\n\
            bitrate 500000 sample-point 0.875\n\
            dbitrate 2000000 dsample-point 0.800";
        let settings = ChannelSettings {
            mode: FrameFormat::Fd,
            bitrate: 500_000,
            data_bitrate: Some(3_000_000),
            timing: Default::default(),
            listen_only: false,
        };
        let mut commands = Vec::new();
        let error = open_reconfigured_socket("can0", details, settings, None, |args| {
            commands.push(args.join(" "));
            Ok(())
        }, || Some(details.replace("2000000", "2962962")), || -> Result<(), CanOpenError> {
            panic!("a socket must not open with the wrong bitrate")
        }).unwrap_err();
        assert!(error.to_string().contains("2962962 bit/s"));
        assert_eq!(commands, [
            "link set can0 type can bitrate 500000 sample-point 0.875 listen-only off dbitrate 3000000 fd on",
            "link set can0 type can bitrate 500000 sample-point 0.875 listen-only off dbitrate 2000000 dsample-point 0.800 fd on",
        ]);
    }

    #[test]
    fn switching_to_classical_rejects_a_rounded_bitrate_and_restores_fd() {
        let details = "2: can0: <NOARP,UP,LOWER_UP> mtu 72\n\
            can <FD> state ERROR-ACTIVE\n\
            bitrate 500000 sample-point 0.875\n\
            dbitrate 2000000 dsample-point 0.800";
        let settings = ChannelSettings {
            mode: FrameFormat::Classical,
            bitrate: 490_000,
            data_bitrate: None,
            timing: Default::default(),
            listen_only: false,
        };
        let mut commands = Vec::new();
        let error = open_reconfigured_socket("can0", details, settings, None, |args| {
            commands.push(args.join(" "));
            Ok(())
        }, || Some("can state STOPPED\nbitrate 500000 sample-point 0.875".into()), || -> Result<(), CanOpenError> {
            panic!("a socket must not open with the wrong bitrate")
        }).unwrap_err();
        assert!(error.to_string().contains("reported 500000 bit/s"));
        assert_eq!(commands, [
            "link set can0 down",
            "link set can0 type can bitrate 490000 listen-only off fd off",
            "link set can0 type can bitrate 500000 sample-point 0.875 listen-only off dbitrate 2000000 dsample-point 0.800 fd on",
            "link set can0 up",
        ]);
    }

    #[test]
    fn socket_open_failure_returns_an_inactive_link_to_down() {
        let mut commands = Vec::new();
        let error = open_inactive_socket("vcan0", |args| {
            commands.push(args.join(" "));
            Ok(())
        }, || Err::<(), _>("Socket open failed".into())).unwrap_err();
        assert!(error.to_string().contains("Socket open failed"));
        assert_eq!(commands, ["link set vcan0 up", "link set vcan0 down"]);
    }
}
