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
