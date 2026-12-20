use super::{StoredFrame, Transport};
use crate::can_communication::FrameFormat;
use serde::Serialize;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

pub(super) const HEADER: &str = "timestamp_ms,elapsed_s,channel,can_id,direction,dlc,data,message,pgn,src,dst,prio,reassembled,frame_format,brs,esi\n";

fn elapsed_seconds(ms: u64, sub_ms_us: u16, start_ms: u64) -> (f64, usize) {
    let elapsed = (ms as f64 - start_ms as f64 + f64::from(sub_ms_us) / 1000.0) / 1000.0;
    let precision = if sub_ms_us == 0 { 3 } else { 6 };
    (elapsed, precision)
}

pub(super) fn write_signals<'a>(
    writer: &mut impl Write,
    frames: impl Iterator<Item = (&'a str, &'a StoredFrame)>,
    start_ms: u64,
) -> std::io::Result<usize> {
    // All signals decoded from one frame share its source timestamp.
    let mut frames: Vec<_> = frames.filter(|(_, frame)| !frame.signals.is_empty()).collect();
    frames.sort_unstable_by_key(|(_, frame)| (frame.sample_time_us(), frame.sequence));
    writeln!(writer, "timestamp_ms,elapsed_s,channel,message,signal_name,value,unit")?;
    let mut count = 0;
    for (channel, frame) in frames {
        let us = frame.sample_time_us();
        let ms = us / 1000;
        let (elapsed, precision) = elapsed_seconds(ms, (us % 1000) as u16, start_ms);
        let message = frame.message_name.as_deref().unwrap_or("");
        for signal in &frame.signals {
            writeln!(writer, "{ms},{elapsed:.precision$},{channel},{message},{},{},{}", signal.name, signal.value, signal.unit)?;
            count += 1;
        }
    }
    Ok(count)
}

pub(super) fn write_frame(writer: &mut impl Write, channel: &str, f: &StoredFrame, start_ms: u64) -> std::io::Result<()> {
    let (elapsed, precision) = elapsed_seconds(f.timestamp_ms, f.metadata.timestamp_sub_ms_us.unwrap_or(0), start_ms);
    let id = if f.is_extended {
        format!("{:08X}", f.can_id)
    } else {
        format!("{:03X}", f.can_id)
    };
    let data = f.data.iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(" ");
    let message = f.message_name.as_deref().or(f.error.as_deref()).unwrap_or("").replace('"', "\"\"");
    let j1939 = f
        .j1939
        .map(|j| format!("{:X},{:02X},{:02X},{}", j.pgn, j.sa, j.da, j.priority))
        .unwrap_or_else(|| ",,,".into());
    writeln!(
        writer,
        "{},{elapsed:.precision$},\"{}\",{},{},{},\"{}\",\"{}\",{},{},{},{},{}",
        f.timestamp_ms,
        channel.replace('"', "\"\""),
        id,
        f.direction,
        f.data.len(),
        data,
        message,
        j1939,
        u8::from(f.reassembled.is_some()),
        match f.reassembled {
            Some(Transport::J1939) => "j1939_tp",
            Some(Transport::IsoTp) => "isotp",
            None if f.error.is_some() => "error",
            None => match f.metadata.format { FrameFormat::Classical => "classical", FrameFormat::Fd => "fd" },
        },
        u8::from(f.metadata.brs),
        u8::from(f.metadata.esi),
    )
}

#[derive(Clone, Default, Serialize)]
pub struct RecordingStatus {
    pub active: bool,
    pub path: String,
    pub frames: u64,
    pub bytes: u64,
    pub error: Option<String>,
}

#[derive(Default)]
pub(super) struct Recorder {
    sender: Option<mpsc::SyncSender<(String, StoredFrame)>>,
    worker: Option<JoinHandle<()>>,
    status: Arc<Mutex<RecordingStatus>>,
}

impl Recorder {
    pub fn enabled(&self) -> bool {
        self.sender.is_some()
    }

    pub fn status(&self) -> RecordingStatus {
        self.status.lock().unwrap().clone()
    }

    pub fn start(&mut self, path: String, start_ms: u64) -> Result<(), String> {
        if self.status().active {
            return Err("Already recording".into());
        }
        self.stop();
        let mut file = BufWriter::new(File::create(&path).map_err(|e| e.to_string())?);
        file.write_all(HEADER.as_bytes())
            .and_then(|_| file.flush())
            .map_err(|e| e.to_string())?;
        let status = Arc::new(Mutex::new(RecordingStatus {
            active: true,
            path,
            bytes: HEADER.len() as u64,
            ..Default::default()
        }));
        let progress = Arc::clone(&status);
        // Bounded memory; never stall CAN reception waiting for a slow disk.
        let (sender, receiver) = mpsc::sync_channel::<(String, StoredFrame)>(8192);
        let worker = std::thread::Builder::new()
            .name("can-recording".into())
            .spawn(move || {
                let result = (|| -> std::io::Result<()> {
                    loop {
                        let next = receiver.recv_timeout(Duration::from_millis(250));
                        let disconnected = matches!(next, Err(mpsc::RecvTimeoutError::Disconnected));
                        let mut count = 0;
                        if let Ok((channel, frame)) = next {
                            write_frame(&mut file, &channel, &frame, start_ms)?;
                            count += 1;
                            for (channel, frame) in receiver.try_iter().take(1023) {
                                write_frame(&mut file, &channel, &frame, start_ms)?;
                                count += 1;
                            }
                        }
                        file.flush()?;
                        let bytes = file.get_ref().metadata()?.len();
                        let mut state = progress.lock().unwrap();
                        state.frames += count;
                        state.bytes = bytes;
                        if disconnected {
                            break;
                        }
                    }
                    Ok(())
                })();
                let mut state = progress.lock().unwrap();
                state.active = false;
                if let Err(error) = result {
                    state.error = Some(format!("Recording failed: {error}"));
                }
            })
            .map_err(|e| e.to_string())?;
        self.status = status;
        self.sender = Some(sender);
        self.worker = Some(worker);
        Ok(())
    }

    pub fn record(&mut self, channel: &str, frame: &StoredFrame) {
        let Some(sender) = &self.sender else { return };
        let mut copy = frame.clone();
        copy.signals.clear();
        if let Err(error) = sender.try_send((channel.to_owned(), copy)) {
            if matches!(error, mpsc::TrySendError::Full(_)) {
                self.status.lock().unwrap().error =
                    Some("Recording stopped: disk writer could not keep up. The file is incomplete.".into());
            }
            // Disconnect so the writer drains accepted frames and finalizes the file.
            self.sender = None;
        }
    }

    pub fn stop(&mut self) -> RecordingStatus {
        self.sender = None;
        if let Some(worker) = self.worker.take() {
            if worker.join().is_err() {
                let mut state = self.status.lock().unwrap();
                state.active = false;
                state.error = Some("Recording writer stopped unexpectedly".into());
            }
        }
        self.status()
    }
}

impl Drop for Recorder {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(timestamp_ms: u64) -> StoredFrame {
        StoredFrame {
            sequence: 1,
            captured_at: std::time::Instant::now(),
            metadata: Default::default(),
            can_id: 0x123,
            is_extended: false,
            data: vec![0xAB, 0xCD],
            timestamp_ms,
            cycle_time_ms: None,
            direction: "rx",
            message_name: Some("Message, \"quoted\"".into()),
            j1939: None,
            reassembled: None,
            error: None,
            dbc_msg_id: None,
            dbc_revision: None,
            signals: vec![],
        }
    }

    #[test]
    fn signal_csv_orders_buffered_and_direct_samples_by_source_microseconds() {
        let mut later = frame(1000);
        later.message_name = Some("Status".into());
        later.metadata.timestamp_sub_ms_us = Some(790);
        later.signals.push(super::super::StoredSignal { name: "Value".into(), value: 2.0, raw: 2, unit: "V".into() });
        let mut earlier = later.clone();
        earlier.sequence = 2;
        earlier.timestamp_ms = 1005;
        earlier.metadata.sample_timestamp_ms = Some(1000);
        earlier.metadata.sample_sub_ms_us = Some(450);
        earlier.signals[0].value = 1.0;
        let mut csv = Vec::new();
        let frames = [("CAN", &later), ("CAN", &earlier)].into_iter();
        assert_eq!(write_signals(&mut csv, frames, 1000).unwrap(), 2);
        assert_eq!(String::from_utf8(csv).unwrap().lines().skip(1).collect::<Vec<_>>(), [
            "1000,0.000450,CAN,Status,Value,1,V",
            "1000,0.000790,CAN,Status,Value,2,V",
        ]);
    }

    #[test]
    fn csv_preserves_sub_millisecond_elapsed_time_across_the_recording_origin() {
        for (ms, expected) in [(999, "999,-0.000210,"), (1000, "1000,0.000790,")] {
            let mut f = frame(ms);
            f.metadata.timestamp_sub_ms_us = Some(790);
            let mut csv = Vec::new();
            write_frame(&mut csv, "CAN", &f, 1000).unwrap();
            assert!(String::from_utf8(csv).unwrap().starts_with(expected));
        }
    }

    #[test]
    fn stop_drains_frames_beyond_retention_and_escapes_csv() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("capture.csv");
        let mut recorder = Recorder::default();
        recorder.start(path.to_string_lossy().into_owned(), 1000).unwrap();
        for timestamp in [1000, 32000, 64000] {
            let mut frame = frame(timestamp);
            if timestamp == 64_000 {
                frame.metadata = crate::can_communication::FrameMetadata::fd(true, true);
                frame.data.resize(64, 0xFF);
            }
            recorder.record("CAN, \"one\"", &frame);
        }
        let status = recorder.stop();
        assert!(!status.active);
        assert!(status.error.is_none());
        assert_eq!(status.frames, 3);
        let csv = std::fs::read_to_string(path).unwrap();
        assert_eq!(status.bytes, csv.len() as u64);
        assert_eq!(csv.lines().count(), 4);
        assert!(csv.contains("1000,0.000,\"CAN, \"\"one\"\"\",123,rx,2,\"AB CD\",\"Message, \"\"quoted\"\"\""));
        let fd = csv.lines().last().unwrap();
        assert!(fd.starts_with("64000,63.000"));
        assert!(fd.contains(",rx,64,"));
        assert!(fd.ends_with(",fd,1,1"));
    }

    #[test]
    fn lifecycle_rejects_double_start_and_allows_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("capture.csv").to_string_lossy().into_owned();
        let mut recorder = Recorder::default();
        assert!(recorder.start(dir.path().to_string_lossy().into_owned(), 0).is_err());
        assert!(!recorder.status().active);
        recorder.start(path.clone(), 0).unwrap();
        assert!(recorder.start(path.clone(), 0).is_err());
        recorder.record("CAN", &frame(1000));
        assert_eq!(recorder.stop().frames, 1);
        assert_eq!(recorder.stop().frames, 1);
        recorder.start(path, 0).unwrap();
        assert_eq!(recorder.stop().frames, 0);
    }

    #[test]
    fn full_queue_stops_without_silently_dropping_frames() {
        let (sender, _receiver) = mpsc::sync_channel(1);
        let mut recorder = Recorder::default();
        recorder.sender = Some(sender);
        recorder.record("CAN", &frame(1));
        recorder.record("CAN", &frame(2));
        assert!(!recorder.enabled());
        assert!(recorder.status().error.unwrap().contains("incomplete"));
    }
}
