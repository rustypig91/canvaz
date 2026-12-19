import { maxPayload } from "./can-hex";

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

// ISO 15765-2 normal addressing, as in isotp::parse. Keep the saved filter labels separate.
const isoTpNames = ["SingleFrame (SF)", "FirstFrame (FF)", "ConsecutiveFrame (CF)", "FlowControl (FC)"];
const flowStatuses = ["ContinueToSend (CTS)", "Wait (WAIT)", "Overflow (OVFLW)"];
// Smallest SF_DL that needs each extended CAN_DL, matching the monitor parser.
const fdSingleFrameMinimum: ReadonlyMap<number, number> = new Map([
    [12, 8], [16, 11], [20, 15], [24, 19], [32, 23], [48, 31], [64, 47],
]);

export function udsFrameTooltip(format: "classical" | "fd", data: number[]): string {
    const size = data.length;
    const type = data[0] >> 4;
    if (!size || !isoTpNames[type]) return "";
    const low = data[0] & 15;
    const lines = [isoTpNames[type], `CAN_DL (CAN data length) = ${size} B`];
    const extendedMinimum = fdSingleFrameMinimum.get(size);
    if (size > 8 && (format !== "fd" || extendedMinimum === undefined)) {
        return [...lines, "Invalid ISO-TP link-layer length"].join("\n");
    }
    const headerSize = (count: number) => lines.push(`N_PCI (header) = ${count} B`);
    const padding = (count: number) => {
        if (count > 0) lines.push(`Padding = ${count} B`);
    };
    switch (type) {
        case 0: {
            const extended = extendedMinimum !== undefined;
            const header = extended ? 2 : 1;
            const length = extended ? data[1] : low;
            if (extended && low !== 0) {
                lines.push("Missing SF_DL escape (0x00)");
                break;
            }
            headerSize(header);
            if (length < (extendedMinimum ?? 1) || length > size - header) {
                lines.push(`Invalid SF_DL = ${length} B`, `Available after N_PCI = ${size - header} B`);
                break;
            }
            lines.push(`SF_DL (message length) = ${length} B`);
            padding(size - header - length);
            break;
        }
        case 1: {
            if (size < 2) {
                lines.push("Missing second FF_DL byte");
                break;
            }
            const shortLength = (low << 8) | data[1];
            const header = shortLength ? 2 : 6;
            if (size < header) {
                lines.push("Incomplete 32-bit FF_DL");
                break;
            }
            const total = shortLength || data.slice(2, 6).reduce((n, byte) => n * 256 + byte, 0);
            headerSize(header);
            lines.push(`FF_DL (message length) = ${total} B`);
            if (total > maxPayload) {
                lines.push(`FF_DL exceeds the ${maxPayload} B limit`);
                break;
            }
            if (size < 8 || total <= size - (size > 8 ? 2 : 1) || (!shortLength && total <= 4095)) {
                lines.push("Invalid FirstFrame length");
                break;
            }
            lines.push(`N_Data (this frame) = ${size - header} B`);
            break;
        }
        case 2:
            headerSize(1);
            lines.push(`SN (sequence number) = ${low}`);
            // A CF alone does not establish how much of the last frame is padding.
            lines.push(size === 1 ? "Missing N_Data" : `N_Data + padding = ${size - 1} B`);
            break;
        case 3: {
            if (size < 3) {
                lines.push("Incomplete FlowControl N_PCI");
                break;
            }
            headerSize(3);
            const status = flowStatuses[low] ?? `reserved 0x${hex(low, 1)}`;
            lines.push(`FS (flow status) = ${status}`);
            if (low === 0) {
                lines.push(`BS (block size) = ${data[1]}`, `STmin (minimum separation time) = ${separationTime(data[2])}`);
            }
            padding(size - 3);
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
