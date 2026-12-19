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

function separationTime(value: number) {
    if (value <= 0x7f) return `${value} ms`;
    if (value >= 0xf1 && value <= 0xf9) return `${(value - 0xf0) * 100} µs`;
    return `reserved 0x${hex(value)}`;
}

// Normal addressing, as in isotp::parse. Describe only what this frame establishes.
export function udsFrameTooltip(format: "classical" | "fd", data: number[]): string {
    const size = data.length;
    const type = data[0] >> 4;
    if (!size || !udsFrameTypes[type]) return "";
    const low = data[0] & 15;
    const title = `${udsFrameTypes[type]} · ${size} byte${size === 1 ? "" : "s"}\n`;
    const padding = (count: number) => count ? ` · Padding ${count} B` : "";
    switch (type) {
        case 0: {
            const extended = format === "fd" && size > 8;
            const header = extended ? 2 : 1;
            const length = extended ? data[1] : low;
            if (extended && low !== 0) return title + "Missing CAN FD length escape (0x00)";
            if (length < (extended ? 8 : 1) || length > size - header) {
                return title + `Invalid length ${length} B · Available ${size - header} B`;
            }
            return title + `Payload ${length} B · Header ${header} B${padding(size - header - length)}`;
        }
        case 1: {
            if (size < 2) return title + "Missing second length byte";
            const shortLength = (low << 8) | data[1];
            const header = shortLength ? 2 : 6;
            if (size < header) return title + "Incomplete 32-bit message length";
            const total = shortLength || data.slice(2, 6).reduce((n, byte) => n * 256 + byte, 0);
            if (size < 8 || total <= size - (size > 8 ? 2 : 1) || (!shortLength && total <= 4095)) {
                return title + `Invalid first frame · Message ${total} B`;
            }
            return title + `Message ${total} B · Payload here ${size - header} B · Header ${header} B`;
        }
        case 2:
            return title + `Sequence number ${low} · ` + (size === 1 ? "Missing data" : `${size - 1} B after header`);
        case 3: {
            if (size < 3) return title + "Incomplete flow control header";
            const status = low === 0 ? `Continue to send · Block size ${data[1]} · STmin ${separationTime(data[2])}`
                : low === 1 ? "Wait" : low === 2 ? "Overflow" : `Reserved flow status 0x${hex(low, 1)}`;
            return title + status + padding(size - 3);
        }
        default: return "";
    }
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
