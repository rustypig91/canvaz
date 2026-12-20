import { mockViewLookups } from "./view-lookup-fixture.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = ts.createSourceFile("main.ts", readFileSync(new URL("../src/main.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const functions = source.statements.filter(n => ts.isFunctionDeclaration(n) && ["updateTraceEmptyState", "onCanFrameBatch", "applyTraceEntries", "appendTraceEntries", "renderAppendTrace", "traceEntryVisible", "applyTraceFilter", "openChannelByHandle", "rebindChannelPlots", "interleaveFrameSignals", "trimTraceRows"].includes(n.name?.text));
const code = ts.transpileModule(functions.map(fn => fn.getText(source)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function harness() {
    const elements = new Map();
    const clicks = [];
    for (const id of ["trace-empty", "trace-tbody", "trace-empty-title", "trace-empty-description", "trace-empty-details", "trace-empty-action",
        "btn-add-channel", "btn-app-run", "btn-reload-backends", "btn-disable-trace-filters"]) {
        elements.set(id, { rows: [], hidden: false, textContent: "", focus() {}, click: () => clicks.push(id) });
    }
    const context = vm.createContext({ document: { getElementById: id => elements.get(id) === undefined ? { scrollTop: 0 } : elements.get(id) },
        channels: new Map(), ghostChannels: [], plotPanes: [], traceLocalBuffer: [], traceMaxRows: 1000, traceAppendRenderPending: false,
        firstCaptureFrameSequence: 0, startupFirstFrameSequence: null, nextChannelOpenAttempt: 0, lastTraceSequence: 0, clearedTraceSequence: 0, pendingTraceClear: null, appRunning: false, viewPaused: false, tipTarget: null,
        traceFilterCriteria: () => context.filtered ? [{ key: "canId" }] : [],
        traceDisabledFilters: new Set(), filtered: false, traceHistorySearchGeneration: null,
        traceMode: "overwrite", traceRowVisible: () => true, traceCounts: new Map(), traceKey: (h, id) => `${h}:${id}`, preferences: {},
        queueAppendTraceRender() { if (context.traceTabActive) context.renderAppendTrace(); } });
    mockViewLookups(context);
    vm.runInContext(code, context);
    return { context, elements, clicks, title: () => elements.get("trace-empty-title").textContent,
        update: () => context.updateTraceEmptyState(), action: () => elements.get("trace-empty-action").onclick() };
}
const channel = (extra = {}) => ({ config: {}, info: { name: "CAN 1" }, available: true, open: false, ...extra });

test("empty trace progresses from no channels to stopped capture to waiting for traffic", () => {
    const h = harness();
    h.update();
    assert.equal(h.title(), "No channels configured");
    h.action();
    h.context.channels.set(1, channel());
    h.update();
    assert.equal(h.title(), "Capture stopped");
    h.action();
    h.context.appRunning = true;
    h.context.channels.get(1).open = true;
    h.update();
    assert.equal(h.title(), "Waiting for traffic");
    assert.equal(h.elements.get("trace-empty-action").hidden, true);
    assert.deepEqual(h.clicks, ["btn-add-channel", "btn-app-run"]);
});

test("disconnected channels and failed registration preserve diagnostics and reload hardware", () => {
    const h = harness();
    h.context.channels.set(1, channel({ available: false }));
    h.context.channels.set(2, channel({ error: "Driver <failure> & details" }));
    h.context.ghostChannels.push({ config: { name: "Missing backend" }, error: "Library unavailable" });
    h.update();
    assert.match(h.title(), /disconnected/);
    assert.equal(h.elements.get("trace-empty-details").textContent,
        "CAN 1: Interface not found\nCAN 1: Driver <failure> & details\nMissing backend: Library unavailable");
    h.action();
    assert.deepEqual(h.clicks, ["btn-reload-backends"]);
    h.context.channels.set(3, channel({ open: true }));
    h.context.appRunning = true;
    h.update();
    assert.equal(h.title(), "Waiting for traffic");
    assert.match(h.elements.get("trace-empty-details").textContent, /Driver <failure>/);
});

for (const mode of ["overwrite", "append"]) {
    test(`${mode}: hidden frames take priority and visible frames dismiss the empty state`, () => {
        const h = harness();
        h.context.traceLocalBuffer = [{}];
        h.context.filtered = true;
        h.elements.get("trace-tbody").rows = mode === "overwrite" ? [{ dataset: {}, style: { display: "none" } }] : [];
        h.update();
        assert.equal(h.title(), "All frames are hidden by filters");
        h.action();
        assert.deepEqual(h.clicks, ["btn-disable-trace-filters"]);
        h.elements.get("trace-tbody").rows.push({ dataset: {}, style: { display: "" } });
        h.update();
        assert.equal(h.elements.get("trace-empty").hidden, true);
        h.elements.get("trace-tbody").rows = [];
        h.context.traceLocalBuffer = [];
        h.update();
        assert.equal(h.elements.get("trace-empty").hidden, false);
        assert.equal(h.title(), "No channels configured");
    });
}

test("paused incoming traffic does not incorrectly claim filters hide frames", () => {
    const h = harness();
    h.context.channels.set(1, channel({ open: true }));
    Object.assign(h.context, { appRunning: true, viewPaused: true, filtered: true, traceLocalBuffer: [{}] });
    h.update();
    assert.equal(h.title(), "Trace view paused");
});

test("Socketcand frames wait for their DBC and frames from a cancelled open are ignored", async () => {
    const h = harness();
    const remote = channel({ info: { backend: "socketcand", name: "can://host/vcan0" }, dbc: { name: "Old" } });
    const dbc = { name: "New" };
    h.context.channels.set(1, remote);
    let openChannel;
    const names = [];
    Object.assign(h.context, {
        appRunning: true, traceMode: "append", traceTabActive: false,
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(),
        traceLastFrame: new Map(), traceKey: (_handle, id) => id, traceSeenNoJ1939: false, traceSeenNoMsg: false,
        dbcMessageFor: () => { names.push(remote.dbc.name); return null; },
        sigKeyCache: new Map(), pgnMapCache: new Map(), nextChannelOpenAttempt: 1,
        invoke: () => new Promise(resolve => { openChannel = resolve; }),
        log: (_level, message) => assert.fail(message),
    });
    const frame = (id, attempt) => ({ sequence: id, channel_handle: 1, open_attempt: attempt, can_id: id,
        timestamp_ms: id, data: [], dlc: 0, signals: [] });
    const opening = h.context.openChannelByHandle(1);
    h.context.onCanFrameBatch([frame(1, 1), frame(2, 2)]);
    assert.deepEqual(names, []);
    openChannel(dbc);
    assert.equal(await opening, true);
    assert.deepEqual(names, ["New"]);
    assert.deepEqual([...h.context.traceSeenCanIds], [2]);
    h.context.onCanFrameBatch([frame(3, 1), frame(4, 2)]);
    assert.deepEqual([...h.context.traceSeenCanIds], [2, 4]);
});

test("local CAN FD frames wait for the DBC that decoded them during a reconnect", async () => {
    const h = harness();
    const local = channel({ info: { backend: "socketcan", name: "can0" }, dbc: { name: "Old" } });
    h.context.channels.set(1, local);
    let finishOpen;
    const decoded = [];
    Object.assign(h.context, {
        appRunning: true, traceMode: "append", traceTabActive: false,
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(),
        traceLastFrame: new Map(), traceKey: (_handle, id) => id, traceSeenNoJ1939: false, traceSeenNoMsg: false,
        dbcMessageFor: (_handle, _canId, _isExtended, id) => { decoded.push([local.dbc.name, id]); return null; },
        sigKeyCache: new Map(), pgnMapCache: new Map(),
        invoke: () => new Promise(resolve => { finishOpen = resolve; }),
        log: (_level, message) => assert.fail(message),
    });
    const opening = h.context.openChannelByHandle(1, true);
    h.context.onCanFrameBatch([{
        sequence: 1, channel_handle: 1, can_id: 0x123, dbc_message_id: 0x123, format: "fd", is_extended: true,
        timestamp_ms: 1, data: Array(12).fill(0), dlc: 12, signals: [],
    }]);
    assert.deepEqual(decoded, []);
    finishOpen({ name: "New" });
    assert.equal(await opening, true);
    assert.deepEqual(decoded, [["New", 0x123]]);
    assert.deepEqual([...h.context.traceSeenCanIds], [0x123]);
});

for (const backend of ["socketcan", "socketcand"]) {
    test(`${backend}: a failed reconnect retains frames received before its open response`, async () => {
        const h = harness();
        const ch = channel({ info: { backend, name: "can0" }, dbc: { name: "Old" } });
        const decoded = [];
        let finishOpen, finishClose;
        const closing = new Promise(resolve => { finishClose = resolve; });
        h.context.channels.set(1, ch);
        Object.assign(h.context, {
            appRunning: true, traceMode: "append", traceTabActive: false,
            traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(),
            traceSeenNoJ1939: false, traceSeenNoMsg: false,
            dbcMessageFor: (_handle, id) => { decoded.push([ch.dbc.name, id]); return null; },
            sigKeyCache: new Map(), pgnMapCache: new Map(),
            failedChannelCloses: new Map([[1, closing]]),
            invoke: () => new Promise(resolve => { finishOpen = resolve; }),
            log: (_level, message) => assert.fail(message),
        });
        const frame = sequence => ({
            sequence, channel_handle: 1, open_attempt: ch.opening.attempt,
            can_id: sequence, timestamp_ms: sequence, format: "fd", data: [], dlc: 0, signals: [],
        });
        const opening = h.context.openChannelByHandle(1, true);
        h.context.onCanFrameBatch([frame(1)]);
        ch.opening.failed = true;
        ch.error = "Disconnected";
        finishOpen({ name: "New" });
        await new Promise(setImmediate);
        h.context.onCanFrameBatch([frame(2)]);
        assert.deepEqual(decoded, []);
        finishClose();
        assert.equal(await opening, true);
        assert.equal(ch.open, false);
        assert.equal(ch.error, "Disconnected");
        assert.deepEqual(decoded, [["New", 1], ["New", 2]]);
        assert.deepEqual([...h.context.traceSeenCanIds], [1, 2]);
    });
}

test("retained frames follow signal names when the DBC changes during a reconnect", () => {
    const h = harness();
    h.context.dbcMessageFor = () => ({ signals: [{ name: "B" }, { name: "A" }, { name: "D" }] });
    const frame = { channel_handle: 1, can_id: 123, signals: [
        { name: "A", value: 10, raw: 1 }, { name: "B", value: 20, raw: 2 }, { name: "C", value: 30, raw: 3 },
    ] };
    assert.deepEqual(Array.from(h.context.interleaveFrameSignals(frame)), [20, 2, 10, 1, null, null]);
});

for (const mode of ["overwrite", "append"]) {
    test(`${mode}: live filtered traffic offers recovery and clearing filters restores it`, () => {
        const h = harness();
        const tbody = h.elements.get("trace-tbody");
        const history = [];
        tbody.appendChild = row => tbody.rows.push(row);
        Object.assign(h.context, {
            appRunning: true, traceMode: mode, traceTabActive: true, filtered: true,
            traceMaxRows: 2, traceSortCol: null, traceRowEls: new Map(), traceLastFrame: new Map(),
            traceAppendVisible: [], traceAppendOffsets: [0], traceAppendExpanded: new Map(),
            updateTraceAppendOffsets() {},
            renderAppendTraceViewport() { tbody.rows = Array.from(h.context.traceAppendVisible, h.context.buildTraceRow); },
            traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(),
            traceSeenNoMsg: false, traceSeenNoJ1939: false,
            signalValueEls: new Map(), signalRangeEls: new Map(),
            dbcMessageFor: () => null, traceKey: (handle, id) => `${handle}:${id}`,
            traceRowVisible: () => !h.context.filtered,
            refreshAppendTrace() {
                if (!h.context.filtered) {
                    h.context.traceLocalBuffer = history.slice(-2).reverse().map(canId => ({ canId }));
                }
            },
            buildTraceRow: entry => ({
                dataset: { handle: String(entry.channelHandle), canid: String(entry.canId), bytes: "[]" },
                style: { display: h.context.filtered ? "none" : "" },
            }),
            applyTraceSort() {}, destroyAllTracePlots() {}, syncFilteredHeaders() {}, scheduleAutoSave() {},
        });
        h.context.channels.set(1, channel({ open: true }));
        const event = id => {
            history.push(id);
            return { sequence: id, channel_handle: 1, can_id: id, timestamp_ms: id, data: [], dlc: 0, signals: [] };
        };
        h.context.onCanFrameBatch([event(1)]);
        assert.equal(h.title(), "All frames are hidden by filters");
        h.context.onCanFrameBatch([event(2), event(3)]);
        if (mode === "append") assert.equal(h.context.traceLocalBuffer.length, 0);
        h.context.filtered = false;
        h.context.applyTraceFilter();
        assert.equal(h.elements.get("trace-empty").hidden, true);
        assert.equal(tbody.rows.length, mode === "append" ? 2 : 3);
        assert.ok(tbody.rows.every(row => row.style.display !== "none"));
        if (mode === "append") {
            h.context.filtered = true;
            h.context.applyTraceFilter();
            h.context.onCanFrameBatch([event(4), event(5), event(6)]);
            assert.equal(h.context.traceLocalBuffer.length, 0);
            assert.equal(tbody.rows.length, 0);
            assert.equal(h.title(), "All frames are hidden by filters");
            h.context.filtered = false;
            h.context.applyTraceFilter();
            assert.deepEqual(tbody.rows.map(r => r.dataset.canid), ["6", "5"]);
            // Oversized visible batches must not render entries outside the buffer.
            h.context.onCanFrameBatch([event(7), event(8), event(9)]);
            assert.deepEqual(tbody.rows.map(r => r.dataset.canid), ["9", "8"]);
        }
    });
}
