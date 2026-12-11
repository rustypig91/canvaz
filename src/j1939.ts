import { invoke } from "@tauri-apps/api/core";
import { parseHex } from "./can-hex";
import { viewElement, viewTabButton } from "./tabs";
import { showTraceSourceFrames, type SourceFrame } from "./uds";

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
type Channel = { handle: number; id: string; name: string };
type Reports = Channel & Partial<Snapshot>;

const address = (source: number) => source.toString(16).toUpperCase().padStart(2, "0");
const faultCount = (count: number) => `${count} fault${count === 1 ? "" : "s"}`;
const displayTime = new Intl.DateTimeFormat(undefined, { timeStyle: "medium" });
const el = <T extends HTMLElement = HTMLElement>(id: string) => viewElement(id) as T;
const kinds: Kind[] = ["dm1", "dm2"];
const lampNames = ["Malfunction indicator", "Red stop", "Amber warning", "Protect"];
const storageKey = "canvaz.j1939.testers";
const developmentIdentityKey = "canvaz.j1939.developmentIdentity";

function readSettings(): Record<string, { source: string; name: string }> {
    try { return JSON.parse(localStorage.getItem(storageKey) ?? "{}") ?? {}; } catch { return {}; }
}

function developmentTesterName() {
    const identityMask = 0x1FFFFF;
    let identity = 0;
    try { identity = Number(localStorage.getItem(developmentIdentityKey)); } catch {}
    if (!Number.isInteger(identity) || identity < 1 || identity > identityMask) {
        identity = (crypto.getRandomValues(new Uint32Array(1))[0] & identityMask) || 1;
        try { localStorage.setItem(developmentIdentityKey, String(identity)); } catch {}
    }
    // SAE J1939 NAME: off-board diagnostic tool function 129, manufacturer
    // code zero for development, and a 21-bit installation identity.
    return ((129n << 40n) | BigInt(identity)).toString(16).padStart(16, "0").toUpperCase();
}

function reconcile(parent: HTMLElement, elements: HTMLElement[]) {
    for (const [index, element] of elements.entries()) {
        const current = parent.children[index];
        if (element !== current) parent.insertBefore(element, current ?? null);
    }
    while (parent.children.length > elements.length) parent.lastElementChild!.remove();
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
    body.append(lamps);
    if (!report.dtcs.length) return;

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
    ];
    for (const [label, explanation] of columns) {
        const cell = doc.createElement("th");
        cell.scope = "col";
        cell.textContent = label;
        cell.dataset.tip = explanation;
        heading.append(cell);
    }
    const tbody = table.createTBody();
    for (const dtc of report.dtcs) {
        const row = tbody.insertRow();
        const spn = row.insertCell();
        spn.textContent = dtc.spn === null ? "Legacy encoding" : String(dtc.spn);
        if (dtc.spn === null) spn.dataset.tip = `The ECU uses a legacy SPN conversion method. Raw DTC ${dtc.raw.map(address).join(" ")}`;
        row.insertCell().textContent = dtc.fmi === null ? "—" : String(dtc.fmi);
        row.insertCell().textContent = dtc.occurrence_count === null ? "Unavailable" : String(dtc.occurrence_count);
    }
    wrap.append(table);
    body.append(wrap);
}

function makeCard(doc: Document, channel: Channel, source: number, traceFrame: (handle: number, seq: number) => Promise<SourceFrame | null>) {
    const card = doc.createElement("details");
    card.className = "j1939-card";
    card.dataset.source = String(source);
    const summary = doc.createElement("summary");
    const title = doc.createElement("span");
    title.className = "j1939-address";
    title.textContent = `ECU 0x${address(source)}`;
    const state = doc.createElement("span");
    state.className = "j1939-card-state";
    const time = doc.createElement("time");
    time.dataset.tip = "Time the latest report was captured";
    summary.append(title, state, time);
    const body = doc.createElement("div");
    body.className = "j1939-card-body";
    const content = doc.createElement("div");
    const trace = doc.createElement("button");
    trace.type = "button";
    trace.className = "btn btn-sm";
    trace.textContent = "Show in Trace";
    body.append(content, trace);
    card.append(summary, body);

    let report: Report | null = null;
    let kind: Kind = "dm1";
    let payload: string | undefined;
    let channelName = channel.name;
    trace.addEventListener("click", () => {
        if (!report) return;
        const sequence = report.sequence;
        void showTraceSourceFrames(`${kind.toUpperCase()} source frame`, `${channelName} · ${title.textContent}`, 1, async () => {
            const frame = await traceFrame(channel.handle, sequence);
            return frame ? [frame] : [];
        }, true);
    });

    return {
        card,
        update(ecu: Ecu, reportKind: Kind, monitored: boolean, name: string) {
            channelName = name;
            kind = reportKind;
            report = ecu[kind];
            const stale = kind === "dm1" && ecu.stale && monitored;
            const count = report?.dtcs.length ?? 0;
            state.textContent = report
                ? (stale ? `DM1 stale · ${faultCount(count)} last reported` : faultCount(count))
                : kind === "dm1" && monitored ? "Waiting for DM1" : `No ${kind.toUpperCase()} received`;
            state.dataset.tip = stale ? "The latest DM1 is at least five seconds old. Its faults are shown as last reported." : "";
            card.dataset.state = report && count && !stale && monitored && kind === "dm1" ? "fault" : "";
            const nextTime = report ? new Date(report.timestamp_ms).toISOString() : "";
            if (nextTime !== time.dateTime) {
                time.dateTime = nextTime;
                time.textContent = report ? displayTime.format(report.timestamp_ms) : "";
            }
            trace.hidden = !report;
            const nextPayload = report ? JSON.stringify([report.lamps, report.flash, report.dtcs]) : undefined;
            if (payload !== nextPayload) {
                payload = nextPayload;
                if (report) renderReport(content, report);
                else content.replaceChildren();
            }
        },
    };
}

function makeGroup(doc: Document) {
    const section = doc.createElement("section");
    section.className = "j1939-group";
    const heading = doc.createElement("h3");
    const status = doc.createElement("p");
    status.className = "j1939-channel-status";
    const list = doc.createElement("div");
    section.append(heading, status, list);
    return { section, heading, status, list, cards: new Map<number, ReturnType<typeof makeCard>>() };
}

export function setupJ1939(
    channels: () => Channel[], captureRunning: () => boolean,
    traceFrame: (handle: number, seq: number) => Promise<SourceFrame | null>,
) {
    const panel = el("diagnostics-j1939");
    const select = el<HTMLSelectElement>("j1939-channel");
    const target = el<HTMLInputElement>("j1939-target");
    const source = el<HTMLInputElement>("j1939-source");
    const name = el<HTMLInputElement>("j1939-name");
    const status = el("j1939-status");
    const footer = el("j1939-footer");
    const footerAction = el<HTMLButtonElement>("j1939-footer-action");
    const list = el("j1939-groups");
    const groups = new Map<number, ReturnType<typeof makeGroup>>();
    const settings = readSettings();
    const highlighted = new Set<number>();
    let snapshots: Snapshot[] = [];
    let reports: Reports[] = [];
    let kind: Kind = "dm1";
    let selectedId = "";
    let names = "";
    let ecuOptions = "";
    let submitError = "";
    let submitting = false;
    let refreshing = false;
    let generatedName: string | undefined;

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
        kind = report;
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
        for (const message of kinds) {
            el<HTMLButtonElement>(`j1939-request-${message}`).disabled = !!disabled;
            el(`j1939-${message}-action`).dataset.tip = disabled;
        }
        const recent = channel?.request;
        const message = submitError || (recent && `${recent.kind.toUpperCase()} · ECU 0x${address(recent.target)} · ${recent.error ?? recent.message}`) || "";
        status.hidden = !message;
        status.dataset.error = String(!!(submitError || recent?.error));
        if (status.textContent !== message) status.textContent = message;
    }

    function renderReports() {
        el("j1939-empty").hidden = !!reports.length;
        const doc = list.ownerDocument;
        const sections = [];
        for (const channel of reports) {
            const group = groups.get(channel.handle) ?? makeGroup(doc);
            groups.set(channel.handle, group);
            if (group.heading.textContent !== channel.name) group.heading.textContent = channel.name;
            group.section.dataset.highlight = String(highlighted.has(channel.handle));
            const monitored = captureRunning() && !!channel.live;
            const ecus = channel.ecus ?? [];
            const cards = [];
            const label = monitored ? (kind === "dm1" ? "Waiting for DM1" : "No DM2 received")
                : ecus.length ? "Capture stopped · last reports" : "Start capture to monitor this channel";
            const note = ecus.length && monitored ? "" : label;
            if (group.status.textContent !== note) group.status.textContent = note;
            for (const ecu of ecus) {
                let entry = group.cards.get(ecu.source);
                if (!entry) {
                    entry = makeCard(doc, channel, ecu.source, traceFrame);
                    group.cards.set(ecu.source, entry);
                    entry.card.open = kind === "dm1" && ecus.length === 1 && !!ecu.dm1?.dtcs.length;
                }
                entry.update(ecu, kind, monitored, channel.name);
                cards.push(entry.card);
            }
            for (const source of group.cards.keys()) if (!ecus.some(ecu => ecu.source === source)) group.cards.delete(source);
            reconcile(group.list, cards);
            sections.push(group.section);
        }
        for (const handle of groups.keys()) if (!reports.some(channel => channel.handle === handle)) groups.delete(handle);
        reconcile(list, sections);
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
            const identity = override || (generatedName ??= developmentTesterName());
            submitting = true;
            selectKind(report);
            syncFields();
            await invoke("j1939_request", { request: { channel: channel.handle, kind: report, source: tester, target: ecu, name: identity } });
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
        highlighted.clear();
        showView(true);
        renderReports();
    });
    select.addEventListener("change", syncFields);
    for (const field of [source, target, name]) field.addEventListener("input", () => { submitError = ""; syncFields(); });
    for (const report of kinds) {
        el(`j1939-${report}`).addEventListener("click", () => {
            highlighted.clear();
            selectKind(report);
        });
        el(`j1939-request-${report}`).addEventListener("click", () => void request(report));
    }
    footerAction.addEventListener("click", () => {
        const { affected, waitingChannels, active } = coverage();
        highlighted.clear();
        for (const { channel, ecu } of affected) if (!ecu.dm1 || ecu.stale) highlighted.add(channel.handle);
        for (const { handle } of waitingChannels) highlighted.add(handle);
        viewTabButton("diagnostics").click();
        showView(true);
        selectKind("dm1");
        if (active.length === 1) {
            const item = active[0];
            const card = groups.get(item.channel.handle)?.cards.get(item.ecu.source)?.card;
            if (card) card.open = true;
        }
        el("j1939-dm1").focus();
    });
    footerAction.addEventListener("keydown", event => {
        if (event.key === "Escape") footer.dataset.dismissed = "";
    });
    footerAction.addEventListener("blur", () => delete footer.dataset.dismissed);
    footer.addEventListener("mouseleave", () => delete footer.dataset.dismissed);
    window.setInterval(() => void refresh(), 500);
    void refresh();
}
