import { setupColumnFilters } from "./diagnostic-filters";
import { viewElement } from "./tabs";
import { bytes, canId, dateLabel, describe, hex, idLabel, labels, type Decoded, type Endpoint } from "./uds-format";

export type Message = {
    id: number; target: number; target_name: string; channel: number; channel_name: string; timestamp_ms: number;
    endpoint: Endpoint; direction: "request" | "response"; local: boolean; sid: number | null; service: string | null; service_sid: number | null;
    result: string; pairing: string; request_id: number | null; latency_ms: number | null;
    detail: string | null; decoded: Decoded | null; payload: number[]; sequences: number[];
};

const el = <T extends HTMLElement = HTMLElement>(id: string) => viewElement(id) as T;

function pairingLabel(entry: Message) {
    switch (entry.pairing) {
        case "matched": return entry.request_id === null ? "Matched" : `Matched to request #${entry.request_id}`;
        case "uncertain": return "Pairing uncertain";
        case "suppressed": return "Positive response suppression requested";
        case "send_only": return "No reply expected";
        case "awaiting": return "Awaiting response";
        default: return "Unmatched";
    }
}

function outcome(message: Message) {
    if (message.result === "request") return pairingLabel(message);
    const result = message.result === "positive" ? "Positive"
        : message.result === "negative" && message.decoded?.kind === "negative" ? `Negative · 0x${hex(message.decoded.code)}`
        : labels[message.result];
    return message.pairing === "matched" ? result : `${result} · ${pairingLabel(message)}`;
}

// History arrives newest first. Only the monitor can establish a match. Keep
// orphan replies separate when the request has already aged out of history.
function exchanges(history: Message[]) {
    const requests = new Set(history.filter(m => m.direction === "request" && m.pairing === "matched").map(m => m.id));
    const groups = new Map<number, Message[]>();
    // Anchor each exchange to its first message so new replies leave it in place.
    for (let index = history.length - 1; index >= 0; index--) {
        const message = history[index];
        const key = message.pairing === "matched" && message.request_id !== null && requests.has(message.request_id)
            ? message.request_id : message.id;
        const group = groups.get(key);
        if (group) group.push(message);
        else groups.set(key, [message]);
    }
    return Array.from(groups.values()).reverse();
}

function direction(entry: Message) {
    const badge = document.createElement("span");
    badge.className = "dir-badge " + (entry.local ? "dir-tx" : "dir-rx");
    badge.textContent = entry.local ? "TX" : "RX";
    badge.title = entry.local ? "Sent by Canvaz" : "Observed on the bus";
    return badge;
}

function appendText(parent: HTMLElement, text: string, className = "") {
    const span = document.createElement("span");
    span.className = className;
    span.textContent = text;
    parent.append(span);
    return span;
}

function addCell(row: HTMLTableRowElement, text: string, className = "") {
    const cell = row.insertCell();
    cell.className = className;
    cell.textContent = text;
    return cell;
}

function action(label: string, onClick: () => void) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn-sm";
    button.textContent = label;
    button.addEventListener("click", onClick);
    return button;
}

export function setupUdsHistory(showInTrace: (message: Message) => void) {
    const table = el<HTMLTableElement>("uds-history-table");
    const body = el<HTMLTableSectionElement>("uds-history");
    const collapse = el<HTMLButtonElement>("uds-collapse");
    const expanded = new Set<number>();
    let grouped = true;
    let history: Message[] = [];
    const { filters, renderFilters } = setupColumnFilters("uds", table, render);

    function details(entry: Message) {
        const line = document.createElement("div");
        line.className = "uds-detail-line";
        const source = appendText(line, entry.direction === "request" ? " Request" : " Response");
        source.prepend(direction(entry));
        appendText(line, canId(entry.endpoint), "td-canid").title = idLabel(entry.endpoint);
        appendText(line, bytes(entry.payload) || "—", "uds-bytes");
        const description = [describe(entry.decoded) || labels[entry.result], entry.detail].filter(Boolean).join(" · ");
        const decoded = appendText(line, description, "uds-decoded");
        decoded.dataset.result = entry.result;
        if (entry.latency_ms !== null) appendText(decoded, ` · ${entry.latency_ms.toFixed(2)} ms`, "uds-detail-latency");
        line.append(action("Show in Trace", () => showInTrace(entry)));
        return line;
    }

    function createRow(entry: Message) {
        const row = document.createElement("tr");
        row.dataset.messageId = String(entry.id);
        const time = dateLabel(entry.timestamp_ms);
        const first = addCell(row, "", "td-ts");
        if (grouped) {
            const toggle = action(time, () => {
                if (expanded.has(entry.id)) expanded.delete(entry.id);
                else expanded.add(entry.id);
                render();
            });
            toggle.className = "uds-toggle";
            toggle.title = "Show or hide exchange details";
            first.append(toggle);
            row.addEventListener("click", event => {
                if (!(event.target as Element).closest("button") && row.ownerDocument.getSelection()?.isCollapsed) toggle.click();
            });
        } else first.textContent = time;
        addCell(row, entry.channel_name).title = entry.channel_name;
        addCell(row, entry.target_name).title = entry.target_name;
        const sid = entry.sid === null ? "" : ` · 0x${hex(entry.sid)}`;
        const service = entry.service ?? "Unknown service";
        const fullService = service + sid;
        const displayName = service === "ReadDataByIdentifier" ? "Read data identifier"
            : service === "ReadDTCInformation" && entry.payload[1] === 2 ? "Read DTCs by status mask"
            : service === "TesterPresent" ? "Tester present" : service;
        addCell(row, grouped && entry.service ? displayName : fullService).title = fullService;
        if (!grouped) {
            const origin = addCell(row, entry.direction === "request" ? ` Request #${entry.id}` : " Response");
            origin.prepend(direction(entry));
            appendText(origin, idLabel(entry.endpoint), "td-canid");
        }
        const payload = !grouped ? bytes(entry.payload) : entry.direction === "response" ? "—"
            : bytes(entry.payload.slice(0, 16)) + (entry.payload.length > 16 ? " …" : "");
        const data = addCell(row, payload || "—", grouped ? "td-data" : "uds-bytes");
        if (!grouped && entry.decoded) appendText(data, describe(entry.decoded), "uds-decoded");
        row.insertCell().className = "uds-outcome";
        row.insertCell().className = "uds-latency";
        if (!grouped) row.insertCell().append(action("Show in Trace", () => showInTrace(entry)));
        return row;
    }

    function updateRow(row: HTMLTableRowElement, group: Message[]) {
        const first = group[0];
        const last = group[group.length - 1];
        const open = grouped && expanded.has(first.id);
        const signature = `${last.id}-${last.pairing}-${open}`;
        if (row.dataset.signature === signature) return;
        row.dataset.signature = signature;
        const result = row.querySelector<HTMLElement>(".uds-outcome")!;
        result.dataset.result = last.result;
        result.textContent = grouped ? outcome(last) : `${labels[last.result]} · ${pairingLabel(last)}`;
        if (!grouped && last.detail) appendText(result, last.detail);
        result.title = result.textContent;
        row.querySelector(".uds-latency")!.textContent = last.latency_ms?.toFixed(2) ?? "—";
        if (grouped) {
            row.classList.toggle("uds-expanded", open);
            row.querySelector("button")!.setAttribute("aria-expanded", String(open));
        }
    }

    function render() {
        renderFilters();
        const active = filters.filter(filter => filter.select.value);
        const groups = grouped ? exchanges(history) : history.map(entry => [entry]);
        const visible = groups.filter(group => group.some(entry => active.every(({ name, select }) => {
            if (name === "result") return entry.result === select.value || entry.pairing === select.value;
            const key = name === "service" ? entry.service_sid ?? entry.sid : name === "target" ? entry.target : entry.channel;
            return String(key) === select.value;
        })));
        const empty = el("uds-history-empty");
        empty.hidden = !!visible.length;
        empty.textContent = history.length ? "No messages match these filters." : "No UDS messages captured yet.";
        el("uds-count").textContent = `${visible.length} ${grouped ? "exchange" : "message"}${visible.length === 1 ? "" : "s"}`;
        collapse.disabled = !expanded.size;

        // Preserve focused controls and source-frame buttons across live updates.
        const existing = new Map(Array.from(body.rows, row => [row.dataset.key!, row]));
        let next = body.firstElementChild;
        function place(key: string, row: HTMLTableRowElement) {
            existing.delete(key);
            if (!row.dataset.key) row.dataset.key = key;
            if (row === next) next = row.nextElementSibling;
            else body.insertBefore(row, next);
        }
        for (const group of visible) {
            const entry = group[0];
            const key = String(entry.id);
            const row = existing.get(key) ?? createRow(entry);
            updateRow(row, group);
            place(key, row);
            if (!grouped || !expanded.has(entry.id)) continue;
            const detailKey = "details-" + key;
            const detail = existing.get(detailKey) ?? document.createElement("tr");
            if (!detail.cells.length) {
                const cell = detail.insertCell();
                cell.colSpan = 7;
                cell.className = "trace-expand-cell";
            }
            const cell = detail.cells[0];
            // Keep the original trace controls when a pending or final response arrives.
            while (cell.children.length > group.length) cell.lastElementChild!.remove();
            group.forEach((message, i) => {
                const previous = cell.children[i] as HTMLElement | undefined;
                if (previous?.dataset.id === String(message.id)) return;
                const line = details(message);
                line.dataset.id = String(message.id);
                if (previous) previous.replaceWith(line);
                else cell.append(line);
            });
            place(detailKey, detail);
        }
        for (const stale of existing.values()) stale.remove();
    }

    function switchMode(useGroups: boolean) {
        if (grouped === useGroups) return;
        grouped = useGroups;
        for (const [id, active] of [["uds-exchanges", grouped], ["uds-messages", !grouped]] as const) {
            el(id).classList.toggle("active", active);
            el(id).setAttribute("aria-pressed", String(active));
        }
        collapse.hidden = !grouped;
        table.classList.toggle("uds-all-messages", !grouped);
        el("uds-payload-heading").textContent = grouped ? "Request" : "UDS payload";
        body.replaceChildren();
        render();
    }

    el("uds-exchanges").addEventListener("click", () => switchMode(true));
    el("uds-messages").addEventListener("click", () => switchMode(false));
    collapse.addEventListener("click", () => {
        expanded.clear();
        render();
    });
    return {
        expandLatest() {
            if (!history.length) return;
            expanded.add(history[0].request_id ?? history[0].id);
            render();
        },
        update(messages: Message[]) {
            history = messages;
            const retained = new Set(history.map(entry => entry.id));
            for (const id of expanded) if (!retained.has(id)) expanded.delete(id);
            render();
        },
        reset() {
            history = [];
            expanded.clear();
            for (const { select } of filters) select.value = "";
            switchMode(true);
        },
    };
}
