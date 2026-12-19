import { invoke } from "@tauri-apps/api/core";
import { parseHex } from "./can-hex";
import { setupColumnFilters } from "./diagnostic-filters";
import { viewElement, viewTabButton } from "./tabs";
import { showTraceSourceFrames, type SourceFrame } from "./uds";
import { bytes, dateLabel } from "./uds-format";

type Kind = "dm1" | "dm2";
type Dtc = { spn: number | null; fmi: number | null; occurrence_count: number | null; raw: number[] };
type Report = { sequence: number; timestamp_ms: number; lamps: number; flash: number; dtcs: Dtc[] };
type Ecu = { source: number; dm1: Report | null; dm2: Report | null; stale: boolean };
type Snapshot = {
    handle: number;
    live: boolean;
    can_request: boolean;
    ecus: Ecu[];
    request: { kind: Kind; target: number; pending: boolean; message: string; error: string | null } | null;
};
type Channel = { handle: number; id: string; name: string; bitrate: number | null; listenOnly: boolean };
type Reports = Channel & Partial<Snapshot>;

const address = (source: number) => source.toString(16).toUpperCase().padStart(2, "0");
const faultCount = (count: number) => `${count} fault${count === 1 ? "" : "s"}`;
const el = <T extends HTMLElement = HTMLElement>(id: string) => viewElement(id) as T;
const kinds: Kind[] = ["dm1", "dm2"];
const lampNames = ["Malfunction indicator", "Red stop", "Amber warning", "Protect"];
const storageKey = "canvaz.j1939.testers";

function readSettings(): Record<string, { source: string; name: string }> {
    try { return JSON.parse(localStorage.getItem(storageKey) ?? "{}") ?? {}; } catch { return {}; }
}

function reconcile(parent: HTMLElement, elements: HTMLElement[]) {
    // Drop obsolete rows before positioning the survivors so a replaced
    // waiting row doesn't move another ECU's focused controls.
    const retained = new Set<Element>(elements);
    for (const child of Array.from(parent.children)) {
        if (!retained.has(child)) child.remove();
    }
    for (const [index, element] of elements.entries()) {
        const current = parent.children[index];
        if (element !== current) parent.insertBefore(element, current ?? null);
    }
}

function renderReport(body: HTMLElement, report: Report) {
    body.replaceChildren();
    const doc = body.ownerDocument;
    const lamps = doc.createElement("dl");
    lamps.className = "j1939-lamps";
    for (const [index, name] of lampNames.entries()) {
        const shift = (3 - index) * 2;
        const status = (report.lamps >> shift) & 3;
        const flash = (report.flash >> shift) & 3;
        const entry = doc.createElement("div");
        const term = doc.createElement("dt");
        const description = doc.createElement("dd");
        const flashing = ["Slow flash", "Fast flash", "Flash reserved", "On"][flash];
        term.textContent = name;
        description.textContent = ["Off", flashing, "Reserved", "Unavailable"][status];
        entry.dataset.on = String(status === 1);
        entry.append(term, description);
        lamps.append(entry);
    }
    if (!report.dtcs.length) {
        body.append(lamps);
        return;
    }

    const wrap = doc.createElement("div");
    wrap.className = "j1939-table-wrap";
    const table = doc.createElement("table");
    table.className = "j1939-dtcs";
    table.setAttribute("aria-label", "Diagnostic trouble codes");
    const heading = table.createTHead().insertRow();
    const columns = [
        ["SPN", "Suspect Parameter Number"],
        ["FMI", "Failure Mode Identifier"],
        ["Occurrences", "ECU-reported occurrence count for this fault"],
        ["Raw DTC", "Four bytes of the diagnostic trouble code in transmission order"],
    ];
    for (const [label, explanation] of columns) {
        const cell = doc.createElement("th");
        cell.scope = "col";
        cell.textContent = label;
        cell.title = explanation;
        heading.append(cell);
    }
    const tbody = table.createTBody();
    for (const dtc of report.dtcs) {
        const row = tbody.insertRow();
        const spn = row.insertCell();
        spn.textContent = dtc.spn === null ? "Legacy encoding" : String(dtc.spn);
        if (dtc.spn === null) spn.title = `The ECU uses a legacy SPN conversion method. Raw DTC ${dtc.raw.map(address).join(" ")}`;
        row.insertCell().textContent = dtc.fmi === null ? "—" : String(dtc.fmi);
        row.insertCell().textContent = dtc.occurrence_count === null ? "Unavailable" : String(dtc.occurrence_count);
        row.insertCell().textContent = bytes(dtc.raw);
    }
    wrap.append(table);
    body.append(wrap, lamps);
}

function lampSummary(report: Report) {
    const on = lampNames.filter((_, i) => ((report.lamps >> ((3 - i) * 2)) & 3) === 1);
    return on.length ? on : [report.lamps === 0 ? "All off" : "Unknown"];
}

function reportRow(channel: Reports, ecu: Ecu | undefined, kind: Kind, running: boolean) {
    const report = ecu?.[kind];
    const monitored = running && channel.live;
    const stale = kind === "dm1" && monitored && ecu?.stale;
    const count = report?.dtcs.length ?? 0;
    const status = !monitored ? "Stopped" : !report ? (kind === "dm1" ? "Waiting for DM1" : "No DM2 received")
        : stale ? "Stale" : !count ? "Clear" : kind === "dm1" ? "Active" : "Previously active";
    const dtcs = !report ? "—" : stale || !monitored ? `${count} last reported` : String(count);
    const lamps = report ? lampSummary(report) : [];
    const key = `${channel.handle}:${ecu?.source ?? "waiting"}`;
    return { key, channel, ecu, kind, report, status, dtcs, lamps, count };
}

type ReportRow = ReturnType<typeof reportRow>;
type TraceLookup = (handle: number, seq: number) => Promise<SourceFrame | null>;

function reportSummary(visible: ReportRow[], kind: Kind) {
    const ecus = visible.filter(item => item.ecu).length;
    const stale = visible.filter(item => item.status === "Stale").length;
    const stopped = visible.filter(item => item.status === "Stopped").length;
    const parts = [`${ecus} ECU${ecus === 1 ? "" : "s"}`];
    if (stopped) parts.push(stopped === visible.length ? "Capture stopped · last reports" : "Some channels stopped");
    const current = visible.filter(item => item.report && item.status !== "Stopped" && item.status !== "Stale");
    if (current.length) {
        const faults = current.reduce((sum, item) => sum + item.count, 0);
        parts.push(`${faults} ${kind === "dm1" ? "active" : "previously active"} fault${faults === 1 ? "" : "s"}`);
    }
    if (stale) parts.push(`${stale} stale report${stale === 1 ? "" : "s"}`);
    return parts.join(" · ");
}

function makeRow(doc: Document, toggle: () => void, traceFrame: TraceLookup) {
    const row = doc.createElement("tr");
    row.className = "j1939-row";
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "j1939-toggle";
    row.insertCell().append(button);
    const channelCell = row.insertCell();
    const status = row.insertCell();
    const count = row.insertCell();
    const lamps = row.insertCell();
    const time = row.insertCell();
    time.className = "td-ts";
    button.addEventListener("click", toggle);
    row.addEventListener("click", event => {
        if (!(event.target as Element).closest("button") && row.ownerDocument.getSelection()?.isCollapsed) button.click();
    });

    const detail = doc.createElement("tr");
    const cell = detail.insertCell();
    cell.className = "trace-expand-cell";
    cell.colSpan = 6;
    const body = doc.createElement("div");
    body.className = "j1939-detail";
    const content = doc.createElement("div");
    const trace = doc.createElement("button");
    trace.type = "button";
    trace.className = "btn btn-sm";
    trace.textContent = "Show in Trace";
    body.append(content, trace);
    cell.append(body);
    let current: ReportRow;
    let payload = "";
    trace.addEventListener("click", () => {
        const { report, channel, kind, ecu } = current;
        if (!report || !ecu) return;
        void showTraceSourceFrames(`${kind.toUpperCase()} source frame`, `${channel.name} · ECU 0x${address(ecu.source)}`, 1, async () => {
            const frame = await traceFrame(channel.handle, report.sequence);
            return frame ? [frame] : [];
        }, { selectExact: true });
    });

    return {
        row, detail,
        update(item: ReportRow, open: boolean) {
            const { channel, ecu, report } = item;
            if (current?.report?.timestamp_ms !== report?.timestamp_ms || !current) {
                time.textContent = report ? dateLabel(report.timestamp_ms) : "—";
            }
            current = item;
            const label = ecu ? `0x${address(ecu.source)}` : "—";
            if (button.textContent !== label || channelCell.textContent !== channel.name) {
                button.textContent = label;
                button.setAttribute("aria-label", `ECU ${label} on ${channel.name}`);
                channelCell.textContent = channelCell.title = channel.name;
            }
            button.disabled = !report;
            button.setAttribute("aria-expanded", String(open));
            row.dataset.status = item.status;
            row.classList.toggle("expanded", open);
            row.classList.toggle("expandable", !!report);
            if (status.textContent !== item.status) {
                status.textContent = item.status;
                status.title = item.status === "Stale" ? "The latest DM1 is at least five seconds old. Faults are shown as last reported."
                    : item.status === "Stopped" ? "Capture stopped. Start capture to monitor this channel." : "";
            }
            if (count.textContent !== item.dtcs) count.textContent = item.dtcs;
            const summary = item.lamps.join(", ") || "—";
            if (lamps.textContent !== summary) {
                lamps.textContent = lamps.title = summary;
                lamps.classList.toggle("lit", item.lamps.some(lamp => lampNames.includes(lamp)));
            }
            if (open && report) {
                const next = JSON.stringify([report.lamps, report.flash, report.dtcs]);
                if (payload !== next) renderReport(content, report);
                payload = next;
            }
        },
    };
}

export function setupJ1939(
    channels: () => Channel[], captureRunning: () => boolean,
    editChannel: () => HTMLButtonElement | null, traceFrame: TraceLookup,
) {
    const panel = el("diagnostics-j1939");
    const select = el<HTMLSelectElement>("j1939-channel");
    const target = el<HTMLInputElement>("j1939-target");
    const source = el<HTMLInputElement>("j1939-source");
    const name = el<HTMLInputElement>("j1939-name");
    const status = el("j1939-status");
    const footer = el("j1939-footer");
    const footerAction = el<HTMLButtonElement>("j1939-footer-action");
    const list = el("j1939-rows");
    const rows = new Map<string, ReturnType<typeof makeRow>>();
    const expanded = new Set<string>();
    const collapse = el<HTMLButtonElement>("j1939-collapse");
    const send = el<HTMLButtonElement>("j1939-request");
    const settings = readSettings();
    const { filters, renderFilters } = setupColumnFilters("j1939", el("j1939-table"), renderReports);
    let snapshots: Snapshot[] = [];
    let reports: Reports[] = [];
    let kind: Kind = "dm1";
    let selectedId = "";
    let names = "";
    let ecuOptions = "";
    let submitError = "";
    let submitting = false;
    let refreshing = false;

    const selected = () => reports.find(channel => String(channel.handle) === select.value);

    function showView(j1939: boolean) {
        panel.hidden = !j1939;
        el("diagnostics-uds").hidden = j1939;
        for (const [button, active] of [["diagnostics-show-j1939", j1939], ["diagnostics-show-uds", !j1939]] as const) {
            el(button).classList.toggle("active", active);
            el(button).setAttribute("aria-pressed", String(active));
        }
        if (j1939) void refresh();
    }

    function selectKind(report: Kind) {
        if (kind !== report) el<HTMLSelectElement>("j1939-filter-status").value = "";
        kind = report;
        send.textContent = `Request ${kind.toUpperCase()}`;
        for (const button of kinds) {
            el(`j1939-${button}`).classList.toggle("active", button === kind);
            el(`j1939-${button}`).setAttribute("aria-pressed", String(button === kind));
        }
        renderReports();
    }

    function syncFields() {
        const options = reports.map(channel => [String(channel.handle), channel.name]);
        const nextNames = JSON.stringify(options);
        if (names !== nextNames) {
            names = nextNames;
            const previous = select.value;
            const makeOption = ([value, label]: string[]) => new Option(label, value);
            select.replaceChildren(...(options.length ? options : [["", "No J1939 channels"]]).map(makeOption));
            select.value = options.some(([value]) => value === previous)
                ? previous : String(reports.find(channel => channel.live)?.handle ?? options[0]?.[0] ?? "");
        }
        const channel = selected();
        if ((channel?.id ?? "") !== selectedId) {
            selectedId = channel?.id ?? "";
            source.value = settings[selectedId]?.source ?? "F9";
            name.value = settings[selectedId]?.name ?? "";
            target.value = "";
            submitError = "";
        }
        const ecus = channel?.ecus?.map(ecu => address(ecu.source)) ?? [];
        const optionsKey = ecus.join(",");
        if (ecuOptions !== optionsKey) {
            ecuOptions = optionsKey;
            el("j1939-targets").replaceChildren(...ecus.map(ecu => new Option(`ECU 0x${ecu}`, ecu)));
        }
        select.disabled = !options.length;
        target.disabled = !channel;
        source.disabled = !channel || submitting || !!channel.request?.pending;
        name.disabled = source.disabled;

        const disabled = !channel || !captureRunning() || !channel.live ? "Start capture on the selected J1939 channel."
            : !channel.can_request ? "This channel is listen-only."
            : submitting || channel.request?.pending ? "A request is in progress on this channel." : "";
        send.disabled = !!disabled;
        el("j1939-request-action").title = disabled || "Request the selected report from this ECU.";
        const info = ["SAE J1939", channel?.bitrate ? `${channel.bitrate / 1000} kbit/s` : "",
            channel?.listenOnly ? "Listen-only" : ""].filter(Boolean).join(" · ");
        if (el("j1939-channel-info").textContent !== info) el("j1939-channel-info").textContent = info;
        const reason = channel?.live && captureRunning() && !channel.can_request
            ? "Monitoring broadcasts. Requests are disabled on listen-only channels." : disabled;
        if (el("j1939-eligibility").textContent !== reason) el("j1939-eligibility").textContent = reason;
        const recent = channel?.request;
        const message = submitError || (recent && `${recent.kind.toUpperCase()} · ECU 0x${address(recent.target)} · ${recent.error ?? recent.message}`) || "";
        status.hidden = !message;
        status.dataset.error = String(!!(submitError || recent?.error));
        if (status.textContent !== message) status.textContent = message;
    }

    function filterOptions(field: string, label: string, choices: [string, string][]) {
        const input = el<HTMLSelectElement>(`j1939-filter-${field}`);
        const signature = JSON.stringify(choices);
        if (input.dataset.choices === signature) return;
        input.dataset.choices = signature;
        const value = input.value;
        input.replaceChildren(new Option(label, ""), ...choices.map(([key, text]) => new Option(text, key)));
        if (choices.some(([key]) => key === value)) input.value = value;
    }

    function renderReports() {
        el("j1939-empty").hidden = !!reports.length;
        el("j1939-workspace").hidden = !reports.length;
        if (!reports.length) {
            const edit = editChannel();
            const action = el<HTMLButtonElement>("j1939-edit-channel");
            action.hidden = !edit;
            action.disabled = !!edit?.disabled;
            action.title = edit?.getAttribute("aria-label") ?? "";
            el("j1939-add-channel").classList.toggle("btn-primary", !edit);
            expanded.clear();
            rows.clear();
            list.replaceChildren();
            for (const { select } of filters) select.value = "";
            return;
        }
        const running = captureRunning();
        const all = reports.flatMap(channel => channel.ecus?.length
            ? channel.ecus.map(ecu => reportRow(channel, ecu, kind, running))
            : [reportRow(channel, undefined, kind, running)]);
        const ecus = new Set(all.flatMap(item => item.ecu ? [address(item.ecu.source)] : []));
        filterOptions("ecu", "All ECUs", [...ecus].sort().map(id => [id, `0x${id}`]));
        filterOptions("channel", "All channels", reports.map(channel => [String(channel.handle), channel.name]));
        const states = kind === "dm1" ? ["Active", "Clear", "Stale", "Waiting for DM1", "Stopped"]
            : ["Previously active", "Clear", "No DM2 received", "Stopped"];
        filterOptions("status", "All statuses", states.map(state => [state, state]));
        filterOptions("lamps", "All lamps", [...lampNames, "All off", "Unknown"].map(lamp => [lamp, lamp]));
        renderFilters();
        const active = filters.filter(filter => filter.select.value);
        const visible = all.filter(item => active.every(({ name, select }) => {
            if (name === "channel") return String(item.channel.handle) === select.value;
            if (name === "ecu") return item.ecu && address(item.ecu.source) === select.value;
            if (name === "status") return item.status === select.value;
            return item.lamps.includes(select.value);
        }));
        const summary = reportSummary(visible, kind);
        if (el("j1939-count").textContent !== summary) el("j1939-count").textContent = summary;
        el("j1939-no-match").hidden = !!visible.length;

        // An address can occur on several buses. Retain expansion and focus across
        // new broadcasts, but discard rows when the ECU leaves the snapshot.
        const retained = new Set(all.map(item => item.key));
        for (const key of rows.keys()) if (!retained.has(key)) {
            rows.delete(key);
            expanded.delete(key);
        }
        const elements = [];
        for (const item of visible) {
            const { key } = item;
            let entry = rows.get(key);
            if (!entry) {
                entry = makeRow(list.ownerDocument, () => {
                    if (expanded.has(key)) expanded.delete(key);
                    else expanded.add(key);
                    renderReports();
                }, traceFrame);
                rows.set(key, entry);
                if (all.length === 1 && item.status === "Active") expanded.add(key);
            }
            const open = !!item.report && expanded.has(key);
            entry.update(item, open);
            elements.push(entry.row);
            if (open) elements.push(entry.detail);
        }
        collapse.disabled = elements.length === visible.length;
        reconcile(list, elements);
    }

    function coverage() {
        const live = captureRunning() ? reports.filter(channel => channel.live) : [];
        const affected = live.flatMap(channel => (channel.ecus ?? []).flatMap(ecu => {
            const count = ecu.dm1?.dtcs.length ?? 0;
            return ecu.stale || !ecu.dm1 || count > 0 ? [{ channel, ecu, count }] : [];
        }));
        const waitingChannels = live.filter(channel => !channel.ecus?.length);
        const stale = affected.filter(({ ecu }) => ecu.stale).length;
        const waiting = waitingChannels.length + affected.filter(({ ecu }) => !ecu.dm1).length;
        const active = affected.filter(({ ecu, count }) => !ecu.stale && count > 0);
        return { live, affected, waitingChannels, stale, waiting, active };
    }

    function renderFooter() {
        const { live, affected, waitingChannels, stale, waiting, active } = coverage();
        footer.hidden = !live.length;
        if (!live.length) return;
        const total = active.reduce((sum, item) => sum + item.count, 0);
        const coverageLabel = [waiting ? `${waiting} waiting` : "", stale ? `${stale} stale` : ""].filter(Boolean).join(" · ");
        const label = (!total && coverageLabel) ? `J1939 · ${coverageLabel}`
            : [`${total} active J1939 fault${total === 1 ? "" : "s"}`, coverageLabel].filter(Boolean).join(" · ");
        const descriptions = affected.slice(0, 3).map(({ channel, ecu, count }) => {
            const info = ecu.stale ? `DM1 stale (${faultCount(count)} last reported)` : ecu.dm1 ? faultCount(count) : "Waiting for DM1";
            return `${channel.name} · ECU 0x${address(ecu.source)} · ${info}`;
        });
        if (affected.length > 3) descriptions.push(`and ${affected.length - 3} more`);
        if (waitingChannels.length) descriptions.push(`Waiting for DM1 on ${waitingChannels.length} channel${waitingChannels.length === 1 ? "" : "s"}`);
        if (!descriptions.length) descriptions.push("No active faults in the latest DM1 reports.");
        if (coverageLabel && affected.length > 3) descriptions.push(coverageLabel);
        footerAction.dataset.state = total ? "fault" : coverageLabel ? "coverage" : "clear";
        if (el("j1939-footer-text").textContent !== label) el("j1939-footer-text").textContent = label;
        const tip = descriptions.join("\n");
        if (el("j1939-footer-tip").textContent !== tip) el("j1939-footer-tip").textContent = tip;
    }

    function render(configured: Channel[]) {
        reports = configured.map(channel => ({ ...channel, ...snapshots.find(item => item.handle === channel.handle) }));
        syncFields();
        if (!panel.hidden) renderReports();
        renderFooter();
    }

    async function refresh() {
        if (refreshing) return;
        const configured = channels();
        if (!configured.length) {
            snapshots = [];
            render(configured);
            return;
        }
        refreshing = true;
        try {
            snapshots = await invoke<Snapshot[]>("j1939_snapshot");
            render(channels());
        } catch {
            snapshots = [];
            render(channels());
        } finally {
            refreshing = false;
        }
    }

    async function request(report: Kind) {
        const channel = selected();
        if (!channel || !channel.can_request || !channel.live || channel.request?.pending || !captureRunning() || submitting) return;
        submitError = "";
        let stage: HTMLElement = target;
        try {
            const ecu = parseHex(target.value, 0xFD, "ECU address");
            stage = source;
            const tester = parseHex(source.value, 0xFD, "Tester address");
            stage = name;
            const enteredName = name.value.trim();
            const override = enteredName.replace(/^0x/i, "");
            if (enteredName && (!/^[0-9a-f]{16}$/i.test(override) || /^(?:0{16}|f{16})$/i.test(override))) {
                throw new Error("Enter a 16-digit hexadecimal tester NAME or leave the field blank.");
            }
            submitting = true;
            syncFields();
            await invoke("j1939_request", { request: { channel: channel.handle, kind: report, source: tester, target: ecu, name: override } });
            settings[channel.id] = { source: address(tester), name: override };
            try { localStorage.setItem(storageKey, JSON.stringify(settings)); } catch { /* Settings stay available in this window. */ }
            el<HTMLDetailsElement>("j1939-tester").open = false;
        } catch (error) {
            submitError = error instanceof Error ? error.message : String(error);
            if (!submitting) {
                if (stage !== target) el<HTMLDetailsElement>("j1939-tester").open = true;
                stage.focus();
            }
        } finally {
            await refresh();
            submitting = false;
            syncFields();
        }
    }

    el("diagnostics-show-uds").addEventListener("click", () => showView(false));
    el("diagnostics-show-j1939").addEventListener("click", () => {
        showView(true);
        renderReports();
    });
    el("j1939-edit-channel").addEventListener("click", () => editChannel()?.click());
    el("j1939-add-channel").addEventListener("click", () => document.getElementById("btn-add-channel")!.click());
    collapse.addEventListener("click", () => {
        expanded.clear();
        renderReports();
    });
    send.addEventListener("click", () => void request(kind));
    select.addEventListener("change", syncFields);
    for (const field of [source, target, name]) field.addEventListener("input", () => { submitError = ""; syncFields(); });
    for (const report of kinds) {
        el(`j1939-${report}`).addEventListener("click", () => selectKind(report));
    }
    footerAction.addEventListener("click", () => {
        const { active } = coverage();
        for (const { select } of filters) select.value = "";
        viewTabButton("diagnostics").click();
        showView(true);
        const first = active[0];
        const key = first && `${first.channel.handle}:${first.ecu.source}`;
        if (active.length === 1) expanded.add(key);
        selectKind("dm1");
        el("j1939-dm1").focus();
        if (key) rows.get(key)?.row.scrollIntoView({ block: "nearest" });
        else el("j1939-scroll").scrollTop = 0;
    });
    footerAction.addEventListener("keydown", event => {
        if (event.key === "Escape") footer.dataset.dismissed = "";
    });
    footerAction.addEventListener("blur", () => delete footer.dataset.dismissed);
    footer.addEventListener("mouseleave", () => delete footer.dataset.dismissed);
    window.setInterval(() => void refresh(), 500);
    void refresh();
}
