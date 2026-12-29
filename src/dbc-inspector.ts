import type { DbcMessage, DbcSignal, ParsedDbc } from "./main";
import { databaseOverview, field, objectMetadata, setAllExpanded, type DbcMetadata } from "./dbc-metadata";
import type { setupTabs } from "./tabs";
import "./dbc-inspector.css";

const BYTES_PER_PAGE = 64;

interface Inspection {
    message: DbcMessage;
    metadata?: DbcMetadata;
    source: string;
    frame: boolean;
    handle?: number;
    revision?: number;
    read: (index: number) => {
        value?: number | null;
        raw?: number | null;
        min?: number;
        max?: number;
    };
}

// Match the decoder's DBC bit numbering. Motorola starts at the MSB and
// wraps from bit 0 to bit 7 of the next byte.
function payloadBits(signals: DbcSignal[], mux?: number) {
    const bits = new Map<number, number[]>();
    signals.forEach((s, index) => {
        if (s.mux_value != null && s.mux_value !== mux) return;
        let bit = s.start_bit;
        for (let i = 0; i < s.length; i++) {
            const owners = bits.get(bit) ?? [];
            owners.push(index);
            bits.set(bit, owners);
            bit = s.little_endian ? bit + 1 : bit % 8 === 0 ? bit + 15 : bit - 1;
        }
    });
    return bits;
}

export function setupInspector(tabs: ReturnType<typeof setupTabs>) {
    const panel = document.getElementById("dbc-inspector")!;
    const find = <T extends HTMLElement = HTMLElement>(selector: string) => panel.querySelector<T>(selector)!;
    const selection = find<HTMLSelectElement>(".di-selection");
    const mux = find<HTMLSelectElement>(".di-mux");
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
    let switchName = "";
    let enumRows = new Map<number, HTMLElement>();
    let highlighted: HTMLElement | undefined;

    const { open: showTab, close } = tabs.registerClosable("dbc-inspector", "DBC Inspector", panel, restore => {
        sectionChanges.disconnect();
        current = null;
        overviewChannel = null;
        database.replaceChildren();
        extra.replaceChildren();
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
        const { value, raw, min, max } = current.read(index);
        const unit = s.unit ? " " + s.unit : "";
        const active = raw != null ? enumRows.get(raw) : undefined;
        if (highlighted !== active) {
            highlighted?.classList.remove("current");
            active?.classList.add("current");
            highlighted = active;
        }
        const readings = find(".di-capture").querySelectorAll("dd");
        const values = [
            value == null ? "—" : String(value) + unit + (active ? " · " + active.textContent : ""),
            // The decoder rounds float raw values to integers. Recover the
            // unscaled value from the physical reading instead.
            s.float_bits ? (value != null && s.factor ? String((value - s.offset) / s.factor) : "—") : String(raw ?? "—"),
            min == null || max == null ? "—" : min + " – " + max + unit,
        ];
        readings.forEach((el, i) => { if (el.textContent !== values[i]) el.textContent = values[i]; });
    }

    const grid = find(".di-grid");
    function revealSelection() {
        const active = grid.querySelector<HTMLElement>('[aria-pressed="true"]');
        if (active) grid.scrollTop = active.offsetTop - grid.clientHeight / 2;
    }
    // Docking or detaching can change row height and reset the scroll position.
    new ResizeObserver(revealSelection).observe(grid);

    function layout() {
        if (!current) return;
        const { signals, dlc } = current.message;
        const selected = Number(selection.value);
        const bits = payloadBits(signals, mux.hidden ? undefined : Number(mux.value));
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
            button.onclick = () => {
                select(next, false);
                selection.focus({ preventScroll: true });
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
        for (let byte = start; byte < Math.min(start + BYTES_PER_PAGE, dlc); byte++) {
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
        enumRows = new Map();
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
            if (s.mux_value != null) {
                field(list, "Active when", switchName + " = " + s.mux_value);
                mux.value = String(s.mux_value);
            }
            if (jump) page.value = String(Math.floor(s.start_bit / (8 * BYTES_PER_PAGE)) * BYTES_PER_PAGE);
            for (const entry of s.enum_values ?? []) {
                enumRows.set(entry.value, field(enums, String(entry.value), entry.description));
            }
        } else {
            field(list, "Identifier", msg.is_extended ? "Extended (29-bit)" : "Standard (11-bit)");
            if (msg.frame_format) field(list, "Format", { classical: "Classical CAN", fd: "CAN FD", j1939: "J1939" }[msg.frame_format]);
            field(list, "Payload", msg.dlc + " bytes");
            if (msg.cycle_time_ms) field(list, "Cycle time", msg.cycle_time_ms + " ms");
            field(list, "Transmitter", msg.transmitter || "—");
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
    mux.onchange = () => {
        const s = current?.message.signals[Number(selection.value)];
        if (s?.mux_value != null) select(-1);
        else layout();
    };

    function overview(dbc: ParsedDbc, handle: number, channel: string, trigger: HTMLElement) {
        current = null;
        overviewChannel = { handle, revision: dbc.revision };
        opener = trigger;
        extra.replaceChildren();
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
        database.replaceChildren();
        database.hidden = true;
        body.hidden = false;
        current = info;
        opener = trigger;
        const msg = info.message;
        const signals = msg.signals;
        find(".di-source").textContent = info.source;
        find(".di-capture h3").textContent = info.frame ? "Selected frame" : "Latest sample";
        const readings = find(".di-capture dl");
        readings.replaceChildren();
        for (const name of ["Value", "Raw", "Observed range"]) field(readings, name, "");
        selection.replaceChildren(new Option(msg.name + " · Message", "-1"));
        signals.forEach((s, i) => selection.add(new Option(s.name, String(i))));
        const switchIndex = signals.findIndex(s => s.multiplexor && s.mux_value == null);
        switchName = signals[switchIndex]?.name ?? "Switch";
        const groups = new Set(signals.flatMap(s => s.mux_value == null ? [] : [s.mux_value]));
        mux.replaceChildren();
        for (const group of [...groups].sort((a, b) => a - b)) mux.add(new Option(switchName + " = " + group, String(group)));
        const activeGroup = switchIndex >= 0 ? info.read(switchIndex).raw : null;
        if (activeGroup != null && groups.has(activeGroup)) mux.value = String(activeGroup);
        mux.hidden = !groups.size;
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
    function checkSidebar(handle: number | null, revision?: number) {
        const sidebar = overviewChannel ?? (current?.frame ? null : current);
        if (sidebar && (sidebar.handle !== handle || sidebar.revision !== revision)) close(false);
    }
    return { open, overview, close, refresh, checkSidebar, get frame() { return current?.frame; } };
}
