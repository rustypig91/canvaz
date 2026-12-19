import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { maxPayload, parseBytes, parseHex } from "./can-hex";
import { setupBrsCheckbox, setupTxDlSelect } from "./isotp";
import { viewElement, viewTabButton } from "./tabs";
import { bytes, canId, dateLabel, describe, dtcBits, hex, idLabel, labels, udsFrameTooltip, udsFrameTypes, type Decoded, type Endpoint } from "./uds-format";
import { bindMenu } from "./diagnostic-filters";
import { setupUdsHistory, type Message } from "./uds-history";

type LinkFormat = "classical" | "fd";
type Timing = { p2_ms: number; p2_star_ms: number; n_cr_ms: number; overall_ms: number; padding: number | null };
type TargetConfig = { name: string; channel: number; request: Endpoint; response: Endpoint; format: LinkFormat; brs: boolean; tx_dl?: number; timing: Timing };
type Target = { id: number; config: TargetConfig; channel_name: string; live: boolean; can_read: boolean; busy: boolean; seen: boolean };
type CustomRead = { service: "custom"; payload: number[]; response_prefix: number[]; send_only: boolean };
type Read = { service: "did"; did: number } | { service: "dtcs"; mask: number } | CustomRead;
type ReadResult = {
    id: number; target: number; channel: number; instance: number; read: Read | { service: "custom" }; requested: number[];
    status: string; done: boolean; sent: boolean; reply: number[]; decoded: Decoded | null; detail: string | null;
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

const el = <T extends HTMLElement = HTMLElement>(id: string) => viewElement(id) as T;
const setText = (id: string, text: string) => {
    const element = viewElement(id);
    if (element) element.textContent = text;
};
const field = (id: string) => el<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(id);
const value = (id: string) => field(id).value;
const formatLabel = (format: LinkFormat) => format === "fd" ? "CAN FD" : "Classical CAN";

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
    _heading: string, _channel: string, _count: number, _load: () => Promise<SourceFrame[]>,
    _options: { selectExact?: boolean; udsChannel?: number },
) => {};
export let getUdsSettings = (): UdsSettings | undefined => undefined;
export let applyUdsSettings = async (_settings?: UdsSettings, _renamedChannels?: ReadonlyMap<string, string>) => {};
export let restoreUdsTargets = async (_renamedChannels?: ReadonlyMap<string, string>) => {};

export { udsFrameTypes };
export let udsAllFrames = false;
type TraceEndpoint = [channel: number, format: LinkFormat, id: number, extended: boolean];
let traceEndpoints = new Map<string, TraceEndpoint>();
const sourceTypes = new Map<HTMLTableCellElement, { channel: number; frame: SourceFrame }>();

function updateSourceTypes() {
    for (const [td, { channel, frame }] of sourceTypes) {
        const type = udsFrameType(channel, frame.format, frame.can_id, frame.is_extended, frame.data);
        td.textContent = type || "—";
        if (type) td.dataset.tip = udsTraceTooltip(channel, frame.format, frame.can_id, frame.is_extended, frame.data);
        else delete td.dataset.tip;
    }
}

export function setUdsAllFrames(enabled: boolean) {
    udsAllFrames = enabled;
    updateSourceTypes();
}

export function udsHistoryFilter(selection: Set<string>) {
    return {
        types: [...selection].map(label => udsFrameTypes.indexOf(label)),
        endpoints: udsAllFrames ? undefined : [...traceEndpoints.values()],
    };
}

function endpointKey(channel: number, format: LinkFormat, id: number, extended: boolean) {
    return `${channel}:${format}:${id}:${extended}`;
}

// Normal addressing puts the ISO-TP type in the high nibble of the first byte.
// Show the declared type even when the monitor reports a malformed transfer.
export function udsFrameType(channel: number, format: LinkFormat, id: number, extended: boolean, data: number[]): string {
    if (!data.length || (!udsAllFrames && !traceEndpoints.has(endpointKey(channel, format, id, extended)))) return "";
    return udsFrameTypes[data[0] >> 4] ?? "";
}

export function udsTraceTooltip(channel: number, format: LinkFormat, id: number, extended: boolean, data: number[]) {
    const tip = udsFrameTooltip(format, data);
    return traceEndpoints.has(endpointKey(channel, format, id, extended))
        ? tip : tip + "\nInferred from data outside configured UDS targets.";
}

export async function setupDiagnostics(
    channels: () => [number, string][],
    captureRunning: () => boolean,
    handleToId: (handle: number) => string,
    idToHandle: (id: string) => number | undefined,
    settingsChanged: () => void,
    traceTargetsChanged: () => void,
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
    const historyView = setupUdsHistory(showInTrace);
    bindMenu(el("uds-target-actions"), el("uds-target-menu"));
    bindMenu(el("uds-request-actions"), el("uds-request-menu"));
    const targetForm = el<HTMLFormElement>("uds-target-form");
    const targetDialog = el<HTMLDialogElement>("uds-target-dialog");
    const brs = el<HTMLInputElement>("uds-brs");
    const txDl = el<HTMLSelectElement>("uds-tx-dl");
    const syncBrs = setupBrsCheckbox(brs);
    const syncTxDl = setupTxDlSelect(txDl);
    const requestDialog = el<HTMLDialogElement>("uds-request-dialog");
    const requestForm = el<HTMLFormElement>("uds-request-form");
    const statusBits: HTMLInputElement[] = [];

    function updateTraceEndpoints() {
        const next = new Map<string, TraceEndpoint>();
        for (const target of savedTargets) {
            const channel = idToHandle(target.channel);
            if (channel === undefined) continue;
            for (const endpoint of [target.request, target.response]) {
                const address: TraceEndpoint = [channel, target.format, endpoint.id, endpoint.extended];
                next.set(endpointKey(...address), address);
            }
        }
        if (next.size === traceEndpoints.size && [...next.keys()].every(key => traceEndpoints.has(key))) return;
        traceEndpoints = next;
        if (udsAllFrames) return;
        updateSourceTypes();
        traceTargetsChanged();
    }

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
        sourceTypes.clear();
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
        traceEndpoints.clear();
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
        historyView.reset();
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
        updateTraceEndpoints();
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
        el("uds-first-target").hidden = hasTargets;
        el("uds-target-actions").hidden = !hasTargets;
        const target = selected ? snapshot.targets.find(item => item.id === liveIds.get(selected!)) : undefined;
        const updating = saving || (selected !== null && restoring.has(selected));
        el<HTMLButtonElement>("uds-edit-target").disabled = !selected || updating;
        el<HTMLButtonElement>("uds-remove-target").disabled = !selected || updating;
        el<HTMLButtonElement>("uds-save-target").disabled = saving;
        const addresses = selected && selected.request.extended === selected.response.extended
            ? `${canId(selected.request)} → ${idLabel(selected.response)}`
            : selected ? `${idLabel(selected.request)} → ${idLabel(selected.response)}` : "";
        setText("uds-target-status", selected ? `${addresses} · ${formatLabel(selected.format)}` : "");
        el("uds-target-status").title = !target?.live ? "" : target.seen ? "Observing traffic" : "Waiting for traffic on these IDs";
    }

    showTraceSourceFrames = async (heading, channel, count, load, { selectExact, udsChannel }) => {
        const selection = ++traceSelection;
        sourceTypes.clear();
        el("trace-uds-type").hidden = udsChannel === undefined;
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
                if (udsChannel !== undefined) {
                    sourceTypes.set(cell(row, "", "uds-frame-type"), { channel: udsChannel, frame });
                }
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
            updateSourceTypes();
        } catch (error) {
            if (traceSelection === selection) setText("trace-uds-status", String(error));
        }
    };

    function showInTrace(message: Message) {
        return showTraceSourceFrames("UDS source frames", message.channel_name, message.sequences.length,
            () => invoke<SourceFrame[]>("uds_trace_frames", { channel: message.channel, sequences: message.sequences }),
            { udsChannel: message.channel });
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
        setText("uds-ready", target && !eligibility && !target.busy && !sending ? "Ready to send" : "");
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
        historyView.update(snapshot.history);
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
    function addTarget() {
        resetDraft();
        refreshChannels();
        const available = channels();
        if (available.length === 1) field("uds-channel").value = String(available[0][0]);
        targetDialog.showModal();
    }
    el("uds-first-target").addEventListener("click", addTarget);
    el("uds-add-target").addEventListener("click", addTarget);
    el("uds-edit-target").addEventListener("click", () => { if (selected) edit(selected); });
    el("uds-remove-target").addEventListener("click", () => void runAction("uds-settings-error", async generation => {
        const saved = selected;
        if (!saved || saving) return;
        const remove = el("uds-target-actions");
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
            updateTraceEndpoints();
            if (selected === saved) selected = savedTargets[0] ?? null;
            const restoreFocus = !selected && wasFocused && (owner.activeElement === remove || owner.activeElement === owner.body);
            renderTargets();
            if (restoreFocus) el("uds-first-target").focus();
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
            updateTraceEndpoints();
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
        renderPayload();
    }

    function renderPayload() {
        try {
            const read = selectedRead();
            if (read.service === "custom") {
                const payload = read.payload;
                const limit = 16;
                setText("uds-selected-request", `${payload.length.toLocaleString()} bytes · ${bytes(payload.slice(0, limit))}${payload.length > limit ? " …" : ""}`);
            } else {
                const data = read.service === "did" ? [0x22, read.did >> 8, read.did & 255] : [0x19, 2, read.mask];
                setText("uds-selected-request", `Payload  ${bytes(data)}`);
            }
        } catch (error) {
            const editingHex = ["did", "dtcs"].includes(value("uds-read-service"));
            setText("uds-selected-request", editingHex ? "" : (error as Error).message);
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
        if (event.target === el("uds-did") || event.target === el("uds-mask")) {
            setText("uds-read-error", "");
            renderPayload();
            settingsChanged();
        }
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
            renderPayload();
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
    function selectedRead(): Read {
        const service = value("uds-read-service");
        if (service === "dtcs") return { service, mask: parseHex(value("uds-mask"), 255, "DTC status mask") };
        if (service === "did") return { service, did: parseHex(value("uds-did"), 0xFFFF, "DID") };
        return customRead(selectedTemplate()?.draft ?? unnamedDraft);
    }
    el("uds-mask").addEventListener("input", syncMaskBits);
    el("uds-read-form").addEventListener("submit", event => {
        event.preventDefault();
        if (el<HTMLButtonElement>("uds-send").disabled || !captureRunning()) return;
        const generation = projectGeneration;
        sending = true;
        renderRead();
        void runAction("uds-read-error", async () => {
            const read = selectedRead();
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
    renderReadService();
    const channelChanges = new MutationObserver(scheduleRefresh);
    channelChanges.observe(el("channel-list"), { childList: true });
    await listen<{ revision: number }>("uds-changed", scheduleRefresh);
    window.setInterval(() => {
        if (!panel.classList.contains("active") || !captureRunning() || !selected) return;
        const id = liveIds.get(selected);
        if (id !== undefined && !snapshot.targets.some(target => target.id === id && target.live)) scheduleRefresh();
    }, 500);

    // The demo monitor has already captured these targets. Adopt their IDs
    // instead of registering another copy through project restoration.
    return async function loadDemoDiagnostics() {
        await refresh();
        savedTargets = snapshot.targets.map(({ config, id }) => {
            const saved = { ...config, channel: handleToId(config.channel) };
            liveIds.set(saved, id);
            return saved;
        });
        selected = savedTargets[0] ?? null;
        updateTraceEndpoints();
        field("uds-did").value = "F191";
        templates = [{ name: "Tester present", draft: { ...emptyCustomDraft, payload: "3E 00" } }];
        renderReadService("did");
        render();
        historyView.expandLatest();
    };
}
