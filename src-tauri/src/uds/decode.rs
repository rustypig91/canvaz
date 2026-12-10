use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "service", rename_all = "snake_case")]
pub(crate) enum Read {
    Did { did: u16 },
    Dtcs { mask: u8 },
    Custom {
        #[serde(skip_serializing)]
        payload: Vec<u8>,
        #[serde(default)]
        response_prefix: Vec<u8>,
        #[serde(default)]
        send_only: bool,
    },
}

impl Read {
    pub(super) fn payload(&self) -> Vec<u8> {
        match self {
            Self::Did { did } => vec![0x22, (did >> 8) as u8, *did as u8],
            Self::Dtcs { mask } => vec![0x19, 0x02, *mask],
            Self::Custom { payload, .. } => payload.clone(),
        }
    }

    fn sid(&self) -> u8 {
        match self {
            Self::Did { .. } => 0x22,
            Self::Dtcs { .. } => 0x19,
            Self::Custom { payload, .. } => payload[0],
        }
    }

    pub(super) fn identifies(&self, prefix: &[u8]) -> bool {
        if prefix.starts_with(&[0x7f]) {
            return self.is_negative(prefix);
        }
        match self {
            Self::Did { did } => prefix.starts_with(&[0x62, (did >> 8) as u8, *did as u8]),
            Self::Dtcs { .. } => prefix.starts_with(&[0x59, 0x02]),
            Self::Custom { response_prefix, .. } if !response_prefix.is_empty() => {
                prefix.starts_with(response_prefix)
            }
            Self::Custom { payload, .. } => relates(payload, prefix),
        }
    }

    pub(super) fn is_negative(&self, prefix: &[u8]) -> bool {
        prefix.starts_with(&[0x7f, self.sid()])
    }

    pub(super) fn identifies_first(&self, prefix: &[u8], length: usize) -> bool {
        if prefix.starts_with(&[0x7f]) {
            return self.is_negative(prefix);
        }
        if let Self::Custom { payload, response_prefix, .. } = self {
            if let ([0x3d, parameters @ ..], [0x7d, echo @ ..]) = (payload.as_slice(), prefix) {
                if response_prefix.is_empty() {
                    return write_memory_echo(parameters)
                        .is_some_and(|expected| length == expected.len() + 1 && expected.starts_with(echo));
                }
            }
        }
        self.identifies(prefix)
            || matches!(self, Self::Did { did } if length > 4095 && prefix == [0x62, (did >> 8) as u8])
            || self.custom_response_prefix().is_some_and(|expected| length >= expected.len() && expected.starts_with(prefix))
            || matches!(self, Self::Custom { response_prefix, .. } if response_prefix.is_empty()
                && length > 4095 && self.sid().checked_add(0x40) == prefix.first().copied())
    }

    pub(super) fn custom_response_prefix(&self) -> Option<&[u8]> {
        match self {
            Self::Custom { response_prefix, .. } if !response_prefix.is_empty() => Some(response_prefix),
            _ => None,
        }
    }

    pub(super) fn send_only(&self) -> bool {
        matches!(self, Self::Custom { send_only: true, .. })
    }

    pub(super) fn validate(&self) -> Result<(), String> {
        if let Self::Custom { payload, response_prefix, .. } = self {
            if payload.is_empty() || payload.len() > crate::isotp::MAX_PAYLOAD {
                return Err("Enter a UDS request of 1–65536 bytes, including the service ID".into());
            }
            if response_prefix.len() > crate::isotp::MAX_PAYLOAD {
                return Err("Response prefix exceeds 65536 bytes".into());
            }
        }
        Ok(())
    }

    pub(super) fn reply(&self, bytes: &[u8]) -> Result<Option<Decoded>, &'static str> {
        if bytes.starts_with(&[0x7f, self.sid()]) {
            return match bytes {
                [0x7f, _, code] => Ok(Some(Decoded::Negative {
                    code: *code,
                    name: nrc_name(*code),
                })),
                _ => Err("Invalid UDS negative response length"),
            };
        }
        match (self, bytes) {
            (Self::Did { did }, [0x62, high, low, data @ ..]) if u16::from_be_bytes([*high, *low]) == *did && !data.is_empty() => {
                Ok(Some(Decoded::DidData { did: *did, data: data.to_vec() }))
            }
            (Self::Dtcs { .. }, [0x59, 0x02, availability, records @ ..]) if records.len() % 4 == 0 => Ok(Some(dtc_data(*availability, records))),
            (Self::Custom { .. }, _) => Ok(None),
            (Self::Did { .. }, _) => Err("Invalid ReadDataByIdentifier response length"),
            (Self::Dtcs { .. }, _) => Err("Invalid ReadDTCInformation response length"),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(super) enum Decoded {
    DidRequest {
        dids: Vec<u16>,
    },
    DidHeader {
        did: u16,
    },
    DidData {
        did: u16,
        data: Vec<u8>,
    },
    DtcRequest {
        subfunction: u8,
        mask: u8,
    },
    DtcData {
        subfunction: u8,
        availability: u8,
        records: Vec<Dtc>,
    },
    Negative {
        code: u8,
        name: &'static str,
    },
}

#[derive(Clone, Debug, Serialize)]
pub(super) struct Dtc {
    code: u32,
    status: u8,
}

fn dtc_data(availability: u8, records: &[u8]) -> Decoded {
    Decoded::DtcData {
        subfunction: 0x02,
        availability,
        records: records
            .chunks_exact(4)
            .map(|record| Dtc {
                code: u32::from_be_bytes([0, record[0], record[1], record[2]]),
                status: record[3],
            })
            .collect(),
    }
}

pub(super) fn request_fields(bytes: &[u8]) -> Option<Decoded> {
    match bytes {
        [0x22, dids @ ..] if !dids.is_empty() && dids.len() % 2 == 0 => Some(Decoded::DidRequest {
            dids: dids.chunks_exact(2).map(|did| u16::from_be_bytes([did[0], did[1]])).collect(),
        }),
        [0x19, sub, mask] if sub & 0x7f == 0x02 => Some(Decoded::DtcRequest {
            subfunction: *sub,
            mask: *mask,
        }),
        _ => None,
    }
}

pub(super) fn response_fields(bytes: &[u8], request: Option<&[u8]>) -> Option<Decoded> {
    match bytes {
        [0x7f, _, code] => Some(Decoded::Negative {
            code: *code,
            name: nrc_name(*code),
        }),
        [0x62, high, low, data @ ..] if !data.is_empty() && request == Some(&[0x22, *high, *low]) => Some(Decoded::DidData {
            did: u16::from_be_bytes([*high, *low]),
            data: data.to_vec(),
        }),
        [0x62, high, low, ..] => Some(Decoded::DidHeader {
            did: u16::from_be_bytes([*high, *low]),
        }),
        [0x59, 0x02, availability, records @ ..] if records.len() % 4 == 0 => Some(dtc_data(*availability, records)),
        _ => None,
    }
}

pub(super) fn service_name(sid: u8) -> Option<&'static str> {
    Some(match sid {
        0x10 => "DiagnosticSessionControl",
        0x11 => "ECUReset",
        0x14 => "ClearDiagnosticInformation",
        0x19 => "ReadDTCInformation",
        0x22 => "ReadDataByIdentifier",
        0x23 => "ReadMemoryByAddress",
        0x24 => "ReadScalingDataByIdentifier",
        0x27 => "SecurityAccess",
        0x28 => "CommunicationControl",
        0x29 => "Authentication",
        0x2a => "ReadDataByPeriodicIdentifier",
        0x2c => "DynamicallyDefineDataIdentifier",
        0x2e => "WriteDataByIdentifier",
        0x2f => "InputOutputControlByIdentifier",
        0x31 => "RoutineControl",
        0x34 => "RequestDownload",
        0x35 => "RequestUpload",
        0x36 => "TransferData",
        0x37 => "RequestTransferExit",
        0x38 => "RequestFileTransfer",
        0x3d => "WriteMemoryByAddress",
        0x3e => "TesterPresent",
        0x83 => "AccessTimingParameter",
        0x84 => "SecuredDataTransmission",
        0x85 => "ControlDTCSetting",
        0x86 => "ResponseOnEvent",
        0x87 => "LinkControl",
        _ => return None,
    })
}

pub(super) fn nrc_name(code: u8) -> &'static str {
    match code {
        0x10 => "General reject",
        0x11 => "Service not supported",
        0x12 => "Subfunction not supported",
        0x13 => "Incorrect message length or invalid format",
        0x14 => "Response too long",
        0x21 => "Busy, repeat request",
        0x22 => "Conditions not correct",
        0x24 => "Request sequence error",
        0x25 => "No response from subnet component",
        0x26 => "Failure prevents execution",
        0x31 => "Request out of range",
        0x33 => "Security access denied",
        0x34 => "Authentication required",
        0x35 => "Invalid key",
        0x36 => "Exceeded number of attempts",
        0x37 => "Required time delay has not expired",
        0x38 => "Secure data transmission required",
        0x39 => "Secure data transmission not allowed",
        0x3a => "Secure data verification failed",
        0x50 => "Certificate verification failed: invalid time period",
        0x51 => "Certificate verification failed: invalid signature",
        0x52 => "Certificate verification failed: invalid chain of trust",
        0x53 => "Certificate verification failed: invalid type",
        0x54 => "Certificate verification failed: invalid format",
        0x55 => "Certificate verification failed: invalid content",
        0x56 => "Certificate verification failed: invalid scope",
        0x57 => "Certificate verification failed: invalid certificate",
        0x58 => "Ownership verification failed",
        0x59 => "Challenge calculation failed",
        0x5a => "Setting access rights failed",
        0x5b => "Session key creation or derivation failed",
        0x5c => "Configuration data usage failed",
        0x5d => "Deauthentication failed",
        0x70 => "Upload/download not accepted",
        0x71 => "Transfer data suspended",
        0x72 => "General programming failure",
        0x73 => "Wrong block sequence counter",
        0x78 => "Response pending",
        0x7e => "Subfunction not supported in active session",
        0x7f => "Service not supported in active session",
        0x81 => "RPM too high",
        0x82 => "RPM too low",
        0x83 => "Engine is running",
        0x84 => "Engine is not running",
        0x85 => "Engine run time too low",
        0x86 => "Temperature too high",
        0x87 => "Temperature too low",
        0x88 => "Vehicle speed too high",
        0x89 => "Vehicle speed too low",
        0x8a => "Throttle/pedal too high",
        0x8b => "Throttle/pedal too low",
        0x8c => "Transmission not in neutral",
        0x8d => "Transmission not in gear",
        0x8f => "Brake switch not closed",
        0x90 => "Shifter lever not in park",
        0x91 => "Torque converter clutch locked",
        0x92 => "Voltage too high",
        0x93 => "Voltage too low",
        0x94 => "Resource temporarily unavailable",
        _ => "Unknown or manufacturer-specific NRC",
    }
}

pub(super) fn matches_service(sid: u8, reply: &[u8]) -> bool {
    match reply {
        [0x7f, service, _] => *service == sid,
        [] | [0x7f, ..] => false,
        [positive, ..] => Some(*positive) == sid.checked_add(0x40),
    }
}

fn has_echoed_subfunction(sid: u8) -> bool {
    matches!(sid, 0x10 | 0x11 | 0x19 | 0x27 | 0x28 | 0x29 | 0x2c | 0x31 | 0x3e | 0x83 | 0x85 | 0x86 | 0x87)
}

pub(super) fn suppresses_positive_response(request: &[u8]) -> bool {
    matches!(request, [sid, sub, ..] if has_echoed_subfunction(*sid) && sub & 0x80 != 0)
}

fn write_memory_echo(parameters: &[u8]) -> Option<&[u8]> {
    let &format = parameters.first()?;
    let address_bytes = usize::from(format & 0x0f);
    let size_bytes = usize::from(format >> 4);
    if address_bytes == 0 || size_bytes == 0 {
        return None;
    }
    parameters.get(..1 + address_bytes + size_bytes)
}

pub(super) fn relates(request: &[u8], reply: &[u8]) -> bool {
    let Some((&sid, parameters)) = request.split_first() else { return false };
    if !matches_service(sid, reply) {
        return false;
    }
    if reply[0] == 0x7f {
        return true;
    }
    let echo = &reply[1..];
    match sid {
        0x22 => echo.get(..2).is_some_and(|did| parameters.chunks_exact(2).any(|requested| requested == did)),
        0x24 | 0x2e | 0x2f => parameters.get(..2).is_some_and(|did| echo.starts_with(did)),
        0x2c => match (parameters, echo) {
            ([sub], [0x03]) => sub & 0x7f == 0x03,
            ([sub, high, low, ..], [echo_sub, echo_high, echo_low]) => sub & 0x7f == *echo_sub && high == echo_high && low == echo_low,
            _ => false,
        },
        0x31 => matches!((parameters, echo), ([sub, high, low, ..], [echo_sub, echo_high, echo_low, ..])
            if sub & 0x7f == *echo_sub && high == echo_high && low == echo_low),
        0x36 | 0x38 => parameters.first().is_some_and(|value| echo.first() == Some(value)),
        0x3d => write_memory_echo(parameters) == Some(echo),
        sid if has_echoed_subfunction(sid) => {
            matches!((parameters.first(), echo.first()), (Some(sub), Some(echo_sub)) if sub & 0x7f == *echo_sub)
        }
        _ => true,
    }
}
