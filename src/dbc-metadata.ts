import type { DbcMessage, ParsedDbc } from "./main";

interface Definition {
    name: string;
    scope: string;
    kind: string;
    choices: string[];
    range?: [string, string] | null;
}

export interface DbcMetadata {
    source: string;
    version: string;
    comments: string[];
    node_comments: Record<string, string>;
    definitions: Definition[];
    defaults: Record<string, string>;
    assignments: Record<string, Record<string, string>>;
    tables: [string, [string, string][]][];
    groups: [number, string, string[]][];
    variables: { name: string; kind: string; min: number; max: number; initial: number; unit: string; comment?: string }[];
}

export function field(list: HTMLElement, label: string, value: string) {
    const term = document.createElement("dt");
    const detail = document.createElement("dd");
    term.textContent = label;
    detail.textContent = value;
    list.append(term, detail);
    return detail;
}

function section(parent: HTMLElement, title: string, count?: number) {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = title;
    if (count != null) {
        const badge = document.createElement("span");
        badge.textContent = String(count);
        summary.append(badge);
    }
    details.append(summary);
    parent.append(details);
    return details;
}

function entries(parent: HTMLElement) {
    const list = document.createElement("dl");
    parent.append(list);
    return list;
}

const pending = new WeakMap<HTMLDetailsElement, () => void>();

function onExpand(section: HTMLDetailsElement, render: () => void) {
    const populate = () => {
        if (!section.open) return;
        pending.delete(section);
        section.ontoggle = null;
        render();
    };
    pending.set(section, populate);
    section.ontoggle = populate;
}

export function setAllExpanded(root: HTMLElement, open: boolean) {
    // Populate lazy nodes before visiting the attribute sections they create.
    for (const item of root.querySelectorAll<HTMLDetailsElement>(":scope > details")) {
        if (open) {
            item.open = true;
            pending.get(item)?.();
        }
        setAllExpanded(item, open);
        if (!open) item.open = false;
    }
}

function lookup<T>(record: Record<string, T>, key: string): T | undefined {
    return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

const scopes: Record<string, string> = { "": "Database", BO_: "Message", SG_: "Signal", BU_: "Node", EV_: "Environment variable" };
const rawId = (msg: DbcMessage) => msg.id + (msg.is_extended ? 0x80000000 : 0);

function format(def: Definition, value: string) {
    if (def.kind === "ENUM" && /^\d+$/.test(value)) return def.choices[Number(value)] || value;
    if (def.kind === "HEX" && /^\d+$/.test(value)) return "0x" + BigInt(value).toString(16).toUpperCase();
    return value === "" ? '""' : value;
}

// Index excerpts only when requested. Preserve spelling and indentation from the
// loaded file, ignoring apparent statements inside quoted multiline comments.
const indexes = new WeakMap<DbcMetadata, Map<string, string[]>>();
function sourceIndex(meta: DbcMetadata) {
    const cached = indexes.get(meta);
    if (cached) return cached;
    const index = new Map<string, string[]>();
    let message = "";
    let start = 0;
    for (const token of (meta.source + "\n").matchAll(/"(?:\\"|[^"])*"|\/\/[^\r\n]*|;|\r?\n/g)) {
        if (token[0].startsWith('"') || token[0].startsWith("//")) continue;
        const end = token.index! + token[0].length;
        const line = meta.source.slice(start, end).replace(/[\r\n]+$/, "");
        start = end;
        const parts = line.match(/"(?:\\"|[^"])*"|[^\s:;]+/g);
        if (!parts) continue;
        const [type, a, b, c, d] = parts;
        let key: string;
        if (type === "BO_" && b) {
            message = String(Number(a));
            key = "BO_ " + message;
        } else if (type === "SG_" && b && message) {
            key = "SG_ " + message + " " + a;
        } else if (type === "BA_DEF_" && b) {
            key = "def " + (a.startsWith('"') ? "" : a) + " " + (a.startsWith('"') ? a : b);
        } else if (type === "BA_DEF_DEF_" && b) {
            key = "default " + a;
        } else if (type === "BA_" && b) {
            const target = b === "SG_" ? "SG_ " + Number(c) + " " + d
                : b === "BO_" ? "BO_ " + Number(c) : b === "EV_" || b === "BU_" ? b + " " + c : "";
            key = "assign " + target + " " + a;
        } else if (type === "CM_" && b && (a === "SG_" || a === "BO_" || /^\d+$/.test(a))) {
            key = a === "SG_" && c && !c.startsWith('"') ? "SG_ " + Number(b) + " " + c : "BO_ " + Number(a === "BO_" || a === "SG_" ? b : a);
        } else if (["VAL_", "SIG_VALTYPE_", "SG_MUL_VAL_"].includes(type) && b) {
            key = "SG_ " + Number(a) + " " + b;
        } else if ((type === "SIG_GROUP_" || type === "BO_TX_BU_") && b) {
            key = "BO_ " + Number(a);
        } else continue;
        const lines = index.get(key) ?? [];
        lines.push(line);
        index.set(key, lines);
    }
    indexes.set(meta, index);
    return index;
}

const sourceTokens = /"(?:\\"|[^"])*"|\/\/[^\r\n]*|\b(?:VERSION|[A-Z][A-Z_0-9]*_)\b/g;
const sourceObservers = new WeakMap<HTMLElement, IntersectionObserver>();

export function clearMetadata(parent: HTMLElement) {
    for (const pre of parent.querySelectorAll("pre")) {
        sourceObservers.get(pre)?.disconnect();
        sourceObservers.delete(pre);
    }
    parent.replaceChildren();
}

function highlight(block: HTMLElement) {
    const text = block.textContent ?? "";
    const fragment = document.createDocumentFragment();
    let pos = 0;
    for (const match of text.matchAll(sourceTokens)) {
        const span = document.createElement("span");
        span.className = match[0][0] === '"' ? "di-string" : match[0][0] === "/" ? "di-muted" : "di-keyword";
        span.textContent = match[0];
        fragment.append(text.slice(pos, match.index), span);
        pos = match.index! + match[0].length;
    }
    fragment.append(text.slice(pos));
    block.replaceChildren(fragment);
}

function renderSource(pre: HTMLElement, source: string) {
    // Keep the entire file selectable. Only build syntax spans for blocks
    // near the viewport, splitting at token boundaries to keep strings intact.
    const blockSize = 16000;
    if (source.length <= blockSize) {
        pre.textContent = source || "No source available";
        highlight(pre);
        return;
    }
    const observer = new IntersectionObserver(records => {
        for (const record of records) {
            if (!record.isIntersecting) continue;
            observer.unobserve(record.target);
            highlight(record.target as HTMLElement);
        }
    }, { root: pre, rootMargin: "400px" });
    sourceObservers.set(pre, observer);
    let start = 0;
    function append(end: number) {
        const block = document.createElement("span");
        block.textContent = source.slice(start, end);
        pre.append(block);
        observer.observe(block);
        start = end;
    }
    for (const token of source.matchAll(sourceTokens)) {
        if (token.index! - start >= blockSize) append(token.index!);
    }
    append(source.length);
}

function sourceSection(parent: HTMLElement, read: () => string) {
    const details = section(parent, "DBC source");
    details.className = "di-code";
    onExpand(details, () => {
        const source = read();
        const pre = document.createElement("pre");
        pre.tabIndex = 0;
        const copy = document.createElement("button");
        copy.className = "btn btn-sm";
        copy.textContent = "Copy source";
        copy.disabled = !source;
        copy.onclick = async () => {
            const doc = details.ownerDocument;
            try {
                await doc.defaultView!.navigator.clipboard.writeText(source);
                copy.textContent = "Copied";
            } catch {
                const selection = doc.getSelection();
                selection?.selectAllChildren(pre);
                copy.textContent = doc.execCommand("copy") ? "Copied" : "Press Ctrl+C to copy";
            }
        };
        details.append(copy, pre);
        renderSource(pre, source);
    });
}

function attributes(parent: HTMLElement, meta: DbcMetadata, target: string, definitions = false) {
    const scope = target.split(" ")[0];
    const assigned = lookup(meta.assignments, target) ?? {};
    const defs = meta.definitions.filter(d => definitions || d.scope === scope);
    if (!definitions) {
        const names = new Set(defs.map(d => d.name));
        for (const name of Object.keys(assigned)) {
            if (!names.has(name)) defs.push({ name, scope, kind: "Undeclared", choices: [] });
        }
    }
    if (!defs.length) return;
    const group = section(parent, definitions ? "Attribute definitions" : "Attributes", defs.length);
    for (const def of defs) {
        const { name, kind, choices, range } = def;
        const fallback = lookup(meta.defaults, name);
        const explicit = definitions ? undefined : lookup(assigned, name);
        const value = explicit ?? fallback;
        const item = section(group, name);
        const summary = item.querySelector("summary")!;
        const label = document.createElement("span");
        label.textContent = definitions ? scopes[def.scope] + " · " + kind
            : value == null ? "Unset" : format(def, value) + (explicit == null ? " (default)" : "");
        if (explicit == null) label.className = "di-muted";
        summary.append(label);
        const list = entries(item);
        field(list, "Applies to", scopes[def.scope]);
        field(list, "Type", kind);
        if (range) field(list, "Allowed range", range.map(v => format(def, v)).join(" – "));
        if (choices.length) field(list, "Choices", choices.map((v, i) => i + " = " + v).join(" · "));
        if (fallback != null) field(list, "Default", format(def, fallback));
        if (explicit != null) field(list, "Assigned", format(def, explicit));
        sourceSection(item, () => {
            const index = sourceIndex(meta);
            const quoted = '"' + name + '"';
            const keys = ["def " + def.scope + " " + quoted, "default " + quoted];
            if (explicit != null) keys.push("assign " + target + " " + quoted);
            return keys.flatMap(key => index.get(key) ?? []).join("\n");
        });
    }
}

export function objectMetadata(parent: HTMLElement, meta: DbcMetadata | undefined, msg: DbcMessage, signal?: string) {
    clearMetadata(parent);
    if (!meta) return;
    const id = rawId(msg);
    const target = signal ? "SG_ " + id + " " + signal : "BO_ " + id;
    attributes(parent, meta, target);
    sourceSection(parent, () => {
        const index = sourceIndex(meta);
        const lines = [...(index.get(target) ?? [])];
        if (!signal) {
            const signals = msg.signals.map(s => index.get("SG_ " + id + " " + s.name)?.[0] ?? "");
            lines.splice(1, 0, ...signals);
        }
        for (const name of Object.keys(lookup(meta.assignments, target) ?? {})) {
            lines.push(...index.get("assign " + target + ' "' + name + '"') ?? []);
        }
        return lines.join("\n");
    });
}

export function databaseOverview(parent: HTMLElement, dbc: ParsedDbc, channel: string) {
    clearMetadata(parent);
    const meta = dbc.metadata;
    const heading = document.createElement("h2");
    heading.textContent = dbc.path?.split(/[\\/]/).pop() || "Database";
    heading.title = dbc.path ?? "";
    parent.append(heading);
    const messages = Object.values(dbc.messages);
    const list = entries(parent);
    field(list, "Channel", channel).className = "di-channel";
    if (meta?.version) field(list, "Version", meta.version);
    field(list, "Network nodes", String(dbc.nodes.length));
    field(list, "Messages", String(messages.length));
    field(list, "Signals", String(messages.reduce((n, m) => n + m.signals.length, 0)));
    if (!meta) return;
    if (meta.comments.length) field(list, "Description", meta.comments.join("\n"));
    attributes(parent, meta, "");
    attributes(parent, meta, "", true);
    if (dbc.nodes.length) {
        const nodes = section(parent, "Network nodes", dbc.nodes.length);
        for (const node of dbc.nodes) {
            const item = section(nodes, node);
            onExpand(item, () => {
                const info = entries(item);
                const comment = lookup(meta.node_comments, node);
                if (comment) field(info, "Description", comment);
                const sent = messages.filter(m => m.transmitter === node || m.additional_transmitters?.includes(node));
                field(info, "Transmits", sent.map(m => m.name).join(", ") || "—");
                field(info, "Receives", messages.filter(m => m.signals.some(s => s.receivers?.includes(node))).map(m => m.name).join(", ") || "—");
                attributes(item, meta, "BU_ " + node);
            });
        }
    }
    if (meta.tables.length) {
        const tables = section(parent, "Value tables", meta.tables.length);
        for (const [name, values] of meta.tables) {
            const item = section(tables, name, values.length);
            onExpand(item, () => {
                const table = entries(item);
                for (const [raw, text] of values) field(table, raw, text);
            });
        }
    }
    if (meta.groups.length) {
        const groups = section(parent, "Signal groups", meta.groups.length);
        const names = new Map(messages.map(m => [rawId(m), m.name]));
        for (const [id, name, signals] of meta.groups) {
            field(entries(section(groups, name)), names.get(id) ?? String(id), signals.join(", "));
        }
    }
    if (meta.variables.length) {
        const vars = section(parent, "Environment variables", meta.variables.length);
        for (const v of meta.variables) {
            const item = section(vars, v.name);
            const info = entries(item);
            if (v.comment) field(info, "Description", v.comment);
            field(info, "Type", v.kind);
            field(info, "Range", v.min + " – " + v.max + " " + v.unit);
            field(info, "Initial value", v.initial + " " + v.unit);
            attributes(item, meta, "EV_ " + v.name);
        }
    }
    sourceSection(parent, () => meta.source);
}
