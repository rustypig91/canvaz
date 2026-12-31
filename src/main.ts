import { invoke } from "@tauri-apps/api/core";
import { rawReading, setupInspector } from "./dbc-inspector";
import { muxActive, muxDescription, type MuxCondition } from "./multiplex";
import { listen } from "@tauri-apps/api/event";
import { open as dialogOpen, save as dialogSave } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
    applyUdsSettings, clearTraceSourceFrames, getUdsSettings, resetDiagnostics, restoreUdsTargets, setupDiagnostics, showTraceSourceFrames,
    setUdsAllFrames, udsAllFrames, udsFrameType, udsHistoryFilter, updateUdsCaptureState, type SourceFrame, type UdsSettings,
} from "./uds";
import { udsFrameTooltip, udsFrameTypes } from "./uds-format";
import { setupJ1939 } from "./j1939";
import { ResponseRules, type ResponseRule, type ResponseFrame } from "./response-rules";
import { busStateLabels, setupStatistics, unknownLoad, type BusStats } from "./statistics";
import type { TimingGroup } from "./trace-timing";
import { reserveReadingWidth } from "./reading-width";
import { setupPlotDivider } from "./plot-layout";
import { applyIsoTpSettings, disarmIsoTpSchedules, getIsoTpPeriodicSummaries, getIsoTpQuickSend, getIsoTpSettings, pauseIsoTpChannel, resumeIsoTpChannel, remapIsoTpChannel, setupIsoTp, type IsoTpQuickSendEntry, type IsoTpSettings } from "./isotp";
import { applyDetachedTheme, setupTabs, viewDocument, viewElement, viewElements, viewQuery } from "./tabs";
import {
    Chart,
    LineController,
    LineElement,
    PointElement,
    LinearScale,
    Legend,
    Title,
    Tooltip,
    Filler,
    Interaction,
    type ChartDataset,
    type InteractionItem,
    type InteractionModeFunction,
    type Plugin,
} from "chart.js";
import ZoomPlugin from "chartjs-plugin-zoom";

Chart.register(LineController, LineElement, PointElement, LinearScale, Legend, Title, Tooltip, Filler, ZoomPlugin);

// ── Types ─────────────────────────────────────────────────────────────────────

export interface DbcSignal {
    receivers?: string[];
    name: string;
    message_id: number;
    message_name: string;
    start_bit: number;
    length: number;
    little_endian: boolean;
    signed: boolean;
    factor: number;
    offset: number;
    min: number;
    max: number;
    unit: string;
    enum_values?: SignalEnumValue[];
    // True for a multiplexor switch signal (M in the DBC).
    multiplexor?: boolean;
    mux?: MuxCondition[];
    // IEEE float width from SIG_VALTYPE_ (32 or 64); absent = integer signal.
    // Float signals have no integer raw value — no quantization applies.
    float_bits?: number | null;
    // GenSigStartValue attribute, already converted to a physical value by the
    // backend; used as the default value for new sim entries.
    start_value?: number | null;
    // CM_ SG_ comment from the DBC.
    comment?: string | null;
}

interface SignalEnumValue {
    value: number;
    exact_value?: string;
    description: string;
}

type FrameFormat = "classical" | "fd";
type TraceTransport = "j1939" | "isotp";
const FD_LENGTHS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64];
type DbcFrameFormat = FrameFormat | "j1939";

export interface DbcMessage {
    key?: number;
    id: number;
    name: string;
    dlc: number;
    frame_format?: DbcFrameFormat;
    // 29-bit (extended) frame format, from bit 31 of the DBC's raw id. The
    // backend uses it when encoding sends; kept here for display parity.
    is_extended?: boolean;
    signals: DbcSignal[];
    transmitter?: string | null;
    additional_transmitters?: string[];
    // GenMsgCycleTime attribute; absent when the DBC declares none (or 0 = not
    // cyclic). Prefills the period of new sim entries.
    cycle_time_ms?: number | null;
    // CM_ BO_ comment from the DBC.
    comment?: string | null;
}

export interface ParsedDbc {
    metadata?: import("./dbc-metadata").DbcMetadata;
    path: string;
    revision: number;
    // Keyed by CAN id (matches the Rust HashMap serialization).
    messages: Record<number, DbcMessage>;
    // All BU_ nodes declared in the DBC, including ones with no messages.
    nodes: string[];
}

// Per-frame decoded signal carried for trace display (value + raw from Rust).
interface FrameSignal {
    name: string;
    value: number | null;
    raw: number;
    unit: string;
}

interface FrameInfo {
    sequence: number;
    timestamp_sub_ms_us?: number;
    format?: FrameFormat;
    brs?: boolean;
    esi?: boolean;
    dbc_message_id?: number | null;
    dbc_revision?: number;
    channel_handle: number;
    can_id: number;
    is_extended: boolean;
    dlc: number;
    data: number[];
    timestamp_ms: number;
    cycle_time_ms: number | null;
    direction: "rx" | "tx" | "err";
    message_name: string | null;
    j1939?: J1939Info | null;
    reassembled?: TraceTransport;
    // Bus error frame description; set only on error rows (direction "err").
    error?: string | null;
    signals: FrameSignal[];
}

interface CanFrameEvent {
    // Number of frames represented after the bounded startup queue overflows.
    startupCount?: number;
    sequence: number;
    timestamp_sub_ms_us?: number;
    sample_timestamp_ms?: number;
    sample_sub_ms_us?: number;
    format?: FrameFormat;
    brs?: boolean;
    esi?: boolean;
    dbc_message_id?: number | null;
    dbc_revision?: number;
    channel_handle: number;
    open_attempt?: number;
    can_id: number;
    is_extended: boolean;
    dlc: number;
    data: number[];
    timestamp_ms: number;
    cycle_time_ms: number | null;
    direction: "rx" | "tx" | "err";
    // J1939 breakdown of the identifier; only present on J1939 channels.
    j1939?: J1939Info | null;
    reassembled?: TraceTransport;
    // Bus error frame description; set only on error rows (direction "err").
    error?: string | null;
    // Decoded signals as interleaved [value, raw, value, raw, …] pairs in DBC
    // message signal order. Names/units/message name are derived from the DBC by
    // position — no strings on the per-frame wire (they dominated GC churn).
    // Signals of inactive multiplexer groups arrive as null pairs (NaN in Rust,
    // serialized to null) so positions stay aligned with the DBC signal list.
    signals: (number | null)[];
}

interface J1939Info { pgn: number; priority: number; sa: number; da: number; }

interface PlotSignalEntry {
    signal_name: string; channel: string; message_id?: number; message_is_extended?: boolean; legacy_dbc_key?: boolean;
}
interface PlotPaneConfig {
    signals: PlotSignalEntry[]; interpolation?: string; show_points?: boolean;
    // Manual Y-axis lock; both set = locked, absent = auto-scale.
    y_min?: number | null; y_max?: number | null;
}
interface ChannelCapabilities { fd: boolean | null; external_timing: boolean; fd_limitation?: string | null; }
interface ChannelInfo { backend: string; name: string; capabilities?: ChannelCapabilities | null; }
// create_channel result: the backend is where the name was actually found —
// the backend searches all of them, so it can differ from the hint we sent.
interface CreatedChannel { handle: number; backend: string; available: boolean; capabilities?: ChannelCapabilities | null; }
// `display_name` is the user-chosen operating name (shown in the UI, trace and
// CSV exports); `name` stays the hardware identity used for lookup.
interface PhaseTiming { sample_point?: number; sjw?: number; }
interface BitTiming { bitrate: number; brp: number; tseg1: number; tseg2: number; sjw: number; }
interface CalculatedTiming { clock_hz: number; nominal: BitTiming; data: BitTiming | null; }
interface ChannelTiming { nominal?: PhaseTiming; data?: PhaseTiming; calculated?: CalculatedTiming; }
interface ChannelConfig { name: string; display_name?: string | null; enabled?: boolean; backend: string; dbc_path: string | null; bitrate: number | null; mode?: FrameFormat; data_bitrate?: number | null; timing?: ChannelTiming; protocol: string | null; listen_only: boolean; }
// Everything the app tracks about one channel, keyed by its u32 handle in `channels`.
interface Channel {
    toggling?: boolean;
    opening?: { failed: boolean; stopping?: boolean; attempt: number; frames: CanFrameEvent[]; finished: Promise<void> };
    openAttempt?: number;
    firstOpenAttempt?: number;
    info: ChannelInfo;       // backend + hardware name (immutable identity)
    config: ChannelConfig;   // user settings: DBC path + bitrate
    dbc: ParsedDbc | null;   // DBC tree, parsed by open_channel; null until opened
    captureDbcs?: Map<number, ParsedDbc>; // Definitions used by retained capture frames.
    openedInCapture?: boolean;
    available: boolean;      // interface detected during the last hardware scan
    open: boolean;           // hardware currently open?
    error?: string | null;   // last fatal channel error; cleared on successful open
}

// Backend "channel-error" event: fatal means the RX loop died and the channel
// no longer receives; non-fatal is a TX send failure on a live channel.
interface ChannelErrorEvent { channel_handle: number; open_attempt?: number; error: string; fatal: boolean; }
// One simulated message instance; the same message can appear multiple times.
interface SimMessageConfig {
    entry_id?: string;
    name?: string;
    format?: FrameFormat | null;
    brs?: boolean;
    channel: string; message_id: number; message_is_extended?: boolean; period_ms: number; running?: boolean;
    legacy_dbc_key?: boolean;
    signals: { name: string; value: number; generator?: SimGen | null }[];
}

interface SimRawFrameConfig {
    entry_id?: string;
    name?: string;
    format?: FrameFormat | null;
    brs?: boolean;
    channel: string; can_id: number; is_extended: boolean;
    dlc: number; data: number[]; period_ms: number; running?: boolean;
}

interface TraceFiltersConfig {
    channels?: string[] | null;
    can_ids?: number[] | null;
    can_id_mask?: [number, number] | null;
    msg_names?: string[] | null;
    dir?: string[] | null;
    formats?: string[] | null;
    uds_types?: string[] | null;
    uds_all_frames?: boolean;
    // J1939 column filters; -1 stands for frames without J1939 info.
    pgns?: number[] | null;
    prios?: number[] | null;
    sas?: number[] | null;
    das?: number[] | null;
    broadcast?: boolean | null;
    dlc_min?: number | null;
    dlc_max?: number | null;
    cycle_min?: number | null;
    cycle_max?: number | null;
    // Length doubles as the "bytes to check" count of the data filter.
    data?: (number | null)[];
    data_format?: string;
    max_rows?: number | null;
}

// Column widths are deliberately not persisted: every session starts at the
// default widths and resizes last only until the app is reloaded.
interface TraceColumnsConfig {
    order?: string[];
    hidden?: string[];
}

interface Project {
    version: number;
    channels: ChannelConfig[];
    plot_panes: PlotPaneConfig[];
    simulate_messages?: SimMessageConfig[];
    simulate_raw_frames?: SimRawFrameConfig[];
    response_rules?: ResponseRule[];
    trace_filters?: TraceFiltersConfig;
    trace_columns?: TraceColumnsConfig;
    window_size_sec?: number;
    uds?: UdsSettings;
    simulate_isotp_frames?: IsoTpSettings[];
}

// ── Plot pane state ───────────────────────────────────────────────────────────

const PLOT_COLOR_PROPERTIES = Array.from({ length: 8 }, (_, index) => `--plot-series-${index + 1}`);
let plotColors: ReturnType<typeof readPlotColors>;

function readPlotColors() {
    // Canvas needs resolved colors. Cache them when the theme changes so
    // live chart redraws don't query the DOM for every tick and data point.
    const rootStyle = getComputedStyle(document.documentElement);
    const color = (property: string) => rootStyle.getPropertyValue(property).trim();
    return {
        series: PLOT_COLOR_PROPERTIES.map(color),
        ticks: color("--text-muted"),
        grid: color("--plot-grid"),
        border: color("--plot-border"),
        tooltipBackground: color("--plot-tooltip-bg"),
        tooltipText: color("--plot-tooltip-text"),
        cursorA: color("--cursor-a"),
        cursorB: color("--cursor-b"),
        cursorLabel: color("--cursor-label"),
    };
}

function plotScaleStyle() {
    return {
        border: { color: plotColors.border },
        grid: { color: () => plotColors.grid },
        ticks: { color: () => plotColors.ticks },
    };
}

function plotDatasetColors(colorIndex: number) {
    // Static colors let Chart.js share options across all points in a series.
    const color = plotColors.series[colorIndex];
    return { borderColor: color, pointBackgroundColor: color };
}

function updatePlotTheme(chart: Chart, colorIndices: readonly number[]) {
    chart.data.datasets.forEach((dataset, index) => {
        Object.assign(dataset, plotDatasetColors(colorIndices[index]));
    });
    for (const axis of ["x", "y"]) {
        const scale = chart.options.scales?.[axis];
        if (scale && "border" in scale && scale.border) scale.border.color = plotColors.border;
    }
    // Both chart types disable animations. The default update mode also
    // refreshes Chart.js's shared point options after the color change.
    chart.update();
}

interface SignalSample {
    sequence: number;
    timestamp_ms: number;
    timestamp_sub_ms_us?: number;
    value: number | null;
}

interface PlotPoint {
    sequence: number;
    x: number;
    y: number | null;
    interpolated?: true;
}

interface PlotSamples {
    data: PlotPoint[];
}

interface PlotSeries extends PlotSamples {
    signalName: string;
    messageName: string;
    messageId: number;
    dbcRevision?: number;
    followsChannelDbc: boolean; // Trace plots stay with their frame's DBC until a fresh capture.
    unit: string;
    colorIndex: number;
    channel: number;
    lastValue: number | null;
    // Copy of `data` taken at pause time and shown while paused; null = not frozen.
    // A copy (not an index) so the live array keeps being pruned during long pauses.
    frozen: (PlotSamples & { unit: string; dbcRevision?: number }) | null;
}

interface PlotPane {
    id: string;
    el: HTMLElement;
    chart: Chart;
    series: Map<string, PlotSeries>;   // key: channel::signalName
    interpolation: 'none' | 'linear' | 'smooth';
    showPoints: boolean;
    hoveredDatasetIndex: number | null;
    zoomed: boolean;
    // Manual Y-axis lock; null = auto-scale. Persisted in the project.
    yLock: { min: number; max: number } | null;
    // Double-click undoes gestures without discarding a manually pinned range.
    yBeforeGesture?: PlotPane["yLock"];
    // All panes share one pair of timestamps for the current capture.
    cursors: { a: number; b: number } | null;
    readoutHtml: string;
    tooltipValueWidth?: number;
    tooltipTimeWidth?: number;
}

const plotPanes: PlotPane[] = [];
let paneCounter = 0;
let viewPaused = false;

// Continuous scroll loop — runs every animation frame while the app is live.
// Advances the X-axis window by wall time so the chart scrolls smoothly even
// when signals arrive infrequently. Also redraws any panes with new data.
let scrollRafId: number | null = null;

// s.data[0] is the left-edge anchor (interpolated at cutoffX in pruneOldData).
// cutoffX is computed at prune time, which is slightly behind xScale.min at render
// time, so Chart.js auto-scaling excludes it from Y range. We extend the Y axis
// via suggestedMin/suggestedMax so the anchor's Y value is always visible.
function applyYRange(pane: PlotPane) {
    if (pane.yLock) return; // manual range pinned via options.scales.y.min/max
    let yMin = Infinity, yMax = -Infinity;
    for (const s of pane.series.values()) {
        const arr = seriesViewData(s);
        if (arr.length === 0) continue;
        const y = arr[0].y;
        if (y === null) continue;
        if (y < yMin) yMin = y;
        if (y > yMax) yMax = y;
    }
    const yScale = (pane.chart.options.scales as any)["y"];
    if (isFinite(yMin)) yScale.suggestedMin = yMin;
    else delete yScale.suggestedMin;
    if (isFinite(yMax)) yScale.suggestedMax = yMax;
    else delete yScale.suggestedMax;
}

function startScrollLoop() {
    if (scrollRafId !== null) return;
    function tick() {
        if (!appRunning || viewPaused || !plotTabActive) { scrollRafId = null; return; }
        const now = (Date.now() - appStartTime) / 1000;
        for (const pane of plotPanes) {
            if (!pane.zoomed) {
                const xScale = (pane.chart.options.scales as any)["x"];
                xScale.min = Math.max(0, now - windowSizeSec);
                xScale.max = Math.max(windowSizeSec, now);
            }
            applyYRange(pane);
            pane.chart.update();
        }
        scrollRafId = viewDocument("plot").defaultView!.requestAnimationFrame(tick);
    }
    scrollRafId = viewDocument("plot").defaultView!.requestAnimationFrame(tick);
}

// markPaneDirty: used for one-shot updates when the scroll loop is not running
// (app stopped, paused interactive edits). When the loop is active it handles
// all redraws, so this is a no-op in that case.
const dirtyPanes = new Set<PlotPane>();
let plotRedrawRaf: number | null = null;
function markPaneDirty(pane: PlotPane, force = false) {
    if (!force && viewPaused) return; // data ingestion is suppressed while paused; force=true for user-driven changes
    if (!plotTabActive) return; // don't render when plot tab is not visible
    if (appRunning && !viewPaused && scrollRafId !== null) return; // scroll loop redraws while live
    // Fallback: one-shot update used when the scroll loop is not running
    // (app stopped, or interactive edits while paused).
    dirtyPanes.add(pane);
    if (plotRedrawRaf === null) {
        plotRedrawRaf = viewDocument("plot").defaultView!.requestAnimationFrame(() => {
            plotRedrawRaf = null;
            for (const p of dirtyPanes) {
                dirtyPanes.delete(p);
                if (!p.zoomed && !viewPaused) {
                    const now = plotWindowEnd();
                    const xScale = (p.chart.options.scales as any)["x"];
                    xScale.min = Math.max(0, now - windowSizeSec);
                    xScale.max = Math.max(windowSizeSec, now);
                }
                applyYRange(p);
                p.chart.update();
            }
        });
    }
}

function cancelPlotZoomDrag() {
    // The zoom plugin registers its Escape handler in the main document.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
}

function onTabMoved(id: string, previousDocument: Document) {
    const previousWindow = previousDocument.defaultView;
    const nextDocument = viewDocument(id);
    if (nextDocument !== document) {
        setupViewInteractions(nextDocument);
        setupInterfaceZoomShortcuts(nextDocument);
        if (id === "plot") {
            nextDocument.addEventListener("keydown", event => {
                if (event.key === "Escape") cancelPlotZoomDrag();
            });
        }
        interfaceZoomQueue = interfaceZoomQueue.then(() => tabs.setDetachedZoom(interfaceZoomPercent / 100, id));
    }
    ctxMenu?.remove();
    ctxMenu = null;
    hideTooltip();
    if (id === "plot") {
        // A release in the new window must not complete a drag started in the old one.
        finishPlotPan?.();
        cancelPlotZoomDrag();
        if (scrollRafId !== null) previousWindow?.cancelAnimationFrame(scrollRafId);
        if (plotRedrawRaf !== null) previousWindow?.cancelAnimationFrame(plotRedrawRaf);
        scrollRafId = plotRedrawRaf = null;
    } else if (id === "simulate") {
        responses.restoreEditor();
    } else if (id === "trace") {
        cancelTraceColumnDrag?.();
        colDropIndicator?.remove();
        colDropIndicator = null;
        setupTraceFrameHover(viewElement("trace-tbody")!);
        if (traceAppendRaf !== null) previousWindow?.cancelAnimationFrame(traceAppendRaf);
        if (tracePlotRaf !== null) previousWindow?.cancelAnimationFrame(tracePlotRaf);
        traceAppendRaf = tracePlotRaf = null;
        if (tracePlots.size) startTracePlotLoop();
        if (traceMode === "append") queueAppendTraceRender();
    }
    const charts = id === "plot" ? plotPanes.map(pane => pane.chart)
        : id === "trace" ? Array.from(tracePlots.values(), plot => plot.chart) : [];
    for (const chart of charts) {
        // Chart.js observes the original document for removals. Rebind before
        // that observer can treat the move as removal of a live chart.
        chart.unbindEvents();
        chart.bindEvents();
        chart.update("none");
    }
}

let appRunning = false;
let startingCapture: Promise<void> | null = null;
const startupFrames: CanFrameEvent[] = [];
const startupEarlierFrames = new Map<string, CanFrameEvent>();
const startupSignalFrames = new Map<string, { min: CanFrameEvent; max: CanFrameEvent; latest: CanFrameEvent }>();
let startupFirstFrameSequence: number | null = null;
let startupPreviousChannels: Map<number, Channel> | null = null;
let firstCaptureFrameSequence = 0;
let traceCaptureId = 0;
let stoppingCapture: Promise<void> | null = null;
let nextChannelOpenAttempt = 0;
let appStartTime = Date.now();
let stoppedPlotWindowEnd = 0;
let demoMode = false;
let plotTabActive = false; // trace tab is the default active tab (see index.html)
let tabs: ReturnType<typeof setupTabs>;
let responses: ResponseRules;

function plotWindowEnd(): number {
    return appRunning ? (Date.now() - appStartTime) / 1000 : stoppedPlotWindowEnd;
}

function plotWindowRange() {
    const end = plotWindowEnd();
    return { min: Math.max(0, end - windowSizeSec), max: Math.max(windowSizeSec, end) };
}

// Saved entries restored after project channels and their DBCs are loaded.
let pendingPaneSignals: PlotSignalEntry[][] = [];
// Simulated message instances awaiting project restoration.
let pendingSimMessages: SimMessageConfig[] = [];

// Configurations that could not be registered (for example, duplicates).
// Missing hardware uses ordinary channels with available=false.
interface GhostChannel { config: ChannelConfig; error: string; }
let ghostChannels: GhostChannel[] = [];
let selectedGhost: GhostChannel | null = null;

let finishPlotPan: (() => void) | null = null;
const PLOT_DRAG_THRESHOLD = 3;

// X window shared by all panes just before zooming/panning began, so "reset
// zoom" can restore every pane to it. The zoom plugin only remembers the pane
// the user dragged on; the others get their range mirrored by direct option
// writes, which resetZoom() knows nothing about.
let preZoomX: { min: number; max: number } | null = null;


// ── Measurement cursors ───────────────────────────────────────────────────────
// Two vertical cursors (A amber, B blue) shared across panes, placed on the time
// axis so they stay glued to their samples while the view scrolls or zooms.
// Values and Δs are shown above the canvas. Lines are drawn by a chart
// plugin so they survive every Chart.js redraw.

const CURSOR_GRAB_PX = 6;
const CURSOR_HANDLE_HEIGHT = 13;

// The array a series currently renders from (frozen copy while paused).
function seriesViewData(s: PlotSeries): PlotPoint[] {
    return viewPaused && s.frozen ? s.frozen.data : s.data;
}

// Index of the nearest actual sample within the requested range, or -1.
function nearestSampleIdx(arr: PlotPoint[], x: number, min = -Infinity, max = Infinity): number {
    if (x < min || x > max) return -1;
    let lo = 0, hi = arr.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid].x < x) lo = mid + 1; else hi = mid;
    }
    // The line anchor from pruning isn't a measurement. Late frames can
    // arrive on either side of it, so skip it in both search directions.
    let before = lo - 1;
    while (arr[before]?.interpolated) before--;
    while (arr[lo]?.interpolated) lo++;
    if (before >= 0 && arr[before].x < min) before = -1;
    const useBefore = lo === arr.length || arr[lo].x > max ||
        (before >= 0 && x - arr[before].x < arr[lo].x - x);
    const index = useBefore ? before : lo;
    // Several frames can share a timestamp. A gap in one branch must not
    // mask a real sample at that same time, or bridge to a different time.
    if (arr[index]?.y === null) {
        const step = useBefore ? -1 : 1;
        for (let i = index + step; arr[i]?.x === arr[index].x; i += step) {
            if (!arr[i].interpolated && arr[i].y !== null) return i;
        }
    }
    return index;
}

declare module "chart.js" {
    interface InteractionModeMap {
        plotTime: InteractionModeFunction;
    }
    interface TooltipPositionerMap {
        plotPointer: TooltipPositionerMap["average"];
    }
}

// Keep the tooltip at the pointer while live samples move underneath it.
Tooltip.positioners.plotPointer = (items, position) => items.length ? position : false;

// Each CAN signal has its own sample clock. Search the displayed datasets
// independently so hover markers and tooltip rows also agree while paused.
Interaction.modes.plotTime = (chart, event) => {
    if (event.x === null) return [];
    const axis = chart.scales.x;
    const time = axis.getValueForPixel(event.x);
    if (time === undefined) return [];
    const items: InteractionItem[] = [];
    for (const meta of chart.getSortedVisibleDatasetMetas()) {
        const samples = chart.data.datasets[meta.index].data as PlotPoint[];
        // A slow signal may span the entire zoomed view between samples.
        // Only cursor handles need to snap inside the viewport.
        if (!samples.length || samples[0].x > axis.max || samples[samples.length - 1].x < axis.min) continue;
        const index = nearestSampleIdx(samples, time);
        const element = meta.data[index] as PointElement;
        if (element && !element.skip) items.push({ element, datasetIndex: meta.index, index });
    }
    return items;
};

// Nearest visible sample across all series, or null if none is in view.
function snapToNearestSample(pane: PlotPane, x: number): number | null {
    const { min, max } = pane.chart.scales.x;
    let best: number | null = null;
    let bestDist = Infinity;
    for (const s of pane.series.values()) {
        const arr = seriesViewData(s);
        const index = nearestSampleIdx(arr, x, min, max);
        if (index < 0 || arr[index].y === null) continue;
        const sx = arr[index].x;
        const d = Math.abs(sx - x);
        if (d < bestDist) { bestDist = d; best = sx; }
    }
    return best;
}

// Series value at the cursor, or null outside the retained range.
function seriesValueAt(s: PlotSeries, x: number, min = -Infinity, max = Infinity): number | null {
    const arr = seriesViewData(s);
    return arr[nearestSampleIdx(arr, x, min, max)]?.y ?? null;
}

// A multiplexed signal may be active for only one frame at a time. Chart.js
// has no line to stroke for those segments. Reuse its segment boundaries so
// ordinary lines keep shared point options and need no extra per-sample work.
const isolatedSamples: Plugin<"line"> = {
    id: "isolatedSamples",
    afterDatasetDraw({ ctx, data, chartArea }, { meta, index }) {
        const dataset = data.datasets[index];
        if (dataset.pointRadius !== 0 || !(meta.dataset instanceof LineElement)) return;
        ctx.save();
        ctx.fillStyle = meta.dataset.options.borderColor;
        ctx.beginPath();
        for (const { start, end } of meta.dataset.segments) {
            if (start !== end) continue;
            const point = meta.data[start] as PointElement;
            if (point.skip || point.active) continue;
            const { x, y } = point;
            if (x < chartArea.left || x > chartArea.right || y < chartArea.top || y > chartArea.bottom) continue;
            ctx.moveTo(x + 2, y);
            ctx.arc(x, y, 2, 0, 2 * Math.PI);
        }
        ctx.fill();
        ctx.restore();
    },
};

// Draws the cursor lines. Registered globally; charts that aren't plot panes
// (inline trace plots) fail the pane lookup and are left untouched.
const cursorPlugin = {
    id: "canvazCursors",
    afterDatasetsDraw(chart: Chart) {
        const pane = plotPanes.find(p => p.chart === chart);
        if (!pane?.cursors) return;
        updateCursorReadout(pane);
        const area = chart.chartArea;
        const xs = (chart.scales as any)["x"];
        if (!area || !xs) return;
        const ctx = chart.ctx;
        ctx.save();
        for (const [label, x, color] of [["A", pane.cursors.a, plotColors.cursorA], ["B", pane.cursors.b, plotColors.cursorB]] as const) {
            const px = xs.getPixelForValue(x);
            if (px < area.left || px > area.right) continue;
            ctx.strokeStyle = color;
            ctx.lineWidth = 1;
            ctx.setLineDash([4, 3]);
            ctx.beginPath();
            ctx.moveTo(px, area.top);
            ctx.lineTo(px, area.bottom);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.fillStyle = color;
            const handleTop = label === "A" ? area.top : area.bottom - CURSOR_HANDLE_HEIGHT;
            ctx.fillRect(px - 7, handleTop, 14, CURSOR_HANDLE_HEIGHT);
            ctx.fillStyle = plotColors.cursorLabel;
            ctx.font = "bold 9px sans-serif";
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(label, px, handleTop + CURSOR_HANDLE_HEIGHT / 2);
        }
        ctx.restore();
    },
};
Chart.register(cursorPlugin as any);

function setPaneCursors(pane: PlotPane, cursors: PlotPane["cursors"]) {
    pane.cursors = cursors;
    const btn = pane.el.querySelector<HTMLButtonElement>(".btn-cursors")!;
    const readout = pane.el.querySelector<HTMLElement>(".cursor-readout")!;
    btn.classList.toggle("active", !!cursors);
    btn.setAttribute("aria-pressed", String(!!cursors));
    readout.style.display = cursors ? "" : "none";
    pane.chart.canvas.style.cursor = "";
    updateCursorReadout(pane);
    markPaneDirty(pane, true);
}

function togglePlotCursors(pane: PlotPane) {
    let cursors = null;
    if (!pane.cursors) {
        const { min, max } = pane.chart.scales.x;
        const a = min + (max - min) * 0.3;
        const b = min + (max - min) * 0.7;
        const snappedA = snapToNearestSample(pane, a) ?? a;
        const snappedB = snapToNearestSample(pane, b) ?? b;
        // Keep both handles reachable when there is only one nearby sample.
        cursors = snappedA === snappedB ? { a, b } : { a: snappedA, b: snappedB };
    }
    for (const other of plotPanes) setPaneCursors(other, cursors);
}

function fmtCursorDt(dt: number): string {
    return dt >= 1 ? `${dt.toFixed(3)} s` : `${(dt * 1000).toFixed(1)} ms`;
}

function updateCursorReadout(pane: PlotPane) {
    if (!pane.cursors) return;
    const { a, b } = pane.cursors;
    // Zoom can hide a valid measurement. Once live scrolling evicts it,
    // don't substitute a newer sample at the edge of the retained window.
    const { min, max } = preZoomX ?? pane.chart.scales.x;
    const dt = Math.abs(b - a);
    const freq = dt > 0 ? ` · ${(1 / dt).toFixed(1 / dt >= 100 ? 0 : 2)} Hz` : "";
    let html = `<span class="cr-head">Δt ${fmtCursorDt(dt)}${freq}</span>`;
    for (const s of pane.series.values()) {
        const va = seriesValueAt(s, a, min, max);
        const vb = seriesValueAt(s, b, min, max);
        const f = (v: number | null) => v === null ? "—" : formatSigValue(v, "");
        const dv = va !== null && vb !== null
            ? `${vb - va >= 0 ? "+" : ""}${formatSigValue(vb - va, s.frozen?.unit ?? s.unit)}`
            : "—";
        html += `<span class="cr-signal"><span class="cr-dot" style="background:var(${PLOT_COLOR_PROPERTIES[s.colorIndex]})"></span>${escapeHtml(s.signalName)}
            <span><b style="color:var(--cursor-a)">A</b> ${f(va)}</span>
            <span><b style="color:var(--cursor-b)">B</b> ${f(vb)}</span>
            <span>Δ ${escapeHtml(dv)}</span></span>`;
    }
    if (html === pane.readoutHtml) return;
    pane.readoutHtml = html;
    pane.el.querySelector<HTMLElement>(".cursor-readout")!.innerHTML = html;
}

// ── Y-axis lock ───────────────────────────────────────────────────────────────

function setYLock(pane: PlotPane, lock: PlotPane["yLock"], source: "manual" | "pan" | "wheel" | "restore" = "manual") {
    if (source === "pan" || source === "wheel") {
        if (pane.yBeforeGesture === undefined) pane.yBeforeGesture = pane.yLock;
    } else {
        delete pane.yBeforeGesture;
    }
    pane.yLock = lock;
    const yScale = (pane.chart.options.scales as any)["y"];
    const btn = pane.el.querySelector<HTMLButtonElement>(".btn-ylock")!;
    const wrap = pane.el.querySelector<HTMLElement>(".ylock-inputs")!;
    if (lock) {
        yScale.min = lock.min;
        yScale.max = lock.max;
        delete yScale.suggestedMin;
        delete yScale.suggestedMax;
        btn.classList.add("active");
        btn.title = "Unlock Y axis (auto-scale)";
        wrap.style.display = "";
        wrap.querySelector<HTMLInputElement>(".ylock-min")!.value = fmtNum(lock.min);
        wrap.querySelector<HTMLInputElement>(".ylock-max")!.value = fmtNum(lock.max);
    } else {
        delete yScale.min;
        delete yScale.max;
        btn.classList.remove("active");
        btn.title = "Lock Y axis to current range";
        wrap.style.display = "none";
    }
    markPaneDirty(pane, true);
    if (source === "manual" || source === "pan") scheduleAutoSave("plot y-lock changed");
}

// ── PNG export ────────────────────────────────────────────────────────────────

// Composite the chart canvas onto an opaque background (the chart itself is
// transparent) and save it via the backend.
async function exportPanePng(pane: PlotPane) {
    const src = pane.chart.canvas;
    const out = document.createElement("canvas");
    out.width = src.width;
    out.height = src.height;
    const ctx = out.getContext("2d")!;
    ctx.fillStyle = pane.el.ownerDocument.defaultView!.getComputedStyle(pane.el).getPropertyValue("--bg").trim();
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(src, 0, 0);
    const names = [...pane.series.values()].map(s => s.signalName).join("_") || "plot";
    const safeName = names.replace(/[\\/:*?"<>|]/g, "_").slice(0, 80);
    const path = await dialogSave({
        defaultPath: `${safeName}.png`,
        filters: [{ name: "PNG image", extensions: ["png"] }],
    });
    if (!path) return;
    const blob = await new Promise<Blob | null>(res => out.toBlob(res, "image/png"));
    if (!blob) { log("error", "Failed to encode PNG"); return; }
    try {
        await invoke("write_binary_file", { path, data: Array.from(new Uint8Array(await blob.arrayBuffer())) });
        log("info", `Saved plot image: ${path}`);
    } catch (e) {
        log("error", `Failed to save PNG: ${e}`);
    }
}

function dbcMessageId(canId: number, isExtended: boolean): number {
    return isExtended && canId <= 0x7FF ? canId + 0x80000000 : canId;
}

function savedDbcMessage(
    dbc: ParsedDbc | null | undefined, id: number, isExtended: boolean | undefined, signalNames: readonly string[],
    legacyDbcKey = false,
): DbcMessage | undefined {
    if (isExtended !== undefined) {
        const match = dbc?.messages[dbcMessageId(id, isExtended)];
        if (match && !!match.is_extended === isExtended) return match;
        if (!legacyDbcKey || isExtended) return undefined;
    }
    const exact = dbc?.messages[id];
    if (id > 0x7FF) return exact;

    // A legacy bare ID can refer to either width. The original definition
    // may have been removed, so check the saved signal names even if one remains.
    const extended = dbc?.messages[dbcMessageId(id, true)];
    const matches = [exact, extended].filter(msg =>
        msg && signalNames.every(name => msg.signals.some(signal => signal.name === name))
    );
    return matches.length === 1 ? matches[0] : undefined;
}

function plotKey(channel: number, messageId: number, signalName: string, dbcRevision?: number) {
    const key = `${channel}::${messageId}::${signalName}`;
    return dbcRevision === undefined ? key : `dbc:${dbcRevision}::${key}`;
}

// plotKey strings for every signal of a message, built once per (channel,
// message) and reused. Building them per signal per frame dominated GC churn at
// high frame rates. Invalidated whenever a channel's DBC is (re)loaded.
const sigKeyCache = new Map<number, WeakMap<DbcMessage, { plot: string; trace: string; needsPayload: boolean }[]>>();
function sigKeysFor(handle: number, msg: DbcMessage, dbcRevision?: number) {
    let byMsg = sigKeyCache.get(handle);
    if (!byMsg) { byMsg = new WeakMap(); sigKeyCache.set(handle, byMsg); }
    let keys = byMsg.get(msg);
    if (!keys) {
        keys = msg.signals.map(s => ({
            plot: plotKey(handle, msg.key ?? msg.id, s.name),
            trace: plotKey(handle, msg.key ?? msg.id, s.name, dbcRevision),
            needsPayload: s.length > 53 || !!s.float_bits,
        }));
        byMsg.set(msg, keys);
    }
    return keys;
}

// ── J1939 helpers ─────────────────────────────────────────────────────────────

// 18-bit PGN of a 29-bit identifier (EDP/DP included; PS folded in for PDU2).
function j1939Pgn(canId: number): number {
    const pf = (canId >> 16) & 0xFF;
    let pgn = (canId >> 8) & 0x3ff00;
    if (pf >= 240) pgn |= (canId >> 8) & 0xFF;
    return pgn;
}

// PDU2 (PF ≥ 240) parameter groups are broadcast; PDU1 are destination-specific.
function j1939IsBroadcast(pgn: number): boolean {
    return ((pgn >> 8) & 0xFF) >= 240;
}

function fmtPgn(pgn: number): string {
    return pgn.toString(16).toUpperCase().padStart(4, "0") + "h";
}

function fmtJ1939Addr(addr: number): string {
    return addr.toString(16).toUpperCase().padStart(2, "0") + "h";
}

// Per-channel (PGN, source address) → DBC message map for J1939 channels, so
// frames match their DBC message regardless of the priority bits (and, for
// PDU1 groups, the destination address) in the wire id. The source address
// stays part of the identity — the same PGN from two nodes can be two
// different DBC messages. Keys are (pgn << 8) | sa. Built lazily; invalidated
// alongside sigKeyCache whenever a DBC is reloaded.
const pgnMapCache = new Map<number, Map<number, DbcMessage>>();

function j1939MatchKey(canId: number): number {
    return (j1939Pgn(canId) << 8) | (canId & 0xFF);
}

// Retained Trace rows can outlive a channel edit or removal. Keep the source
// with the definition that decoded them without copying it into every frame.
const traceMetadata = new WeakMap<DbcMessage, NonNullable<ParsedDbc["metadata"]>>();

// DBC message for a frame: exact id match first, then (on J1939 channels) by
// PGN + source address.
function dbcMessageFor(handle: number, canId: number, isExtended: boolean, decodedId?: number | null, revision?: number): DbcMessage | null {
    const ch = channels.get(handle);
    const current = ch?.dbc;
    if (decodedId !== undefined) {
        if (decodedId === null) return null;
        const dbc = revision === undefined || current?.revision === revision ? current : ch?.captureDbcs?.get(revision);
        const msg = dbc?.messages[decodedId];
        if (msg && dbc?.metadata && !traceMetadata.has(msg)) traceMetadata.set(msg, dbc.metadata);
        return msg ?? null;
    }
    const dbc = current;
    if (!dbc) return null;
    const exact = dbc.messages[dbcMessageId(canId, isExtended)];
    if (exact && !!exact.is_extended === isExtended) return exact;
    if (ch!.config.protocol !== "j1939" || !isExtended) return null;
    let map = pgnMapCache.get(handle);
    if (!map) {
        map = new Map();
        for (const m of Object.values(dbc.messages)) {
            if (m.is_extended) map.set(j1939MatchKey(m.id), m);
        }
        pgnMapCache.set(handle, map);
    }
    return map.get(j1939MatchKey(canId)) ?? null;
}

function formatSigValue(value: number, unit: string): string {
    const abs = Math.abs(value);
    const s = abs >= 10000 ? value.toFixed(0)
        : abs >= 100 ? value.toFixed(1)
            : abs >= 10 ? value.toFixed(2)
                : value.toFixed(3);
    return unit ? `${s} ${unit}` : s;
}

function reservePlotTooltipWidths(pane: PlotPane, items: ReadonlyArray<{ formattedValue: string; label: string }>) {
    for (const { formattedValue, label } of items) {
        pane.tooltipValueWidth = Math.max(pane.tooltipValueWidth ?? 10, formattedValue.length);
        pane.tooltipTimeWidth = Math.max(pane.tooltipTimeWidth ?? 12, label.length);
    }
}

// ── Pane lifecycle ────────────────────────────────────────────────────────────

function clearPaneZoom(pane: PlotPane) {
    preZoomX = null;
    if (!pane.zoomed) return;
    const zoomOpts = (pane.chart.options.plugins as any).zoom.zoom;
    const saved = zoomOpts.onZoomComplete;
    delete zoomOpts.onZoomComplete;
    pane.chart.resetZoom();
    zoomOpts.onZoomComplete = saved;
    pane.zoomed = false;
    pane.el.querySelector<HTMLButtonElement>(".btn-reset-zoom")!.style.display = "none";
}

// Reset zoom on ALL panes, restoring the x window they showed before zooming
// began. resetZoom() alone only restores the pane the user dragged on (the
// plugin saved its pre-zoom range); mirrored panes must be restored explicitly.
function resetAllZoom() {
    const restore = preZoomX;
    const now = plotWindowEnd();
    const min = restore ? restore.min : Math.max(0, now - windowSizeSec);
    const max = restore ? restore.max : Math.max(windowSizeSec, now);
    for (const pane of plotPanes) {
        clearPaneZoom(pane);
        const xScale = (pane.chart.options.scales as any)["x"];
        xScale.min = min;
        xScale.max = max;
        pane.chart.update();
    }
}

function snapshotPlotPanes(range = plotWindowRange()) {
    tracePlotPause = { range, lastSequence: lastTraceSequence };
    const { min, max } = range;
    for (const pane of plotPanes) {
        // Freeze both views at the same time, even between scroll frames.
        if (!pane.zoomed) {
            const x = pane.chart.options.scales!.x!;
            x.min = min;
            x.max = max;
        }
        const seriesArray = [...pane.series.values()];
        for (let i = 0; i < seriesArray.length; i++) {
            const s = seriesArray[i];
            s.frozen = { data: s.data.slice(), unit: s.unit, dbcRevision: s.dbcRevision };
            // Point the chart at the frozen copy immediately. Later update()
            // calls during the pause (second zoom, mirrored ranges, mid-pan)
            // would otherwise re-read the live array, which pruning keeps
            // draining — the zoomed-in region empties and its points vanish.
            const ds = pane.chart.data.datasets[i] as any;
            if (ds) ds.data = s.frozen.data;
        }
        // Update NOW so Chart.js rebinds its array-mutation listeners to the
        // frozen copy. Otherwise it keeps listening to the live array and
        // queues element syncs against the wrong (frozen) length while ingest
        // pushes and pruning splices during the pause; if the pause ends with
        // ds.data set back to the same live reference, that stale queue is
        // applied and punches undefined holes into the element array — the
        // next chart.update() then throws "Cannot set properties of
        // undefined (setting 'x')".
        pane.chart.update("none");
    }
    for (const plot of tracePlots.values()) {
        // Leave the chart attached to its current data so theme and resize
        // redraws cannot pick up samples received during the pause.
        if (plot.chart.data.datasets[0].data === plot.data) plot.data = plot.data.slice();
        // The inline plot may still have the range from before Trace was hidden.
        const x = plot.chart.options.scales!.x!;
        x.min = min;
        x.max = max;
        plot.chart.update("none");
    }
    // Freeze the sidebar value maps too, so signal rows built during the pause
    // match the frozen view instead of showing live values.
    sidebarSnapshot = {
        dbcs: new Map([...channels].map(([handle, channel]) => [handle, channel.dbc])),
        values: new Map(signalLastValues),
        raw: new Map(signalLastRaw),
        payloads: new Map(signalLastPayload),
        min: new Map(signalMinValues),
        max: new Map(signalMaxValues),
    };
}

function removeSigFromPane(pane: PlotPane, key: string) {
    if (!pane.series.delete(key)) return;
    if (pane.series.size === 0) { closePlotPane(pane.id); return; }
    pane.hoveredDatasetIndex = null;
    syncDatasets(pane);
    updateSignalHighlights();
    scheduleAutoSave("plot signal removed");
}

// Keep the palette position stable across theme changes.
function pickPlotColor(pane: PlotPane): number {
    const used = new Set([...pane.series.values()].map(s => s.colorIndex));
    const available = PLOT_COLOR_PROPERTIES.findIndex((_, index) => !used.has(index));
    return available >= 0 ? available : pane.series.size % PLOT_COLOR_PROPERTIES.length;
}

// Moves a signal from one pane's legend to another (drag-and-drop between
// plots). When the target already has the same signal and DBC revision,
// keep the target's copy.
function moveSigBetweenPanes(source: PlotPane, target: PlotPane, key: string) {
    if (source === target) return;
    const series = source.series.get(key);
    if (!series) return;
    const existing = target.series.get(key);
    if (existing && existing.dbcRevision !== series.dbcRevision) {
        log("warn", "The destination plot already has this signal from a different DBC revision.");
        return;
    }
    source.series.delete(key);
    if (!existing) {
        series.colorIndex = pickPlotColor(target);
        target.series.set(key, series);
    }
    source.hoveredDatasetIndex = null;
    target.hoveredDatasetIndex = null;
    if (source.series.size === 0) closePlotPane(source.id);
    else syncDatasets(source);
    syncDatasets(target);
    updateSignalHighlights();
    scheduleAutoSave("plot signal moved");
}

// Capture the range when movement crosses the threshold. A press alone must
// leave the live view running, even if the user holds the button for a while.
function startPlotPan(pane: PlotPane, down: MouseEvent) {
    down.preventDefault();
    down.stopImmediatePropagation();
    finishPlotPan?.();
    const doc = pane.el.ownerDocument;
    const owner = doc.defaultView!;
    const mask = down.button === 0 ? 1 : down.button === 1 ? 4 : 2;
    let start: { x: number; y: number; xPerPixel: number; yPerPixel: number; yMax: number; xMax: number } | undefined;
    let movedY = false;

    function move(event: MouseEvent) {
        if (!(event.buttons & mask) || !plotPanes.includes(pane)) return finish();
        const dx = event.clientX - down.clientX;
        const dy = event.clientY - down.clientY;
        if (!start) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) <= PLOT_DRAG_THRESHOLD) return;
            const { x, y } = pane.chart.scales;
            const { width, height } = pane.chart.chartArea;
            if (width <= 0 || height <= 0) return;
            start = {
                x: x.min, xMax: x.max, xPerPixel: (x.max - x.min) / width,
                y: y.min, yMax: y.max, yPerPixel: (y.max - y.min) / height,
            };
            doc.body.classList.add("plot-panning");
            preZoomX ??= { min: x.min, max: x.max };
            if (appRunning && !viewPaused) {
                viewPaused = true;
                updatePauseViewBtn();
                snapshotPlotPanes(preZoomX);
            }
            for (const other of plotPanes) {
                other.zoomed = true;
                other.el.querySelector<HTMLButtonElement>(".btn-reset-zoom")!.style.display = "";
            }
        }
        // A little vertical jitter during a horizontal drag shouldn't lock Y.
        if (Math.abs(dy) > PLOT_DRAG_THRESHOLD) movedY = true;
        if (movedY) {
            const y = pane.chart.options.scales!.y!;
            y.min = start.y + dy * start.yPerPixel;
            y.max = start.yMax + dy * start.yPerPixel;
            delete y.suggestedMin;
            delete y.suggestedMax;
        }
        for (const other of plotPanes) {
            const x = other.chart.options.scales!.x!;
            x.min = start.x - dx * start.xPerPixel;
            x.max = start.xMax - dx * start.xPerPixel;
            other.chart.update("none");
        }
    }

    function finish(event?: MouseEvent) {
        if (event && event.button !== down.button) return;
        owner.removeEventListener("mousemove", move);
        owner.removeEventListener("mouseup", finish);
        owner.removeEventListener("blur", blur);
        doc.body.classList.remove("plot-panning");
        finishPlotPan = null;
        if (movedY && plotPanes.includes(pane)) {
            const { min, max } = pane.chart.scales.y;
            setYLock(pane, { min, max }, "pan");
        }
    }
    const blur = () => finish();
    finishPlotPan = finish;
    owner.addEventListener("mousemove", move);
    owner.addEventListener("mouseup", finish);
    owner.addEventListener("blur", blur);
}

const PLOT_HELP = [
    "Drag to zoom in on time. Drag A or B to move a measurement cursor.",
    "Pan with Shift + drag, right-drag or middle-drag.",
    "Use the mouse wheel to zoom the Y axis.",
    "Double-click to reset time and undo Y zoom or pan on this plot.",
].join("\n");

function createPlotPane(): PlotPane {
    const id = `pane-${++paneCounter}`;
    const first = plotPanes[0];
    const zoomed = first?.zoomed ?? false;

    // Allocate pane object first so legend callbacks can close over it
    const pane: PlotPane = { id, el: null!, chart: null!, series: new Map(), interpolation: 'none', showPoints: false, hoveredDatasetIndex: null, zoomed, yLock: null, cursors: null, readoutHtml: "" };

    const el = document.createElement("div");
    el.className = "plot-pane";
    el.id = id;
    el.dataset.paneId = id;
    el.innerHTML = `
    <div class="plot-divider" role="separator" aria-label="Resize plots" aria-orientation="horizontal"
      aria-valuenow="50" tabindex="0" title="Drag or use ↑ and ↓ to resize plots. Double-click or press Enter for equal heights."></div>
    <div class="pane-header toolbar">
      <div class="pane-legend" data-placeholder="Plot ${paneCounter}"></div>
      <button class="btn btn-icon btn-plot-help" aria-label="Plot controls" aria-expanded="false" aria-controls="${id}-help">?</button>
      <button class="btn btn-icon btn-reset-zoom" title="Reset zoom" style="display:none" aria-label="Reset zoom">⟲</button>
      <button class="btn btn-icon btn-show-points" title="Show data points: off" aria-label="Show data points" aria-pressed="false">•</button>
      <select class="control sel-interp" aria-label="Interpolation" title="Interpolation">
        <option value="none">None</option>
        <option value="linear">Linear</option>
        <option value="smooth">Smooth</option>
      </select>
      <button class="btn btn-icon btn-cursors" title="Show or hide measurement cursors on all plots" aria-label="Measurement cursors" aria-pressed="false">⌖</button>
      <button class="btn btn-icon btn-ylock" title="Lock Y axis to current range" aria-label="Lock Y axis to current range">Y</button>
      <span class="ylock-inputs" style="display:none">
        <input type="number" step="any" class="control ylock-min" title="Y axis minimum">
        <input type="number" step="any" class="control ylock-max" title="Y axis maximum">
      </span>
      <button class="btn btn-icon btn-export-png" title="Save pane as PNG" aria-label="Save pane as PNG">⤓</button>
      <button class="btn btn-icon btn-danger btn-close-pane" title="Close plot" aria-label="Close plot">×</button>
    </div>
    <div class="plot-help" id="${id}-help" hidden></div>
    <div class="cursor-readout" style="display:none"></div>
    <div class="pane-canvas-wrap"><canvas></canvas></div>
  `;
    el.querySelector(".btn-close-pane")!.addEventListener("click", () => closePlotPane(id));
    const helpButton = el.querySelector<HTMLButtonElement>(".btn-plot-help")!;
    const help = el.querySelector<HTMLElement>(".plot-help")!;
    helpButton.title = help.textContent = PLOT_HELP;
    helpButton.addEventListener("click", () => {
        help.hidden = !help.hidden;
        helpButton.setAttribute("aria-expanded", String(!help.hidden));
    });
    el.querySelector<HTMLButtonElement>(".btn-show-points")!.addEventListener("click", (e) => {
        pane.showPoints = !pane.showPoints;
        const btn = e.currentTarget as HTMLButtonElement;
        btn.classList.toggle("active", pane.showPoints);
        btn.setAttribute("aria-pressed", String(pane.showPoints));
        btn.title = `Show data points: ${pane.showPoints ? "on" : "off"}`;
        syncDatasets(pane);
        scheduleAutoSave("plot show-points toggled");
    });
    el.querySelector<HTMLSelectElement>(".sel-interp")!.addEventListener("change", (e) => {
        pane.interpolation = (e.currentTarget as HTMLSelectElement).value as PlotPane["interpolation"];
        syncDatasets(pane);
        scheduleAutoSave("plot interpolation changed");
    });
    const resetZoomBtn = el.querySelector<HTMLButtonElement>(".btn-reset-zoom")!;
    if (zoomed) resetZoomBtn.style.display = "";
    resetZoomBtn.addEventListener("click", () => resetAllZoom());

    el.querySelector<HTMLButtonElement>(".btn-cursors")!.addEventListener("click", () => {
        togglePlotCursors(pane);
    });

    el.querySelector<HTMLButtonElement>(".btn-ylock")!.addEventListener("click", () => {
        if (pane.yLock) { setYLock(pane, null); return; }
        // Pin whatever range auto-scaling currently shows.
        const ys = (pane.chart.scales as any)["y"];
        setYLock(pane, { min: ys.min, max: ys.max });
    });
    const applyYLockInputs = () => {
        const min = parseFloat(el.querySelector<HTMLInputElement>(".ylock-min")!.value);
        const max = parseFloat(el.querySelector<HTMLInputElement>(".ylock-max")!.value);
        if (Number.isFinite(min) && Number.isFinite(max) && min < max) setYLock(pane, { min, max });
    };
    el.querySelector<HTMLInputElement>(".ylock-min")!.addEventListener("change", applyYLockInputs);
    el.querySelector<HTMLInputElement>(".ylock-max")!.addEventListener("change", applyYLockInputs);

    el.querySelector<HTMLButtonElement>(".btn-export-png")!.addEventListener("click", () => { exportPanePng(pane); });

    const canvas = el.querySelector<HTMLCanvasElement>("canvas")!;
    canvas.addEventListener("contextmenu", event => event.preventDefault());
    canvas.addEventListener("dblclick", event => {
        if (event.button !== 0 || event.shiftKey) return;
        if (pane.zoomed) resetAllZoom();
        if (pane.yBeforeGesture !== undefined) setYLock(pane, pane.yBeforeGesture);
    });

    const cursorHit = ({ offsetX, offsetY }: MouseEvent): "a" | "b" | null => {
        const xs = pane.chart?.scales.x;
        if (!xs || !pane.cursors) return null;
        const { left, right, top, bottom } = pane.chart.chartArea;
        if (offsetY < top || offsetY > bottom) return null;
        const a = xs.getPixelForValue(pane.cursors.a);
        const b = xs.getPixelForValue(pane.cursors.b);
        const da = a >= left && a <= right ? Math.abs(a - offsetX) : Infinity;
        const db = b >= left && b <= right ? Math.abs(b - offsetX) : Infinity;
        if (da <= CURSOR_GRAB_PX && offsetY <= top + CURSOR_HANDLE_HEIGHT) return "a";
        if (db <= CURSOR_GRAB_PX && offsetY >= bottom - CURSOR_HANDLE_HEIGHT) return "b";
        if (Math.min(da, db) > CURSOR_GRAB_PX) return null;
        return da <= db ? "a" : "b";
    };

    // Handle panning and cursor dragging before Chart.js sees a drag-to-zoom.
    canvas.addEventListener("mousedown", (e) => {
        if (e.button === 1 || e.button === 2 || (e.button === 0 && e.shiftKey)) {
            return startPlotPan(pane, e);
        }
        if (e.button !== 0) return;
        const which = cursorHit(e);
        if (!which) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        const owner = canvas.ownerDocument.defaultView!;
        const move = (ev: MouseEvent) => {
            if (!pane.cursors || !plotPanes.includes(pane)) return up();
            const rect = canvas.getBoundingClientRect();
            const xs = (pane.chart.scales as any)["x"];
            const raw = xs.getValueForPixel(ev.clientX - rect.left);
            const clamped = Math.min(xs.max, Math.max(xs.min, raw));
            const snapped = snapToNearestSample(pane, clamped) ?? clamped;
            pane.cursors[which] = snapped;
            for (const other of plotPanes) markPaneDirty(other, true);
        };
        const up = () => {
            owner.removeEventListener("mousemove", move);
            owner.removeEventListener("mouseup", up);
            owner.removeEventListener("blur", up);
        };
        owner.addEventListener("mousemove", move);
        owner.addEventListener("mouseup", up);
        owner.addEventListener("blur", up);
    });
    canvas.addEventListener("mousemove", (e) => {
        if (!pane.cursors) return;
        canvas.style.cursor = cursorHit(e) ? "ew-resize" : "";
    });

    // Wheel zooms the Y axis around the value under the pointer. The result is
    // committed as a Y-axis lock: applyYRange then leaves the range alone, the
    // lock button/inputs reflect it, and the unlock button returns to
    // auto-scale. The save is deferred until the wheel settles — one autosave
    // per gesture instead of one per notch.
    let wheelSaveTimer: ReturnType<typeof setTimeout> | null = null;
    canvas.addEventListener("wheel", (e) => {
        if (!e.deltaY || e.ctrlKey || e.metaKey) return;
        e.preventDefault(); // keep the page/pane list from scrolling
        // Scale by distance so small trackpad events compose like a wheel
        // notch. Use the pending lock even before the next chart redraw.
        const units = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 3 : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? 1 : 120;
        const factor = 0.85 ** Math.max(-1, Math.min(1, -e.deltaY / units));
        const { min, max } = pane.yLock ?? pane.chart.scales.y;
        const area = pane.chart.chartArea;
        const anchor = min + (max - min) * (area.bottom - e.offsetY) / area.height;
        const newMin = anchor - (anchor - min) * factor;
        const newMax = anchor + (max - anchor) * factor;
        if (!isFinite(newMin) || !isFinite(newMax) || !(newMax > newMin)) return;
        setYLock(pane, { min: newMin, max: newMax }, "wheel");
        if (wheelSaveTimer) clearTimeout(wheelSaveTimer);
        wheelSaveTimer = setTimeout(() => scheduleAutoSave("plot y-zoom"), 400);
    }, { passive: false });

    const sharedX = (zoomed || viewPaused ? first?.chart.scales.x : undefined)
        ?? (viewPaused ? tracePlotPause?.range : undefined) ?? plotWindowRange();
    const xStyle = plotScaleStyle();
    const container = viewElement("plot-panes-container")!;
    container.insertBefore(el, viewElement("drop-zone-new"));
    setupPlotDivider(el);
    const chart = new Chart(canvas, {
        type: "line",
        data: { datasets: [] },
        plugins: [isolatedSamples],
        options: {
            animation: false,
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: "plotTime", intersect: false },
            parsing: false,
            plugins: {
                // Legend is rendered as HTML (see renderPaneLegend) instead of on the
                // canvas so entries are real, draggable DOM nodes.
                legend: { display: false },
                tooltip: {
                    position: "plotPointer",
                    bodyFont: { family: "monospace" },
                    backgroundColor: () => plotColors.tooltipBackground,
                    titleColor: () => plotColors.tooltipText,
                    bodyColor: () => plotColors.tooltipText,
                    borderColor: () => plotColors.border,
                    borderWidth: 1,
                    callbacks: {
                        // Don't switch layouts as different sample clocks coincide.
                        title(items) {
                            if (items.length > 1) return "";
                        },
                        beforeBody(items) {
                            // Size both columns before any row is rendered.
                            reservePlotTooltipWidths(pane, items);
                        },
                    },
                },
                zoom: {
                    zoom: {
                        drag: {
                            enabled: true,
                            threshold: PLOT_DRAG_THRESHOLD,
                            backgroundColor: "rgba(59,130,246,0.10)",
                            borderColor: "rgba(59,130,246,0.5)",
                            borderWidth: 1,
                        },
                        mode: "x" as const,
                        onZoomComplete: () => {
                            // The live window can move while the button is held.
                            // The plugin records the range just before it applies the zoom.
                            if (!preZoomX) {
                                const { min, max } = pane.chart.getInitialScaleBounds().x;
                                if (min !== undefined && max !== undefined) preZoomX = { min, max };
                            }
                            // Chart.js already drew the selected range before this callback.
                            // Recheck the cursors against the full window now that it's saved.
                            updateCursorReadout(pane);
                            pane.zoomed = true;
                            resetZoomBtn.style.display = "";
                            // Freeze the view (only meaningful while capture is live).
                            if (appRunning && !viewPaused) {
                                viewPaused = true;
                                updatePauseViewBtn();
                                snapshotPlotPanes(preZoomX ?? undefined);
                            }
                            // Mirror the same x range to every other pane.
                            const zoomedX = (pane.chart.scales as any)["x"];
                            const zMin = zoomedX.min, zMax = zoomedX.max;
                            for (const other of plotPanes) {
                                if (other === pane) continue;
                                const xScale = (other.chart.options.scales as any)["x"];
                                xScale.min = zMin;
                                xScale.max = zMax;
                                other.zoomed = true;
                                other.el.querySelector<HTMLButtonElement>(".btn-reset-zoom")!.style.display = "";
                                other.chart.update();
                            }
                        },
                    },
                },
            },
            scales: {
                x: {
                    ...xStyle,
                    type: "linear" as const,
                    min: sharedX.min,
                    max: sharedX.max,
                    afterBuildTicks: (axis: any) => {
                        const range = axis.max - axis.min;
                        const rawStep = range / 6;
                        const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
                        const n = rawStep / mag;
                        const step = n < 1.5 ? mag : n < 3.5 ? 2 * mag : n < 7.5 ? 5 * mag : 10 * mag;
                        // Fixed-length tick array so Chart.js never sees a length change and
                        // skips the expensive layout pass. Origin snaps to step multiples;
                        // off-screen buffer slots absorb the discrete shift so visible lines
                        // enter at axis.max and exit at axis.min without any count change.
                        const stepCount = Math.ceil(range / step) + 2;
                        const origin = Math.ceil(axis.min / step) * step;
                        const ticks: { value: number }[] = [];
                        for (let i = 0; i < stepCount; i++) ticks.push({ value: origin + i * step });
                        axis.ticks = ticks;
                    },
                    ticks: {
                        ...xStyle.ticks,
                        // Chart.js also uses this format for sample times in tooltips.
                        format: { maximumFractionDigits: 6 },
                        maxTicksLimit: 8,
                        maxRotation: 0,
                        callback: function (v, index, ticks) {
                            const s = typeof v === "number" ? v : parseFloat(String(v));
                            const range = this.max - this.min;
                            // Suppress the label while the line is within half a step of the right
                            // edge. The grid line enters at axis.max first; the label appears once
                            // it has scrolled far enough that its text fits without overflowing —
                            // which is what was forcing Chart.js to add right-padding and stutter.
                            const step = ticks.length >= 2 ? ticks[1].value - ticks[0].value : range;
                            if (s > this.max - step * 0.5) return null;
                            const label = range < 1 ? `${Math.round(s * 1000)}ms` : `${Math.round(s)}s`;
                            if (index > 0) {
                                const prev = ticks[index - 1].value;
                                const prevLabel = range < 1 ? `${Math.round(prev * 1000)}ms` : `${Math.round(prev)}s`;
                                if (label === prevLabel) return null;
                            }
                            return label;
                        },
                    },
                },
                y: plotScaleStyle(),
            },
        },
    });

    pane.el = el;
    pane.chart = chart;

    plotPanes.push(pane);
    if (first?.cursors) setPaneCursors(pane, first.cursors);
    setupPaneDrop(el, pane);
    return pane;
}

function closePlotPane(id: string) {
    const idx = plotPanes.findIndex(p => p.id === id);
    if (idx === -1) return;
    const [pane] = plotPanes.splice(idx, 1);
    if (!plotPanes.length) preZoomX = null;
    dirtyPanes.delete(pane);
    pendingPaneSignals.splice(idx, 1);
    pane.chart.destroy();
    pane.el.remove();
    updateSignalHighlights();
    scheduleAutoSave("plot pane closed");
}

// ── Signal → pane ─────────────────────────────────────────────────────────────

function appendPlotPoint(samples: PlotSamples, sequence: number, x: number, y: number | null): boolean {
    const { data } = samples;
    const last = data[data.length - 1];
    if (!last || x > last.x || (x === last.x && sequence > last.sequence)) {
        data.push({ sequence, x, y });
        return true;
    }
    // RX and TX timestamps can arrive out of order. Keep the chart sorted
    // and use the capture sequence to distinguish samples with identical timestamps.
    let start = 0;
    let end = data.length;
    while (start < end) {
        const middle = Math.floor((start + end) / 2);
        const point = data[middle];
        if (point.x < x || (point.x === x && point.sequence < sequence)) start = middle + 1;
        else end = middle;
    }
    if (data[start]?.sequence === sequence) return false;
    data.splice(start, 0, { sequence, x, y });
    return true;
}

function mergePlotHistory(samples: PlotSamples, history: SignalSample[], captureStart: number, firstSequence: number, lastSequence = Infinity) {
    const liveSequences = new Set(samples.data.map(point => point.sequence));
    const points = samples.data.slice();
    for (const sample of history) {
        if (sample.sequence < firstSequence || sample.sequence > lastSequence || liveSequences.has(sample.sequence)) continue;
        points.push({
            sequence: sample.sequence,
            x: ((sample.timestamp_ms - captureStart) * 1000 + (sample.timestamp_sub_ms_us ?? 0)) / 1_000_000,
            y: sample.value,
        });
    }
    points.sort((a, b) => a.x - b.x || a.sequence - b.sequence);
    samples.data = points;
}

async function loadPlotSeriesHistory(series: PlotSeries) {
    const captureStart = appStartTime;
    const firstSequence = firstCaptureFrameSequence;
    const { channel: handle, messageId, signalName, dbcRevision } = series;
    try {
        const history = await invoke<SignalSample[]>("get_signal_history", { handle, messageId, signalName, sinceMs: 0, dbcRevision });
        if (captureStart !== appStartTime || firstSequence !== firstCaptureFrameSequence) return;
        if (series.dbcRevision === dbcRevision) {
            mergePlotHistory(series, history, captureStart, firstSequence);
            series.lastValue = series.data[series.data.length - 1]?.y ?? null;
        }
        // The live DBC can change during a pause. The snapshot still uses
        // its original definition and stops at the paused sequence.
        if (series.frozen && tracePlotPause && series.frozen.dbcRevision === dbcRevision) {
            mergePlotHistory(series.frozen, history, captureStart, firstSequence, tracePlotPause.lastSequence);
        }
    } catch { /* History is best-effort. The series still receives live samples. */ }
}

async function addSignalToPane(pane: PlotPane, handle: number, sig: DbcSignal, dbcRevision?: number) {
    const followsChannelDbc = dbcRevision === undefined;
    if (followsChannelDbc) {
        const dbc = channels.get(handle)?.dbc;
        const currentSignal = dbc?.messages[sig.message_id]?.signals.find(signal => signal.name === sig.name);
        if (!currentSignal) return;
        sig = currentSignal;
        dbcRevision = dbc?.revision;
    }
    const key = plotKey(handle, sig.message_id, sig.name);
    if (pane.series.has(key)) return;
    const series: PlotSeries = {
        signalName: sig.name, messageName: sig.message_name, messageId: sig.message_id, unit: sig.unit,
        dbcRevision, followsChannelDbc, colorIndex: pickPlotColor(pane), channel: handle, data: [], lastValue: null, frozen: null,
    };
    if (viewPaused && tracePlotPause) {
        // The backend can evict the paused window while another pane still
        // displays it. Only reuse samples decoded with the same definition.
        const existing = plotPanes.map(p => p.series.get(key)?.frozen)
            .find(snapshot => snapshot?.data.length && snapshot.dbcRevision === dbcRevision);
        let data = existing?.data;
        if (!data) {
            // An expanded Trace row may be the only remaining copy. Its chart
            // holds the snapshot while the separate live array keeps growing.
            const sigKey = plotKey(handle, sig.message_id, sig.name, dbcRevision);
            const inline = [...tracePlots.values()].find(plot => plot.sigKey === sigKey && plot.chart.data.datasets[0].data.length);
            data = inline?.chart.data.datasets[0].data as PlotPoint[] | undefined;
        }
        series.frozen = { data: data?.slice() ?? [], unit: sig.unit, dbcRevision };
    }
    // Register the series NOW so live signal-value events are captured immediately
    // while we await the history fetch below.
    pane.series.set(key, series);

    // Another pane can have live samples while its history is still loading,
    // or have pruned samples that the backend still retains.
    await loadPlotSeriesHistory(series);

    // The series can move to another pane while its history is loading.
    const owner = plotPanes.find(current => current.series.get(key) === series);
    if (!owner) return;
    syncDatasets(owner);
    updateSignalHighlights();
    scheduleAutoSave("signal added to plot");
}

// Add every signal of a message to a specific pane (dropped onto that pane).
async function addMessageSignalsToPane(pane: PlotPane, handle: number, msg: DbcMessage) {
    if (!msg.signals.length) { log("warn", `${msg.name} has no signals to plot`); return; }
    for (const sig of msg.signals) await addSignalToPane(pane, handle, sig);
}

// Whole message dropped somewhere with no specific pane target (the "new
// plot" drop zone, or double-click): create a fresh pane for it.
async function addMessageToNewPane(handle: number, msg: DbcMessage) {
    if (!msg.signals.length) { log("warn", `${msg.name} has no signals to plot`); return; }
    await addMessageSignalsToPane(createPlotPane(), handle, msg);
}

// "Add to Plot" from the trace window's signal context menu: always opens a
// fresh pane rather than reusing an existing one, since the user picked a
// specific signal out of a live frame rather than dragging onto a target.
async function addSignalToNewPlotFromTrace(handle: number, sig: DbcSignal, dbcRevision?: number) {
    const pane = createPlotPane();
    await addSignalToPane(pane, handle, sig, dbcRevision);
    flashPlotTabButton();
}

// When a channel reconnects, sidebar plots follow its current DBC. Trace plots
// keep their original definition until the previous capture is discarded.
function rebindChannelPlots(handle: number, dbc: ParsedDbc, freshCapture: boolean) {
    for (const pane of plotPanes) {
        let changed = false;
        for (const series of pane.series.values()) {
            if (series.channel !== handle || series.dbcRevision === dbc.revision) continue;
            if (!freshCapture && !series.followsChannelDbc) continue;
            const signal = dbc.messages[series.messageId]?.signals.find(sig => sig.name === series.signalName);
            if (!signal) continue;
            series.dbcRevision = dbc.revision;
            series.messageName = signal.message_name;
            series.unit = signal.unit;
            series.data.length = 0;
            series.lastValue = null;
            // A paused plot keeps its previous samples and units until resume.
            changed = true;
        }
        if (changed) syncDatasets(pane);
    }
}

// Briefly pulses the Plot tab button with a green hue so a signal added from
// the trace window is noticed without switching the user away from Trace.
function flashPlotTabButton() {
    if (plotTabActive) return; // already visible, nothing to draw attention to
    const btn = viewQuery<HTMLElement>('.tab-btn[data-tab="plot"]');
    if (!btn) return;
    btn.classList.remove("tab-btn-flash");
    void btn.offsetWidth; // reflow so re-adding the class restarts the animation
    btn.classList.add("tab-btn-flash");
    btn.addEventListener("animationend", () => btn.classList.remove("tab-btn-flash"), { once: true });
}

function syncDatasets(pane: PlotPane) {
    const tension = pane.interpolation === 'smooth' ? 0.4 : 0;
    const stepped: 'before' | false = pane.interpolation === 'none' ? 'before' : false;
    const seriesEntries = [...pane.series.entries()];
    const nameWidth = Math.max(0, ...seriesEntries.map(([, s]) => s.signalName.length));
    // Resuming can switch from the frozen DBC units to those of a new revision.
    const unitWidth = seriesEntries.reduce((width, [, s]) =>
        Math.max(width, s.unit?.trim().length ?? 0, s.frozen?.unit?.trim().length ?? 0), 0);

    // Grow / shrink the datasets array to match the series count, mutating
    // existing objects in-place so Chart.js keeps its internal meta state
    // for each dataset instead of re-initialising and flashing blank.
    while (pane.chart.data.datasets.length > seriesEntries.length)
        pane.chart.data.datasets.pop();
    while (pane.chart.data.datasets.length < seriesEntries.length)
        pane.chart.data.datasets.push({} as any);

    for (let i = 0; i < seriesEntries.length; i++) {
        const s = seriesEntries[i][1];
        const hovered = pane.hoveredDatasetIndex === i;
        const showDot = pane.showPoints || hovered;
        const ds = pane.chart.data.datasets[i] as ChartDataset<"line", PlotPoint[]>;
        ds.label = s.signalName;
        ds.data = seriesViewData(s);
        ds.tooltip = {
            callbacks: {
                label(item) {
                    const unit = (s.frozen?.unit ?? s.unit)?.trim() ?? "";
                    // Reserve space for -1,234.567 and keep any extra digits
                    // needed by a wider reading for the rest of this capture.
                    const name = `${s.signalName}:`.padEnd(nameWidth + 1);
                    const value = item.formattedValue.padStart(pane.tooltipValueWidth ?? 10);
                    const time = this.title.length ? "" : ` (${item.label} s)`.padStart((pane.tooltipTimeWidth ?? 12) + 5);
                    return `${name} ${value} ${unit.padEnd(unitWidth)}${time}`.trimEnd();
                },
            },
        };
        Object.assign(ds, plotDatasetColors(s.colorIndex));
        ds.backgroundColor = "transparent";
        ds.borderWidth = hovered ? 2.5 : 1.5;
        ds.pointRadius = showDot ? 3 : 0;
        ds.pointHoverRadius = hovered ? 5 : 3;
        ds.tension = tension;
        ds.stepped = stepped;
    }
    renderPaneLegend(pane, seriesEntries);
    updateCursorReadout(pane);
    // Route through the RAF loop so there is never more than one update()
    // per frame, even when syncDatasets is called synchronously (e.g. hover).
    // force=true: user-driven changes (interpolation, show-points, hover) must
    // redraw even while the view is paused or zoomed.
    markPaneDirty(pane, true);
}

// Renders the pane's HTML legend from its current series. Reuses existing
// legend-item DOM nodes by position (only growing/shrinking the tail) so a
// re-render triggered by a hover doesn't recreate the node under the mouse —
// that would fire a spurious mouseleave and make the hover flicker.
function renderPaneLegend(pane: PlotPane, seriesEntries: [string, PlotSeries][]) {
    const container = pane.el.querySelector<HTMLElement>(".pane-legend")!;
    while (container.children.length > seriesEntries.length)
        container.lastElementChild!.remove();
    while (container.children.length < seriesEntries.length) {
        const item = document.createElement("div");
        item.className = "legend-item";
        item.draggable = true;
        item.title = "Drag to move to another plot · click to remove";
        item.innerHTML = `<span class="legend-swatch"></span><span class="legend-label"></span>`;
        item.addEventListener("mouseenter", () => {
            pane.hoveredDatasetIndex = [...container.children].indexOf(item);
            (pane.chart as any).tooltip?.setActiveElements([], { x: 0, y: 0 });
            syncDatasets(pane);
        });
        item.addEventListener("mouseleave", () => {
            pane.hoveredDatasetIndex = null;
            syncDatasets(pane);
        });
        item.addEventListener("click", () => {
            const key = item.dataset.key;
            if (key) removeSigFromPane(pane, key);
        });
        item.addEventListener("dragstart", (e) => {
            const key = item.dataset.key;
            if (!key) return;
            const payload: DragPlotMove = { paneId: pane.id, key };
            e.dataTransfer!.setData("application/can-plot-move", JSON.stringify(payload));
            e.dataTransfer!.effectAllowed = "move";
            item.classList.add("dragging");
        });
        item.addEventListener("dragend", () => item.classList.remove("dragging"));
        container.appendChild(item);
    }
    for (let i = 0; i < seriesEntries.length; i++) {
        const [key, s] = seriesEntries[i];
        const item = container.children[i] as HTMLElement;
        item.dataset.key = key;
        item.classList.toggle("hovered", pane.hoveredDatasetIndex === i);
        item.querySelector<HTMLElement>(".legend-swatch")!.style.background = `var(${PLOT_COLOR_PROPERTIES[s.colorIndex]})`;
        item.querySelector<HTMLElement>(".legend-label")!.textContent = s.signalName;
    }
}


// ── Signal highlights in DBC tree ─────────────────────────────────────────────

function updateSignalHighlights() {
    const plotted = new Set<string>();
    for (const pane of plotPanes)
        for (const key of pane.series.keys()) plotted.add(key);

    // Simulation is per whole message, so track it at the message level
    // (channel::messageId) and indicate it on the message group, not each signal.
    const simulatedMsgs = new Set<string>();
    for (const entry of simEntries.values()) {
        if (entry.kind === "message") simulatedMsgs.add(`${entry.channel}::${entry.messageId}`);
    }

    document.querySelectorAll<HTMLElement>(".signal-row").forEach(row => {
        const key = plotKey(parseInt(row.dataset.channel ?? "0"), parseInt(row.dataset.messageId ?? "0"), row.dataset.signal ?? "");
        row.classList.toggle("in-plot", plotted.has(key));
    });

    document.querySelectorAll<HTMLElement>(".msg-group").forEach(group => {
        const msgKey = `${group.dataset.channel ?? "0"}::${group.dataset.messageId ?? "0"}`;
        group.classList.toggle("in-sim", simulatedMsgs.has(msgKey));
    });
}

// ── DBC tree rendering ────────────────────────────────────────────────────────

// True when any plot pane currently charts this plotKey.
function isKeyPlotted(key: string): boolean {
    for (const pane of plotPanes) if (pane.series.has(key)) return true;
    return false;
}

let inspector: ReturnType<typeof setupInspector>;

function inspectButton(name: string) {
    return `<button type="button" class="dbc-inspect" aria-label="Inspect ${escapeHtml(name)}" title="Inspect DBC definition"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5"/><path d="M8 7v5M8 4v1.5"/></svg></button>`;
}

function inspectorSource(handle: number, msg: DbcMessage) {
    return [channelName(handle), msg.name, fmtId(msg.id, !!msg.is_extended)].join(" · ");
}

function renderDbcTree(filter = "") {
    const tree = document.getElementById("dbc-tree")!;
    tree.innerHTML = "";
    signalValueEls.clear();
    signalEnums.clear();
    signalUnits.clear();

    const snapshot = viewPaused ? sidebarSnapshot : null;
    const dbc = selectedChannel === null ? null : snapshot
        ? snapshot.dbcs.get(selectedChannel) ?? null
        : channels.get(selectedChannel)?.dbc ?? null;
    inspector.checkSidebar(selectedChannel, dbc?.revision);
    document.getElementById("btn-inspect-database")!.hidden = !dbc;
    if (!dbc) {
        tree.innerHTML = `<div style="padding:8px 12px;color:var(--text-muted);font-size:11px">${selectedChannel !== null ? "No DBC loaded for this channel" : "Select a channel"
            }</div>`;
        return;
    }

    const lc = filter.toLowerCase();

    const sortedMessages = Object.values(dbc.messages).sort((a, b) => a.name.localeCompare(b.name));

    const buildSignalRow = (sig: DbcSignal): HTMLElement => {
        const row = document.createElement("div");
        row.className = "signal-row";
        row.tabIndex = 0;
        row.setAttribute("role", "button");
        row.setAttribute("aria-label", sig.name);
        row.dataset.signal = sig.name;
        row.dataset.messageId = String(sig.message_id);
        row.dataset.channel = String(selectedChannel!);
        const key = plotKey(selectedChannel!, sig.message_id, sig.name, dbc.revision);
        if (sig.enum_values?.length) signalEnums.set(key, sig);
        signalUnits.set(key, sig.unit);
        // While paused, build from the pause-time snapshot so lazily expanded
        // messages match the frozen view.
        const snap = viewPaused ? sidebarSnapshot : null;
        const lastVal = (snap?.values ?? signalLastValues).get(key);
        const valText = lastVal != null ? sidebarValueText(key, lastVal, sig.unit, snap) : (sig.unit || "");
        const mn = (snap?.min ?? signalMinValues).get(key);
        const mx = (snap?.max ?? signalMaxValues).get(key);
        const rangeText = mn !== undefined ? `↓${formatSigValue(mn, "")} ↑${formatSigValue(mx!, "")}` : "↓— ↑—";
        row.innerHTML = `
        <span class="sig-name">${escapeHtml(sig.name)}</span>
        <span class="sig-value${lastVal == null ? " sig-value--empty" : ""}">${escapeHtml(valText)}</span>
        <span class="sig-range${mn === undefined ? " sig-value--empty" : ""}">${rangeText}</span>`;
        const rows = signalValueEls.get(key) ?? [];
        rows.push({ value: row.querySelector<HTMLElement>(".sig-value")!, range: row.querySelector<HTMLElement>(".sig-range")! });
        signalValueEls.set(key, rows);
        if (sig.comment) row.title = sig.comment;
        if (isKeyPlotted(plotKey(selectedChannel!, sig.message_id, sig.name))) row.classList.add("in-plot");
        row.setAttribute("draggable", "true");
        // Drag / double-click behaviour is delegated on #dbc-tree (setupDbcTree).
        const wrapper = document.createElement("div");
        wrapper.className = "dbc-signal";
        wrapper.append(row);
        wrapper.insertAdjacentHTML("beforeend", inspectButton(sig.name));
        return wrapper;
    };

    const buildMsgDetails = (msg: DbcMessage, container: HTMLElement) => {
        const noSignals = msg.signals.length === 0;
        const visibleSignals = msg.signals.filter(s =>
            !lc || s.name.toLowerCase().includes(lc) || msg.name.toLowerCase().includes(lc)
        );
        // A message with no signals has nothing to filter against but its own
        // name, so it stays visible whenever the filter matches (or is empty).
        if (noSignals ? (lc && !msg.name.toLowerCase().includes(lc)) : !visibleSignals.length) return;

        const details = document.createElement("details");
        details.className = "msg-group";
        details.dataset.channel = String(selectedChannel!);
        details.dataset.messageId = String(msg.key ?? msg.id);

        const summary = document.createElement("summary");
        const emptyHint = noSignals ? `<span class="msg-empty-hint">(no signals)</span>` : "";
        const cycleBadge = msg.cycle_time_ms ? `<span class="msg-cycle-badge">${msg.cycle_time_ms}ms</span>` : "";
        summary.innerHTML = `${escapeHtml(msg.name)}${emptyHint}<span class="msg-id-badge">${fmtId(msg.id, !!msg.is_extended)}</span>${cycleBadge}`;
        summary.insertAdjacentHTML("beforeend", inspectButton(msg.name));
        if (msg.comment) summary.title = msg.comment;
        // Drag / double-click behaviour is delegated on #dbc-tree (setupDbcTree).
        summary.setAttribute("draggable", "true");
        details.appendChild(summary);

        // Signal rows are built on first expand. A large DBC would otherwise keep
        // tens of thousands of rows (plus listeners) resident in the DOM.
        let populated = false;
        const populate = () => {
            if (populated) return;
            populated = true;
            for (const sig of visibleSignals) details.appendChild(buildSignalRow(sig));
        };
        details.addEventListener("toggle", () => { if (details.open) populate(); });
        if (filter) {
            details.open = true;
            populate();
        }
        container.appendChild(details);
    };

    // Group by ECU (transmitter). Messages without a named transmitter use "".
    const byEcu = new Map<string, DbcMessage[]>();
    for (const msg of sortedMessages) {
        const senders = [msg.transmitter, ...(msg.additional_transmitters ?? [])].filter((name): name is string => !!name);
        for (const ecu of senders.length ? senders : [""]) {
            if (!byEcu.has(ecu)) byEcu.set(ecu, []);
            byEcu.get(ecu)!.push(msg);
        }
    }
    // Nodes declared in the DBC but never used as a transmitter still get a
    // (message-less) group, so the tree reflects the full BU_ node list.
    for (const node of dbc.nodes ?? []) {
        if (!byEcu.has(node)) byEcu.set(node, []);
    }

    const hasNamedEcus = [...byEcu.keys()].some(k => k !== "");

    if (hasNamedEcus) {
        // Named ECUs first (sorted), unnamed last.
        const named = [...byEcu.entries()].filter(([k]) => k !== "").sort(([a], [b]) => a.localeCompare(b));
        const unnamed = byEcu.get("") ?? [];

        for (const [ecu, msgs] of named) {
            const ecuDetails = document.createElement("details");
            ecuDetails.className = "ecu-group";
            ecuDetails.open = true;
            const ecuSummary = document.createElement("summary");
            ecuSummary.className = "ecu-summary";
            ecuSummary.textContent = ecu;
            ecuDetails.appendChild(ecuSummary);
            for (const msg of msgs) buildMsgDetails(msg, ecuDetails);
            // A genuinely message-less ECU (not just filtered out) stays
            // visible with a hint, but only outside an active search filter.
            if (ecuDetails.childElementCount > 1) {
                tree.appendChild(ecuDetails);
            } else if (msgs.length === 0 && !lc) {
                const hint = document.createElement("span");
                hint.className = "ecu-empty-hint";
                hint.textContent = "(no messages)";
                ecuSummary.appendChild(hint);
                tree.appendChild(ecuDetails);
            }
        }

        if (unnamed.length > 0) {
            const ecuDetails = document.createElement("details");
            ecuDetails.className = "ecu-group";
            ecuDetails.open = true;
            const ecuSummary = document.createElement("summary");
            ecuSummary.className = "ecu-summary";
            ecuSummary.textContent = "Other";
            ecuDetails.appendChild(ecuSummary);
            for (const msg of unnamed) buildMsgDetails(msg, ecuDetails);
            if (ecuDetails.childElementCount > 1) tree.appendChild(ecuDetails);
        }
    } else {
        for (const msg of sortedMessages) buildMsgDetails(msg, tree);
    }

    // Refresh highlights after tree rebuild
    updateSignalHighlights();
}

// ── Drag & drop ───────────────────────────────────────────────────────────────

interface DragMessage {
    channel: number;
    messageId: number;
}

interface DragSignal extends DragMessage {
    signalName: string;
}

// A signal dragged off a plot pane's legend, to be moved to another pane.
interface DragPlotMove {
    paneId: string;
    key: string;
}

// Actions from a frozen sidebar must still refer to the displayed definition.
function sidebarActionDbc(handle: number): ParsedDbc | null {
    const dbc = channels.get(handle)?.dbc ?? null;
    if (viewPaused && sidebarSnapshot && (sidebarSnapshot.dbcs.get(handle) ?? null) !== dbc) {
        log("warn", "The DBC changed while the view was paused. Resume the view to use the updated messages and signals.");
        return null;
    }
    return dbc;
}

function parseDragSignal(e: DragEvent): { channel: number; sig: DbcSignal } | null {
    try {
        const data: DragSignal | null = JSON.parse(e.dataTransfer?.getData("application/can-signal") ?? "null");
        if (!data) return null;
        const sig = sidebarActionDbc(data.channel)?.messages[data.messageId]?.signals.find(signal => signal.name === data.signalName);
        return sig ? { channel: data.channel, sig } : null;
    } catch { return null; }
}

function parseDragMessage(e: DragEvent): { channel: number; msg: DbcMessage } | null {
    try {
        const data: DragMessage | null = JSON.parse(e.dataTransfer?.getData("application/can-message") ?? "null");
        if (!data) return null;
        const msg = sidebarActionDbc(data.channel)?.messages[data.messageId];
        return msg ? { channel: data.channel, msg } : null;
    } catch { return null; }
}

function parsePlotMove(e: DragEvent): DragPlotMove | null {
    try { return JSON.parse(e.dataTransfer?.getData("application/can-plot-move") ?? "null"); }
    catch { return null; }
}

// Resolve a sidebar signal row back to its DBC definition. Rows only carry
// identifiers; keeping a closure per row would defeat the lazy tree.
function sigFromRow(row: HTMLElement): { handle: number; sig: DbcSignal } | null {
    const handle = parseInt(row.dataset.channel ?? "");
    const msgId = parseInt(row.dataset.messageId ?? "");
    const sig = sidebarActionDbc(handle)?.messages[msgId]?.signals.find(s => s.name === row.dataset.signal);
    return sig ? { handle, sig } : null;
}

// Resolve a sidebar message summary back to its DBC definition. The
// containing <details class="msg-group"> carries the identifiers.
function msgFromSummary(summary: HTMLElement): { handle: number; msg: DbcMessage } | null {
    const details = summary.closest<HTMLElement>(".msg-group");
    if (!details) return null;
    const handle = parseInt(details.dataset.channel ?? "");
    const msgId = parseInt(details.dataset.messageId ?? "");
    const msg = sidebarActionDbc(handle)?.messages[msgId];
    return msg ? { handle, msg } : null;
}

// One delegated dragstart/dblclick pair for the whole tree instead of two
// listeners per signal row.
function setupDbcTree() {
    const tree = document.getElementById("dbc-tree")!;
    const database = document.getElementById("btn-inspect-database")!;
    database.onclick = () => {
        const handle = selectedChannel;
        if (handle == null) return;
        const dbc = viewPaused && sidebarSnapshot ? sidebarSnapshot.dbcs.get(handle) : channels.get(handle)?.dbc;
        if (dbc) inspector.overview(dbc, handle, channelName(handle), database);
    };
    tree.addEventListener("click", e => {
        const button = (e.target as HTMLElement).closest<HTMLElement>(".dbc-inspect");
        const group = button?.closest<HTMLElement>(".msg-group");
        if (!button || !group) return;
        e.preventDefault();
        const handle = Number(group.dataset.channel);
        const dbc = viewPaused && sidebarSnapshot ? sidebarSnapshot.dbcs.get(handle) : channels.get(handle)?.dbc;
        const message = dbc?.messages[Number(group.dataset.messageId)];
        if (!dbc || !message) return;
        const name = button.closest(".dbc-signal")?.querySelector<HTMLElement>(".signal-row")?.dataset.signal;
        inspector.open({
            message, metadata: dbc.metadata, frame: false, handle, revision: dbc.revision,
            read(index) {
                const key = plotKey(handle, message.key ?? message.id, message.signals[index].name, dbc.revision);
                const snap = viewPaused ? sidebarSnapshot : null;
                return {
                    value: (snap?.values ?? signalLastValues).get(key), raw: (snap?.raw ?? signalLastRaw).get(key),
                    data: (snap?.payloads ?? signalLastPayload).get(key),
                    min: (snap?.min ?? signalMinValues).get(key), max: (snap?.max ?? signalMaxValues).get(key),
                };
            },
        }, button, message.signals.find(s => s.name === name));
    });
    tree.addEventListener("keydown", (e) => {
        if ((e.target as HTMLElement).closest(".dbc-inspect")) return;
        const target = (e.target as HTMLElement).closest<HTMLElement>("summary, .signal-row");
        if (!target || e.altKey || e.ctrlKey || e.metaKey) return;
        if (target.matches(".signal-row") && ["Enter", " "].includes(e.key)) {
            e.preventDefault();
            activate(target);
            return;
        }
        const visible = Array.from(tree.querySelectorAll<HTMLElement>("summary, .signal-row"))
            .filter(el => el.getClientRects().length > 0);
        const index = visible.indexOf(target);
        let next: HTMLElement | undefined;
        const group = target.parentElement as HTMLDetailsElement;
        if (e.key === "ArrowDown") next = visible[Math.min(index + 1, visible.length - 1)];
        else if (e.key === "ArrowUp") next = visible[Math.max(0, index - 1)];
        else if (e.key === "Home") next = visible[0];
        else if (e.key === "End") next = visible[visible.length - 1];
        else if (e.key === "ArrowRight") {
            if (target.matches("summary") && !group.open) group.open = true;
            else if (target.matches("summary") && group.contains(visible[index + 1])) next = visible[index + 1];
        } else if (e.key === "ArrowLeft") {
            if (target.matches("summary") && group.open) group.open = false;
            else next = target.parentElement?.closest("details")?.querySelector<HTMLElement>(":scope > summary") ?? undefined;
            if (next === target) next = group.parentElement?.closest("details")?.querySelector<HTMLElement>(":scope > summary") ?? undefined;
        } else return;
        e.preventDefault();
        next?.focus();
    });
    tree.addEventListener("dragstart", (e) => {
        const target = e.target as HTMLElement;
        const row = target.closest<HTMLElement>(".signal-row");
        if (row) {
            const found = sigFromRow(row);
            if (!found) { e.preventDefault(); return; }
            const payload: DragSignal = {
                channel: found.handle,
                messageId: found.sig.message_id,
                signalName: found.sig.name,
            };
            e.dataTransfer!.setData("application/can-signal", JSON.stringify(payload));
            e.dataTransfer!.effectAllowed = "copy";
            return;
        }
        const summary = target.closest<HTMLElement>(".msg-group > summary");
        if (summary) {
            const found = msgFromSummary(summary);
            if (!found) { e.preventDefault(); return; }
            const payload: DragMessage = {
                channel: found.handle,
                messageId: found.msg.key ?? found.msg.id,
            };
            e.dataTransfer!.setData("application/can-message", JSON.stringify(payload));
            e.dataTransfer!.effectAllowed = "copy";
        }
    });
    const activate = (target: HTMLElement) => {
        const row = target.closest<HTMLElement>(".signal-row");
        if (row) {
            const found = sigFromRow(row);
            if (!found) return;
            const activeTab = tabs.activeTab;
            if (activeTab === "plot") {
                const pane = plotPanes[0] ?? createPlotPane();
                addSignalToPane(pane, found.handle, found.sig);
            } else if (activeTab === "simulate") {
                addSimSignal(found.handle, found.sig);
            }
            return;
        }
        const summary = target.closest<HTMLElement>(".msg-group > summary");
        if (summary) {
            const found = msgFromSummary(summary);
            if (!found) return;
            const activeTab = tabs.activeTab;
            if (activeTab === "plot") {
                const pane = plotPanes[0] ?? createPlotPane();
                addMessageSignalsToPane(pane, found.handle, found.msg);
            } else if (activeTab === "simulate") {
                addSimMessage(found.handle, found.msg);
            }
        }
    };
    tree.addEventListener("dblclick", e => {
        if (!(e.target as HTMLElement).closest(".dbc-inspect")) activate(e.target as HTMLElement);
    });
}

// A lone signal, a whole message, or a signal dragged off another pane's
// legend are all draggable; drop targets accept any of the three.
function isCanDragEvent(e: DragEvent): boolean {
    const types = e.dataTransfer?.types;
    return !!types && (types.includes("application/can-signal") || types.includes("application/can-message") || types.includes("application/can-plot-move"));
}

function setupPaneDrop(el: HTMLElement, pane: PlotPane) {
    let dragDepth = 0;
    el.addEventListener("dragenter", (e) => {
        if (!isCanDragEvent(e)) return;
        e.preventDefault();
        if (++dragDepth === 1) el.classList.add("drag-over");
    });
    el.addEventListener("dragover", (e) => {
        if (!isCanDragEvent(e)) return;
        e.preventDefault();
        e.dataTransfer!.dropEffect = e.dataTransfer!.types.includes("application/can-plot-move") ? "move" : "copy";
    });
    el.addEventListener("dragleave", () => {
        if (--dragDepth === 0) el.classList.remove("drag-over");
    });
    el.addEventListener("drop", (e) => {
        e.preventDefault();
        dragDepth = 0;
        el.classList.remove("drag-over");
        const moveData = parsePlotMove(e);
        if (moveData) {
            const source = plotPanes.find(p => p.id === moveData.paneId);
            if (source) moveSigBetweenPanes(source, pane, moveData.key);
            return;
        }
        const msgData = parseDragMessage(e);
        if (msgData) { addMessageSignalsToPane(pane, msgData.channel, msgData.msg); return; }
        const data = parseDragSignal(e);
        if (data) addSignalToPane(pane, data.channel, data.sig);
    });
}

function setupDropZone() {
    const zone = viewElement("drop-zone-new")!;
    let dragDepth = 0;
    zone.addEventListener("dragenter", (e) => {
        if (!isCanDragEvent(e)) return;
        e.preventDefault();
        if (++dragDepth === 1) zone.classList.add("drag-over");
    });
    zone.addEventListener("dragover", (e) => {
        if (!isCanDragEvent(e)) return;
        e.preventDefault();
        e.dataTransfer!.dropEffect = e.dataTransfer!.types.includes("application/can-plot-move") ? "move" : "copy";
    });
    zone.addEventListener("dragleave", () => {
        if (--dragDepth === 0) zone.classList.remove("drag-over");
    });
    zone.addEventListener("drop", (e) => {
        e.preventDefault();
        dragDepth = 0;
        zone.classList.remove("drag-over");
        const moveData = parsePlotMove(e);
        if (moveData) {
            const source = plotPanes.find(p => p.id === moveData.paneId);
            if (source) moveSigBetweenPanes(source, createPlotPane(), moveData.key);
            return;
        }
        const msgData = parseDragMessage(e);
        if (msgData) { addMessageToNewPane(msgData.channel, msgData.msg); return; }
        const data = parseDragSignal(e);
        if (!data) return;
        const pane = createPlotPane();
        addSignalToPane(pane, data.channel, data.sig);
    });
}

function setupSimDrop() {
    const zone = viewElement("drop-zone-sim")!;
    let dragDepth = 0;
    zone.addEventListener("dragenter", (e) => {
        if (!isCanDragEvent(e)) return;
        e.preventDefault();
        if (++dragDepth === 1) zone.classList.add("drag-over");
    });
    zone.addEventListener("dragover", (e) => {
        if (!isCanDragEvent(e)) return;
        e.preventDefault();
        e.dataTransfer!.dropEffect = "copy";
    });
    zone.addEventListener("dragleave", () => {
        if (--dragDepth === 0) zone.classList.remove("drag-over");
    });
    zone.addEventListener("drop", (e) => {
        e.preventDefault();
        dragDepth = 0;
        zone.classList.remove("drag-over");
        const msgData = parseDragMessage(e);
        if (msgData) { addSimMessage(msgData.channel, msgData.msg); return; }
        const data = parseDragSignal(e);
        if (data) addSimSignal(data.channel, data.sig);
    });
}

// ── App state ─────────────────────────────────────────────────────────────────

// Single source of truth: u32 handle → everything we track about that channel.
const channels = new Map<number, Channel>();
// Available hardware interfaces populated when the "Add Channel" dialog opens.
let availableIfaces: ChannelInfo[] = [];

// Operating name for a channel: the custom display name when set, else the
// hardware interface name.
function channelName(handle: number): string {
    const ch = channels.get(handle);
    return ch ? (ch.config.display_name || (ch.info.backend === "none" ? "Unassigned" : ch.info.name)) : String(handle);
}
const signalLastValues = new Map<string, number>();
const signalLastRaw = new Map<string, number>();
// Only wide integers and floats need the original bytes for exact raw readout.
const signalLastPayload = new Map<string, number[]>();
const signalLastSequences = new Map<string, number>();
const signalMinValues = new Map<string, number>();
const signalMaxValues = new Map<string, number>();
// A shared message can have a visible signal row under each transmitting ECU.
const signalValueEls = new Map<string, { value: HTMLElement; range: HTMLElement }[]>();
// Keep the definition with each visible VAL_ table for exact raw lookups.
const signalEnums = new Map<string, DbcSignal>();
// Unit per sidebar-visible signal (plotKey → unit); frame events no longer carry it.
const signalUnits = new Map<string, string>();
// Copies of the DBCs and signal value maps taken when the view is paused. Signal rows
// built while paused (the tree populates lazily on expand) read from these so
// they show pause-time values; live tracking continues in the maps above.
interface SidebarSnapshot {
    dbcs: Map<number, ParsedDbc | null>;
    values: Map<string, number>;
    raw: Map<string, number>;
    payloads: Map<string, number[]>;
    min: Map<string, number>;
    max: Map<string, number>;
}
let sidebarSnapshot: SidebarSnapshot | null = null;
let selectedChannel: number | null = null;

// Sidebar value text: physical value plus its DBC named value when the raw value
// maps to one (e.g. "3 (Third)").
function sidebarValueText(key: string, value: number, unit: string, snapshot?: SidebarSnapshot | null): string {
    const base = formatSigValue(value, unit);
    const sig = signalEnums.get(key);
    if (sig) {
        const raw = (snapshot?.raw ?? signalLastRaw).get(key);
        const data = (snapshot?.payloads ?? signalLastPayload).get(key);
        const label = enumLabelForRaw(sig, rawReading(sig, raw, data));
        if (label) return `${base} (${label})`;
    }
    return base;
}

// ── Auto-save / session restore ───────────────────────────────────────────────

let sessionFilePath: string | null = null;
let autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
let sessionSaveQueue = Promise.resolve();
let failedSessionSave: { path: string; project: Project } | null = null;

function queueSessionSave(path: string, project: Project) {
    sessionSaveQueue = sessionSaveQueue.then(async () => {
        try {
            await invoke("save_project", { path, project });
            failedSessionSave = null;
        } catch (e) {
            failedSessionSave = { path, project };
            log("warn", `Session auto-save failed: ${e}`);
        }
    });
}

// A successful Open or Save supersedes any pending autosave of older settings.
function syncSavedSession(project: Project) {
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
    if (sessionFilePath) queueSessionSave(sessionFilePath, project);
}

async function flushSessionAutosave() {
    if (!restoringProject && sessionFilePath && autoSaveTimer !== null) {
        clearTimeout(autoSaveTimer);
        autoSaveTimer = null;
        queueSessionSave(sessionFilePath, buildProject());
    }
    await sessionSaveQueue;
}

let projectDirty = false;
let restoringProject = true;
let projectRevision = 0;
function scheduleAutoSave(reason: string) {
    if (import.meta.env.DEV) {
        // stack[0] = "Error", [1] = scheduleAutoSave itself, [2] = the caller.
        const caller = new Error().stack?.split("\n")[2]?.trim().replace(/^at\s+/, "") ?? "unknown";
        log("debug", `Autosave scheduled: ${reason} (${caller})`);
    }
    if (!sessionFilePath || restoringProject) return;
    const revision = ++projectRevision;
    const path = sessionFilePath;
    const project = buildProject();
    projectDirty = true;
    updateWindowTitle();

    // Derive dirty state from an actual content comparison against the saved
    // project file, rather than assuming every edit leaves the project
    // unsaved — e.g. an edit that's undone back to the saved state shouldn't
    // keep the title's dirty marker lit.
    if (projectPath) {
        invoke<boolean>("project_has_changes", { path: projectPath, project })
            .then(changed => { if (revision === projectRevision) { projectDirty = changed; updateWindowTitle(); } })
            .catch(e => log("debug", `Dirty check failed: ${e}`));
    } else {
        projectDirty = true;
        updateWindowTitle();
    }

    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(() => {
        autoSaveTimer = null;
        queueSessionSave(path, project);
    }, 1000);
}
let projectPath: string | null = null;
let lastProjectIndexPath: string | null = null;

function persistLastProjectPath(path: string) {
    if (lastProjectIndexPath)
        invoke("write_text_file", { path: lastProjectIndexPath, content: path })
            .catch(e => log("debug", `Failed to record last project path: ${e}`));
}

function recentProjectPaths(paths: unknown): string[] {
    if (!Array.isArray(paths)) return [];
    const valid = paths.filter((path): path is string => typeof path === "string" && path.trim().length > 0);
    return [...new Set(valid)].slice(0, 10);
}

async function setRecentProjects(paths: string[]) {
    const recent = recentProjectPaths(paths);
    preferences.recentProjects = recent;
    renderRecentProjects();
    // A newer history change queues its own write and supersedes this one.
    if (!await savePreferences() && preferences.recentProjects === recent) {
        log("warn", "Could not save recent projects. The previous list may return after restart.");
    }
}

function rememberProject(path: string) {
    const recent = preferences.recentProjects ?? [];
    if (recent[0] !== path) void setRecentProjects([path, ...recent]);
}

function renderRecentProjects() {
    const list = document.getElementById("recent-project-list")!;
    const recent = preferences.recentProjects ?? [];
    (document.getElementById("open-recent") as HTMLButtonElement).disabled = recent.length === 0;
    list.replaceChildren();
    for (const path of recent) {
        const button = document.createElement("button");
        button.className = "menu-action";
        button.dataset.projectPath = path;
        button.title = path;
        const name = document.createElement("span");
        const directory = document.createElement("span");
        directory.className = "recent-directory";
        // Native dialogs return absolute paths. Backslashes can be part of a Unix filename.
        const slash = path.lastIndexOf("/");
        const separator = path.startsWith("/") ? slash : Math.max(slash, path.lastIndexOf("\\"));
        name.textContent = path.slice(separator + 1);
        const folder = document.createElement("bdi");
        folder.textContent = path.slice(0, separator + 1);
        directory.append(folder);
        button.append(name, directory);
        list.append(button);
    }
}

// ── Channel dialog ────────────────────────────────────────────────────────────

type DialogMode = "add" | "edit";
let dialogMode: DialogMode = "add";
let dialogEditTarget: number | null = null;
let dialogPendingDbc: string | null = null;
let channelDialogGeneration = 0;

function setDbcLabel(path: string | null) {
    const lbl = document.getElementById("lbl-dbc-path")!;
    lbl.textContent = path ? path.split(/[/\\]/).pop()! : "No DBC selected";
    lbl.title = path ?? "";
    (document.getElementById("btn-clear-dbc") as HTMLButtonElement).disabled = !path;
}

function getBitrateFromDialog(field: "bitrate" | "data-bitrate" = "bitrate"): number | null {
    if (dialogExternalTiming) return null;
    const selection = (document.getElementById(`select-${field}`) as HTMLSelectElement).value;
    if (selection === "custom") return (document.getElementById(`input-${field}-custom`) as HTMLInputElement).valueAsNumber;
    return Number(selection);
}

function getProtocolFromDialog(): string | null {
    return (document.getElementById("select-protocol") as HTMLSelectElement).value || null;
}

function setProtocolInDialog(protocol: string | null) {
    (document.getElementById("select-protocol") as HTMLSelectElement).value = protocol ?? "";
}

function getListenOnlyFromDialog(): boolean {
    return (document.getElementById("input-listen-only") as HTMLInputElement).checked;
}

function setListenOnlyInDialog(listenOnly: boolean) {
    (document.getElementById("input-listen-only") as HTMLInputElement).checked = listenOnly;
}

function setBitrateInDialog(bitrate: number | null, field: "bitrate" | "data-bitrate" = "bitrate") {
    const select = document.getElementById(`select-${field}`) as HTMLSelectElement;
    const custom = document.getElementById(`input-${field}-custom`) as HTMLInputElement;
    const rate = String(bitrate ?? (field === "bitrate" ? 500_000 : 2_000_000));
    const preset = Array.from(select.options).some(option => option.value === rate);
    select.value = preset ? rate : "custom";
    custom.value = preset ? "" : rate;
}

let dialogExternalTiming = false;
let dialogCanMode: FrameFormat = "classical";
let dialogTimingInterface: Pick<ChannelInfo, "backend" | "name"> | null = null;
let dialogTimingKey: string | null = null;
let dialogCalculatedTiming: CalculatedTiming | undefined;
let dialogCalculatedTimingUnavailable = false;
let timingOptionsRequest = 0;
let timingOptionsTimer: ReturnType<typeof setTimeout> | undefined;

function setChannelTimingInDialog(config?: ChannelConfig) {
    dialogTimingKey = null;
    dialogCalculatedTiming = config?.timing?.calculated;
    dialogCanMode = config?.mode ?? "classical";
    (document.getElementById("select-can-mode") as HTMLSelectElement).value = dialogCanMode;
    setBitrateInDialog(config?.data_bitrate ?? null, "data-bitrate");
    (document.getElementById("advanced-timing") as HTMLDetailsElement).open = false;
    for (const phase of ["nominal", "data"] as const) {
        const point = config?.timing?.[phase]?.sample_point;
        (document.getElementById(`input-${phase}-sample-point`) as HTMLInputElement).value = point == null ? "" : String(point / 10);
        (document.getElementById(`input-${phase}-sjw`) as HTMLInputElement).value = config?.timing?.[phase]?.sjw?.toString() ?? "";
    }
}

function readTimingTargetsFromDialog(mode: FrameFormat): ChannelTiming {
    const timing: ChannelTiming = {};
    for (const phase of ["nominal", "data"] as const) {
        if (phase === "data" && mode !== "fd") continue;
        const point = document.getElementById(`input-${phase}-sample-point`) as HTMLInputElement;
        const width = document.getElementById(`input-${phase}-sjw`) as HTMLInputElement;
        const samplePoint = point.value === "" ? undefined : Math.round(point.valueAsNumber * 10);
        const sjw = width.value === "" ? undefined : width.valueAsNumber;
        if (samplePoint !== undefined || sjw !== undefined) timing[phase] = { sample_point: samplePoint, sjw };
    }
    return timing;
}

function updateChannelTimingInDialog() {
    const nominal = document.getElementById("select-bitrate") as HTMLSelectElement;
    const custom = document.getElementById("input-bitrate-custom") as HTMLInputElement;
    const showCustom = !dialogExternalTiming && nominal.value === "custom";
    nominal.disabled = dialogExternalTiming;
    custom.disabled = !showCustom;
    custom.hidden = !showCustom;
    const mode = document.getElementById("select-can-mode") as HTMLSelectElement;
    const hidden = mode.value !== "fd" || mode.options[1].disabled || dialogExternalTiming;
    document.getElementById("row-data-bitrate")!.hidden = hidden;
    const dataBitrate = document.getElementById("select-data-bitrate") as HTMLSelectElement;
    dataBitrate.disabled = hidden;
    const customData = document.getElementById("input-data-bitrate-custom") as HTMLInputElement;
    customData.hidden = hidden || dataBitrate.value !== "custom";
    customData.disabled = customData.hidden;
    const nominalRate = getBitrateFromDialog() || 0;
    for (const option of Array.from(dataBitrate.options)) {
        if (option.value !== "custom") {
            option.disabled = Number(option.value) < nominalRate;
        }
    }
    const advancedHidden = Boolean(document.getElementById("row-advanced-timing")!.hidden);
    document.getElementById("row-advanced-data-timing")!.hidden = hidden;
    let validTargets = true;
    for (const phase of ["nominal", "data"] as const) {
        for (const field of ["sample-point", "sjw"]) {
            const input = document.getElementById(`input-${phase}-${field}`) as HTMLInputElement;
            input.disabled = advancedHidden || (phase === "data" && hidden);
            if (!input.disabled && !input.validity.valid) validTargets = false;
        }
    }
    const targets = readTimingTargetsFromDialog(hidden ? "classical" : "fd");
    const key = JSON.stringify([dialogTimingInterface, mode.value, nominalRate, hidden ? null : getBitrateFromDialog("data-bitrate"), targets, validTargets]);
    const changed = dialogTimingKey !== key;
    if (dialogTimingKey !== null && changed) dialogCalculatedTiming = undefined;
    if (changed || !dialogCalculatedTiming) dialogCalculatedTimingUnavailable = false;
    dialogTimingKey = key;
    document.getElementById("btn-clear-timing-option")!.hidden = !dialogCalculatedTiming;
    const status = document.getElementById("advanced-timing-status")!;
    let timingSummary = targets.nominal || targets.data ? "Overrides set" : "Automatic";
    if (dialogCalculatedTiming) timingSummary = dialogCalculatedTimingUnavailable ? "Selected option unavailable" : "Calculated option selected";
    if (status.textContent !== timingSummary) status.textContent = timingSummary;
    document.getElementById("error-can-timing")!.textContent = "";
    if (changed) scheduleTimingOptions();
}

function updateChannelInterfaceInDialog(backend: string, name: string, capabilities?: ChannelCapabilities | null, preserveConfiguredFd = false) {
    const remote = backend === "socketcand";
    const vcan = backend === "socketcan" && (capabilities?.external_timing ?? name.startsWith("vcan"));
    dialogExternalTiming = remote || vcan;
    dialogTimingInterface = !dialogExternalTiming && ["socketcan", "kvaser", "pcan"].includes(backend) ? { backend, name } : null;
    document.getElementById("row-bitrate")!.style.display = dialogExternalTiming ? "none" : "";
    document.getElementById("row-advanced-timing")!.hidden = !dialogTimingInterface;
    const mode = document.getElementById("select-can-mode") as HTMLSelectElement;
    if (!mode.options[1].disabled) dialogCanMode = mode.value === "fd" ? "fd" : "classical";
    mode.options[1].disabled = capabilities?.fd === false && !preserveConfiguredFd;
    mode.value = mode.options[1].disabled ? "classical" : dialogCanMode;
    document.getElementById("hint-can-mode")!.textContent = capabilities?.fd_limitation
        ?? (remote ? "Timing is configured by the server. The Socketcand server and bus must both support CAN FD."
            : backend === "virtual" ? "Channels with the same bus number exchange frames in this app. Bitrates affect only the bus load estimate."
            : vcan ? "Virtual interface. Timing is managed by the operating system." : "");
    document.getElementById("label-listen-only")!.textContent = remote
        ? "Receive only · sending disabled, server ACK settings unchanged"
        : vcan || backend === "virtual" ? "Receive only · sending disabled"
            : "Silent · no ACKs or error flags, sending disabled";
    updateChannelTimingInDialog();
}

function scheduleTimingOptions() {
    clearTimeout(timingOptionsTimer);
    const request = ++timingOptionsRequest;
    const timingKey = dialogTimingKey;
    document.getElementById("timing-options-results")!.hidden = true;
    document.getElementById("timing-options-rows")!.replaceChildren();
    const status = document.getElementById("timing-options-status")!;
    if (!dialogTimingInterface || !(document.getElementById("dialog-channel") as HTMLDialogElement).open
        || !(document.getElementById("advanced-timing") as HTMLDetailsElement).open) {
        status.textContent = "";
        return;
    }
    status.textContent = "Updating timing options…";
    // Let a burst of keystrokes settle before querying the adapter again.
    timingOptionsTimer = setTimeout(() => { void refreshTimingOptions(request, timingKey); }, 150);
}

function timingOptionMatches(option: CalculatedTiming, saved: CalculatedTiming): boolean {
    const samePhase = (a: BitTiming | null, b: BitTiming | null) => a === b || Boolean(a && b
        && a.bitrate === b.bitrate && a.brp === b.brp && a.tseg1 === b.tseg1 && a.tseg2 === b.tseg2 && a.sjw === b.sjw);
    return option.clock_hz === saved.clock_hz && samePhase(option.nominal, saved.nominal) && samePhase(option.data, saved.data);
}

async function refreshTimingOptions(request: number, timingKey: string | null) {
    const current = () => request === timingOptionsRequest && timingKey === dialogTimingKey
        && (document.getElementById("dialog-channel") as HTMLDialogElement).open
        && (document.getElementById("advanced-timing") as HTMLDetailsElement).open;
    if (!current() || !dialogTimingInterface) return;
    const status = document.getElementById("timing-options-status")!;
    const results = document.getElementById("timing-options-results")!;
    const preview = document.getElementById("select-timing-options-phase") as HTMLSelectElement;
    const rows = document.getElementById("timing-options-rows")!;
    const mode: FrameFormat = (document.getElementById("select-can-mode") as HTMLSelectElement).value === "fd" ? "fd" : "classical";
    const bitrate = getBitrateFromDialog();
    const dataBitrate = mode === "fd" ? getBitrateFromDialog("data-bitrate") : null;
    if (bitrate === null || !Number.isInteger(bitrate) || bitrate < 1 || bitrate > 0xFFFFFFFF
        || (dataBitrate !== null && (!Number.isInteger(dataBitrate) || dataBitrate < bitrate || dataBitrate > 0xFFFFFFFF))) {
        status.textContent = "Enter valid bitrates to see available timing options.";
        return;
    }
    for (const input of document.querySelectorAll<HTMLInputElement>('#advanced-timing input[type="number"]:not(:disabled)')) {
        if (!input.validity.valid) {
            status.textContent = "Enter a valid sample point and SJW, or leave them blank for automatic timing.";
            return;
        }
    }
    status.textContent = "Calculating timing options…";
    try {
        const options = await invoke<CalculatedTiming[]>("timing_options", {
            ...dialogTimingInterface, mode, bitrate, dataBitrate, timing: readTimingTargetsFromDialog(mode),
        });
        if (!current()) return;
        const selectedOption = () => {
            const saved = dialogCalculatedTiming;
            return saved ? options.findIndex(option => timingOptionMatches(option, saved)) : -1;
        };
        const unavailable = dialogCalculatedTiming !== undefined && selectedOption() === -1;
        if (unavailable !== dialogCalculatedTimingUnavailable) {
            dialogCalculatedTimingUnavailable = unavailable;
            updateChannelTimingInDialog();
        }
        if (!options.length) {
            status.textContent = "No options match these bitrates and targets. You can adjust the targets or leave them blank.";
            return;
        }
        const render = () => {
            const selected = selectedOption();
            rows.replaceChildren();
            options.forEach((option, index) => {
                const phase = preview.value === "data" ? option.data! : option.nominal;
                const samplePoint = 100 * (1 + phase.tseg1) / (1 + phase.tseg1 + phase.tseg2);
                const tqNs = 1_000_000_000 * phase.brp / option.clock_hz;
                const clockMhz = option.clock_hz / 1_000_000;
                const referenceClock = dialogTimingInterface?.backend === "kvaser" && mode === "classical" && clockMhz === 8;
                const row = rows.appendChild(document.createElement("tr"));
                const first = row.insertCell();
                const label = first.appendChild(document.createElement("label"));
                const radio = label.appendChild(document.createElement("input"));
                radio.type = "radio";
                radio.name = "calculated-timing";
                radio.checked = index === selected;
                radio.setAttribute("aria-label", `Option ${index + 1}`);
                radio.onchange = () => {
                    if (!current()) return;
                    dialogCalculatedTiming = option;
                    dialogCalculatedTimingUnavailable = false;
                    updateChannelTimingInDialog();
                };
                row.addEventListener("click", e => {
                    if (!(e.target as HTMLElement).closest("label")) {
                        radio.focus({ preventScroll: true });
                        radio.click();
                    }
                });
                label.append(String(index + 1));
                for (const value of [
                    referenceClock ? `${clockMhz} (reference)` : clockMhz, phase.bitrate.toLocaleString(), `${samplePoint.toFixed(2)}%`,
                    Number(tqNs.toFixed(3)), phase.brp, phase.tseg1, phase.tseg2, phase.sjw,
                ]) row.insertCell().textContent = String(value);
            });
        };
        if (mode !== "fd") preview.value = "nominal";
        document.getElementById("row-timing-options-phase")!.hidden = mode !== "fd";
        preview.onchange = render;
        render();
        status.textContent = "";
        results.hidden = false;
    } catch (error) {
        if (!current()) return;
        const heading = document.createElement("strong");
        heading.textContent = "The timing table can’t be shown for this interface.";
        const reason = error instanceof Error ? error.message : String(error);
        status.replaceChildren(
            heading, document.createElement("br"), reason, document.createElement("br"),
            "You can still enter a sample point or SJW above, or leave those fields blank for automatic timing.",
        );
    }
}

function setSocketcandAddressError(message: string) {
    const input = document.getElementById("input-socketcand") as HTMLInputElement;
    input.setAttribute("aria-invalid", String(Boolean(message)));
    document.getElementById("error-socketcand")!.textContent = message;
    if (message) input.focus();
}

async function openChannelDialog(mode: DialogMode, handle?: number) {
    if (restoringProject) return;
    const opener = document.activeElement as HTMLElement | null;
    const channel = handle === undefined ? undefined : channels.get(handle);
    const generation = ++channelDialogGeneration;
    const ifaces = await invoke<ChannelInfo[]>("list_can_interfaces").catch(() => []);
    if (generation !== channelDialogGeneration || restoringProject || appRunning || startingCapture || stoppingCapture) return;
    if (mode === "edit" && (!channel || channels.get(handle!) !== channel)) return;
    availableIfaces = ifaces;
    dialogMode = mode;
    dialogEditTarget = handle ?? null;

    const dialog = document.getElementById("dialog-channel") as HTMLDialogElement;
    const title = document.getElementById("dialog-channel-title")!;
    const applyBtn = document.getElementById("btn-channel-apply")!;
    const ifaceRow = document.getElementById("row-iface")!;
    const sel = document.getElementById("select-iface") as HTMLSelectElement;

    const nameInput = document.getElementById("input-channel-name") as HTMLInputElement;
    const socketcandInput = document.getElementById("input-socketcand") as HTMLInputElement;
    socketcandInput.value = "";
    socketcandInput.oninput = () => setSocketcandAddressError("");

    document.getElementById("row-socketcand")!.style.display = "none";
    setSocketcandAddressError("");
    if (mode === "add") {
        title.textContent = "Add CAN channel";
        applyBtn.textContent = "Add channel";
        ifaceRow.style.display = "";
        sel.innerHTML = "";
        sel.onchange = null;
        dialogPendingDbc = null;
        setDbcLabel(null);
        setBitrateInDialog(500000);
        setChannelTimingInDialog();
        setProtocolInDialog(null);
        setListenOnlyInDialog(false);
        nameInput.value = "";
        nameInput.placeholder = "Uses interface name";
        // Filter out interfaces already configured.
        const configured = new Set([...channels.values()].map(c => `${c.info.backend}:${c.info.name}`));
        // Keep each option tied to its backend, even when interface names coincide.
        const byBackend = new Map<string, string[]>();
        for (const [index, iface] of ifaces.entries()) {
            if (configured.has(`${iface.backend}:${iface.name}`)) continue;
            const group = byBackend.get(iface.backend) ?? [];
            group.push(`<option value="${index}">${escapeHtml(iface.name)}</option>`);
            byBackend.set(iface.backend, group);
        }
        sel.innerHTML = [...byBackend.entries()]
            .map(([backend, options]) => `<optgroup label="${escapeHtml(backend)}">${options.join("")}</optgroup>`)
            .join("");

        sel.insertAdjacentHTML("beforeend", '<option value="__socketcand__">Socketcand (TCP)...</option>');
        const updateSocketcand = () => {
            const remote = sel.value === "__socketcand__";
            document.getElementById("row-socketcand")!.style.display = remote ? "" : "none";
            if (!remote) setSocketcandAddressError("");
            const iface = sel.value === "" ? undefined : ifaces[Number(sel.value)];
            updateChannelInterfaceInDialog(remote ? "socketcand" : iface?.backend ?? "", iface?.name ?? "", iface?.capabilities);
        };
        sel.onchange = updateSocketcand;
        updateSocketcand();
    } else {
        const ch = channel!;
        const hwName = ch?.info.backend === "none" ? "Unassigned" : ch?.info.name ?? String(handle!);
        title.textContent = `Channel: ${channelName(handle!)}`;
        applyBtn.textContent = "Save changes";
        ifaceRow.style.display = "";
        if (ch && ch.info.backend !== "none" && !availableIfaces.some(i => i.backend === ch.info.backend && i.name === ch.info.name)) availableIfaces.push(ch.info);
        sel.innerHTML = '<option value="">No hardware channel</option>' + availableIfaces.map((i, index) =>
            `<option value="${index}">${escapeHtml(i.name)} (${escapeHtml(i.backend)})</option>`).join("");
        sel.insertAdjacentHTML("beforeend", '<option value="__socketcand__">Socketcand (TCP)...</option>');
        sel.value = ch?.info.backend === "none" ? "" : String(availableIfaces.findIndex(i => i.backend === ch?.info.backend && i.name === ch?.info.name));
        const socketcandDrafts = new Map<string, string>();
        let selectedSocketcand: string | undefined;
        const updateAssignment = () => {
            const iface = sel.value === "" ? undefined : availableIfaces[Number(sel.value)];
            const backend = sel.value === "__socketcand__" ? "socketcand" : iface?.backend ?? "none";
            document.getElementById("row-socketcand")!.style.display = backend === "socketcand" ? "" : "none";
            if (selectedSocketcand !== undefined) socketcandDrafts.set(selectedSocketcand, socketcandInput.value);
            selectedSocketcand = backend === "socketcand" ? sel.value : undefined;
            socketcandInput.value = selectedSocketcand === undefined
                ? "" : socketcandDrafts.get(selectedSocketcand) ?? iface?.name ?? "";
            setSocketcandAddressError("");
            // Driver support can change after a project was saved. Keep an
            // existing FD configuration editable when its assignment is unchanged.
            const preserveConfiguredFd = ch?.config.mode === "fd"
                && ch.info.backend === backend && ch.info.name === iface?.name;
            updateChannelInterfaceInDialog(backend, iface?.name ?? "", iface?.capabilities, preserveConfiguredFd);
        };
        sel.onchange = updateAssignment;
        dialogPendingDbc = ch?.config.dbc_path ?? null;
        setDbcLabel(dialogPendingDbc);
        setBitrateInDialog(ch?.config.bitrate ?? null);
        setChannelTimingInDialog(ch?.config);
        setProtocolInDialog(ch?.config.protocol ?? null);
        setListenOnlyInDialog(ch?.config.listen_only ?? false);
        updateAssignment();
        nameInput.value = ch?.config.display_name ?? "";
        nameInput.placeholder = hwName;
        selectChannel(handle!);
    }

    dialog.addEventListener("close", () => {
        if (document.activeElement !== document.body && !dialog.contains(document.activeElement)) return;
        const fallback = handle === undefined ? document.getElementById("btn-add-channel")
            : document.querySelector<HTMLElement>(`[data-channel-handle="${handle}"] .btn-edit-ch`);
        (opener?.isConnected ? opener : fallback ?? document.getElementById("btn-add-channel"))?.focus();
    }, { once: true });
    dialog.showModal();
}

// ── Sudo password ─────────────────────────────────────────────────────────────

function promptSudoPassword(): Promise<string | null> {
    return new Promise((resolve) => {
        const dialog = document.getElementById("dialog-sudo") as HTMLDialogElement;
        const input = document.getElementById("input-sudo-pw") as HTMLInputElement;
        const form = document.getElementById("form-sudo")!;
        const cancel = document.getElementById("btn-sudo-cancel")!;

        input.value = "";
        dialog.showModal();
        // Delay focus so the dialog is visible first
        setTimeout(() => input.focus(), 50);

        const done = (pw: string | null) => {
            input.value = "";
            form.removeEventListener("submit", onSubmit);
            cancel.removeEventListener("click", onCancel);
            dialog.close();
            resolve(pw);
        };
        const onSubmit = (e: Event) => { e.preventDefault(); done(input.value || null); };
        const onCancel = () => done(null);

        form.addEventListener("submit", onSubmit);
        cancel.addEventListener("click", onCancel);
    });
}

// Parse the channel's configured DBC into its `dbc` field so the signal tree is
// available before the channel is opened. No-op (clears dbc) when no DBC is set.
async function loadChannelDbc(handle: number): Promise<void> {
    const ch = channels.get(handle);
    if (!ch) return;
    sigKeyCache.delete(handle); // key tables are derived from the DBC being replaced
    pgnMapCache.delete(handle);
    if (!ch.config.dbc_path) { ch.dbc = null; return; }
    try {
        ch.dbc = await invoke<ParsedDbc>("parse_dbc", { channelHandle: handle, path: ch.config.dbc_path });
    } catch (e) {
        ch.dbc = null;
        log("error", `Failed to parse DBC: ${e}`);
    }
}

// Result of registerChannel: `handle` is set on success. On failure `error`
// says why, and `notFound` marks the "exists in no backend" case that should
// become a ghost; other failures (duplicate, backend error) should not.
interface RegisterResult { handle?: number; error?: string; notFound?: boolean; }

// Register `config`'s channel with the backend and store it in `channels`.
// Owns everything every create-site needs to agree on: the invoke, writing the
// resolved backend back into config (create_channel searches all backends, so
// it can differ from the hint), the Channel shape, and the DBC preload. The
// same config object is stored on the channel, so ghost promotion keeps its
// saved settings.
async function registerChannel(config: ChannelConfig): Promise<RegisterResult> {
    let created: CreatedChannel;
    try {
        created = await invoke<CreatedChannel>("create_channel", { backendName: config.backend, channelName: config.name });
    } catch (e) {
        const error = String(e);
        return { error, notFound: error.includes("not found in any backend") };
    }
    // create_channel returns the existing handle when the name resolves to an
    // already-registered channel; overwriting it would clobber its config.
    const existing = channels.get(created.handle);
    if (existing) {
        return { error: `'${config.name}' resolves to already-configured channel ${existing.info.backend}:${existing.info.name}` };
    }
    config.backend = created.backend;
    channels.set(created.handle, { info: { backend: created.backend, name: config.name, capabilities: created.capabilities }, config, dbc: null, open: false, available: created.available });
    // Push the custom name to the backend so CSV exports use it too.
    if (config.display_name) {
        await invoke("set_channel_display_name", { channelHandle: created.handle, displayName: config.display_name })
            .catch(e => log("error", `Failed to set channel name: ${e}`));
    }
    await loadChannelDbc(created.handle);
    return { handle: created.handle };
}

// Open a channel by its u32 handle. If root is required the Rust side emits
// "request-admin-password", the global listener shows the dialog, and open_channel
// unblocks automatically. Reopening during capture keeps retained frames and
// demotes retry failures to debug.
async function openChannelByHandle(handle: number, resumeCapture = false): Promise<boolean> {
    const ch = channels.get(handle);
    if (!ch || ch.config.enabled === false || ch.opening) return false;
    let completeOpening!: () => void;
    const finished = new Promise<void>(resolve => { completeOpening = resolve; });
    const opening: NonNullable<Channel["opening"]> = {
        failed: false,
        attempt: ++nextChannelOpenAttempt,
        frames: [],
        finished,
    };
    ch.opening = opening;
    try {
        // open_channel opens the hardware (using the channel's configured bitrate
        // and DBC path) and returns the DBC it parsed fresh from disk.
        const dbc = await invoke<ParsedDbc | null>("open_channel", {
            channelHandle: handle,
            bitrate: ch.config.bitrate ?? 500000,
            mode: ch.config.mode ?? "classical",
            dataBitrate: ch.config.data_bitrate ?? null,
            timing: ch.config.timing ?? null,
            listenOnly: ch.config.listen_only ?? false,
            dbcPath: ch.config.dbc_path ?? null,
            protocol: ch.config.protocol ?? null,
            resumeCapture,
            openAttempt: opening.attempt,
        });
        if (ch.opening !== opening) return false;
        if (opening.failed) {
            await failedChannelCloses.get(handle);
            if (ch.opening !== opening) return false;
        }
        // A Socketcand server may first come online on a recovery attempt.
        // Only a successful open associates this channel with the capture.
        const freshCapture = !ch.openedInCapture;
        const startupPending = startupFirstFrameSequence !== null;
        if (freshCapture) {
            if (!startupPending) ch.captureDbcs?.clear();
            ch.firstOpenAttempt = opening.attempt;
        }
        ch.openedInCapture = true;
        if (dbc && dbc.revision !== undefined) {
            const captureDbcs = ch.captureDbcs ??= new Map();
            ch.dbc = captureDbcs.get(dbc.revision) ?? dbc;
            captureDbcs.set(dbc.revision, ch.dbc);
        } else {
            ch.dbc = dbc ?? null;
        }
        sigKeyCache.delete(handle); // key tables are derived from the DBC just replaced
        pgnMapCache.delete(handle);
        ch.openAttempt = opening.attempt;
        if (ch.dbc && !startupPending) rebindChannelPlots(handle, ch.dbc, freshCapture);
        if (!opening.failed && !opening.stopping && channels.get(handle)?.config.enabled !== false) {
            ch.open = true;
            ch.error = null;
        }
    } catch (e) {
        if (ch.opening !== opening || opening.stopping) return false;
        const msg = String(e);
        if (msg === "Sudo authentication cancelled") {
            log("warn", "Cancelled — sudo password required.");
        } else {
            log(resumeCapture ? "debug" : "error", `Channel error: ${msg}`);
            ch.error = msg;
            renderChannelList();
        }
        return false;
    } finally {
        if (ch.opening === opening) delete ch.opening;
        completeOpening();
    }
    // RX can emit frames before the open response reaches the webview.
    // Release them after installing their DBC, even if RX has since failed.
    if (opening.frames.length) onCanFrameBatch(opening.frames);
    // Startup can retain frames and recover even if RX has already stopped.
    return true;
}

// ── Channel error handling / recovery ─────────────────────────────────────────
// A fatal "channel-error" means the channel's RX loop died (device unplugged,
// driver failure, bus-off). Close the dead half-open channel, badge it in the
// channel list, and — while capture is running — retry reopening in the
// background so replugging the device recovers without a manual restart.

const channelRecoveryTimers = new Map<number, ReturnType<typeof setTimeout>>();
const channelRecoveryTasks = new Map<number, Promise<void>>();
const failedChannelCloses = new Map<number, Promise<void>>();
const CHANNEL_RECOVERY_INTERVAL_MS = 5000;

async function onChannelError(ev: ChannelErrorEvent) {
    const ch = channels.get(ev.channel_handle);
    if (!ch || ch.config.enabled === false || (!appRunning && !startingCapture)) return;
    if (ev.open_attempt !== undefined && ev.open_attempt !== (ch.opening?.attempt ?? ch.openAttempt)) return;
    const name = channelName(ev.channel_handle);
    if (!ev.fatal) {
        // Debug only: bus trouble is continuously visible in the footer's
        // bus-stats chips (state dot, error counters, error frames), so a
        // failing bus shouldn't also flood the message log per send attempt.
        log("debug", `TX error on ${name}: ${ev.error}`);
        return;
    }
    if ((!ch.open && !ch.opening) || failedChannelCloses.has(ev.channel_handle)) return;
    if (ch.opening) ch.opening.failed = true;
    log("error", `Channel ${name} stopped receiving: ${ev.error}`);
    ch.error = ev.error;
    // Block new transmissions immediately and drain pending registrations before
    // closing, so a late IPC response cannot restore a dead periodic handle.
    ch.open = false;
    // Rust cancels active runs. Also clear rules still waiting for a peer to connect.
    responses.channelDisabled(ev.channel_handle);
    updateSimTxStatus();
    const socketcandAttempt = ch.info.backend === "socketcand" ? ev.open_attempt : undefined;
    const closing = closeFailedChannel(ev.channel_handle, socketcandAttempt);
    failedChannelCloses.set(ev.channel_handle, closing);
    try {
        await closing;
    } finally {
        failedChannelCloses.delete(ev.channel_handle);
    }
    if (!appRunning && startingCapture) {
        // A different channel may still be opening. Retry once capture is ready.
        await startingCapture.catch(() => {});
    }
    if (appRunning) scheduleChannelRecovery(ev.channel_handle);
}

async function closeFailedChannel(handle: number, socketcandAttempt?: number, throwOnError = false) {
    await Promise.all([...simEntries.values()]
        .filter(entry => entry.channel === handle)
        .map(entry => entry.operation?.catch(() => {})));
    // The RX thread is gone but the hardware handle is still registered as
    // open; close it so the next open starts from a clean state.
    try { await invoke("close_channel", { channelHandle: handle, socketcandAttempt }); }
    catch (e) {
        if (throwOnError) throw e;
        log("debug", `Close after channel error failed: ${e}`);
    }
    // The channel's backend periodics died with the hardware handle; clear the
    // stale registrations, otherwise recovery's startSim() bails on its
    // "already registered" guard and the entries never resume sending (and the
    // footer TX indicator would keep counting them).
    for (const entry of simEntries.values()) {
        if (entry.channel === handle) {
            entry.periodicHandle = null;
            delete entry.txError;
        }
    }
    updateSimTxStatus();
    renderChannelList();
}

function scheduleChannelRecovery(handle: number) {
    if (channels.get(handle)?.config.enabled === false) return;
    if (channelRecoveryTimers.has(handle) || channelRecoveryTasks.has(handle)) return;
    channelRecoveryTimers.set(handle, setTimeout(() => {
        channelRecoveryTimers.delete(handle);
        return attemptChannelRecovery(handle, true);
    }, CHANNEL_RECOVERY_INTERVAL_MS));
}

async function attemptChannelRecovery(handle: number, resumeCapture: boolean) {
    const task = recoverChannel(handle, resumeCapture);
    channelRecoveryTasks.set(handle, task);
    try {
        await task;
    } catch (e) {
        log("error", `Channel ${channelName(handle)} recovery failed: ${e}`);
    } finally {
        if (channelRecoveryTasks.get(handle) === task) {
            channelRecoveryTasks.delete(handle);
            const ch = channels.get(handle);
            if (appRunning && ch && ch.config.enabled !== false && !ch.open) scheduleChannelRecovery(handle);
        }
    }
}

async function recoverChannel(handle: number, resumeCapture: boolean) {
    await failedChannelCloses.get(handle);
    const ch = channels.get(handle);
    if (!appRunning || !ch || ch.config.enabled === false || ch.open) return;
    if (!await openChannelByHandle(handle, resumeCapture) || !ch.open || !appRunning) return;
    if (resumeCapture) log("info", `Channel ${channelName(handle)} recovered`);
    renderChannelList();
    reconcileSimMessages(handle);
    if (ch.dbc) {
        if (!viewPaused) renderDbcTree((document.getElementById("signal-search") as HTMLInputElement).value);
        await restoreProjectEntries();
    }
    // Re-register simulations the user kept armed while disconnected.
    for (const [key, entry] of simEntries) {
        if (entry.channel === handle && entry.running) await startSim(key);
    }
    await resumeIsoTpChannel(handle);
}

// Unique persisted identities keep unassigned channels distinct across project reloads.
async function changeChannelAssignment(handle: number, target: ChannelInfo | null, onError?: (message: string) => void): Promise<boolean> {
    const ch = channels.get(handle)!;
    if ((!target && ch.info.backend === "none") || (target?.backend === ch.info.backend && target?.name === ch.info.name)) return true;
    const conflicts = target ? [...channels].filter(([h, c]) => h !== handle && c.info.backend === target.backend && c.info.name === target.name) : [];
    if (conflicts.length && !await showConfirm(
        `${target!.name} is already configured for ${conflicts.map(([h]) => `"${channelName(h)}"`).join(", ")}. Continue and unassign the other channel?`, "Continue")) return false;
    const none = (): ChannelInfo => ({ backend: "none", name: crypto.randomUUID() });
    const assignments: [number, ChannelInfo][] = [[handle, target ?? none()], ...conflicts.map(([h]): [number, ChannelInfo] => [h, none()])];
    try {
        const available = await invoke<boolean[]>("assign_channels", { assignments });
        const ids = new Map(assignments.map(([h, info]) => [handleToId(h), `${info.backend}:${info.name}`]));
        for (const [index, [h, info]] of assignments.entries()) {
            const channel = channels.get(h)!;
            channel.info = info;
            channel.config.name = info.name;
            channel.config.backend = info.backend;
            channel.available = available[index];
            channel.error = null;
        }
        for (const signals of pendingPaneSignals) for (const signal of signals) signal.channel = ids.get(signal.channel) ?? signal.channel;
        for (const entry of pendingSimMessages) entry.channel = ids.get(entry.channel) ?? entry.channel;
        for (const entry of simEntries.values()) if (entry.kind === "raw" && entry.pendingChannelId) entry.pendingChannelId = ids.get(entry.pendingChannelId) ?? entry.pendingChannelId;
        remapIsoTpChannel(ids);
        responses.remap(ids);
        await restoreUdsTargets(ids);
        return true;
    } catch (e) {
        if (onError) onError(String(e));
        else log("error", `Failed to change hardware channel: ${e}`);
        return false;
    }
}

let applyingChannelDialog = false;
async function applyChannelDialog() {
    if (applyingChannelDialog) return;
    const apply = document.getElementById("btn-channel-apply") as HTMLButtonElement;
    const cancel = document.getElementById("btn-channel-cancel") as HTMLButtonElement;
    // Keep project and capture actions behind the modal until the backend update completes.
    applyingChannelDialog = true;
    apply.disabled = true;
    cancel.disabled = true;
    try {
        await saveChannelDialog();
    } finally {
        applyingChannelDialog = false;
        apply.disabled = false;
        cancel.disabled = false;
        const dialog = document.getElementById("dialog-channel") as HTMLDialogElement;
        if (dialog.open && !dialog.contains(document.activeElement)) apply.focus();
    }
}

async function saveChannelDialog() {
    const dialog = document.getElementById("dialog-channel") as HTMLDialogElement;
    const generation = channelDialogGeneration;
    const current = () => dialog.open && generation === channelDialogGeneration;
    const bitrate = getBitrateFromDialog();
    const modeSelect = document.getElementById("select-can-mode") as HTMLSelectElement;
    const mode: FrameFormat = modeSelect.value === "fd" ? "fd" : "classical";
    if (mode === "fd" && modeSelect.options[1].disabled) {
        modeSelect.focus();
        return;
    }
    const dataBitrate = mode === "fd" ? getBitrateFromDialog("data-bitrate") : null;
    const timingError = document.getElementById("error-can-timing")!;
    timingError.textContent = "";
    if (!dialogExternalTiming) {
        if (bitrate === null || !Number.isInteger(bitrate) || bitrate < 1 || bitrate > 0xFFFFFFFF) {
            timingError.textContent = "Enter a whole-number nominal bitrate from 1 to 4,294,967,295.";
            document.getElementById("input-bitrate-custom")!.focus();
            return;
        }
        if (dataBitrate !== null && (!Number.isInteger(dataBitrate) || dataBitrate < bitrate || dataBitrate > 0xFFFFFFFF)) {
            timingError.textContent = "Enter a whole-number data bitrate up to 4,294,967,295, at least as high as the nominal bitrate.";
            const dataSelect = document.getElementById("select-data-bitrate") as HTMLSelectElement;
            (dataSelect.value === "custom" ? document.getElementById("input-data-bitrate-custom")! : dataSelect).focus();
            return;
        }
    }
    let timing: ChannelTiming = {};
    if (!document.getElementById("row-advanced-timing")!.hidden) {
        const targets = readTimingTargetsFromDialog(mode);
        const selected = dialogCalculatedTiming;
        if (selected && dialogTimingInterface) {
            const timingKey = dialogTimingKey;
            // The live table only refreshes while expanded. Check exact timing
            // on save even if the table is collapsed or still loading.
            const options = await invoke<CalculatedTiming[]>("timing_options", {
                ...dialogTimingInterface, mode, bitrate, dataBitrate, timing: targets,
            }).catch(() => undefined);
            if (!current() || timingKey !== dialogTimingKey || selected !== dialogCalculatedTiming) return;
            if (options) {
                dialogCalculatedTimingUnavailable = !options.some(option => timingOptionMatches(option, selected));
            } else {
                // Allow edits to an offline channel with saved exact timing. A
                // new selection needs a successful check before it can be saved.
                const channel = dialogEditTarget === null ? undefined : channels.get(dialogEditTarget);
                const sameInterface = channel?.info.backend === dialogTimingInterface.backend
                    && channel.info.name === dialogTimingInterface.name;
                const saved = sameInterface ? channel?.config.timing?.calculated : undefined;
                dialogCalculatedTimingUnavailable = !saved || !timingOptionMatches(saved, selected);
            }
            updateChannelTimingInDialog();
        }
        if (dialogCalculatedTimingUnavailable) {
            timingError.textContent = "The selected timing is unavailable. Choose another option or clear the selection.";
            const details = document.getElementById("advanced-timing") as HTMLDetailsElement;
            details.open = true;
            // Replace any live request that started before the save-time check.
            scheduleTimingOptions();
            document.getElementById("btn-clear-timing-option")!.focus();
            return;
        }
        timing = { ...targets, calculated: selected };
    } else if (!dialogExternalTiming && dialogEditTarget !== null) {
        const previous = channels.get(dialogEditTarget)?.config.timing;
        timing = { nominal: previous?.nominal, data: mode === "fd" ? previous?.data : undefined };
    }
    const timingOverride = timing.nominal || timing.data || timing.calculated ? timing : undefined;
    const protocol = getProtocolFromDialog();
    const listenOnly = getListenOnlyFromDialog();
    const customName = (document.getElementById("input-channel-name") as HTMLInputElement).value.trim() || null;
    const dbcPath = dialogPendingDbc;

    if (dialogMode === "add") {
        const ifaceSelect = document.getElementById("select-iface") as HTMLSelectElement;
        const selected = ifaceSelect.value;
        const socketcandInput = selected === "__socketcand__"
            ? document.getElementById("input-socketcand") as HTMLInputElement : null;
        const iface = selected === "" ? undefined : availableIfaces[Number(selected)];
        const name = socketcandInput ? socketcandInput.value.trim() : iface?.name;
        if (!name) {
            if (socketcandInput) setSocketcandAddressError("Enter a Socketcand address.");
            else log("error", "Channel name not set");
            return;
        };
        const backend = socketcandInput ? "socketcand" : iface!.backend;
        if (ghostChannels.some(g => g.config.backend === backend && g.config.name === name)) {
            const error = `Channel '${name}' is already added (hardware not available)`;
            if (socketcandInput) setSocketcandAddressError(error);
            else log("error", error);
            return;
        }
        const config: ChannelConfig = { name, display_name: customName, backend, dbc_path: dbcPath, bitrate, mode, data_bitrate: dataBitrate, timing: timingOverride, protocol, listen_only: listenOnly };
        // Register channel with backend (allocates handle); hardware opens (and
        // the DBC is loaded) on Start. If the name exists in no backend the
        // channel is still added, as a ghost — same as a project channel whose
        // hardware is absent — and recovers once the hardware shows up. Any
        // other failure (duplicate, backend error) is a real error.
        const res = await registerChannel(config);
        if (res.handle === undefined) {
            if (!res.notFound) {
                if (!socketcandInput) {
                    log("error", `Failed to add channel: ${res.error}`);
                } else if (current() && ifaceSelect.value === selected && socketcandInput.value.trim() === name) {
                    setSocketcandAddressError(res.error || "Could not add the Socketcand channel.");
                }
                return;
            }
            ghostChannels.push({ config, error: res.error! });
            refreshChannelList();
            rebuildTraceColumns(); // J1939 columns appear/disappear with the protocol
            log("warn", `Added channel: ${customName ?? name} (hardware not available)`);
            scheduleAutoSave("channel added (hardware unavailable)");
            if (current()) dialog.close();
            return;
        }

        const handle = res.handle;
        refreshChannelList();
        rebuildTraceColumns(); // J1939 columns appear/disappear with the protocol
        if (selectedChannel === handle) renderDbcTree();
        log("info", `Added channel: ${customName ?? name}`);
        scheduleAutoSave("channel added");
    } else {
        const h = dialogEditTarget!;
        const ch = channels.get(h);

        // Update config in place and reparse the DBC so the signal tree reflects
        // the change immediately (a fresh copy is also loaded on the next open).
        if (ch) {
            const selection = (document.getElementById("select-iface") as HTMLSelectElement).value;
            let target = selection === "" ? null : availableIfaces[Number(selection)];
            const remote = selection === "__socketcand__" || target?.backend === "socketcand";
            if (remote) {
                const input = document.getElementById("input-socketcand") as HTMLInputElement;
                const name = input.value.trim();
                if (!name) {
                    setSocketcandAddressError("Enter a Socketcand address.");
                    return;
                }
                target = { backend: "socketcand", name };
            }
            if (!await changeChannelAssignment(h, target, remote ? message => {
                if (current()) setSocketcandAddressError(message);
                else log("error", `Failed to change hardware channel: ${message}`);
            } : undefined)) return;
            ch.config.display_name = customName;
            ch.config.dbc_path = dbcPath;
            ch.config.bitrate = bitrate;
            ch.config.mode = mode;
            ch.config.data_bitrate = dataBitrate;
            ch.config.timing = target?.backend === "virtual" ? undefined : timingOverride;
            ch.config.protocol = protocol;
            ch.config.listen_only = listenOnly;
            // Sync (or clear) the custom name backend-side so CSV exports match.
            await invoke("set_channel_display_name", { channelHandle: h, displayName: ch.config.display_name })
                .catch(e => log("error", `Failed to set channel name: ${e}`));
            await loadChannelDbc(h);
            reconcileSimMessages(h);
            await restoreProjectEntries();
        }
        const name = ch ? channelName(h) : String(h);

        refreshChannelList();
        rebuildTraceColumns(); // J1939 columns appear/disappear with the protocol
        if (selectedChannel === h) renderDbcTree();
        renderSimEntries(); // send/simulate controls grey out when listen-only changes
        log("info", `Updated channel: ${name}`);
        scheduleAutoSave("channel updated");
    }

    if (current()) dialog.close();
}

// ── Context menu ──────────────────────────────────────────────────────────────

let ctxMenu: HTMLElement | null = null;

interface ContextMenuItem {
    label: string;
    danger?: boolean;
    disabledReason?: string;
    action: () => void;
}

function showContextMenu(x: number, y: number, items: ContextMenuItem[], doc = document, trigger?: HTMLElement) {
    if (ctxMenu) ctxMenu.remove();
    const menu = doc.createElement("div");
    menu.className = "ctx-menu";
    if (trigger) menu.setAttribute("role", "menu");
    for (const item of items) {
        const btn = doc.createElement("button");
        btn.className = "ctx-menu-item" + (item.danger ? " danger" : "");
        btn.textContent = item.label;
        if (item.disabledReason) {
            btn.disabled = true;
            btn.title = item.disabledReason;
        }
        if (trigger) btn.setAttribute("role", "menuitem");
        btn.addEventListener("click", () => { ctxMenu = null; menu.remove(); item.action(); });
        menu.appendChild(btn);
    }
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    doc.body.appendChild(menu);
    ctxMenu = menu;

    const { width, height } = menu.getBoundingClientRect();
    const { innerWidth, innerHeight } = doc.defaultView!;
    const left = x + width > innerWidth ? x - width : x;
    const top = y + height > innerHeight ? y - height : y;
    menu.style.left = `${Math.max(0, Math.min(left, innerWidth - width))}px`;
    menu.style.top = `${Math.max(0, Math.min(top, innerHeight - height))}px`;
    if (trigger) {
        const enabledItems = [...menu.querySelectorAll<HTMLButtonElement>("button:enabled")];
        menu.addEventListener("keydown", event => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const index = enabledItems.findIndex(item => item === doc.activeElement);
                const step = event.key === "ArrowDown" ? 1 : -1;
                enabledItems[(index + step + enabledItems.length) % enabledItems.length]?.focus();
                return;
            }
            if (event.key !== "Escape" && event.key !== "Tab") return;
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
            }
            ctxMenu = null;
            trigger.focus();
            menu.remove();
        });
        menu.addEventListener("focusout", event => {
            const next = event.relatedTarget as Node | null;
            // Removing the focused menu can itself dispatch focusout.
            if (ctxMenu !== menu || !next || menu.contains(next)) return;
            ctxMenu = null;
            menu.remove();
        });
        enabledItems[0]?.focus();
    }
}

// ── Hover tooltip ─────────────────────────────────────────────────────────────
// Native `title` tooltips don't reliably re-appear when the pointer moves
// straight from one titled element to an adjacent one. This custom tooltip shows
// instantly for any element carrying a `data-tip` attribute and follows the cursor.
let tooltipEl: HTMLElement | null = null;
let tipTarget: HTMLElement | null = null;
const TRACE_FRAME_ROW_SELECTOR = "#trace-tbody > tr[data-sequence]";
function positionTooltip(x: number, y: number) {
    if (!tooltipEl) return;
    tooltipEl.style.left = `${x + 12}px`;
    tooltipEl.style.top = `${y + 16}px`;
    const r = tooltipEl.getBoundingClientRect();
    if (r.right > tooltipEl.ownerDocument.defaultView!.innerWidth) tooltipEl.style.left = `${Math.max(0, x - r.width - 4)}px`;
    if (r.bottom > tooltipEl.ownerDocument.defaultView!.innerHeight) tooltipEl.style.top = `${Math.max(0, y - r.height - 4)}px`;
}
function showTooltip(target: HTMLElement) {
    tipTarget = target;
    if (!tooltipEl) {
        tooltipEl = document.createElement("div");
        tooltipEl.className = "app-tooltip";
    }
    if (tooltipEl.ownerDocument !== target.ownerDocument || !tooltipEl.isConnected) {
        target.ownerDocument.body.appendChild(tooltipEl);
    }
    tooltipEl.classList.toggle("uds-frame-tooltip", target.matches('[data-col="udsType"], .uds-frame-type'));
    tooltipEl.textContent = target.dataset.tip ?? "";
    tooltipEl.style.display = "block";
}
function hideTooltip() {
    tipTarget = null;
    if (tooltipEl) tooltipEl.style.display = "none";
}

const traceMenuAnchors = new WeakMap<HTMLElement, { x: number; y: number }>();

function positionTraceMenu(menu: HTMLElement, x: number, y: number) {
    traceMenuAnchors.set(menu, { x, y });
    menu.style.left = "0px";
    const { width, height } = menu.getBoundingClientRect();
    const maxTop = menu.ownerDocument.defaultView!.innerHeight - height;
    const top = y > maxTop && y >= height ? y - height : y;
    menu.style.left = `${Math.max(0, Math.min(x, menu.ownerDocument.defaultView!.innerWidth - width))}px`;
    menu.style.top = `${Math.max(0, Math.min(top, maxTop))}px`;
}

function setupViewInteractions(doc: Document) {
    doc.addEventListener("click", () => { if (ctxMenu) { ctxMenu.remove(); ctxMenu = null; } });
    doc.addEventListener("keydown", (e) => { if (e.key === "Escape" && ctxMenu) { ctxMenu.remove(); ctxMenu = null; } });
    const textFields = "textarea, input:not([type]), input:is([type=text], [type=search], [type=number], [type=password], [type=email], [type=tel], [type=url])";
    const tabStops = `${textFields}, .sim-group, #j1939-footer-action, .range-filter-menu select,
        .filter-menu :is(input, button), .data-filter-menu input[type=checkbox], .trace-disclosure, .trace-chart,
        .dbc-inspect, #view-dbc-inspector, #dbc-inspector select, .tab-close, .di-legend button,
        .di-meta summary, .di-meta button, .di-code pre, .di-grid,
        #btn-trace-cols, #tab-statistics button, .plot-divider, .pane-header :is(button, select),
        .columns-menu :is(input, button), .trace-filter-button,
        #btn-enable-trace-filters, #btn-disable-trace-filters, #btn-clear-filters, .trace-filter-chip > button, #trace-empty-action,
        #show-frames, #show-responses, #add-response, #disarm-responses, #response-list button, .response-link, #response-stop`;
    const nonTextStops = `:is(a[href], area[href], button, select, summary, input, iframe, audio[controls], video[controls], [contenteditable]:not([contenteditable=false]), [tabindex]):not(:is(${tabStops}))`;
    const removeTabStop = (element: Element) => {
        if (element.closest("#tab-diagnostics, #dialog-confirm, #response-editor")) return;
        if (element.getAttribute("tabindex") !== "-1") element.setAttribute("tabindex", "-1");
    };
    doc.querySelectorAll(nonTextStops).forEach(removeTabStop);
    // Keep the native tab order restricted even when the webview handles Tab itself.
    new MutationObserver(records => {
        for (const record of records) {
            if (record.type === "attributes") {
                const element = record.target as Element;
                if (element.matches(nonTextStops)) removeTabStop(element);
            }
            record.addedNodes.forEach(node => {
                if (node.nodeType !== Node.ELEMENT_NODE) return;
                const element = node as Element;
                if (element.matches(nonTextStops)) removeTabStop(element);
                element.querySelectorAll(nonTextStops).forEach(removeTabStop);
            });
        }
    }).observe(doc.documentElement, {
        subtree: true,
        childList: true,
        attributeFilter: ["tabindex", "href", "controls", "contenteditable"],
    });

    function focusNextTabStop(backward: boolean) {
        const active = doc.activeElement;
        const modals = doc.querySelectorAll("dialog:modal");
        const scope = active?.closest("dialog:modal") ?? modals[modals.length - 1] ?? doc;
        const fields = Array.from(scope.querySelectorAll<HTMLElement>(tabStops)).filter(field =>
            field.tabIndex >= 0 && !field.matches("[readonly], :disabled") && !field.closest("[inert]")
            && field.getClientRects().length > 0 && field.checkVisibility?.() !== false
            && doc.defaultView!.getComputedStyle(field).visibility === "visible",
        );
        if (backward) fields.reverse();
        const direction = backward ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
        const next = active ? fields.find(field => active.compareDocumentPosition(field) & direction) : undefined;
        (next ?? fields[0])?.focus();
    }

    // Keep page-scrolling keys from moving the workspace after app shortcuts run.
    doc.defaultView!.addEventListener("keydown", event => {
        if (event.defaultPrevented || event.isComposing) return;
        if ((event.key === "Tab" || event.code === "Tab") && !event.altKey && !event.ctrlKey && !event.metaKey) {
            if (doc.activeElement?.closest("#tab-diagnostics, #view-diagnostics[aria-selected=true], #dialog-confirm")
                || doc.querySelector("#tab-diagnostics dialog:modal, #response-editor:modal")) return;
            event.preventDefault();
            focusNextTabStop(event.shiftKey);
            return;
        }
        if (!/^(Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/.test(event.key)) return;
        const target = event.target as HTMLElement | null;
        if (target?.closest?.("#dbc-inspector") || target?.isContentEditable || target?.matches?.(
            "input:not([type=button], [type=submit], [type=reset], [type=checkbox]), select, textarea",
        )) return;
        event.preventDefault();
    });
    if (!(import.meta as any).env?.DEV) doc.addEventListener("contextmenu", (e) => e.preventDefault());

    doc.addEventListener("mouseover", (e) => {
        const target = (e.target as HTMLElement).closest<HTMLElement>("[data-tip]");
        if (!target || target.closest(TRACE_FRAME_ROW_SELECTOR)) return;
        showTooltip(target);
        positionTooltip(e.clientX, e.clientY);
    });
    doc.addEventListener("mousemove", (e) => {
        if (tipTarget) positionTooltip(e.clientX, e.clientY);
    });
    doc.addEventListener("mouseout", (e) => {
        if (!tipTarget) return;
        const related = e.relatedTarget as HTMLElement | null;
        // Keep showing while moving between descendants of the same tipped element;
        // hide once the pointer leaves it (and isn't entering another tipped element
        // — that case re-fires mouseover and swaps the text instantly).
        if (related && related.closest("[data-tip]") === tipTarget) return;
        hideTooltip();
    });

    doc.defaultView!.addEventListener("resize", () => {
        if (!ctxMenu) return;
        const anchor = traceMenuAnchors.get(ctxMenu);
        if (anchor) positionTraceMenu(ctxMenu, anchor.x, anchor.y);
    });
}
setupViewInteractions(document);

function showFilterMenu(
    x: number, y: number,
    items: { label: string; key: string }[],
    active: Set<string> | null,
    onFilter: (active: Set<string> | null) => void,
    topContent?: HTMLElement,
) {
    if (ctxMenu) ctxMenu.remove();
    const menu = document.createElement("div");
    menu.className = "ctx-menu filter-menu";
    menu.addEventListener("click", e => e.stopPropagation());

    if (topContent) menu.appendChild(topContent);

    const controls = document.createElement("div");
    controls.className = "filter-controls";
    const allBtn = document.createElement("button");
    allBtn.textContent = "All"; allBtn.className = "btn btn-sm filter-ctrl-btn";
    const noneBtn = document.createElement("button");
    noneBtn.textContent = "None"; noneBtn.className = "btn btn-sm filter-ctrl-btn";
    controls.append(allBtn, noneBtn);
    menu.appendChild(controls);

    if (!items.length) {
        const empty = document.createElement("p");
        empty.textContent = "No values captured yet.";
        menu.appendChild(empty);
    }
    const checkboxes: { el: HTMLInputElement; key: string }[] = [];
    for (const item of items) {
        const lbl = document.createElement("label");
        lbl.className = "filter-row";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = active === null || active.has(item.key);
        lbl.append(cb, document.createTextNode(" " + item.label));
        menu.appendChild(lbl);
        checkboxes.push({ el: cb, key: item.key });
    }

    function notifyChange() {
        const checked = new Set(checkboxes.filter(c => c.el.checked).map(c => c.key));
        onFilter(checked.size === items.length ? null : checked);
    }

    for (const { el } of checkboxes) el.addEventListener("change", notifyChange);
    allBtn.addEventListener("click", (e) => { e.stopPropagation(); checkboxes.forEach(c => c.el.checked = true); onFilter(null); });
    noneBtn.addEventListener("click", (e) => { e.stopPropagation(); checkboxes.forEach(c => c.el.checked = false); onFilter(new Set()); });

    viewDocument("trace").body.appendChild(menu);
    ctxMenu = menu;
    positionTraceMenu(menu, x, y);
}

function canIdMaskForm(): HTMLElement {
    const form = document.createElement("div");
    form.className = "can-id-mask";
    form.innerHTML = `
        <input type="checkbox" aria-label="Use CAN ID and mask" title="Filter by CAN ID and mask">
        <label>CAN ID (hex)<input class="control" placeholder="0x300" spellcheck="false"></label>
        <label>Mask (hex)<input class="control" placeholder="0x1FFFFFFF" spellcheck="false"></label>
        <small>Match bits set to 1. Leave the mask blank for an exact ID.</small>`;
    const enabled = form.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    enabled.checked = traceFilterCanIdMask !== null && !traceDisabledFilters.has("canIdMask");
    const inputs = Array.from(form.querySelectorAll<HTMLInputElement>("label input"));
    inputs.forEach((input, i) => {
        const n = traceFilterCanIdMask?.[i];
        const draft = enabled.checked ? undefined : traceMaskDraft?.[i];
        input.value = draft ?? (n === undefined ? "" : fmtId(n, n > 0x7FF));
        input.title = "Hexadecimal, 0x0 to 0x1FFFFFFF. The 0x prefix is optional.";
        input.addEventListener("input", () => {
            input.setCustomValidity("");
            if (enabled.checked) updateMask(false);
            else traceMaskDraft = inputs.map(field => field.value);
        });
        input.addEventListener("keydown", e => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            enabled.checked = true;
            updateMask(true);
        });
    });
    enabled.addEventListener("change", () => {
        if (enabled.checked) {
            updateMask(true);
        } else {
            traceMaskDraft = inputs.map(input => input.value);
            traceFilterCanIdMask = null;
            applyTraceFilter();
        }
    });

    function updateMask(report: boolean) {
        const values = [];
        for (const input of inputs) {
            const text = input.value.trim() || (input === inputs[1] ? "1FFFFFFF" : "");
            const value = parseInt(text, 16);
            if (!/^(?:0x)?[0-9a-f]{1,8}$/i.test(text) || value > 0x1FFFFFFF) {
                input.setCustomValidity("Enter a hexadecimal value from 0 to 0x1FFFFFFF.");
                if (report) {
                    enabled.checked = traceFilterCanIdMask !== null && !traceDisabledFilters.has("canIdMask");
                    input.reportValidity();
                }
                return;
            }
            values.push(value);
        }
        traceFilterCanIdMask = [values[0], values[1]];
        traceMaskDraft = null;
        traceDisabledFilters.delete("canIdMask");
        applyTraceFilter();
    }
    return form;
}

function tracePreferenceCheckbox(label: string, title: string, checked: boolean, onChange: (value: boolean) => void) {
    const item = document.createElement("label");
    item.className = "filter-row";
    item.title = title;
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = checked;
    cb.addEventListener("change", () => {
        onChange(cb.checked);
        savePreferences();
    });
    item.append(cb, label);
    return item;
}

function showRangeFilterMenu(
    x: number, y: number,
    column: "dlc" | "cycle",
    initMin: number | null, initMax: number | null,
    onChange: (min: number | null, max: number | null) => void,
) {
    if (ctxMenu) ctxMenu.remove();
    const menu = document.createElement("div");
    menu.className = "ctx-menu range-filter-menu";
    menu.addEventListener("click", ev => ev.stopPropagation());

    const label = TRACE_COL_DEFS.find(def => def.key === column)!.label;
    const state = { min: initMin, max: initMax };

    const title = document.createElement("div");
    title.className = "range-filter-title";
    title.textContent = label;
    menu.appendChild(title);

    for (const key of ["min", "max"] as const) {
        const row = document.createElement("div");
        row.className = "range-filter-row";
        const lbl = document.createElement("span");
        lbl.className = "range-filter-lbl";
        lbl.textContent = key === "min" ? "Min:" : "Max:";
        const inp = document.createElement("input");
        inp.type = "number"; inp.min = "0";
        if (column === "cycle") inp.step = "0.001";
        inp.setAttribute("aria-label", `${label} ${key === "min" ? "minimum" : "maximum"}`);
        inp.className = "control range-filter-inp";
        inp.placeholder = "—";
        if (state[key] !== null) inp.value = String(state[key]);
        inp.addEventListener("input", () => {
            const v = parseFloat(inp.value);
            state[key] = inp.value.trim() && !isNaN(v) ? v : null;
            onChange(state.min, state.max);
        });
        row.append(lbl, inp);
        menu.appendChild(row);
    }

    if (column === "cycle") {
        const row = document.createElement("label");
        row.className = "range-filter-row";
        row.textContent = "Display precision";
        const precision = document.createElement("select");
        precision.className = "control range-filter-inp";
        precision.title = "Changes the Cycle column only. Filtering and sorting use the full measured interval.";
        for (const [digits, step] of ["1", "0.1", "0.01", "0.001"].entries()) {
            precision.add(new Option(`${step} ms`, String(digits)));
        }
        precision.value = String(preferences.traceCycleDecimals ?? 1);
        precision.addEventListener("change", () => {
            preferences.traceCycleDecimals = Number(precision.value);
            void savePreferences();
            // Refresh mounted rows in place, including a paused or detached Trace.
            for (const value of viewElements<HTMLElement>("#trace-tbody .td-cycle")) {
                const raw = value.closest("tr")!.dataset.cycle;
                value.textContent = fmtCycleMs(raw ? Number(raw) : null);
            }
        });
        row.appendChild(precision);
        menu.appendChild(row);
    }

    const clearBtn = document.createElement("button");
    clearBtn.textContent = "Clear";
    clearBtn.className = "btn btn-sm filter-ctrl-btn";
    clearBtn.style.cssText = "margin-top:6px;width:100%";
    clearBtn.addEventListener("click", () => { onChange(null, null); menu.remove(); ctxMenu = null; });
    menu.appendChild(clearBtn);

    viewDocument("trace").body.appendChild(menu);
    ctxMenu = menu;
    positionTraceMenu(menu, x, y);
}

// ── Channel management ────────────────────────────────────────────────────────

function selectChannel(handle: number | null) {
    selectedGhost = null;
    selectedChannel = handle;
    renderChannelList();
    renderDbcTree((document.getElementById("signal-search") as HTMLInputElement).value);
}

function refreshChannelList() {
    const firstHandle = channels.size ? channels.keys().next().value as number : null;
    if (selectedChannel !== null && !channels.has(selectedChannel)) {
        selectChannel(firstHandle);
    } else if (selectedChannel === null && !selectedGhost && firstHandle !== null) {
        selectChannel(firstHandle);
    }
    renderChannelList();
    renderSimEntries();
}

async function renderChannelList() {
    statistics.channelsChanged(channels);
    updateSimTxStatus();
    updateTraceEmptyState();
    const list = document.getElementById("channel-list")!;
    const removeButton = document.getElementById("btn-remove-channel") as HTMLButtonElement | null;
    if (removeButton) {
        const selected = selectedChannel === null ? null : channels.get(selectedChannel);
        removeButton.disabled = restoringProject || (!selected && !selectedGhost) || !!selected?.toggling;
        removeButton.title = selected ? `Remove ${channelName(selectedChannel!)}`
            : selectedGhost ? `Remove ${selectedGhost.config.display_name || selectedGhost.config.name}` : "Remove selected channel";
        removeButton.setAttribute("aria-label", removeButton.title);
    }
    const focused = document.activeElement as HTMLElement | null;
    const focusedChannel = focused?.closest<HTMLElement>("[data-channel-handle]")?.dataset.channelHandle;
    const focusedControl = focused?.classList.contains("ch-name") ? ".ch-name"
        : focused?.classList.contains("btn-edit-ch") ? ".btn-edit-ch" : ".btn-toggle-ch";

    function channelDetails(config: ChannelConfig) {
        const path = config.dbc_path;
        const status = config.enabled === false ? "Disabled" : config.listen_only ? "Listen-only" : "";
        return `<span class="ch-details">${status ? `<span class="ch-status">${status}</span> · ` : ""}<span class="ch-dbc"${path ? ` title="${escapeHtml(path)}"` : ""}>${path ? escapeHtml(path.replace(/.*[/\\]/, "")) : "No DBC"}</span></span>`;
    }

    list.innerHTML = "";
    for (const [h, ch] of channels) {
        const name = channelName(h);
        inspector.updateChannel(h, name);
        const hwName = ch.info.backend === "none" ? "Unassigned" : ch.info.name;
        const unassigned = ch.info.backend === "none";
        const channelLabel = unassigned ? (ch.config.display_name ? `${ch.config.display_name}: no hardware channel assigned` : "No hardware channel assigned")
            : name === hwName ? name : `${name} (${hwName})`;
        const title = unassigned ? channelLabel : `${channelLabel} · ${ch.info.backend}`;
        const nameMarkup = unassigned
            ? `${ch.config.display_name ? `${escapeHtml(ch.config.display_name)} ` : ""}<span class="ch-unassigned">Unassigned</span>`
            : escapeHtml(name);
        const isSelected = h === selectedChannel;
        const enabled = ch.config.enabled !== false;
        const item = document.createElement("div");
        item.className = `channel-item${isSelected ? " selected" : ""}${enabled ? "" : " channel-disabled"}`;
        item.dataset.channelHandle = String(h);
        item.innerHTML = `
      <span class="dot${!enabled ? " closed" : ch.open ? "" : ch.error || (!ch.available && ch.info.backend !== "none") ? " error" : " closed"}"${!enabled ? ' title="Channel disabled"' : ch.error ? ` title="${escapeHtml(ch.error)}"` : !ch.available ? ` title="${ch.info.backend === "none" ? "No hardware channel assigned" : "Disconnected"}"` : ""}></span>
      <button type="button" class="ch-name" aria-pressed="${isSelected}" title="${escapeHtml(title)}" aria-label="${escapeHtml(channelLabel)}">${nameMarkup}</button>
      ${channelDetails(ch.config)}
      <button class="btn-edit-ch btn btn-sm" type="button" aria-label="Configure ${escapeHtml(name)}"${ch.toggling ? " disabled" : ""}>Edit</button>
      <button type="button" class="btn-toggle-ch" role="switch" aria-checked="${enabled}" aria-disabled="${!!ch.toggling}" aria-label="${enabled ? "Disable" : "Enable"} ${escapeHtml(name)}" title="${enabled ? "Disable" : "Enable"} channel"${restoringProject ? " disabled" : ""}></button>
    `;
        item.addEventListener("click", (e) => {
            if ((e.target as HTMLElement).closest(".btn-toggle-ch, .btn-edit-ch")) return;
            selectChannel(h);
        });
        item.querySelector(".btn-edit-ch")!.addEventListener("click", async () => {
            if (!await confirmAndStop(`Stop live capture to configure "${name}"?`, "Stop & configure channel")) return;
            openChannelDialog("edit", h);
        });
        item.addEventListener("contextmenu", async (e) => {
            e.preventDefault();
            showContextMenu(e.clientX, e.clientY, [
                {
                    label: "Configure…", disabledReason: ch.toggling ? "Channel update in progress" : undefined, action: async () => {
                        if (!await confirmAndStop(`Stop live capture to configure "${name}"?`, "Stop & configure channel")) return;
                        openChannelDialog("edit", h);
                    }
                },
                {
                    label: enabled ? "Disable channel" : "Enable channel", action: () => setChannelEnabled(h, !enabled),
                    disabledReason: ch.toggling ? "Channel update in progress" : undefined,
                },
                {
                    label: "Remove Channel", danger: true, action: () => removeChannel(h, name)
                },
            ], document, item.querySelector<HTMLElement>(".ch-name")!);
        });
        item.querySelector(".btn-toggle-ch")!.addEventListener("click", async (e) => {
            e.stopPropagation();
            await setChannelEnabled(h, !enabled);
        });
        list.appendChild(item);
    }

    for (const ghost of ghostChannels) {
        const { config, error } = ghost;
        const enabled = config.enabled !== false;
        const isSelected = selectedGhost === ghost;
        const ghostName = config.display_name || config.name;
        const channelLabel = ghostName === config.name ? ghostName : `${ghostName} (${config.name})`;
        const item = document.createElement("div");
        item.className = `channel-item${isSelected ? " selected" : ""}${enabled ? "" : " channel-disabled"}`;
        item.dataset.channelHandle = `ghost:${ghostChannels.indexOf(ghost)}`;
        item.innerHTML = `
      <span class="dot ${enabled ? "error" : "closed"}" title="${enabled ? escapeHtml(error) : "Channel disabled"}"></span>
      <button type="button" class="ch-name" aria-pressed="${isSelected}" title="${escapeHtml(channelLabel)} · ${escapeHtml(config.backend)}">${escapeHtml(ghostName)}</button>
      ${channelDetails(config)}
      <button type="button" class="btn-toggle-ch" role="switch" aria-checked="${enabled}" aria-label="${enabled ? "Disable" : "Enable"} ${escapeHtml(ghostName)}" title="${enabled ? "Disable" : "Enable"} channel"${restoringProject ? " disabled" : ""}></button>
    `;
        const toggle = () => {
            if (restoringProject) return;
            config.enabled = !enabled;
            renderChannelList();
            scheduleAutoSave("channel enabled state");
        };
        item.addEventListener("click", e => {
            if ((e.target as HTMLElement).closest(".btn-toggle-ch")) return;
            selectChannel(null);
            selectedGhost = ghost;
            renderChannelList();
        });
        item.addEventListener("contextmenu", e => {
            e.preventDefault();
            showContextMenu(e.clientX, e.clientY, [
                { label: enabled ? "Disable channel" : "Enable channel", action: toggle },
                { label: "Remove Channel", danger: true, action: () => removeGhostChannel(ghost) },
            ], document, item.querySelector<HTMLElement>(".ch-name")!);
        });
        item.querySelector(".btn-toggle-ch")!.addEventListener("click", (e) => {
            e.stopPropagation();
            toggle();
        });
        list.appendChild(item);
    }
    if (focusedChannel && !focused?.isConnected) {
        (list.querySelector<HTMLElement>(`[data-channel-handle="${focusedChannel}"] ${focusedControl}`)
            ?? document.getElementById("btn-add-channel"))?.focus();
    }
}

// ── Signal value helpers (physical ↔ raw) ─────────────────────────────────────

// Representable raw range for a signal given its bit length and signedness.
function signalRawRange(sig: DbcSignal): { min: number; max: number } {
    if (sig.signed && sig.length > 0) {
        const half = Math.pow(2, sig.length - 1);
        return { min: -half, max: half - 1 };
    }
    return { min: 0, max: Math.pow(2, sig.length) - 1 };
}

function physToRaw(sig: DbcSignal, phys: number): number {
    // A degenerate factor of 0 means every raw value encodes the same physical
    // (the offset) — use raw 0 rather than dividing to NaN.
    if (!sig.factor) return 0;
    // Float signals (SIG_VALTYPE_): the "raw" is the unscaled IEEE value — no
    // integer rounding.
    if (sig.float_bits) return (phys - sig.offset) / sig.factor;
    return Math.round((phys - sig.offset) / sig.factor);
}

function rawToPhys(sig: DbcSignal, raw: number): number {
    return raw * sig.factor + sig.offset;
}

// Clamp a physical value to the DBC-declared [min, max]. Many DBCs leave both at
// 0 to mean "unspecified" — only clamp when a real range is present.
function clampPhys(sig: DbcSignal, phys: number): number {
    if (sig.max > sig.min) return Math.min(sig.max, Math.max(sig.min, phys));
    return phys;
}

// Given a candidate physical value, return the physical + raw pair that will
// actually be sent. The raw value is the nearest integer the bit field can hold,
// and the physical value is snapped back to exactly what that raw encodes — so
// the box always shows the closest value that can really be transmitted. This is
// the single place value limits are enforced.
function normalizeSignalValue(sig: DbcSignal, phys: number): { phys: number; raw: number } {
    const clampedPhys = clampPhys(sig, phys);
    // Float signals carry any representable value — clamp to the DBC range but
    // never snap to an integer raw grid.
    if (sig.float_bits) return { phys: clampedPhys, raw: physToRaw(sig, clampedPhys) };
    const rr = signalRawRange(sig);
    const raw = Math.min(rr.max, Math.max(rr.min, physToRaw(sig, clampedPhys)));
    return { phys: rawToPhys(sig, raw), raw };
}

// Trim float noise for display without forcing a fixed precision.
function fmtNum(n: number): string {
    return String(Number(n.toFixed(6)));
}

// DBC named value (VAL_) label for a signal's raw integer value, or "" if none.
// VAL_ entries key on the raw value, so callers must pass the raw integer.
function enumLabelForRaw(sig: DbcSignal, raw: string): string {
    return sig.enum_values?.find(e => (e.exact_value ?? String(e.value)) === raw)?.description ?? "";
}

// Physical signal-value map for a message entry, clamped to each signal's limits
// so a value entered (or restored from an old project) above max is never sent.
function simSignalValues(entry: SimMessageEntry): Record<string, number> {
    const out: Record<string, number> = {};
    for (const s of entry.signals) out[s.def.name] = normalizeSignalValue(s.def, s.value).phys;
    return out;
}

// Generator map for the backend, keyed by signal name; only signals with a
// generator appear (constant signals send their value from simSignalValues).
function simGenerators(entry: SimMessageEntry): Record<string, SimGen> {
    const out: Record<string, SimGen> = {};
    for (const s of entry.signals) if (s.gen) out[s.def.name] = s.gen;
    return out;
}

// Options of the per-signal generator dropdown as [value, label, tooltip].
// Checksum algorithms are flattened into the list — one dropdown instead of a
// nested algorithm picker.
const SIM_GEN_OPTIONS: [string, string, string][] = [
    ["", "const", "Constant — sends the entered value"],
    ["ramp", "ramp", "Ramp — sawtooth climbing from min to max over the period, then wrapping back to min"],
    ["sine", "sine", "Sine — oscillates between min and max over the period, starting at the midpoint going up"],
    ["toggle", "toggle", "Toggle — square wave: min for the first half of the period, max for the second"],
    ["counter", "count", "Rolling counter — marks this signal as the frame's message counter: its raw value increments by 1 on every sent frame and wraps at the signal's bit width. Receiving ECUs check it to detect stale or frozen data"],
    ["xor8", "xor8", "Checksum (XOR) — marks this signal as the frame's checksum field. The whole frame is protected: after every other signal (including counters) is encoded, the XOR of all frame bytes (with this field's bits zeroed) is written into this signal's bits"],
    ["sum8", "sum8", "Checksum (SUM) — marks this signal as the frame's checksum field. The whole frame is protected: after every other signal (including counters) is encoded, the sum of all frame bytes modulo 256 (with this field's bits zeroed) is written into this signal's bits"],
    ["crc8_sae", "crc8", "Checksum (CRC-8 SAE J1850: poly 0x1D, init/XOR-out 0xFF — AUTOSAR E2E profile 1) — marks this signal as the frame's checksum field. The whole frame is protected: after every other signal (including counters) is encoded, the CRC of all frame bytes (with this field's bits zeroed) is written into this signal's bits"],
];

function simGenTooltip(value: string): string {
    return SIM_GEN_OPTIONS.find(([v]) => v === value)?.[2] ?? "Value generator";
}

function simGenSelValue(g: SimGen | null | undefined): string {
    if (!g) return "";
    return g.mode === "checksum" ? (g.algorithm ?? "xor8") : g.mode;
}

function isWaveformGen(g: SimGen | null | undefined): boolean {
    return !!g && (g.mode === "ramp" || g.mode === "sine" || g.mode === "toggle");
}

// ── Transmit tab ──────────────────────────────────────────────────────────────

// Per-signal value generator, mirroring the backend's serde wire format
// (internally tagged on "mode"). Waveforms carry min/max/period_ms; checksum
// carries the algorithm; counter has no parameters.
interface SimGen {
    mode: "ramp" | "sine" | "toggle" | "counter" | "checksum";
    min?: number;
    max?: number;
    period_ms?: number;
    algorithm?: "xor8" | "sum8" | "crc8_sae";
}

interface SimMessageEntry {
    entryId: string;
    format: FrameFormat | null;
    brs: boolean;
    kind: "message";
    channel: number;
    messageId: number;
    messageName: string;
    name?: string;
    dbcFormat?: DbcFrameFormat;
    dlc: number;
    signals: { def: DbcSignal; value: number; gen: SimGen | null }[];
    // Retain settings for signals temporarily missing from a reloaded DBC.
    unresolvedSignals?: SimMessageConfig["signals"];
    periodMs: number;
    running: boolean;
    periodicHandle: number | null;
    operation?: Promise<void>;
    pendingStarts?: number;
    pendingStops?: number;
    txError?: string;
}

interface SimRawEntry {
    entryId: string;
    format: FrameFormat;
    brs: boolean;
    kind: "raw";
    name?: string;
    channel: number;
    // Stable persisted id retained while a duplicate/offline channel has no
    // frontend handle yet. Cleared once hardware refresh registers it.
    pendingChannelId?: string;
    canId: number;
    isExtended: boolean;
    dlc: number;
    data: number[];
    periodMs: number;
    running: boolean;
    periodicHandle: number | null;
    operation?: Promise<void>;
    pendingStarts?: number;
    pendingStops?: number;
    txError?: string;
}

type SimEntry = SimMessageEntry | SimRawEntry;

const simEntries = new Map<string, SimEntry>();
const convertingSimMessages = new WeakSet<SimMessageEntry>();
const quickSendRows = new Map<string, HTMLElement>();
interface SimSendFeedback {
    pending: boolean;
    showProgress: boolean;
    result?: "sent" | "error";
    count: number;
    clearTimer?: ReturnType<typeof setTimeout>;
}
const simSendFeedback = new Map<string, SimSendFeedback>();
let rawEntryCounter = 0;
// Message sim entries are keyed by a unique instance id (not by message id) so the
// same message can be simulated multiple times concurrently.
let msgEntryCounter = 0;

// ── Sim entry element builders ────────────────────────────────────────────────

function isChannelListenOnly(handle: number): boolean {
    return channels.get(handle)?.config.listen_only ?? false;
}

function defaultSimFormat(msg: DbcMessage): FrameFormat | null {
    if (msg.frame_format === "fd") return "fd";
    return msg.dlc > 8 && !msg.frame_format ? null : "classical";
}

function restoreSimMessageTransmission(msg: DbcMessage, savedFormat: FrameFormat | null | undefined, savedBrs: boolean | undefined, armed: boolean | undefined) {
    const defaultFormat = defaultSimFormat(msg);
    const format = msg.frame_format ? defaultFormat : savedFormat ?? defaultFormat;
    // Projects saved before CAN FD only transmitted Classical CAN.
    const formatChanged = !!msg.frame_format && format !== (savedFormat ?? "classical");
    return {
        format,
        brs: format === "fd" && !formatChanged && (savedBrs ?? false),
        running: !formatChanged && (armed ?? false),
        ...(formatChanged && armed ? { txError: "The DBC frame format changed. Review the format before starting transmission." } : {}),
    };
}

function simFormatControls(entry: SimEntry): string {
    const fd = entry.format === "fd";
    const declared = entry.kind === "message" && entry.dbcFormat;
    const bytes = entry.kind === "message" && entry.format !== null
        ? (fd ? FD_LENGTHS.find(len => len >= entry.dlc) : entry.dlc <= 8 ? entry.dlc : undefined) : undefined;
    return `<label class="label-muted">Frame
        <select class="control sim-format-sel" aria-label="Transmit frame format"${declared ? ' disabled title="Defined by the DBC"' : ""}>
            ${entry.format === null ? '<option value="" disabled selected>Select format</option>' : ""}
            <option value="classical"${entry.format === "classical" ? " selected" : ""}>CAN</option>
            <option value="fd"${fd ? " selected" : ""}>CAN FD</option>
        </select>
    </label>
    <label class="sim-ext-label label-muted" title="Bit rate switch"><input type="checkbox" class="sim-brs-cb" aria-label="Bit rate switch"${entry.brs ? " checked" : ""}${fd ? "" : " disabled"}> BRS</label>
    ${bytes !== undefined ? `<span class="label-muted">${bytes} bytes</span>` : ""}`;
}

function createSimEntryEl(key: string, entry: SimEntry): HTMLElement {
    const el = document.createElement("div");
    el.className = "sim-group";
    el.dataset.simKey = key;
    el.tabIndex = 0;
    el.setAttribute("role", "group");
    el.setAttribute("aria-label", "Transmit entry");
    el.setAttribute("aria-keyshortcuts", "Shift+F10");

    if (entry.kind === "message") {
        const idHex = "0x" + (entry.messageId & 0x1FFFFFFF).toString(16).toUpperCase().padStart(3, "0");
        // Reserve the enum column for the whole message (not per-row) so the raw
        // inputs stay aligned whether or not a given signal has named values.
        const hasEnums = entry.signals.some(s => (s.def.enum_values ?? []).length > 0);
        const definitions = entry.signals.map(s => s.def);
        const switchRaw = (index: number) => {
            const s = entry.signals[index];
            return s.gen ? undefined : normalizeSignalValue(s.def, s.value).raw;
        };
        const refreshBranches = () => {
            el.querySelectorAll(".sim-signal-row").forEach((row, i) => {
                row.classList.toggle("sim-sig-inactive", !muxActive(definitions[i], switchRaw));
            });
        };
        el.innerHTML = `
      <div class="sim-group-header toolbar">
        <span class="sim-kind-badge kind-msg">MSG</span>
        <span class="sim-msg-name">${escapeHtml(entry.messageName)}</span>
        <span class="label-muted sim-msg-id">${idHex}</span>
        <span class="ch-badge">${escapeHtml(channelName(entry.channel))}</span>
        <div class="toolbar-group">
          <span class="label-muted">Period</span>
          <input type="number" class="sim-period small-input" aria-label="Transmission period in milliseconds" value="${entry.periodMs}" min="10">
          <span class="label-muted">ms</span>
        </div>
        <span class="sim-state" role="status" aria-live="polite"></span>
        <div class="sim-actions">
          ${simSendOnceControl()}
          <button class="btn sim-toggle">Start</button>
          <button class="btn btn-icon btn-danger sim-remove" aria-label="Remove simulation entry">✕</button>
        </div>
      </div>
      <div class="sim-group-body${hasEnums ? " has-enums" : ""}">
        ${simNameField(entry)}
        <div class="sim-raw-data-row">${simFormatControls(entry)}</div>
        ${entry.signals.map((s, i) => {
            const { phys, raw } = normalizeSignalValue(s.def, s.value);
            const rr = signalRawRange(s.def);
            const isFloat = !!s.def.float_bits;
            // Arrow/spinner step = one raw unit's worth of physical value.
            // Float signals accept any value — no raw grid to step along.
            const physStep = !isFloat && Number.isFinite(s.def.factor) && s.def.factor !== 0 ? Math.abs(s.def.factor) : "any";
            const rangeTitle = s.def.max > s.def.min ? `Range: ${fmtNum(s.def.min)} … ${fmtNum(s.def.max)}` : "";
            const enums = s.def.enum_values ?? [];
            const generated = s.gen != null;
            const enumSel = enums.length ? `
            <select class="control sim-enum-sel" aria-label="${escapeHtml(s.def.name)}: Named signal value" data-idx="${i}" title="Named values"${generated ? " disabled" : ""}>
              <option value="" hidden disabled${enums.some(e => e.value === raw) ? "" : " selected"}>—</option>
              ${enums.map(e => `<option value="${e.value}"${e.value === raw ? " selected" : ""}>${escapeHtml(e.description)} (${e.value})</option>`).join("")}
            </select>` : "";
            const condition = muxDescription(s.def, definitions);
            const single = s.def.mux?.length === 1 && s.def.mux[0].ranges.length === 1 && s.def.mux[0].ranges[0];
            const badge = s.def.multiplexor ? "M" : single && single[0] === single[1] ? "m" + single[0] : "m";
            const muxBadge = s.def.multiplexor || condition
                ? `<span class="sim-mux-badge" title="${condition ? "Active when " + escapeHtml(condition) : "Multiplexor switch"}">${badge}</span>`
                : "";
            const inactive = !muxActive(s.def, switchRaw);
            const genVal = simGenSelValue(s.gen);
            const genSel = `
            <select class="control sim-gen-sel" aria-label="${escapeHtml(s.def.name)}: Signal generator" data-idx="${i}" title="${simGenTooltip(genVal)}">
              ${SIM_GEN_OPTIONS.map(([v, label, tip]) => {
                const disabled = s.def.multiplexor && ["xor8", "sum8", "crc8_sae"].includes(v);
                return `<option value="${v}" title="${disabled ? "A checksum cannot select a branch" : tip}"${disabled ? " disabled" : ""}${v === genVal ? " selected" : ""}>${label}</option>`;
            }).join("")}
            </select>`;
            const wave = isWaveformGen(s.gen);
            return `
          <div class="sim-signal-row${inactive ? " sim-sig-inactive" : ""}">
            <span class="sim-sig-name" title="${rangeTitle}">${escapeHtml(s.def.name)}${muxBadge}</span>
            ${genSel}
            <input type="number" class="control sim-phys-input" aria-label="${escapeHtml(s.def.name)}: Physical signal value" data-idx="${i}" value="${fmtNum(phys)}" step="${physStep}"${rangeTitle ? ` min="${s.def.min}" max="${s.def.max}"` : ""}${generated ? " disabled" : ""} title="Physical value${isFloat ? "" : ` — step ${fmtNum(Math.abs(s.def.factor))}`}${s.def.unit ? " " + escapeHtml(s.def.unit) : ""}${rangeTitle ? " — " + rangeTitle : ""}">
            <span class="sim-sig-unit label-muted">${escapeHtml(s.def.unit || "")}</span>
            <input type="number" class="control sim-raw-input" aria-label="${escapeHtml(s.def.name)}: Raw signal value" data-idx="${i}" value="${isFloat ? fmtNum(raw) : raw}"${generated ? " disabled" : ""}${isFloat ? ` step="any" title="Unscaled IEEE float value"` : ` step="1" min="${rr.min}" max="${rr.max}" title="Raw value — range ${rr.min} … ${rr.max}"`}>
            <span class="sim-sig-raw-lbl label-muted">raw</span>
            ${enumSel}
          </div>
          <div class="sim-gen-params" data-idx="${i}"${wave ? "" : ` style="display:none"`}>
            <span class="label-muted">min</span>
            <input type="number" class="gen-min small-input" aria-label="${escapeHtml(s.def.name)}: Generator minimum" step="any" value="${fmtNum(s.gen?.min ?? 0)}">
            <span class="label-muted">max</span>
            <input type="number" class="gen-max small-input" aria-label="${escapeHtml(s.def.name)}: Generator maximum" step="any" value="${fmtNum(s.gen?.max ?? 0)}">
            <span class="label-muted">period</span>
            <input type="number" class="gen-period small-input" aria-label="${escapeHtml(s.def.name)}: Generator period in milliseconds" min="1" value="${s.gen?.period_ms ?? 1000}">
            <span class="label-muted">ms</span>
          </div>`;
        }).join("")}
      </div>`;

        el.querySelector<HTMLInputElement>(".sim-period")!.addEventListener("input", async (e) => {
            entry.periodMs = parseInt((e.target as HTMLInputElement).value) || 100;
            scheduleAutoSave("sim period changed");
            await updateRunningSim(key);
        });

        // Commit a new physical value for signal `i`: clamp, store, and refresh the
        // physical/raw/enum boxes so all three stay consistent. A running sim is
        // updated in place — no transmission gap.
        const setSignalValue = async (i: number, candidatePhys: number) => {
            const s = entry.signals[i];
            const { phys, raw } = normalizeSignalValue(s.def, candidatePhys);
            s.value = phys;
            const row = el.querySelectorAll(".sim-signal-row")[i];
            const physInp = row.querySelector<HTMLInputElement>(".sim-phys-input")!;
            const rawInp = row.querySelector<HTMLInputElement>(".sim-raw-input")!;
            const enumSel = row.querySelector<HTMLSelectElement>(".sim-enum-sel");
            physInp.value = fmtNum(phys);
            rawInp.value = s.def.float_bits ? fmtNum(raw) : String(raw);
            if (enumSel) enumSel.value = (s.def.enum_values ?? []).some(e => e.value === raw) ? String(raw) : "";
            if (s.def.multiplexor) refreshBranches();
            await updateRunningSim(key);
            scheduleAutoSave("sim signal value changed");
        };

        el.querySelectorAll<HTMLInputElement>(".sim-phys-input").forEach(inp => {
            inp.addEventListener("change", () => {
                setSignalValue(parseInt(inp.dataset.idx ?? "0"), parseFloat(inp.value) || 0);
            });
        });
        el.querySelectorAll<HTMLInputElement>(".sim-raw-input").forEach(inp => {
            inp.addEventListener("change", () => {
                const i = parseInt(inp.dataset.idx ?? "0");
                // parseFloat: float signals take fractional raw values; integer
                // signals get re-rounded by normalizeSignalValue anyway.
                const raw = parseFloat(inp.value) || 0;
                setSignalValue(i, rawToPhys(entry.signals[i].def, raw));
            });
        });
        el.querySelectorAll<HTMLSelectElement>(".sim-enum-sel").forEach(sel => {
            sel.addEventListener("change", () => {
                if (sel.value === "") return;
                const i = parseInt(sel.dataset.idx ?? "0");
                setSignalValue(i, rawToPhys(entry.signals[i].def, parseInt(sel.value)));
            });
        });
        el.querySelectorAll<HTMLSelectElement>(".sim-gen-sel").forEach(sel => {
            sel.addEventListener("change", async () => {
                const i = parseInt(sel.dataset.idx ?? "0");
                const s = entry.signals[i];
                const v = sel.value;
                sel.title = simGenTooltip(v);
                if (v === "") s.gen = null;
                else if (v === "counter") s.gen = { mode: "counter" };
                else if (v === "xor8" || v === "sum8" || v === "crc8_sae") s.gen = { mode: "checksum", algorithm: v };
                else {
                    // Waveform: keep parameters when switching between shapes;
                    // otherwise default to the signal's DBC range over 1 s.
                    const prev = isWaveformGen(s.gen) ? s.gen : null;
                    const hasRange = s.def.max > s.def.min;
                    s.gen = {
                        mode: v as "ramp" | "sine" | "toggle",
                        min: prev?.min ?? (hasRange ? s.def.min : 0),
                        max: prev?.max ?? (hasRange ? s.def.max : 100),
                        period_ms: prev?.period_ms ?? 1000,
                    };
                }
                const row = el.querySelectorAll(".sim-signal-row")[i];
                const params = el.querySelector<HTMLElement>(`.sim-gen-params[data-idx="${i}"]`)!;
                params.style.display = isWaveformGen(s.gen) ? "" : "none";
                if (isWaveformGen(s.gen)) {
                    params.querySelector<HTMLInputElement>(".gen-min")!.value = fmtNum(s.gen!.min!);
                    params.querySelector<HTMLInputElement>(".gen-max")!.value = fmtNum(s.gen!.max!);
                    params.querySelector<HTMLInputElement>(".gen-period")!.value = String(s.gen!.period_ms!);
                }
                // Generated signals ignore the entered value — disable its inputs.
                row.querySelectorAll<HTMLInputElement | HTMLSelectElement>(".sim-phys-input, .sim-raw-input, .sim-enum-sel")
                    .forEach(inp => { inp.disabled = s.gen != null; });
                if (s.def.multiplexor) refreshBranches();
                await updateRunningSim(key);
                scheduleAutoSave("sim generator changed");
            });
        });
        el.querySelectorAll<HTMLElement>(".sim-gen-params").forEach(params => {
            const i = parseInt(params.dataset.idx ?? "0");
            params.querySelectorAll<HTMLInputElement>("input").forEach(inp => {
                inp.addEventListener("change", async () => {
                    const g = entry.signals[i].gen;
                    if (!isWaveformGen(g)) return;
                    g!.min = parseFloat(params.querySelector<HTMLInputElement>(".gen-min")!.value) || 0;
                    g!.max = parseFloat(params.querySelector<HTMLInputElement>(".gen-max")!.value) || 0;
                    g!.period_ms = Math.max(1, parseInt(params.querySelector<HTMLInputElement>(".gen-period")!.value) || 1000);
                    await updateRunningSim(key);
                    scheduleAutoSave("sim generator params changed");
                });
            });
        });
    } else {
        const idHex = entry.canId.toString(16).toUpperCase().padStart(3, "0");
        const lengths = entry.format === "fd" ? FD_LENGTHS : FD_LENGTHS.slice(0, 9);
        const pendingChannelOption = entry.pendingChannelId
            ? `<option value="" selected disabled>${escapeHtml(entry.pendingChannelId)}</option>`
            : "";
        el.innerHTML = `
      <div class="sim-group-header toolbar">
        <span class="sim-kind-badge kind-raw">RAW</span>
        <select class="control sim-channel-sel" aria-label="CAN channel">
          ${pendingChannelOption}
          ${[...channels].map(([h, ch]) => `<option value="${h}"${h === entry.channel ? " selected" : ""}>${escapeHtml(ch.config.display_name || (ch.info.backend === "none" ? "Unassigned" : ch.info.name))}</option>`).join("")}
        </select>
        <div class="toolbar-group">
          <span class="label-muted">Period</span>
          <input type="number" class="sim-period small-input" aria-label="Transmission period in milliseconds" value="${entry.periodMs}" min="10">
          <span class="label-muted">ms</span>
        </div>
        <span class="sim-state" role="status" aria-live="polite"></span>
        <div class="sim-actions">
          ${simSendOnceControl()}
          <button class="btn sim-toggle">Start</button>
          <button class="btn btn-icon btn-danger sim-remove" aria-label="Remove simulation entry">✕</button>
        </div>
      </div>
      <div class="sim-group-body">
        ${simNameField(entry)}
        <div class="sim-raw-data-row">
          <span class="label-muted">ID</span>
          <input type="text" class="sim-canid-input small-input" aria-label="CAN ID in hexadecimal" value="${idHex}" maxlength="10" placeholder="hex">
          <label class="sim-ext-label label-muted"><input type="checkbox" class="sim-ext-cb"${entry.isExtended ? " checked" : ""}> Ext</label>
          ${simFormatControls(entry)}
        </div>
        <div class="sim-raw-data-row">
          <span class="label-muted">Bytes</span>
          <select class="control sim-dlc-sel" aria-label="Data length">
            ${lengths.includes(entry.dlc) ? "" : '<option value="" disabled selected>Select length</option>'}
            ${lengths.map(n => `<option value="${n}"${n === entry.dlc ? " selected" : ""}>${n}</option>`).join("")}
          </select>
          <span class="label-muted">Data</span>
          <div class="sim-bytes">
            ${entry.data.slice(0, entry.format === "fd" ? 64 : 8).map((b, i) => `<input type="text" class="control sim-byte" aria-label="Data byte ${i + 1} in hexadecimal" data-idx="${i}" value="${b.toString(16).toUpperCase().padStart(2, "0")}" maxlength="2"${i >= entry.dlc ? " disabled" : ""}>`).join("")}
          </div>
        </div>
      </div>`;

        el.querySelector<HTMLSelectElement>(".sim-channel-sel")!.addEventListener("change", async (e) => {
            const wasRunning = entry.running;
            await stopSim(key);
            entry.channel = parseInt((e.target as HTMLSelectElement).value);
            delete entry.pendingChannelId;
            scheduleAutoSave("sim channel changed");
            const listenOnly = isChannelListenOnly(entry.channel);
            if (wasRunning && !listenOnly) await startSim(key);
            updateSimTxStatus();
        });
        el.querySelector<HTMLInputElement>(".sim-canid-input")!.addEventListener("change", async (e) => {
            const input = e.target as HTMLInputElement;
            const typedId = input.value.trim();
            const canId = /^(?:0x)?[0-9a-f]{1,8}$/i.test(typedId) ? parseInt(typedId, 16) : NaN;
            if (!Number.isInteger(canId) || canId > 0x1FFFFFFF) {
                input.value = entry.canId.toString(16).toUpperCase().padStart(3, "0");
                log("warn", "Enter a hexadecimal CAN ID from 0 to 1FFFFFFF");
                return;
            }
            entry.canId = canId;
            input.value = canId.toString(16).toUpperCase().padStart(3, "0");
            // An id that doesn't fit in 11 bits can only be an extended frame;
            // reflect that in the checkbox so the UI matches what will be sent.
            if (entry.canId > 0x7FF && !entry.isExtended) {
                entry.isExtended = true;
                el.querySelector<HTMLInputElement>(".sim-ext-cb")!.checked = true;
            }
            scheduleAutoSave("sim CAN ID changed");
            updateQuickSend();
            await updateRunningSim(key);
        });
        el.querySelector<HTMLInputElement>(".sim-ext-cb")!.addEventListener("change", async (e) => {
            const cb = e.target as HTMLInputElement;
            // Unchecking is only meaningful while the id fits in 11 bits.
            if (!cb.checked && entry.canId > 0x7FF) {
                cb.checked = true;
                return;
            }
            entry.isExtended = cb.checked;
            scheduleAutoSave("sim frame format changed");
            updateQuickSend();
            await updateRunningSim(key);
        });
        el.querySelector<HTMLSelectElement>(".sim-dlc-sel")!.addEventListener("change", async (e) => {
            entry.dlc = parseInt((e.target as HTMLSelectElement).value);
            scheduleAutoSave("sim DLC changed");
            el.querySelectorAll<HTMLInputElement>(".sim-byte").forEach((inp, i) => {
                inp.disabled = i >= entry.dlc;
            });
            updateSimTxStatus();
            await updateRunningSim(key);
        });
        el.querySelector<HTMLInputElement>(".sim-period")!.addEventListener("input", async (e) => {
            entry.periodMs = parseInt((e.target as HTMLInputElement).value) || 100;
            scheduleAutoSave("sim period changed");
            await updateRunningSim(key);
        });
        el.querySelectorAll<HTMLInputElement>(".sim-byte").forEach(inp => {
            inp.addEventListener("input", async () => {
                inp.value = inp.value.replace(/[^a-f0-9]/gi, "");
                entry.data[parseInt(inp.dataset.idx ?? "0")] = parseInt(inp.value, 16) || 0;
                scheduleAutoSave("sim data changed");
                await updateRunningSim(key);
            });
            inp.addEventListener("blur", () => {
                const i = parseInt(inp.dataset.idx ?? "0");
                inp.value = entry.data[i].toString(16).toUpperCase().padStart(2, "0");
            });
        });
    }

    const nameInput = el.querySelector<HTMLInputElement>(".sim-name")!;
    nameInput.addEventListener("input", () => {
        const name = nameInput.value.trim() || undefined;
        if (entry.name === name) return;
        entry.name = name;
        updateQuickSend();
        scheduleAutoSave("sim name changed");
    });
    nameInput.addEventListener("blur", () => { nameInput.value = entry.name ?? ""; });
    bindSimSendOnce(key, el.querySelector<HTMLButtonElement>(".sim-send-once")!,
        el.querySelector<HTMLElement>(".send-once-feedback")!);
    el.querySelector<HTMLSelectElement>(".sim-format-sel")!.addEventListener("change", async e => {
        entry.format = (e.target as HTMLSelectElement).value === "fd" ? "fd" : "classical";
        if (entry.format === "classical") {
            entry.brs = false;
            // Require an explicit length before replacing an active or armed payload.
            if (entry.kind === "raw" && !entry.running && entry.periodicHandle === null &&
                (entry.dlc > 8 || !FD_LENGTHS.includes(entry.dlc))) {
                entry.dlc = 8;
            }
        } else if (entry.kind === "raw" && entry.data.length < 64) {
            entry.data = Array.from({ length: 64 }, (_, i) => entry.data[i] ?? 0);
        }
        const replacement = createSimEntryEl(key, entry);
        el.replaceWith(replacement);
        replacement.querySelector<HTMLSelectElement>(".sim-format-sel")!.focus();
        updateSimTxStatus();
        await updateRunningSim(key);
        scheduleAutoSave("sim transmit format changed");
    });
    el.querySelector<HTMLInputElement>(".sim-brs-cb")!.addEventListener("change", async e => {
        entry.brs = (e.target as HTMLInputElement).checked;
        await updateRunningSim(key);
        scheduleAutoSave("sim BRS changed");
    });
    el.querySelector(".sim-toggle")!.addEventListener("click", async () => {
        try {
            entry.running || entry.periodicHandle !== null ? await stopSim(key) : await startSim(key);
        } catch { /* stopSim retains the handle and displays the error for retry. */ }
    });
    const remove = async () => {
        if (simEntries.get(key) !== entry || entry.pendingStarts || entry.pendingStops) return;
        try { await removeSimEntry(key); }
        catch { /* Keep the entry visible when backend removal fails. */ }
    };
    el.querySelector(".sim-remove")!.addEventListener("click", remove);
    const openMenu = (x: number, y: number, trigger: HTMLElement) => {
        const items: ContextMenuItem[] = [{
            label: "Duplicate",
            action: () => { if (simEntries.get(key) === entry) duplicateSimEntry(entry); },
        }];
        if (entry.kind === "message") {
            items.push({
                label: "Convert to Raw",
                disabledReason: convertingSimMessages.has(entry) ? "Converting to raw…" : simConversionError(entry),
                action: () => {
                    if (simEntries.get(key) !== entry) return;
                    trigger.focus();
                    void convertSimMessage(key, entry, el.ownerDocument);
                },
            });
        }
        items.push({
            label: "Create response rule…",
            action: () => responses.create(entry.entryId),
        }, {
            label: "Remove", danger: true, action: remove,
            disabledReason: entry.pendingStarts || entry.pendingStops ? "Transmission update in progress" : undefined,
        });
        showContextMenu(x, y, items, el.ownerDocument, trigger);
    };
    el.addEventListener("contextmenu", event => {
        event.preventDefault();
        openMenu(event.clientX, event.clientY, el);
    });
    el.addEventListener("keydown", event => {
        if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
        event.preventDefault();
        const trigger = event.target as HTMLElement;
        const rect = (trigger === el ? el.querySelector(".sim-group-header")! : trigger).getBoundingClientRect();
        openMenu(rect.left, rect.bottom, trigger);
    });
    updateSimEntryStatus(el, entry);
    responses.bindFrame(el, entry.entryId);
    return el;
}

function simNameField(entry: SimEntry): string {
    return `<label class="sim-raw-data-row label-muted">Name
        <input type="text" class="control sim-name" value="${escapeHtml(entry.name ?? "")}" placeholder="Optional">
    </label>`;
}

function simSendOnceControl(buttonClass = "sim-send-once"): string {
    return `<div class="send-once-control">
        <button type="button" class="btn ${buttonClass}"><span>Send once</span></button>
        <span class="send-once-feedback" role="status"></span>
    </div>`;
}

function renderSimEntries() {
    const container = viewElement("sim-entries")!;
    const remaining = new Map(simEntries);
    for (const row of Array.from(container.children) as HTMLElement[]) {
        const key = row.dataset.simKey;
        if (!key) continue;
        const entry = remaining.get(key);
        if (entry) {
            row.replaceWith(createSimEntryEl(key, entry));
            remaining.delete(key);
        } else {
            row.remove();
        }
    }
    for (const [key, entry] of remaining) container.appendChild(createSimEntryEl(key, entry));
    updateQuickSend();
}

function setupQuickSend() {
    const toggle = document.getElementById("btn-quick-send")!;
    const panel = document.getElementById("quick-send-panel")!;
    const setExpanded = (expanded: boolean) => {
        toggle.setAttribute("aria-expanded", String(expanded));
        panel.hidden = !expanded;
    };
    setExpanded(preferences.quickSendExpanded === true);
    toggle.addEventListener("click", () => {
        const expanded = panel.hidden === true;
        setExpanded(expanded);
        preferences.quickSendExpanded = expanded;
        savePreferences();
    });
    document.getElementById("quick-send-filter")!.addEventListener("input", updateQuickSend);
}

function createQuickSendRow(key: string, send?: () => void): HTMLElement {
    const row = document.createElement("div");
    row.className = "quick-send-row";
    row.innerHTML = `
        <div class="quick-send-label">
            <div class="quick-send-name"></div>
            <div class="quick-send-detail"></div>
        </div>
        ${simSendOnceControl("btn-sm quick-send-action")}
        <div class="quick-send-reason" id="quick-send-reason-${key}"></div>`;
    const button = row.querySelector<HTMLButtonElement>(".quick-send-action")!;
    if (send) {
        button.addEventListener("click", send);
        row.querySelector(".quick-send-reason")!.setAttribute("role", "status");
    } else {
        bindSimSendOnce(key, button, row.querySelector<HTMLElement>(".send-once-feedback")!);
    }
    return row;
}

function renderSimSendFeedback(button: HTMLButtonElement, feedback: HTMLElement, state?: SimSendFeedback) {
    if (state?.pending) button.setAttribute("aria-disabled", "true");
    else button.removeAttribute("aria-disabled");
    const result = state?.showProgress ? undefined : state?.result;
    if (result) feedback.dataset.result = result;
    else delete feedback.dataset.result;
    let text = state?.showProgress ? "Sending…" : result === "sent" ? "Sent" : result === "error" ? "Failed" : "";
    if (result && state && state.count > 1) text += ` ×${state.count}`;
    if (feedback.textContent !== text) feedback.textContent = text;
}

function bindSimSendOnce(key: string, button: HTMLButtonElement, feedback: HTMLElement) {
    button.dataset.sendOnceKey = key;
    const initialState = simSendFeedback.get(key);
    if (initialState) renderSimSendFeedback(button, feedback, initialState);
    const updateControls = () => {
        const state = simSendFeedback.get(key);
        viewElements<HTMLButtonElement>(`[data-send-once-key="${key}"]`).forEach(control => {
            renderSimSendFeedback(control, control.nextElementSibling as HTMLElement, state);
        });
    };
    button.addEventListener("click", async () => {
        const state = simSendFeedback.get(key) ?? { pending: false, showProgress: false, count: 0 };
        if (button.disabled || state.pending) return;
        clearTimeout(state.clearTimer);
        state.pending = true;
        simSendFeedback.set(key, state);
        updateControls();
        const progressTimer = setTimeout(() => {
            state.showProgress = true;
            updateControls();
        }, 200);
        try {
            const result = await sendSimOnce(key) ? "error" : "sent";
            state.count = state.result === result ? state.count + 1 : 1;
            state.result = result;
        } finally {
            clearTimeout(progressTimer);
            state.pending = false;
            state.showProgress = false;
            state.clearTimer = setTimeout(() => {
                simSendFeedback.delete(key);
                updateControls();
            }, 2500);
            updateControls();
        }
    });
}

function updateQuickSend() {
    const filter = (document.getElementById("quick-send-filter") as HTMLInputElement).value.trim().toLowerCase();
    const list = document.getElementById("quick-send-list")!;
    const empty = document.getElementById("quick-send-empty")!;
    const stale = new Set(quickSendRows.keys());
    let anyVisible = false;
    const updateRow = (key: string, title: string, detail: string, search: string, reason: string, transfer?: IsoTpQuickSendEntry) => {
        stale.delete(key);
        let row = quickSendRows.get(key);
        if (!row) {
            row = createQuickSendRow(key, transfer?.send);
            quickSendRows.set(key, row);
            list.appendChild(row);
        }
        const name = row.querySelector<HTMLElement>(".quick-send-name")!;
        name.textContent = name.title = title;
        const meta = row.querySelector<HTMLElement>(".quick-send-detail")!;
        meta.textContent = meta.title = detail;
        const button = row.querySelector<HTMLButtonElement>(".quick-send-action")!;
        button.setAttribute("aria-label", `Send once: ${title}, ${detail}`);
        button.disabled = !!reason;
        button.title = reason || (transfer ? "Send one ISO-TP message" : "Send one frame");
        const reasonEl = row.querySelector<HTMLElement>(".quick-send-reason")!;
        const status = transfer?.feedback || reason;
        row.toggleAttribute("data-transfer-failed", transfer?.failed === true);
        if (reasonEl.textContent !== status) reasonEl.textContent = status;
        if (status) button.setAttribute("aria-describedby", reasonEl.id);
        else button.removeAttribute("aria-describedby");
        row.hidden = !`${title} ${detail} ${search}`.toLowerCase().includes(filter);
        anyVisible ||= !row.hidden;
    };

    for (const [key, entry] of simEntries) {
        const message = entry.kind === "message";
        const canId = message ? entry.messageId & 0x1FFFFFFF : entry.canId;
        const id = `0x${canId.toString(16).toUpperCase().padStart(3, "0")}`;
        const extended = message ? entry.messageId > 0x7FF : entry.isExtended;
        const channel = !message && entry.pendingChannelId ? entry.pendingChannelId
            : entry.channel ? channelName(entry.channel) : "Unassigned";
        const title = entry.name || (message ? entry.messageName : id);
        const detail = [title === id ? "" : id, extended ? "Ext" : "", channel].filter(Boolean).join(" · ");
        const state = simEntryStatus(entry);
        updateRow(key, title, detail, message ? entry.messageName : "", state.reason);
    }

    for (const [index, entry] of pendingSimMessages.entries()) {
        const id = `0x${(entry.message_id & 0x1FFFFFFF).toString(16).toUpperCase().padStart(3, "0")}`;
        const handle = idToHandle(entry.channel);
        const channel = handle === undefined ? entry.channel : channelName(handle);
        const title = entry.name?.trim() || id;
        const detail = title === id ? channel : `${id} · ${channel}`;
        updateRow(`pending::${index}`, title, detail, "", "DBC message unavailable");
    }

    for (const entry of getIsoTpQuickSend()) {
        updateRow(entry.key, entry.title, entry.detail, entry.search, entry.reason, entry);
    }

    for (const key of stale) {
        quickSendRows.get(key)!.remove();
        quickSendRows.delete(key);
    }
    empty.hidden = anyVisible;
    empty.textContent = quickSendRows.size ? "No matching entries." : "Add an entry in Transmit.";
}

// ── Sim actions ───────────────────────────────────────────────────────────────

function simFormatError(entry: SimEntry, channelMode?: FrameFormat): string {
    if (entry.format === null) return "Select a transmit frame format";
    if (entry.format === "fd" && channelMode !== "fd") return "Enable CAN FD on this channel";

    if (entry.kind === "raw") {
        const validLength = FD_LENGTHS.includes(entry.dlc) && (entry.format === "fd" || entry.dlc <= 8);
        if (!validLength) return "Select a valid payload length";
    } else {
        if (entry.format === "classical" && entry.dlc > 8) return "Message exceeds the 8-byte CAN frame limit";
        if (entry.format === "fd" && entry.dlc > 64) return "Message exceeds the CAN FD frame limit";
    }
    return "";
}

function canRegisterSim(entry: SimEntry): boolean {
    const channel = channels.get(entry.channel);
    return appRunning && !!channel?.open && channel.config.enabled !== false && !channel.config.listen_only && !simFormatError(entry, channel.config.mode);
}

function simConversionError(entry: SimMessageEntry): string {
    if (entry.running || entry.periodicHandle !== null || entry.pendingStarts || entry.pendingStops) {
        return "Stop periodic transmission before converting to raw";
    }
    const channel = channels.get(entry.channel);
    if (!channel?.dbc) return "Load the DBC before converting to raw";
    return simFormatError(entry, "fd");
}

// Use the same confirmed registration as the footer, including while removal is pending.
function simEntryStatus(entry: SimEntry) {
    const ch = channels.get(entry.channel);
    const active = entry.periodicHandle !== null;
    const busy = !!(entry.pendingStarts || entry.pendingStops || ch?.toggling);
    const unavailable = ch?.config.enabled === false ? "Channel disabled"
        : !ch || ch.available === false ? "Channel disconnected; reconnect it and start capture"
        : ch.config.listen_only ? "Channel is listen-only; sending is disabled"
        : ch.error && !ch.open ? `Channel unavailable: ${ch.error}` : "";
    const formatError = simFormatError(entry, ch?.config.mode);
    let label = "Idle", detail = "";
    if (entry.pendingStops) {
        label = "Stopping";
        detail = active ? "Transmission registered until removal completes" : "Waiting for pending registration to finish";
    } else if (entry.txError) {
        label = "Error";
        detail = `${entry.txError}${active ? "; transmission still registered" : ""}`;
    } else if (active) {
        label = "Transmitting";
    } else if (entry.pendingStarts && appRunning && ch?.open && !unavailable) {
        label = "Starting";
        detail = "Registration pending";
    } else if (unavailable) {
        label = ch?.config.enabled === false ? "Disabled" : ch?.config.listen_only ? "Listen-only" : "Disconnected";
        detail = `${unavailable}${entry.running ? "; armed" : ""}`;
    } else if (formatError) {
        label = "Error";
        detail = formatError;
    } else if (entry.running) {
        label = "Armed";
        detail = "Waiting for capture to start";
    }
    const stopping = entry.running || active;
    const action: "Start" | "Stop" | "Arm" | "Disarm" | "Retry" =
        stopping ? (active ? "Stop" : "Disarm") : entry.txError ? "Retry" : appRunning && ch?.open ? "Start" : "Arm";
    const reason = unavailable || formatError || (busy ? detail || "Transmission update in progress" :
        !appRunning || !ch?.open ? "Start capture to send this frame once" : "");
    return {
        label, detail, active,
        action,
        toggleDisabled: busy || (!stopping && !!(unavailable || formatError)),
        sendDisabled: !!reason,
        reason,
    };
}

function updateSimEntryStatus(el: HTMLElement, entry: SimEntry) {
    const state = simEntryStatus(entry);
    const status = el.querySelector<HTMLElement>(".sim-state")!;
    status.textContent = state.detail ? `${state.label}: ${state.detail}` : state.label;
    status.dataset.state = state.label.toLowerCase();
    const toggle = el.querySelector<HTMLButtonElement>(".sim-toggle")!;
    toggle.textContent = state.action;
    toggle.disabled = state.toggleDisabled;
    const actionHelp = {
        Start: "Send this frame repeatedly at the configured interval",
        Stop: "Stop sending this frame periodically",
        Arm: "Start periodic transmission when capture starts",
        Disarm: "Cancel the scheduled start of periodic transmission",
        Retry: "Retry starting periodic transmission",
    };
    toggle.title = state.toggleDisabled ? state.reason || state.detail : actionHelp[state.action];
    toggle.classList.toggle("btn-primary", state.action === "Start");
    toggle.classList.toggle("running", state.active);
    const send = el.querySelector<HTMLButtonElement>(".sim-send-once")!;
    send.disabled = state.sendDisabled;
    send.title = state.reason || "Send one frame";
    el.querySelector<HTMLButtonElement>(".sim-remove")!.disabled = !!(entry.pendingStarts || entry.pendingStops);
}

// Footer indicator: how many periodic transmissions are actively registered
// with the backend right now — a reminder that the tool is generating bus
// traffic, not just observing. Counts backend registrations (periodicHandle),
// not user intent (running): entries marked running while capture is stopped
// transmit nothing. The tooltip lists each transmission.
function updateSimTxStatus() {
    responses.refresh();
    for (const [key, entry] of simEntries) {
        const row = viewQuery<HTMLElement>(`[data-sim-key="${key}"]`);
        if (row) updateSimEntryStatus(row, entry);
    }
    updateQuickSend();
    const el = document.getElementById("sim-tx-status")!;
    const active = [...simEntries.values()].filter(e => e.periodicHandle !== null).map(e => e.kind === "message"
        ? `${e.messageName} @ ${e.periodMs} ms → ${channelName(e.channel)}`
        : `0x${e.canId.toString(16).toUpperCase()} @ ${e.periodMs} ms → ${channelName(e.channel)}`);
    active.push(...getIsoTpPeriodicSummaries());
    if (active.length === 0) {
        el.style.display = "";  // back to the stylesheet default (none)
        delete el.dataset.tip;
        return;
    }
    // Must be an explicit inline value: "" would fall back to the
    // stylesheet's display:none and the indicator would never appear.
    // inline-flex matches the .bus-chip layout the element is styled as.
    el.style.display = "inline-flex";
    document.getElementById("sim-tx-text")!.textContent = `${active.length} periodic TX`;
    el.dataset.tip = active.join("\n");
}

function addSimSignal(handle: number, sig: DbcSignal) {
    const dbc = channels.get(handle)?.dbc;
    if (!dbc) { log("warn", "No DBC loaded for this channel"); return; }
    const msg = dbc.messages[sig.message_id];
    if (!msg) return;
    addSimMessage(handle, msg);
}

// Default sim value for a signal: the DBC's GenSigStartValue when declared
// (already converted to physical by the backend), else the range minimum.
function simDefaultValue(sig: DbcSignal): number {
    return sig.start_value ?? sig.min ?? 0;
}

// A message is always simulated as a whole (one entry, all its signals);
// this also covers messages with zero signals — they get an entry with an
// empty signal list, sending a zero-filled frame of the message's DLC.
function addSimMessage(handle: number, msg: DbcMessage) {
    responses.frames();
    const key = `msg::${++msgEntryCounter}`;

    const entry: SimMessageEntry = {
        entryId: crypto.randomUUID(),
        kind: "message", channel: handle,
        messageId: msg.key ?? msg.id, messageName: msg.name, dlc: msg.dlc, dbcFormat: msg.frame_format,
        format: defaultSimFormat(msg), brs: false,
        signals: msg.signals.map(s => ({ def: s, value: simDefaultValue(s), gen: null })),
        periodMs: msg.cycle_time_ms ?? 100, running: false, periodicHandle: null,
    };
    simEntries.set(key, entry);
    viewElement("sim-entries")!.appendChild(createSimEntryEl(key, entry));
    updateQuickSend();
    updateSignalHighlights();
    scheduleAutoSave("sim message added");
}

function addRawFrame() {
    const key = `raw::${++rawEntryCounter}`;
    const entry: SimRawEntry = {
        entryId: crypto.randomUUID(),
        kind: "raw",
        channel: channels.size ? channels.keys().next().value as number : 0,
        canId: 0x100, isExtended: false, dlc: 8, format: "classical", brs: false,
        data: new Array(8).fill(0),
        periodMs: 100, running: false, periodicHandle: null,
    };
    simEntries.set(key, entry);
    viewElement("sim-entries")!.appendChild(createSimEntryEl(key, entry));
    updateQuickSend();
    scheduleAutoSave("sim raw entry added");
}

function responseFrames(): ResponseFrame[] {
    return [...simEntries.values()].map(entry => {
        const channel = channels.get(entry.channel);
        const raw = entry.kind === "raw";
        const id = raw ? entry.canId : entry.messageId & 0x1fffffff;
        const extended = raw ? entry.isExtended : entry.messageId > 0x7ff;
        const revision = channel?.dbc?.revision;
        const data = raw ? entry.data.slice(0, entry.dlc) : undefined;
        const target = raw ? { kind: "raw", can_id: id, is_extended: extended, data }
            : { ...simMessageCommand(entry), kind: "message", revision };
        const name = entry.name || (raw ? "Raw frame" : entry.messageName);
        const label = `${name} · ${fmtId(id, extended)} · ${channelName(entry.channel)}`;
        const error = !raw && (!revision || entry.unresolvedSignals?.length) ? "Review missing DBC signals or definitions"
            : !channel ? "Response channel missing"
            : channel.info.backend === "none" ? "Assign the response channel to an interface"
            : channel.config.enabled === false ? "Response channel disabled"
            : channel.config.listen_only ? "Response channel is listen-only"
            : simFormatError(entry, channel.config.mode)
            || (entry.pendingStops || entry.pendingStarts || (!raw && convertingSimMessages.has(entry)) ? "Frame update in progress" : "")
            || (appRunning && !channel.open ? "Response channel disconnected" : "");
        return {
            entryId: entry.entryId, label, error, id, extended, format: entry.format, brs: entry.brs,
            output: entry.channel, revision: raw ? undefined : revision, target,
            bytes: async () => data ?? (await invoke<{data: number[]}>("encode_message", { cmd: target, dbcRevision: revision })).data,
        };
    });
}

function simMessageCommand(entry: SimMessageEntry) {
    return {
        format: entry.format, brs: entry.brs, channel_handle: entry.channel, message_id: entry.messageId,
        signal_values: simSignalValues(entry), generators: simGenerators(entry),
    };
}

async function convertSimMessage(key: string, entry: SimMessageEntry, owner: Document) {
    if (convertingSimMessages.has(entry) || simConversionError(entry)) return;
    if (!await showConfirm(
        "Convert this message to a raw frame? This is irreversible. The signal settings and generators will be replaced with fixed bytes.",
        "Yes", { cancelLabel: "No", owner },
    )) return;
    if (simEntries.get(key) !== entry || convertingSimMessages.has(entry) || simConversionError(entry)) return;

    try { await responses.disarmFrame(entry.entryId); }
    catch (error) { log("error", String(error)); return; }
    if (simEntries.get(key) !== entry || convertingSimMessages.has(entry) || simConversionError(entry)) return;
    const channel = channels.get(entry.channel)!;
    const dbcRevision = channel.dbc!.revision;
    const cmd = simMessageCommand(entry);
    const encodedSettings = JSON.stringify(cmd);
    convertingSimMessages.add(entry);
    try {
        const frame = await invoke<{
            can_id: number; is_extended: boolean; format: FrameFormat; brs: boolean; data: number[];
        }>("encode_message", { cmd, dbcRevision });
        if (simEntries.get(key) !== entry) return;
        if (simConversionError(entry) || channels.get(entry.channel) !== channel || channel.dbc?.revision !== dbcRevision
            || JSON.stringify(simMessageCommand(entry)) !== encodedSettings) {
            log("warn", "Transmit settings changed during conversion. Try converting again.");
            return;
        }

        const raw: SimRawEntry = {
            entryId: entry.entryId,
            kind: "raw", name: entry.name ?? entry.messageName, channel: entry.channel,
            canId: frame.can_id, isExtended: frame.is_extended, format: frame.format, brs: frame.brs,
            dlc: frame.data.length,
            data: Array.from({ length: frame.format === "fd" ? 64 : 8 }, (_, i) => frame.data[i] ?? 0),
            periodMs: entry.periodMs, running: false, periodicHandle: null,
        };
        simEntries.set(key, raw);
        const replacement = createSimEntryEl(key, raw);
        viewQuery(`[data-sim-key="${key}"]`)?.replaceWith(replacement);
        replacement.querySelector<HTMLInputElement>(".sim-canid-input")!.focus();
        updateQuickSend();
        updateSignalHighlights();
        scheduleAutoSave("sim message converted to raw");
    } catch (e) {
        log("error", `Could not convert message to raw: ${e}`);
    } finally {
        convertingSimMessages.delete(entry);
    }
}

function duplicateSimEntry(entry: SimEntry) {
    const { running, periodicHandle, operation, pendingStarts, pendingStops, txError, ...config } = entry;
    const key = config.kind === "message" ? `msg::${++msgEntryCounter}` : `raw::${++rawEntryCounter}`;
    const fallbackName = config.kind === "message" ? config.messageName
        : `0x${config.canId.toString(16).toUpperCase().padStart(3, "0")}`;
    const initialState = { entryId: crypto.randomUUID(), name: `${config.name || fallbackName} (copy)`, running: false, periodicHandle: null };
    const copy: SimEntry = config.kind === "message" ? {
        ...config,
        ...initialState,
        signals: config.signals.map(signal => ({ ...signal, gen: signal.gen && { ...signal.gen } })),
        unresolvedSignals: config.unresolvedSignals?.map(signal => ({
            ...signal, generator: signal.generator && { ...signal.generator },
        })),
    } : { ...config, ...initialState, data: [...config.data] };

    simEntries.set(key, copy);
    const row = createSimEntryEl(key, copy);
    viewElement("sim-entries")!.appendChild(row);
    updateQuickSend();
    updateSignalHighlights();
    scheduleAutoSave("sim entry duplicated");
    const nameInput = row.querySelector<HTMLInputElement>(".sim-name")!;
    nameInput.focus();
    nameInput.select();
}

async function removeSimEntry(key: string) {
    const entry = simEntries.get(key);
    if (entry) await responses.disarmFrame(entry.entryId);
    if (entry) await stopSim(key);
    simEntries.delete(key);
    viewQuery(`[data-sim-key="${key}"]`)?.remove();
    updateQuickSend();
    updateSignalHighlights();
    scheduleAutoSave("sim entry removed");
}

async function sendSimOnce(key: string): Promise<string> {
    const entry = simEntries.get(key);
    if (!entry) return "This simulation entry is no longer available";
    const { reason } = simEntryStatus(entry);
    if (reason) {
        log("warn", `Cannot send: ${reason}`);
        return reason;
    }
    try {
        if (entry.kind === "message") {
            await invoke("send_message", { cmd: simMessageCommand(entry) });
        } else {
            await invoke("send_frame", { cmd: { format: entry.format, brs: entry.brs, channel_handle: entry.channel, can_id: entry.canId, data: entry.data.slice(0, entry.dlc), is_extended: entry.isExtended } });
        }
        return "";
    } catch (e) {
        const error = `Send error: ${e}`;
        log("error", error);
        return error;
    }
}

// Serialize registration/removal per entry: a Stop must wait for an in-flight
// add to return its handle before removing it. A following Start queues behind it.
function queueSimOperation(entry: SimEntry, action: () => Promise<void>, pending?: "pendingStarts" | "pendingStops"): Promise<void> {
    if (pending) {
        entry[pending] = (entry[pending] ?? 0) + 1;
        updateSimTxStatus();
    }
    const operation = (entry.operation ?? Promise.resolve()).catch(() => {}).then(action).finally(() => {
        if (pending) {
            entry[pending] = (entry[pending] ?? 1) - 1;
            updateSimTxStatus();
        }
    });
    entry.operation = operation;
    return operation;
}

async function startSim(key: string) {
    const entry = simEntries.get(key);
    if (!entry) return;
    if (!entry.channel) { log("warn", "Select a channel first"); return; }
    delete entry.txError;
    // Capture startup and reconnect also register already armed schedules.
    if (!entry.running) {
        entry.running = true;
        scheduleAutoSave("sim started");
    }
    await queueSimOperation(entry, async () => {
        if (simEntries.get(key) !== entry || !entry.running || entry.periodicHandle !== null) return;
        if (!canRegisterSim(entry)) return;
        try {
            if (entry.kind === "message") {
                entry.periodicHandle = await invoke<number>("add_periodic_message", { cmd: { format: entry.format, brs: entry.brs, channel_handle: entry.channel, message_id: entry.messageId, signal_values: simSignalValues(entry), generators: simGenerators(entry), period_ms: entry.periodMs } });
            } else {
                entry.periodicHandle = await invoke<number>("add_periodic_frame", { cmd: { format: entry.format, brs: entry.brs, channel_handle: entry.channel, can_id: entry.canId, data: entry.data.slice(0, entry.dlc), period_ms: entry.periodMs, is_extended: entry.isExtended } });
            }
            updateSimTxStatus();
        } catch (e) {
            log("error", `Sim start error: ${e}`);
            entry.running = false;
            entry.txError = `Start failed: ${e}`;
            scheduleAutoSave("sim start failed");
        }
    }, "pendingStarts");
}

async function stopSim(key: string) {
    const entry = simEntries.get(key);
    if (!entry) return;
    entry.running = false;
    delete entry.txError;
    await queueSimOperation(entry, async () => {
        if (entry.periodicHandle !== null) {
            try {
                await invoke("remove_periodic", { cmd: { channel_handle: entry.channel, periodic_handle: entry.periodicHandle } });
                entry.periodicHandle = null;
            } catch (e) {
                entry.running = true;
                entry.txError = `Stop failed: ${e}`;
                log("error", `Sim stop error: ${e}`);
                scheduleAutoSave("sim stop failed");
                throw e;
            }
        }
        delete entry.txError;
        updateSimTxStatus();
        scheduleAutoSave("sim stopped");
    }, "pendingStops");
}

// Push an edited entry's current values/generators/period to its running
// backend periodic in place — the send deadline is preserved, so there is no
// transmission gap or phase reset. Rejected edits leave the last valid
// registration active so users can correct the entry and try again.
async function updateRunningSim(key: string) {
    const entry = simEntries.get(key);
    if (!entry) return;
    if (entry.running && entry.periodicHandle === null && !entry.pendingStarts && !entry.pendingStops && canRegisterSim(entry)) {
        await startSim(key);
        return;
    }
    try {
        await queueSimOperation(entry, async () => {
            if (simEntries.get(key) !== entry || !entry.running || entry.periodicHandle === null) return;
            const formatError = simFormatError(entry, channels.get(entry.channel)?.config?.mode);
            if (formatError) throw new Error(formatError);
            if (entry.kind === "message") {
                await invoke("update_periodic_message", { cmd: { format: entry.format, brs: entry.brs, channel_handle: entry.channel, periodic_handle: entry.periodicHandle, message_id: entry.messageId, signal_values: simSignalValues(entry), generators: simGenerators(entry), period_ms: entry.periodMs } });
            } else {
                await invoke("update_periodic_frame", { cmd: { format: entry.format, brs: entry.brs, channel_handle: entry.channel, periodic_handle: entry.periodicHandle, can_id: entry.canId, is_extended: entry.isExtended, data: entry.data.slice(0, entry.dlc), period_ms: entry.periodMs } });
            }
            delete entry.txError;
            updateSimTxStatus();
        });
    } catch (e) {
        if (!entry.running || simEntries.get(key) !== entry) return;
        entry.txError = `Update failed: ${e}`;
        log("warn", entry.txError);
        updateSimTxStatus();
    }
}

// ── Project ───────────────────────────────────────────────────────────────────

// Channels are persisted by a stable "backend:name" id, since the u32 handle is
// ephemeral (reassigned each session). These convert at the persistence boundary.
function handleToId(handle: number): string {
    const ch = channels.get(handle);
    return ch ? `${ch.info.backend}:${ch.info.name}` : String(handle);
}

function idToHandle(id: string): number | undefined {
    for (const [h, ch] of channels) {
        if (`${ch.info.backend}:${ch.info.name}` === id) return h;
    }
    return undefined;
}

function buildProject(): Project {
    return {
        version: 3,
        channels: [
            ...[...channels.values()].map(ch => ({
                name: ch.info.name,
                display_name: ch.config.display_name ?? null,
                backend: ch.info.backend,
                dbc_path: ch.config.dbc_path,
                bitrate: ch.config.bitrate,
                mode: ch.config.mode,
                data_bitrate: ch.config.data_bitrate,
                timing: ch.config.timing,
                protocol: ch.config.protocol,
                listen_only: ch.config.listen_only,
                enabled: ch.config.enabled !== false,
            })),
            ...ghostChannels.map(g => ({
                name: g.config.name,
                display_name: g.config.display_name ?? null,
                backend: g.config.backend,
                dbc_path: g.config.dbc_path,
                bitrate: g.config.bitrate,
                mode: g.config.mode,
                data_bitrate: g.config.data_bitrate,
                timing: g.config.timing,
                protocol: g.config.protocol,
                listen_only: g.config.listen_only,
                enabled: g.config.enabled !== false,
            })),
        ],
        plot_panes: plotPanes.map((pane, index) => ({
            signals: [...(pendingPaneSignals[index] ?? []), ...[...pane.series.values()].map(s => ({
                signal_name: s.signalName, channel: handleToId(s.channel), message_id: s.messageId,
                message_is_extended: s.messageId > 0x7FF,
            }))],
            interpolation: pane.interpolation,
            show_points: pane.showPoints,
            y_min: pane.yLock?.min ?? null,
            y_max: pane.yLock?.max ?? null,
        })),
        response_rules: responses.definitions(),
        simulate_messages: [...pendingSimMessages, ...[...simEntries.values()]
            .filter((e): e is SimMessageEntry => e.kind === "message")
            .map(e => ({
                entry_id: e.entryId,
                name: e.name,
                channel: handleToId(e.channel),
                message_id: e.messageId,
                message_is_extended: e.messageId > 0x7FF,
                format: e.format, brs: e.brs,
                period_ms: e.periodMs,
                running: e.running,
                signals: simMessageSettings(e),
            }))],
        simulate_raw_frames: [...simEntries.values()]
            .filter((e): e is SimRawEntry => e.kind === "raw")
            .map(e => ({ entry_id: e.entryId, name: e.name, channel: e.pendingChannelId ?? handleToId(e.channel), can_id: e.canId, is_extended: e.isExtended, format: e.format, brs: e.brs, dlc: e.dlc, data: e.data, period_ms: e.periodMs, running: e.running })),
        trace_filters: {
            channels: traceFilterChannels ? [...traceFilterChannels].map(handleToId) : null,
            can_ids: traceFilterCanIds ? [...traceFilterCanIds] : null,
            can_id_mask: traceFilterCanIdMask ?? undefined,
            msg_names: traceFilterMsgNames ? [...traceFilterMsgNames] : null,
            dir: traceFilterDir ? [...traceFilterDir] : null,
            formats: traceFilterFormats ? [...traceFilterFormats] : null,
            uds_types: traceFilterUdsTypes ? [...traceFilterUdsTypes] : null,
            uds_all_frames: udsAllFrames,
            pgns: traceFilterPgns ? [...traceFilterPgns] : null,
            prios: traceFilterPrios ? [...traceFilterPrios] : null,
            sas: traceFilterSas ? [...traceFilterSas] : null,
            das: traceFilterDas ? [...traceFilterDas] : null,
            broadcast: traceFilterBroadcast,
            dlc_min: traceFilterDlcMin,
            dlc_max: traceFilterDlcMax,
            cycle_min: traceFilterCycleMin,
            cycle_max: traceFilterCycleMax,
            data: traceFilterData,
            data_format: traceDataFormat,
            max_rows: traceMaxRows,
        },
        window_size_sec: windowSizeSec,
        uds: getUdsSettings(),
        simulate_isotp_frames: getIsoTpSettings(),
        trace_columns: {
            order: traceColOrder,
            hidden: [...traceColHidden],
        },
    };
}

async function newProject() {
    if (projectDirty) {
        if (!await showConfirm("Discard unsaved changes and start a new project?", "Discard changes")) return;
    }
    restoringProject = true;
    ++channelDialogGeneration;
    ++projectRevision;
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    try {
        if (appRunning || startingCapture || stoppingCapture) await stopApp();

        await invoke("reset_backend");
        channels.clear();
        ghostChannels = [];
        selectedGhost = null;
        resetDiagnostics();
        applyIsoTpSettings();
        responses.restore();

        while (plotPanes.length) closePlotPane(plotPanes[0].id);
        pendingPaneSignals = [];
        pendingSimMessages = [];

        simEntries.clear();
        viewElement("sim-entries")!.innerHTML = "";

        stoppedPlotWindowEnd = 0;
        clearTrace();
        signalLastValues.clear();
        signalLastRaw.clear();
        signalLastPayload.clear();
        signalLastSequences.clear();
        signalMinValues.clear();
        signalMaxValues.clear();

        projectPath = null;
        projectDirty = false;
        persistLastProjectPath("");
        updateWindowTitle();
        refreshChannelList();
        traceColHidden.add("udsType");
        traceColHidden.add("count");
        rebuildTraceColumns();
        restoreTraceFilters({});
        renderDbcTree();
        log("info", "New project");
    } finally { restoringProject = false; }
    scheduleAutoSave("new project");
    projectDirty = false;
    updateWindowTitle();
}

async function saveProject() {
    if (projectPath) {
        try {
            const path = projectPath;
            const project = buildProject();
            const savedContent = JSON.stringify(project);
            await invoke("save_project", { path, project });
            ++projectRevision;
            projectDirty = JSON.stringify(buildProject()) !== savedContent;
            if (!projectDirty) syncSavedSession(project);
            updateWindowTitle();
            rememberProject(path);
            log("info", `Saved: ${path}`);
        } catch (e) { log("error", `Save error: ${e}`); }
    } else { await saveProjectAs(); }
}

function ensureCanvazExt(path: string): string {
    return path.endsWith(".canvaz") ? path : `${path}.canvaz`;
}

async function saveProjectAs() {
    try {
        const raw = await dialogSave({ filters: [{ name: "Rusty's Canvaz Project", extensions: ["canvaz"] }] });
        if (!raw) return;
        const path = ensureCanvazExt(raw);
        const project = buildProject();
        const savedContent = JSON.stringify(project);
        await invoke("save_project", { path, project });
        projectPath = path;
        ++projectRevision;
        projectDirty = JSON.stringify(buildProject()) !== savedContent;
        if (!projectDirty) syncSavedSession(project);
        updateWindowTitle();
        persistLastProjectPath(path);
        rememberProject(path);
        log("info", `Saved: ${path}`);
    } catch (e) { log("error", `Save error: ${e}`); }
}

async function openProject(recentPath?: string) {
    try {
        if (projectDirty && !await showConfirm("Discard unsaved changes and open another project?", "Discard changes")) return;
        const confirmedRevision = projectRevision;
        const path = recentPath ?? await dialogOpen({ filters: [{ name: "Rusty's Canvaz Project", extensions: ["canvaz"] }], multiple: false });
        if (!path || Array.isArray(path)) return;
        let project: Project;
        try {
            project = await invoke<Project>("load_project", { path });
        } catch (e) {
            if (!recentPath || await invoke<boolean>("file_exists", { path }).catch(() => true) !== false) throw e;
            if (await showConfirm(
                `Remove “${path}” from Open Recent?`,
                "Remove from Open Recent",
                { title: "Project file not found", cancelLabel: "Keep in list" },
            )) {
                void setRecentProjects((preferences.recentProjects ?? []).filter(entry => entry !== path));
            }
            return;
        }
        // Picking and loading a file can outlive edits to the current project.
        if (projectRevision !== confirmedRevision && projectDirty
            && !await showConfirm("Discard unsaved changes and open another project?", "Discard changes")) return;
        restoringProject = true;
        ++projectRevision;
        if (autoSaveTimer) clearTimeout(autoSaveTimer);
        autoSaveTimer = null;
        try {
            // Applying consumes plot entries and fills in UI defaults. Keep the
            // resolved project intact for session restore until the first edit.
            await applyProject(structuredClone(project));
            projectPath = path;
            persistLastProjectPath(path);
            syncSavedSession(project);
        } finally {
            restoringProject = false;
            responses.updateActivity();
        }
        projectDirty = false;
        responses.restoreArming();
        updateWindowTitle();
        rememberProject(path);
        log("info", `Loaded: ${path}`);
    } catch (e) { log("error", `Load error: ${e}`); }
}

async function applyProject(project: Project) {
    ++channelDialogGeneration;
    // Stop any active capture before applying a new project.
    if (appRunning || startingCapture || stoppingCapture) await stopApp();
    // Remove old hardware registrations before reusing any channel identities.
    await invoke("reset_backend");
    stoppedPlotWindowEnd = 0;
    clearTrace();
    signalLastValues.clear();
    signalLastRaw.clear();
    signalLastPayload.clear();
    signalLastSequences.clear();
    signalMinValues.clear();
    signalMaxValues.clear();
    sigKeyCache.clear();
    pgnMapCache.clear();

    channels.clear();
    ghostChannels = [];
    selectedGhost = null;
    resetDiagnostics();
    applyIsoTpSettings();
    responses.restore();

    const renamedIds = new Map<string, string>();
    for (const ch of project.channels) {
        const backend = ch.backend ?? "socketcan";
        const bitrate = ch.bitrate ?? null;
        const config: ChannelConfig = { name: ch.name, display_name: ch.display_name ?? null, enabled: ch.enabled !== false, backend, dbc_path: ch.dbc_path ?? null, bitrate, mode: ch.mode ?? "classical", data_bitrate: ch.data_bitrate ?? null, timing: ch.timing, protocol: ch.protocol ?? null, listen_only: ch.listen_only ?? false };
        // Any failure keeps the saved config as a ghost — including a name that
        // currently resolves to an already-added channel (a duplicate ghost
        // recovers under its own backend once that hardware appears, since
        // create_channel searches the hinted backend first).
        const res = await registerChannel(config);
        if (res.handle === undefined) {
            console.warn(`Channel ${ch.name} (${backend}) inactive: ${res.error}`);
            ghostChannels.push({ config, error: res.error! });
        } else if (backend !== config.backend) {
            renamedIds.set(`${backend}:${ch.name}`, `${config.backend}:${ch.name}`);
        }
    }

    refreshChannelList();
    renderDbcTree();
    traceColHidden.add("udsType");
    traceColHidden.add("count");
    rebuildTraceColumns(); // J1939 columns follow the loaded channels' protocols
    await applyUdsSettings(project.uds, renamedIds);

    // Remove existing panes and create blank placeholders with correct settings.
    // Signals are restored below, using the preloaded DBCs even while offline.
    while (plotPanes.length) closePlotPane(plotPanes[0].id);
    pendingPaneSignals = [];

    for (const paneConfig of project.plot_panes) {
        const pane = createPlotPane();
        if (paneConfig.interpolation) {
            pane.interpolation = paneConfig.interpolation as PlotPane["interpolation"];
            pane.el.querySelector<HTMLSelectElement>(".sel-interp")!.value = pane.interpolation;
        }
        if (paneConfig.show_points) {
            pane.showPoints = true;
            const btn = pane.el.querySelector<HTMLButtonElement>(".btn-show-points")!;
            btn.classList.add("active");
            btn.title = "Show data points: on";
            btn.setAttribute("aria-pressed", "true");
        }
        if (paneConfig.y_min != null && paneConfig.y_max != null) {
            setYLock(pane, { min: paneConfig.y_min, max: paneConfig.y_max }, "restore");
        }
        pendingPaneSignals.push(paneConfig.signals);
    }

    setWindowSize(project.window_size_sec ?? DEFAULT_WINDOW_SEC);

    simEntries.clear();
    viewElement("sim-entries")!.innerHTML = "";

    // Restore simulation entries below, once all saved pane settings are loaded.
    pendingSimMessages = project.simulate_messages ?? [];
    for (const msg of pendingSimMessages) msg.entry_id ??= crypto.randomUUID();
    responses.restore(project.response_rules, renamedIds);

    // Restore raw sim frames immediately (they don't need a DBC).
    // Preserve running intent: entry shows "Stop" if it was running when saved.
    for (const raw of project.simulate_raw_frames ?? []) {
        const key = `raw::${++rawEntryCounter}`;
        const rawHandle = idToHandle(raw.channel);
        const format = raw.format ?? "classical";
        const capacity = format === "fd" ? 64 : Math.min(64, Math.max(8, raw.data.length));
        const entry: SimRawEntry = {
            entryId: raw.entry_id || crypto.randomUUID(),
            kind: "raw", channel: rawHandle ?? 0,
            name: raw.name?.trim() || undefined,
            pendingChannelId: rawHandle === undefined ? raw.channel : undefined,
            canId: raw.can_id, isExtended: raw.is_extended, format, brs: raw.brs ?? false,
            // Keep editable slots and any FD bytes staged before switching to Classical CAN.
            dlc: raw.dlc, data: Array.from({ length: capacity }, (_, i) => raw.data[i] ?? 0),
            periodMs: raw.period_ms, running: raw.running ?? false, periodicHandle: null,
        };
        simEntries.set(key, entry);
        viewElement("sim-entries")!.appendChild(createSimEntryEl(key, entry));
    }

    await restoreProjectEntries();
    applyIsoTpSettings(project.simulate_isotp_frames, renamedIds);
    updateQuickSend();

    // Restore trace column layout
    if (project.trace_columns) {
        const tc = project.trace_columns;
        const validKeys = new Set(TRACE_COL_DEFS.map(d => d.key));
        if (tc.order?.length) {
            const saved = tc.order.filter(k => validKeys.has(k));
            const missing = TRACE_COL_DEFS.map(d => d.key).filter(k => !saved.includes(k));
            traceColOrder = [...saved, ...missing];
        }
        if (tc.hidden) traceColHidden = new Set(tc.hidden.filter(k => validKeys.has(k)));
        // A column missing from an older project's order keeps its default visibility.
        for (const key of DEFAULT_HIDDEN_TRACE_COLS) {
            if (!tc.order?.includes(key)) traceColHidden.add(key);
        }
        rebuildTraceColumns();
    }

    // Restore trace filter settings
    restoreTraceFilters(project.trace_filters ?? {});
}

function syncFilteredHeaders() {
    const criteria = traceFilterCriteria();
    for (const key of traceDisabledFilters) {
        if (!criteria.some(criterion => criterion.key === key)) traceDisabledFilters.delete(key);
    }
    for (const def of TRACE_COL_DEFS) {
        const header = viewQuery<HTMLElement>(`#trace-table thead th[data-col="${def.key}"]`);
        if (!header) continue;
        const button = header.querySelector<HTMLButtonElement>(".trace-filter-button");
        if (!button) continue;
        const configured = criteria.some(criterion => criterion.column === def.key);
        const active = criteria.some(criterion => criterion.column === def.key && !traceDisabledFilters.has(criterion.key));
        header.classList.toggle("th-filtered", active);
        const status = active ? "active" : "off";
        button.setAttribute("aria-label", `Filter ${def.label}: ${configured ? status : "not filtered"}`);
        button.title = `Filter ${def.label}${configured ? ` (${status})` : ""}`;
    }
    renderTraceFilterSummary(criteria);
}

function restoreTraceFilters(f: TraceFiltersConfig) {
    if (ctxMenu && traceMenuAnchors.has(ctxMenu)) {
        ctxMenu.remove();
        ctxMenu = null;
    }
    traceDisabledFilters.clear();
    // Channels are persisted as stable "backend:name" ids; map back to handles
    // (channels are already created by this point in applyProject).
    traceFilterChannels = f.channels
        ? new Set(f.channels.map(idToHandle).filter((h): h is number => h !== undefined))
        : null;
    traceFilterCanIds = f.can_ids ? new Set(f.can_ids) : null;
    traceMaskDraft = null;
    traceFilterCanIdMask = f.can_id_mask?.length === 2 && f.can_id_mask.every(n => Number.isInteger(n) && n >= 0 && n <= 0x1FFFFFFF)
        ? f.can_id_mask : null;
    traceFilterMsgNames = f.msg_names ? new Set(f.msg_names) : null;
    traceFilterDir = f.dir ? new Set(f.dir) : null;
    traceFilterFormats = f.formats ? new Set(f.formats) : null;
    traceFilterUdsTypes = f.uds_types ? new Set(f.uds_types.filter(type => type === "" || udsFrameTypes.includes(type))) : null;
    setUdsAllFrames(f.uds_all_frames === true);
    traceFilterPgns = f.pgns ? new Set(f.pgns) : null;
    traceFilterPrios = f.prios ? new Set(f.prios) : null;
    traceFilterSas = f.sas ? new Set(f.sas) : null;
    traceFilterDas = f.das ? new Set(f.das) : null;
    traceFilterBroadcast = f.broadcast ?? null;
    traceFilterDlcMin = f.dlc_min ?? null;
    traceFilterDlcMax = f.dlc_max ?? null;
    traceFilterCycleMin = f.cycle_min ?? null;
    traceFilterCycleMax = f.cycle_max ?? null;
    // The saved array's length is the "bytes to check" count (older projects
    // always saved 8).
    const savedData = f.data ?? [];
    const dataLen = Math.min(MAX_DATA_FILTER_BYTES, Math.max(1, savedData.length || 8));
    traceFilterData = Array.from({ length: dataLen }, (_, i) => savedData[i] ?? null);

    traceDataFormat = f.data_format === "dec" || f.data_format === "ascii" ? f.data_format : "hex";
    traceMaxRows = f.max_rows ?? DEFAULT_TRACE_MAX_ROWS;
    (viewElement("input-trace-max") as HTMLInputElement).value = String(traceMaxRows);

    // Seed "seen" sets from saved filter values so the filter menus open correctly
    traceFilterChannels?.forEach(v => traceSeenChannels.add(v));
    traceFilterCanIds?.forEach(v => traceSeenCanIds.add(v));
    if (traceFilterMsgNames) {
        traceFilterMsgNames.forEach(v => { if (v === "") traceSeenNoMsg = true; else traceSeenMsgNames.add(v); });
    }
    const seedJ1939 = (filter: Set<number> | null, seen: Set<number>) =>
        filter?.forEach(v => { if (v === -1) traceSeenNoJ1939 = true; else seen.add(v); });
    seedJ1939(traceFilterPgns, traceSeenPgns);
    seedJ1939(traceFilterPrios, traceSeenPrios);
    seedJ1939(traceFilterSas, traceSeenSas);
    seedJ1939(traceFilterDas, traceSeenDas);

    syncFilteredHeaders();
}

// ── App recording start / stop ────────────────────────────────────────────────

async function restoreProjectEntries() {
    // Restore saved plots using DBC definitions; no hardware connection is needed.
    if (pendingPaneSignals.length > 0) {
        // addSignalToPane schedules autosave. Keep every not-yet-restored
        // entry visible to buildProject while those asynchronous adds run.
        // Share the pending arrays across overlapping restoration requests so
        // an older request cannot restore entries consumed by a newer one.
        const panesToRestore = plotPanes.slice(0, pendingPaneSignals.length).map((pane, i) => ({
            pane, entries: [...pendingPaneSignals[i]], pending: pendingPaneSignals[i],
        }));
        for (const { pane, entries, pending } of panesToRestore) {
            for (const entry of entries) {
                // Loading history yields to the UI. A pane may be closed (or
                // the project replaced) while an earlier signal is loading.
                if (!plotPanes.includes(pane)) break;
                if (!pending.includes(entry)) continue;
                const handle = idToHandle(entry.channel);
                const dbc = handle === undefined ? null : channels.get(handle)?.dbc;
                const message = entry.message_id === undefined ? undefined
                    : savedDbcMessage(dbc, entry.message_id, entry.message_is_extended, [entry.signal_name], entry.legacy_dbc_key);
                const signals = entry.message_id === undefined
                    ? Object.values(dbc?.messages ?? {}).flatMap(msg => msg.signals) : message?.signals;
                const sig = signals?.find(signal => signal.name === entry.signal_name);
                if (sig && handle !== undefined) {
                    pending.splice(pending.indexOf(entry), 1);
                    await addSignalToPane(pane, handle, sig);
                }
            }
        }
        if (pendingPaneSignals.every(entries => entries.length === 0)) pendingPaneSignals = [];
    }

    // Restore simulation configuration without starting transmission.
    if (pendingSimMessages.length > 0) {
        const toRestore = pendingSimMessages;
        pendingSimMessages = [];
        const simContainer = viewElement("sim-entries")!;
        for (const m of toRestore) {
            const handle = idToHandle(m.channel);
            const msg = handle === undefined ? undefined
                : savedDbcMessage(channels.get(handle)?.dbc, m.message_id, m.message_is_extended, m.signals.map(s => s.name), m.legacy_dbc_key);
            if (!msg || handle === undefined) {
                pendingSimMessages.push(m);
                continue;
            }
            const valueByName = new Map(m.signals.map(s => [s.name, s.value]));
            const genByName = new Map(m.signals.map(s => [s.name, s.generator ?? null]));
            const key = `msg::${++msgEntryCounter}`;
            const transmission = restoreSimMessageTransmission(msg, m.format, m.brs, m.running);
            const widthChanged = m.legacy_dbc_key && m.message_is_extended === false && msg.is_extended;
            if (widthChanged || (msg.frame_format && transmission.format !== (m.format ?? "classical"))) {
                responses.responseFrameChanged(m.entry_id!);
            }
            if (m.running && widthChanged) {
                transmission.running = false;
                transmission.txError = "The saved CAN ID matches an extended DBC message. Review the identifier before starting transmission.";
            }
            const simEntry: SimMessageEntry = {
                entryId: m.entry_id!,
                kind: "message", channel: handle,
                name: m.name?.trim() || undefined,
                messageId: msg.key ?? msg.id, messageName: msg.name, dlc: msg.dlc, dbcFormat: msg.frame_format,
                ...transmission,
                signals: msg.signals.map(s => ({ def: s, value: valueByName.get(s.name) ?? simDefaultValue(s), gen: genByName.get(s.name) ?? null })),
                unresolvedSignals: m.signals.filter(s => !msg.signals.some(def => def.name === s.name)),
                periodMs: m.period_ms, periodicHandle: null,
            };
            simEntries.set(key, simEntry);
            simContainer.appendChild(createSimEntryEl(key, simEntry));
        }
        renderSimEntries();
        // The DBC tree was rendered above before these entries existed; re-apply the
        // message-level simulation indicators now that simEntries is populated.
        updateSignalHighlights();
    }
    void restoreUdsTargets();
}

async function refreshHardware(startCapture = false): Promise<boolean> {
    let remapped: { old_handle: number; new_handle: number; backend: string; available: boolean; capabilities?: ChannelCapabilities | null }[];
    try {
        const result = await invoke<{ remapped: typeof remapped; first_frame_sequence: number | null }>("reload_backends", { startCapture });
        remapped = result.remapped;
        if (result.first_frame_sequence !== null) {
            startupFirstFrameSequence = result.first_frame_sequence;
            startupFrames.length = 0;
            startupEarlierFrames.clear();
            startupSignalFrames.clear();
        }
    } catch (e) {
        log("error", `Backend reload failed: ${e}`);
        return false;
    }

    // Apply old→new handle remapping. The resolved backend can differ from
    // the previous one (the name is searched in every backend), so take it
    // from the remap entry. The backend retains offline registrations too;
    // keep their handles so plots, simulations and saved IDs remain valid.
    const handleMap = new Map(remapped.map(r => [r.old_handle, r]));
    const oldEntries = [...channels.entries()];
    const renamedIds = new Map<string, string>();
    channels.clear();
    for (const [oldHandle, ch] of oldEntries) {
        const reloaded = { ...ch, open: false,
            openedInCapture: startCapture ? false : ch.openedInCapture,
            openAttempt: startCapture ? undefined : ch.openAttempt,
        };
        const remap = handleMap.get(oldHandle);
        if (remap !== undefined && remap.new_handle === oldHandle) {
            renamedIds.set(`${ch.info.backend}:${ch.info.name}`, `${remap.backend}:${ch.info.name}`);
            ch.config.backend = remap.backend;
            channels.set(remap.new_handle, { ...reloaded, info: { ...ch.info, backend: remap.backend, capabilities: remap.capabilities }, available: remap.available, error: null });
        } else {
            // The destination owns the hardware mapping. The original offline
            // registration still exists and can reconnect under its own backend
            // later, so preserve its DBC and every reference to its handle.
            channels.set(oldHandle, { ...reloaded, available: false, error: remap
                ? "Resolves to an already-configured channel"
                : "Not found after backend reload" });
        }
    }

    // Entries waiting for a readable DBC still use persisted IDs rather than
    // handles. Keep them attached when hardware resolves to another backend.
    for (const entries of pendingPaneSignals) {
        for (const entry of entries) entry.channel = renamedIds.get(entry.channel) ?? entry.channel;
    }
    for (const entry of pendingSimMessages) entry.channel = renamedIds.get(entry.channel) ?? entry.channel;
    for (const entry of simEntries.values()) {
        if (entry.kind === "raw" && entry.pendingChannelId) {
            entry.pendingChannelId = renamedIds.get(entry.pendingChannelId) ?? entry.pendingChannelId;
        }
    }

    // Promote ghost channels whose hardware is now available. create_channel
    // searches every backend for the name, so a guessed backend still works.
    const recovered: GhostChannel[] = [];
    for (const ghost of [...ghostChannels]) {
        const { backend, name } = ghost.config;
        const res = await registerChannel(ghost.config);
        if (res.handle !== undefined) {
            recovered.push(ghost);
            if (selectedGhost === ghost) { selectedGhost = null; selectedChannel = res.handle; }
            if (backend !== ghost.config.backend) renamedIds.set(`${backend}:${name}`, `${ghost.config.backend}:${name}`);
        } else ghost.error = res.error!; // stays as ghost
    }
    for (const g of recovered) ghostChannels.splice(ghostChannels.indexOf(g), 1);
    let resolvedRawChannel = false;
    for (const entry of simEntries.values()) {
        if (entry.kind !== "raw" || !entry.pendingChannelId) continue;
        const handle = idToHandle(entry.pendingChannelId);
        if (handle === undefined) continue;
        entry.channel = handle;
        delete entry.pendingChannelId;
        resolvedRawChannel = true;
    }
    if (resolvedRawChannel) renderSimEntries();
    await restoreUdsTargets(renamedIds);
    remapIsoTpChannel(renamedIds);
    responses.remap(renamedIds);
    renderChannelList();
    return true;
}

// Explicit Start reports missing interfaces; automatic startup stays quiet.
async function openConfiguredChannels(reportMissing: boolean): Promise<boolean> {
    if (!await refreshHardware(true)) return false;
    if (reportMissing) {
        for (const ghost of ghostChannels) {
            if (ghost.config.enabled === false) continue;
            log("error", `Cannot start channel ${ghost.config.name}: ${ghost.error}`);
        }
    }
    let opened = false;
    for (const [handle, ch] of channels) {
        if (ch.config.enabled === false || ch.info.backend === "none") continue;
        if (!ch.available) {
            if (reportMissing) log("error", `Cannot start channel ${ch.config.display_name || ch.info.name}: interface not found`);
            continue;
        }
        // Remote channels connect once the capture view is ready so a slow
        // server cannot delay local capture or swallow early remote frames.
        if (ch.info.backend === "socketcand" || await openChannelByHandle(handle)) opened = true;
    }
    renderChannelList();
    // Remote servers can come online after capture starts, even when there is
    // no other channel open to keep capture running.
    return opened;
}

async function startApp(reportMissing = true) {
    if (channelToggleTasks.size) await Promise.all(channelToggleTasks.values());
    if (stoppingCapture) await stoppingCapture;
    if (startingCapture) return startingCapture;
    if (appRunning) return;
    const previousChannels = new Map(channels);
    startupPreviousChannels = previousChannels;
    startingCapture = finishStartingCapture(reportMissing);
    responses.updateActivity();
    try {
        await startingCapture;
    } finally {
        if (!appRunning) {
            for (const [handle, previous] of previousChannels) {
                const channel = channels.get(handle);
                if (!channel) continue;
                channel.openedInCapture = previous.openedInCapture;
                channel.firstOpenAttempt = previous.firstOpenAttempt;
                channel.openAttempt = previous.openAttempt;
            }
        }
        startupPreviousChannels = null;
        startupFirstFrameSequence = null;
        startupFrames.length = 0;
        startupEarlierFrames.clear();
        startupSignalFrames.clear();
        startingCapture = null;
        responses.updateActivity();
    }
}

function simMessageSettings(entry: SimMessageEntry): SimMessageConfig["signals"] {
    return [...(entry.unresolvedSignals ?? []),
        ...entry.signals.map(s => ({ name: s.def.name, value: s.value, generator: s.gen ?? null }))];
}

// Refresh cached simulation definitions after loading a DBC. Keep the saved
// values and generators for any missing messages or signals.
function reconcileSimMessages(handle: number) {
    const dbc = channels.get(handle)?.dbc;
    const simContainer = viewElement("sim-entries")!;
    for (const [key, entry] of simEntries) {
        if (entry.kind !== "message" || entry.channel !== handle) continue;
        const msg = dbc?.messages[entry.messageId];
        const settings = simMessageSettings(entry);
        if (!msg) {
            // Keep values, generators and armed state with the unresolved
            // project entries until the DBC contains this message again.
            pendingSimMessages.push({
                entry_id: entry.entryId,
                name: entry.name,
                channel: handleToId(handle), message_id: entry.messageId,
                message_is_extended: entry.messageId > 0x7FF, format: entry.format, brs: entry.brs,
                period_ms: entry.periodMs, running: entry.running,
                signals: settings,
            });
            log("warn", `${entry.messageName} is missing from the DBC; simulation settings retained until its definition returns`);
            simEntries.delete(key);
            simContainer.querySelector(`[data-sim-key="${key}"]`)?.remove();
            continue;
        }
        const prevValues = new Map(settings.map(s => [s.name, s.value]));
        const prevGens = new Map(settings.map(s => [s.name, s.generator]));
        const signalNames = new Set(msg.signals.map(s => s.name));
        entry.unresolvedSignals = settings.filter(s => !signalNames.has(s.name));
        entry.messageName = msg.name;
        entry.dlc = msg.dlc;
        entry.dbcFormat = msg.frame_format;
        if (msg.frame_format) {
            Object.assign(entry, restoreSimMessageTransmission(msg, entry.format, entry.brs, entry.running));
        }
        entry.signals = msg.signals.map(s => ({ def: s, value: prevValues.get(s.name) ?? simDefaultValue(s), gen: prevGens.get(s.name) ?? null }));
        const row = simContainer.querySelector<HTMLElement>(`[data-sim-key="${key}"]`);
        row?.replaceWith(createSimEntryEl(key, entry));
    }
    responses.checkOutputDbc(handle, dbc?.revision);
    updateQuickSend();
}

async function finishStartingCapture(reportMissing: boolean) {
    const requestedStartMs = Date.now();
    if (!await openConfiguredChannels(reportMissing)) {
        responses.captureFailed();
        return;
    }

    for (const [handle, ch] of channels) {
        if (ch.info.backend !== "socketcand") reconcileSimMessages(handle);
    }

    // Prune message names from filter that no longer exist in any DBC
    if (traceFilterMsgNames !== null) {
        const validNames = new Set([...channels.values()].flatMap(m => m.dbc ? Object.values(m.dbc.messages).map(msg => msg.name) : []));
        for (const name of [...traceFilterMsgNames]) {
            if (name !== "" && !validNames.has(name)) traceFilterMsgNames.delete(name);
        }
        if (traceFilterMsgNames.size === 0) traceFilterMsgNames = null;
        syncFilteredHeaders();
    }

    // Hardware can receive frames before its first event batch reaches the webview.
    let committed = false;
    try {
        const capture = await invoke<{ started_ms: number; capture_id: number }>("finish_capture_start");
        appStartTime = capture.started_ms;
        traceCaptureId = capture.capture_id;
        committed = true;
    } catch (error) {
        log("debug", `Could not finalize capture startup: ${error}`);
        appStartTime = requestedStartMs;
    }
    clearTraceSourceFrames();
    firstCaptureFrameSequence = startupFirstFrameSequence ?? firstCaptureFrameSequence;
    startupFirstFrameSequence = null;
    appRunning = true;
    updateUdsCaptureState();
    for (const [handle, ch] of channels) {
        ch.captureDbcs?.clear();
        if (!ch.openedInCapture || !ch.dbc) continue;
        if (ch.dbc.revision !== undefined) ch.captureDbcs?.set(ch.dbc.revision, ch.dbc);
        rebindChannelPlots(handle, ch.dbc, true);
    }
    // Fold the Trace and signal summaries back into the startup stream once.
    const bufferedFrames = new Set(startupFrames);
    for (const frame of startupEarlierFrames.values()) bufferedFrames.add(frame);
    for (const { min, max, latest } of startupSignalFrames.values()) {
        bufferedFrames.add(min);
        bufferedFrames.add(max);
        bufferedFrames.add(latest);
    }
    const initialFrames = [...bufferedFrames]
        .filter(frame => channels.has(frame.channel_handle))
        .sort((a, b) => a.sequence - b.sequence);
    signalLastValues.clear();
    signalLastRaw.clear();
    signalLastPayload.clear();
    signalLastSequences.clear();
    signalMinValues.clear();
    signalMaxValues.clear();

    // Reset global pause state
    viewPaused = false;
    sidebarSnapshot = null;
    updatePauseViewBtn();
    renderDbcTree((document.getElementById("signal-search") as HTMLInputElement).value);
    inspector.refresh();

    // Clear all plot pane data, reset zoom and X-axis bounds. Cursors are
    // dropped too: their positions belong to the previous capture's timeline.
    for (const pane of plotPanes) {
        for (const series of pane.series.values()) {
            series.data.length = 0;
            series.lastValue = null;
            series.frozen = null;
        }
        delete pane.tooltipValueWidth;
        delete pane.tooltipTimeWidth;
        setPaneCursors(pane, null);
        clearPaneZoom(pane);
        const xScale = (pane.chart.options.scales as any)["x"];
        xScale.min = 0;
        xScale.max = windowSizeSec;
        pane.chart.update();
    }

    clearTrace();
    if (initialFrames.length > 0) onCanFrameBatch(initialFrames);
    if (startupEarlierFrames.size > 0) {
        if (traceMode === "append") void refreshAppendTrace();
        // The Trace row limit can drop startup frames that existing plots still need.
        const overflowChannels = new Set([...startupEarlierFrames.values()].map(frame => frame.channel_handle));
        await Promise.all(plotPanes.map(async pane => {
            const series = [...pane.series.values()].filter(s => overflowChannels.has(s.channel));
            if (series.length === 0) return;
            await Promise.all(series.map(loadPlotSeriesHistory));
            if (plotPanes.includes(pane)) syncDatasets(pane);
        }));
    }
    await restoreProjectEntries();
    const remoteChannels = [...channels].filter(([, ch]) =>
        ch.config.enabled !== false && ch.info.backend === "socketcand" && ch.available && !ch.open
    ).map(([handle]) => handle);
    if (committed) await responses.captureStarted(remoteChannels);
    else responses.captureFailed();

    // Register backend periodics for all entries the user has marked as running
    // (covers both restored entries and entries that survived a stop/start cycle).
    for (const [key, entry] of simEntries) {
        if (entry.running) await startSim(key);
    }
    for (const [handle, ch] of channels) {
        if (ch.open) await resumeIsoTpChannel(handle);
    }

    updateSimTxStatus();
    startScrollLoop();
    startBusStatsPoll();
    const capture = traceCaptureId;
    for (const handle of remoteChannels) {
        void attemptChannelRecovery(handle, false).then(() => responses.channelStarted(handle, capture));
    }

    const btn = document.getElementById("btn-app-run")!;
    btn.textContent = "Stop";
    btn.classList.add("running");
    btn.title = "Stop live capture";
    log("info", "Live capture started");
}

async function stopApp() {
    if (channelToggleTasks.size) await Promise.all(channelToggleTasks.values());
    if (startingCapture) await startingCapture;
    if (stoppingCapture) return stoppingCapture;
    if (!appRunning) return;
    stoppingCapture = finishStoppingCapture();
    responses.updateActivity();
    try {
        await stoppingCapture;
    } finally {
        stoppingCapture = null;
        responses.updateActivity();
    }
}

async function finishStoppingCapture() {
    // Cancel delayed transmissions before flushing a possibly large paused view.
    const stopProtocols = responses.captureStopped(invoke<string[]>("stop_capture_protocols").catch(error => {
        log("debug", `Could not stop CAN protocol capture: ${error}`);
        return [];
    }));
    // If the view is paused, resume it first so pending trace/plot/sidebar
    // updates are flushed and the final live state is shown before stopping.
    if (viewPaused) {
        viewPaused = false;
        resumeFromPause();
    }
    stoppedPlotWindowEnd = plotWindowEnd();
    appRunning = false;
    updateUdsCaptureState();
    disarmIsoTpSchedules();
    updateSimTxStatus();
    updatePauseViewBtn();
    stopBusStatsPoll();
    for (const timer of channelRecoveryTimers.values()) clearTimeout(timer);
    channelRecoveryTimers.clear();
    await stopProtocols;
    const cancelledOpens = [];
    for (const [handle, ch] of channels) {
        const opening = ch.opening;
        if (ch.info.backend !== "socketcand" || !opening || opening.failed) continue;
        opening.stopping = true;
        channelRecoveryTasks.delete(handle);
        cancelledOpens.push(invoke<boolean>("close_channel", { channelHandle: handle, socketcandAttempt: opening.attempt })
            .then(async started => {
                // A completed backend open can already have captured frames. Its
                // response installs their DBC. A pending handshake can exit on its own.
                if (started) await opening.finished;
            })
            .catch(e => log("debug", `Failed to cancel connection for ${ch.info.name}: ${e}`))
            .finally(() => { if (ch.opening === opening) delete ch.opening; }));
    }
    await Promise.all(cancelledOpens);
    await Promise.allSettled(channelRecoveryTasks.values());
    await Promise.allSettled(failedChannelCloses.values());
    await Promise.all([...simEntries.values()].map(entry => entry.operation?.catch(() => {})));
    // Close hardware connections; they will reopen on the next Start.
    for (const [handle, ch] of channels) {
        // A deliberate stop clears error badges — everything is closed now and
        // the next Start reports fresh errors if the problem persists.
        ch.error = null;
        if (!ch.open) continue;
        ch.open = false;
        try { await invoke("close_channel", { channelHandle: handle }); }
        catch (e) { log("debug", `Failed to close channel ${ch.info.name}: ${e}`); }
    }
    stoppedPlotWindowEnd = (Date.now() - appStartTime) / 1000;
    for (const pane of plotPanes) markPaneDirty(pane);
    for (const plot of tracePlots.values()) plot.dirty = true;
    // The last batch can reach the webview after live updates have stopped.
    if (traceMode === "append") await refreshAppendTrace();
    // Channels are closed so backend periodics are gone; preserve running intent so
    // entries auto-restart on next Start and the UI shows "Armed".
    for (const entry of simEntries.values()) {
        entry.periodicHandle = null;
        delete entry.txError;
    }
    updateSimTxStatus();
    renderChannelList();
    const btn = document.getElementById("btn-app-run")!;
    btn.textContent = "Start";
    btn.classList.remove("running");
    btn.title = "Start live capture";
    log("info", "Stopped");
}

function showConfirm(message: string, actionLabel: string, options: {
    title?: string;
    cancelLabel?: string;
    owner?: Document;
} = {}): Promise<boolean> {
    const { title = "Confirm action", cancelLabel = "Cancel", owner = document } = options;
    return new Promise((resolve) => {
        const mainDialog = document.getElementById("dialog-confirm") as HTMLDialogElement;
        // Global shortcuts can request another confirmation while this one is open.
        // Keep the visible prompt tied to exactly one pending action.
        if (mainDialog.open || (owner !== document && owner.getElementById("dialog-confirm"))) {
            resolve(false);
            return;
        }
        const detached = owner !== document;
        const dialog = detached ? owner.body.appendChild(mainDialog.cloneNode(true) as HTMLDialogElement) : mainDialog;
        owner.getElementById("dialog-confirm-title")!.textContent = title;
        owner.getElementById("dialog-confirm-msg")!.textContent = message;

        const ok = owner.getElementById("btn-confirm-ok")!;
        const cancel = owner.getElementById("btn-confirm-cancel")!;
        ok.textContent = actionLabel;
        cancel.textContent = cancelLabel;

        const done = (result: boolean) => {
            ok.removeEventListener("click", onOk);
            cancel.removeEventListener("click", onCancel);
            dialog.removeEventListener("cancel", onCancel);
            if (detached) owner.defaultView?.removeEventListener("pagehide", onCancel);
            dialog.close();
            if (detached) dialog.remove();
            resolve(result);
        };
        const onOk = () => done(true);
        const onCancel = (event: Event) => {
            event.preventDefault();
            done(false);
        };

        ok.addEventListener("click", onOk);
        cancel.addEventListener("click", onCancel);
        dialog.addEventListener("cancel", onCancel); // Escape key
        if (detached) owner.defaultView?.addEventListener("pagehide", onCancel);
        dialog.showModal();
        cancel.focus();
    });
}

// Shows a confirm dialog if running, stops capture, then returns true so the caller can proceed.
async function confirmAndStop(prompt: string, actionLabel: string): Promise<boolean> {
    if (restoringProject || demoMode) return false;
    if (startingCapture) await startingCapture;
    if (stoppingCapture) await stoppingCapture;
    if (!appRunning) return !restoringProject;
    if (!await showConfirm(prompt, actionLabel)) return false;
    await stopApp();
    return !restoringProject;
}

async function removeChannel(handle: number, name: string) {
    if (channels.get(handle)?.toggling) return;
    if (restoringProject) return;
    if (startingCapture) await startingCapture;
    if (stoppingCapture) await stoppingCapture;
    if (!appRunning && !await showConfirm(`Remove "${name}"? Its channel configuration will be deleted.`, "Remove channel")) return;
    if (!await confirmAndStop(`Stop live capture and remove "${name}"?`, "Stop & remove channel")) return;
    try {
        await invoke("remove_channel", { channelHandle: handle });
    } catch (e) {
        log("error", `Remove channel error: ${e}`);
        return;
    }
    responses.channelDisabled(handle);
    channels.delete(handle);
    if (selectedChannel === handle) selectChannel(null);
    renderChannelList();
    rebuildTraceColumns();
    scheduleAutoSave("channel removed");
}

async function removeGhostChannel(ghost: GhostChannel) {
    if (restoringProject) return;
    if (!await showConfirm(`Remove "${ghost.config.display_name || ghost.config.name}"? Its channel configuration will be deleted.`, "Remove channel")) return;
    const index = ghostChannels.indexOf(ghost);
    if (index < 0) return;
    ghostChannels.splice(index, 1);
    if (selectedGhost === ghost) selectedGhost = null;
    refreshChannelList();
    rebuildTraceColumns();
    scheduleAutoSave("ghost channel removed");
}

const channelToggleTasks = new Map<number, Promise<void>>();

async function setChannelEnabled(handle: number, enabled: boolean) {
    if (restoringProject || demoMode) return;
    if (startingCapture) await startingCapture;
    if (stoppingCapture) await stoppingCapture;
    const ch = channels.get(handle);
    if (!ch || ch.toggling || (ch.config.enabled !== false) === enabled) return;
    const task = finishChannelToggle(handle, ch, enabled);
    channelToggleTasks.set(handle, task);
    try { await task; }
    finally { channelToggleTasks.delete(handle); }
}

async function finishChannelToggle(handle: number, ch: Channel, enabled: boolean) {
    ch.toggling = true;
    const wasOpen = ch.open;
    const opening = ch.opening;
    if (!enabled && opening) opening.stopping = true;
    ch.config.enabled = enabled;
    if (!enabled) ch.open = false; // Block sends and reconnects before draining operations.
    const timer = channelRecoveryTimers.get(handle);
    if (timer) clearTimeout(timer);
    channelRecoveryTimers.delete(handle);
    renderChannelList();
    try {
        if (!enabled) {
            responses.channelDisabled(handle);
            if (responses.definitions().length && wasOpen) await invoke("disable_response_channel", { channel: handle });
            await pauseIsoTpChannel(handle);
            if (opening) {
                if (ch.info.backend === "socketcand") {
                    await invoke("close_channel", { channelHandle: handle, socketcandAttempt: opening.attempt });
                }
                await opening.finished;
            }
            await channelRecoveryTasks.get(handle);
            await failedChannelCloses.get(handle);
            if (wasOpen || opening) await closeFailedChannel(handle, undefined, true);
            ch.error = null;
        } else if (appRunning && ch.info.backend !== "none") {
            await attemptChannelRecovery(handle, true);
        }
        scheduleAutoSave("channel enabled state");
    } catch (error) {
        ch.config.enabled = !enabled;
        ch.open = wasOpen;
        log("error", `Could not ${enabled ? "enable" : "disable"} ${channelName(handle)}: ${error}`);
        if (ch.open) await resumeIsoTpChannel(handle);
        else if (appRunning && ch.config.enabled !== false) scheduleChannelRecovery(handle);
    } finally {
        ch.toggling = false;
        renderChannelList();
    }
}

async function exportCsv() {
    const path = await dialogSave({
        defaultPath: "signals.csv",
        filters: [{ name: "CSV Files", extensions: ["csv"] }],
    });
    if (!path) return;
    try {
        const count = await invoke<number>("export_signals_csv", { path, startMs: appStartTime });
        log("info", count > 0 ? `Exported ${count} signal samples to CSV` : "No signal data to export");
    } catch (e) { log("error", `Export error: ${e}`); }
}

interface RecordingStatus {
    active: boolean;
    path: string;
    frames: number;
    bytes: number;
    error: string | null;
}

let recordingBusy = false;
let lastRecordingError: string | null = null;

function reflectRecording(status: RecordingStatus) {
    const indicator = document.getElementById("recording-status") as HTMLButtonElement;
    const action = document.querySelector('[data-action="log-to-disk"]') as HTMLButtonElement;
    action.textContent = status.active ? "Stop logging to disk" : "Log to disk\u2026";
    action.disabled = recordingBusy;
    indicator.hidden = !status.active;
    indicator.disabled = recordingBusy;
    indicator.textContent = `\u25cf Recording \u00b7 ${status.frames.toLocaleString()} frames \u00b7 ${(status.bytes / 1048576).toFixed(2)} MB \u00b7 Stop`;
    indicator.title = `Saving all CAN frames to ${status.path}. Click to stop.`;
    if (status.error && status.error !== lastRecordingError) log("error", status.error);
    lastRecordingError = status.error;
}

async function toggleRecording() {
    if (recordingBusy) return;
    recordingBusy = true;
    try {
        const status = await invoke<RecordingStatus>("recording_status");
        reflectRecording(status);
        if (status.active) {
            const stopped = await invoke<RecordingStatus>("stop_recording");
            reflectRecording(stopped);
            if (!stopped.error) log("info", `Saved ${stopped.frames.toLocaleString()} frames to ${stopped.path}`);
        } else {
            const path = await dialogSave({
                title: "Log all CAN frames to disk",
                defaultPath: `can-recording-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`,
                filters: [{ name: "CSV Files", extensions: ["csv"] }],
            });
            if (path) {
                reflectRecording(await invoke<RecordingStatus>("start_recording", { path, startMs: appStartTime }));
                log("info", `Logging all CAN frames to ${path}`);
            }
        }
    } catch (e) { log("error", `Log to disk: ${e}`); }
    finally {
        recordingBusy = false;
        await refreshRecordingStatus();
    }
}

async function refreshRecordingStatus() {
    try { reflectRecording(await invoke<RecordingStatus>("recording_status")); }
    catch (e) { log("debug", `Recording status unavailable: ${e}`); }
}

async function exportTraceCsv() {
    const path = await dialogSave({
        defaultPath: "trace.csv",
        filters: [{ name: "CSV Files", extensions: ["csv"] }],
    });
    if (!path) return;
    try {
        const count = await invoke<number>("export_frames_csv", { path, startMs: appStartTime });
        log("info", count > 0 ? `Exported ${count} frames to CSV` : "No trace data to export");
    } catch (e) { log("error", `Export error: ${e}`); }
}

// ── Preferences ─────────────────────────────────────────────────────────────
// Per-user preferences live alongside the session file in the app data directory.
// Keep unknown keys when reading and writing the complete object.

type Theme = "light" | "dark" | "system";

interface Preferences {
    theme?: Theme;
    recentProjects?: string[];
    highlightTraceChanges?: boolean;
    comfortableTraceRows?: boolean;
    traceCycleDecimals?: number;
    sidebarWidth?: number;
    quickSendExpanded?: boolean;
    interfaceZoomPercent?: number;
    // Latest release version the user chose to skip. While this matches the
    // newest release we won't prompt at startup; a newer release clears it.
    skippedVersion?: string;
    // Message log docked into the layout (and kept open) instead of floating.
    logPinned?: boolean;
}

let preferencesPath: string | null = null;
let preferences: Preferences = {};
let preferencesWriteQueue: Promise<boolean> = Promise.resolve(true);

async function loadPreferences() {
    try {
        const dir = await invoke<string>("get_app_data_dir");
        preferencesPath = `${dir}/preferences.json`;
        const raw = await invoke<string>("read_text_file", { path: preferencesPath });
        const saved = JSON.parse(raw);
        if (saved && typeof saved === "object" && !Array.isArray(saved)) preferences = saved;
        if (![0, 1, 2, 3].includes(preferences.traceCycleDecimals ?? 0)) delete preferences.traceCycleDecimals;
    } catch {
        // No saved preferences yet — keep defaults.
    }
}

function savePreferences() {
    if (!preferencesPath) return;
    const args = {
        path: preferencesPath,
        content: JSON.stringify(preferences, null, 2),
    };
    preferencesWriteQueue = preferencesWriteQueue.then(async () => {
        try {
            await invoke<void>("write_text_file", args);
            return true;
        } catch (e) {
            log("debug", `Failed to save preferences: ${e}`);
            return false;
        }
    });
    return preferencesWriteQueue;
}

const systemColorScheme = window.matchMedia("(prefers-color-scheme: dark)");

async function syncWindowBackground() {
    try {
        const background = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
        await getCurrentWebviewWindow().setBackgroundColor(background);
    } catch (error) {
        log("debug", `Failed to update window background: ${error}`);
    }
}

function setTheme(value: unknown, persist = false) {
    const theme = value === "light" || value === "system" ? value : "dark";
    const resolved = theme === "system" ? (systemColorScheme.matches ? "dark" : "light") : theme;
    const root = document.documentElement;
    const changed = (root.dataset.theme ?? "dark") !== resolved;
    if (changed || !plotColors) {
        root.dataset.theme = resolved;
        // The WebView and the OS can report different system appearances.
        if (changed || theme === "system") void syncWindowBackground();
        applyDetachedTheme(resolved);
        plotColors = readPlotColors();
        for (const pane of plotPanes) {
            updatePlotTheme(pane.chart, Array.from(pane.series.values(), series => series.colorIndex));
        }
        for (const { chart } of tracePlots.values()) updatePlotTheme(chart, [0]);
    }
    document.querySelectorAll<HTMLButtonElement>("#menu-theme-label ~ .menu-action").forEach(button => {
        button.setAttribute("aria-pressed", String(button.dataset.action === `theme-${theme}`));
        button.disabled = false;
    });
    if (persist) {
        preferences.theme = theme;
        // A reload reruns the original native initialization script.
        try { sessionStorage.setItem("canvaz-theme", theme); } catch { /* Optional reload hint. */ }
        void savePreferences();
    }
}

// Native page zoom scales canvas plots and controls along with text, keeping
// pointer coordinates and the available layout viewport in the same units.
let interfaceZoomPercent = 100;
let interfaceZoomQueue: Promise<void> = Promise.resolve();
const interfaceZoomOverlayTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

function showInterfaceZoomOverlay(percent: number, doc = document) {
    if (doc !== document && !doc.defaultView) doc = document;
    const overlay = doc.getElementById("interface-zoom-overlay")
        ?? document.getElementById("interface-zoom-overlay")!.cloneNode(false) as HTMLElement;
    const container = doc.activeElement?.closest("dialog[open]") ?? doc.querySelector("dialog[open]") ?? doc.body;
    if (overlay.parentElement !== container) container.append(overlay);
    overlay.textContent = `${percent}%`;
    overlay.hidden = false;
    if (typeof overlay.showPopover === "function" && !overlay.matches(":popover-open")) overlay.showPopover();
    clearTimeout(interfaceZoomOverlayTimers.get(overlay));
    interfaceZoomOverlayTimers.set(overlay, setTimeout(() => {
        overlay.hidePopover?.();
        overlay.hidden = true;
    }, 1000));
}

async function setInterfaceZoom(percent: number, persist = false, source = document) {
    const next = Number.isFinite(percent) ? Math.max(50, Math.min(200, Math.round(percent / 10) * 10)) : 100;
    if (persist && next === interfaceZoomPercent) return;
    try {
        await getCurrentWebview().setZoom(next / 100);
    } catch (e) {
        log("error", `Could not change interface zoom: ${e}`);
        return;
    }
    await tabs.setDetachedZoom(next / 100);
    interfaceZoomPercent = next;
    document.documentElement.style.setProperty("--interface-zoom", String(next / 100));
    document.getElementById("interface-zoom-value")!.textContent = `Interface zoom: ${next}%`;
    document.querySelector<HTMLButtonElement>('[data-action="zoom-in"]')!.disabled = next >= 200;
    document.querySelector<HTMLButtonElement>('[data-action="zoom-out"]')!.disabled = next <= 50;
    if (persist) {
        preferences.interfaceZoomPercent = next;
        void savePreferences();
        showInterfaceZoomOverlay(next, source);
    }
}

function changeInterfaceZoom(delta: number | null, source = document) {
    // Serialize repeated zoom requests so every step uses the last successfully applied
    // zoom level, and a failed native call does not leave a stale preference.
    interfaceZoomQueue = interfaceZoomQueue.then(() =>
        setInterfaceZoom(delta === null ? 100 : interfaceZoomPercent + delta, true, source));
}

async function flushPreferences() {
    let retried = false;
    while (true) {
        const zoomQueue = interfaceZoomQueue;
        await zoomQueue;
        const writeQueue = preferencesWriteQueue;
        const saved = await writeQueue;
        if (zoomQueue !== interfaceZoomQueue || writeQueue !== preferencesWriteQueue) continue;
        if (saved || retried) return;
        // Give the latest snapshot one more chance before closing or reloading.
        retried = true;
        savePreferences();
    }
}

async function reloadInterface() {
    await Promise.all([flushPreferences(), flushSessionAutosave()]);
    await tabs.closeAll();
    location.reload();
}

function setupInterfaceZoomShortcuts(doc = document) {
    doc.addEventListener("keydown", e => {
        if (e.defaultPrevented || e.altKey || !(e.ctrlKey || e.metaKey)) return;
        let delta: number | null;
        if (e.key === "+" || e.key === "=" || e.code === "NumpadAdd") delta = 10;
        else if (e.key === "-" || e.code === "NumpadSubtract") delta = -10;
        else if (e.key === "0" || e.code === "Numpad0") delta = null;
        else return;
        // Keep this available inside dialogs and text fields too.
        e.preventDefault();
        changeInterfaceZoom(delta, doc);
    });
    doc.addEventListener("wheel", e => {
        if (e.defaultPrevented || e.altKey || !(e.ctrlKey || e.metaKey) || e.deltaY === 0) return;
        e.preventDefault();
        // Keep modified wheel gestures from also zooming the plot's Y axis.
        e.stopPropagation();
        changeInterfaceZoom(e.deltaY < 0 ? 10 : -10, doc);
    }, { capture: true, passive: false });
}

// ── Update checker ────────────────────────────────────────────────────────────
// Compares the running version against the newest published GitHub release. At
// startup we only nag on real release builds (clean semver); development builds
// are skipped automatically but can still check manually via About → Check for
// Updates. Skipping a version is remembered in preferences until a newer one
// appears.

const GITHUB_REPO = "rustypig91/canvaz";
const RELEASES_LATEST_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const RELEASES_PAGE_URL = `https://github.com/${GITHUB_REPO}/releases/latest`;

interface LatestRelease {
    version: string; // Version tag e.g. "v0.1.0"
    url: string;     // page to open for the download
}

let currentVersion = "";
let updateBusy = false;
let updateChecking = false;
type UpdateChannel = "github" | "microsoft-store" | "demo" | "disabled";
// Fail closed until the compiled backend identifies the edition.
let updateChannel: UpdateChannel = "disabled";

async function initializeUpdates() {
    try {
        const channel = await invoke<UpdateChannel>("update_channel");
        updateChannel = channel === "github" || channel === "microsoft-store" || channel === "demo" ? channel : "disabled";
    } catch {
        updateChannel = "disabled";
    }
    const action = document.querySelector<HTMLButtonElement>('[data-action="check-updates"]')!;
    action.disabled = updateChannel === "disabled";
    action.textContent = updateChannel === "microsoft-store" ? "Microsoft Store updates…"
        : updateChannel === "disabled" ? "Updates unavailable" : "Check for Updates…";
    action.title = updateChannel === "microsoft-store" ? "Microsoft Store manages updates for this edition." : "";
    const about = document.getElementById("about-update-channel")!;
    about.hidden = updateChannel !== "microsoft-store";
    about.textContent = "Microsoft Store manages updates for this edition.";
}

// The in-app version build.rs bakes in. Release builds are a clean "X.Y.Z";
// dev builds carry a git-describe suffix ("0.1.0-5-gabc", "-modified") or are
// "unknown". Only clean release builds prompt at startup.
function isReleaseBuild(version: string): boolean {
    return /^v\d+\.\d+\.\d+$/.test(version);
}

// True when `latest` is genuinely newer than what we run. A dev build of the
// same base version (e.g. "v0.1.0-5-gabc" vs released "v0.1.0") is not an update.
function isNewerVersion(current: string, latest: string): boolean {
    const parse = (v: string) => /^v?(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number);
    const cur = parse(current), next = parse(latest);
    if (!next) return false;
    if (!cur) return current !== latest;
    for (let i = 0; i < 3; i++) {
        if (next[i] !== cur[i]) return next[i] > cur[i];
    }
    return false;
}

async function fetchLatestRelease(): Promise<LatestRelease> {
    if (updateChannel !== "github") throw new Error("GitHub updates are unavailable in this edition.");
    const resp = await fetch(RELEASES_LATEST_API, {
        headers: { Accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) throw new Error(`GitHub API returned ${resp.status}`);
    const data = await resp.json() as { tag_name?: string; html_url?: string };
    return {
        version: data.tag_name ?? "",
        url: data.html_url || RELEASES_PAGE_URL,
    };
}

function openUpdateDialog(opts: {
    title: string;
    message: string;
    downloadUrl: string | null;
    skipVersion: string | null;
    installError?: string;
}) {
    if (updateBusy || updateChannel === "disabled") return;
    const storeManaged = updateChannel === "microsoft-store";
    if (storeManaged) {
        opts = {
            title: "Microsoft Store updates",
            message: "Microsoft Store manages updates for this edition. Open Microsoft Store to check for updates. Update timing depends on your Store settings and system policies.",
            downloadUrl: null,
            skipVersion: null,
        };
    }
    document.getElementById("update-title")!.textContent = opts.title;
    document.getElementById("update-message")!.textContent = opts.message;

    const downloadBtn = document.getElementById("btn-update-download") as HTMLButtonElement;
    const skipBtn = document.getElementById("btn-update-skip") as HTMLButtonElement;
    const closeBtn = document.getElementById("btn-update-close") as HTMLButtonElement;
    const dialog = document.getElementById("dialog-update") as HTMLDialogElement;

    const manualBtn = document.getElementById("btn-update-manual") as HTMLButtonElement;
    const progress = document.getElementById("update-progress") as HTMLProgressElement;
    progress.hidden = true;
    manualBtn.style.display = storeManaged || opts.downloadUrl ? "" : "none";
    manualBtn.textContent = storeManaged ? "Open Microsoft Store" : "Downloads page";
    manualBtn.onclick = async () => {
        if (storeManaged) {
            try { await invoke("open_store_updates"); }
            catch (e) { document.getElementById("update-message")!.textContent = `Could not open Microsoft Store: ${e}. Open Microsoft Store manually to check for updates.`; }
        } else if (opts.downloadUrl) {
            await openUrl(opts.downloadUrl);
        }
    };
    const updateVersion = opts.installError ? null : opts.skipVersion;
    downloadBtn.style.display = updateVersion ? "" : "none";
    downloadBtn.textContent = "Update and restart";
    if (opts.installError) document.getElementById("update-message")!.textContent += ` ${opts.installError}`;
    skipBtn.style.display = opts.skipVersion ? "" : "none";
    // With no update to download, the dialog is just an acknowledgement — label the
    // dismiss button "Ok" instead of "Later" (which implies a pending action).
    closeBtn.textContent = opts.downloadUrl ? "Later" : "Ok";

    dialog.oncancel = event => { if (updateBusy) event.preventDefault(); };
    downloadBtn.onclick = async () => {
        const simulated = updateChannel === "demo";
        if (updateBusy || !updateVersion || (!simulated && updateChannel !== "github")) return;
        updateBusy = true;
        const buttons = [downloadBtn, manualBtn, skipBtn, closeBtn];
        buttons.forEach(button => button.disabled = true);
        progress.hidden = false;
        progress.value = 0;
        const message = document.getElementById("update-message")!;
        const showProgress = (value: number) => {
            progress.value = value;
            message.textContent = `Downloading update… ${Math.round(value * 100)}%`;
        };
        let unlisten: (() => void) | undefined;
        try {
            message.textContent = "Downloading update…";
            if (simulated) {
                for (let step = 1; step <= 20; step++) {
                    await new Promise(resolve => setTimeout(resolve, 100));
                    showProgress(step / 20);
                }
            } else {
                unlisten = await listen<number>("update-progress", event => showProgress(event.payload));
                await invoke("download_update", { version: updateVersion });
            }
            message.textContent = "Saving session and installing update…";
            if (simulated) {
                await new Promise(resolve => setTimeout(resolve, 350));
                await invoke("restart_demo");
                return;
            }
            // Use the same session as a normal restart. A newly opened project
            // keeps its saved settings until the user edits them.
            await flushSessionAutosave();
            if (failedSessionSave) {
                const retry = failedSessionSave;
                await invoke("save_project", retry);
                if (failedSessionSave === retry) failedSessionSave = null;
            } else if (!sessionFilePath) {
                const path = `${await invoke<string>("get_app_data_dir")}/last-session.canvaz`;
                await invoke("save_project", { path, project: buildProject() });
            }
            await flushPreferences();
            await invoke("install_update");
        } catch (e) {
            message.textContent = `Update failed: ${e}. You can retry or download manually.`;
            downloadBtn.textContent = "Retry update";
        } finally {
            unlisten?.();
            updateBusy = false;
            buttons.forEach(button => button.disabled = false);
            progress.hidden = true;
        }
    };
    skipBtn.onclick = () => {
        if (updateChannel === "github" && opts.skipVersion) { preferences.skippedVersion = opts.skipVersion; savePreferences(); }
        dialog.close();
    };

    dialog.showModal();
}

function openSysResDialog() {
    const dialog = document.getElementById("dialog-sysres") as HTMLDialogElement;
    const tbody = document.getElementById("sysres-body")!;
    const totalCpuEl = document.getElementById("sysres-total-cpu")!;
    const totalMemEl = document.getElementById("sysres-total-mem")!;
    const framesEl = document.getElementById("sysres-frames")!;

    type ProcessInfo = { name: string; pid: number; cpu: number; memory: number };
    type SystemResources = { processes: ProcessInfo[]; frame_count: number; frame_bytes: number };

    function mb(bytes: number) { return (bytes / 1024 / 1024).toFixed(1) + " MB"; }

    function refresh() {
        invoke<SystemResources>("system_resources")
            .then(({ processes, frame_count, frame_bytes }) => {
                tbody.innerHTML = processes.map(p =>
                    `<tr>
                        <td>${escapeHtml(p.name)}</td>
                        <td>${p.pid}</td>
                        <td>${p.cpu.toFixed(1)} %</td>
                        <td>${mb(p.memory)}</td>
                    </tr>`
                ).join("") || `<tr><td colspan="4" class="sysres-label">No processes found</td></tr>`;

                const totalCpu = processes.reduce((s, p) => s + p.cpu, 0);
                const totalMem = processes.reduce((s, p) => s + p.memory, 0);
                totalCpuEl.textContent = totalCpu.toFixed(1) + " %";
                totalMemEl.textContent = mb(totalMem);

                framesEl.textContent = `Frame buffer: ${frame_count.toLocaleString()} frames · ${mb(frame_bytes)}`;
            })
            .catch(() => {
                tbody.innerHTML = `<tr><td colspan="4" class="sysres-label">Error reading resources</td></tr>`;
            });
    }

    refresh();
    const timer = setInterval(refresh, 1000);
    dialog.addEventListener("close", () => clearInterval(timer), { once: true });
    dialog.showModal();
}

// `manual` distinguishes the explicit About → Check for Updates action (which
// always reports a result and ignores the skip preference) from the silent
// startup check (which only surfaces a brand-new, non-skipped release).
async function checkForUpdates(manual: boolean) {
    if (updateChannel === "disabled") return;
    if (updateChannel === "microsoft-store") {
        if (manual) openUpdateDialog({ title: "", message: "", downloadUrl: null, skipVersion: null });
        return;
    }
    if (updateBusy || updateChecking) return;
    updateChecking = true;
    try { await performUpdateCheck(manual); }
    finally { updateChecking = false; }
}

async function performUpdateCheck(manual: boolean) {
    const simulated = updateChannel === "demo";
    if (simulated ? !manual : updateChannel !== "github") return;
    if (manual) log("info", "Checking for updates…");

    let latest: LatestRelease;
    if (simulated) {
        const [, majorMinor = "0.0", patch = "0"] = /^v?(\d+\.\d+)\.(\d+)/.exec(currentVersion) ?? [];
        latest = { version: `v${majorMinor}.${Number(patch) + 1}`, url: RELEASES_PAGE_URL };
    } else {
        try {
            latest = await fetchLatestRelease();
        } catch (e) {
            if (manual) openUpdateDialog({ title: "Update check failed", message: `Could not reach GitHub: ${e}`, downloadUrl: null, skipVersion: null });
            return;
        }
    }

    if (!latest.version) {
        if (manual) openUpdateDialog({ title: "Update check failed", message: "Could not determine the latest version.", downloadUrl: null, skipVersion: null });
        return;
    }

    if (!isNewerVersion(currentVersion, latest.version)) {
        if (manual) openUpdateDialog({ title: "Up to date", message: `You're running the latest version (${currentVersion}).`, downloadUrl: null, skipVersion: null });
        return;
    }

    // A newer release exists. Honour a prior skip only for the silent check.
    if (!manual && preferences.skippedVersion === latest.version) return;

    let installError: string | undefined;
    if (!simulated) {
        try { await invoke("update_support"); } catch (e) { installError = String(e); }
    }
    openUpdateDialog({
        installError,
        title: "Update available",
        message: `Version ${latest.version} is available — you're on ${currentVersion}.`,
        downloadUrl: latest.url,
        skipVersion: latest.version,
    });
}

// ── Window size (data retention) ─────────────────────────────────────────────
// Signal values older than the window are discarded, bounding memory usage.
// The window size is a per-project setting (stored in the project file).

const WINDOW_PRESETS = new Set([30, 60, 300, 900, 1800]);
const DEFAULT_WINDOW_SEC = 60;
let windowSizeSec = DEFAULT_WINDOW_SEC;

function pruneOldData() {
    // Prune even while the view is paused — the frozen display uses its own
    // snapshot, so the live arrays must not grow unbounded during long pauses.
    if (!appRunning || demoMode) return; // leave a stopped or demo chart untouched
    const cutoffX = (Date.now() - appStartTime) / 1000 - windowSizeSec;
    for (const pane of plotPanes) {
        for (const s of pane.series.values()) {
            let i = 0;
            while (i < s.data.length && s.data[i].x < cutoffX) i++;
            // Replace the last out-of-window point with an interpolated anchor at exactly
            // xScale.min so the line extends to the left edge and the Y-axis range includes it.
            if (i >= 1) {
                const p0 = s.data[i - 1];
                const p1 = s.data[i];
                if (p0.y === null || p1?.y === null) {
                    // There is no line crossing the boundary. Keeping p0 here
                    // would also keep an expired reading in the Y-axis range.
                    s.data.splice(0, i);
                    continue;
                }
                if (p1 !== undefined && p0.x !== p1.x) {
                    const ratio = (cutoffX - p0.x) / (p1.x - p0.x);
                    s.data[i - 1] = { sequence: p0.sequence, x: cutoffX, y: p0.y + ratio * (p1.y - p0.y), interpolated: true };
                }
                if (i > 1) s.data.splice(0, i - 1);
            }
        }
        markPaneDirty(pane);
    }
    for (const plot of tracePlots.values()) {
        let expired = 0;
        while (expired < plot.data.length && plot.data[expired].x < cutoffX) expired++;
        if (expired) plot.data.splice(0, expired);
    }
}

// Sync the toolbar controls to the current windowSizeSec.
function reflectWindowSize() {
    const select = document.getElementById("select-window") as HTMLSelectElement;
    const custom = document.getElementById("input-window-custom") as HTMLInputElement;
    if (WINDOW_PRESETS.has(windowSizeSec)) {
        select.value = String(windowSizeSec);
        custom.style.display = "none";
    } else {
        select.value = "custom";
        custom.value = String(windowSizeSec);
        custom.style.display = "";
    }
}

// Apply a window size loaded from a project (updates UI + prunes, no autosave).
function setWindowSize(sec: number) {
    windowSizeSec = Math.max(1, Math.round(sec));
    reflectWindowSize();
    pruneOldData();
    invoke("set_window_ms", { ms: windowSizeSec * 1000 }).catch(() => { });
}

// User changed the control: apply and mark the project dirty.
function applyWindowSize(sec: number) {
    setWindowSize(sec);
    scheduleAutoSave("window size changed");
}

function setupWindowSize() {
    const select = document.getElementById("select-window") as HTMLSelectElement;
    const custom = document.getElementById("input-window-custom") as HTMLInputElement;

    reflectWindowSize();

    select.addEventListener("change", () => {
        if (select.value === "custom") {
            custom.style.display = "";
            custom.focus();
            const v = parseInt(custom.value);
            if (v > 0) applyWindowSize(v);
        } else {
            custom.style.display = "none";
            applyWindowSize(parseInt(select.value));
        }
    });
    custom.addEventListener("change", () => {
        const v = parseInt(custom.value);
        if (v > 0) applyWindowSize(v);
    });

    // Periodically discard data older than the window.
    setInterval(pruneOldData, 1000);
    document.getElementById("recording-status")!.addEventListener("click", toggleRecording);
    void refreshRecordingStatus();
    setInterval(() => { if (!recordingBusy) void refreshRecordingStatus(); }, 1000);
}

// ── Sidebar resize ─────────────────────────────────────────────────────────────

const SIDEBAR_MAX_WIDTH = 600;

function applySidebarWidth() {
    if (typeof preferences.sidebarWidth === "number") {
        document.getElementById("sidebar")!.style.width = `${preferences.sidebarWidth}px`;
    }
}

function setupSidebarResize() {
    const sidebar = document.getElementById("sidebar")!;
    const resizer = document.getElementById("sidebar-resizer")!;
    let dragStart: { x: number; width: number; inlineWidth: string } | null = null;

    resizer.addEventListener("mousedown", (e) => {
        e.preventDefault();
        dragStart = { x: e.clientX, width: sidebar.getBoundingClientRect().width, inlineWidth: sidebar.style.width };
        resizer.classList.add("dragging");
        document.body.classList.add("resizing");
    });

    window.addEventListener("mousemove", (e) => {
        if (!dragStart) return;
        const width = Math.max(0, Math.min(SIDEBAR_MAX_WIDTH, dragStart.width + e.clientX - dragStart.x));
        sidebar.style.width = `${width}px`;
    });

    window.addEventListener("mouseup", () => {
        if (!dragStart) return;
        const start = dragStart;
        dragStart = null;
        resizer.classList.remove("dragging");
        document.body.classList.remove("resizing");
        const width = Math.round(sidebar.getBoundingClientRect().width);
        if (width === Math.round(start.width)) {
            sidebar.style.width = start.inlineWidth;
            return;
        }
        sidebar.style.width = `${width}px`;
        preferences.sidebarWidth = width;
        savePreferences();
    });

    // Double-click resets the sidebar to its default (CSS) width.
    resizer.addEventListener("dblclick", () => {
        sidebar.style.width = "";
        delete preferences.sidebarWidth;
        savePreferences();
    });
}

// ── Menu bar ──────────────────────────────────────────────────────────────────

let projectActionPending = false;

async function runProjectAction(action: () => Promise<void>) {
    if (projectActionPending) return;
    // Keep the menu in sync with the shortcut guard, including Reload and Clear Recent.
    // The submenu itself stays browsable. Its availability depends on the updated history.
    const actions = document.querySelectorAll<HTMLButtonElement>("#menu-project .menu-action:enabled:not(#open-recent)");
    actions.forEach(button => { button.disabled = true; });
    projectActionPending = true;
    try {
        await action();
    } catch (e) {
        log("error", `Project error: ${e}`);
    } finally {
        projectActionPending = false;
        actions.forEach(button => { button.disabled = false; });
    }
}

function setupMenuBar() {
    document.querySelectorAll<HTMLElement>(".menu-item").forEach(item => {
        const trigger = item.querySelector<HTMLButtonElement>(".menu-trigger")!;
        trigger.setAttribute("aria-expanded", "false");
        const dropdown = item.querySelector<HTMLElement>(".menu-dropdown")!;
        dropdown.id = `${item.id}-actions`;
        trigger.setAttribute("aria-controls", dropdown.id);
        const submenu = dropdown.querySelector<HTMLElement>(".menu-submenu");
        const opener = submenu?.querySelector<HTMLButtonElement>(".menu-action");
        const flyout = submenu?.querySelector<HTMLElement>(".menu-flyout");
        let closeTimer: ReturnType<typeof setTimeout>;
        const openSubmenu = (focusFirst = false) => {
            clearTimeout(closeTimer);
            if (!opener || opener.disabled || !flyout) return;
            if (opener.getAttribute("aria-expanded") !== "true") {
                opener.setAttribute("aria-expanded", "true");
                flyout.scrollTop = 0;
            }
            if (focusFirst) flyout.querySelector<HTMLButtonElement>(".menu-action")?.focus();
        };
        submenu?.addEventListener("mouseenter", () => openSubmenu());
        submenu?.addEventListener("mouseleave", () => {
            // Allow diagonal pointer movement to entries below the first row.
            closeTimer = setTimeout(() => {
                if (!flyout?.contains(document.activeElement)) opener?.setAttribute("aria-expanded", "false");
            }, 250);
        });
        submenu?.addEventListener("focusout", e => {
            if (!(e.relatedTarget instanceof Node) || !submenu.contains(e.relatedTarget)) {
                opener?.setAttribute("aria-expanded", "false");
            }
        });
        item.addEventListener("keydown", e => {
            if (e.key === "ArrowRight" && document.activeElement === opener) {
                e.preventDefault();
                openSubmenu(true);
            } else if ((e.key === "ArrowLeft" || e.key === "Escape")
                && opener?.getAttribute("aria-expanded") === "true" && submenu?.contains(document.activeElement)) {
                e.preventDefault();
                opener.focus();
                opener.setAttribute("aria-expanded", "false");
            } else if (e.key === "Escape") { e.preventDefault(); closeAllMenus(); trigger.focus(); }
            else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
                e.preventDefault();
                item.classList.add("open"); trigger.setAttribute("aria-expanded", "true");
                const menu = flyout?.contains(document.activeElement) ? flyout : dropdown;
                const actions = Array.from(menu.querySelectorAll<HTMLButtonElement>(".menu-action:not(:disabled)"))
                    .filter(button => button.closest(".menu-dropdown, .menu-flyout") === menu);
                const index = actions.indexOf(document.activeElement as HTMLButtonElement);
                const next = e.key === "Home" ? 0 : e.key === "End" ? actions.length - 1
                    : index < 0 ? (e.key === "ArrowDown" ? 0 : actions.length - 1)
                    : (index + (e.key === "ArrowDown" ? 1 : actions.length - 1)) % actions.length;
                actions[next]?.focus();
            }
        });
        item.addEventListener("focusout", e => {
            // activeElement can temporarily be body during a pointer focus change.
            // Use the destination so the dropdown stays open until the click lands.
            if (!(e.relatedTarget instanceof Node) || !item.contains(e.relatedTarget)) {
                closeMenu(item);
            }
        });
        trigger.addEventListener("click", (e) => {
            e.stopPropagation();
            const isOpen = item.classList.contains("open");
            closeAllMenus();
            if (!isOpen) { item.classList.add("open"); trigger.setAttribute("aria-expanded", "true"); }
        });
        trigger.addEventListener("mouseenter", () => {
            const anyOpen = document.querySelector(".menu-item.open");
            if (anyOpen && anyOpen !== item) {
                closeAllMenus();
                item.classList.add("open");
                trigger.setAttribute("aria-expanded", "true");
            }
        });
        dropdown.addEventListener("click", e => {
            e.stopPropagation();
            const button = (e.target as Element).closest<HTMLButtonElement>(".menu-action");
            if (!button || button.disabled) return;
            if (button === opener) {
                openSubmenu(e.detail === 0);
                return;
            }
            trigger.focus();
            closeAllMenus();
            const path = button.dataset.projectPath;
            if (path) void runProjectAction(() => openProject(path));
            else handleMenuAction(button.dataset.action ?? "");
        });
    });
    document.addEventListener("click", closeAllMenus);
    document.getElementById("btn-about-close")!.addEventListener("click", () => {
        (document.getElementById("dialog-about") as HTMLDialogElement).close();
    });
    document.getElementById("btn-update-close")!.addEventListener("click", () => {
        (document.getElementById("dialog-update") as HTMLDialogElement).close();
    });
    document.getElementById("btn-sysres-close")!.addEventListener("click", () => {
        (document.getElementById("dialog-sysres") as HTMLDialogElement).close();
    });
    document.getElementById("btn-github")!.addEventListener("click", () => {
        openUrl("https://github.com/rustypig91/canvaz");
    });
    document.addEventListener("keydown", (e) => {
        // Modal dialogs make the page inert, but document shortcuts still fire.
        if (document.querySelector("dialog[open]")) {
            if (e.ctrlKey && ["o", "s"].includes(e.key.toLowerCase())) e.preventDefault();
            return;
        }
        if (e.ctrlKey && !e.shiftKey && e.key === "o") { e.preventDefault(); handleMenuAction("open-project"); }
        if (e.ctrlKey && !e.shiftKey && e.key === "s") { e.preventDefault(); handleMenuAction("save-project"); }
        if (e.ctrlKey && e.shiftKey && e.key === "S") { e.preventDefault(); handleMenuAction("save-as-project"); }
    });

}

function closeMenu(item: Element) {
    item.classList.remove("open");
    item.querySelectorAll('[aria-expanded="true"]').forEach(button => button.setAttribute("aria-expanded", "false"));
}

function closeAllMenus() {
    document.querySelectorAll(".menu-item.open").forEach(closeMenu);
}

function handleMenuAction(action: string) {
    if (document.querySelector<HTMLButtonElement>(`.menu-action[data-action="${action}"]`)?.disabled) return;
    switch (action) {
        case "new-project": void runProjectAction(newProject); break;
        case "open-project": void runProjectAction(openProject); break;
        case "clear-recent": void setRecentProjects([]); break;
        case "save-project": void runProjectAction(saveProject); break;
        case "save-as-project": void runProjectAction(saveProjectAs); break;
        case "reload": void runProjectAction(reloadInterface); break;
        case "export-csv": exportCsv(); break;
        case "export-trace-csv": exportTraceCsv(); break;
        case "log-to-disk": toggleRecording(); break;
        case "reset-tab-layout": void tabs.resetLayout(); break;
        case "zoom-in": changeInterfaceZoom(10); break;
        case "zoom-out": changeInterfaceZoom(-10); break;
        case "zoom-reset": changeInterfaceZoom(null); break;
        case "theme-light": setTheme("light", true); break;
        case "theme-dark": setTheme("dark", true); break;
        case "theme-system": setTheme("system", true); break;
        case "about":
            invoke<string>("get_version").then(v => { document.getElementById("about-version")!.textContent = v; }).catch(() => { });
            (document.getElementById("dialog-about") as HTMLDialogElement).showModal();
            break;
        case "system-resources": openSysResDialog(); break;
        case "check-updates": checkForUpdates(true); break;
        case "support-developer": openUrl("https://buymeacoffee.com/rustypig91g"); break;
    }
}

// ── Trace tab ─────────────────────────────────────────────────────────────────

interface TraceEntry {
    sequence: number;
    count?: number;
    changedBytes?: Set<number>;
    channelHandle: number;
    canId: number;
    isExtended: boolean;
    format: FrameFormat;
    brs: boolean;
    esi: boolean;
    dbcMessage: DbcMessage | null;
    dbcRevision?: number;
    dlc: number;
    data: number[];
    messageName: string | null;
    timestampMs: number;
    cycleTimeMs: number | null;
    direction: "rx" | "tx" | "err";
    j1939: J1939Info | null;
    reassembled?: TraceTransport;
    // Bus error frame description; set only on error rows (direction "err").
    error: string | null;
    // Interleaved [value, raw] pairs in DBC message signal order (see CanFrameEvent).
    signals: (number | null)[];
}

// Live signal pairs use the order of the DBC definition that decoded the frame.
const traceRowDecoded = new WeakMap<HTMLTableRowElement, Pick<TraceEntry, "dbcMessage" | "dbcRevision" | "signals" | "data">>();

type TraceMode = "overwrite" | "append";
type TraceDataFormat = "hex" | "dec" | "ascii";
const DEFAULT_TRACE_MAX_ROWS = 1000;
let traceMode: TraceMode = "overwrite";
let traceDataFormat: TraceDataFormat = "hex";
let traceTabActive = true; // trace tab is the default active tab (see index.html)
let traceMaxRows = DEFAULT_TRACE_MAX_ROWS;
let traceHeaderEls: HTMLTableCellElement[] = [];

interface TraceColDef { key: string; label: string; defaultWidth: number; narrowWidth?: number; }
let narrowTrace = false;
const TRACE_COL_DEFS: TraceColDef[] = [
    { key: "ts", label: "Timestamp", defaultWidth: 124 },
    { key: "dir", label: "Dir", defaultWidth: 56 },
    { key: "channel", label: "Channel", defaultWidth: 164, narrowWidth: 108 },
    { key: "canId", label: "CAN ID", defaultWidth: 98 },
    { key: "pgn", label: "PGN", defaultWidth: 70 },
    { key: "prio", label: "Prio", defaultWidth: 48 },
    { key: "sa", label: "Src", defaultWidth: 52 },
    { key: "da", label: "Dst", defaultWidth: 52 },
    { key: "msg", label: "Message", defaultWidth: 124, narrowWidth: 104 },
    { key: "format", label: "Format", defaultWidth: 120, narrowWidth: 94 },
    { key: "udsType", label: "UDS frame type", defaultWidth: 156 },
    { key: "dlc", label: "Bytes", defaultWidth: 56 },
    { key: "data", label: "Data", defaultWidth: 202 },
    { key: "cycle", label: "Cycle (ms)", defaultWidth: 90 },
    { key: "count", label: "Count", defaultWidth: 86 },
];

function traceHeaderTooltip(key: string): string {
    switch (key) {
        case "ts": return "Time when the frame was captured.";
        case "dir": return "Whether the frame was received or transmitted.";
        case "channel": return "CAN channel that captured or sent the frame.";
        case "canId": return "CAN identifier (11-bit or 29-bit).";
        case "pgn": return "J1939 Parameter Group Number.";
        case "prio": return "J1939 message priority.";
        case "sa": return "J1939 source address.";
        case "da": return "J1939 destination address.";
        case "msg": return "DBC message name decoded from the CAN identifier.";
        case "format": return "CAN or CAN FD frame format.";
        case "udsType": return "ISO-TP type from the first data byte. Use the filter menu to label UDS targets only or all frames.";
        case "dlc": return "Data length code: number of payload bytes.";
        case "data": return "Raw payload bytes carried by the frame.";
        case "cycle": return "Time since the previous frame with the same identifier, in milliseconds.";
        case "count": return "Frames for this Latest per ID row since capture start or Clear, including filtered and paused traffic.";
        default: return "";
    }
}
// Columns that only carry data on J1939 channels; they exist in the table
// (order, widths, hidden state all persist) but are only rendered while at
// least one configured channel uses the J1939 protocol.
const J1939_COL_KEYS = new Set(["pgn", "prio", "sa", "da"]);

function anyJ1939Channel(): boolean {
    for (const ch of channels.values()) if (ch.config.protocol === "j1939") return true;
    return ghostChannels.some(g => g.config.protocol === "j1939");
}

// Trace columns to render, in order: user-hidden columns are dropped, and the
// J1939 columns only appear when a J1939 channel is configured.
function visibleTraceCols(): string[] {
    const j1939 = anyJ1939Channel();
    return traceColOrder.filter(k => !traceColHidden.has(k) && (j1939 || !J1939_COL_KEYS.has(k))
        && (k !== "count" || traceMode === "overwrite"));
}
let traceColOrder: string[] = TRACE_COL_DEFS.map(d => d.key);
const DEFAULT_HIDDEN_TRACE_COLS = ["udsType", "count"];
let traceColHidden = new Set(DEFAULT_HIDDEN_TRACE_COLS);
let traceColWidths: Record<string, number> = {};
let colDropIndicator: HTMLDivElement | null = null;
let cancelTraceColumnDrag: (() => void) | undefined;

const traceRowEls = new Map<string, HTMLTableRowElement>();
const traceCounts = new Map<string, number>();
const tracePendingOverwrite = new Map<string, TraceEntry>(); // accumulates overwrite updates while viewPaused
const traceSeenChannels = new Set<number>();
const traceSeenCanIds = new Set<number>();
const traceSeenMsgNames = new Set<string>();
let traceSeenNoMsg = false;
// Seen J1939 values feed the pgn/prio/sa/da filter menus; frames without J1939
// info (standard frames on a J1939 channel) are represented by -1 / "(non-J1939)".
const traceSeenPgns = new Set<number>();
const traceSeenPrios = new Set<number>();
const traceSeenSas = new Set<number>();
const traceSeenDas = new Set<number>();
let traceSeenNoJ1939 = false;
const traceDisabledFilters = new Set<string>();
let traceFilterChannels: Set<number> | null = null;
let traceFilterCanIds: Set<number> | null = null;
let traceFilterCanIdMask: [number, number] | null = null;
// Keep unchecked fields available when reopening the menu, out of saved filters.
let traceMaskDraft: string[] | null = null;
let traceFilterMsgNames: Set<string> | null = null;
let traceFilterPgns: Set<number> | null = null;
let traceFilterPrios: Set<number> | null = null;
let traceFilterSas: Set<number> | null = null;
let traceFilterDas: Set<number> | null = null;
// null = any; true = broadcast (PDU2) PGNs only; false = destination-specific only.
let traceFilterBroadcast: boolean | null = null;
// One optional expected value per data byte position; the array length is the
// user-configurable "bytes to check" count (default 8, up to MAX_DATA_FILTER_BYTES).
const MAX_DATA_FILTER_BYTES = 64;
let traceFilterData: (number | null)[] = new Array(8).fill(null);
let traceFilterCycleMin: number | null = null;
let traceFilterCycleMax: number | null = null;
let traceFilterDlcMin: number | null = null;
let traceFilterDlcMax: number | null = null;
let traceFilterDir: Set<string> | null = null;
let traceFilterFormats: Set<string> | null = null;
let traceFilterUdsTypes: Set<string> | null = null;
type TraceSortCol = "ts" | "dir" | "channel" | "canId" | "pgn" | "prio" | "sa" | "da" | "msg" | "format" | "udsType" | "dlc" | "data" | "cycle" | "count" | null;
// All frames starts in timestamp order. Clearing a column sort explicitly
// selects arrival order, even when timestamps differ from capture sequence.
let traceSortCol: TraceSortCol | "arrival" = null;
let traceSortDir: "asc" | "desc" = "asc";
let traceLocalBuffer: TraceEntry[] = [];
let tracePendingAppend: TraceEntry[] = [];
let traceAppendVisible: TraceEntry[] = [];
let traceAppendOffsets = [0];
type TraceSignalRange = [min: number | undefined, max: number | undefined];
const traceAppendExpanded = new Map<TraceEntry, TraceSignalRange[]>();
const traceAppendRows = new Map<TraceEntry, HTMLTableRowElement>();
let traceAppendRaf: number | null = null;

// Row heights in CSS pixels, matching the All frames table styles.
const TRACE_FRAME_HEIGHT = 24;
const TRACE_DETAILS_BASE_HEIGHT = 36;
const TRACE_SIGNAL_HEIGHT = 21;
const TRACE_OVERSCAN = 8 * TRACE_FRAME_HEIGHT;

function traceKey(handle: number, canId: number, direction: "rx" | "tx" | "err", isExtended: boolean, format: FrameFormat = "classical", reassembled?: TraceTransport) {
    return `${handle}::${canId}::${direction}::${isExtended ? "ext" : "std"}::${format}${reassembled ? "::" + reassembled : ""}`;
}

function fmtId(canId: number, isExtended: boolean): string {
    return "0x" + canId.toString(16).toUpperCase().padStart(isExtended ? 8 : 3, "0");
}

function fmtData(data: number[]): string {
    switch (traceDataFormat) {
        case "hex": return data.map(b => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
        case "dec": return data.map(b => b.toString().padStart(3, " ")).join(" ");
        case "ascii": return data.map(b => b >= 32 && b < 127 ? String.fromCharCode(b) : ".").join("");
    }
}

function fmtElapsed(ts: number): string {
    // Round after subtracting the epoch so fractional milliseconds render
    // as the original microseconds, without floating-point noise.
    // Socketcand can deliver frames during the handshake, before capture starts.
    const offsetUs = Math.round((ts - appStartTime) * 1000);
    const us = Math.abs(offsetUs);
    const seconds = Math.floor(us / 1_000_000);
    const h = String(Math.floor(seconds / 3600)).padStart(2, "0");
    const m = String(Math.floor(seconds / 60) % 60).padStart(2, "0");
    const s = String(seconds % 60).padStart(2, "0");
    const fraction = String(us % 1_000_000).padStart(6, "0");
    return `${offsetUs < 0 ? "-" : ""}${h}:${m}:${s}.${fraction}`;
}

function parseByte(s: string): number | null {
    s = s.trim();
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        return n <= 255 ? n : null;
    }
    return /^(?:0x)?[0-9a-f]{1,2}$/i.test(s) ? parseInt(s, 16) : null;
}

type TraceFrameIdentity = Pick<TraceEntry, "channelHandle" | "canId" | "isExtended" | "data" | "format" | "brs" | "esi" | "reassembled" | "direction">;

function traceRowVisible(channelHandle: number, canId: number, bytes: number[], dir: string, cycleMs: number | null, dlc: number, msgName: string | null = null, j1939: J1939Info | null = null, frame?: TraceFrameIdentity): boolean {
    if (traceFilterChannels !== null && !traceDisabledFilters.has("channel") && !traceFilterChannels.has(channelHandle)) return false;
    if (traceFilterCanIds !== null && !traceDisabledFilters.has("canId") && !traceFilterCanIds.has(canId)) return false;
    if (traceFilterCanIdMask && !traceDisabledFilters.has("canIdMask")) {
        const [id, mask] = traceFilterCanIdMask;
        if (dir === "err" || (canId & mask) !== (id & mask)) return false;
    }
    if (traceFilterDir !== null && !traceDisabledFilters.has("dir") && !traceFilterDir.has(dir)) return false;
    if (traceFilterFormats !== null && !traceDisabledFilters.has("format")
        && (!frame || !traceFilterFormats.has(traceFormatKey(frame)))) return false;
    if (traceFilterUdsTypes !== null && !traceDisabledFilters.has("udsType")
        && (!frame || !traceFilterUdsTypes.has(traceUdsFrameType(frame)))) return false;
    if (traceFilterMsgNames !== null && !traceDisabledFilters.has("msg") && !traceFilterMsgNames.has(msgName ?? "")) return false;
    // J1939 filters: frames without J1939 info match the -1 "(non-J1939)" key.
    if (traceFilterPgns !== null && !traceDisabledFilters.has("pgn") && !traceFilterPgns.has(j1939 ? j1939.pgn : -1)) return false;
    if (traceFilterPrios !== null && !traceDisabledFilters.has("prio") && !traceFilterPrios.has(j1939 ? j1939.priority : -1)) return false;
    if (traceFilterSas !== null && !traceDisabledFilters.has("sa") && !traceFilterSas.has(j1939 ? j1939.sa : -1)) return false;
    if (traceFilterDas !== null && !traceDisabledFilters.has("da") && !traceFilterDas.has(j1939 ? j1939.da : -1)) return false;
    if (traceFilterBroadcast !== null && !traceDisabledFilters.has("broadcast")
        && (!j1939 || j1939IsBroadcast(j1939.pgn) !== traceFilterBroadcast)) return false;
    for (let i = 0; i < traceFilterData.length; i++) {
        const expected = traceFilterData[i];
        if (expected === null) continue;
        if (bytes[i] !== expected && !traceDisabledFilters.has(`data-${i}`)) return false;
    }
    if (traceFilterDlcMin !== null && !traceDisabledFilters.has("dlc-min") && dlc < traceFilterDlcMin) return false;
    if (traceFilterDlcMax !== null && !traceDisabledFilters.has("dlc-max") && dlc > traceFilterDlcMax) return false;
    if (traceFilterCycleMin !== null && !traceDisabledFilters.has("cycle-min")
        && (cycleMs === null || cycleMs < traceFilterCycleMin)) return false;
    if (traceFilterCycleMax !== null && !traceDisabledFilters.has("cycle-max")
        && (cycleMs === null || cycleMs > traceFilterCycleMax)) return false;
    return true;
}

function updateTraceEmptyState() {
    const panel = viewElement("trace-empty");
    if (!panel) return;
    const rows = (viewElement("trace-tbody") as HTMLTableSectionElement).rows;
    let visible = false;
    for (const row of rows) {
        if (!row.dataset.expand && row.style.display !== "none") { visible = true; break; }
    }
    panel.hidden = visible;
    if (visible) return;

    const configured = [...channels.values()];
    const details = configured.flatMap(ch => {
        if (ch.config.enabled === false) return [];
        const error = ch.error || (!ch.available ? "Interface not found" : "");
        return error ? [`${ch.config.display_name || ch.info.name}: ${error}`] : [];
    }).concat(ghostChannels.filter(g => g.config.enabled !== false).map(g => `${g.config.display_name || g.config.name}: ${g.error}`));
    let title: string, description: string, action = "", target = "";
    const hasCapturedFrames = lastTraceSequence >= firstCaptureFrameSequence && lastTraceSequence > clearedTraceSequence;
    if (traceMode === "append" && traceHistorySearchGeneration !== null && !viewPaused) {
        title = "Searching retained frames";
        description = "Trace is looking for frames that match the current filters.";
    } else if ((rows.length > 0 || traceLocalBuffer.length > 0 || (traceMode === "append" && hasCapturedFrames))
        && !viewPaused
        && traceFilterCriteria().some(criterion => !traceDisabledFilters.has(criterion.key))) {
        title = "All frames are hidden by filters";
        description = "Disable filters to see captured frames and keep your selections.";
        action = "Disable all filters"; target = "btn-disable-trace-filters";
    } else if (configured.length + ghostChannels.length === 0) {
        title = "No channels configured";
        description = "Add a CAN channel to begin capturing traffic.";
        action = "Add channel"; target = "btn-add-channel";
    } else if (configured.every(ch => ch.config.enabled === false) && ghostChannels.every(g => g.config.enabled === false)) {
        title = "All channels disabled";
        description = "Enable a channel using its switch to capture CAN traffic.";
    } else if (!configured.some(ch => ch.open) && (details.length > 0 || appRunning)) {
        title = "Channels disconnected or unable to start";
        if (appRunning && configured.some(ch => ch.config.enabled !== false && ch.info?.backend === "socketcand" && ch.available)) {
            description = "Capture is retrying the Socketcand connection.";
        } else {
            description = "Check the hardware connection and channel settings, then reload hardware and start capture.";
            action = "Reload hardware"; target = "btn-reload-backends";
        }
    } else if (!appRunning) {
        title = "Capture stopped";
        description = "Start capture to display CAN traffic.";
        action = "Start capture"; target = "btn-app-run";
    } else if (viewPaused) {
        title = "Trace view paused";
        description = "Resume the view using the pause control to display incoming frames.";
    } else {
        title = "Waiting for traffic";
        description = "Capture is running. Frames will appear when a connected channel receives traffic.";
    }
    // Avoid repeating live-region announcements for every incoming frame batch.
    for (const [id, text] of [["trace-empty-title", title], ["trace-empty-description", description],
        ["trace-empty-details", details.join("\n")]]) {
        const element = viewElement(id)!;
        if (element.textContent !== text) element.textContent = text;
    }
    const button = viewElement("trace-empty-action") as HTMLButtonElement;
    button.hidden = !action;
    button.textContent = action;
    button.onclick = () => {
        const control = viewElement(target);
        control?.click();
        if (target === "btn-disable-trace-filters") control?.focus();
    };
}

function applyTraceFilter({ save = true, preserveScroll = false } = {}) {
    syncFilteredHeaders();
    if (save) scheduleAutoSave("trace filter changed");
    if (traceMode === "append") {
        if (viewPaused) {
            tracePendingAppend = tracePendingAppend.filter(traceEntryVisible);
        } else {
            traceLocalBuffer = traceLocalBuffer.filter(traceEntryVisible);
            void refreshAppendTrace();
        }
        renderAppendTrace(preserveScroll);
        return;
    }
    const tbody = viewElement("trace-tbody") as HTMLTableSectionElement;
    // Overwrite mode: toggle visibility on the fixed set of rows.
    for (const tr of Array.from(tbody.rows) as HTMLTableRowElement[]) {
        if ((tr as HTMLTableRowElement).dataset.expand) continue;
        const ch = parseInt(tr.dataset.channelHandle ?? "0");
        const id = parseInt(tr.dataset.canid ?? "0");
        const bytes: number[] = JSON.parse(tr.dataset.bytes ?? "[]");
        const dir = tr.dataset.dir ?? "";
        const cycleMs = tr.dataset.cycle ? parseFloat(tr.dataset.cycle) : null;
        const dlc = parseInt(tr.dataset.dlc ?? "0");
        const msgName = tr.dataset.msg || null;
        const j1939: J1939Info | null = tr.dataset.pgn
            ? {
                pgn: parseInt(tr.dataset.pgn),
                priority: parseInt(tr.dataset.prio ?? "0"),
                sa: parseInt(tr.dataset.sa ?? "0"),
                da: parseInt(tr.dataset.da ?? "255"),
            }
            : null;
        const visible = traceRowVisible(ch, id, bytes, dir, cycleMs, dlc, msgName, j1939, {
            channelHandle: ch, canId: id, data: bytes, isExtended: tr.dataset.ext === "1",
            format: tr.dataset.format === "fd" ? "fd" : "classical",
            brs: tr.dataset.brs === "1",
            esi: tr.dataset.esi === "1",
            reassembled: tr.dataset.reassembled as TraceTransport | undefined,
            direction: dir === "err" ? "err" : dir === "tx" ? "tx" : "rx",
        });
        tr.style.display = visible ? "" : "none";
        // If hiding a row that has an open expansion, close it
        if (!visible) {
            const next = tr.nextElementSibling as HTMLTableRowElement | null;
            if (next?.dataset.expand) collapseTraceRow(tr, next);
        }
    }
    updateTraceEmptyState();
}

// Sort key of one row for the given column, read from the row's datasets.
// Extracted once per row per sort pass (not per comparison) — the sort runs
// after every frame batch, so the comparator must stay cheap.
type TraceSortKey = number | string | number[];
function traceRowSortKey(tr: HTMLTableRowElement, col: Exclude<TraceSortCol, null>): TraceSortKey {
    switch (col) {
        case "ts": return Number(tr.dataset.ts ?? "0");
        case "dir": return tr.dataset.dir ?? "";
        case "channel": return channelName(parseInt(tr.dataset.channelHandle ?? "0"));
        case "canId": return parseInt(tr.dataset.canid ?? "0");
        case "count": return Number(tr.dataset.count);
        case "pgn": return parseInt(tr.dataset.pgn ?? "-1");
        case "prio": return parseInt(tr.dataset.prio ?? "-1");
        case "sa": return parseInt(tr.dataset.sa ?? "-1");
        case "da": return parseInt(tr.dataset.da ?? "-1");
        case "msg": return tr.dataset.msg ?? "";
        case "udsType": return traceUdsFrameType(entryFromRow(tr));
        case "format": return traceFormatLabel({
            format: tr.dataset.format === "fd" ? "fd" : "classical",
            brs: tr.dataset.brs === "1",
            esi: tr.dataset.esi === "1",
            reassembled: tr.dataset.reassembled as TraceTransport | undefined,
            direction: tr.dataset.dir === "err" ? "err" : tr.dataset.dir === "tx" ? "tx" : "rx",
        })[0];
        case "dlc": return parseInt(tr.dataset.dlc ?? "0");
        case "data": return JSON.parse(tr.dataset.bytes ?? "[]");
        // Missing cycle sorts last ascending (first descending), as before.
        case "cycle": {
            const c = parseFloat(tr.dataset.cycle ?? "");
            return isNaN(c) ? Infinity : c;
        }
    }
}

function compareSortKeys(a: TraceSortKey, b: TraceSortKey): number {
    if (typeof a === "string") return a.localeCompare(b as string);
    if (Array.isArray(a)) {
        const bb = b as number[];
        for (let i = 0; i < Math.max(a.length, bb.length); i++) {
            const d = (a[i] ?? -1) - (bb[i] ?? -1);
            if (d !== 0) return d;
        }
        return 0;
    }
    if (a === b) return 0; // also covers Infinity vs Infinity (subtraction gives NaN)
    return (a as number) - (b as number);
}

// Re-order the trace rows by the active sort column. Called after every frame
// batch and after bulk rebuilds, so it exits without touching the DOM when the
// rows are already in order. Rows move together with their open expansion row.
function applyTraceSort() {
    const col = traceSortCol;
    if (!col || col === "arrival") return;
    const tbody = viewElement("trace-tbody") as HTMLTableSectionElement;

    const rows = Array.from(tbody.rows).filter(r => !(r as HTMLTableRowElement).dataset.expand) as HTMLTableRowElement[];
    const dir = traceSortDir === "asc" ? 1 : -1;
    const keyed = rows.map(r => ({ r, k: traceRowSortKey(r, col) }));
    keyed.sort((a, b) => dir * compareSortKeys(a.k, b.k));

    if (keyed.every((e, i) => e.r === rows[i])) return; // already sorted
    moveTraceRows(keyed.map(e => e.r));
}

function moveTraceRows(rows: Iterable<HTMLTableRowElement>) {
    const tbody = viewElement("trace-tbody") as HTMLTableSectionElement;
    const active = tbody.ownerDocument.activeElement as HTMLElement | null;
    const focused = active?.matches(".trace-disclosure, .trace-chart, .dbc-inspect") && tbody.contains(active) ? active : null;
    // Capture parent → expansion pairs before moving anything; the sibling
    // relationships change as rows are re-appended.
    const expansions = new Map<HTMLTableRowElement, HTMLTableRowElement>();
    for (const r of Array.from(tbody.querySelectorAll<HTMLTableRowElement>("tr[data-expand]"))) {
        const parent = r.previousElementSibling as HTMLTableRowElement | null;
        if (parent) expansions.set(parent, r);
    }
    const frag = tbody.ownerDocument.createDocumentFragment();
    for (const r of rows) {
        frag.appendChild(r);
        const exp = expansions.get(r);
        if (exp) frag.appendChild(exp);
    }
    tbody.appendChild(frag);
    focused?.focus({ preventScroll: true });
}

// Preserve filter keys used by saved projects and the history API.
function traceFormatKey(entry: Pick<TraceEntry, "format" | "brs" | "esi" | "reassembled" | "direction">): string {
    if (entry.reassembled) return entry.reassembled === "isotp" ? "ISO-TP" : "J1939 TP";
    return entry.direction === "err" ? "Error" : entry.format === "fd"
        ? ["FD", entry.brs ? "BRS" : "", entry.esi ? "ESI" : ""].filter(Boolean).join(" · ") : "Classical CAN";
}

function traceFormatName(key: string): string {
    return key === "Classical CAN" ? "CAN" : key.startsWith("FD") ? "CAN " + key : key;
}

function traceFormatLabel(entry: Pick<TraceEntry, "format" | "brs" | "esi" | "reassembled" | "direction">): [string, string] {
    const label = traceFormatName(traceFormatKey(entry));
    if (entry.reassembled === "isotp") return [label, `ISO-TP over ${entry.format === "fd" ? "CAN FD" : "CAN"}`];
    const tip = entry.format === "fd"
        ? `CAN FD · BRS ${entry.brs ? "on" : "off"}${entry.direction === "rx" ? ` · ESI ${entry.esi ? "set (error passive)" : "clear (error active)"}` : ""}`
        : label;
    return [label, tip];
}

function traceUdsFrameType(entry: TraceFrameIdentity): string {
    if (entry.direction === "err" || entry.reassembled) return "";
    return udsFrameType(entry.channelHandle, entry.format, entry.canId, entry.isExtended, entry.data);
}

function updateTraceUdsCell(cell: HTMLTableCellElement, entry: TraceFrameIdentity) {
    const label = traceUdsFrameType(entry) || "—";
    if (cell.textContent !== label) cell.textContent = label;
    refreshHoveredUdsTip?.(cell, entry);
}

function refreshTraceUdsTypes() {
    if (!traceColHidden.has("udsType")) {
        for (const cell of viewElements<HTMLTableCellElement>('#trace-tbody td[data-col="udsType"]')) {
            updateTraceUdsCell(cell, entryFromRow(cell.parentElement as HTMLTableRowElement));
        }
    }
    if (!restoringProject && traceFilterUdsTypes !== null && !traceDisabledFilters.has("udsType")) {
        applyTraceFilter({ save: false, preserveScroll: true });
    } else if (traceSortCol === "udsType" && traceMode === "append") {
        renderAppendTrace(true);
    }
    if (traceSortCol === "udsType" && traceMode === "overwrite") applyTraceSort();
}

const traceByteFades = new WeakMap<Element, Animation>();
// Keep per-byte animations through the maximum J1939 TP size. ISO-TP
// transfers can be much larger, so render those as a single text node.
const MAX_HIGHLIGHT_BYTES = 1785;
const traceReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

function traceIsoTpPreview(data: number[]): string {
    const previewBytes = 128;
    if (data.length <= previewBytes) return fmtData(data);
    return `${fmtData(data.slice(0, previewBytes))}\n… (${data.length} bytes total)`;
}

function updateTraceDataCell(cell: HTMLTableCellElement, data: number[], previous?: number[], changed?: Set<number>, reassembled?: TraceTransport) {
    if (data.length && data.length <= MAX_HIGHLIGHT_BYTES && previous && preferences.highlightTraceChanges !== false && !traceReducedMotion.matches) {
        if (!changed && previous.length === data.length && previous.every((byte, i) => byte === data[i])) return;
        // Compare raw bytes, including values that render as the same ASCII dot.
        // Keep untouched spans mounted so their fades finish independently.
        const separator = traceDataFormat === "ascii" ? "" : " ";
        if (cell.childElementCount !== data.length) {
            const fragment = cell.ownerDocument.createDocumentFragment();
            for (let i = 0; i < data.length; i++) {
                if (i && separator) fragment.append(separator);
                const span = cell.ownerDocument.createElement("span");
                span.textContent = fmtData([data[i]]);
                fragment.append(span);
            }
            cell.replaceChildren(fragment);
        }
        for (let i = 0; i < data.length; i++) {
            if (previous[i] === data[i] && !changed?.has(i)) continue;
            const span = cell.children[i];
            span.textContent = fmtData([data[i]]);
            // Restart the existing fade without forcing a style/layout read on each byte.
            const fade = traceByteFades.get(span);
            if (fade) {
                fade.currentTime = 0;
                fade.play();
            } else {
                const tint = "color-mix(in srgb, var(--accent) 28%, transparent)";
                traceByteFades.set(span, span.animate([
                    { backgroundColor: tint, offset: 0 },
                    { backgroundColor: tint, offset: 0.25 },
                    { backgroundColor: "transparent" },
                ], 1000));
            }
        }
    } else {
        const text = fmtData(data);
        if (cell.textContent !== text || cell.childElementCount) cell.textContent = text;
    }
    if (cell.dataset.clipTip !== undefined) {
        const text = reassembled === "isotp" ? traceIsoTpPreview(data) : fmtData(data);
        cell.dataset.tip = text;
        if (tipTarget === cell && tooltipEl) tooltipEl.textContent = text;
    }
}

function fmtCycleMs(ms: number | null): string {
    if (ms == null) return "—";
    const digits = preferences.traceCycleDecimals ?? 1;
    if (digits === 0) return String(Math.round(ms));
    // Round from integer microseconds so decimal ties such as 1.005 round up.
    const us = Math.round(ms * 1000);
    const rounded = Math.round(us / 10 ** (3 - digits)) / 10 ** digits;
    return rounded.toFixed(digits);
}

function buildTraceCellHtml(key: string, entry: Omit<TraceEntry, "sequence">): string {
    const dirClass = entry.direction === "tx" ? "dir-tx" : entry.direction === "err" ? "dir-err" : "dir-rx";
    const j = entry.j1939;
    switch (key) {
        case "pgn": return `<td data-col="pgn" class="td-canid"${j ? ` data-tip="PGN ${j.pgn} (0x${j.pgn.toString(16).toUpperCase()})"` : ""}>${j ? fmtPgn(j.pgn) : "—"}</td>`;
        case "prio": return `<td data-col="prio">${j ? j.priority : "—"}</td>`;
        case "sa": return `<td data-col="sa" class="td-canid">${j ? fmtJ1939Addr(j.sa) : "—"}</td>`;
        case "da": return `<td data-col="da" class="td-canid">${j ? (j.da === 0xFF ? "All" : fmtJ1939Addr(j.da)) : "—"}</td>`;
        case "ts": return `<td data-col="ts" class="td-ts">${fmtElapsed(entry.timestampMs)}</td>`;
        case "dir": return `<td data-col="dir"><span class="dir-badge ${dirClass}">${entry.direction.toUpperCase()}</span></td>`;
        case "channel": {
            const name = escapeHtml(channelName(entry.channelHandle));
            return `<td data-col="channel" title="${name}">${name}</td>`;
        }
        case "count": return `<td data-col="count">${entry.count ?? 1}</td>`;
        case "canId": {
            const id = fmtId(entry.canId, entry.isExtended);
            const source = entry.reassembled === "isotp" ? "ISO-TP frames for a UDS target" : "J1939 TP.CM/TP.DT";
            return `<td data-col="canId" class="td-canid">${entry.reassembled ? `<span class="tp-badge" title="Reassembled from ${source}. This message spans multiple bus frames.">${id}</span>` : id}</td>`;
        }
        case "msg": {
            if (entry.error) return `<td data-col="msg" class="td-msg-err">${escapeHtml(entry.error)}</td>`;
            const name = entry.messageName === null ? "—" : escapeHtml(entry.messageName);
            const toggle = entry.dbcMessage ? `<button class="trace-disclosure" type="button" aria-expanded="false"
                aria-label="Signals for ${name}" title="Show or hide decoded signals"></button>` : "";
            return `<td data-col="msg">${toggle}${name}</td>`;
        }
        case "format": {
            const [label, tip] = traceFormatLabel(entry);
            if (entry.reassembled === "isotp") return `<td data-col="format" title="${tip}">${label}</td>`;
            return `<td data-col="format" data-tip="${tip}">${label}</td>`;
        }
        case "udsType": return `<td data-col="udsType">${traceUdsFrameType(entry) || "—"}</td>`;
        case "dlc": return `<td data-col="dlc">${entry.dlc}</td>`;
        case "data": return `<td data-col="data" class="td-data">${escapeHtml(fmtData(entry.data))}</td>`;
        case "cycle": return `<td data-col="cycle"><span class="td-cycle">${fmtCycleMs(entry.cycleTimeMs)}</span></td>`;
        default: return `<td data-col="${key}"></td>`;
    }
}

function entryFromRow(tr: HTMLTableRowElement): Omit<TraceEntry, "sequence"> {
    const decoded = traceRowDecoded.get(tr);
    return {
        data: JSON.parse(tr.dataset.bytes ?? "[]"),
        count: Number(tr.dataset.count ?? 1),
        channelHandle: parseInt(tr.dataset.channelHandle ?? "0"),
        canId: parseInt(tr.dataset.canid ?? "0"),
        isExtended: tr.dataset.ext === "1",
        format: tr.dataset.format === "fd" ? "fd" : "classical",
        brs: tr.dataset.brs === "1",
        esi: tr.dataset.esi === "1",
        dbcMessage: decoded?.dbcMessage ?? null,
        dbcRevision: decoded?.dbcRevision,
        timestampMs: Number(tr.dataset.ts ?? "0"),
        direction: (tr.dataset.dir as "rx" | "tx" | "err") ?? "rx",
        messageName: tr.dataset.msg || null,
        dlc: parseInt(tr.dataset.dlc ?? "0"),
        cycleTimeMs: tr.dataset.cycle ? parseFloat(tr.dataset.cycle) : null,
        reassembled: tr.dataset.reassembled as TraceTransport | undefined,
        error: tr.dataset.err || null,
        j1939: tr.dataset.pgn
            ? {
                pgn: parseInt(tr.dataset.pgn),
                priority: parseInt(tr.dataset.prio ?? "0"),
                sa: parseInt(tr.dataset.sa ?? "0"),
                da: parseInt(tr.dataset.da ?? "255"),
            }
            : null,
        signals: decoded?.signals ?? [],
    };
}

function buildTraceRow(entry: TraceEntry): HTMLTableRowElement {
    const tr = document.createElement("tr");
    traceRowDecoded.set(tr, { dbcMessage: entry.dbcMessage, dbcRevision: entry.dbcRevision, signals: entry.signals, data: entry.data });
    if (entry.count !== undefined) tr.dataset.count = String(entry.count);
    tr.dataset.sequence = String(entry.sequence);
    tr.dataset.bytes = JSON.stringify(entry.data);
    tr.dataset.channelHandle = String(entry.channelHandle);
    tr.dataset.canid = String(entry.canId);
    tr.dataset.ext = entry.isExtended ? "1" : "0";
    tr.dataset.ts = String(entry.timestampMs);
    tr.dataset.dir = entry.direction;
    tr.dataset.msg = entry.messageName ?? "";
    tr.dataset.dlc = String(entry.dlc);
    tr.dataset.format = entry.format;
    tr.dataset.brs = entry.brs ? "1" : "0";
    tr.dataset.esi = entry.esi ? "1" : "0";
    tr.dataset.cycle = entry.cycleTimeMs != null ? String(entry.cycleTimeMs) : "";
    if (entry.reassembled) tr.dataset.reassembled = entry.reassembled;
    if (entry.error) tr.dataset.err = entry.error;
    if (entry.j1939) {
        tr.dataset.pgn = String(entry.j1939.pgn);
        tr.dataset.prio = String(entry.j1939.priority);
        tr.dataset.sa = String(entry.j1939.sa);
        tr.dataset.da = String(entry.j1939.da);
    }
    if (entry.messageName) tr.classList.add("dbc-match");
    if (traceMode === "overwrite" && !traceEntryVisible(entry)) tr.style.display = "none";
    tr.innerHTML = visibleTraceCols().map(k => buildTraceCellHtml(k, entry)).join("");
    if (entry.changedBytes?.size) {
        const data = tr.querySelector<HTMLTableCellElement>('[data-col="data"]');
        if (data) updateTraceDataCell(data, entry.data, entry.data, entry.changedBytes);
    }
    return tr;
}

function updateTraceSignalCell(cell: HTMLElement | undefined, value: number | undefined, raw: number | string | undefined) {
    if (!cell) return;
    cell.textContent = value === undefined ? "—" : formatSigValue(value, "");
    if (raw === undefined) {
        delete cell.dataset.tip;
        if (tipTarget === cell) hideTooltip();
    } else {
        cell.dataset.tip = `Raw: ${raw}`;
        if (tipTarget === cell && tooltipEl) tooltipEl.textContent = cell.dataset.tip;
    }
}

function updateTraceCount(tr: HTMLTableRowElement, count: number) {
    tr.dataset.count = String(count);
    if (traceColHidden.has("count")) return;
    const cell = tr.querySelector('[data-col="count"]');
    if (cell) cell.textContent = tr.dataset.count;
}

function updateTraceRowEl(tr: HTMLTableRowElement, entry: TraceEntry) {
    const previous = traceRowDecoded.get(tr);
    const previousMessage = previous?.dbcMessage;
    traceRowDecoded.set(tr, { dbcMessage: entry.dbcMessage, dbcRevision: entry.dbcRevision, signals: entry.signals, data: entry.data });
    tr.dataset.sequence = String(entry.sequence);
    tr.dataset.bytes = JSON.stringify(entry.data);
    tr.dataset.ts = String(entry.timestampMs);
    tr.dataset.dlc = String(entry.dlc);
    tr.dataset.format = entry.format;
    tr.dataset.brs = entry.brs ? "1" : "0";
    tr.dataset.esi = entry.esi ? "1" : "0";
    tr.dataset.cycle = entry.cycleTimeMs != null ? String(entry.cycleTimeMs) : "";
    if (entry.reassembled) tr.dataset.reassembled = entry.reassembled; else delete tr.dataset.reassembled;
    const messageName = entry.messageName ?? "";
    const error = entry.error ?? undefined;
    const messageChanged = tr.dataset.msg !== messageName || tr.dataset.err !== error;
    if (messageChanged) {
        tr.dataset.msg = messageName;
        if (error === undefined) delete tr.dataset.err;
        else tr.dataset.err = error;
        tr.classList.toggle("dbc-match", entry.messageName !== null);
    }
    const visible = traceRowVisible(entry.channelHandle, entry.canId, entry.data, entry.direction, entry.cycleTimeMs, entry.dlc, entry.messageName, entry.j1939, entry);
    tr.style.display = visible ? "" : "none";
    const gc = (k: string) => tr.querySelector<HTMLTableCellElement>(`[data-col="${k}"]`);
    const tsCell = gc("ts"); if (tsCell) tsCell.textContent = fmtElapsed(entry.timestampMs);
    if (entry.count !== undefined) updateTraceCount(tr, entry.count);
    const formatCell = gc("format");
    if (formatCell && entry.reassembled !== "isotp") {
        const [label, tip] = traceFormatLabel(entry);
        if (formatCell.textContent !== label) formatCell.textContent = label;
        if (formatCell.dataset.tip !== tip) {
            formatCell.dataset.tip = tip;
            if (tipTarget === formatCell && tooltipEl) tooltipEl.textContent = tip;
        }
    }
    const udsCell = gc("udsType");
    if (udsCell) updateTraceUdsCell(udsCell, entry);
    const dlcCell = gc("dlc"); if (dlcCell) dlcCell.textContent = String(entry.dlc);
    const dataCell = gc("data");
    if (dataCell) updateTraceDataCell(dataCell, entry.data, previous?.data, entry.changedBytes, entry.reassembled);
    const cycle = tr.querySelector(".td-cycle"); if (cycle) cycle.textContent = fmtCycleMs(entry.cycleTimeMs);
    // The CAN ID and its transport badge are part of the overwrite key.
    if (messageChanged) {
        const msgCell = gc("msg");
        if (msgCell) msgCell.outerHTML = buildTraceCellHtml("msg", entry);
    }

    // Refresh open expansion row with updated signal values + current min/max
    const next = tr.nextElementSibling as HTMLTableRowElement | null;
    if (next?.dataset.expand) {
        const msg = entry.dbcMessage;
        if (!visible || !msg || previousMessage !== msg) {
            collapseTraceRow(tr, next);
        } else {
            const vals = entry.signals; // interleaved [value, raw], index-aligned with msg.signals
            const valCells = next.querySelectorAll<HTMLElement>(".te-val");
            const minCells = next.querySelectorAll<HTMLElement>(".te-min");
            const maxCells = next.querySelectorAll<HTMLElement>(".te-max");
            const enumCells = next.querySelectorAll<HTMLElement>(".te-enum");
            msg.signals.forEach((sig: DbcSignal, i: number) => {
                // Active IEEE NaN and infinity serialize as null but retain a raw reading.
                const active = vals[2 * i + 1] != null;
                const row = valCells[i].parentElement!;
                if (row.hidden === active) {
                    row.hidden = !active;
                    const inline = row.nextElementSibling as HTMLElement | null;
                    if (inline?.dataset.sigplot) inline.hidden = !active;
                    if (row.hidden && tipTarget && row.contains(tipTarget)) hideTooltip();
                }
                if (!active) return;
                const raw = rawReading(sig, vals[2 * i + 1], entry.data);
                updateTraceSignalCell(valCells[i], vals[2 * i] ?? undefined, raw);
                // Keyed by the DBC message id (not the wire id): J1939 frames from
                // different senders share the same signal series.
                const key = plotKey(entry.channelHandle, msg.key ?? msg.id, sig.name, entry.dbcRevision);
                const mn = signalMinValues.get(key);
                const mx = signalMaxValues.get(key);
                updateTraceSignalCell(minCells[i], mn, mn === undefined ? undefined : physToRaw(sig, mn));
                updateTraceSignalCell(maxCells[i], mx, mx === undefined ? undefined : physToRaw(sig, mx));
                if (enumCells[i]) enumCells[i].textContent = raw ? (enumLabelForRaw(sig, raw) || "—") : "—";
            });
        }
    }
}

function updateSignalRange(key: string, value: number) {
    const min = signalMinValues.get(key);
    if (min === undefined || value < min) signalMinValues.set(key, value);
    const max = signalMaxValues.get(key);
    if (max === undefined || value > max) signalMaxValues.set(key, value);
}

function onCanFrameBatch(events: CanFrameEvent[]) {
    if (events.length === 0) return;
    if (!appRunning && startingCapture && startupFirstFrameSequence !== null) {
        // Local hardware can produce frames before startup has installed its DBCs.
        // Frames from the stopped capture still belong to the visible Trace.
        const previousFrames: CanFrameEvent[] = [];
        for (const event of events) {
            if (event.sequence < startupFirstFrameSequence) previousFrames.push(event);
            else startupFrames.push(event);
        }
        const evicted = startupFrames.splice(0, Math.max(0, startupFrames.length - traceMaxRows));
        // Keep the latest frame per identity so sparse IDs still appear.
        for (const event of evicted) {
            const key = traceKey(event.channel_handle, event.can_id, event.direction ?? "rx",
                event.is_extended, event.format, event.reassembled);
            const prior = startupEarlierFrames.get(key);
            if (prior) {
                event.startupCount = (prior.startupCount ?? 1) + 1;
                // A signal extremum may also keep the prior event in the startup stream.
                prior.startupCount = 0;
            }
            startupEarlierFrames.set(key, event);

            // Later frames of a multiplexed message can leave this signal inactive.
            // Keep its last active value and range even after those rows are evicted.
            if (event.dbc_message_id == null) continue;
            for (let i = 0; i < event.signals.length; i += 2) {
                const value = event.signals[i];
                if (value == null) continue;
                const signalKey = `${event.channel_handle}::${event.dbc_revision}::${event.dbc_message_id}::${i}`;
                const samples = startupSignalFrames.get(signalKey);
                if (samples) {
                    if (value < samples.min.signals[i]!) samples.min = event;
                    if (value > samples.max.signals[i]!) samples.max = event;
                    samples.latest = event;
                } else {
                    startupSignalFrames.set(signalKey, { min: event, max: event, latest: event });
                }
            }
        }
        events = previousFrames;
        if (events.length === 0) return;
    }

    // Signals touched in this batch; sidebar DOM is written once per signal per
    // batch (the maps below always hold the latest value) instead of per frame.
    const dirtySignals = new Set<string>();
    const traceEntries: TraceEntry[] = [];
    const captureChannels = appRunning ? channels : startupPreviousChannels ?? channels;

    for (const ev of events) {
        // The previous capture's last batch may already be in flight at reset.
        if (ev.sequence < firstCaptureFrameSequence) continue;
        const channel = captureChannels.get(ev.channel_handle);
        // A Socketcand open that finished on the backend just before Stop
        // can still be waiting for its DBC and capture attempt on the frontend.
        const opening = channel?.opening;
        if (!appRunning && !channel?.openedInCapture && !(opening?.stopping && opening.attempt === ev.open_attempt)) continue;
        // Clear also covers frames already received but waiting for their DBC.
        lastTraceSequence = Math.max(lastTraceSequence, ev.sequence);
        if (ev.open_attempt !== undefined) {
            const activeAttempt = channel?.openAttempt;
            const firstAttempt = channel?.firstOpenAttempt;
            // Events from an earlier connection can reach the webview during a
            // retry. They still belong to this capture and DBC.
            if (firstAttempt === undefined || activeAttempt === undefined ||
                ev.open_attempt < firstAttempt || ev.open_attempt > activeAttempt) {
                if (opening?.attempt === ev.open_attempt) opening.frames.push(ev);
                continue;
            }
        } else if (appRunning && opening && !channel?.open) {
            opening.frames.push(ev);
            continue;
        }
        const isError = ev.error != null;
        // Rust supplies the decoded DBC identity. Resolve it against the same
        // DBC here to get names and units for the interleaved signal values.
        const msg = isError ? null : dbcMessageFor(ev.channel_handle, ev.can_id, ev.is_extended, ev.dbc_message_id, ev.dbc_revision);
        const messageName = msg?.name ?? null;

        // Process decoded signals (interleaved [value, raw] pairs, index-aligned
        // with msg.signals) — update value maps and plot series regardless of
        // pause state (frozen charts display a snapshot, data keeps flowing).
        if (msg && ev.signals.length > 0) {
            const keys = sigKeysFor(ev.channel_handle, msg, ev.dbc_revision);
            const ms = ev.sample_timestamp_ms ?? ev.timestamp_ms;
            const fraction = ev.sample_timestamp_ms == null ? ev.timestamp_sub_ms_us : ev.sample_sub_ms_us;
            const x = ((ms - appStartTime) * 1000 + (fraction ?? 0)) / 1_000_000;
            const n = Math.min(keys.length, ev.signals.length >>> 1);
            for (let i = 0; i < n; i++) {
                const value = ev.signals[2 * i];
                const { plot: sigKey, trace: traceSigKey } = keys[i];
                if (ev.sequence > (signalLastSequences.get(traceSigKey) ?? -1)) {
                    const raw = ev.signals[2 * i + 1];
                    if (raw != null) {
                        signalLastSequences.set(traceSigKey, ev.sequence);
                        if (value == null) signalLastValues.delete(traceSigKey);
                        else signalLastValues.set(traceSigKey, value);
                        signalLastRaw.set(traceSigKey, raw);
                        if (keys[i].needsPayload) signalLastPayload.set(traceSigKey, ev.data);
                    } else if (msg.signals[i].mux || msg.signals[i].multiplexor) {
                        signalLastSequences.set(traceSigKey, ev.sequence);
                        signalLastValues.delete(traceSigKey);
                        signalLastRaw.delete(traceSigKey);
                        signalLastPayload.delete(traceSigKey);
                    }
                }
                // A null point breaks the line without contributing to extrema.
                if (value != null) updateSignalRange(traceSigKey, value);
                dirtySignals.add(traceSigKey);
                for (const pane of plotPanes) {
                    const series = pane.series.get(sigKey);
                    if (!series || series.dbcRevision !== ev.dbc_revision) continue;
                    if (!appendPlotPoint(series, ev.sequence, x, value)) continue;
                    series.lastValue = series.data[series.data.length - 1].y;
                    markPaneDirty(pane); // no-op while viewPaused; data accumulates in series
                }
                if (tracePlotSigKeys.has(traceSigKey)) pushTracePlotPoint(traceSigKey, ev.sequence, x, value);
            }
        }

        if (ev.sequence <= clearedTraceSequence) continue;

        traceEntries.push({
            sequence: ev.sequence,
            count: ev.startupCount,
            channelHandle: ev.channel_handle,
            canId: ev.can_id,
            isExtended: ev.is_extended,
            format: ev.format ?? "classical",
            brs: ev.brs ?? false,
            esi: ev.esi ?? false,
            dbcMessage: msg,
            dbcRevision: ev.dbc_revision,
            dlc: ev.dlc,
            data: ev.data,
            messageName,
            timestampMs: ev.timestamp_ms + (ev.timestamp_sub_ms_us ?? 0) / 1000,
            cycleTimeMs: ev.cycle_time_ms,
            direction: ev.direction ?? "rx",
            j1939: ev.j1939 ?? null,
            reassembled: ev.reassembled,
            error: ev.error ?? null,
            signals: ev.signals,
        });
    }

    // Sidebar: one DOM write per signal per batch, from the latest values.
    // Frozen while the view is paused — the maps keep tracking underneath and
    // resumeFromPause() brings the rows back up to date.
    if (!viewPaused && dirtySignals.size) {
        if (inspector.frame === false) inspector.refresh();
        refreshSidebarValues(dirtySignals);
    }

    if (pendingTraceClear) {
        for (const entry of traceEntries) pendingTraceClear.entries.push(entry);
    } else {
        applyTraceEntries(traceEntries);
    }
}

function applyTraceEntries(entries: TraceEntry[]) {
    const latestOverwrite = new Map<string, TraceEntry>();
    let updatedDelayedCount = false;
    const appendEntries: TraceEntry[] = [];
    for (const entry of entries) {
        if (entry.sequence < firstCaptureFrameSequence || entry.sequence <= clearedTraceSequence) continue;
        traceSeenChannels.add(entry.channelHandle);
        // Error frames have no real identifier.
        if (entry.error === null) {
            traceSeenCanIds.add(entry.canId);
            if (entry.messageName) traceSeenMsgNames.add(entry.messageName);
            else traceSeenNoMsg = true;
        }
        const { j1939 } = entry;
        if (j1939) {
            traceSeenPgns.add(j1939.pgn);
            traceSeenPrios.add(j1939.priority);
            traceSeenSas.add(j1939.sa);
            traceSeenDas.add(j1939.da);
        } else {
            traceSeenNoJ1939 = true;
        }

        // History reloads bypass this path. Count before filtering or coalescing.
        const key = traceKey(entry.channelHandle, entry.canId, entry.direction, entry.isExtended, entry.format, entry.reassembled);
        const count = (traceCounts.get(key) ?? 0) + (entry.count ?? 1);
        traceCounts.set(key, count);
        if (traceMode === "overwrite") {
            const updates = viewPaused ? tracePendingOverwrite : latestOverwrite;
            const row = traceRowEls.get(key);
            const displayed = Number(row?.dataset?.sequence ?? -1);
            const queued = updates.get(key);
            if (entry.sequence > Math.max(displayed, queued?.sequence ?? -1)) {
                entry.count = count;
                if (queued && !viewPaused && entry.data.length <= MAX_HIGHLIGHT_BYTES && preferences.highlightTraceChanges !== false) {
                    entry.changedBytes = queued.changedBytes;
                    for (let i = 0; i < entry.data.length; i++) {
                        if (entry.data[i] !== queued.data[i]) (entry.changedBytes ??= new Set()).add(i);
                    }
                }
                updates.set(key, entry);
            } else if (queued) {
                queued.count = count;
            } else if (row && !viewPaused) {
                // A delayed frame contributes to Count without replacing newer data.
                updateTraceCount(row, count);
                updatedDelayedCount = true;
            }
        } else if (traceEntryVisible(entry)) {
            appendEntries.push(entry);
        }
    }

    if (latestOverwrite.size > 0) {
        const tbody = viewElement("trace-tbody") as HTMLTableSectionElement;
        for (const [key, entry] of latestOverwrite) {
            const existing = traceRowEls.get(key);
            if (existing) {
                updateTraceRowEl(existing, entry);
            } else {
                const tr = buildTraceRow(entry);
                traceRowEls.set(key, tr);
                tbody.appendChild(tr);
            }
        }
    }

    if (appendEntries.length > 0) appendTraceEntries(appendEntries);

    // Keep the user's column sort applied as rows arrive and update in place
    // (no-op when no sort is active or the order is already correct).
    if (latestOverwrite.size > 0 || updatedDelayedCount) applyTraceSort();
    if (appendEntries.length === 0) updateTraceEmptyState();
}

let traceAppendRenderPending = false;

function traceEntryVisible(entry: TraceEntry): boolean {
    return traceRowVisible(entry.channelHandle, entry.canId, entry.data, entry.direction, entry.cycleTimeMs, entry.dlc, entry.messageName, entry.j1939, entry);
}

function traceEntrySortKey(entry: TraceEntry, col: Exclude<TraceSortCol, null>): TraceSortKey {
    switch (col) {
        case "ts": return entry.timestampMs;
        case "dir": return entry.direction;
        case "channel": return channelName(entry.channelHandle);
        case "canId": return entry.canId;
        case "count": return entry.count ?? 1;
        case "pgn": return entry.j1939?.pgn ?? -1;
        case "prio": return entry.j1939?.priority ?? -1;
        case "sa": return entry.j1939?.sa ?? -1;
        case "da": return entry.j1939?.da ?? -1;
        case "msg": return entry.messageName ?? "";
        case "format": return traceFormatLabel(entry)[0];
        case "udsType": return traceUdsFrameType(entry);
        case "dlc": return entry.dlc;
        case "data": return entry.data;
        case "cycle": return entry.cycleTimeMs ?? Infinity;
    }
}

// Find the frame or expanded details at a scroll offset, without walking
// the history on each scroll event.
function traceAppendIndexAt(offset: number): number {
    let low = 0;
    let high = traceAppendVisible.length;
    while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (traceAppendOffsets[mid + 1] <= offset) low = mid + 1;
        else high = mid;
    }
    return low;
}

function traceAppendDetailsHeight(values: (number | null)[]): number {
    let count = 0;
    for (let i = 1; i < values.length; i += 2) {
        if (values[i] != null) count++;
    }
    return TRACE_DETAILS_BASE_HEIGHT + TRACE_SIGNAL_HEIGHT * count;
}

function updateTraceAppendOffsets() {
    let offset = 0;
    traceAppendOffsets = [0];
    for (const entry of traceAppendVisible) {
        offset += preferences.comfortableTraceRows ? 32 : TRACE_FRAME_HEIGHT;
        if (traceAppendExpanded.has(entry)) {
            offset += traceAppendDetailsHeight(entry.signals);
        }
        traceAppendOffsets.push(offset);
    }
}

function queueAppendTraceRender() {
    if (!traceTabActive || traceAppendRaf !== null) return;
    traceAppendRaf = viewDocument("trace").defaultView!.requestAnimationFrame(() => {
        traceAppendRaf = null;
        if (traceMode !== "append" || !traceTabActive) return;
        if (traceAppendRenderPending) renderAppendTrace(true);
        else renderAppendTraceViewport();
    });
}

function renderAppendTrace(preserveScroll = false) {
    if (!traceTabActive) {
        traceAppendRenderPending = true;
        return;
    }
    traceAppendRenderPending = false;
    const container = viewElement("trace-container")!;
    const scrollTop = container.scrollTop;
    const anchorIndex = preserveScroll && scrollTop > 0 ? traceAppendIndexAt(scrollTop) : -1;
    const anchor = traceAppendVisible[anchorIndex];
    let anchorOffset = scrollTop - (traceAppendOffsets[anchorIndex] ?? 0);

    let entries = traceLocalBuffer.filter(traceEntryVisible);
    const col = traceSortCol;
    if (!col) {
        // A reply can reach Trace before the TX callback. Sort only the visible
        // copy so equal timestamps and history retention keep capture order.
        entries.sort((a, b) => b.timestampMs - a.timestampMs);
    } else if (col !== "arrival") {
        const direction = traceSortDir === "asc" ? 1 : -1;
        // Stable sort preserves capture order (newest first) for equal keys.
        entries = entries.map(entry => ({ entry, key: traceEntrySortKey(entry, col) }))
            .sort((a, b) => direction * compareSortKeys(a.key, b.key))
            .map(({ entry }) => entry);
    }
    let index = anchor ? entries.indexOf(anchor) : -1;
    if (anchor && index === -1) {
        // The frame at the top can age out while its neighbors in the sorted
        // view are retained. Continue from the next retained frame if possible.
        const indices = new Map(entries.map((entry, i) => [entry, i]));
        for (let i = anchorIndex + 1; i < traceAppendVisible.length && index === -1; i++) {
            index = indices.get(traceAppendVisible[i]) ?? -1;
        }
        for (let i = anchorIndex - 1; i >= 0 && index === -1; i--) {
            index = indices.get(traceAppendVisible[i]) ?? -1;
        }
        anchorOffset = 0;
    }
    if (traceAppendExpanded.size > 0) {
        const visible = new Set(entries);
        for (const entry of traceAppendExpanded.keys()) {
            if (!visible.has(entry)) traceAppendExpanded.delete(entry);
        }
    }
    traceAppendVisible = entries;
    updateTraceAppendOffsets();
    renderAppendTraceViewport(index >= 0 ? traceAppendOffsets[index] + anchorOffset : scrollTop);
    updateTraceEmptyState();
}

function renderAppendTraceViewport(requestedScrollTop?: number) {
    const container = viewElement("trace-container")!;
    const tbody = viewElement("trace-tbody") as HTMLTableSectionElement;
    const table = tbody.parentElement as HTMLTableElement;
    const viewportHeight = container.clientHeight;
    if (!viewportHeight) return;
    const bodyHeight = Math.max(0, viewportHeight - (table.tHead?.offsetHeight ?? 0));
    const total = traceAppendOffsets[traceAppendVisible.length];
    const currentScrollTop = container.scrollTop;
    const scrollTop = Math.max(0, Math.min(requestedScrollTop ?? currentScrollTop, total - bodyHeight));
    const start = traceAppendIndexAt(scrollTop - TRACE_OVERSCAN);
    const end = Math.min(traceAppendVisible.length, traceAppendIndexAt(scrollTop + bodyHeight + TRACE_OVERSCAN) + 1);
    // Keep overlapping rows mounted while scrolling and while new frames
    // arrive. Only rows crossing a viewport boundary need to be created again.
    const entries = traceAppendVisible.slice(start, end);
    const mounted = new Set(entries);
    container.classList.add("trace-windowed");
    for (const [entry, row] of traceAppendRows) {
        if (mounted.has(entry)) continue;
        const details = row.nextElementSibling as HTMLTableRowElement | null;
        if (details?.dataset.expand) collapseTraceRow(row, details);
        if (tipTarget && row.contains(tipTarget)) hideTooltip();
        row.remove();
        traceAppendRows.delete(entry);
    }

    let next = tbody.firstElementChild;
    for (const [i, entry] of entries.entries()) {
        const row = traceAppendRows.get(entry) ?? buildTraceRow(entry);
        traceAppendRows.set(entry, row);
        const index = String(start + i);
        if (row.dataset.traceIndex !== index) {
            row.dataset.traceIndex = index;
            row.classList.toggle("trace-even", (start + i) % 2 !== 0);
        }
        const sibling = row.nextElementSibling as HTMLTableRowElement | null;
        const details = sibling?.dataset.expand ? sibling : null;
        if (row !== next) {
            tbody.insertBefore(row, next);
            if (details) tbody.insertBefore(details, next);
        }
        const ranges = traceAppendExpanded.get(entry);
        if (ranges) expandTraceRow(row, ranges);
        else if (details) collapseTraceRow(row, details);
        next = row.nextElementSibling;
        if ((next as HTMLTableRowElement | null)?.dataset.expand) next = next!.nextElementSibling;
    }

    updateTraceSpacer("trace-spacer-before", traceAppendOffsets[start]);
    updateTraceSpacer("trace-spacer-after", total - traceAppendOffsets[end]);
    if (currentScrollTop !== scrollTop) container.scrollTop = scrollTop;
}

function updateTraceSpacer(id: string, height: number) {
    const cell = viewElement(id) as HTMLTableCellElement;
    const value = height + "px";
    if (cell.style.height !== value) cell.style.height = value;
}

function resetAppendTraceViewport() {
    traceAppendVisible = [];
    traceAppendOffsets = [0];
    traceAppendExpanded.clear();
    traceAppendRows.clear();
    const container = viewElement("trace-container")!;
    if (container.classList.contains("trace-windowed")) {
        container.classList.remove("trace-windowed");
        updateTraceSpacer("trace-spacer-before", 0);
        updateTraceSpacer("trace-spacer-after", 0);
        container.scrollTop = 0;
    }
}

function appendTraceEntries(entries: TraceEntry[]) {
    const buffer = viewPaused ? tracePendingAppend : traceLocalBuffer;
    const delayed = entries.some((entry, i) => entry.sequence <= (i === 0
        ? buffer[0]?.sequence ?? -1
        : entries[i - 1].sequence));
    if (delayed) {
        // A history snapshot can contain some of the batched frames still in flight.
        const seen = new Set(buffer.map(entry => entry.sequence));
        entries = entries.filter(entry => {
            if (seen.has(entry.sequence)) return false;
            seen.add(entry.sequence);
            return true;
        });
        if (entries.length === 0) return;
    }
    const newestFirst = entries.slice().reverse();
    const merged = newestFirst.concat(buffer);
    if (delayed) merged.sort((a, b) => b.sequence - a.sequence);
    if (viewPaused) {
        tracePendingAppend = merged.slice(0, traceMaxRows);
        return;
    }
    traceLocalBuffer = merged;
    trimTraceRows();
    traceAppendRenderPending = true;
    queueAppendTraceRender();
}

// Rebuild the interleaved [value, raw] layout from get_frames' named signals.
// The backend stores only the signals active in each frame, so for multiplexed
// messages the list can be a subset of the DBC's — align by name against the
// message's signal order and fill the gaps with null pairs, mirroring the
// live-event layout.
function interleaveFrameSignals(f: FrameInfo, msg = dbcMessageFor(f.channel_handle, f.can_id, f.is_extended, f.dbc_message_id, f.dbc_revision)): (number | null)[] {
    if (!msg || (msg.signals.length === f.signals.length && msg.signals.every((sig, i) => sig.name === f.signals[i].name))) {
        return f.signals.flatMap(s => [s.value, s.raw]);
    }
    const byName = new Map(f.signals.map(s => [s.name, s]));
    return msg.signals.flatMap(sig => {
        const d = byName.get(sig.name);
        return d ? [d.value, d.raw] : [null, null];
    });
}

function trimTraceRows() {
    traceLocalBuffer.splice(traceMaxRows);
}

let traceLoadGeneration = 0;
let traceHistorySearchGeneration: number | null = null;
let lastTraceSequence = 0;
let clearedTraceSequence = 0;
let pendingTraceClear: { entries: TraceEntry[]; repeat: boolean } | null = null;

async function clearCapturedTrace() {
    clearedTraceSequence = Math.max(clearedTraceSequence, lastTraceSequence);
    clearTraceSourceFrames();
    if (pendingTraceClear) {
        // The previous request may already have cleared an older boundary.
        // Send the newest request after it completes to keep backend clears ordered.
        pendingTraceClear.repeat = true;
        pendingTraceClear.entries.length = 0;
        return;
    }
    clearTrace();
    const clear = { entries: [] as TraceEntry[], repeat: false };
    pendingTraceClear = clear;
    const captureId = traceCaptureId;
    do {
        clear.repeat = false;
        try {
            const lastCapturedSequence = await invoke<number>("clear_trace_timing", { captureId });
            if (pendingTraceClear !== clear) return;
            clearedTraceSequence = Math.max(clearedTraceSequence, lastCapturedSequence);
        } catch (error) {
            log("debug", `Could not read the Trace clear boundary: ${error}`);
        }
        if (pendingTraceClear !== clear) return;
    } while (clear.repeat);
    pendingTraceClear = null;
    clear.entries.sort((a, b) => a.sequence - b.sequence);
    applyTraceEntries(clear.entries);
}

function traceHistoryFilter() {
    const active = (key: string) => !traceDisabledFilters.has(key);
    const selection = <T,>(key: string, values: Set<T> | null) => active(key) && values !== null ? [...values] : undefined;
    const data = traceFilterData.flatMap((value, index) =>
        value !== null && active(`data-${index}`) ? [[index, value]] : []);
    const filter = {
        channels: selection("channel", traceFilterChannels),
        can_ids: selection("canId", traceFilterCanIds),
        can_id_mask: active("canIdMask") ? traceFilterCanIdMask ?? undefined : undefined,
        msg_names: selection("msg", traceFilterMsgNames),
        dir: selection("dir", traceFilterDir),
        formats: selection("format", traceFilterFormats),
        uds: active("udsType") && traceFilterUdsTypes !== null ? udsHistoryFilter(traceFilterUdsTypes) : undefined,
        pgns: selection("pgn", traceFilterPgns),
        prios: selection("prio", traceFilterPrios),
        sas: selection("sa", traceFilterSas),
        das: selection("da", traceFilterDas),
        broadcast: active("broadcast") ? traceFilterBroadcast ?? undefined : undefined,
        dlc_min: active("dlc-min") ? traceFilterDlcMin ?? undefined : undefined,
        dlc_max: active("dlc-max") ? traceFilterDlcMax ?? undefined : undefined,
        cycle_min: active("cycle-min") ? traceFilterCycleMin ?? undefined : undefined,
        cycle_max: active("cycle-max") ? traceFilterCycleMax ?? undefined : undefined,
        data: data.length > 0 ? data : undefined,
    };
    return Object.values(filter).some(value => value !== undefined) ? filter : null;
}

async function searchTraceHistory(filter: NonNullable<ReturnType<typeof traceHistoryFilter>>, generation: number) {
    const firstSequence = Math.max(firstCaptureFrameSequence, clearedTraceSequence + 1);
    let beforeSequence = startupFirstFrameSequence;
    const history: FrameInfo[] = [];
    traceHistorySearchGeneration = generation;
    updateTraceEmptyState();
    try {
        while (history.length < traceMaxRows) {
            const page = await invoke<{
                frames: FrameInfo[];
                latest_sequence: number | null;
                next_before_sequence: number | null;
            }>("trace_history_page", { query: {
                first_sequence: firstSequence,
                before_sequence: beforeSequence,
                limit: traceMaxRows - history.length,
                filter,
            } });
            if (generation !== traceLoadGeneration || viewPaused) return [];
            lastTraceSequence = Math.max(lastTraceSequence, page.latest_sequence ?? 0);
            history.push(...page.frames);
            beforeSequence = page.next_before_sequence;
            if (beforeSequence === null || (traceLocalBuffer.length >= traceMaxRows
                && traceLocalBuffer[traceLocalBuffer.length - 1].sequence >= beforeSequence)) break;
        }
        return history;
    } finally {
        if (traceHistorySearchGeneration === generation) {
            traceHistorySearchGeneration = null;
            updateTraceEmptyState();
        }
    }
}

async function loadTraceFrames() {
    if (pendingTraceClear) return false;
    const generation = ++traceLoadGeneration;
    traceHistorySearchGeneration = null;
    const filter = traceHistoryFilter();
    const history = filter
        ? await searchTraceHistory(filter, generation)
        : await invoke<FrameInfo[]>("get_frames", { handle: null, limit: traceMaxRows });
    // A clear or newer load supersedes this response, including project switches.
    if (generation !== traceLoadGeneration || viewPaused) return false;
    // Keep the stopped capture visible until the pending startup commits.
    const frames = history.filter(frame => frame.sequence >= firstCaptureFrameSequence
        && frame.sequence > clearedTraceSequence
        && (startupFirstFrameSequence === null || frame.sequence < startupFirstFrameSequence));
    // The backend can capture frames before the channel-open response installs
    // their DBC. Wait for those opens before creating rows from the snapshot.
    const pendingDbcs = new Set<Promise<void>>();
    for (const frame of frames) {
        lastTraceSequence = Math.max(lastTraceSequence, frame.sequence);
        if (frame.dbc_revision === undefined) continue;
        const channel = channels.get(frame.channel_handle);
        if (channel?.opening && channel.dbc?.revision !== frame.dbc_revision && !channel.captureDbcs?.has(frame.dbc_revision)) {
            pendingDbcs.add(channel.opening.finished);
        }
    }
    if (pendingDbcs.size > 0) {
        await Promise.all(pendingDbcs);
        if (generation !== traceLoadGeneration || viewPaused) return false;
    }
    // The backend retains frames by time and the view retains them by row count.
    // Keep both sources, including events that arrived while the request was pending.
    const entriesBySequence = new Map(traceLocalBuffer.map(entry => [entry.sequence, entry]));
    for (const f of frames) {
        if (entriesBySequence.has(f.sequence)) continue;
        if (f.message_name) traceSeenMsgNames.add(f.message_name);
        traceSeenChannels.add(f.channel_handle);
        // Error rows have no real identifier — keep id 0 out of the filter menu.
        if (f.error == null) {
            traceSeenCanIds.add(f.can_id);
            if (!f.message_name) traceSeenNoMsg = true;
        }
        if (f.j1939) {
            traceSeenPgns.add(f.j1939.pgn);
            traceSeenPrios.add(f.j1939.priority);
            traceSeenSas.add(f.j1939.sa);
            traceSeenDas.add(f.j1939.da);
        } else {
            traceSeenNoJ1939 = true;
        }
        const msg = dbcMessageFor(f.channel_handle, f.can_id, f.is_extended, f.dbc_message_id, f.dbc_revision);
        const entry: TraceEntry = {
            sequence: f.sequence,
            channelHandle: f.channel_handle,
            canId: f.can_id,
            isExtended: f.is_extended,
            format: f.format ?? "classical",
            brs: f.brs ?? false,
            esi: f.esi ?? false,
            dbcMessage: msg,
            dbcRevision: f.dbc_revision,
            dlc: f.dlc,
            data: f.data,
            messageName: f.message_name,
            timestampMs: f.timestamp_ms + (f.timestamp_sub_ms_us ?? 0) / 1000,
            cycleTimeMs: f.cycle_time_ms,
            direction: f.direction,
            j1939: f.j1939 ?? null,
            reassembled: f.reassembled,
            error: f.error ?? null,
            // get_frames returns named signals; flatten to the interleaved
            // [value, raw] layout used everywhere else (same DBC order).
            signals: interleaveFrameSignals(f, msg),
        };
        if (traceEntryVisible(entry)) entriesBySequence.set(f.sequence, entry);
    }
    const entries = [...entriesBySequence.values()].sort((a, b) => b.sequence - a.sequence).slice(0, traceMaxRows);
    if (entries.length === traceLocalBuffer.length && entries.every((entry, index) => entry === traceLocalBuffer[index])) return false;
    traceLocalBuffer = entries;
    return true;
}

async function refreshAppendTrace() {
    // The local buffer also holds the frozen rows while paused.
    if (traceAppendRenderPending && traceTabActive) renderAppendTrace(true);
    if (viewPaused) return;
    const loaded = await loadTraceFrames().catch(e => {
        log("debug", `Could not refresh Trace history: ${e}`);
        return false;
    });
    if (loaded || (traceAppendRenderPending && !viewPaused)) renderAppendTrace(true);
}

function clearTrace(keepCounts = false) {
    if (inspector.frame) inspector.close(false);
    if (!keepCounts) {
        traceCounts.clear();
        statistics.resetTiming();
        pendingTraceClear = null;
    }
    ++traceLoadGeneration;
    traceHistorySearchGeneration = null;
    traceAppendRenderPending = false;
    const tbody = viewElement("trace-tbody") as HTMLTableSectionElement;
    if (tipTarget && tbody.contains(tipTarget)) hideTooltip();
    destroyAllTracePlots();
    tbody.innerHTML = "";
    resetAppendTraceViewport();
    traceRowEls.clear();
    tracePendingOverwrite.clear();
    traceSeenChannels.clear();
    traceSeenCanIds.clear();
    traceSeenMsgNames.clear();
    traceSeenNoMsg = false;
    traceSeenPgns.clear();
    traceSeenPrios.clear();
    traceSeenSas.clear();
    traceSeenDas.clear();
    traceSeenNoJ1939 = false;
    traceLocalBuffer = [];
    tracePendingAppend = [];
    updateTraceEmptyState();
}

function refreshTraceFormat() {
    const tbody = viewElement("trace-tbody") as HTMLTableSectionElement;
    for (const tr of Array.from(tbody.rows)) {
        const bytes: number[] = JSON.parse((tr as HTMLTableRowElement).dataset.bytes ?? "[]");
        const dc = (tr as HTMLTableRowElement).querySelector<HTMLTableCellElement>('[data-col="data"]');
        if (dc) updateTraceDataCell(dc, bytes);
    }
}

type TraceFilterCriterion = { column: string; key: string; text: string; clear: () => void };

function traceFilterCriteria(): TraceFilterCriterion[] {
    const criteria: TraceFilterCriterion[] = [];
    const addSet = <T,>(key: string, label: string, values: Set<T> | null, format: (v: T) => string, clear: () => void) => {
        if (values !== null) criteria.push({ column: key, key, text: `${label}: ${values.size ? [...values].map(format).join(", ") : "None"}`, clear });
    };
    addSet("channel", "Channel", traceFilterChannels, channelName, () => { traceFilterChannels = null; });
    addSet("canId", "CAN ID", traceFilterCanIds, id => fmtId(id, id > 0x7FF), () => { traceFilterCanIds = null; });
    if (traceFilterCanIdMask) {
        const [id, mask] = traceFilterCanIdMask;
        const extended = Math.max(id, mask) > 0x7FF;
        criteria.push({ column: "canId", key: "canIdMask", text: `ID ${fmtId(id, extended)} / mask ${fmtId(mask, extended)}`,
            clear: () => { traceFilterCanIdMask = null; } });
    }
    addSet("msg", "Message", traceFilterMsgNames, name => name || "(no message)", () => { traceFilterMsgNames = null; });
    addSet("dir", "Direction", traceFilterDir, dir => dir.toUpperCase(), () => { traceFilterDir = null; });
    addSet("format", "Format", traceFilterFormats, traceFormatName, () => { traceFilterFormats = null; });
    addSet("udsType", "UDS frame type", traceFilterUdsTypes, type => type || "No frame type", () => { traceFilterUdsTypes = null; });
    const j1939 = (format: (v: number) => string) => (v: number) => v === -1 ? "(non-J1939)" : format(v);
    addSet("pgn", "PGN", traceFilterPgns, j1939(fmtPgn), () => { traceFilterPgns = null; });
    addSet("prio", "Priority", traceFilterPrios, j1939(String), () => { traceFilterPrios = null; });
    addSet("sa", "Source", traceFilterSas, j1939(fmtJ1939Addr), () => { traceFilterSas = null; });
    addSet("da", "Destination", traceFilterDas, j1939(v => v === 255 ? "All (FFh)" : fmtJ1939Addr(v)), () => { traceFilterDas = null; });
    if (traceFilterBroadcast !== null) criteria.push({ column: "pgn", key: "broadcast", text: `PGN type: ${traceFilterBroadcast ? "Broadcast" : "Destination-specific"}`, clear: () => { traceFilterBroadcast = null; } });
    for (const [column, key, label, value, clear] of [
        ["dlc", "dlc-min", "Bytes ≥", traceFilterDlcMin, () => { traceFilterDlcMin = null; }],
        ["dlc", "dlc-max", "Bytes ≤", traceFilterDlcMax, () => { traceFilterDlcMax = null; }],
        ["cycle", "cycle-min", "Cycle (ms) ≥", traceFilterCycleMin, () => { traceFilterCycleMin = null; }],
        ["cycle", "cycle-max", "Cycle (ms) ≤", traceFilterCycleMax, () => { traceFilterCycleMax = null; }],
    ] as const) {
        if (value !== null) criteria.push({ column, key, text: `${label} ${value}`, clear });
    }
    traceFilterData.forEach((value, i) => {
        if (value !== null) criteria.push({ column: "data", key: `data-${i}`, text: `Data byte ${i + 1}: 0x${value.toString(16).toUpperCase().padStart(2, "0")}`, clear: () => { traceFilterData[i] = null; } });
    });
    return criteria;
}

function renderTraceFilterSummary(criteria: TraceFilterCriterion[]) {
    const summary = viewElement("trace-filter-summary");
    if (!summary) return;
    summary.hidden = criteria.length === 0;
    const list = viewElement("trace-filter-criteria")!;
    list.replaceChildren();
    const doc = list.ownerDocument;
    for (const [index, criterion] of criteria.entries()) {
        const enabled = !traceDisabledFilters.has(criterion.key);
        const chip = doc.createElement("div");
        chip.className = "trace-filter-chip";
        chip.classList.toggle("trace-filter-chip-off", !enabled);
        chip.dataset.criterion = criterion.key;

        const toggle = doc.createElement("button");
        toggle.type = "button";
        toggle.className = "trace-filter-chip-toggle";
        toggle.textContent = criterion.text;
        toggle.setAttribute("aria-pressed", String(enabled));
        toggle.title = `${criterion.text}\n${enabled ? "Turn off this filter" : "Turn on this filter"}`;
        toggle.addEventListener("click", () => {
            if (enabled) traceDisabledFilters.add(criterion.key);
            else traceDisabledFilters.delete(criterion.key);
            applyTraceFilter({ save: false, preserveScroll: true });
            list.querySelectorAll<HTMLButtonElement>(".trace-filter-chip-toggle")[index]?.focus();
        });

        const remove = doc.createElement("button");
        remove.type = "button";
        remove.className = "trace-filter-chip-remove";
        remove.textContent = "×";
        remove.setAttribute("aria-label", `Remove ${criterion.text}`);
        remove.title = "Remove this filter";
        remove.addEventListener("click", () => {
            ctxMenu?.remove(); ctxMenu = null;
            criterion.clear();
            applyTraceFilter();
            const remaining = list.querySelectorAll<HTMLButtonElement>(".trace-filter-chip-toggle");
            (remaining[Math.min(index, remaining.length - 1)] ?? viewQuery<HTMLButtonElement>(".trace-filter-button"))?.focus();
        });
        chip.append(toggle, remove);
        list.appendChild(chip);
    }
}

function setAllTraceFiltersEnabled(enabled: boolean) {
    const disabledBefore = traceDisabledFilters.size;
    if (enabled) {
        traceDisabledFilters.clear();
    } else {
        for (const { key } of traceFilterCriteria()) traceDisabledFilters.add(key);
    }
    if (traceDisabledFilters.size !== disabledBefore) applyTraceFilter({ save: false, preserveScroll: true });
}

function clearAllFilters() {
    traceDisabledFilters.clear();
    const restoreFocus = viewElement("trace-filter-summary")?.contains(viewDocument("trace").activeElement);
    traceFilterChannels = null;
    traceFilterCanIds = null;
    traceFilterCanIdMask = null;
    traceMaskDraft = null;
    traceFilterMsgNames = null;
    traceFilterDir = null;
    traceFilterFormats = null;
    traceFilterUdsTypes = null;
    traceFilterPgns = null;
    traceFilterPrios = null;
    traceFilterSas = null;
    traceFilterDas = null;
    traceFilterBroadcast = null;
    traceFilterDlcMin = null;
    traceFilterDlcMax = null;
    traceFilterCycleMin = null;
    traceFilterCycleMax = null;
    traceFilterData.fill(null);
    applyTraceFilter();
    if (restoreFocus) viewQuery<HTMLButtonElement>(".trace-filter-button")?.focus();
}

function updateSortIndicators() {
    for (const def of TRACE_COL_DEFS) {
        const th = viewQuery<HTMLElement>(`#trace-table thead th[data-col="${def.key}"]`);
        if (!th) continue;
        const node = th.childNodes[0];
        if (node) node.textContent = def.label + (traceSortCol === def.key ? (traceSortDir === "asc" ? " ▲" : " ▼") : "");
    }
}

function calcColDropTarget(clientX: number, dragKey: string): string | null {
    const ths = viewElements<HTMLTableCellElement>("#trace-table thead th");
    for (const th of ths) {
        if (th.dataset.col === dragKey) continue;
        const rect = th.getBoundingClientRect();
        if (clientX < rect.left + rect.width / 2) return th.dataset.col ?? null;
    }
    return null;
}

function updateColDropIndicator(before: string | null) {
    if (!colDropIndicator) {
        colDropIndicator = document.createElement("div");
        colDropIndicator.id = "col-drop-indicator";
    }
    viewDocument("trace").body.appendChild(colDropIndicator);
    const ths = viewElements<HTMLTableCellElement>("#trace-table thead th");
    let x: number;
    if (before === null) {
        const last = ths[ths.length - 1];
        x = last ? last.getBoundingClientRect().right : 0;
    } else {
        const th = ths.find(t => t.dataset.col === before);
        x = th ? th.getBoundingClientRect().left : 0;
    }
    const trRect = viewQuery("#trace-table thead tr")!.getBoundingClientRect();
    colDropIndicator.style.left = `${x}px`;
    colDropIndicator.style.top = `${trRect.top}px`;
    colDropIndicator.style.height = `${trRect.height}px`;
    colDropIndicator.style.display = "block";
}

function hideColDropIndicator() {
    if (colDropIndicator) colDropIndicator.style.display = "none";
}

// The one column rendered WITHOUT a width. The table is `table-layout: fixed;
// width: 100%`: when every column has a specified width and the sum doesn't
// match the table width, the browser rescales all columns proportionally —
// specified and rendered widths then disagree, which makes resize drags jump
// and overshoot the mouse. Keeping exactly one width-less column absorbs the
// slack so every other column renders at exactly its specified width.
//
// It must be the RIGHTMOST visible column: a drag on any handle left of the
// absorber is compensated by the absorber, so all edges left of it track the
// mouse 1:1. A column right of the absorber would instead have its left edge
// shift while the dragged right edge stays put.
function traceAbsorberCol(visible: string[]): string {
    return visible[visible.length - 1] ?? "";
}

// Reserve room for the complete uppercase label, sort arrow, filter icon and
// resize handle. Apply this to restored widths too, including older projects.
function traceColumnMinWidth(key: string): number {
    const label = TRACE_COL_DEFS.find(d => d.key === key)!.label;
    return label.length * 7 + (key === "ts" ? 26 : 38);
}

function traceColumnWidth(key: string): number {
    const def = TRACE_COL_DEFS.find(d => d.key === key)!;
    const width = narrowTrace ? def.narrowWidth ?? def.defaultWidth : def.defaultWidth;
    return Math.max(traceColumnMinWidth(key), traceColWidths[key] ?? width);
}

function updateTraceTableMinWidth() {
    // Keep the flexible last column readable when the viewport is narrow;
    // the existing trace container supplies horizontal scrolling.
    const width = visibleTraceCols().reduce((sum, key) => sum + traceColumnWidth(key), 0);
    (viewElement("trace-table") as HTMLTableElement).style.minWidth = `${width}px`;
}

function rebuildTraceColumns() {
    const visible = visibleTraceCols();
    const absorber = traceAbsorberCol(visible);
    viewElement("trace-uds-source")!.classList.toggle("show-uds-type", visible.includes("udsType"));

    const colgroup = viewQuery("#trace-table colgroup")!;
    colgroup.innerHTML = visible.map(k => {
        if (k === absorber) return `<col>`;
        const w = traceColumnWidth(k);
        return w ? `<col style="width:${w}px">` : `<col>`;
    }).join("");

    updateTraceTableMinWidth();

    const headerRow = viewQuery("#trace-table thead tr")!;
    headerRow.innerHTML = visible.map(k => {
        const def = TRACE_COL_DEFS.find(d => d.key === k)!;
        return `<th data-col="${k}">${def.label}</th>`;
    }).join("");
    traceHeaderEls = Array.from(headerRow.children) as HTMLTableCellElement[];
    for (const id of ["trace-spacer-before", "trace-spacer-after"]) {
        (viewElement(id) as HTMLTableCellElement).colSpan = visible.length;
    }

    const tbody = viewElement("trace-tbody") as HTMLTableSectionElement;
    for (const tr of Array.from(tbody.rows)) {
        const row = tr as HTMLTableRowElement;
        if (row.dataset.expand) { row.cells[0].colSpan = visible.length; continue; }
        const entry = entryFromRow(row);
        row.innerHTML = visible.map(k => buildTraceCellHtml(k, entry)).join("");
        if (row.classList.contains("trace-row-expanded")) row.querySelector(".trace-disclosure")?.setAttribute("aria-expanded", "true");
    }

    setupTraceHeaders();
}

function setupTraceHeaders() {
    const ths = traceHeaderEls;
    const traceCols = viewElements<HTMLElement>("#trace-table colgroup col");
    const absorber = traceAbsorberCol(visibleTraceCols());

    ths.forEach((th, i) => {
        const key = th.dataset.col ?? "";

        // Resize handle. The absorber column gets none: its width is whatever
        // the fixed columns leave over, so it cannot be sized directly.
        if (key !== absorber) {
            const handle = document.createElement("span");
            handle.className = "col-resizer";
            handle.addEventListener("click", (e) => e.stopPropagation());
            handle.addEventListener("mousedown", (e) => {
                const doc = th.ownerDocument;
                e.preventDefault(); e.stopPropagation();
                cancelTraceColumnDrag?.();
                // Freeze every fixed column at its currently rendered width
                // before the drag. If any specified width disagrees with the
                // rendered one (widths restored from a project saved at another
                // window size, or an over-full table), the first width write
                // would rescale the whole layout at once: the table jumps and
                // the drag no longer tracks the mouse 1:1.
                ths.forEach((h, j) => {
                    const k = h.dataset.col ?? "";
                    if (k === absorber || !traceCols[j]) return;
                    const wj = h.offsetWidth;
                    traceCols[j].style.width = `${wj}px`;
                    traceColWidths[k] = wj;
                });
                const startX = e.clientX, startW = th.offsetWidth;
                handle.classList.add("active");
                doc.body.classList.add("col-resizing");
                const onMove = (ev: MouseEvent) => {
                    const w = Math.max(traceColumnMinWidth(key), startW + ev.clientX - startX);
                    if (traceCols[i]) traceCols[i].style.width = `${w}px`;
                    traceColWidths[key] = w;
                    updateTraceTableMinWidth();
                };
                const onUp = () => {
                    handle.classList.remove("active"); doc.body.classList.remove("col-resizing");
                    doc.removeEventListener("mousemove", onMove);
                    doc.removeEventListener("mouseup", onUp);
                    cancelTraceColumnDrag = undefined;
                };
                cancelTraceColumnDrag = onUp;
                doc.addEventListener("mousemove", onMove);
                doc.addEventListener("mouseup", onUp);
            });
            th.appendChild(handle);
        }

        th.title = traceHeaderTooltip(key);
        th.addEventListener("click", () => {
            if (traceSortCol !== key) {
                traceSortCol = key as TraceSortCol;
                traceSortDir = "asc";
            } else if (traceSortDir === "asc") {
                traceSortDir = "desc";
            } else {
                traceSortCol = "arrival";
            }
            updateSortIndicators();
            if (traceMode === "append") renderAppendTrace();
            // Latest per ID updates rows in place. The map retains first-seen order.
            else if (traceSortCol === "arrival") moveTraceRows(traceRowEls.values());
            else applyTraceSort();
        });

        // Drag to reorder
        th.addEventListener("mousedown", (e) => {
            const doc = th.ownerDocument;
            if ((e.target as HTMLElement).closest(".col-resizer")) return;
            cancelTraceColumnDrag?.();
            const startX = e.clientX;
            let ghost: HTMLDivElement | undefined;
            let dropBefore: string | null | undefined;
            const onMove = (ev: MouseEvent) => {
                if (!ghost && Math.abs(ev.clientX - startX) >= 5) {
                    ghost = doc.createElement("div");
                    ghost.className = "col-drag-ghost";
                    ghost.textContent = TRACE_COL_DEFS.find(d => d.key === key)?.label ?? key;
                    doc.body.appendChild(ghost);
                    doc.body.classList.add("col-resizing");
                }
                if (!ghost) return;
                ghost.style.left = `${ev.clientX + 12}px`;
                ghost.style.top = `${ev.clientY - 8}px`;
                const before = calcColDropTarget(ev.clientX, key);
                if (before !== dropBefore) { dropBefore = before; updateColDropIndicator(before); }
            };
            const cleanup = () => {
                doc.removeEventListener("mousemove", onMove);
                doc.removeEventListener("mouseup", onUp);
                ghost?.remove();
                hideColDropIndicator();
                doc.body.classList.remove("col-resizing");
                cancelTraceColumnDrag = undefined;
            };
            const onUp = () => {
                cleanup();
                if (dropBefore === undefined) return;
                traceColOrder = traceColOrder.filter(k => k !== key);
                const idx = dropBefore === null ? traceColOrder.length : traceColOrder.indexOf(dropBefore);
                traceColOrder.splice(idx >= 0 ? idx : traceColOrder.length, 0, key);
                rebuildTraceColumns();
                scheduleAutoSave("trace column reordered");
            };
            cancelTraceColumnDrag = cleanup;
            doc.addEventListener("mousemove", onMove);
            doc.addEventListener("mouseup", onUp);
        });

        const onFilterOpen = (open: (e: { clientX: number; clientY: number; preventDefault(): void }) => void) => {
            const label = TRACE_COL_DEFS.find(d => d.key === key)!.label;
            const button = document.createElement("button");
            button.type = "button";
            button.className = "trace-filter-button";
            button.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3h12L9 9v4l-2-1V9z"/></svg>';
            button.setAttribute("aria-haspopup", "dialog");
            button.addEventListener("mousedown", e => e.stopPropagation());
            let ownedMenu: HTMLElement | null = null;
            const show = (x: number, y: number) => {
                open({ clientX: x, clientY: y, preventDefault() {} });
                const menu = ctxMenu;
                if (!menu) return;
                ownedMenu = menu;
                menu.setAttribute("role", "dialog");
                menu.setAttribute("aria-label", `${label} filter`);
                // A Clear action may remove the dialog while its button has focus.
                menu.addEventListener("click", () => {
                    if (!menu.isConnected && ctxMenu === null) button.focus();
                });
                menu.addEventListener("keydown", e => {
                    if (e.key === "Escape") {
                        e.stopPropagation();
                        menu.remove(); ctxMenu = null; button.focus();
                    }
                });
                menu.querySelector<HTMLElement>("input, select, button")?.focus();
            };
            button.addEventListener("click", e => {
                e.stopPropagation();
                if (ownedMenu && ctxMenu === ownedMenu) {
                    ownedMenu.remove();
                    ctxMenu = null;
                    button.focus();
                    return;
                }
                const rect = button.getBoundingClientRect();
                show(rect.left, rect.bottom);
            });
            th.addEventListener("contextmenu", e => {
                e.preventDefault(); show(e.clientX, e.clientY);
            });
            th.classList.add("th-filterable");
            th.appendChild(button);
        };

        // Both the visible button and context menu open the same filter.
        if (key === "msg") {
            onFilterOpen((e) => {
                e.preventDefault();
                const items = [...traceSeenMsgNames].sort().map(n => ({ label: n, key: n }));
                if (traceSeenNoMsg) items.push({ label: "(no message)", key: "" });
                showFilterMenu(e.clientX, e.clientY, items, traceFilterMsgNames, (active) => {
                    traceFilterMsgNames = active; applyTraceFilter();
                });
            });
        } else if (key === "channel") {
            onFilterOpen((e) => {
                e.preventDefault();
                const items = [...traceSeenChannels].sort((a, b) => a - b).map(h => ({ label: channelName(h), key: String(h) }));
                showFilterMenu(e.clientX, e.clientY, items,
                    traceFilterChannels !== null ? new Set([...traceFilterChannels].map(String)) : null,
                    (active) => {
                        traceFilterChannels = active !== null ? new Set([...active].map(Number)) : null;
                        applyTraceFilter();
                    });
            });
        } else if (key === "canId") {
            onFilterOpen((e) => {
                e.preventDefault();
                const items = [...traceSeenCanIds].sort((a, b) => a - b).map(id => ({ label: fmtId(id, id > 0x7FF), key: String(id) }));
                showFilterMenu(e.clientX, e.clientY, items,
                    traceFilterCanIds !== null ? new Set([...traceFilterCanIds].map(String)) : null,
                    (active) => {
                        traceFilterCanIds = active !== null ? new Set([...active].map(Number)) : null;
                        applyTraceFilter();
                    }, canIdMaskForm());
            });
        } else if (key === "pgn") {
            onFilterOpen((e) => {
                e.preventDefault();
                const items = [...traceSeenPgns].sort((a, b) => a - b)
                    .map(p => ({ label: `${fmtPgn(p)}${j1939IsBroadcast(p) ? "" : " (dest.)"}`, key: String(p) }));
                if (traceSeenNoJ1939) items.push({ label: "(non-J1939)", key: "-1" });
                // Broadcast / destination-specific selector shown above the PGN list.
                const bRow = document.createElement("div");
                bRow.className = "data-fmt-row";
                for (const [value, label] of [[null, "Any"], [true, "Broadcast"], [false, "Dest."]] as const) {
                    const btn = document.createElement("button");
                    btn.textContent = label;
                    btn.className = "btn btn-sm data-fmt-btn" + (traceFilterBroadcast === value ? " active" : "");
                    btn.addEventListener("click", () => {
                        traceFilterBroadcast = value;
                        bRow.querySelectorAll<HTMLButtonElement>(".data-fmt-btn").forEach(b => b.classList.remove("active"));
                        btn.classList.add("active");
                        applyTraceFilter();
                    });
                    bRow.appendChild(btn);
                }
                showFilterMenu(e.clientX, e.clientY, items,
                    traceFilterPgns !== null ? new Set([...traceFilterPgns].map(String)) : null,
                    (active) => {
                        traceFilterPgns = active !== null ? new Set([...active].map(Number)) : null;
                        applyTraceFilter();
                    }, bRow);
            });
        } else if (key === "prio" || key === "sa" || key === "da") {
            // Shared seen-value filter for the remaining J1939 columns.
            const cfg = {
                prio: {
                    seen: traceSeenPrios, fmt: (v: number) => String(v),
                    get: () => traceFilterPrios, set: (v: Set<number> | null) => { traceFilterPrios = v; },
                },
                sa: {
                    seen: traceSeenSas, fmt: fmtJ1939Addr,
                    get: () => traceFilterSas, set: (v: Set<number> | null) => { traceFilterSas = v; },
                },
                da: {
                    seen: traceSeenDas, fmt: (v: number) => v === 0xFF ? "All (FFh)" : fmtJ1939Addr(v),
                    get: () => traceFilterDas, set: (v: Set<number> | null) => { traceFilterDas = v; },
                },
            }[key];
            onFilterOpen((e) => {
                e.preventDefault();
                const items = [...cfg.seen].sort((a, b) => a - b).map(v => ({ label: cfg.fmt(v), key: String(v) }));
                if (traceSeenNoJ1939) items.push({ label: "(non-J1939)", key: "-1" });
                const current = cfg.get();
                showFilterMenu(e.clientX, e.clientY, items,
                    current !== null ? new Set([...current].map(String)) : null,
                    (active) => {
                        cfg.set(active !== null ? new Set([...active].map(Number)) : null);
                        applyTraceFilter();
                    });
            });
        } else if (key === "data") {
            onFilterOpen((e) => {
                e.preventDefault();
                if (ctxMenu) ctxMenu.remove();
                const menu = document.createElement("div");
                menu.className = "ctx-menu data-filter-menu";
                menu.addEventListener("click", ev => ev.stopPropagation());
                const fmtRow = document.createElement("div");
                fmtRow.className = "data-fmt-row";
                for (const [value, label] of [["hex", "Hex"], ["dec", "Dec"], ["ascii", "ASCII"]] as const) {
                    const btn = document.createElement("button");
                    btn.textContent = label;
                    btn.className = "btn btn-sm data-fmt-btn" + (traceDataFormat === value ? " active" : "");
                    btn.addEventListener("click", () => {
                        traceDataFormat = value;
                        fmtRow.querySelectorAll<HTMLButtonElement>(".data-fmt-btn").forEach(b => b.classList.remove("active"));
                        btn.classList.add("active"); refreshTraceFormat();
                        scheduleAutoSave("trace data format changed");
                    });
                    fmtRow.appendChild(btn);
                }
                menu.appendChild(fmtRow);
                menu.appendChild(tracePreferenceCheckbox("Highlight changed bytes",
                    "Highlight changed bytes in Latest per ID for one second.", preferences.highlightTraceChanges !== false,
                    checked => {
                        preferences.highlightTraceChanges = checked;
                        refreshTraceFormat();
                    }));
                const sep = document.createElement("div"); sep.className = "data-filter-sep"; menu.appendChild(sep);

                // Start with eight filter positions and allow up to 64 for
                // CAN FD and long J1939 transport messages.
                const countRow = document.createElement("div"); countRow.className = "range-filter-row";
                const countLbl = document.createElement("span"); countLbl.className = "range-filter-lbl"; countLbl.textContent = "Bytes:";
                const countInp = document.createElement("input");
                countInp.type = "number"; countInp.min = "1"; countInp.max = String(MAX_DATA_FILTER_BYTES);
                countInp.className = "control range-filter-inp";
                countInp.setAttribute("aria-label", "Bytes to check");
                countInp.value = String(traceFilterData.length);
                countRow.append(countLbl, countInp);
                menu.appendChild(countRow);

                const inputs: HTMLInputElement[] = [];
                const grid = document.createElement("div"); grid.className = "data-filter-grid";
                grid.style.maxHeight = "40vh"; grid.style.overflowY = "auto";
                const buildGrid = () => {
                    grid.innerHTML = "";
                    inputs.length = 0;
                    for (let idx = 0; idx < traceFilterData.length; idx++) {
                        const cell = document.createElement("div"); cell.className = "data-filter-cell";
                        const lbl = document.createElement("span"); lbl.className = "data-filter-lbl"; lbl.textContent = String(idx + 1);
                        const inp = document.createElement("input");
                        inp.type = "text"; inp.className = "control data-filter-inp"; inp.placeholder = "—"; inp.maxLength = 4;
                        inp.setAttribute("aria-label", `Data byte ${idx + 1}`);
                        const cur = traceFilterData[idx];
                        if (cur !== null) inp.value = `0x${cur.toString(16).toUpperCase().padStart(2, "0")}`;
                        inp.addEventListener("input", () => {
                            const val = parseByte(inp.value);
                            traceFilterData[idx] = val;
                            inp.classList.toggle("data-filter-invalid", inp.value.trim() !== "" && val === null);
                            applyTraceFilter();
                        });
                        cell.append(lbl, inp); grid.appendChild(cell); inputs.push(inp);
                    }
                };
                buildGrid();
                countInp.addEventListener("change", () => {
                    const n = Math.max(1, Math.min(MAX_DATA_FILTER_BYTES, parseInt(countInp.value) || 8));
                    countInp.value = String(n);
                    if (n === traceFilterData.length) return;
                    // Values at surviving positions are kept; truncated positions
                    // lose their filter.
                    traceFilterData = Array.from({ length: n }, (_, i) => traceFilterData[i] ?? null);
                    buildGrid();
                    positionTraceMenu(menu, e.clientX, e.clientY);
                    applyTraceFilter();
                    scheduleAutoSave("trace data filter length changed");
                });
                menu.appendChild(grid);
                const hint = document.createElement("div"); hint.className = "data-filter-hint";
                hint.textContent = "Hex (0x10 or FF), decimal (255), empty = any"; menu.appendChild(hint);
                const clearBtn = document.createElement("button");
                clearBtn.textContent = "Clear all"; clearBtn.className = "btn btn-sm filter-ctrl-btn";
                clearBtn.style.marginTop = "6px"; clearBtn.style.width = "100%";
                clearBtn.addEventListener("click", () => {
                    traceFilterData.fill(null);
                    inputs.forEach(inp => { inp.value = ""; inp.classList.remove("data-filter-invalid"); });
                    applyTraceFilter();
                });
                menu.appendChild(clearBtn);
                viewDocument("trace").body.appendChild(menu); ctxMenu = menu;
                positionTraceMenu(menu, e.clientX, e.clientY);
            });
        } else if (key === "dir") {
            onFilterOpen((e) => {
                e.preventDefault();
                showFilterMenu(e.clientX, e.clientY,
                    [{ label: "RX", key: "rx" }, { label: "TX", key: "tx" }, { label: "ERR", key: "err" }],
                    traceFilterDir, (active) => { traceFilterDir = active; applyTraceFilter(); });
            });
        } else if (key === "format") {
            onFilterOpen((e) => {
                e.preventDefault();
                const items = ["Classical CAN", "FD", "FD · BRS", "FD · ESI", "FD · BRS · ESI", "J1939 TP", "ISO-TP", "Error"]
                    .map(key => ({ label: traceFormatName(key), key }));
                showFilterMenu(e.clientX, e.clientY, items, traceFilterFormats, (active) => {
                    traceFilterFormats = active; applyTraceFilter();
                });
            });
        } else if (key === "udsType") {
            onFilterOpen(e => {
                const row = document.createElement("label");
                row.className = "filter-controls uds-type-scope";
                row.textContent = "Show types for";
                const scope = document.createElement("select");
                scope.className = "control";
                scope.title = "With All frames selected, unrelated CAN data can look like an ISO-TP header.";
                scope.add(new Option("UDS targets only", "targets"));
                scope.add(new Option("All frames", "all"));
                scope.value = udsAllFrames ? "all" : "targets";
                scope.addEventListener("change", () => {
                    setUdsAllFrames(scope.value === "all");
                    refreshTraceUdsTypes();
                    scheduleAutoSave("UDS frame type scope changed");
                });
                row.appendChild(scope);
                const items = udsFrameTypes.map(label => ({ label, key: label }));
                items.push({ label: "No frame type", key: "" });
                showFilterMenu(e.clientX, e.clientY, items, traceFilterUdsTypes, active => {
                    traceFilterUdsTypes = active;
                    applyTraceFilter();
                }, row);
            });
        } else if (key === "dlc") {
            onFilterOpen((e) => {
                e.preventDefault();
                showRangeFilterMenu(e.clientX, e.clientY, "dlc", traceFilterDlcMin, traceFilterDlcMax, (mn, mx) => {
                    traceFilterDlcMin = mn; traceFilterDlcMax = mx; applyTraceFilter();
                });
            });
        } else if (key === "cycle") {
            onFilterOpen((e) => {
                e.preventDefault();
                showRangeFilterMenu(e.clientX, e.clientY, "cycle", traceFilterCycleMin, traceFilterCycleMax, (mn, mx) => {
                    traceFilterCycleMin = mn; traceFilterCycleMax = mx; applyTraceFilter();
                });
            });
        }
    });

    updateSortIndicators();
    syncFilteredHeaders();
}

// ── Inline trace plots ────────────────────────────────────────────────────────
// Clicking a signal row inside a trace row expansion opens a live plot of that
// signal in a fixed-height row inserted directly under it. Each signal of a
// message can have its own plot open at the same time; clicking the signal
// again closes it. The charts scroll continuously (requestAnimationFrame),
// like the panes in the plot tab.

interface TracePlot extends PlotSamples {
    chart: Chart;
    sigKey: string;
    dirty?: boolean;
    /// Highlighted signal row the plot sits under.
    sigRow: HTMLTableRowElement;
}

// Keyed by the plot's own <tr> inside the expansion's signal table.
const tracePlots = new Map<HTMLTableRowElement, TracePlot>();
let tracePlotPause: { range: { min: number; max: number }; lastSequence: number } | null = null;
// Membership test used in the hot per-frame decode loop.
let tracePlotSigKeys = new Set<string>();
let tracePlotRaf: number | null = null;

function rebuildTracePlotKeys() {
    tracePlotSigKeys = new Set([...tracePlots.values()].map(tp => tp.sigKey));
}

function pushTracePlotPoint(sigKey: string, sequence: number, x: number, value: number | null) {
    for (const tp of tracePlots.values()) {
        if (tp.sigKey === sigKey && appendPlotPoint(tp, sequence, x, value)) tp.dirty = true;
    }
}

function destroyTracePlot(plotTr: HTMLTableRowElement) {
    const tp = tracePlots.get(plotTr);
    if (!tp) return;
    tp.chart.destroy();
    tp.sigRow.classList.remove("te-plotted");
    tp.sigRow.querySelector(".trace-chart")?.setAttribute("aria-pressed", "false");
    tracePlots.delete(plotTr);
    plotTr.remove();
    rebuildTracePlotKeys();
}

function destroyAllTracePlots() {
    for (const tp of tracePlots.values()) tp.chart.destroy();
    tracePlots.clear();
    rebuildTracePlotKeys();
}

// Continuous scroll loop for the inline plots, mirroring the plot tab: advance
// the x window by wall time every animation frame and redraw. Also
// garbage-collects plots whose row left the DOM through a path without an
// explicit destroy (row eviction, bulk table rebuilds).
function tracePlotTick() {
    if (tracePlots.size === 0) {
        tracePlotRaf = null;
        return;
    }
    const now = plotWindowEnd();
    const cutoffX = now - windowSizeSec;
    let removed = false;
    for (const [plotTr, tp] of tracePlots) {
        if (!plotTr.isConnected) {
            tp.chart.destroy();
            tracePlots.delete(plotTr);
            removed = true;
            continue;
        }
        if (viewPaused || !traceTabActive || (!appRunning && !tp.dirty)) continue;
        const xs = (tp.chart.options.scales as any)["x"];
        xs.min = Math.max(0, cutoffX);
        xs.max = Math.max(windowSizeSec, now);
        tp.chart.update("none");
        tp.dirty = false;
    }
    if (removed) rebuildTracePlotKeys();
    tracePlotRaf = viewDocument("trace").defaultView!.requestAnimationFrame(tracePlotTick);
}

function startTracePlotLoop() {
    if (tracePlotRaf === null) tracePlotRaf = viewDocument("trace").defaultView!.requestAnimationFrame(tracePlotTick);
}

async function toggleTracePlot(sigRow: HTMLTableRowElement, handle: number, msgId: number, sig: DbcSignal, dbcRevision?: number) {
    // A plot row directly under the signal row means it's open: toggle off.
    const next = sigRow.nextElementSibling as HTMLTableRowElement | null;
    if (next?.dataset.sigplot) {
        destroyTracePlot(next);
        return;
    }

    // Inline plots only work in overwrite mode, where the signal row is a
    // stable slot that keeps receiving updates. In append mode each row is a
    // historical snapshot that scrolls away, so there is nothing to plot onto.
    if (traceMode !== "overwrite") {
        log("warn", "Inline plots require Latest per ID mode.");
        return;
    }

    // Full-width, fixed-height plot row under the clicked signal. The signal
    // table spans the whole expansion width (filler column), so the plot cell
    // simply fills the row.
    const plotTr = document.createElement("tr");
    plotTr.dataset.sigplot = "1";
    const td = document.createElement("td");
    td.colSpan = sigRow.cells.length;
    td.className = "te-plot-cell";
    const container = document.createElement("div");
    container.className = "te-plot";
    const canvas = document.createElement("canvas");
    container.appendChild(canvas);
    td.appendChild(container);
    plotTr.appendChild(td);
    sigRow.after(plotTr);

    const sigKey = plotKey(handle, msgId, sig.name, dbcRevision);
    const data: PlotPoint[] = [];
    const openingPause = viewPaused ? tracePlotPause : null;
    const range = openingPause?.range ?? plotWindowRange();
    const xStyle = plotScaleStyle();
    const chart = new Chart(canvas, {
        type: "line",
        data: {
            datasets: [{
                label: sig.name,
                data: openingPause ? [] : data,
                ...plotDatasetColors(0),
                backgroundColor: "transparent",
                borderWidth: 1.5,
                // Every sample is marked and the line steps between them — the
                // inline plot never interpolates.
                pointRadius: 3,
                tension: 0,
                stepped: "before",
            }],
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            animation: false,
            scales: {
                x: {
                    ...xStyle,
                    type: "linear",
                    ...range,
                    ticks: { ...xStyle.ticks, maxTicksLimit: 6, callback: (v: any) => `${Math.round(Number(v))}s` },
                },
                y: plotScaleStyle(),
            },
            plugins: {
                legend: { display: false },
                tooltip: { enabled: false },
            },
        },
    } as any);

    sigRow.classList.add("te-plotted");
    sigRow.querySelector(".trace-chart")?.setAttribute("aria-pressed", "true");
    const tp: TracePlot = { chart, sigKey, data, sigRow };
    tracePlots.set(plotTr, tp);
    rebuildTracePlotKeys();
    startTracePlotLoop();

    // Merge buffered history with any live points received during the request.
    try {
        const captureStart = appStartTime;
        const firstSequence = firstCaptureFrameSequence;
        const history = await invoke<SignalSample[]>(
            "get_signal_history", { handle, messageId: msgId, signalName: sig.name, sinceMs: 0, dbcRevision },
        );
        if (tracePlots.get(plotTr) !== tp || captureStart !== appStartTime || firstSequence !== firstCaptureFrameSequence) return;
        mergePlotHistory(tp, history, captureStart, firstSequence);
        const dataset = tp.chart.data.datasets[0] as ChartDataset<"line", PlotPoint[]>;
        if (viewPaused) {
            if (!tracePlotPause) return;
            // A pause during the request may already have frozen live samples.
            // Backfill only the history that belongs to that snapshot.
            const frozen = { data: dataset.data as PlotPoint[] };
            mergePlotHistory(frozen, history, captureStart, firstSequence, tracePlotPause.lastSequence);
            dataset.data = frozen.data;
        } else {
            dataset.data = tp.data;
        }
        tp.chart.update("none");
    } catch {
        // History is best-effort; the plot still fills from live frames.
    }
}

function traceSignalRanges(handle: number, msg: DbcMessage, dbcRevision?: number): TraceSignalRange[] {
    const snapshot = viewPaused ? sidebarSnapshot : null;
    const min = snapshot?.min ?? signalMinValues;
    const max = snapshot?.max ?? signalMaxValues;
    return msg.signals.map(sig => {
        // J1939 senders share the range for the decoded DBC message.
        const key = plotKey(handle, msg.key ?? msg.id, sig.name, dbcRevision);
        return [min.get(key), max.get(key)];
    });
}

// Build and insert the signal-detail expansion under a trace row. No-op when
// the row has no DBC match or is already expanded.
function expandTraceRow(tr: HTMLTableRowElement, savedRanges?: TraceSignalRange[]) {
    if (!tr.classList.contains("dbc-match") || tr.classList.contains("trace-row-expanded")) return;

    const decoded = traceRowDecoded.get(tr);
    const msg = decoded?.dbcMessage;
    if (!msg) return;
    const vals = decoded.signals;
    const trHandle = parseInt(tr.dataset.channelHandle ?? "0");

    const expandTr = document.createElement("tr");
    expandTr.dataset.expand = "1";
    // Keep the mounted row as tall as its reserved space when zoom rounds borders.
    if (savedRanges) expandTr.style.height = `${traceAppendDetailsHeight(vals)}px`;
    const td = document.createElement("td");
    td.colSpan = visibleTraceCols().length;
    td.className = "trace-expand-cell";

    const hasEnums = msg.signals.some((s: DbcSignal) => (s.enum_values ?? []).length > 0);
    // The trailing filler column absorbs the leftover width so the table (and
    // with it row backgrounds and inline plot rows) spans the whole expansion.
    let html = '<table class="trace-expand-table"><thead><tr>'
        + '<th>Signal</th><th>Value</th><th>Min</th><th>Max</th><th>Unit</th>'
        + (hasEnums ? '<th>Name</th>' : '')
        + '<th class="te-fill"></th>'
        + '</tr></thead><tbody>';
    const ranges = savedRanges ?? traceSignalRanges(trHandle, msg, decoded.dbcRevision);
    for (let i = 0; i < msg.signals.length; i++) {
        const sig = msg.signals[i];
        const active = vals[2 * i + 1] != null;
        const raw = active ? rawReading(sig, vals[2 * i + 1], decoded.data) : undefined;
        const [mn, mx] = ranges[i];
        const fmt = (v: number | undefined) => v !== undefined ? formatSigValue(v, "") : "—";
        const rawTip = (v: number | undefined) => v !== undefined ? ` data-tip="Raw: ${physToRaw(sig, v)}"` : "";
        const name = escapeHtml(sig.name);
        html += `<tr data-sig="${name}"${active ? "" : " hidden"}>
        <td class="te-name">${traceMode === "overwrite" ? `<button type="button" class="trace-chart" aria-pressed="false"
          title="Show or hide inline plot" aria-label="Plot ${name} inline">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 2v12h12M4 10l3-4 3 2 4-6"/></svg></button>` : ""}${name}${inspectButton(sig.name)}</td>
        <td class="te-val"${raw ? ` data-tip="Raw: ${raw}"` : ""}>${fmt(vals[2 * i] ?? undefined)}</td>
        <td class="te-min"${rawTip(mn)}>${fmt(mn)}</td>
        <td class="te-max"${rawTip(mx)}>${fmt(mx)}</td>
        <td class="te-unit">${escapeHtml(sig.unit || "—")}</td>`
            + (hasEnums ? `<td class="te-enum">${raw ? escapeHtml(enumLabelForRaw(sig, raw) || "—") : "—"}</td>` : "")
            + '<td class="te-fill"></td>'
            + `</tr>`;
    }
    html += '</tbody></table>';
    td.innerHTML = html;
    expandTr.appendChild(td);
    tr.after(expandTr);
    tr.classList.add("trace-row-expanded");
    tr.querySelector(".trace-disclosure")?.setAttribute("aria-expanded", "true");
}

function collapseTraceRow(tr: HTMLTableRowElement, expandTr: HTMLTableRowElement) {
    // Destroy any inline signal plots living inside this expansion.
    for (const plotTr of [...tracePlots.keys()]) {
        if (expandTr.contains(plotTr)) destroyTracePlot(plotTr);
    }
    if (tipTarget && expandTr.contains(tipTarget)) hideTooltip();
    expandTr.remove();
    tr.classList.remove("trace-row-expanded");
    tr.querySelector(".trace-disclosure")?.setAttribute("aria-expanded", "false");
}

function traceSignalForRow(sigRow: HTMLTableRowElement) {
    const expandTr = sigRow.closest<HTMLTableRowElement>("tr[data-expand]");
    const frame = expandTr?.previousElementSibling as HTMLTableRowElement | null | undefined;
    const decoded = frame ? traceRowDecoded.get(frame) : undefined;
    const msg = decoded?.dbcMessage;
    const sig = msg?.signals.find(s => s.name === sigRow.dataset.sig);
    if (!frame || !decoded || !msg || !sig) return null;
    return { handle: Number(frame.dataset.channelHandle), messageId: msg.key ?? msg.id, msg, values: decoded.signals,
        data: decoded.data, traceIndex: Number(frame.dataset.traceIndex), sig, dbcRevision: decoded.dbcRevision };
}

function setupAppendTraceViewport() {
    const container = viewElement("trace-container")!;
    const updateViewport = () => {
        if (traceMode === "append") queueAppendTraceRender();
    };
    container.addEventListener("scroll", updateViewport, { passive: true });
    new ResizeObserver(([entry]) => {
        const width = entry.contentRect.width;
        if (width && narrowTrace !== (width < 1060)) {
            narrowTrace = width < 1060;
            // Adjust only default widths. Keep drag sizes, rows and open plots intact.
            const keys = visibleTraceCols();
            viewElements<HTMLElement>("#trace-table colgroup col").forEach((col, i) => {
                if (i < keys.length - 1) col.style.width = traceColumnWidth(keys[i]) + "px";
            });
            updateTraceTableMinWidth();
        }
        updateViewport();
    }).observe(container);
}

let cleanupTraceFrameHover: (() => void) | undefined;
let refreshHoveredUdsTip: ((cell: HTMLTableCellElement, entry: TraceFrameIdentity) => void) | undefined;

function setupTraceFrameHover(tbody: HTMLElement) {
    cleanupTraceFrameHover?.();
    const listeners = new AbortController();
    let hoveredRow: HTMLTableRowElement | null = null;
    let hoveredCell: HTMLTableCellElement | null = null;
    let lastX: number | undefined;
    let lastY: number | undefined;
    // Decode details only under the pointer. Latest per ID can change the
    // sequence number or length without changing the displayed frame type.
    refreshHoveredUdsTip = (cell, entry) => {
        if (cell !== hoveredCell || lastX === undefined || lastY === undefined) return;
        if (cell.textContent === "—" || cell.parentElement?.style.display === "none") {
            delete cell.dataset.tip;
            if (tipTarget === cell) hideTooltip();
            return;
        }
        const tip = udsFrameTooltip(entry.format, entry.data);
        if (tipTarget === cell && cell.dataset.tip === tip) return;
        cell.dataset.tip = tip;
        showTooltip(cell);
        positionTooltip(lastX, lastY);
    };
    const setHoveredRow = (row: HTMLTableRowElement | null) => {
        if (row === hoveredRow) return;
        if (tipTarget && hoveredRow?.contains(tipTarget)) hideTooltip();
        hoveredRow?.classList.remove("trace-row-hovered");
        hoveredRow = row;
        hoveredCell = null;
        row?.classList.add("trace-row-hovered");
    };

    // Layout can dispatch mouse events as rows pass a stationary pointer.
    // Track movement outside the table too, so returning to the same cell
    // counts as movement even when the pointer lands at its old coordinates.
    tbody.ownerDocument.addEventListener("mousemove", e => {
        if (e.clientX === lastX && e.clientY === lastY) return;
        lastX = e.clientX;
        lastY = e.clientY;
        const target = e.target as HTMLElement;
        const row = tbody.contains(target) ? target.closest<HTMLTableRowElement>(TRACE_FRAME_ROW_SELECTOR) : null;
        setHoveredRow(row);
        if (!row) return;

        const cell = target.closest<HTMLTableCellElement>("td[data-col]");
        if (cell?.dataset.col === "udsType") {
            if (cell !== hoveredCell) {
                hoveredCell = cell;
                refreshHoveredUdsTip?.(cell, entryFromRow(row));
            }
            return;
        }
        if (cell && !cell.title && cell !== hoveredCell && (cell.dataset.tip === undefined || cell.dataset.clipTip !== undefined)) {
            // Keep static tips for things like CAN format.
            if (cell.scrollWidth > cell.clientWidth) {
                const payload = cell.dataset.col === "data" && row.dataset.reassembled === "isotp" ? traceRowDecoded.get(row)?.data : undefined;
                cell.dataset.tip = payload ? traceIsoTpPreview(payload) : cell.textContent ?? "";
                cell.dataset.clipTip = "1";
            } else {
                delete cell.dataset.tip;
                delete cell.dataset.clipTip;
            }
        }
        hoveredCell = cell;
        const tip = target.closest<HTMLElement>("[data-tip]");
        if (tip && tip !== tipTarget) showTooltip(tip);
        if (!tip && tipTarget && row.contains(tipTarget)) hideTooltip();
    }, { capture: true, signal: listeners.signal });
    tbody.ownerDocument.documentElement.addEventListener("mouseleave", () => {
        lastX = lastY = undefined;
        setHoveredRow(null);
    }, { signal: listeners.signal });
    tbody.addEventListener("mouseout", e => {
        if (!hoveredRow?.contains(e.relatedTarget as Node | null)) setHoveredRow(null);
    }, { signal: listeners.signal });
    cleanupTraceFrameHover = () => {
        listeners.abort();
        refreshHoveredUdsTip = undefined;
        setHoveredRow(null);
    };
}

function setAllAppendDetails(expanded: boolean) {
    if (traceAppendRenderPending) renderAppendTrace(true);
    const scrollTop = viewElement("trace-container")!.scrollTop;
    const anchor = traceAppendIndexAt(scrollTop);
    const offsetInFrame = scrollTop - traceAppendOffsets[anchor];
    if (expanded) {
        // Snapshot offscreen and visible frames together. Frames sharing a
        // decoded message and capture context can reuse the same ranges.
        const rangesByMessage = new Map<DbcMessage, Map<string, TraceSignalRange[]>>();
        for (const entry of traceAppendVisible) {
            const { dbcMessage, dbcRevision, channelHandle } = entry;
            if (!dbcMessage || !entry.messageName || traceAppendExpanded.has(entry)) continue;
            let byContext = rangesByMessage.get(dbcMessage);
            if (!byContext) {
                byContext = new Map();
                rangesByMessage.set(dbcMessage, byContext);
            }
            const context = `${channelHandle}:${dbcRevision ?? ""}`;
            let ranges = byContext.get(context);
            if (!ranges) {
                ranges = traceSignalRanges(channelHandle, dbcMessage, dbcRevision);
                byContext.set(context, ranges);
            }
            traceAppendExpanded.set(entry, ranges);
        }
    } else {
        traceAppendExpanded.clear();
    }
    updateTraceAppendOffsets();
    const anchorHeight = (traceAppendOffsets[anchor + 1] ?? Infinity) - traceAppendOffsets[anchor];
    renderAppendTraceViewport(traceAppendOffsets[anchor] + Math.min(offsetInFrame, anchorHeight - 1));
}

let statistics: ReturnType<typeof setupStatistics>;

function setupTrace() {
    rebuildTraceColumns();
    updateTraceEmptyState();
    setupAppendTraceViewport();
    setupTraceFrameHover(viewElement("trace-tbody")!);

    viewElement("btn-clear-trace")!.addEventListener("click", () => clearCapturedTrace());

    // Expand/collapse every decoded frame in the filtered trace.
    viewElement("btn-trace-expand-all")!.addEventListener("click", () => {
        if (traceMode === "append") { setAllAppendDetails(true); return; }
        const tbody = viewElement("trace-tbody") as HTMLTableSectionElement;
        for (const tr of Array.from(tbody.rows) as HTMLTableRowElement[]) {
            if (tr.dataset.expand || tr.style.display === "none") continue;
            expandTraceRow(tr);
        }
    });
    viewElement("btn-trace-collapse-all")!.addEventListener("click", () => {
        if (traceMode === "append") { setAllAppendDetails(false); return; }
        const tbody = viewElement("trace-tbody") as HTMLTableSectionElement;
        for (const tr of Array.from(tbody.querySelectorAll<HTMLTableRowElement>("tr[data-expand]"))) {
            const parent = tr.previousElementSibling as HTMLTableRowElement | null;
            if (parent) collapseTraceRow(parent, tr);
            else { destroyTracePlot(tr); tr.remove(); }
        }
    });
    viewElement("btn-enable-trace-filters")!.addEventListener("click", () => setAllTraceFiltersEnabled(true));
    viewElement("btn-disable-trace-filters")!.addEventListener("click", () => setAllTraceFiltersEnabled(false));
    viewElement("btn-clear-filters")!.addEventListener("click", () => {
        clearAllFilters();
        scheduleAutoSave("trace filters cleared");
    });

    // ── Columns visibility button ─────────────────────────────────────────────
    const columnsButton = viewElement("btn-trace-cols")!;
    columnsButton.addEventListener("click", (e) => {
        e.stopPropagation();
        if (ctxMenu) {
            const wasOpen = ctxMenu.classList.contains("columns-menu");
            ctxMenu.remove();
            ctxMenu = null;
            if (wasOpen) return;
        }
        const rect = columnsButton.getBoundingClientRect();
        const menu = document.createElement("div");
        menu.className = "ctx-menu columns-menu";
        menu.setAttribute("role", "dialog");
        menu.setAttribute("aria-label", "Trace columns");
        menu.addEventListener("click", ev => ev.stopPropagation());
        menu.addEventListener("keydown", ev => {
            if (ev.key !== "Escape") return;
            ev.stopPropagation();
            menu.remove();
            ctxMenu = null;
            columnsButton.focus();
        });
        const showJ1939 = anyJ1939Channel();
        for (const def of TRACE_COL_DEFS) {
            if (!showJ1939 && J1939_COL_KEYS.has(def.key)) continue;
            if (def.key === "count" && traceMode !== "overwrite") continue;
            const item = document.createElement("label");
            item.className = "ctx-col-item";
            item.title = traceHeaderTooltip(def.key);
            const cb = document.createElement("input");
            cb.type = "checkbox";
            cb.checked = !traceColHidden.has(def.key);
            cb.addEventListener("change", () => {
                if (cb.checked) traceColHidden.delete(def.key);
                else traceColHidden.add(def.key);
                rebuildTraceColumns();
                scheduleAutoSave("trace column visibility toggled");
            });
            item.append(cb, " ", def.label);
            menu.appendChild(item);
        }
        const sep = document.createElement("div");
        sep.style.cssText = "border-top:1px solid var(--border);margin:4px 0";
        menu.appendChild(sep);
        menu.appendChild(tracePreferenceCheckbox("Comfortable rows", "Increase the spacing between trace rows.",
            !!preferences.comfortableTraceRows, checked => {
                preferences.comfortableTraceRows = checked;
                viewElement("trace-container")!.classList.toggle("comfortable", checked);
                if (traceMode === "append") renderAppendTrace(true);
            }));
        const resetBtn = document.createElement("button");
        resetBtn.textContent = "Reset columns";
        resetBtn.className = "btn btn-sm filter-ctrl-btn";
        resetBtn.style.cssText = "width:100%;margin:0";
        resetBtn.addEventListener("click", () => {
            traceColOrder = TRACE_COL_DEFS.map(d => d.key);
            traceColHidden = new Set(DEFAULT_HIDDEN_TRACE_COLS);
            traceColWidths = {};
            rebuildTraceColumns();
            scheduleAutoSave("trace columns reset");
            ctxMenu?.remove(); ctxMenu = null;
            columnsButton.focus();
        });
        menu.appendChild(resetBtn);
        ctxMenu = menu;
        viewDocument("trace").body.appendChild(menu);
        positionTraceMenu(menu, rect.left, rect.bottom + 4);
        if (e.detail === 0) menu.querySelector<HTMLInputElement>('input[type="checkbox"]')?.focus();
    });

    // ── Trace row expansion ───────────────────────────────────────────────────
    viewElement("trace-tbody")!.addEventListener("click", (e) => {
        const target = e.target as HTMLElement;

        // Click on a signal row inside an expansion: toggle its inline plot.
        const sigRow = target.closest<HTMLTableRowElement>(".trace-expand-table tbody tr");
        if (sigRow) {
            const signal = traceSignalForRow(sigRow);
            const button = target.closest<HTMLElement>(".dbc-inspect");
            if (button && signal) {
                const { handle, msg, values, sig, dbcRevision } = signal;
                const ranges = traceAppendExpanded.get(traceAppendVisible[signal.traceIndex]) ?? traceSignalRanges(handle, msg, dbcRevision);
                inspector.open({
                    message: msg, handle, frame: true,
                    metadata: traceMetadata.get(msg),
                    read: i => ({ value: values[2 * i], raw: values[2 * i + 1], data: signal.data, min: ranges[i][0], max: ranges[i][1] }),
                }, button, sig);
                return;
            }
            if (traceMode === "overwrite" && signal) toggleTracePlot(sigRow, signal.handle, signal.messageId, signal.sig, signal.dbcRevision);
            return;
        }

        const tr = target.closest("tr") as HTMLTableRowElement | null;
        if (!tr || tr.dataset.expand || !tr.classList.contains("dbc-match")) return;

        if (traceMode === "append") {
            const entry = traceAppendVisible[Number(tr.dataset.traceIndex)];
            if (!entry?.dbcMessage) return;
            if (!traceAppendExpanded.delete(entry)) {
                traceAppendExpanded.set(entry, traceSignalRanges(entry.channelHandle, entry.dbcMessage, entry.dbcRevision));
            }
            updateTraceAppendOffsets();
            renderAppendTraceViewport();
            return;
        }

        const next = tr.nextElementSibling as HTMLTableRowElement | null;
        if (next?.dataset.expand) {
            collapseTraceRow(tr, next);
            return;
        }
        expandTraceRow(tr);
    });

    viewElement("trace-tbody")!.addEventListener("contextmenu", (e) => {
        const target = e.target as HTMLElement;
        const sigRow = target.closest<HTMLTableRowElement>(".trace-expand-table tbody tr");
        if (!sigRow) return;
        const signal = traceSignalForRow(sigRow);
        if (!signal) return;
        e.preventDefault();
        showContextMenu(e.clientX, e.clientY, [
            { label: "Add to Plot", action: () => addSignalToNewPlotFromTrace(signal.handle, signal.sig, signal.dbcRevision) },
        ], viewDocument("trace"));
    });

    viewElement("btn-trace-latest")!.addEventListener("click", () => setTraceMode("overwrite"));
    viewElement("btn-trace-all")!.addEventListener("click", () => setTraceMode("append"));
    updateTraceModeControls();

    viewElement("input-trace-max")!.addEventListener("change", (e) => {
        const input = e.target as HTMLInputElement;
        const min = Number(input.min);
        const max = Number(input.max);
        const previousLimit = traceMaxRows;
        traceMaxRows = Math.max(min, Math.min(max, Math.trunc(input.valueAsNumber) || min));
        input.value = String(traceMaxRows);
        trimTraceRows();
        if (traceMode === "append") {
            if (traceMaxRows < previousLimit) renderAppendTrace(true);
            if (traceMaxRows > previousLimit) void refreshAppendTrace();
        }
        scheduleAutoSave("trace max rows changed");
    });
}

// ── Global pause ─────────────────────────────────────────────────────────────

function updatePauseViewBtn() {
    statistics.setPaused(viewPaused);
    const status = document.getElementById("capture-status")!;
    status.textContent = appRunning ? "Capturing" : "Stopped";
    status.classList.toggle("live", appRunning);
    document.getElementById("pause-status")!.hidden = !viewPaused;
    const btn = document.getElementById("btn-pause-view") as HTMLButtonElement;
    btn.textContent = viewPaused ? "Resume view" : "Pause view";
    btn.classList.toggle("running", viewPaused);
    // Pausing only makes sense while capture is live.
    btn.disabled = !appRunning;
    btn.title = !appRunning
        ? "Start live capture to enable view pause."
        : viewPaused
            ? "Resume the live view. Capture and configured transmissions have continued."
            : "Freeze the view. Capture and configured transmissions continue.";
    updateTraceEmptyState();
}

function updateTraceModeControls() {
    const latest = viewElement("btn-trace-latest") as HTMLButtonElement;
    const all = viewElement("btn-trace-all") as HTMLButtonElement;
    const latestActive = traceMode === "overwrite";
    viewElement("trace-row-limit")!.hidden = latestActive;
    latest.classList.toggle("active", latestActive);
    all.classList.toggle("active", !latestActive);
    latest.setAttribute("aria-pressed", String(latestActive));
    all.setAttribute("aria-pressed", String(!latestActive));
}

function openTimingGap(heading: string, group: TimingGroup, sequences: [number, number]) {
    const { channel, can_id, is_extended, direction, format } = group;
    const label = channelName(channel) + " · " + fmtId(can_id, is_extended);
    const key = traceKey(channel, can_id, direction, is_extended, format);
    const row = traceRowEls.get(key);
    const pending = tracePendingOverwrite.get(key);
    // Trace retains rows by count even after the backend time window expires.
    // Save just the requested pair before switching modes clears the local rows.
    const sources = new Map<number, SourceFrame>();
    for (const sequence of sequences) {
        const matches = (entry: TraceEntry) => entry.sequence === sequence && entry.channelHandle === channel;
        const entry = row && Number(row.dataset.sequence) === sequence ? entryFromRow(row)
            : pending?.sequence === sequence ? pending
            : traceLocalBuffer.find(matches) ?? tracePendingAppend.find(matches);
        if (!entry) continue;
        const us = Math.round(entry.timestampMs * 1000);
        sources.set(sequence, {
            sequence, timestamp_ms: Math.floor(us / 1000), timestamp_sub_ms_us: us % 1000,
            direction: entry.direction, can_id: entry.canId, is_extended: entry.isExtended, format: entry.format, data: entry.data,
        });
    }
    setTraceMode("append");
    void showTraceSourceFrames(heading, label, sequences.length, async () => {
        const missing = sequences.filter(sequence => !sources.has(sequence));
        if (missing.length) {
            const frames = await invoke<SourceFrame[]>("uds_trace_frames", { channel, sequences: missing });
            for (const frame of frames) sources.set(frame.sequence, frame);
        }
        return sequences.flatMap(sequence => sources.get(sequence) ?? []);
    }, { selectExact: true });
}

function setTraceMode(mode: TraceMode) {
    if (traceMode === mode) return;
    traceMode = mode;
    updateTraceModeControls();
    clearTrace(true);
    if (traceSortCol === "count") traceSortCol = null;
    rebuildTraceColumns();
    if (mode === "append") void refreshAppendTrace();
}

// Refresh changed signals during capture and every rendered signal on resume.
function refreshSidebarValues(keys: Iterable<string> = signalValueEls.keys()) {
    for (const key of keys) {
        const rows = signalValueEls.get(key);
        if (!rows) continue;
        const v = signalLastValues.get(key);
        const mn = signalMinValues.get(key);
        const unit = signalUnits.get(key) ?? "";
        const text = v == null ? unit : sidebarValueText(key, v, unit);
        const rangeText = mn === undefined ? "↓— ↑—" : `↓${formatSigValue(mn, "")} ↑${formatSigValue(signalMaxValues.get(key)!, "")}`;
        for (const { value, range } of rows) {
            value.textContent = text;
            value.classList.toggle("sig-value--empty", v == null);
            range.textContent = rangeText;
            range.classList.toggle("sig-value--empty", mn === undefined);
        }
    }
}

function resumeFromPause() {
    tracePlotPause = null;
    // Sidebar values/min/max were frozen during the pause; snap them to current.
    const pausedDbcs = sidebarSnapshot?.dbcs;
    sidebarSnapshot = null;
    inspector.refresh();
    if (pausedDbcs && selectedChannel !== null && pausedDbcs.get(selectedChannel) !== channels.get(selectedChannel)?.dbc) {
        renderDbcTree((document.getElementById("signal-search") as HTMLInputElement).value);
    } else {
        refreshSidebarValues();
    }

    // Flush pending trace updates
    const tbody = viewElement("trace-tbody") as HTMLTableSectionElement;
    if (traceMode === "overwrite") {
        for (const [key, entry] of tracePendingOverwrite) {
            const existing = traceRowEls.get(key);
            if (existing) {
                updateTraceRowEl(existing, entry);
            } else {
                const tr = buildTraceRow(entry);
                traceRowEls.set(key, tr);
                tbody.appendChild(tr);
            }
        }
        // A delayed, older batch can increment Count without queuing a newer frame.
        for (const [key, row] of traceRowEls) {
            const count = traceCounts.get(key);
            if (count !== undefined && count !== Number(row.dataset.count)) updateTraceCount(row, count);
        }
        tracePendingOverwrite.clear();
        applyTraceSort();
        updateTraceEmptyState();
    } else {
        traceLocalBuffer = traceLocalBuffer.filter(traceEntryVisible);
        if (tracePendingAppend.length > 0) {
            const pending = tracePendingAppend.reverse();
            tracePendingAppend = [];
            appendTraceEntries(pending);
        }
        void refreshAppendTrace();
    }

    // Bring all plot panes up to date with accumulated data; clear any zoom.
    const now = (Date.now() - appStartTime) / 1000;
    for (const pane of plotPanes) {
        const seriesArray = [...pane.series.values()];
        for (let i = 0; i < seriesArray.length; i++) {
            seriesArray[i].frozen = null;
            const ds = pane.chart.data.datasets[i] as any;
            if (ds) ds.data = seriesArray[i].data;
        }
        clearPaneZoom(pane);
        const xScale = (pane.chart.options.scales as any)["x"];
        xScale.min = Math.max(0, now - windowSizeSec);
        xScale.max = Math.max(windowSizeSec, now);
        pane.chart.update();
    }
    for (const { chart, data } of tracePlots.values()) {
        (chart.data.datasets[0] as ChartDataset<"line", PlotPoint[]>).data = data;
    }
    startScrollLoop();
}

// ── Utilities ─────────────────────────────────────────────────────────────────

type LogLevel = "debug" | "info" | "warn" | "error";
interface LogEntry { ts: string; text: string; level: LogLevel; }
const messageLog: LogEntry[] = [];
// Oldest entries are dropped past this point so a long session can't grow the
// log (array + DOM) without bound.
const MAX_LOG_ENTRIES = 300;

function updateWindowTitle() {
    const appName = "Rusty's Canvaz - CAN Analyzer";
    const base = projectPath ? `${appName} — ${projectPath}` : appName;
    const title = projectDirty ? `${base} ●` : base;
    const label = document.getElementById("window-title")!;
    label.textContent = title;
    label.title = title;
    void getCurrentWindow().setTitle(title);
}

async function setupWindowTitlebar() {
    const appWindow = getCurrentWindow();
    if (await appWindow.isDecorated() !== false) return;

    const root = document.documentElement;
    const maximize = document.getElementById("btn-window-maximize")!;
    const syncMaximized = async () => {
        const maximized = await appWindow.isMaximized();
        root.classList.toggle("window-maximized", maximized);
        const title = maximized ? "Restore window" : "Maximize window";
        maximize.setAttribute("aria-label", title);
        maximize.title = title;
    };
    const reportWindowError = (error: unknown) => log("error", `Window control failed: ${error}`);

    document.getElementById("btn-window-minimize")!.addEventListener("click", () => {
        void appWindow.minimize().catch(reportWindowError);
    });
    maximize.addEventListener("click", () => {
        void appWindow.toggleMaximize().then(syncMaximized).catch(reportWindowError);
    });
    document.getElementById("btn-window-close")!.addEventListener("click", () => {
        void appWindow.close().catch(reportWindowError);
    });
    document.getElementById("window-resize-handles")!.addEventListener("mousedown", e => {
        if (e.button !== 0 || !(e.target instanceof HTMLElement)) return;
        const direction = e.target.dataset.resizeEdge as Parameters<typeof appWindow.startResizeDragging>[0] | undefined;
        if (!direction) return;
        e.preventDefault();
        void appWindow.startResizeDragging(direction).catch(reportWindowError);
    });

    const nativeResize = await invoke<boolean>("has_native_window_resize").catch(() => false);
    root.classList.toggle("native-window-resize", nativeResize === true);
    root.classList.add("custom-window");
    const titlebar = document.getElementById("window-titlebar")!;
    const resizeHandles = document.getElementById("window-resize-handles")!;
    titlebar.hidden = false;

    // A modal dialog makes everything outside it inert, including window
    // controls. Keep the fixed chrome inside the most recently opened dialog.
    const dialogs: HTMLDialogElement[] = [];
    const moveWindowControls = () => {
        const container = dialogs[dialogs.length - 1] ?? document.body;
        if (titlebar.parentElement !== container) container.append(titlebar, resizeHandles);
    };
    const dialogObserver = new MutationObserver(records => {
        for (const { target } of records) {
            const dialog = target as HTMLDialogElement;
            const index = dialogs.indexOf(dialog);
            if (index !== -1) dialogs.splice(index, 1);
            if (dialog.open && dialog.ownerDocument === document) dialogs.push(dialog);
        }
        moveWindowControls();
    });
    document.querySelectorAll<HTMLDialogElement>("dialog").forEach(dialog => {
        if (dialog.open) dialogs.push(dialog);
        dialogObserver.observe(dialog, { attributes: true, attributeFilter: ["open"] });
    });
    moveWindowControls();
    void syncMaximized().catch(reportWindowError);
    await appWindow.onResized(() => { void syncMaximized().catch(reportWindowError); });
}

// Escape a string for interpolation into innerHTML (element text or a
// double-quoted attribute) — device/driver-supplied names are not guaranteed
// free of HTML metacharacters.
function escapeHtml(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Record every entry in the message log (array + panel DOM + console). Only
// warnings and errors rotate through the status bar unless suppressed.
// `ts` defaults to now; the rust-log relay passes the backend timestamp, writes
// its own console line, and suppresses the status bar when replaying the backlog.
function log(level: LogLevel, message: string, opts?: { ts?: string; toConsole?: boolean; toStatus?: boolean }) {
    // Debug messages are for development only — dropped entirely in release builds.
    if (level === "debug" && !import.meta.env.DEV) return;
    const entry: LogEntry = { ts: opts?.ts ?? new Date().toLocaleTimeString(), text: message, level };
    messageLog.push(entry);
    if (messageLog.length > MAX_LOG_ENTRIES) messageLog.shift();
    appendLogEntry(entry);
    if (level === "error") {
        document.getElementById("btn-show-log")?.classList.add("log-has-error");
    }
    if (opts?.toConsole !== false) {
        const fn = level === "error" ? console.error
            : level === "warn" ? console.warn
                : level === "info" ? console.info : console.debug;
        fn(message);
    }
    if ((level === "warn" || level === "error") && opts?.toStatus !== false) queueStatus(message, level);
}

// ── Bus statistics strip ──────────────────────────────────────────────────────
// One compact chip per open channel in the footer while capture runs: bus
// state dot, load % and frames/sec, with the full numbers in the tooltip.
// Polled from the backend at 1 Hz — rates are computed over the poll interval.

let busStatsTimer: ReturnType<typeof setInterval> | null = null;

function startBusStatsPoll() {
    stopBusStatsPoll();
    statistics.setRunning(true);
    let loading = false;
    const timer = setInterval(async () => {
        if (!appRunning || loading) return;
        loading = true;
        try {
            // The handle survives a reconnect. Only publish readings from
            // channels that stayed open throughout this poll.
            const attempts = new Map<number, number | undefined>();
            for (const [handle, channel] of channels) {
                if (channel.open) attempts.set(handle, channel.openAttempt);
            }
            const sample = await invoke<BusStats[]>("get_bus_stats");
            if (busStatsTimer !== timer) return;
            renderBusStats(sample.filter(({ channel_handle }) => {
                const channel = channels.get(channel_handle);
                return channel?.open && attempts.has(channel_handle) && attempts.get(channel_handle) === channel.openAttempt;
            }));
        } catch (e) {
            log("debug", `get_bus_stats failed: ${e}`);
        } finally {
            loading = false;
        }
    }, 1000);
    busStatsTimer = timer;
}

function stopBusStatsPoll() {
    if (busStatsTimer) { clearInterval(busStatsTimer); busStatsTimer = null; }
    statistics.setRunning(false);
    // Removing a hovered chip fires no mouseout — hide its tooltip explicitly.
    if (tipTarget?.closest("#bus-stats")) hideTooltip();
    document.getElementById("bus-stats")!.innerHTML = "";
}

// Chips are updated in place (keyed by channel handle), never rebuilt: a
// rebuild would destroy the hovered element every second and take the open
// tooltip down with it. The tooltip is the app's own data-tip one (native
// `title` has the same disappearing problem), and its text is refreshed live
// while it is showing.
function renderBusStats(stats: BusStats[]) {
    statistics.updateBus(stats);
    const el = document.getElementById("bus-stats")!;
    const seen = new Set<string>();
    for (const s of stats) {
        const key = String(s.channel_handle);
        seen.add(key);
        let chip = el.querySelector<HTMLElement>(`.bus-chip[data-ch="${key}"]`);
        if (!chip) {
            chip = document.createElement("span");
            chip.dataset.ch = key;
            chip.innerHTML =
                `<span class="bus-state"></span><span class="bus-chip-name"></span>` +
                `<span class="bus-load"></span><span class="bus-fps"></span><span class="bus-err-count"></span>`;
            el.appendChild(chip);
        }

        const st = s.status;
        const state = st?.bus_state ?? null;
        const load = s.bus_load?.toFixed(1);
        const tipLines = [
            channelName(s.channel_handle),
            load == null ? unknownLoad : `Bus load: ${load} % (estimated)`,
            `RX: ${s.rx_fps.toFixed(0)} f/s · TX: ${s.tx_fps.toFixed(0)} f/s`,
            `Error frames: ${s.error_frames}`,
        ];
        tipLines.push(state ? `Bus state: ${busStateLabels[state]}` : "Bus state unavailable");
        if (st?.tx_err != null && st?.rx_err != null) tipLines.push(`Error counters: TX ${st.tx_err} · RX ${st.rx_err}`);
        if (st?.overrun != null && st.overrun > 0) tipLines.push(`Overruns: ${st.overrun}`);
        if (load != null) {
            tipLines.push("Load includes frame overhead and stuffing, excluding error frames.");
            if (channels.get(s.channel_handle)?.config.mode === "fd") {
                tipLines.push("Only FD frames with BRS use the data bitrate.");
            }
        }

        chip.className = `bus-chip${s.error_frames > 0 ? " has-errors" : ""}`;
        chip.dataset.tip = tipLines.join("\n");
        const dot = chip.querySelector<HTMLElement>(".bus-state")!;
        dot.className = `bus-state ${state ?? "unknown"}`;
        chip.querySelector<HTMLElement>(".bus-chip-name")!.textContent = channelName(s.channel_handle);
        chip.querySelector<HTMLElement>(".bus-load")!.textContent = load == null ? "—" : `${load}%`;
        const fps = chip.querySelector<HTMLElement>(".bus-fps")!;
        fps.textContent = `${(s.rx_fps + s.tx_fps).toFixed(0)}/s`;
        reserveReadingWidth(fps, 7, fps.textContent);
        const errEl = chip.querySelector<HTMLElement>(".bus-err-count")!;
        errEl.textContent = s.error_frames > 0 ? `${s.error_frames}⚠` : "";
        if (s.error_frames > 0) reserveReadingWidth(errEl, 5, errEl.textContent);
        errEl.style.display = s.error_frames > 0 ? "" : "none";

        // Tooltip currently open on this chip: keep its numbers current.
        if (tipTarget === chip && tooltipEl) tooltipEl.textContent = chip.dataset.tip;
    }
    // Channels closed since the last poll (e.g. a dead channel auto-closed).
    for (const chip of Array.from(el.children) as HTMLElement[]) {
        if (!seen.has(chip.dataset.ch ?? "")) chip.remove();
    }
}

// ── Status bar ────────────────────────────────────────────────────────────────
// Messages rotate through the status bar: each is shown for at least
// STATUS_MIN_MS (so a burst can't overwrite one instantly) and at most
// STATUS_MAX_MS, then slides out to the right — towards the full log, where
// every message already landed the moment it was logged.

const STATUS_MIN_MS = 1500;
const STATUS_MAX_MS = 4000;
const STATUS_EXIT_MS = 250; // keep in sync with the status-slide-out animation
const STATUS_MAX_QUEUE = 5;

const statusQueue: { text: string; level: LogLevel }[] = [];
let statusTimer: ReturnType<typeof setTimeout> | null = null;
let statusShownAt = 0;
let statusShowing = false;
let statusExiting = false;

function queueStatus(text: string, level: LogLevel) {
    statusQueue.push({ text, level });
    // A burst shouldn't back the bar up forever — dropped entries are in the log.
    while (statusQueue.length > STATUS_MAX_QUEUE) statusQueue.shift();
    if (!statusShowing) showNextStatus();
    // Current message already had its minimum time on screen — advance now.
    else if (!statusExiting && Date.now() - statusShownAt >= STATUS_MIN_MS) exitStatus();
}

function showNextStatus() {
    const bar = document.getElementById("status-bar")!;
    const text = document.getElementById("status-text")!;
    text.classList.remove("status-exit");
    const next = statusQueue.shift();
    if (!next) {
        statusShowing = false;
        text.textContent = "";
        bar.classList.remove("status-error", "status-warn");
        return;
    }
    statusShowing = true;
    statusShownAt = Date.now();
    text.textContent = next.text;
    bar.classList.toggle("status-error", next.level === "error");
    bar.classList.toggle("status-warn", next.level === "warn");
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
        if (statusQueue.length > 0) exitStatus();
        else statusTimer = setTimeout(exitStatus, STATUS_MAX_MS - STATUS_MIN_MS);
    }, STATUS_MIN_MS);
}

// Slide the current message out to the right, then show the next queued one.
function exitStatus() {
    if (statusExiting) return;
    statusExiting = true;
    if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
    document.getElementById("status-text")!.classList.add("status-exit");
    setTimeout(() => { statusExiting = false; showNextStatus(); }, STATUS_EXIT_MS);
}

function appendLogEntry(entry: LogEntry) {
    const container = document.getElementById("log-entries");
    if (!container) return;
    const div = document.createElement("div");
    div.className = `log-entry log-${entry.level}`;
    const ts = document.createElement("span");
    ts.className = "log-ts";
    ts.textContent = entry.ts;
    const text = document.createElement("span");
    text.textContent = entry.text;
    div.appendChild(ts);
    div.appendChild(text);
    container.appendChild(div);
    while (container.childElementCount > MAX_LOG_ENTRIES) container.firstElementChild!.remove();
    container.scrollTop = container.scrollHeight;
}

// Surface uncaught frontend errors in the message log; the devtools console
// isn't visible in a packaged build.
window.addEventListener("error", (e) => {
    const loc = e.filename ? ` (${e.filename.split("/").pop()}:${e.lineno}:${e.colno})` : "";
    log("error", `Frontend error: ${e.message}${loc}`);
});
window.addEventListener("unhandledrejection", (e) => {
    const reason = e.reason instanceof Error ? (e.reason.stack ?? e.reason.message) : String(e.reason);
    log("error", `Unhandled promise rejection: ${reason}`);
});

// ── Boot ──────────────────────────────────────────────────────────────────────

window.addEventListener("DOMContentLoaded", async () => {
    // Pipe Rust log output into the message-log panel and the devtools
    // console (the console line also carries the module name; the panel just
    // shows the message). The backend keeps the full (ring-buffered) history,
    // so fetch that first — it includes everything logged before this page
    // existed (e.g. backend init during startup) — then follow live
    // "rust-log" events. Live events that arrive while the history fetch is
    // in flight are buffered and deduped against it by `seq`.
    interface RustLog { seq: number; ts: string; level: string; module: string; message: string; }
    // Rust timestamps are UTC HH:MM:SS.mmm; the panel shows local time.
    const rustTsToLocal = (utc: string) => {
        const m = utc.match(/^(\d+):(\d+):(\d+)\.(\d+)$/);
        if (!m) return utc;
        const d = new Date();
        d.setUTCHours(+m[1], +m[2], +m[3], +m[4]);
        return d.toLocaleTimeString();
    };
    // `live` distinguishes events from backlog replay: historical messages go
    // to the panel/console only, not through the status bar.
    const logRust = (e: RustLog, live: boolean) => {
        const line = `[rust ${e.ts} ${e.module}] ${e.message}`;
        if (e.level === "ERROR") console.error(line);
        else if (e.level === "WARN") console.warn(line);
        else if (e.level === "INFO") console.info(line);
        else console.log(line);
        const level: LogLevel =
            e.level === "ERROR" ? "error" :
                e.level === "WARN" ? "warn" :
                    e.level === "INFO" ? "info" : "debug";
        log(level, e.message, { ts: rustTsToLocal(e.ts), toConsole: false, toStatus: live });
    };
    let lastRustSeq = -1;
    let rustLogPending: RustLog[] | null = [];
    await listen<RustLog>("rust-log", (ev) => {
        if (rustLogPending) rustLogPending.push(ev.payload);
        else if (ev.payload.seq > lastRustSeq) { lastRustSeq = ev.payload.seq; logRust(ev.payload, true); }
    });
    const backlog = [
        ...await invoke<RustLog[]>("get_logs").catch(() => [] as RustLog[]),
        ...rustLogPending,
    ];
    rustLogPending = null;
    for (const e of backlog) {
        if (e.seq > lastRustSeq) { lastRustSeq = e.seq; logRust(e, false); }
    }

    // The Rust backend outlives a page reload, so any channels opened by the
    // previous load are still registered/open. Reset it before we rebuild state.
    await invoke("reset_backend").catch(e => log("debug", `Backend reset failed: ${e}`));

    statistics = setupStatistics(channelName, fmtId, openTimingGap, () => pendingTraceClear !== null);
    tabs = setupTabs(() => {
        const wasTraceVisible = traceTabActive;
        plotTabActive = viewElement("tab-plot")!.classList.contains("active");
        traceTabActive = viewElement("tab-trace")!.classList.contains("active");
        statistics.setVisible(viewElement("tab-statistics")!.classList.contains("active"));
        if (plotTabActive && !viewPaused) {
            if (appRunning) startScrollLoop();
            else for (const pane of plotPanes) markPaneDirty(pane);
        }
        if (traceTabActive && !wasTraceVisible && traceMode === "append") void refreshAppendTrace();
    }, onTabMoved, message => log("error", message), (button, x, y, action) => {
        showContextMenu(x, y, [{ label: "Detach tab", action }], document, button);
    });
    inspector = setupInspector(tabs, inspectorSource);
    void listen<string>("detached-tab-closed", event => tabs.restore(event.payload));

    // DBC tree interactions (delegated drag / double-click)
    setupDbcTree();

    // DBC filter — debounced so fast typing doesn't rebuild the tree per keystroke.
    let searchDebounce: ReturnType<typeof setTimeout> | null = null;
    document.getElementById("signal-search")!.addEventListener("input", (e) => {
        const value = (e.target as HTMLInputElement).value;
        if (searchDebounce) clearTimeout(searchDebounce);
        searchDebounce = setTimeout(() => renderDbcTree(value), 120);
    });

    // Expand / collapse all DBC message groups
    document.getElementById("btn-expand-all")!.addEventListener("click", () => {
        document.querySelectorAll<HTMLDetailsElement>("#dbc-tree details").forEach(d => { d.open = true; });
    });
    document.getElementById("btn-collapse-all")!.addEventListener("click", () => {
        document.querySelectorAll<HTMLDetailsElement>("#dbc-tree details").forEach(d => { d.open = false; });
    });

    // Channel dialog
    const chanDialog = document.getElementById("dialog-channel") as HTMLDialogElement;
    chanDialog.addEventListener("close", scheduleTimingOptions);
    chanDialog.addEventListener("cancel", e => { if (applyingChannelDialog) e.preventDefault(); });
    document.getElementById("btn-add-channel")!.addEventListener("click", async () => {
        if (!await confirmAndStop("Stop live capture to add a channel?", "Stop & add channel")) return;
        openChannelDialog("add");
    });
    document.getElementById("btn-remove-channel")!.addEventListener("click", async () => {
        if (selectedGhost) removeGhostChannel(selectedGhost);
        else if (selectedChannel !== null) await removeChannel(selectedChannel, channelName(selectedChannel));
    });
    document.getElementById("btn-reload-backends")!.addEventListener("click", async () => {
        if (!await confirmAndStop("Stop live capture to reload CAN backends?", "Stop & reload backends")) return;
        await refreshHardware();
    });
    document.getElementById("btn-channel-cancel")!.addEventListener("click", () => chanDialog.close());
    document.getElementById("form-channel")!.addEventListener("submit", async (e) => { e.preventDefault(); await applyChannelDialog(); });

    document.getElementById("select-can-mode")!.addEventListener("change", updateChannelTimingInDialog);

    document.getElementById("select-bitrate")!.addEventListener("change", updateChannelTimingInDialog);
    document.getElementById("input-bitrate-custom")!.addEventListener("input", updateChannelTimingInDialog);
    document.getElementById("select-data-bitrate")!.addEventListener("change", updateChannelTimingInDialog);
    document.getElementById("input-data-bitrate-custom")!.addEventListener("input", updateChannelTimingInDialog);
    document.getElementById("btn-clear-timing-option")!.addEventListener("click", () => {
        dialogCalculatedTiming = undefined;
        document.querySelectorAll<HTMLInputElement>('#timing-options-rows input').forEach(input => { input.checked = false; });
        updateChannelTimingInDialog();
        document.getElementById("input-nominal-sample-point")!.focus();
    });
    const advancedTiming = document.getElementById("advanced-timing") as HTMLDetailsElement;
    advancedTiming.addEventListener("toggle", scheduleTimingOptions);
    advancedTiming.addEventListener("input", e => {
        if ((e.target as HTMLElement).matches('input[type="number"]')) updateChannelTimingInDialog();
    });
    advancedTiming.addEventListener("invalid", () => { advancedTiming.open = true; }, true);
    advancedTiming.querySelector("summary")!.addEventListener("click", () => {
        requestAnimationFrame(() => {
            if (advancedTiming.open) advancedTiming.scrollIntoView({ block: "nearest" });
        });
    });

    // DBC browse in dialog
    document.getElementById("btn-browse-dbc")!.addEventListener("click", async () => {
        const path = await dialogOpen({ filters: [{ name: "DBC Files", extensions: ["dbc"] }], multiple: false });
        if (!path || Array.isArray(path)) return;
        dialogPendingDbc = path;
        setDbcLabel(path);
    });
    document.getElementById("btn-clear-dbc")!.addEventListener("click", () => {
        dialogPendingDbc = null;
        setDbcLabel(null);
    });

    viewElement("btn-add-raw-frame")!.addEventListener("click", addRawFrame);

    // Play / Stop
    const runButton = document.getElementById("btn-app-run") as HTMLButtonElement;
    runButton.addEventListener("click", async () => {
        if (restoringProject || demoMode) return;
        runButton.disabled = true;
        try {
            if (appRunning) await stopApp();
            else await startApp();
        } finally {
            runButton.disabled = false;
        }
    });

    document.getElementById("btn-pause-view")!.addEventListener("click", () => {
        if (!appRunning || demoMode) return;
        viewPaused = !viewPaused;
        updatePauseViewBtn();
        if (viewPaused) snapshotPlotPanes();
        else resumeFromPause();
    });

    const zoomRestored = loadPreferences().then(() => {
        setTheme(preferences.theme);
        systemColorScheme.addEventListener("change", () => {
            if (preferences.theme === "system") setTheme("system");
        });
        return setInterfaceZoom(preferences.interfaceZoomPercent ?? 100);
    });
    interfaceZoomQueue = zoomRestored;
    let windowClosing = false;
    void getCurrentWindow().onCloseRequested(async event => {
        if (windowClosing) {
            event.preventDefault();
            return;
        }
        windowClosing = true;
        await Promise.all([flushPreferences(), flushSessionAutosave()]);
    }).catch(e => log("error", `Could not prepare to save preferences on close: ${e}`));
    setupMenuBar();
    setupInterfaceZoomShortcuts();
    await zoomRestored;
    viewElement("trace-container")!.classList.toggle("comfortable", !!preferences.comfortableTraceRows);
    setupQuickSend();

    // Log panel
    const logPanel = document.getElementById("log-panel")!;
    const pinLogBtn = document.getElementById("btn-pin-log")!;
    let logPinned = false;
    // Pinned, the panel docks into the layout as a right-hand pane and stays
    // put; unpinned it is the transient overlay that closes on outside click.
    // The element always lives in #layout — position:fixed lifts it out of the
    // flex flow while unpinned, so only the class needs toggling.
    const setLogPinned = (pinned: boolean) => {
        logPinned = pinned;
        logPanel.classList.toggle("pinned", pinned);
        pinLogBtn.classList.toggle("active", pinned);
        pinLogBtn.title = pinned ? "Unpin log panel" : "Pin log panel to the layout";
        pinLogBtn.setAttribute("aria-label", pinLogBtn.title);
        pinLogBtn.setAttribute("aria-pressed", String(pinned));
    };
    if (preferences.logPinned) {
        setLogPinned(true);
        logPanel.hidden = false;
    }
    pinLogBtn.addEventListener("click", () => {
        setLogPinned(!logPinned);
        preferences.logPinned = logPinned;
        savePreferences();
    });
    document.getElementById("btn-show-log")!.addEventListener("click", () => {
        logPanel.hidden = !logPanel.hidden;
        if (!logPanel.hidden) {
            document.getElementById("btn-show-log")!.classList.remove("log-has-error");
            const entries = document.getElementById("log-entries")!;
            entries.scrollTop = entries.scrollHeight;
        }
    });
    document.getElementById("btn-close-log")!.addEventListener("click", () => {
        logPanel.hidden = true;
    });
    document.getElementById("btn-clear-log")!.addEventListener("click", () => {
        messageLog.length = 0;
        document.getElementById("log-entries")!.innerHTML = "";
    });
    document.addEventListener("pointerdown", (e) => {
        if (logPanel.hidden || logPinned) return;
        if (!logPanel.contains(e.target as Node) && e.target !== document.getElementById("btn-show-log")) {
            logPanel.hidden = true;
        }
    });
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && !logPinned) logPanel.hidden = true;
    });

    const demo = await invoke<{ dbc: ParsedDbc; start_ms: number; duration_ms: number } | null>("demo_scene").catch(() => null);
    demoMode = demo !== null;
    await setupWindowTitlebar().catch(e => log("error", `Could not set up the window title bar: ${e}`));
    await initializeUpdates();

    // Check for a newer release. Only nag on real release builds; dev builds can
    // still check manually via About → Check for Updates. Fire-and-forget so a
    // slow or offline network never blocks startup.
    currentVersion = await invoke<string>("get_version").catch(() => "");
    if (isReleaseBuild(currentVersion)) checkForUpdates(false);

    applySidebarWidth();
    setupSidebarResize();
    setupWindowSize();

    // Drop zones
    setupDropZone();
    setupSimDrop();

    // Trace
    setupTrace();
    responses = new ResponseRules({
        channels: () => [...channels].map(([handle, ch]) => ({
            id: handleToId(handle), name: channelName(handle), handle, open: ch.open && ch.config.enabled !== false,
            enabled: ch.config.enabled !== false && ch.info.backend !== "none",
            fd: ch.config.mode === "fd", selected: handle === selectedChannel,
        })),
        entries: responseFrames,
        capture: () => appRunning && !stoppingCapture && !restoringProject ? traceCaptureId : null,
        canArm: () => !startingCapture && !stoppingCapture && !restoringProject && !demoMode,
        save: () => scheduleAutoSave("response rules"),
        confirm: message => showConfirm(message, "Remove", { owner: viewDocument("simulate") }),
        error: message => log("error", message),
    });
    setupIsoTp(
        () => [...channels].filter(([, channel]) => channel.info.backend !== "none").map(([handle, channel]) => ({
            id: handleToId(handle), handle, name: channelName(handle), open: channel.open,
            listenOnly: channel.config.listen_only ?? false, fd: channel.config.mode === "fd",
            enabled: channel.config.enabled !== false,
        })),
        () => appRunning && !stoppingCapture,
        () => scheduleAutoSave("ISO-TP settings"),
        showContextMenu,
        updateSimTxStatus,
    );
    const loadDemoDiagnostics = await setupDiagnostics(
        () => [...channels.keys()].map(handle => [handle, channelName(handle)]),
        () => appRunning && !stoppingCapture,
        handleToId,
        idToHandle,
        () => scheduleAutoSave("UDS settings"),
        refreshTraceUdsTypes,
    );
    setupJ1939(
        () => [...channels].filter(([, channel]) => channel.config.protocol === "j1939" && channel.config.enabled !== false)
            .map(([handle, { config }]) => ({
                handle, id: handleToId(handle), name: channelName(handle),
                bitrate: config.bitrate, listenOnly: config.listen_only,
            })),
        () => appRunning && !stoppingCapture,
        () => document.querySelector<HTMLButtonElement>(".channel-item.selected .btn-edit-ch"),
        async (channel, sequence) => {
            if (sequence <= clearedTraceSequence || sequence < firstCaptureFrameSequence) return null;
            const frame = await invoke<SourceFrame | null>("j1939_trace_frame", { channel, sequence });
            return sequence > clearedTraceSequence && sequence >= firstCaptureFrameSequence ? frame : null;
        },
    );

    // Events — the backend batches frames and emits one event per ~33 ms tick.
    await listen<CanFrameEvent[]>("can-frame-batch", (event) => onCanFrameBatch(event.payload));

    // Channel RX/TX failures surfaced by the backend (device unplugged, bus
    // errors); fatal ones badge the channel and trigger background recovery.
    await listen<ChannelErrorEvent>("channel-error", (event) => { onChannelError(event.payload); });

    // Sudo password request from the Rust backend — show dialog once, cache in Rust.
    await listen("request-admin-password", async () => {
        const pw = await promptSudoPassword();
        await invoke("provide_admin_password", { password: pw ?? null }).catch(() => { });
    });

    if (!demo) await restoreLastSession();
    restoringProject = false;
    if (!demo) responses.restoreArming();
    document.querySelectorAll<HTMLButtonElement>("#btn-app-run, #btn-add-channel, #btn-reload-backends")
        .forEach(button => { button.disabled = false; });
    if (demo) {
        await showDemoScene(demo);
        await loadDemoDiagnostics();
        await invoke("demo_ready");
    }
    document.querySelectorAll<HTMLButtonElement>("#menu-project .menu-action:disabled").forEach(button => { button.disabled = false; });
    // Seed existing installations once. An explicitly cleared list stays empty on restore.
    if (preferences.recentProjects === undefined && projectPath) rememberProject(projectPath);
    else {
        preferences.recentProjects = recentProjectPaths(preferences.recentProjects);
        renderRecentProjects();
    }

    // Auto-start only when at least one channel has been configured.
    if (!demo && channels.size > 0) await startApp(false);
});

async function restoreLastSession() {
    // Resolve paths
    const dir = await invoke<string>("get_app_data_dir");
    const sess = `${dir}/last-session.canvaz`;
    lastProjectIndexPath = `${dir}/last-project.txt`;

    const lastPath = await invoke<string>("read_text_file", { path: lastProjectIndexPath }).catch(() => null);
    const lastPathExists = lastPath ? await invoke<boolean>("file_exists", { path: lastPath }).catch(() => false) : false;

    let sessionProject: Project | null = null;
    try { sessionProject = await invoke<Project>("load_project", { path: sess }); } catch { }

    if (sessionProject) {
        // Compare resolved paths before applyProject consumes the saved plot signals.
        const changed = lastPathExists && await invoke<boolean>("project_has_changes", {
            path: lastPath, project: sessionProject,
        }).catch(() => true);
        // Apply session without triggering auto-save or dirty tracking during restore
        await applyProject(sessionProject);
        sessionFilePath = sess;
        if (lastPathExists) projectPath = lastPath;
        projectDirty = changed;
        updateWindowTitle();
        log("info", "Session restored");
    } else {
        sessionFilePath = sess;
        // No previous session — start fresh with one empty pane
        createPlotPane();
        refreshChannelList();
        renderDbcTree();
    }
}

// Build the screenshot scene through the same decoded-frame and expansion paths
// used during capture. No session is restored or saved for a demo.
async function showDemoScene(scene: { dbc: ParsedDbc; start_ms: number; duration_ms: number }) {
    if (typeof preferences.sidebarWidth !== "number") document.getElementById("sidebar")!.style.width = "440px";
    appStartTime = scene.start_ms;
    windowSizeSec = scene.duration_ms / 1000;
    reflectWindowSize();
    channels.set(1, {
        info: { backend: "CAN", name: "Powertrain CAN" },
        config: { name: "Powertrain CAN", backend: "CAN", dbc_path: scene.dbc.path, bitrate: 500000, protocol: "j1939", listen_only: true },
        dbc: scene.dbc, open: true, available: true,
    });
    // Keep the original plot width. J1939 columns are available under Columns.
    traceColHidden = new Set([...DEFAULT_HIDDEN_TRACE_COLS, ...J1939_COL_KEYS]);
    rebuildTraceColumns();
    appRunning = true;
    const runButton = document.getElementById("btn-app-run")!;
    runButton.textContent = "Stop";
    runButton.classList.add("running");
    runButton.title = "Stop live capture";
    renderChannelList();
    selectChannel(1);
    document.querySelector<HTMLButtonElement>('[data-tab="trace"]')!.click();
    const frames = await invoke<FrameInfo[]>("get_frames", { handle: 1, limit: 10000 });
    onCanFrameBatch(frames.map(f => ({ ...f, signals: interleaveFrameSignals(f) })));
    statistics.setRunning(true);
    renderBusStats(await invoke<BusStats[]>("get_bus_stats"));
    viewPaused = true;
    // The sample uses a fixed start timestamp. Freeze at its recorded end.
    snapshotPlotPanes({ min: 0, max: windowSizeSec });
    document.querySelectorAll<HTMLDetailsElement>("#dbc-tree details").forEach(d => { d.open = true; });
    updatePauseViewBtn();
    const engineRow = document.querySelector<HTMLTableRowElement>('#trace-tbody tr[data-canid="256"]')!;
    expandTraceRow(engineRow);
    for (const name of ["EngineRPM", "ThrottlePercent"]) {
        const row = engineRow.nextElementSibling!.querySelector<HTMLTableRowElement>(`tr[data-sig="${name}"]`)!;
        const sig = scene.dbc.messages[256].signals.find(s => s.name === name)!;
        await toggleTracePlot(row, 1, 256, sig);
    }
    for (const tp of tracePlots.values()) {
        if (tp.data.length === 0) throw new Error("Signal history is empty");
    }
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}
