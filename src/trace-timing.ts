import { invoke } from "@tauri-apps/api/core";
import { reserveReadingWidth } from "./reading-width";
import "./trace-timing.css";

type Gap = { us: number; sequences: [number, number] };
export type TimingGroup = {
    channel: number; can_id: number; is_extended: boolean; format: "classical" | "fd"; direction: "rx" | "tx";
};
type Reading = TimingGroup & {
    frames: number; intervals: number; expected_ms: number | null;
    min: Gap | null; max: Gap | null; last_us: number | null;
    mean_us: number; jitter_us: number | null; hz: number | null;
    histogram: { start_us: number; width_us: number; counts: number[] };
};
type Snapshot = { rows: Reading[]; limited: boolean };
type Column = { label: string; value: (row: Reading) => string | number | null; title?: string };
const pageSize = 50;
const ms = (us: number | undefined | null) => us == null ? null : us / 1000;
const key = (r: Reading) => [r.channel, r.can_id, r.is_extended, r.format, r.direction].join("/");
const display = (value: string | number | null) =>
    value == null ? "—" : typeof value === "number" ? String(Number(value.toFixed(3))) : value;

export function setupTraceTiming(channelName: (channel: number) => string, fmtId: (id: number, extended: boolean) => string,
    openGap: (heading: string, group: TimingGroup, sequences: [number, number]) => void, clearing: () => boolean) {
    // Keep references to the same controls when Statistics moves between windows.
    const panel = document.getElementById("trace-timing")!;
    const find = (id: string) => panel.querySelector<HTMLElement>("#timing-" + id)!;
    const table = panel.querySelector("table")!;
    const body = table.tBodies[0];
    const head = table.tHead!.rows[0];
    const prev = find("prev") as HTMLButtonElement;
    const next = find("next") as HTMLButtonElement;
    const shortest = find("min") as HTMLButtonElement;
    const longest = find("max") as HTMLButtonElement;
    const histogram = find("histogram");
    const id = (r: Reading) => fmtId(r.can_id, r.is_extended);
    const format = (r: Reading) => r.format === "fd" ? "FD" : "CAN";
    const columns: Column[] = [
        { label: "Channel", value: r => channelName(r.channel) },
        { label: "CAN ID", value: r => r.can_id, title: "Three hex digits for standard IDs, eight for extended IDs" },
        { label: "Format", value: format },
        { label: "Dir", value: r => r.direction.toUpperCase(), title: "Frame direction" },
        { label: "Frames", value: r => r.frames },
        { label: "Intervals", value: r => r.intervals },
        { label: "DBC (ms)", value: r => r.expected_ms, title: "Expected period from GenMsgCycleTime" },
        { label: "Last (ms)", value: r => ms(r.last_us) },
        { label: "Min (ms)", value: r => ms(r.min?.us) },
        { label: "Mean (ms)", value: r => r.intervals ? ms(r.mean_us) : null },
        { label: "Max (ms)", value: r => ms(r.max?.us) },
        { label: "Jitter (ms)", value: r => ms(r.jitter_us), title: "Population standard deviation of intervals" },
        { label: "Hz", value: r => r.hz, title: "Frequency from the mean interval. Unavailable for a zero mean." },
    ];
    let snapshot: Snapshot = { rows: [], limited: false };
    let sampled = false;
    let selected: Reading | undefined;
    let sort = 1, order = 1, page = 0;
    let visible = false, paused = false, generation = 0;
    let loading = false;

    function select(row?: Reading) {
        selected = row;
        find("detail").hidden = !row;
        if (!row) return;
        for (const tr of Array.from(body.rows)) {
            const active = tr.dataset.key === key(row);
            tr.classList.toggle("selected", active);
            tr.querySelector("button")!.setAttribute("aria-pressed", String(active));
        }
        const label = [channelName(row.channel), id(row), format(row), row.direction.toUpperCase()].join(" · ");
        find("label").textContent = label + " · " + row.intervals + " intervals (ms)";
        shortest.disabled = longest.disabled = !row.intervals;
        const { start_us, width_us, counts } = row.histogram;
        const peak = Math.max(...counts);
        if (!peak) {
            histogram.textContent = "At least two frames on the same clock are needed.";
            return;
        }
        const bins = [];
        for (const [i, count] of counts.entries()) {
            if (i && !counts.slice(i).some(Boolean)) break;
            const start = start_us + i * width_us;
            const bin = panel.ownerDocument.createElement("div");
            const bar = panel.ownerDocument.createElement("span");
            const low = display(ms(start)), high = display(ms(start + width_us));
            bar.style.setProperty("--fraction", String(count / peak));
            bin.append(String(count), bar, low + "–<" + high);
            bin.title = count + " intervals from " + low + " ms up to but excluding " + high + " ms";
            bins.push(bin);
        }
        histogram.replaceChildren(...bins);
    }

    function render(reason: "refresh" | "sort" | "page" = "refresh") {
        const active = body.ownerDocument.activeElement;
        const focusedRow = active?.closest<HTMLTableRowElement>("tr");
        const focusedKey = focusedRow && body.contains(focusedRow) ? focusedRow.dataset.key : undefined;
        const { rows, limited } = snapshot;
        const value = columns[sort].value;
        rows.sort((a, b) => {
            const left = value(a), right = value(b);
            if (left === right) return key(a).localeCompare(key(b));
            if (left == null || right == null) return left == null ? 1 : -1;
            return order * (typeof left === "number" ? left - Number(right) : left.localeCompare(String(right)));
        });
        const selectedKey = selected && key(selected);
        const index = selectedKey ? rows.findIndex(r => key(r) === selectedKey) : -1;
        const focusedIndex = focusedKey ? rows.findIndex(r => key(r) === focusedKey) : -1;
        const anchor = focusedIndex >= 0 ? focusedIndex : index;
        // Live sorting can move a focused or selected group to another page.
        if (reason === "sort") page = 0;
        else if (reason === "refresh" && anchor >= 0) page = Math.floor(anchor / pageSize);
        else page = Math.min(page, Math.max(0, Math.ceil(rows.length / pageSize) - 1));
        const first = page * pageSize;
        const slice = rows.slice(first, first + pageSize);
        find("pages").hidden = rows.length <= pageSize;
        find("page").textContent = (first + 1) + "–" + (first + slice.length) + " of " + rows.length;
        prev.disabled = page === 0;
        next.disabled = first + pageSize >= rows.length;
        find("status").textContent = limited ? "Partial results · 4,096 groups per channel" : rows.length ? "" : "No data frames";
        while (body.rows.length > slice.length) body.deleteRow(-1);
        slice.forEach((row, i) => {
            const tr = body.rows[i] ?? body.insertRow();
            tr.dataset.key = key(row);
            columns.forEach((column, j) => {
                const cell = tr.cells[j] ?? tr.insertCell();
                if (j === 1) {
                    const button = cell.querySelector("button") ?? cell.appendChild(panel.ownerDocument.createElement("button"));
                    button.type = "button";
                    button.title = "Inspect the interval histogram and gap sources";
                    button.textContent = id(row);
                } else {
                    const text = display(column.value(row));
                    if (j >= 4) reserveReadingWidth(head.cells[j], 8, text);
                    cell.textContent = text;
                }
            });
            tr.onclick = () => select(row);
        });
        select(slice[index - first] ?? slice[focusedIndex - first] ?? slice[0]);
        if (focusedKey) {
            // Rows are reused by position. Restore focus by group before the
            // next keyboard action can target the new occupant of that row.
            const button = body.rows[focusedIndex - first]?.querySelector("button") ?? head.cells[sort].querySelector("button")!;
            if (button !== active) button.focus();
        }
    }

    columns.forEach((column, i) => {
        const th = document.createElement("th");
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = column.label;
        button.title = column.title ?? "Sort by " + column.label;
        button.onclick = () => {
            head.cells[sort].removeAttribute("aria-sort");
            order = sort === i ? -order : 1;
            sort = i;
            th.setAttribute("aria-sort", order === 1 ? "ascending" : "descending");
            find("scroll").scrollTop = 0;
            render("sort");
        };
        if (i === sort) th.setAttribute("aria-sort", "ascending");
        th.append(button);
        head.append(th);
    });
    const resetWidths = () => Array.from(head.cells).slice(4).forEach(header => reserveReadingWidth(header, 8));
    resetWidths();
    function changePage(delta: number) {
        page += delta;
        selected = undefined;
        find("scroll").scrollTop = 0;
        render("page");
    }
    prev.onclick = () => changePage(-1);
    next.onclick = () => changePage(1);

    function showGap(which: "min" | "max") {
        const gap = selected?.[which];
        if (!selected || !gap) return;
        const heading = (which === "max" ? "Longest gap" : "Shortest gap") + " · " + display(ms(gap.us)) + " ms";
        openGap(heading, selected, gap.sequences);
    }
    shortest.onclick = () => showGap("min");
    longest.onclick = () => showGap("max");

    async function refresh() {
        if (loading || clearing()) return;
        const request = generation;
        loading = true;
        try {
            const result = await invoke<Snapshot>("trace_timing");
            if (request !== generation) return;
            snapshot = result;
            sampled = true;
            if (visible) render();
        } catch (error) {
            if (request === generation) find("status").textContent = "Timing unavailable · " + String(error);
        } finally {
            if (request === generation) loading = false;
        }
    }
    setInterval(() => {
        if (visible && !paused) void refresh();
    }, 1000);
    return {
        setVisible(value: boolean) {
            if (visible === value) return;
            visible = value;
            if (!visible) return;
            render();
            if (!paused) void refresh();
        },
        reset() {
            generation++;
            loading = false;
            snapshot = { rows: [], limited: false };
            sampled = false;
            resetWidths();
            selected = undefined;
            page = 0;
            render();
        },
        setPaused(value: boolean) {
            generation++;
            loading = false;
            paused = value;
            // Freeze what the user sees, or take a snapshot to show when they open Timing.
            if (paused && visible && sampled) return;
            if (paused || visible) void refresh();
        },
    };
}
