import { setupTraceTiming } from "./trace-timing";
import { reserveReadingWidth } from "./reading-width";
import "./statistics.css";

export interface BusStats {
    channel_handle: number;
    rx_fps: number;
    tx_fps: number;
    rx_bytes_per_sec: number;
    tx_bytes_per_sec: number;
    bus_load: number | null;
    error_frames: number;
    status?: {
        bus_state?: "active" | "warning" | "passive" | "busoff" | null;
        tx_err?: number | null;
        rx_err?: number | null;
        overrun?: number | null;
    } | null;
}

export const unknownLoad = "Bus load unavailable because the bitrate is unknown";
export const busStateLabels = {
    active: "Error active",
    warning: "Error warning",
    passive: "Error passive",
    busoff: "Bus off",
};
const reading = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

function channelTable(id: string) {
    const panel = document.getElementById(id)!;
    const status = panel.querySelector<HTMLElement>('[role="status"]')!;
    // Both tables start with the channel name and a load or state indicator.
    const headers = Array.from(panel.querySelectorAll<HTMLElement>("thead th[scope=col]")).slice(2);
    const resetWidths = () => headers.forEach(header => reserveReadingWidth(header, 10));
    resetWidths();
    return {
        panel, headers, resetWidths,
        rows: panel.querySelector("tbody")!,
        setStatus(message: string) {
            // Avoid announcing the same live-region message on every poll.
            if (status.textContent !== message) status.textContent = message;
        },
    };
}

function busReadings(cell: HTMLTableCellElement, s: BusStats) {
    cell.textContent = s.bus_load == null ? "—" : s.bus_load.toFixed(1) + "%";
    cell.title = s.bus_load == null ? unknownLoad : "Estimated bus load";
    cell.style.setProperty("--load", s.bus_load == null ? "" : s.bus_load + "%");
    return [s.rx_bytes_per_sec, s.tx_bytes_per_sec, s.rx_bytes_per_sec + s.tx_bytes_per_sec,
        s.rx_fps, s.tx_fps, s.rx_fps + s.tx_fps];
}

function errorReadings(cell: HTMLTableCellElement, s: BusStats) {
    const state = s.status?.bus_state;
    const label = state ? busStateLabels[state] : "—";
    if (cell.textContent !== label) {
        const dot = cell.ownerDocument.createElement("span");
        dot.className = `bus-state ${state ?? "unknown"}`;
        dot.setAttribute("aria-hidden", "true");
        cell.replaceChildren(dot, label);
    }
    return [s.error_frames, s.status?.rx_err, s.status?.tx_err, s.status?.overrun];
}

export function setupStatistics(...args: Parameters<typeof setupTraceTiming>) {
    const timing = setupTraceTiming(...args);
    const [channelName] = args;
    const timingPanel = document.getElementById("trace-timing")!;
    const bus = channelTable("statistics-bus");
    const errors = channelTable("statistics-errors");
    const scope = document.getElementById("statistics-scope")!;
    const timingScope = scope.textContent;
    let visible = false, running = false, paused = false;
    // The footer owns the only poll. Its latest sample can advance during a view pause.
    let latest: BusStats[] | null = null;
    let displayed: BusStats[] | null = null;

    function renderChannels() {
        if (!visible || !timingPanel.hidden) return;
        const showErrors = !errors.panel.hidden;
        const { rows, setStatus, headers } = showErrors ? errors : bus;
        const samples = displayed ?? [];
        scope.textContent = !running ? (samples.length ? "Stopped · Last sample" : "Stopped")
            : paused ? "View paused" : "Live · Updated every second";
        while (rows.rows.length > samples.length) rows.deleteRow(-1);
        if (!samples.length) {
            setStatus(!running ? `Start capture to see ${showErrors ? "error" : "bus"} statistics.`
                : paused ? "Resume the view to receive new samples."
                : displayed ? "No open CAN channels." : "Waiting for the first sample…");
            return;
        }
        let missing = false;
        samples.forEach((s, i) => {
            const row = rows.rows[i] ?? rows.insertRow();
            if (!row.cells.length) {
                const heading = rows.ownerDocument.createElement("th");
                heading.scope = "row";
                row.append(heading);
                for (let j = 0; j < headers.length + 1; j++) row.insertCell();
            }
            row.cells[0].textContent = channelName(s.channel_handle);
            const values = showErrors ? errorReadings(row.cells[1], s) : busReadings(row.cells[1], s);
            if (showErrors ? s.status?.bus_state == null : s.bus_load == null) missing = true;
            values.forEach((value, j) => {
                if (value == null) missing = true;
                const text = value == null ? "—" : reading.format(value);
                reserveReadingWidth(headers[j], 10, text);
                row.cells[j + 2].textContent = text;
            });
        });
        setStatus(!missing ? "" : showErrors
            ? "—  The channel has not reported this reading."
            : "—  Bus load requires a known bitrate.");
    }

    const views = [timingPanel, bus.panel, errors.panel].map(panel => ({
        panel, button: document.getElementById(panel.getAttribute("aria-labelledby")!)!,
    }));
    for (const view of views) view.button.onclick = () => {
        for (const { panel, button } of views) {
            const selected = panel === view.panel;
            panel.hidden = !selected;
            button.classList.toggle("active", selected);
            button.setAttribute("aria-pressed", String(selected));
        }
        timing.setVisible(visible && !timingPanel.hidden);
        if (!timingPanel.hidden) scope.textContent = timingScope;
        else renderChannels();
    };

    return {
        resetTiming: timing.reset,
        setVisible(value: boolean) {
            visible = value;
            timing.setVisible(visible && !timingPanel.hidden);
            renderChannels();
        },
        setPaused(value: boolean) {
            paused = value;
            timing.setPaused(value);
            if (!paused) displayed = latest;
            renderChannels();
        },
        setRunning(value: boolean) {
            running = value;
            if (running) {
                latest = displayed = null;
                bus.resetWidths();
                errors.resetWidths();
            }
            renderChannels();
        },
        updateBus(sample: BusStats[]) {
            latest = sample;
            if (!paused) {
                displayed = sample;
                renderChannels();
            }
        },
        channelsChanged(channels: ReadonlyMap<number, { open: boolean }>) {
            const keep = (s: BusStats) => running ? !!channels.get(s.channel_handle)?.open : channels.has(s.channel_handle);
            latest = latest?.filter(keep) ?? null;
            if (!paused) displayed = latest;
            renderChannels();
        },
    };
}
