export type Endpoint = { id: number; extended: boolean };
export type Decoded =
    | { kind: "did_request"; dids: number[] }
    | { kind: "did_header"; did: number }
    | { kind: "did_data"; did: number; data: number[] }
    | { kind: "dtc_request"; mask: number; subfunction: number }
    | { kind: "dtc_data"; availability: number; subfunction: number; records: { code: number; status: number }[] }
    | { kind: "negative"; code: number; name: string };

export const dtcBits = [
    "Test failed", "Test failed this operation cycle", "Pending DTC", "Confirmed DTC",
    "Test not completed since last clear", "Test failed since last clear",
    "Test not completed this operation cycle", "Warning indicator requested",
];
export const labels: Record<string, string> = {
    request: "Request", positive: "Positive response", negative: "Negative response", pending: "Response pending",
    incomplete: "Incomplete or malformed", unknown: "Unknown response", queued: "Queued", sending: "Sending",
    waiting: "Waiting for response", response_pending: "Response pending", flow_control_queued: "Flow Control queued",
    receiving: "Receiving segmented response", response_timeout: "Response-start timeout", stalled: "ISO-TP transfer stalled",
    overall_expired: "Overall timeout", tx_failure: "Transmit failed", malformed: "Malformed reply",
    cancelled: "Cancelled", disconnected: "Disconnected",
    waiting_flow_control: "Waiting for ECU Flow Control", sent: "Sent",
};
export const hex = (n: number, width = 2) => n.toString(16).toUpperCase().padStart(width, "0");
export const bytes = (data: number[]) => data.map(n => hex(n)).join(" ");
export const udsFrameTypes = ["Single frame", "First frame", "Consecutive frame", "Flow control"];

const serviceNames: Record<number, string> = {
    0x10: "Change diagnostic session", 0x11: "Reset ECU", 0x14: "Clear fault codes", 0x19: "Read fault codes",
    0x22: "Read data by identifier", 0x27: "Security access", 0x2e: "Write data by identifier",
    0x31: "Routine control", 0x34: "Request download", 0x35: "Request upload", 0x36: "Transfer data",
    0x37: "End transfer", 0x3e: "Tester present",
};

function serviceSummary(payload: number[]) {
    const [sid, service, reason] = payload;
    if (sid === 0x7f) {
        if (payload.length < 3) return "Incomplete negative response (0x7F).";
        const status = reason === 0x78 ? "Response pending" : "Negative response";
        const name = serviceNames[service];
        return `${status} · Code 0x${hex(reason)}\nService 0x${hex(service)}${name ? " · " + name : ""}`;
    }
    const name = serviceNames[sid] ?? serviceNames[sid - 0x40];
    if (!name) return `Service ID 0x${hex(sid)}`;
    const kind = serviceNames[sid] ? "Request" : "Positive response";
    return `${kind} 0x${hex(sid)} · ${name}`;
}

function separationTime(value: number) {
    if (value <= 0x7f) return `${value} ms`;
    if (value >= 0xf1 && value <= 0xf9) return `${(value - 0xf0) * 100} µs`;
    return `reserved value 0x${hex(value)} (treated as 127 ms)`;
}

const byteCount = (n: number) => `${n} byte${n === 1 ? "" : "s"}`;

// Normal addressing, as in isotp::parse. Describe only what this frame establishes.
export function udsFrameTooltip(format: "classical" | "fd", data: number[]): string {
    const size = data.length;
    const type = data[0] >> 4;
    if (!size || !udsFrameTypes[type]) return "";
    const low = data[0] & 15;
    const title = `${udsFrameTypes[type]} (${["SF", "FF", "CF", "FC"][type]}) · ${size} CAN data byte${size === 1 ? "" : "s"}`;
    const lines = [title];
    const padding = (count: number) => count ? ` · Padding ${byteCount(count)}` : "";
    switch (type) {
        case 0: {
            const extended = format === "fd" && size > 8;
            const header = extended ? 2 : 1;
            const length = extended ? data[1] : low;
            if (extended && low !== 0) return title + "\nMissing CAN FD length escape byte (0x00).";
            if (length < (extended ? 8 : 1) || length > size - header) {
                return title + `\nInvalid message length of ${byteCount(length)}.\n${byteCount(size - header)} available after the header.`;
            }
            lines.push(`The entire ${length}-byte message fits in this frame.`,
                `Header ${byteCount(header)}${padding(size - header - length)}`,
                serviceSummary(data.slice(header, header + length)));
            break;
        }
        case 1: {
            if (size < 2) return title + "\nMissing the second length byte.";
            const shortLength = (low << 8) | data[1];
            const header = shortLength ? 2 : 6;
            if (size < header) return title + "\nIncomplete 32-bit message length.";
            const total = shortLength || data.slice(2, 6).reduce((n, byte) => n * 256 + byte, 0);
            if (size < 8 || total <= size - (size > 8 ? 2 : 1) || (!shortLength && total <= 4095)) {
                return title + `\nInvalid first frame for a ${total}-byte message.`;
            }
            const carried = size - header;
            const remaining = total - carried;
            lines.push(`Starts a ${total}-byte message. ${byteCount(remaining)} remain${remaining === 1 ? "s" : ""}.`,
                `Header ${byteCount(header)} · Message data ${byteCount(carried)}`,
                serviceSummary(data.slice(header)));
            break;
        }
        case 2:
            lines.push(`Sequence number ${low} · Next if needed ${(low + 1) % 16}`,
                "The counter starts at 1 and wraps from 15 to 0.",
                size === 1 ? "Missing message data." : `${byteCount(size - 1)} after the header, including any padding.`);
            break;
        case 3: {
            if (size < 3) return title + "\nIncomplete flow control header. Expected 3 bytes.";
            if (low === 0) {
                const block = data[1];
                lines.push("Continue to send. The receiver is ready.",
                    block ? `Block size ${block} · Pause after ${block} more frame${block === 1 ? "" : "s"}.`
                        : "Block size 0 · Send all remaining frames.",
                    `Minimum gap between frames (STmin) · ${separationTime(data[2])}`);
            } else if (low === 1) lines.push("Wait. The receiver needs more time.");
            else if (low === 2) lines.push("Overflow. The receiver cannot accept this message.");
            else lines.push(`Reserved flow status 0x${hex(low, 1)}.`);
            lines.push(`Control header 3 bytes${padding(size - 3)}`);
            break;
        }
    }
    return lines.join("\n");
}

export const canId = (endpoint: Endpoint) => `0x${hex(endpoint.id, endpoint.extended ? 8 : 3)}`;
export const idLabel = (endpoint: Endpoint) => `${canId(endpoint)} · ${endpoint.extended ? 29 : 11}-bit`;
export const dateLabel = (ms: number, subMsUs?: number) => {
    const date = new Date(ms);
    const time = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
    const fraction = subMsUs == null ? "" : String(subMsUs).padStart(3, "0");
    return `${time}.${String(date.getMilliseconds()).padStart(3, "0")}${fraction}`;
};

function describeBits(mask: number) {
    return dtcBits.filter((_, bit) => mask & (1 << bit)).join(", ") || "No status bits";
}

export function describe(decoded: Decoded | null) {
    switch (decoded?.kind) {
        case "did_request": return `DID${decoded.dids.length === 1 ? "" : "s"} ${decoded.dids.map(did => `0x${hex(did, 4)}`).join(", ")}`;
        case "did_header": return `First DID 0x${hex(decoded.did, 4)} · Raw data boundaries unknown`;
        case "did_data": return `DID 0x${hex(decoded.did, 4)} · Data ${bytes(decoded.data)}`;
        case "dtc_request": return `Subfunction 0x${hex(decoded.subfunction)} · Mask 0x${hex(decoded.mask)} · ${describeBits(decoded.mask)}`;
        case "dtc_data": {
            const list = decoded.records.map(dtc => `0x${hex(dtc.code, 6)} · Status 0x${hex(dtc.status)} · ${describeBits(dtc.status)}`).join("\n");
            return `Subfunction 0x${hex(decoded.subfunction)} · Status availability 0x${hex(decoded.availability)}\n${list || "No DTCs returned"}`;
        }
        case "negative": return `NRC 0x${hex(decoded.code)} · ${decoded.name}`;
        default: return "";
    }
}
