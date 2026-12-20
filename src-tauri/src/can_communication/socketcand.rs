//! Classical CAN and CAN FD over Socketcand RAW mode. The server configures the bus.
use super::{CanBackend, CanFrame, CanOpenError, ChannelCapabilities, ChannelSettings, FrameFormat, FrameMetadata, HostClock, ReceiveClock, RxHandle, TxHandle};
use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Clone, Default)]
pub struct SocketcandBackend {
    // An open channel keeps its index even when another channel is removed.
    channels: Vec<Option<Registration>>,
}

#[derive(Clone)]
struct Registration {
    name: String,
    endpoint: (String, u16, String),
}

const MAX_MESSAGE_BYTES: usize = 4096;
const OPEN_TIMEOUT: Duration = Duration::from_secs(3);
const HANDSHAKE_READ_INTERVAL: Duration = Duration::from_millis(100);
const MAX_EARLY_FRAMES: usize = 1024;
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(5);
const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(3);
const FD_BRS: u8 = 0x01;
const FD_ESI: u8 = 0x02;
const FD_TX_REJECTED: &str = "Socketcand server rejected CAN FD transmission. The server and bus must both support CAN FD";

pub(crate) const SOCKETCAND_OPEN_CANCELLED: &str = "Socketcand connection was cancelled";

#[derive(Default)]
pub(crate) struct SocketcandConnect(AtomicBool);

impl SocketcandConnect {
    pub(crate) fn cancel(&self) {
        self.0.store(true, Ordering::Relaxed);
    }

    fn check_cancelled(&self) -> Result<(), String> {
        if self.0.load(Ordering::Relaxed) {
            return Err(SOCKETCAND_OPEN_CANCELLED.into());
        }
        Ok(())
    }
}

fn endpoint(name: &str) -> Result<(String, u16, String), String> {
    let (address, bus) = if let Some((label, address)) = name.split_once(" (") {
        (address.strip_suffix(')').ok_or("Invalid socketcand label")?, Some(label.split('@').next().unwrap_or(label)))
    } else { (name, None) };
    let url = url::Url::parse(address).map_err(|e| e.to_string())?;
    if url.scheme() != "can" || !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
        return Err("Use can://host:port/interface for socketcand".into());
    }
    // Read the interface from the original address. URL parsing normalizes
    // dot segments and strips some whitespace, which could select another bus.
    let (_, location) = address.split_once("://")
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("can"))
        .ok_or("Use can://host:port/interface for socketcand")?;
    let (authority, path_bus) = location.split_once('/').unwrap_or((location, ""));
    if authority.contains('@') || authority.bytes().any(|byte| byte.is_ascii_whitespace()) {
        return Err("Use can://host:port/interface for socketcand".into());
    }
    if path_bus != url.path().strip_prefix('/').unwrap_or(url.path()) {
        return Err("Socketcand requires a single interface name".into());
    }
    if bus.is_some_and(|label_bus| !path_bus.is_empty() && label_bus != path_bus) {
        return Err("Socketcand label and address specify different interfaces".into());
    }
    let bus = bus.unwrap_or(path_bus);
    if matches!(bus, "" | "." | "..") || bus.len() > 15 || !bus.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b)) {
        return Err("Socketcand requires an interface, for example can://127.0.0.1:29536/vcan0".into());
    }
    let host = match url.host() {
        Some(url::Host::Ipv6(host)) => host.to_string(),
        Some(url::Host::Ipv4(host)) => host.to_string(),
        Some(url::Host::Domain(host)) if !host.is_empty()
            && host.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)) => host.to_ascii_lowercase(),
        _ => return Err("Socketcand requires a valid host name or IP address".into()),
    };
    let port = url.port().unwrap_or(29536);
    if port == 0 {
        return Err("Socketcand port must be between 1 and 65535".into());
    }
    Ok((host, port, bus.to_owned()))
}

impl CanBackend for SocketcandBackend {
    fn register_channel(&mut self, name: &str) -> Result<(), String> {
        let endpoint = endpoint(name)?;
        if self.index_of(&endpoint).is_some() {
            return Ok(());
        }
        let registration = Some(Registration { name: name.into(), endpoint });
        if let Some(slot) = self.channels.iter_mut().find(|slot| slot.is_none()) {
            *slot = registration;
        } else {
            if self.channels.len() > usize::from(u8::MAX) {
                return Err("Too many socketcand channels".into());
            }
            self.channels.push(registration);
        }
        Ok(())
    }

    fn unregister_channel(&mut self, index: u8) {
        if let Some(slot) = self.channels.get_mut(usize::from(index)) {
            *slot = None;
        }
    }

    fn replace_registrations(&mut self, removed: &[u8], names: &[&str]) -> Result<(), String> {
        let mut updated = self.clone();
        for &index in removed {
            updated.unregister_channel(index);
        }
        for name in names {
            updated.register_channel(name)?;
        }
        *self = updated;
        Ok(())
    }

    fn list_channels(&self) -> Vec<(u8, String)> {
        self.channels.iter().enumerate().filter_map(|(index, channel)| {
            channel.as_ref().map(|channel| (index as u8, channel.name.clone()))
        }).collect()
    }

    fn channel_index(&self, name: &str) -> Option<u8> {
        self.index_of(&endpoint(name).ok()?)
    }

    fn capabilities(&self, _: u8) -> ChannelCapabilities {
        // RAW mode has no capability query. FD requires both a compatible
        // daemon and an FD interface configured on the server.
        ChannelCapabilities { fd: None, external_timing: true, fd_limitation: None }
    }

    fn open_channel(&mut self, index: u8, settings: ChannelSettings, _: Option<&str>) -> Result<(Box<dyn TxHandle>, Box<dyn RxHandle>), CanOpenError> {
        let channel = self.channels.get(usize::from(index)).and_then(Option::as_ref)
            .ok_or("Unknown socketcand channel")?;
        Self::connect(&channel.name, settings, &SocketcandConnect::default())
    }
}

impl SocketcandBackend {
    fn index_of(&self, endpoint: &(String, u16, String)) -> Option<u8> {
        let index = self.channels.iter().position(|slot| {
            slot.as_ref().is_some_and(|channel| &channel.endpoint == endpoint)
        })?;
        u8::try_from(index).ok()
    }

    pub(crate) fn same_endpoint(first: &str, second: &str) -> bool {
        endpoint(first).is_ok_and(|key| endpoint(second).is_ok_and(|other| key == other))
    }

    pub(crate) fn connect(
        name: &str, settings: ChannelSettings, opening: &SocketcandConnect,
    ) -> Result<(Box<dyn TxHandle>, Box<dyn RxHandle>), CanOpenError> {
        opening.check_cancelled()?;
        let (host, port, bus) = endpoint(name)?;
        let addresses = (host.as_str(), port).to_socket_addrs().map_err(|e| e.to_string())?;
        let mut rx = Self::connect_addresses(addresses, &bus, settings.mode, opening)?;
        rx.clock.listen_only = settings.listen_only;
        // Keep reads independent of writes. Serialize writes so an echo
        // cannot interleave with a send command.
        let writer = Arc::new(Mutex::new(rx.stream.try_clone().map_err(|e| e.to_string())?));
        let tx = SocketcandTx {
            clock: rx.clock.host,
            writer: Arc::clone(&writer),
            settings,
            fd_tx_rejected: Arc::clone(&rx.fd_tx_rejected),
        };
        rx.heartbeat = Some(Heartbeat { writer, due: Instant::now() + HEARTBEAT_INTERVAL, awaiting_echo: false });
        Ok((Box::new(tx), Box::new(rx)))
    }

    fn connect_addresses(
        addresses: impl IntoIterator<Item = SocketAddr>, bus: &str, mode: FrameFormat, opening: &SocketcandConnect,
    ) -> Result<SocketcandRx, String> {
        let mut last_error = "Socketcand host has no addresses".to_string();
        for address in addresses {
            opening.check_cancelled()?;
            let result = TcpStream::connect_timeout(&address, OPEN_TIMEOUT)
                .map_err(|e| e.to_string())
                .and_then(|stream| Self::negotiate(stream, bus, mode, opening));
            opening.check_cancelled()?;
            match result {
                Ok(rx) => return Ok(rx),
                Err(e) => last_error = format!("Socketcand {address}: {e}"),
            }
        }
        Err(last_error)
    }

    fn negotiate(stream: TcpStream, bus: &str, mode: FrameFormat, opening: &SocketcandConnect) -> Result<SocketcandRx, String> {
        stream.set_nodelay(true).map_err(|e| e.to_string())?;
        stream.set_write_timeout(Some(OPEN_TIMEOUT)).map_err(|e| e.to_string())?;
        let mut rx = SocketcandRx::new(stream);
        rx.mode = mode;
        let deadline = Instant::now() + OPEN_TIMEOUT;
        rx.expect_before("hi", deadline, opening)?;
        rx.stream.write_all(format!("< open {bus} >").as_bytes()).map_err(|e| e.to_string())?;
        rx.expect_before("ok", deadline, opening)?;
        rx.stream.write_all(b"< rawmode >").map_err(|e| e.to_string())?;
        rx.expect_before("ok", deadline, opening)?;
        // The daemon acknowledges the mode switch before binding the RAW socket.
        // An echo in RAW mode confirms the bind succeeded, even on a quiet bus.
        rx.stream.write_all(b"< echo >").map_err(|e| e.to_string())?;
        rx.wait_for_raw_echo(deadline, opening)?;
        Ok(rx)
    }
}
fn write_command(writer: &Mutex<TcpStream>, command: &[u8]) -> Result<Instant, String> {
    let mut stream = writer.lock().map_err(|e| e.to_string())?;
    let started = Instant::now();
    stream.write_all(command).map_err(|error| {
        // A failed write may leave a partial command. Close both halves so
        // RX reports a fatal failure and the channel can reconnect.
        let _ = stream.shutdown(Shutdown::Both);
        error.to_string()
    })?;
    Ok(started)
}

struct SocketcandTx {
    clock: HostClock,
    writer: Arc<Mutex<TcpStream>>,
    settings: ChannelSettings,
    fd_tx_rejected: Arc<AtomicBool>,
}
impl TxHandle for SocketcandTx {
    fn send(&mut self, frame: &mut CanFrame) -> Result<(), String> {
        if self.settings.listen_only { return Err("Socketcand channel is receive-only".into()); }
        frame.validate_transmit()?;
        // Both RAW commands use identifier width and separate hex data bytes.
        let id = if frame.is_extended { format!("{:08X}", frame.can_id) } else { format!("{:03X}", frame.can_id) };
        let len = frame.data.len();
        let mut command = match frame.metadata.format {
            FrameFormat::Classical => format!("< send {id} {len}"),
            FrameFormat::Fd if self.settings.mode == FrameFormat::Fd => {
                if self.fd_tx_rejected.load(Ordering::Relaxed) {
                    return Err(FD_TX_REJECTED.into());
                }
                let flags = if frame.metadata.brs { FD_BRS } else { 0 };
                format!("< fdsend {id} {flags:02X} {len}")
            }
            FrameFormat::Fd => return Err("Enable CAN FD on the Socketcand channel before sending CAN FD frames".into()),
        };
        for byte in &frame.data {
            use std::fmt::Write;
            write!(command, " {byte:x}").unwrap();
        }
        command.push_str(" >");
        // RAW mode has no positive send acknowledgement. Timestamp the start
        // of the successful TCP write, after waiting for any heartbeat write.
        let started = write_command(&self.writer, command.as_bytes())?;
        self.clock.stamp(frame, started);
        Ok(())
    }
    // RX owns shutdown. Dropping this clone must not interrupt an in-flight
    // receive and report a spurious fatal error during a deliberate Stop.
    fn close(&mut self) {}
}
struct SocketcandRx {
    stream: TcpStream,
    mode: FrameFormat,
    pending: Vec<u8>,
    pending_received_at: Instant,
    early_frames: VecDeque<(CanFrame, Instant)>,
    clock: ReceiveClock,
    heartbeat: Option<Heartbeat>,
    fd_tx_rejected: Arc<AtomicBool>,
}

struct Heartbeat {
    writer: Arc<Mutex<TcpStream>>,
    due: Instant,
    awaiting_echo: bool,
}

impl Heartbeat {
    fn poll(&mut self) -> Result<(), String> {
        if Instant::now() < self.due { return Ok(()); }
        if self.awaiting_echo { return Err("Socketcand heartbeat timed out".into()); }
        write_command(&self.writer, b"< echo >")?;
        self.awaiting_echo = true;
        self.due = Instant::now() + HEARTBEAT_TIMEOUT;
        Ok(())
    }

    fn echoed(&mut self) {
        self.awaiting_echo = false;
        self.due = Instant::now() + HEARTBEAT_INTERVAL;
    }
}

impl SocketcandRx {
    fn new(stream: TcpStream) -> Self {
        let host = HostClock::new();
        Self {
            stream,
            mode: FrameFormat::Classical,
            pending: Vec::new(),
            pending_received_at: host.start,
            early_frames: VecDeque::new(),
            clock: ReceiveClock::new(host, true),
            heartbeat: None,
            fd_tx_rejected: Arc::default(),
        }
    }
    fn buffered_message_end(&self) -> Option<usize> {
        // Bound the complete message as well as an unfinished one.
        self.pending.iter().take(MAX_MESSAGE_BYTES).position(|&byte| byte == b'>')
    }

    fn message(&mut self, deadline: Instant) -> Result<Option<String>, String> {
        loop {
            if let Some(end) = self.buffered_message_end() {
                let bytes: Vec<_> = self.pending.drain(..=end).collect();
                let text = std::str::from_utf8(&bytes).map_err(|_| "Non-ASCII socketcand response")?.trim();
                let text = text.strip_prefix('<').and_then(|s| s.strip_suffix('>')).ok_or("Malformed socketcand response")?;
                return Ok(Some(text.trim().to_owned()));
            }
            if self.pending.len() >= MAX_MESSAGE_BYTES { return Err("Socketcand response too large".into()); }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() { return Ok(None); }
            self.stream.set_read_timeout(Some(remaining)).map_err(|e| e.to_string())?;
            let mut buffer = [0; 1024];
            match self.stream.read(&mut buffer) {
                Ok(0) => return Err("Socketcand disconnected".into()),
                Ok(n) => {
                    // Complete messages are drained before another read, so this
                    // is when their closing delimiter became available.
                    self.pending_received_at = Instant::now();
                    self.pending.extend_from_slice(&buffer[..n]);
                }
                Err(e) if matches!(e.kind(), std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock) => return Ok(None),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(e.to_string()),
            }
        }
    }
    fn handshake_message(&mut self, deadline: Instant, opening: &SocketcandConnect) -> Result<Option<String>, String> {
        // Check cancellation between short reads so the handshake thread can
        // close its socket even when a cross-thread shutdown would leave a read blocked.
        loop {
            opening.check_cancelled()?;
            let read_deadline = deadline.min(Instant::now() + HANDSHAKE_READ_INTERVAL);
            let message = self.message(read_deadline)?;
            if message.is_some() || Instant::now() >= deadline {
                return Ok(message);
            }
        }
    }

    fn expect_before(&mut self, expected: &str, deadline: Instant, opening: &SocketcandConnect) -> Result<(), String> {
        let response = self.handshake_message(deadline, opening)?.ok_or("Socketcand handshake timed out")?;
        if response != expected { return Err(format!("Socketcand expected '{expected}', received '{response}'")); }
        Ok(())
    }

    fn wait_for_raw_echo(&mut self, deadline: Instant, opening: &SocketcandConnect) -> Result<(), String> {
        while Instant::now() < deadline {
            let Some(message) = self.handshake_message(deadline, opening)? else { break; };
            if message == "echo" { return Ok(()); }
            if let Some(frame) = self.decode_message(&message)? {
                if self.early_frames.len() == MAX_EARLY_FRAMES {
                    // A busy bus can fill the buffer while the echo makes a
                    // round trip. Keep recent traffic and finish opening.
                    self.early_frames.pop_front();
                }
                self.early_frames.push_back((frame, self.pending_received_at));
            }
        }
        Err("Socketcand RAW mode confirmation timed out".into())
    }

    fn decode_message(&mut self, message: &str) -> Result<Option<CanFrame>, String> {
        match message.split_whitespace().next() {
            Some("ok" | "echo") => return Ok(None),
            Some("fdframe") if self.mode == FrameFormat::Classical => return Ok(None),
            _ => {}
        }
        parse_frame(message).map(Some)
    }
}
impl RxHandle for SocketcandRx {
    fn receive(&mut self, timeout_ms: u64) -> Result<Option<CanFrame>, String> {
        Ok(self.receive_timed(timeout_ms)?.map(|(frame, _)| frame))
    }

    fn receive_timed(&mut self, timeout_ms: u64) -> Result<Option<(CanFrame, Instant)>, String> {
        if let Some((mut frame, at)) = self.early_frames.pop_front() {
            self.clock.stamp(&mut frame, at);
            return Ok(Some((frame, at)));
        }
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            let read_deadline = if let Some(heartbeat) = &mut self.heartbeat {
                heartbeat.poll()?;
                deadline.min(heartbeat.due)
            } else {
                deadline
            };
            let Some(message) = self.message(read_deadline)? else { return Ok(None); };
            if let Some(heartbeat) = self.heartbeat.as_mut().filter(|_| message == "echo") {
                heartbeat.echoed();
            }
            if self.mode == FrameFormat::Fd && message == "error unknown command" {
                // Legacy RAW servers reject fdsend while continuing to capture.
                if !self.fd_tx_rejected.swap(true, Ordering::Relaxed) {
                    log::warn!("{FD_TX_REJECTED}");
                }
            } else if let Some(mut frame) = self.decode_message(&message)? {
                self.clock.stamp(&mut frame, self.pending_received_at);
                return Ok(Some((frame, self.pending_received_at)));
            }
            // Ignored messages must not keep the RX worker from stopping.
            if Instant::now() >= deadline { return Ok(None); }
        }
    }

    fn buffered_receive_at(&self) -> Option<Instant> {
        self.early_frames.front().map(|(_, at)| *at).or_else(|| {
            self.buffered_message_end().map(|_| self.pending_received_at)
        })
    }

    fn close(&mut self) { let _ = self.stream.shutdown(Shutdown::Both); }
}
fn parse_frame(message: &str) -> Result<CanFrame, String> {
    let invalid = || format!("Invalid socketcand frame: {message}");
    let parts: Vec<_> = message.split_whitespace().collect();
    if parts.first() == Some(&"error") {
        if let ["error", class, timestamp @ ..] = parts.as_slice() {
            if timestamp.len() <= 1 && class.bytes().all(|b| b.is_ascii_hexdigit()) {
                let class = u32::from_str_radix(class, 16).map_err(|_| invalid())?;
                let mut frame = CanFrame {
                    metadata: Default::default(),
                    can_id: 0, is_extended: false, data: Vec::new(), timestamp_ms: None,
                    error: Some(format!("SocketCAN bus error 0x{class:X}")),
                };
                if let Some(ts) = timestamp.first() {
                    frame.set_timestamp_us(parse_timestamp_us(ts).ok_or_else(invalid)?);
                }
                return Ok(frame);
            }
        }
        return Err(format!("Socketcand server reported: {message}"));
    }
    let (id, timestamp, payload, metadata, max_bytes) = match parts.as_slice() {
        ["frame", id, timestamp, payload @ ..] if payload.len() <= 1 =>
            (id, timestamp, payload, FrameMetadata::default(), 8),
        ["fdframe", id, flags, timestamp, payload @ ..] if payload.len() <= 1 => {
            if flags.len() > 2 || !flags.bytes().all(|b| b.is_ascii_hexdigit()) { return Err(invalid()); }
            let flags = u8::from_str_radix(flags, 16).map_err(|_| invalid())?;
            let metadata = FrameMetadata::fd(flags & FD_BRS != 0, flags & FD_ESI != 0);
            (id, timestamp, payload, metadata, 64)
        }
        _ => return Err(invalid()),
    };
    let can_id = u32::from_str_radix(id, 16).map_err(|_| invalid())?;
    let is_extended = id.len() == 8;
    if !(id.len() == 3 || is_extended) || !id.bytes().all(|b| b.is_ascii_hexdigit())
        || can_id > if is_extended { 0x1fffffff } else { 0x7ff } { return Err(invalid()); }
    let timestamp_us = parse_timestamp_us(timestamp).ok_or_else(invalid)?;
    let payload = payload.first().copied().unwrap_or("");
    if payload.len() > 2 * max_bytes || payload.len() % 2 != 0 || !payload.bytes().all(|b| b.is_ascii_hexdigit()) { return Err(invalid()); }
    let data = (0..payload.len()).step_by(2).map(|i| u8::from_str_radix(&payload[i..i+2], 16).map_err(|_| invalid())).collect::<Result<_, _>>()?;
    let mut frame = CanFrame { metadata, can_id, is_extended, data, timestamp_ms: None, error: None };
    frame.set_timestamp_us(timestamp_us);
    Ok(frame)
}

fn parse_timestamp_us(timestamp: &str) -> Option<u64> {
    let (seconds, micros) = timestamp.split_once('.')?;
    if micros.len() != 6 || !micros.bytes().all(|b| b.is_ascii_digit()) { return None; }
    seconds.parse::<u64>().ok()?.checked_mul(1_000_000)?.checked_add(micros.parse::<u64>().ok()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now_ms() -> u64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64
    }

    impl SocketcandRx {
        fn expect(&mut self, expected: &str) -> Result<(), String> {
            self.expect_before(expected, Instant::now() + OPEN_TIMEOUT, &SocketcandConnect::default())
        }
    }
    #[test]
    fn addresses_and_frames() {
        assert_eq!(endpoint("vcan0@SIL (can://127.0.0.1:29537)").unwrap(), endpoint("can://127.0.0.1:29537/vcan0").unwrap());
        assert_eq!(endpoint("can://[::1]/vcan0").unwrap(), ("::1".into(), 29536, "vcan0".into()));
        assert!(endpoint("can://localhost/").is_err());
        assert!(endpoint("can://localhost/can0%20>").is_err());
        assert!(endpoint("can:///can0").is_err());
        assert!(endpoint("can://local%20host/can0").is_err());
        assert!(endpoint("can://localhost:0/can0").is_err());
        assert!(endpoint("vcan0@SIL (can://localhost/can1)").is_err());
        let f = parse_frame("frame 00000123 1700000000.123456 01FF").unwrap();
        assert!(f.is_extended);
        assert_eq!(f.data, [1,255]);
        assert_eq!(f.timestamp_ms, Some(1700000000123));
        assert_eq!(f.metadata.timestamp_sub_ms_us, Some(456));
        assert!(parse_frame("frame 123 1.000000").unwrap().data.is_empty());
        assert_eq!(parse_frame("fdframe 123 02 1.000000").unwrap().metadata,
            FrameMetadata { timestamp_sub_ms_us: Some(0), ..FrameMetadata::fd(false, true) });
        for bad in [
            "frame 800 1.000000 FF", "frame 123 1.000000 F", "frame 123 NaN FF", "error denied",
            "fdframe +12 01 1.000000", "fdframe 123 0100 1.000000", "fdframe 123 03 1.000000 F",
        ] {
            assert!(parse_frame(bad).is_err(), "{bad}");
        }
        assert!(parse_frame(&format!("fdframe 123 01 1.000000 {}", "FF".repeat(65))).is_err());
    }

    #[test]
    fn address_parsing_does_not_rewrite_the_requested_interface() {
        for address in [
            "can://localhost/other/../can0",
            "can://localhost/./can0",
            "can://localhost/%2e/can0",
            "can://localhost/ca\tn0",
            "can://@localhost/can0",
            "can0@SIL (can://localhost/.)",
            "..@SIL (can://localhost)",
        ] {
            assert!(endpoint(address).is_err(), "{address:?}");
        }
        assert_eq!(
            endpoint("can0.1@SIL (can://localhost:29536/)").unwrap(),
            endpoint("can://localhost/can0.1").unwrap(),
        );
    }

    #[test]
    fn equivalent_addresses_share_an_index_without_changing_the_saved_name() {
        let mut backend = SocketcandBackend::default();
        let saved = "vcan0@SIL (can://LOCALHOST:29536)";
        let equivalent = "can://localhost/vcan0";
        backend.register_channel(saved).unwrap();
        backend.register_channel(equivalent).unwrap();
        assert_eq!(backend.channel_index(equivalent), backend.channel_index(saved));
        assert_eq!(backend.list_channels(), [(0, saved.into())]);
        assert!(!SocketcandBackend::same_endpoint(saved, "can://localhost/VCAN0"));
        assert!(!SocketcandBackend::same_endpoint(saved, "can://localhost:30000/vcan0"));
    }

    #[test]
    fn removed_endpoints_free_slots_without_renumbering_other_channels() {
        let mut backend = SocketcandBackend::default();
        for index in 0..=u8::MAX {
            backend.register_channel(&format!("can://localhost/can{index}")).unwrap();
        }
        let replacement = "can://localhost/vcan0";
        assert!(backend.register_channel(replacement).is_err());
        backend.unregister_channel(0);
        assert_eq!(backend.channel_index("can://localhost/can0"), None);
        assert_eq!(backend.list_channels()[0], (1, "can://localhost/can1".into()));
        assert_eq!(backend.channel_index("can://localhost/can1"), Some(1));
        backend.register_channel(replacement).unwrap();
        assert_eq!(backend.channel_index(replacement), Some(0));
        assert_eq!(backend.list_channels().len(), 256);
    }

    #[test]
    fn replacing_endpoints_is_atomic_and_can_reuse_a_slot_at_capacity() {
        let mut backend = SocketcandBackend::default();
        for index in 0..=u8::MAX {
            backend.register_channel(&format!("can://localhost/can{index}")).unwrap();
        }
        let previous = "can://localhost/can0";
        let replacement = "can://localhost/vcan0";
        assert!(backend.replace_registrations(&[0], &[replacement, "can://localhost/"]).is_err());
        assert_eq!(backend.channel_index(previous), Some(0));
        assert_eq!(backend.channel_index(replacement), None);
        backend.replace_registrations(&[0], &[replacement]).unwrap();
        assert_eq!(backend.channel_index(previous), None);
        assert_eq!(backend.channel_index(replacement), Some(0));
        assert_eq!(backend.channel_index("can://localhost/can1"), Some(1));
    }

    #[test]
    fn oversized_messages_are_rejected_even_with_a_terminator() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let _peer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (stream, _) = listener.accept().unwrap();
        let mut rx = SocketcandRx::new(stream);
        let mut message = format!("<{}>", " ".repeat(MAX_MESSAGE_BYTES - 2)).into_bytes();
        message.extend_from_slice(b"< ok >");
        rx.pending = message;
        assert_eq!(rx.message(Instant::now()).unwrap().as_deref(), Some(""));
        assert_eq!(rx.message(Instant::now()).unwrap().as_deref(), Some("ok"));
        rx.pending = format!("<{}>", " ".repeat(MAX_MESSAGE_BYTES - 1)).into_bytes();
        assert_eq!(rx.message(Instant::now()).unwrap_err(), "Socketcand response too large");
    }
    #[test]
    fn partial_messages_survive_timeouts() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let mut sender = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (stream, _) = listener.accept().unwrap();
        let mut rx = SocketcandRx::new(stream);
        sender.write_all(b"< frame 123 1.").unwrap();
        assert!(rx.receive(20).unwrap().is_none());
        sender.write_all(b"000000 AA >").unwrap();
        assert_eq!(rx.receive(100).unwrap().unwrap().data, [0xAA]);
        assert!(parse_frame("error 004 1.000000").unwrap().error.is_some());
    }
    #[test]
    fn coalesced_frames_remain_pending_between_receive_callbacks() {
        use super::super::{rx_loop, LiveChannel};

        struct CheckedRx {
            rx: SocketcandRx,
            live: LiveChannel,
            received: usize,
        }

        impl RxHandle for CheckedRx {
            fn receive(&mut self, timeout_ms: u64) -> Result<Option<CanFrame>, String> {
                Ok(self.receive_timed(timeout_ms)?.map(|(frame, _)| frame))
            }

            fn receive_timed(&mut self, timeout_ms: u64) -> Result<Option<(CanFrame, Instant)>, String> {
                if self.received == 2 {
                    // The remaining partial message has no receive timestamp yet.
                    assert_eq!(self.live.pending_rx(), None);
                    self.live.stop.store(true, Ordering::Release);
                    return Ok(None);
                }
                if self.received == 1 {
                    assert_eq!(self.live.pending_rx(), Some(self.rx.pending_received_at));
                }
                self.received += 1;
                self.rx.receive_timed(timeout_ms)
            }

            fn buffered_receive_at(&self) -> Option<Instant> { self.rx.buffered_receive_at() }

            fn close(&mut self) { self.rx.close(); }
        }

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let _sender = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (stream, _) = listener.accept().unwrap();
        let mut rx = SocketcandRx::new(stream);
        rx.pending = b"< frame 123 1.000000 AA >< frame 7E8 1.000001 0462F19042 >< frame 123".to_vec();
        let live = LiveChannel::new(ChannelSettings {
            mode: FrameFormat::Classical,
            bitrate: 500_000,
            data_bitrate: None,
            timing: Default::default(),
            listen_only: false,
        });
        let callback_live = live.clone();
        rx_loop(
            Box::new(CheckedRx { rx, live: live.clone(), received: 0 }),
            live,
            0,
            Arc::new(move |_, _, boundary| assert_eq!(callback_live.pending_rx(), Some(boundary.at))),
            Arc::new(|_, error, _, _| panic!("Unexpected receive error: {error}")),
            Arc::new(|_, _| {}),
        );
    }

    #[test]
    fn tcp_handshake_coalesced_frames_and_disconnect() {
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut peer = SocketcandRx::new(stream);
            peer.stream.write_all(b"< hi >").unwrap();
            peer.expect("open vcan0").unwrap();
            peer.stream.write_all(b"< ok >").unwrap();
            peer.expect("rawmode").unwrap();
            peer.stream.write_all(b"< ok >< frame 123 1.000000 AA >< frame 00000123 2.000000 >").unwrap();
            peer.expect("echo").unwrap();
            peer.stream.write_all(b"< echo >").unwrap();
        });
        let mut backend = SocketcandBackend::default();
        backend.register_channel(&format!("can://{address}/vcan0")).unwrap();
        let (mut tx, mut rx) = backend.open_channel(0, ChannelSettings { mode: FrameFormat::Classical, bitrate: 0, data_bitrate: None, timing: Default::default(), listen_only: true }, None).unwrap();
        assert!(tx.send(&mut frame(0x123, false, vec![1])).unwrap_err().contains("receive-only"));
        // A send after opening must not accept either frame as its reply.
        let opened_at = Instant::now();
        let (first, first_at) = rx.receive_timed(100).unwrap().unwrap();
        let (second, second_at) = rx.receive_timed(100).unwrap().unwrap();
        assert_eq!(first.data, [0xAA]);
        assert!(second.is_extended);
        assert!(first_at <= second_at && second_at < opened_at);
        server.join().unwrap();
        // Joining the server closes its socket, but TCP can deliver EOF later.
        let deadline = Instant::now() + OPEN_TIMEOUT;
        loop {
            match rx.receive(100) {
                Err(error) => {
                    assert_eq!(error, "Socketcand disconnected");
                    break;
                }
                Ok(None) => assert!(Instant::now() < deadline, "Socketcand did not report EOF"),
                Ok(Some(frame)) => panic!("Unexpected frame after disconnect: {frame:?}"),
            }
        }
        rx.close();
    }

    #[test]
    fn mode_switch_acknowledgement_alone_does_not_open_a_channel() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut peer = SocketcandRx::new(stream);
            peer.stream.write_all(b"< hi >").unwrap();
            peer.expect("open vcan0").unwrap();
            peer.stream.write_all(b"< ok >").unwrap();
            peer.expect("rawmode").unwrap();
            peer.stream.write_all(b"< ok >").unwrap();
            peer.expect("echo").unwrap();
            // The daemon can disconnect here if the RAW socket could not bind.
        });
        let settings = ChannelSettings { mode: FrameFormat::Classical, bitrate: 0, data_bitrate: None, timing: Default::default(), listen_only: false };
        let result = SocketcandBackend::connect(&format!("can://{address}/vcan0"), settings, &SocketcandConnect::default());
        assert!(result.is_err());
        server.join().unwrap();
    }

    #[test]
    fn address_fallback_continues_after_a_successful_tcp_connect_with_a_failed_handshake() {
        let rejected = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let working = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addresses = [rejected.local_addr().unwrap(), working.local_addr().unwrap()];
        let server = std::thread::spawn(move || {
            let (mut stream, _) = rejected.accept().unwrap();
            stream.write_all(b"< different protocol >").unwrap();
            let (stream, _) = working.accept().unwrap();
            let mut peer = SocketcandRx::new(stream);
            peer.stream.write_all(b"< h").unwrap();
            // The full handshake deadline still applies across read intervals.
            std::thread::sleep(HANDSHAKE_READ_INTERVAL * 2);
            peer.stream.write_all(b"i >").unwrap();
            peer.expect("open vcan0").unwrap();
            peer.stream.write_all(b"< ok >").unwrap();
            peer.expect("rawmode").unwrap();
            peer.stream.write_all(b"< ok >").unwrap();
            peer.expect("echo").unwrap();
            peer.stream.write_all(b"< echo >").unwrap();
        });
        let rx = SocketcandBackend::connect_addresses(addresses, "vcan0", FrameFormat::Classical, &SocketcandConnect::default()).unwrap();
        assert_eq!(rx.stream.peer_addr().unwrap(), addresses[1]);
        server.join().unwrap();
    }

    #[test]
    fn cancellation_disconnects_the_handshaking_peer_and_skips_fallback() {
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let fallback = TcpListener::bind("127.0.0.1:0").unwrap();
        let addresses = [listener.local_addr().unwrap(), fallback.local_addr().unwrap()];
        let opening = Arc::new(SocketcandConnect::default());
        let in_flight = Arc::clone(&opening);
        let client = std::thread::spawn(move || {
            SocketcandBackend::connect_addresses(addresses, "vcan0", FrameFormat::Classical, &in_flight)
                .err().unwrap()
        });

        let (stream, _) = listener.accept().unwrap();
        let mut peer = SocketcandRx::new(stream);
        peer.stream.write_all(b"< hi >").unwrap();
        peer.expect("open vcan0").unwrap();
        opening.cancel();

        peer.stream.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
        assert_eq!(peer.stream.read(&mut [0; 1]).unwrap(), 0);
        assert_eq!(client.join().unwrap(), SOCKETCAND_OPEN_CANCELLED);
        fallback.set_nonblocking(true).unwrap();
        assert_eq!(fallback.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
    }

    #[test]
    fn documented_bus_error_without_a_timestamp_is_still_a_frame() {
        let frame = parse_frame("error 004").unwrap();
        assert_eq!(frame.error.as_deref(), Some("SocketCAN bus error 0x4"));
        assert!(frame.timestamp_ms.is_none());
        assert_eq!(parse_frame("error unknown command").unwrap_err(), "Socketcand server reported: error unknown command");
    }

    #[test]
    fn a_busy_bus_during_the_raw_handshake_keeps_the_latest_frames() {
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut sender = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (stream, _) = listener.accept().unwrap();
        let server = std::thread::spawn(move || {
            let mut batch = String::new();
            for n in 0..=MAX_EARLY_FRAMES {
                use std::fmt::Write;
                write!(batch, "< frame {n:03X} 1.000000 >").unwrap();
            }
            batch.push_str("< echo >");
            sender.write_all(batch.as_bytes()).unwrap();
        });
        let mut rx = SocketcandRx::new(stream);
        rx.wait_for_raw_echo(Instant::now() + OPEN_TIMEOUT, &SocketcandConnect::default()).unwrap();
        assert_eq!(rx.early_frames.len(), MAX_EARLY_FRAMES);
        assert_eq!(rx.early_frames.front().unwrap().0.can_id, 1);
        assert_eq!(rx.early_frames.back().unwrap().0.can_id, MAX_EARLY_FRAMES as u32);
        server.join().unwrap();
    }

    #[test]
    fn raw_heartbeat_keeps_frames_and_detects_a_silent_peer() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let stream = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (peer, _) = listener.accept().unwrap();
        let mut peer = SocketcandRx::new(peer);
        let writer = Arc::new(Mutex::new(stream.try_clone().unwrap()));
        let mut rx = SocketcandRx::new(stream);
        rx.heartbeat = Some(Heartbeat { writer, due: Instant::now(), awaiting_echo: false });

        assert!(rx.receive(0).unwrap().is_none());
        peer.expect("echo").unwrap();
        peer.stream.write_all(b"< echo >< frame 123 1.000000 AA >").unwrap();
        assert_eq!(rx.receive(1000).unwrap().unwrap().data, [0xAA]);
        assert!(!rx.heartbeat.as_ref().unwrap().awaiting_echo);

        rx.heartbeat.as_mut().unwrap().due = Instant::now();
        assert!(rx.receive(0).unwrap().is_none());
        peer.expect("echo").unwrap();
        rx.heartbeat.as_mut().unwrap().due = Instant::now();
        assert_eq!(rx.receive(50).unwrap_err(), "Socketcand heartbeat timed out");
    }

    #[test]
    fn classical_mode_skips_fd_frames_and_keeps_the_local_timeline() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let _peer = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (stream, _) = listener.accept().unwrap();
        let mut rx = SocketcandRx::new(stream);
        rx.pending = b"< fdframe 123 01 1.000000 AABB >< frame 123 1.000000 AA >< fdframe 123 00 1.500000 FF >< error 004 2.000000 >< frame 00000123 2.250000 BB >".to_vec();
        let before = rx.clock.host.epoch_us / 1000;
        let first = rx.receive(100).unwrap().unwrap();
        let first_ts = first.timestamp_ms.unwrap();
        assert!((before..=now_ms()).contains(&first_ts));
        assert_eq!(first.data, [0xAA]);
        let error = rx.receive(100).unwrap().unwrap();
        assert!(error.error.is_some());
        assert_eq!(error.timestamp_ms, Some(first_ts + 1000));
        let next = rx.receive(100).unwrap().unwrap();
        assert!(next.is_extended);
        assert_eq!(next.timestamp_ms, Some(first_ts + 1250));
        rx.pending = b"< fdframe 123 00 3.000000 AA >< frame 123 3.000000 CC >".to_vec();
        assert!(rx.receive(0).unwrap().is_none());
        assert_eq!(rx.receive(100).unwrap().unwrap().data, [0xCC]);
    }

    #[test]
    fn listen_only_preserves_server_microseconds_across_a_millisecond_boundary() {
        let host = HostClock { start: Instant::now(), epoch_us: 1_700_000_000_000_000 };
        let mut clock = ReceiveClock::new(host, true);
        let mut receive = |message| {
            let mut frame = parse_frame(message).unwrap();
            clock.stamp(&mut frame, host.start);
            frame.timestamp_ms.unwrap() * 1000 + u64::from(frame.metadata.timestamp_sub_ms_us.unwrap_or(0))
        };
        let first = receive("frame 123 1.000990 AA");
        assert_eq!(receive("fdframe 123 01 1.001020 BB") - first, 30);
        assert_eq!(receive("error 004 1.001125") - first, 135);
    }

    #[test]
    fn clock_anchor_handles_servers_ahead_of_and_behind_the_client() {
        let host = HostClock { start: Instant::now(), epoch_us: 1_700_000_000_000_000 };
        for server_base in [1000, 1_800_000_000_000] {
            let mut clock = ReceiveClock::new(host, true);
            let mut receive = |server_ms, elapsed_ms| {
                let mut rx = frame(0x123, false, vec![]);
                rx.timestamp_ms = Some(server_ms);
                clock.stamp(&mut rx, host.start + Duration::from_millis(elapsed_ms));
                rx.timestamp_ms.unwrap()
            };
            assert_eq!(receive(server_base, 0), 1_700_000_000_000);
            // Network jitter does not change the interval between samples.
            assert_eq!(receive(server_base + 125, 5000), 1_700_000_000_125);
            assert_eq!(receive(server_base - 125, 5100), 1_699_999_999_875);
        }
    }

    fn frame(id: u32, extended: bool, data: Vec<u8>) -> CanFrame {
        CanFrame { metadata: Default::default(), can_id: id, is_extended: extended, data, timestamp_ms: None, error: None }
    }

    #[test]
    fn tcp_transmit_uses_identifier_width_and_separate_payload_bytes() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut peer = SocketcandRx::new(stream);
            peer.stream.write_all(b"< hi >").unwrap();
            peer.expect("open vcan0").unwrap();
            peer.stream.write_all(b"< ok >").unwrap();
            peer.expect("rawmode").unwrap();
            peer.stream.write_all(b"< ok >< frame 123 1.000000 AA >").unwrap();
            peer.expect("echo").unwrap();
            peer.stream.write_all(b"< echo >").unwrap();
            peer.expect("send 123 2 1 ff").unwrap();
            peer.expect("send 00000123 0").unwrap();
            peer.expect("send 1FFFFFFF 8 0 1 2 3 4 5 6 ff").unwrap();
            // The server clock stepped backwards after the handshake. The
            // response still arrived after the client's successful writes.
            peer.stream.write_all(b"< frame 124 0.100000 BB >< error 004 >").unwrap();
        });
        let before = now_ms();
        let mut backend = SocketcandBackend::default();
        backend.register_channel(&format!("can://{address}/vcan0")).unwrap();
        let (mut tx, mut rx) = backend.open_channel(0, ChannelSettings { mode: FrameFormat::Classical, bitrate: 0, data_bitrate: None, timing: Default::default(), listen_only: false }, None).unwrap();
        for mut invalid in [frame(0x800, false, vec![]), frame(0x2000_0000, true, vec![]), frame(1, false, vec![0; 9])] {
            assert!(tx.send(&mut invalid).is_err());
            assert!(invalid.timestamp_ms.is_none());
        }
        let mut writes = Vec::new();
        for mut valid in [frame(0x123, false, vec![1, 255]), frame(0x123, true, vec![]), frame(0x1FFF_FFFF, true, vec![0, 1, 2, 3, 4, 5, 6, 255])] {
            tx.send(&mut valid).unwrap();
            assert!((before..=now_ms()).contains(&valid.timestamp_ms.unwrap()));
            writes.push(valid);
        }
        let early = rx.receive(1000).unwrap().unwrap();
        let reply = rx.receive(1000).unwrap().unwrap();
        let error = rx.receive(1000).unwrap().unwrap();
        assert_eq!(early.data, [0xAA]);
        assert_eq!(reply.data, [0xBB]);
        assert!(error.error.is_some());
        let time = |f: &CanFrame| (f.timestamp_ms.unwrap(), f.metadata.timestamp_sub_ms_us.unwrap());
        assert!(time(&early) <= time(&writes[0]));
        assert!(time(writes.last().unwrap()) <= time(&reply));
        assert!(time(&reply) <= time(&error));
        assert!(rx.receive(1000).is_err());
        tx.close();
        rx.close();
        server.join().unwrap();
    }

    #[test]
    fn legacy_server_rejecting_fd_send_keeps_classical_traffic_working() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut peer = SocketcandRx::new(stream);
            peer.stream.write_all(b"< hi >").unwrap();
            peer.expect("open vcan0").unwrap();
            peer.stream.write_all(b"< ok >").unwrap();
            peer.expect("rawmode").unwrap();
            peer.stream.write_all(b"< ok >").unwrap();
            peer.expect("echo").unwrap();
            peer.stream.write_all(b"< echo >").unwrap();
            peer.expect("fdsend 123 01 1 a").unwrap();
            peer.stream.write_all(b"< error unknown command >< frame 124 1.100000 BB >").unwrap();
            peer.expect("send 123 1 c").unwrap();
        });

        let settings = ChannelSettings { mode: FrameFormat::Fd, bitrate: 0, data_bitrate: None, timing: Default::default(), listen_only: false };
        let (mut tx, mut rx) = SocketcandBackend::connect(
            &format!("can://{address}/vcan0"), settings, &SocketcandConnect::default(),
        ).unwrap();
        let mut fd = frame(0x123, false, vec![0x0A]);
        fd.metadata = FrameMetadata::fd(true, false);
        tx.send(&mut fd).unwrap();

        assert_eq!(rx.receive(1000).unwrap().unwrap().data, [0xBB]);
        assert!(tx.send(&mut fd).unwrap_err().contains("rejected CAN FD transmission"));
        tx.send(&mut frame(0x123, false, vec![0x0C])).unwrap();
        server.join().unwrap();
    }

    #[test]
    fn receive_only_blocks_transmit_and_write_failures_are_reported() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let stream = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (peer, _) = listener.accept().unwrap();
        let settings = ChannelSettings { mode: FrameFormat::Fd, bitrate: 0, data_bitrate: None, timing: Default::default(), listen_only: true };
        let mut tx = SocketcandTx { clock: HostClock::new(), writer: Arc::new(Mutex::new(stream)), settings, fd_tx_rejected: Arc::default() };
        let mut f = frame(0x123, false, vec![1]);
        assert!(tx.send(&mut f).unwrap_err().contains("receive-only"));
        f.metadata = FrameMetadata::fd(true, false);
        assert!(tx.send(&mut f).unwrap_err().contains("receive-only"));
        assert!(f.timestamp_ms.is_none());
        let mut peer = SocketcandRx::new(peer);
        assert!(peer.message(Instant::now() + Duration::from_millis(20)).unwrap().is_none());
        tx.settings.listen_only = false;
        tx.writer.lock().unwrap().shutdown(Shutdown::Both).unwrap();
        assert!(tx.send(&mut f).is_err());
        assert!(f.timestamp_ms.is_none());
    }

    #[test]
    fn queued_diagnostic_and_fd_transmissions_share_the_mixed_capture_connection() {
        use super::super::{Can, DiagnosticTx, LiveChannel};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (sent, transmitted) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut peer = SocketcandRx::new(stream);
            peer.stream.write_all(b"< hi >").unwrap();
            peer.expect("open vcan0").unwrap();
            peer.stream.write_all(b"< ok >").unwrap();
            peer.expect("rawmode").unwrap();
            peer.stream.write_all(b"< ok >< frame 00000123 1.000000 FF >< fdframe 00000123 03 1.125000 FF >").unwrap();
            peer.expect("echo").unwrap();
            peer.stream.write_all(b"< echo >").unwrap();
            let incoming = format!("< fdframe 123 00 1.250000 {} >", "AB".repeat(64));
            peer.stream.write_all(incoming.as_bytes()).unwrap();
            let fd_command = format!("fdsend 00000123 01 64{}", " ab".repeat(64));
            let mut classic_once = 0;
            let mut fd_once = 0;
            let mut periodic = 0;
            while classic_once < 1 || fd_once < 1 || periodic < 2 {
                match peer.message(Instant::now() + Duration::from_secs(3)).unwrap().as_deref() {
                    Some("send 7E0 4 3 22 f1 90") => classic_once += 1,
                    Some("fdsend 123 00 0") => fd_once += 1,
                    Some(command) if command == fd_command => periodic += 1,
                    other => panic!("unexpected command: {other:?}"),
                }
            }
            sent.send(()).unwrap();
            // Keep the connection alive until the client deliberately closes.
            while peer.message(Instant::now() + Duration::from_secs(3)).is_ok_and(|m| m.is_some()) {}
        });
        let (received, events) = std::sync::mpsc::channel();
        let (failed, errors) = std::sync::mpsc::channel();
        let (opened, connection) = std::sync::mpsc::channel::<LiveChannel>();
        let (sent, local_tx) = std::sync::mpsc::channel();
        let mut can = Can::new(
            SocketcandBackend::default(),
            move |_, frame, _| { received.send(frame).unwrap(); },
            move |_, frame, boundary, _| {
                if boundary.diagnostic.is_some() {
                    sent.send((frame, boundary)).unwrap();
                }
            },
            move |_, error, fatal, _| { failed.send((error, fatal)).unwrap(); },
            |_, _| {},
            move |_, live| { opened.send(live).unwrap(); },
        );
        can.register_channel(&format!("can://{address}/vcan0")).unwrap();
        can.open(0, ChannelSettings { mode: FrameFormat::Fd, bitrate: 0, data_bitrate: None, timing: Default::default(), listen_only: false }, None).unwrap();
        let live = connection.recv_timeout(Duration::from_secs(3)).unwrap();
        let diagnostic = Arc::new(DiagnosticTx::new(1, live.instance, Instant::now() + Duration::from_secs(3)));
        live.enqueue_diagnostic(frame(0x7e0, false, vec![3, 0x22, 0xf1, 0x90]), diagnostic.clone()).unwrap();
        let mut empty_fd = frame(0x123, false, vec![]);
        empty_fd.metadata = FrameMetadata::fd(false, false);
        can.send_once(0, empty_fd).unwrap();
        let mut long_fd = frame(0x123, true, vec![0xAB; 64]);
        long_fd.metadata = FrameMetadata::fd(true, false);
        let periodic = can.add_periodic(0, long_fd, 10, None).unwrap();
        let classic = events.recv_timeout(Duration::from_secs(3)).unwrap();
        let short = events.recv_timeout(Duration::from_secs(3)).unwrap();
        let long = events.recv_timeout(Duration::from_secs(3)).unwrap();
        for (frame, expected) in [(&classic, FrameMetadata::default()), (&short, FrameMetadata::fd(true, true)), (&long, FrameMetadata::fd(false, false))] {
            assert_eq!((frame.metadata.format, frame.metadata.brs, frame.metadata.esi), (expected.format, expected.brs, expected.esi));
            assert!(frame.metadata.timestamp_sub_ms_us.is_some());
        }
        for f in [&classic, &short] {
            assert_eq!(f.can_id, 0x123);
            assert!(f.is_extended);
            assert_eq!(f.data, [0xFF]);
        }
        let first = classic.metadata.sample_timestamp_ms.unwrap();
        assert_eq!(short.metadata.sample_timestamp_ms, Some(first + 125));
        assert_eq!(long.metadata.sample_timestamp_ms, Some(first + 250));
        assert_eq!(long.data, [0xAB; 64]);
        // Wait for observed commands rather than relying on a scheduling delay.
        transmitted.recv_timeout(Duration::from_secs(3)).unwrap();
        let (sent, boundary) = local_tx.recv_timeout(Duration::from_secs(3)).unwrap();
        assert_eq!(sent.data, [3, 0x22, 0xf1, 0x90]);
        assert_eq!(boundary.diagnostic, Some(1));
        assert_eq!(boundary.instance, live.instance);
        assert!(matches!(diagnostic.state().completed, Some((at, Ok(()))) if at == boundary.at));
        can.remove_periodic(0, periodic).unwrap();
        can.close(0).unwrap();
        server.join().unwrap();
        assert!(errors.try_recv().is_err(), "deliberate Stop must not report a channel failure");
    }
}
