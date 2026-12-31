import type { DbcMessage, DbcSignal, ParsedDbc } from "./main";
import { clearMetadata, databaseOverview, field, objectMetadata, setAllExpanded, type DbcMetadata } from "./dbc-metadata";
import type { setupTabs } from "./tabs";
import { muxActive, muxDescription } from "./multiplex";
import "./dbc-inspector.css";

const BYTES_PER_PAGE = 64;

interface Inspection {
    message: DbcMessage;
    metadata?: DbcMetadata;
    frame: boolean;
    handle: number;
    revision?: number;
    read: (index: number) => {
        value?: number | null;
        raw?: number | null;
        data?: number[];
        min?: number;
        max?: number;
    };
}

// Match the decoder's DBC bit numbering. Motorola starts at the MSB and
// wraps from bit 0 to bit 7 of the next byte.
function* signalBits(s: DbcSignal) {
    let bit = s.start_bit;
    for (let i = 0; i < s.length; i++) {
        yield bit;
        bit = s.little_endian ? bit + 1 : bit % 8 === 0 ? bit + 15 : bit - 1;
    }
}

// Live samples carry a rounded integer for floats and use JS numbers for
// integers. Read those bits directly when the transport can lose precision.
export function rawReading(s: DbcSignal, raw?: number | null, data?: number[]) {
    if (raw == null) return "—"; // Inactive multiplexer branch.
    if (!s.float_bits && s.length <= 53) return String(raw);
    if (!data) return "—";
    let bits = 0n;
    let shift = s.little_endian ? 0 : s.length - 1;
    for (const bit of signalBits(s)) {
        if (data[bit >> 3] & (1 << (bit % 8))) bits |= 1n << BigInt(shift);
        shift += s.little_endian ? 1 : -1;
    }
    if (!s.float_bits) return String(s.signed ? BigInt.asIntN(s.length, bits) : bits);
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, bits, true);
    return String(s.float_bits === 32 ? view.getFloat32(0, true) : view.getFloat64(0, true));
}

// String(number) can shorten large integers, even when the decoded number
// is exactly representable. Show those digits the same way as Trace.
function physicalText(value: number) {
    return Math.abs(value) > Number.MAX_SAFE_INTEGER ? value.toFixed(0) : String(value);
}

function payloadBits(signals: DbcSignal[], raw: (index: number) => number) {
    const bits = new Map<number, number[]>();
    signals.forEach((s, index) => {
        if (!muxActive(s, raw)) return;
        for (const bit of signalBits(s)) {
            const owners = bits.get(bit) ?? [];
            owners.push(index);
            bits.set(bit, owners);
        }
    });
    return bits;
}

export function setupInspector(tabs: ReturnType<typeof setupTabs>, source: (handle: number, msg: DbcMessage) => string) {
    const panel = document.getElementById("dbc-inspector")!;
    const find = <T extends HTMLElement = HTMLElement>(selector: string) => panel.querySelector<T>(selector)!;
    const selection = find<HTMLSelectElement>(".di-selection");
    const switches = new Map<number, HTMLSelectElement>();
    const switchRaw = (index: number) => Number(switches.get(index)!.value);
    const page = find<HTMLSelectElement>(".di-page");
    const database = find(".di-overview");
    const extra = find(".di-extra");
    const body = find(".di-body");
    const sectionBar = find(".di-section-bar");
    const toggleAll = find<HTMLButtonElement>(".di-toggle-all");
    const sectionChanges = new MutationObserver(updateToggle);

    function updateToggle() {
        const root = database.hidden ? extra : database;
        const label = root.querySelector("details:not([open])") ? "Expand all" : "Collapse all";
        if (toggleAll.textContent !== label) toggleAll.textContent = label;
    }

    function bindToggle(root: HTMLElement) {
        sectionChanges.disconnect();
        const first = root.querySelector("details");
        if (!first) return;
        first.before(sectionBar);
        toggleAll.onclick = () => setAllExpanded(root, !!root.querySelector("details:not([open])"));
        sectionChanges.observe(root, { subtree: true, childList: true, attributeFilter: ["open"] });
        updateToggle();
    }

    let overviewChannel: { handle: number; revision: number } | null = null;
    let opener: HTMLElement | null = null;
    let current: Inspection | null = null;
    const enumRows = new Map<string, HTMLElement>();
    let highlighted: HTMLElement | undefined;

    const { open: showTab, close } = tabs.registerClosable("dbc-inspector", "DBC Inspector", panel, restore => {
        sectionChanges.disconnect();
        current = null;
        overviewChannel = null;
        clearMetadata(database);
        clearMetadata(extra);
        if (restore) opener?.focus({ preventScroll: true });
        opener = null;
    });
    panel.onkeydown = e => {
        if (e.key === "Escape") {
            e.stopPropagation();
            close();
        }
    };

    function refresh() {
        if (!current) return;
        const index = Number(selection.value);
        const s = current.message.signals[index];
        if (!s) return;
        const { value, raw, data, min, max } = current.read(index);
        const unit = s.unit ? " " + s.unit : "";
        const reading = rawReading(s, raw, data);
        const active = enumRows.get(reading);
        if (highlighted !== active) {
            highlighted?.classList.remove("current");
            active?.classList.add("current");
            highlighted = active;
        }
        const readings = find(".di-capture").querySelectorAll("dd");
        const values = [
            value == null ? "—" : physicalText(value) + unit + (active ? " · " + active.textContent : ""),
            reading,
            min == null || max == null ? "—" : physicalText(min) + " – " + physicalText(max) + unit,
        ];
        readings.forEach((el, i) => { if (el.textContent !== values[i]) el.textContent = values[i]; });
    }

    const grid = find(".di-grid");
    function revealSelection() {
        const active = grid.querySelector<HTMLElement>('[aria-pressed="true"]');
        if (!active) return;
        grid.scrollTop = active.offsetTop - grid.clientHeight / 2;
        const header = grid.firstElementChild!.clientWidth;
        if (active.offsetLeft < grid.scrollLeft + header || active.offsetLeft + active.offsetWidth > grid.scrollLeft + grid.clientWidth) {
            grid.scrollLeft = active.offsetLeft - (grid.clientWidth + header - active.offsetWidth) / 2;
        }
    }
    // Docking or detaching can change row height and reset the scroll position.
    new ResizeObserver(() => {
        grid.tabIndex = grid.scrollHeight > grid.clientHeight || grid.scrollWidth > grid.clientWidth ? 0 : -1;
        revealSelection();
    }).observe(grid);

    function layout() {
        if (!current) return;
        const { signals, dlc } = current.message;
        const selected = Number(selection.value);
        for (const [i, control] of switches) control.hidden = !muxActive(signals[i], switchRaw);
        const bits = payloadBits(signals, switchRaw);
        const legend = find(".di-legend");
        grid.replaceChildren();
        legend.replaceChildren();
        if (!dlc) {
            grid.textContent = "No payload";
            return;
        }
        const visible = new Set<number>();
        function signalButton(indices: number[], bit?: number) {
            const button = document.createElement("button");
            const chosen = indices.includes(selected) ? selected : indices[0];
            const next = indices[(indices.indexOf(selected) + 1) % indices.length];
            const names = indices.map(i => signals[i].name).join(", ");
            button.type = "button";
            button.textContent = bit == null ? names : String(bit);
            button.title = bit == null ? names : `Byte ${Math.floor(bit / 8)}, bit ${bit % 8} · DBC bit ${bit} · ${names}`;
            if (indices.length > 1) {
                button.classList.add("overlap");
                button.title += " · Click to cycle overlapping signals";
            }
            button.setAttribute("aria-label", button.title);
            button.setAttribute("aria-pressed", String(chosen === selected));
            button.style.setProperty("--signal", "var(--plot-series-" + (chosen % 8 + 1) + ")");
            button.onclick = event => {
                select(next, false);
                // Keyboard activation should leave focus visible in a narrow split.
                selection.focus({ preventScroll: event.detail !== 0 });
            };
            return button;
        }
        const label = (text: string) => {
            const span = document.createElement("span");
            span.textContent = text;
            grid.append(span);
        };
        label("Byte ↓");
        for (let i = 7; i >= 0; i--) label("Bit " + i);
        const start = Number(page.value);
        const end = Math.min(start + BYTES_PER_PAGE, dlc);
        // Longer transport messages have four- or five-digit bit positions.
        grid.style.setProperty("--bit-width", Math.max(3, String(end * 8 - 1).length) + "ch");
        for (let byte = start; byte < end; byte++) {
            label(String(byte));
            for (let bit = byte * 8 + 7; bit >= byte * 8; bit--) {
                const owners = bits.get(bit);
                if (!owners) { label("·"); continue; }
                for (const i of owners) visible.add(i);
                const cell = signalButton(owners, bit);
                // The legend and signal selector provide keyboard equivalents.
                cell.tabIndex = -1;
                grid.append(cell);
            }
        }
        for (const i of visible) legend.append(signalButton([i]));
        // Scroll only the grid so the signal definition stays in view.
        grid.scrollTop = 0;
        if (!visible.has(selected)) grid.scrollLeft = 0;
        revealSelection();
    }

    function select(index: number, jump = true) {
        if (!current) return;
        const msg = current.message;
        const s = msg.signals[index];
        selection.value = String(index);
        const comment = find(".di-comment");
        comment.textContent = (s ?? msg).comment ?? "";
        comment.hidden = !comment.textContent;
        const list = find(".di-definition");
        list.replaceChildren();
        const enums = find(".di-enums dl");
        enums.replaceChildren();
        enumRows.clear();
        highlighted = undefined;
        find(".di-capture").hidden = !s;
        if (s) {
            const unit = s.unit ? " " + s.unit : "";
            field(list, "Declared range", s.min + " – " + s.max + unit);
            if (s.start_value != null) field(list, "Initial value", s.start_value + unit);
            field(list, "Conversion", "raw × " + s.factor + (s.offset < 0 ? " − " : " + ") + Math.abs(s.offset));
            field(list, "Type", s.float_bits ? "IEEE 754 float" + s.float_bits : (s.signed ? "Signed" : "Unsigned") + " integer");
            field(list, "Byte order", s.little_endian ? "Little-endian (Intel)" : "Big-endian (Motorola)");
            field(list, "Start / length", "Bit " + s.start_bit + " · " + s.length + " bits");
            if (s.multiplexor) field(list, "Role", "Multiplexer");
            if (s.mux) {
                field(list, "Active when", muxDescription(s, msg.signals));
                if (!muxActive(s, switchRaw)) {
                    for (const gate of s.mux) switches.get(gate.switch)!.value = String(gate.ranges[0][0]);
                }
            }
            if (jump) page.value = String(Math.floor(s.start_bit / (8 * BYTES_PER_PAGE)) * BYTES_PER_PAGE);
            for (const entry of s.enum_values ?? []) {
                const key = entry.exact_value ?? String(entry.value);
                enumRows.set(key, field(enums, key, entry.description));
            }
        } else {
            field(list, "Identifier", msg.is_extended ? "Extended (29-bit)" : "Standard (11-bit)");
            if (msg.frame_format) field(list, "Format", { classical: "Classical CAN", fd: "CAN FD", j1939: "J1939" }[msg.frame_format]);
            field(list, "Payload", msg.dlc + " bytes");
            if (msg.cycle_time_ms) field(list, "Cycle time", msg.cycle_time_ms + " ms");
            field(list, "Transmitter", [msg.transmitter, ...(msg.additional_transmitters ?? [])].filter(Boolean).join(", ") || "—");
            field(list, "Signals", String(msg.signals.length));
        }
        const receivers = s ? s.receivers : [...new Set(msg.signals.flatMap(sig => sig.receivers ?? []))];
        if (receivers?.length) field(list, "Receivers", receivers.join(", "));
        find(".di-enums").hidden = !enumRows.size;
        objectMetadata(extra, current.metadata, msg, s?.name);
        bindToggle(extra);
        refresh();
        layout();
    }

    selection.onchange = () => select(Number(selection.value));
    page.onchange = layout;
    function setupSwitches(info: Inspection) {
        for (const control of switches.values()) control.remove();
        switches.clear();
        // One choice per boundary, plus the observed raw value. A large
        // inclusive range must never turn into millions of DOM options.
        const groups = new Map<number, Set<number>>();
        const { signals } = info.message;
        for (const s of signals) {
            for (const gate of s.mux ?? []) {
                const values = groups.get(gate.switch) ?? new Set<number>();
                for (const [lo, hi] of gate.ranges) {
                    values.add(lo);
                    values.add(hi);
                }
                groups.set(gate.switch, values);
            }
        }
        for (const [i, values] of groups) {
            const control = document.createElement("select");
            const name = signals[i].name;
            control.className = "control di-mux";
            control.setAttribute("aria-label", name + " multiplexer group");
            const raw = info.read(i).raw;
            if (raw != null) values.add(raw);
            for (const value of [...values].sort((a, b) => a - b)) {
                control.add(new Option(name + " = " + value, String(value)));
            }
            if (raw != null) control.value = String(raw);
            control.onchange = () => {
                const s = signals[Number(selection.value)];
                if (s && !muxActive(s, switchRaw)) select(-1);
                else layout();
            };
            page.before(control);
            switches.set(i, control);
        }
    }

    function overview(dbc: ParsedDbc, handle: number, channel: string, trigger: HTMLElement) {
        current = null;
        overviewChannel = { handle, revision: dbc.revision };
        opener = trigger;
        clearMetadata(extra);
        body.hidden = true;
        database.hidden = false;
        databaseOverview(database, dbc, channel);
        bindToggle(database);
        showTab();
        database.scrollTop = 0;
        database.focus();
    }

    function open(info: Inspection, trigger: HTMLElement, signal?: DbcSignal) {
        overviewChannel = null;
        clearMetadata(database);
        database.hidden = true;
        body.hidden = false;
        current = info;
        opener = trigger;
        const msg = info.message;
        const signals = msg.signals;
        find(".di-source").textContent = source(info.handle, msg);
        find(".di-capture h3").textContent = info.frame ? "Selected frame" : "Latest sample";
        const readings = find(".di-capture dl");
        readings.replaceChildren();
        for (const name of ["Value", "Raw", "Observed range"]) field(readings, name, "");
        selection.replaceChildren(new Option(msg.name + " · Message", "-1"));
        signals.forEach((s, i) => selection.add(new Option(s.name, String(i))));
        setupSwitches(info);
        page.replaceChildren();
        for (let byte = 0; byte < msg.dlc; byte += BYTES_PER_PAGE) {
            const last = Math.min(byte + BYTES_PER_PAGE, msg.dlc) - 1;
            page.add(new Option("Bytes " + byte + "–" + last, String(byte)));
        }
        page.hidden = msg.dlc <= BYTES_PER_PAGE;
        showTab();
        select(signal ? signals.indexOf(signal) : -1);
        body.scrollTop = 0;
        selection.focus();
    }

    // Editing the channel can keep the same DBC revision and selected sample.
    function updateChannel(handle: number, name: string) {
        if (overviewChannel?.handle === handle) find(".di-channel").textContent = name;
        if (current?.handle === handle) find(".di-source").textContent = source(handle, current.message);
    }

    function checkSidebar(handle: number | null, revision?: number) {
        const sidebar = overviewChannel ?? (current?.frame ? null : current);
        if (sidebar && (sidebar.handle !== handle || sidebar.revision !== revision)) close(false);
    }
    return { open, overview, close, refresh, updateChannel, checkSidebar, get frame() { return current?.frame; } };
}
