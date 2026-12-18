import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { maxPayload, parseBytes, parseHex } from "./can-hex";
import { setupBrsCheckbox, setupTxDlSelect } from "./isotp";
import { viewElement, viewTabButton } from "./tabs";

type LinkFormat = "classical" | "fd";
type Endpoint = { id: number; extended: boolean };
type Timing = { p2_ms: number; p2_star_ms: number; n_cr_ms: number; overall_ms: number; padding: number | null };
type TargetConfig = { name: string; channel: number; request: Endpoint; response: Endpoint; format: LinkFormat; brs: boolean; tx_dl?: number; timing: Timing };
type Target = { id: number; config: TargetConfig; channel_name: string; live: boolean; can_read: boolean; busy: boolean; seen: boolean };
type CustomRead = { service: "custom"; payload: number[]; response_prefix: number[]; send_only: boolean };
type Read = { service: "did"; did: number } | { service: "dtcs"; mask: number } | CustomRead;
type ReadResult = {
    id: number; target: number; channel: number; instance: number; read: Read | { service: "custom" }; requested: number[];
    status: string; done: boolean; sent: boolean; reply: number[]; decoded: Decoded | null; detail: string | null;
};
type Decoded =
    | { kind: "did_request"; dids: number[] }
    | { kind: "did_header"; did: number }
    | { kind: "did_data"; did: number; data: number[] }
    | { kind: "dtc_request"; mask: number; subfunction: number }
    | { kind: "dtc_data"; availability: number; subfunction: number; records: { code: number; status: number }[] }
    | { kind: "negative"; code: number; name: string };
type Message = {
    id: number; target: number; target_name: string; channel: number; channel_name: string; timestamp_ms: number;
    direction: "request" | "response"; local: boolean; sid: number | null; service: string | null; service_sid: number | null;
    result: string; pairing: string; request_id: number | null; latency_ms: number | null;
    detail: string | null; decoded: Decoded | null; payload: number[]; sequences: number[];
};
type Snapshot = { targets: Target[]; history: Message[]; reads: ReadResult[] };
type SnapshotUpdate = Snapshot & { history_pairings: [number, Message["pairing"]][]; settled_read_ids: number[] };
export type SourceFrame = {
    timestamp_sub_ms_us?: number;
    sequence: number; timestamp_ms: number; direction: string; can_id: number; is_extended: boolean; format: LinkFormat; data: number[];
};
type SavedTarget = Omit<TargetConfig, "channel"> & { channel: string };
const customFields = ["sid", "subfunction", "dids", "data", "payload", "reply", "prefix"] as const;
type CustomDraft = Record<typeof customFields[number], string>;
type Template = { name: string; draft: CustomDraft };
const emptyCustomDraft: CustomDraft = { sid: "", subfunction: "", dids: "", data: "", payload: "", reply: "standard", prefix: "" };
const serviceOptions: [string, string][] = [
    ["did", "Read data identifier (0x22)"],
    ["dtcs", "Read DTCs by status mask (0x19 0x02)"],
];
export type UdsSettings = {
    targets: SavedTarget[];
    selected: number;
    service: string;
    did: string;
    mask: string;
    custom: CustomDraft;
    templates: Template[];
};

const dtcBits = [
    "Test failed", "Test failed this operation cycle", "Pending DTC", "Confirmed DTC",
    "Test not completed since last clear", "Test failed since last clear",
    "Test not completed this operation cycle", "Warning indicator requested",
];
const labels: Record<string, string> = {
    request: "Request", positive: "Positive response", negative: "Negative response", pending: "Response pending",
    incomplete: "Incomplete or malformed", unknown: "Unknown response", queued: "Queued", sending: "Sending",
    waiting: "Waiting for response", response_pending: "Response pending", flow_control_queued: "Flow Control queued",
    receiving: "Receiving segmented response", response_timeout: "Response-start timeout", stalled: "ISO-TP transfer stalled",
    overall_expired: "Overall timeout", tx_failure: "Transmit failed", malformed: "Malformed reply",
    cancelled: "Cancelled", disconnected: "Disconnected",
    waiting_flow_control: "Waiting for ECU Flow Control", sent: "Sent",
};
const el = <T extends HTMLElement = HTMLElement>(id: string) => viewElement(id) as T;
const setText = (id: string, text: string) => {
    const element = viewElement(id);
    if (element) element.textContent = text;
};
const field = (id: string) => el<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(id);
const value = (id: string) => field(id).value;
const hex = (n: number, width = 2) => n.toString(16).toUpperCase().padStart(width, "0");
const bytes = (data: number[]) => data.map(n => hex(n)).join(" ");
const idLabel = (endpoint: Endpoint) => `0x${hex(endpoint.id, endpoint.extended ? 8 : 3)} · ${endpoint.extended ? 29 : 11}-bit`;
const formatLabel = (format: LinkFormat) => format === "fd" ? "CAN FD" : "Classical CAN";
const dateLabel = (ms: number, subMsUs?: number) => {
    const date = new Date(ms);
    const time = date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
    const fraction = subMsUs == null ? "" : String(subMsUs).padStart(3, "0");
    return `${time}.${String(date.getMilliseconds()).padStart(3, "0")}${fraction}`;
};

function describeBits(mask: number) {
    return dtcBits.filter((_, bit) => mask & (1 << bit)).join(", ") || "No status bits";
}

function describe(decoded: Decoded | null) {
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

function button(text: string, action: () => void) {
    const element = document.createElement("button");
    element.type = "button";
    element.className = "btn btn-sm";
    element.textContent = text;
    element.addEventListener("click", action);
    return element;
}

function cell(row: HTMLTableRowElement, text: string, className = "") {
    const element = row.insertCell();
    element.className = className;
    element.textContent = text;
    return element;
}

function paragraph(text: string, className = "") {
    const node = document.createElement("p");
    node.className = className;
    node.textContent = text;
    return node;
}

function options(id: string, items: Iterable<[string, string]>, placeholder?: string) {
    const select = el<HTMLSelectElement>(id);
    const next = placeholder === undefined ? [...items] : [["", placeholder], ...items];
    const signature = JSON.stringify(next);
    if (signature === select.dataset.options) return;
    select.dataset.options = signature;
    const previous = select.value;
    select.replaceChildren(...next.map(([value, name]) => new Option(name, value)));
    if (next.some(([value]) => value === previous)) select.value = previous;
}

export let resetDiagnostics = () => {};
export let updateUdsCaptureState = () => {};
export let clearTraceSourceFrames = () => {};
export let showTraceSourceFrames = async (
    _heading: string, _channel: string, _count: number, _load: () => Promise<SourceFrame[]>, _selectExact = false,
) => {};
export let getUdsSettings = (): UdsSettings | undefined => undefined;
export let applyUdsSettings = async (_settings?: UdsSettings, _renamedChannels?: ReadonlyMap<string, string>) => {};
export let restoreUdsTargets = async (_renamedChannels?: ReadonlyMap<string, string>) => {};

export async function setupDiagnostics(
    channels: () => [number, string][],
    captureRunning: () => boolean,
    handleToId: (handle: number) => string,
    idToHandle: (id: string) => number | undefined,
    settingsChanged: () => void,
) {
    let snapshot: Snapshot = { targets: [], history: [], reads: [] };
    let settledReadIds: number[] = [];
    let renderedRead: ReadResult | undefined;
    let editing: number | null = null;
    let lastRead: number | null = null;
    let selected: SavedTarget | null = null;
    let savedTargets: SavedTarget[] = [];
    let templates: Template[] = [];
    let unnamedDraft = emptyCustomDraft;
    let editingRequest: Template | null = null;
    let editingSaved: SavedTarget | null = null;
    const liveIds = new Map<SavedTarget, number>();
    const restoring = new Set<SavedTarget>();
    let refreshInFlight: Promise<void> | null = null;
    let queuedRefresh: Promise<void> | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let saving = false;
    let sending = false;
    let traceSelection = 0;
    let projectGeneration = 0;
    let draftGeneration = 0;
    let draftRevision = 0;
    const panel = el("tab-diagnostics");
    const table = el<HTMLTableSectionElement>("uds-history");
    const targetForm = el<HTMLFormElement>("uds-target-form");
    const targetDialog = el<HTMLDialogElement>("uds-target-dialog");
    const brs = el<HTMLInputElement>("uds-brs");
    const txDl = el<HTMLSelectElement>("uds-tx-dl");
    const syncBrs = setupBrsCheckbox(brs);
    const syncTxDl = setupTxDlSelect(txDl);
    const requestDialog = el<HTMLDialogElement>("uds-request-dialog");
    const requestForm = el<HTMLFormElement>("uds-request-form");
    const statusBits: HTMLInputElement[] = [];
    const filters = ["channel", "target", "service", "result"];

    const refreshChannels = () => {
        options("uds-channel", channels().map(([id, name]) => [String(id), name]), "Choose a channel");
        for (const saved of liveIds.keys()) {
            if (idToHandle(saved.channel) === undefined) liveIds.delete(saved);
        }
    };
    const syncLinkFormat = (configured?: Pick<TargetConfig, "brs" | "tx_dl">) => {
        const fd = value("uds-format") === "fd";
        syncBrs(fd, false, configured?.brs);
        syncTxDl(fd, configured ? configured.tx_dl ?? 64 : undefined);
        txDl.disabled = !fd;
    };
    const setEditing = (id: number | null) => {
        editing = id;
        setText("uds-target-heading", editingSaved ? "Edit UDS target" : "Add UDS target");
    };
    const resetDraft = () => {
        ++draftGeneration;
        editingSaved = null;
        setEditing(null);
        targetForm.reset();
        syncLinkFormat({ brs: false });
        el<HTMLDetailsElement>("uds-timing").open = false;
        setText("uds-target-error", "");
    };
    clearTraceSourceFrames = () => {
        ++traceSelection;
        el("trace-uds-source").hidden = true;
        setText("trace-uds-status", "");
        el("trace-uds-rows").replaceChildren();
    };

    resetDiagnostics = () => {
        ++projectGeneration;
        snapshot = { targets: [], history: [], reads: [] };
        settledReadIds = [];
        lastRead = null;
        selected = null;
        savedTargets = [];
        liveIds.clear();
        restoring.clear();
        templates = [];
        unnamedDraft = emptyCustomDraft;
        editingRequest = null;
        requestDialog.close();
        requestForm.reset();
        saving = false;
        sending = false;
        targetDialog.close();
        resetDraft();
        el<HTMLFormElement>("uds-read-form").reset();
        renderReadService("did");
        setText("uds-target-error", "");
        setText("uds-settings-error", "");
        setText("uds-read-error", "");
        for (const filter of filters) field(`uds-filter-${filter}`).value = "";
        clearTraceSourceFrames();
        render();
    };

    function customDraft(): CustomDraft {
        return Object.fromEntries(customFields.map(key => [key, value(`uds-custom-${key}`)])) as CustomDraft;
    }

    function applyDraft(draft: CustomDraft) {
        for (const key of customFields) field(`uds-custom-${key}`).value = draft[key];
    }

    getUdsSettings = () => {
        const draft = requestDialog.open && !editingRequest ? customDraft() : unnamedDraft;
        const service = value("uds-read-service");
        const did = value("uds-did");
        const mask = value("uds-mask");
        if (!savedTargets.length && !templates.length && service === "did" && !did && mask === "FF"
            && !hasCustomDraft(draft)) return;
        return { targets: savedTargets.map(target => ({ ...target })), selected: selected ? savedTargets.indexOf(selected) : -1,
            service, did, mask, custom: draft, templates: [...templates] };
    };

    applyUdsSettings = async (settings, renamedChannels) => {
        if (!settings) return;
        savedTargets = settings.targets.map(target => ({ ...target }));
        selected = savedTargets[settings.selected] ?? savedTargets[0] ?? null;
        templates = settings.templates;
        unnamedDraft = settings.custom;
        field("uds-did").value = settings.did;
        field("uds-mask").value = settings.mask;
        syncMaskBits();
        renderReadService(settings.service);
        await restoreUdsTargets(renamedChannels);
        await refresh();
    };

    restoreUdsTargets = async renamedChannels => {
        let channelChanged = false;
        for (const saved of savedTargets) {
            const resolved = renamedChannels?.get(saved.channel);
            if (resolved !== undefined && resolved !== saved.channel) {
                saved.channel = resolved;
                channelChanged = true;
            }
        }
        if (channelChanged) settingsChanged();
        refreshChannels();
        const generation = projectGeneration;
        for (const saved of savedTargets) {
            if (generation !== projectGeneration) return;
            const channel = idToHandle(saved.channel);
            if (channel === undefined || liveIds.has(saved) || restoring.has(saved)) continue;
            restoring.add(saved);
            try {
                const id = await invoke<number>("uds_save_target", { id: null, config: { ...saved, channel } });
                if (generation === projectGeneration) liveIds.set(saved, id);
            } catch (error) {
                if (generation === projectGeneration) setText("uds-settings-error", `${saved.name} · ${error}`);
            } finally {
                restoring.delete(saved);
            }
        }
    };

    function draftEndpoint(direction: "request" | "response"): Endpoint {
        const extended = value(`uds-${direction}-width`) === "29";
        return { id: parseHex(value(`uds-${direction}-id`), extended ? 0x1FFFFFFF : 0x7FF, `${direction === "request" ? "Request" : "Response"} ID`), extended };
    }

    function edit(saved: SavedTarget) {
        ++draftGeneration;
        editingSaved = saved;
        setEditing(liveIds.get(saved) ?? null);
        const config = saved;
        refreshChannels();
        for (const [id, input] of Object.entries({
            "uds-name": config.name, "uds-channel": idToHandle(config.channel) ?? "", "uds-format": config.format,
            "uds-request-id": hex(config.request.id, 3), "uds-response-id": hex(config.response.id, 3),
            "uds-request-width": config.request.extended ? 29 : 11, "uds-response-width": config.response.extended ? 29 : 11,
            "uds-p2": config.timing.p2_ms, "uds-p2-star": config.timing.p2_star_ms, "uds-n-cr": config.timing.n_cr_ms,
            "uds-overall": config.timing.overall_ms, "uds-padding": config.timing.padding === null ? "" : hex(config.timing.padding),
        })) field(id).value = String(input);
        syncLinkFormat(config);
        setText("uds-target-error", "");
        targetDialog.showModal();
        el("uds-name").focus();
    }

    function renderTargets() {
        const hasTargets = savedTargets.length > 0;
        const picker = el<HTMLSelectElement>("uds-read-target");
        options("uds-read-target", savedTargets.map((saved, index) => {
            const target = snapshot.targets.find(item => item.id === liveIds.get(saved));
            return [String(index), `${saved.name} · ${target?.channel_name ?? saved.channel}`];
        }), hasTargets ? undefined : "No UDS targets yet");
        picker.value = selected ? String(savedTargets.indexOf(selected)) : "";
        picker.disabled = !hasTargets;
        const target = selected ? snapshot.targets.find(item => item.id === liveIds.get(selected!)) : undefined;
        const updating = saving || (selected !== null && restoring.has(selected));
        el<HTMLButtonElement>("uds-edit-target").disabled = !selected || updating;
        el<HTMLButtonElement>("uds-remove-target").disabled = !selected || updating;
        el<HTMLButtonElement>("uds-save-target").disabled = saving;
        setText("uds-target-status", selected
            ? `${idLabel(selected.request)} → ${idLabel(selected.response)} · ${formatLabel(selected.format)} · ${
                !target?.live ? "Waiting for a compatible live channel" : target.seen ? "Observing traffic" : "Waiting for traffic on these IDs"
            }` : "");
    }

    showTraceSourceFrames = async (heading, channel, count, load, selectExact = false) => {
        const selection = ++traceSelection;
        viewTabButton("trace").click();
        el("trace-uds-source").hidden = false;
        setText("trace-uds-heading", heading);
        el("trace-uds-heading").focus();
        setText("trace-uds-status", "Looking up captured frames…");
        const rows = el<HTMLTableSectionElement>("trace-uds-rows");
        rows.replaceChildren();
        try {
            const frames = await load();
            if (traceSelection !== selection) return;
            const expired = count - frames.length;
            setText("trace-uds-status", [
                channel,
                frames.length ? `${frames.length} retained` : "",
                expired ? `${expired} expired from Trace` : "",
            ].filter(Boolean).join(" · "));
            for (const frame of frames) {
                const row = rows.insertRow();
                row.dataset.sequence = String(frame.sequence);
                cell(row, String(frame.sequence));
                cell(row, dateLabel(frame.timestamp_ms, frame.timestamp_sub_ms_us ?? 0));
                cell(row, frame.direction.toUpperCase());
                cell(row, idLabel({ id: frame.can_id, extended: frame.is_extended }));
                cell(row, frame.data.length > 8 && frame.format === "classical" ? "J1939 TP" : formatLabel(frame.format));
                cell(row, bytes(frame.data), "uds-bytes");
                if (selectExact) {
                    const traceRow = rows.ownerDocument.querySelector<HTMLTableRowElement>(`#trace-tbody > tr[data-sequence="${frame.sequence}"]`);
                    const selected = traceRow?.getClientRects().length ? traceRow : row;
                    selected.classList.add("j1939-trace-selection");
                    selected.tabIndex = -1;
                    selected.focus();
                    selected.scrollIntoView({ block: "nearest" });
                }
            }
        } catch (error) {
            if (traceSelection === selection) setText("trace-uds-status", String(error));
        }
    };

    function showInTrace(message: Message) {
        return showTraceSourceFrames("UDS source frames", message.channel_name, message.sequences.length,
            () => invoke<SourceFrame[]>("uds_trace_frames", { channel: message.channel, sequences: message.sequences }));
    }

    function renderHistory() {
        const filter = {
            channel: value("uds-filter-channel"), target: value("uds-filter-target"),
            sid: value("uds-filter-service"), result: value("uds-filter-result"),
        };
        const visible = snapshot.history.filter(message =>
            (!filter.channel || String(message.channel) === filter.channel)
            && (!filter.target || String(message.target) === filter.target)
            && (!filter.sid || String(message.service_sid ?? message.sid) === filter.sid)
            && (!filter.result || message.result === filter.result || message.pairing === filter.result),
        );
        const empty = el("uds-history-empty");
        if (empty) empty.hidden = visible.length > 0;
        setText("uds-history-empty", snapshot.history.length ? "No messages match these filters." : "No UDS messages captured yet.");
        const visibleIds = new Set(visible.map(entry => String(entry.id)));
        const rows = new Map<string, HTMLTableRowElement>();
        for (const row of Array.from(table.rows)) {
            const id = row.dataset.messageId!;
            if (visibleIds.has(id)) rows.set(id, row);
            else row.remove();
        }
        let next = table.firstElementChild;
        for (const entry of visible) {
            const id = String(entry.id);
            let row = rows.get(id);
            if (!row) {
                row = document.createElement("tr");
                row.dataset.messageId = id;
                cell(row, dateLabel(entry.timestamp_ms));
                cell(row, `${entry.channel_name} / ${entry.target_name}`);
                cell(row, `${entry.direction === "request" ? "Request" : "Response"} · ${entry.local ? "Sent by Canvaz" : "Observed"}`);
                cell(row, [entry.service ?? "Unknown service", entry.sid === null ? "" : `0x${hex(entry.sid)}`].filter(Boolean).join(" · "));
                row.insertCell();
                const payload = cell(row, bytes(entry.payload) || "—", "uds-bytes");
                const decoded = describe(entry.decoded);
                if (decoded) payload.append(paragraph(decoded, "uds-decoded"));
                row.insertCell().append(button("Show in Trace", () => void showInTrace(entry)));
            }
            // The backend can revise a recorded request's pairing as replies arrive.
            if (row.dataset.pairing !== entry.pairing) {
                row.dataset.pairing = entry.pairing;
                const pairing = entry.pairing === "matched" ? (entry.request_id === null ? "Matched" : `Matched to request #${entry.request_id}`)
                    : entry.pairing === "uncertain" ? "Pairing uncertain"
                    : entry.pairing === "suppressed" ? "Positive response suppression requested"
                    : entry.pairing === "send_only" ? "No reply expected"
                    : entry.pairing === "awaiting" ? "Awaiting response" : "Unmatched";
                const summary = row.cells[4];
                summary.textContent = [
                    labels[entry.result], entry.direction === "request" ? `#${entry.id}` : "",
                    pairing, entry.latency_ms === null ? "" : `${entry.latency_ms.toFixed(2)} ms`,
                ].filter(Boolean).join(" · ");
                if (entry.detail) summary.append(paragraph(entry.detail));
            }
            if (row === next) next = row.nextElementSibling;
            else table.insertBefore(row, next);
        }
    }

    function renderRead() {
        const id = selected ? liveIds.get(selected) : undefined;
        const target = snapshot.targets.find(target => target.id === id);
        const result = target ? snapshot.reads.find(read => read.target === id) : !selected ? snapshot.reads.find(read => read.id === lastRead) : undefined;
        let eligibility = "";
        if (target) {
            if (!captureRunning()) eligibility = `Start capture on a compatible ${formatLabel(target.config.format)} channel to send a request.`;
            else if (!target.live) eligibility = `Waiting for a compatible ${formatLabel(target.config.format)} link on this channel.`;
            else if (!target.can_read) eligibility = "This channel is listen-only.";
            else if (target.busy && (!result || result.done || result.target !== id)) eligibility = "This channel or endpoint pair is busy.";
        } else if (selected) eligibility = "Assign a CAN channel to this target.";
        setText("uds-read-eligibility", eligibility);
        el<HTMLButtonElement>("uds-send").disabled = !target || !!eligibility || target.busy || sending;
        const cancel = el<HTMLButtonElement>("uds-cancel-read");
        cancel.hidden = !result || result.done;
        cancel.dataset.transactionId = String(result?.id ?? "");
        const host = el("uds-read-result");
        if (result === renderedRead) return;
        renderedRead = result;
        const signature = JSON.stringify(result);
        if (signature === host.dataset.result) return;
        host.dataset.result = signature;
        host.replaceChildren();
        if (!result) return;
        const requested = result.read.service === "did" ? `DID 0x${hex(result.read.did, 4)} · `
            : result.read.service === "dtcs" ? `DTC status mask 0x${hex(result.read.mask)} · ` : "";
        host.append(paragraph(`${labels[result.status] ?? result.status}${result.sent ? " · Request sent" : ""}`, "uds-read-status"));
        host.append(paragraph(`${requested}Request ${bytes(result.requested)}`, "uds-bytes"));
        if (result.reply.length) host.append(paragraph(`Reply ${bytes(result.reply)}`, "uds-bytes"));
        if (result.detail) host.append(paragraph(result.detail));
        const decoded = describe(result.decoded);
        if (decoded) host.append(paragraph(decoded, "uds-decoded"));
    }

    function render() {
        refreshChannels();
        renderTargets();
        const channelOptions = new Map<string, string>();
        const targetOptions = new Map<string, string>();
        const services = new Map<string, string>();
        for (const entry of snapshot.history) {
            channelOptions.set(String(entry.channel), entry.channel_name);
            targetOptions.set(String(entry.target), `${entry.target_name} · ${entry.channel_name}`);
            const sid = entry.service_sid ?? entry.sid;
            if (sid !== null) services.set(String(sid), `0x${hex(sid)}${entry.service ? ` · ${entry.service}` : ""}`);
        }
        for (const target of snapshot.targets) {
            channelOptions.set(String(target.config.channel), target.channel_name);
            targetOptions.set(String(target.id), `${target.config.name} · ${target.channel_name}`);
        }
        options("uds-filter-channel", channelOptions, "All channels");
        options("uds-filter-target", targetOptions, "All targets");
        options("uds-filter-service", services, "All services");
        renderRead();
        renderHistory();
    }

    function refresh(): Promise<void> {
        if (queuedRefresh) return queuedRefresh;
        if (refreshInFlight) {
            queuedRefresh = refreshInFlight.then(() => {
                queuedRefresh = null;
                return refresh();
            });
            return queuedRefresh;
        }
        refreshInFlight = refreshSnapshot().finally(() => { refreshInFlight = null; });
        return refreshInFlight;
    }

    async function refreshSnapshot() {
        const generation = projectGeneration;
        try {
            const next = await invoke<SnapshotUpdate>("uds_snapshot", {
                afterHistoryId: snapshot.history[0]?.id ?? null,
                knownSettledReads: settledReadIds,
            });
            if (generation !== projectGeneration) return;
            const messages = new Map([...snapshot.history, ...next.history].map(message => [message.id, message]));
            const history = next.history_pairings.flatMap(([id, pairing]) => {
                const message = messages.get(id);
                if (!message) return [];
                message.pairing = pairing;
                return [message];
            });
            const settled = new Set(next.settled_read_ids);
            const reads = new Map(snapshot.reads.filter(read => settled.has(read.id)).map(read => [read.id, read]));
            for (const read of next.reads) reads.set(read.id, read);
            snapshot = { targets: next.targets, history, reads: [...reads.values()].sort((a, b) => b.id - a.id) };
            settledReadIds = next.settled_read_ids;
            render();
        } catch (error) {
            if (generation === projectGeneration) setText("uds-settings-error", String(error));
        }
    }

    function scheduleRefresh() {
        if (!panel.classList.contains("active") || timer !== null) return;
        timer = setTimeout(() => {
            timer = null;
            if (panel.classList.contains("active")) void refresh();
        }, 120);
    }

    updateUdsCaptureState = () => {
        if (!captureRunning()) renderRead();
        else if (panel.classList.contains("active")) void refresh();
    };

    async function runAction(statusId: string, action: (generation: number) => Promise<void>) {
        const generation = projectGeneration;
        setText(statusId, "");
        try {
            await action(generation);
            if (generation === projectGeneration) await refresh();
        } catch (error) {
            if (generation === projectGeneration) setText(statusId, String(error));
        }
    }

    viewTabButton("diagnostics").addEventListener("click", () => {
        refreshChannels();
        void refresh();
    });
    el("trace-uds-close").addEventListener("click", () => {
        clearTraceSourceFrames();
        const traceTab = viewTabButton("trace");
        (traceTab.isConnected ? traceTab : el("tab-trace")).focus();
    });
    targetForm.addEventListener("input", () => { ++draftRevision; });
    el("uds-format").addEventListener("change", () => syncLinkFormat());
    el("uds-add-target").addEventListener("click", () => {
        resetDraft();
        refreshChannels();
        const available = channels();
        if (available.length === 1) field("uds-channel").value = String(available[0][0]);
        targetDialog.showModal();
    });
    el("uds-edit-target").addEventListener("click", () => { if (selected) edit(selected); });
    el("uds-remove-target").addEventListener("click", () => void runAction("uds-settings-error", async generation => {
        const saved = selected;
        if (!saved || saving) return;
        const remove = el("uds-remove-target");
        const owner = remove.ownerDocument;
        const wasFocused = owner.activeElement === remove;
        saving = true;
        renderTargets();
        try {
            const id = liveIds.get(saved);
            if (id !== undefined) await invoke("uds_remove_target", { id });
            if (generation !== projectGeneration) return;
            liveIds.delete(saved);
            savedTargets = savedTargets.filter(item => item !== saved);
            if (selected === saved) selected = savedTargets[0] ?? null;
            const restoreFocus = !selected && wasFocused && (owner.activeElement === remove || owner.activeElement === owner.body);
            renderTargets();
            if (restoreFocus) el("uds-add-target").focus();
            settingsChanged();
        } finally {
            if (generation === projectGeneration) {
                saving = false;
                renderTargets();
            }
        }
    }));
    targetForm.addEventListener("submit", event => {
        event.preventDefault();
        if (saving) return;
        const generation = projectGeneration;
        const draft = draftGeneration;
        const revision = draftRevision;
        const targetId = editing;
        const original = editingSaved;
        saving = true;
        renderTargets();
        void runAction("uds-target-error", async () => {
            const padding = value("uds-padding").trim();
            const format = value("uds-format") === "fd" ? "fd" : "classical";
            const config: TargetConfig = {
                name: value("uds-name"), channel: Number(value("uds-channel")), request: draftEndpoint("request"),
                response: draftEndpoint("response"), format,
                brs: format === "fd" && brs.checked,
                tx_dl: format === "fd" ? Number(value("uds-tx-dl")) : undefined,
                timing: {
                    p2_ms: Number(value("uds-p2")), p2_star_ms: Number(value("uds-p2-star")),
                    n_cr_ms: Number(value("uds-n-cr")), overall_ms: Number(value("uds-overall")),
                    padding: padding ? parseHex(padding, 255, "Padding byte") : null,
                },
            };
            const id = await invoke<number>("uds_save_target", { id: targetId, config });
            if (generation !== projectGeneration) return;
            const saved = { ...config, name: config.name.trim(), channel: handleToId(config.channel) };
            const index = original ? savedTargets.indexOf(original) : -1;
            if (index >= 0) {
                liveIds.delete(original!);
                savedTargets[index] = saved;
            } else {
                savedTargets.push(saved);
            }
            liveIds.set(saved, id);
            selected = saved;
            settingsChanged();
            if (draft !== draftGeneration || revision !== draftRevision) {
                if (draft === draftGeneration) {
                    editingSaved = saved;
                    setEditing(id);
                }
                return;
            }
            targetDialog.close();
            resetDraft();
        }).finally(() => {
            if (generation !== projectGeneration) return;
            saving = false;
            renderTargets();
        });
    });
    el("uds-cancel-edit").addEventListener("click", () => { targetDialog.close(); resetDraft(); });
    targetDialog.addEventListener("cancel", resetDraft);
    el("uds-read-target").addEventListener("change", () => {
        const choice = value("uds-read-target");
        selected = choice ? savedTargets[Number(choice)] : null;
        renderTargets();
        renderRead();
        settingsChanged();
    });
    function hasCustomDraft(draft: CustomDraft) {
        return customFields.some(key => draft[key] !== emptyCustomDraft[key]);
    }

    function selectedTemplate() {
        return templates.find(item => `template:${item.name}` === value("uds-read-service"));
    }

    function renderReadService(selection = value("uds-read-service")) {
        const items: [string, string][] = [...serviceOptions];
        if (hasCustomDraft(unnamedDraft)) items.push(["custom", "Custom request draft"]);
        for (const template of templates) items.push([`template:${template.name}`, template.name]);
        options("uds-read-service", items);
        const service = items.some(([key]) => key === selection) ? selection : "did";
        field("uds-read-service").value = service;
        const dtcs = service === "dtcs";
        el("uds-mask-bits").hidden = !dtcs;
        el("uds-mask-field").hidden = !dtcs;
        el("uds-did-field").hidden = service !== "did";
        const custom = service === "custom" || service.startsWith("template:");
        el<HTMLButtonElement>("uds-edit-request").disabled = !custom;
        el<HTMLButtonElement>("uds-remove-request").disabled = !custom;
        setText("uds-selected-request", "");
        if (custom) {
            try {
                const payload = parseBytes((selectedTemplate()?.draft ?? unnamedDraft).payload, "Request");
                const limit = 16;
                setText("uds-selected-request", `${payload.length.toLocaleString()} bytes · ${bytes(payload.slice(0, limit))}${payload.length > limit ? " …" : ""}`);
            } catch (error) {
                setText("uds-selected-request", (error as Error).message);
            }
        }
    }

    function renderCustom() {
        el("uds-prefix-field").hidden = value("uds-custom-reply") !== "prefix";
        try {
            const count = parseBytes(value("uds-custom-payload"), "Request", true).length;
            setText("uds-byte-count", `${count.toLocaleString()} of ${maxPayload.toLocaleString()} bytes`);
        } catch (error) {
            setText("uds-byte-count", (error as Error).message);
        }
    }

    function customRead(draft: CustomDraft): CustomRead {
        return {
            service: "custom",
            payload: parseBytes(draft.payload, "Request"),
            response_prefix: draft.reply === "prefix" ? parseBytes(draft.prefix, "Response prefix") : [],
            send_only: draft.reply === "none",
        };
    }

    function editRequest(action: () => void) {
        setText("uds-request-error", "");
        try {
            action();
        } catch (error) {
            setText("uds-request-error", (error as Error).message);
        }
    }

    function openRequestDialog(template: Template | null) {
        editingRequest = template;
        const draft = template?.draft ?? unnamedDraft;
        applyDraft(draft);
        field("uds-template-name").value = template?.name ?? "";
        setText("uds-request-heading", template ? "Edit custom request" : "Add custom request");
        setText("uds-request-error", "");
        el<HTMLDetailsElement>("uds-request-builder").open = false;
        renderCustom();
        requestDialog.showModal();
        field("uds-template-name").focus();
    }

    function discardRequestChanges() {
        // An unfinished new request may have been autosaved as an unnamed draft.
        // Closing the dialog via Cancel restores the draft from when it opened.
        const draftChanged = !editingRequest && customFields.some(key => value(`uds-custom-${key}`) !== unnamedDraft[key]);
        requestDialog.close();
        editingRequest = null;
        if (draftChanged) settingsChanged();
    }

    el("uds-add-request").addEventListener("click", () => openRequestDialog(null));
    el("uds-edit-request").addEventListener("click", () => openRequestDialog(selectedTemplate() ?? null));
    el("uds-cancel-request-edit").addEventListener("click", discardRequestChanges);
    requestDialog.addEventListener("cancel", event => {
        event.preventDefault();
        discardRequestChanges();
    });

    el("uds-build-request").addEventListener("click", () => editRequest(() => {
        const draft = customDraft();
        const service = parseHex(draft.sid, 255, "Service ID");
        const subfunction = draft.subfunction.trim() ? [parseHex(draft.subfunction, 255, "Subfunction")] : [];
        const dids = draft.dids.trim().split(/[\s,]+/).filter(Boolean).flatMap(input => {
            const did = parseHex(input, 0xFFFF, "DID");
            return [did >> 8, did & 0xFF];
        });
        const data = parseBytes(draft.data, "Data", true);
        const payload = [service, ...subfunction, ...dids, ...data];
        if (payload.length > maxPayload) throw new Error(`Request exceeds ${maxPayload.toLocaleString()} bytes.`);
        field("uds-custom-payload").value = bytes(payload);
        renderCustom();
        if (!editingRequest) settingsChanged();
    }));
    requestForm.addEventListener("submit", event => {
        event.preventDefault();
        editRequest(() => {
            const name = value("uds-template-name").trim();
            if (!name) throw new Error("Enter a request name.");
            if (templates.some(template => template !== editingRequest && template.name === name)) {
                throw new Error("A custom request already uses this name.");
            }
            const draft = customDraft();
            customRead(draft);
            const template = { name, draft };
            const index = editingRequest ? templates.indexOf(editingRequest) : -1;
            if (index >= 0) templates[index] = template;
            else {
                templates.push(template);
                unnamedDraft = emptyCustomDraft;
            }
            requestDialog.close();
            editingRequest = null;
            setText("uds-read-error", "");
            renderReadService(`template:${name}`);
            el("uds-read-service").focus();
            settingsChanged();
        });
    });
    el("uds-remove-request").addEventListener("click", () => {
        const template = selectedTemplate();
        if (template) templates = templates.filter(item => item !== template);
        else unnamedDraft = emptyCustomDraft;
        renderReadService("did");
        el("uds-read-service").focus();
        settingsChanged();
    });
    el("uds-read-service").addEventListener("change", () => {
        setText("uds-read-error", "");
        renderReadService();
        settingsChanged();
    });
    requestForm.addEventListener("input", event => {
        if (event.target === el("uds-template-name")) return;
        renderCustom();
        if (!editingRequest) settingsChanged();
    });
    el("uds-read-form").addEventListener("input", event => {
        if (event.target !== el("uds-read-service")) settingsChanged();
    });
    for (const [bit, label] of dtcBits.entries()) {
        const item = document.createElement("label");
        item.className = "uds-bit";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.defaultChecked = true;
        statusBits.push(input);
        input.addEventListener("change", () => {
            field("uds-mask").value = hex(statusBits.reduce((mask, input, bit) => mask | (input.checked ? 1 << bit : 0), 0));
            settingsChanged();
        });
        item.append(input, `Bit ${bit} · ${label}`);
        el("uds-mask-options").append(item);
    }
    function syncMaskBits() {
        let mask: number;
        try { mask = parseHex(value("uds-mask"), 255, "DTC status mask"); } catch { return; }
        statusBits.forEach((input, bit) => { input.checked = !!(mask & (1 << bit)); });
    }
    el("uds-mask").addEventListener("input", syncMaskBits);
    el("uds-read-form").addEventListener("submit", event => {
        event.preventDefault();
        if (el<HTMLButtonElement>("uds-send").disabled || !captureRunning()) return;
        const generation = projectGeneration;
        sending = true;
        renderRead();
        void runAction("uds-read-error", async () => {
            const service = value("uds-read-service");
            const read: Read = service === "dtcs"
                ? { service: "dtcs", mask: parseHex(value("uds-mask"), 255, "DTC status mask") }
                : service === "did" ? { service: "did", did: parseHex(value("uds-did"), 0xFFFF, "DID") }
                : customRead(selectedTemplate()?.draft ?? unnamedDraft);
            const target = selected ? liveIds.get(selected) : undefined;
            if (target === undefined) throw new Error("Choose a UDS target.");
            const id = await invoke<number>("uds_read", { id: target, read });
            if (generation === projectGeneration) lastRead = id;
        }).finally(() => {
            if (generation !== projectGeneration) return;
            sending = false;
            renderRead();
        });
    });
    el("uds-cancel-read").addEventListener("click", () => void runAction("uds-read-error", async () => {
        const id = Number(el("uds-cancel-read").dataset.transactionId);
        if (id) await invoke("uds_cancel", { id });
    }));
    for (const filter of filters) {
        el(`uds-filter-${filter}`).addEventListener("change", renderHistory);
    }
    const channelChanges = new MutationObserver(scheduleRefresh);
    channelChanges.observe(el("channel-list"), { childList: true });
    await listen<{ revision: number }>("uds-changed", scheduleRefresh);
    window.setInterval(() => {
        if (!panel.classList.contains("active") || !captureRunning() || !selected) return;
        const id = liveIds.get(selected);
        if (id !== undefined && !snapshot.targets.some(target => target.id === id && target.live)) scheduleRefresh();
    }, 500);
}
