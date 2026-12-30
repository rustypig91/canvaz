import { mockViewLookups } from "./view-lookup-fixture.mjs";
﻿import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

// Exercise the production functions in the single-file frontend with mocked
// Tauri IPC. No CAN driver or physical interface is needed for these scenarios.
const source = ts.createSourceFile("main.ts", readFileSync(new URL("../src/main.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
function harness(names, globals) {
    names = [...new Set([...names, "savedDbcMessage", "dbcMessageId", "simMessageSettings", "defaultSimFormat", "restoreSimMessageTransmission"])];
    if (names.includes("sendSimOnce")) names.push("simEntryStatus", "simMessageCommand");
    const functions = source.statements.filter(n => ts.isFunctionDeclaration(n) && names.includes(n.name?.text));
    assert.equal(functions.length, names.length);
    const constants = source.statements.filter(n => ts.isVariableStatement(n)
        && n.declarationList.declarations.some(d => d.name.getText(source) === "FD_LENGTHS"));
    const code = ts.transpileModule([...constants, ...functions].map(n => n.getText(source)).join("\n"), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    const context = vm.createContext({ restoringProject: false, selectedGhost: null, channelToggleTasks: new Map(), pendingPaneSignals: [], pendingSimMessages: [], startingCapture: null, startupFrames: [], startupEarlierFrames: new Map(), startupSignalFrames: new Map(), startupFirstFrameSequence: null, startupPreviousChannels: null, firstCaptureFrameSequence: 0, traceCaptureId: 0, stoppingCapture: null, traceMode: "overwrite", clearTraceSourceFrames() {}, updateQuickSend() {}, ...globals });
    mockViewLookups(context);
    context.dirtyPanes = new Set();
    context.getUdsSettings = () => undefined;
    context.traceFilterUdsTypes = null;
    context.traceFilterCanIdMask = null;
    context.udsAllFrames = false;
    context.getIsoTpSettings = () => undefined;
    context.resumeIsoTpChannel = async () => {};
    context.restoreUdsTargets = async () => {};
    context.updateUdsCaptureState = () => {};
    context.remapIsoTpChannel = () => {};
    vm.runInContext(code, context);
    return context;
}
const config = () => ({ name: "USB CAN", backend: "kvaser", dbc_path: "vehicle.dbc", bitrate: 500000, protocol: null, listen_only: false });

test("channel list renders DBC filenames and offline errors as text", async () => {
    const rows = [];
    const channelConfig = { ...config(), mode: "fd", protocol: "j1939", dbc_path: '/dbcs/engine "R&D" <rev>.dbc' };
    const control = { addEventListener() {} };
    const ctx = harness(["renderChannelList", "escapeHtml"], {
        statistics: { channelsChanged() {} },
        channels: new Map([[7, { config: channelConfig, info: channelConfig, available: true }]]),
        ghostChannels: [{ config: { ...channelConfig, backend: "CAN <adapter>" }, error: 'Driver "R&D" unavailable' }],
        selectedChannel: 7, channelName: () => channelConfig.name,
        updateSimTxStatus() {}, updateTraceEmptyState() {},
        document: {
            getElementById: id => id === "btn-remove-channel" ? null : ({ appendChild: row => rows.push(row.innerHTML) }),
            createElement: () => ({ ...control, dataset: {}, querySelector: () => control }),
        },
    });

    await ctx.renderChannelList();
    assert.equal(rows.length, 2);
    for (const row of rows) {
        assert.doesNotMatch(row, /500k|J1939|\bFD\b|ch-backend/);
        assert.ok(row.includes('title="/dbcs/engine &quot;R&amp;D&quot; &lt;rev&gt;.dbc"'));
        assert.ok(row.includes('>engine &quot;R&amp;D&quot; &lt;rev&gt;.dbc</span>'));
    }
    assert.ok(rows[1].includes('title="Driver &quot;R&amp;D&quot; unavailable"'));
    assert.ok(rows[1].includes('title="USB CAN · CAN &lt;adapter&gt;"'));
});

test("missing hardware still registers a normal channel and loads its DBC", async () => {
    const dbc = { messages: { 123: { id: 123, name: "Engine", signals: [] } } };
    const calls = [];
    const ctx = harness(["registerChannel", "loadChannelDbc"], {
        channels: new Map(), sigKeyCache: new Map(), pgnMapCache: new Map(),
        log: () => assert.fail("Offline registration must not log an error"),
        invoke: async (command) => {
            calls.push(command);
            if (command === "create_channel") return { handle: 7, backend: "kvaser", available: false };
            if (command === "parse_dbc") return dbc;
            assert.fail(command);
        },
    });
    const result = await ctx.registerChannel(config());
    assert.equal(result.handle, 7);
    assert.equal(ctx.channels.get(7).dbc, dbc);
    assert.equal(ctx.channels.get(7).available, false);
    assert.equal(ctx.channels.get(7).open, false);
    assert.deepEqual(calls, ["create_channel", "parse_dbc"]);
});

test("Start reports missing interfaces and continues past failures to open other channels", async () => {
    const attempted = [], errors = [];
    const ctx = harness(["openConfiguredChannels"], {
        channels: new Map([[1, { available: false, config: {}, info: { name: "Missing" } }],
            [2, { available: true, info: {}, config: {} }], [3, { available: true, info: {}, config: {} }], [4, { available: false, info: { backend: "none" }, config: {} }]]),
        ghostChannels: [], refreshHardware: async () => true, renderChannelList: () => {},
        openChannelByHandle: async handle => { attempted.push(handle); return handle === 3; },
        log: (level, message) => errors.push({ level, message }),
    });
    assert.equal(await ctx.openConfiguredChannels(true), true);
    assert.deepEqual(attempted, [2, 3]);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].level, "error");
    assert.match(errors[0].message, /Missing.*interface not found/);
});

test("all missing channels keep capture stopped, with errors only on explicit Start", async () => {
    const errors = [];
    const ctx = harness(["openConfiguredChannels", "startApp", "finishStartingCapture"], {
        channels: new Map([[1, { available: false, config: {}, info: { name: "Missing" } }]]),
        ghostChannels: [], appRunning: false,
        refreshHardware: async () => true, renderChannelList: () => {},
        openChannelByHandle: () => assert.fail("Missing hardware must not be opened"),
        log: (level, message) => errors.push({ level, message }),
    });
    await ctx.startApp(false);
    assert.equal(errors.length, 0);
    await ctx.startApp();
    assert.equal(errors.length, 1);
    assert.equal(ctx.appRunning, false);
});

test("hardware refresh preserves offline channel data and reconnects the same handle", async () => {
    const ch = { config: config(), info: { backend: "kvaser", name: "USB CAN" }, dbc: { messages: {} }, open: false, available: false };
    let available = false;
    const ctx = harness(["refreshHardware"], {
        channels: new Map([[7, ch]]), ghostChannels: [], simEntries: new Map(), renderChannelList: () => {},
        invoke: async () => ({
            remapped: [{ old_handle: 7, new_handle: 7, backend: "kvaser", available }], first_frame_sequence: null,
        }),
        log: () => assert.fail("Hardware refresh must not report missing interfaces as errors"),
    });
    assert.equal(await ctx.refreshHardware(), true);
    assert.equal(ctx.channels.get(7).available, false);
    available = true;
    assert.equal(await ctx.refreshHardware(), true);
    assert.equal(ctx.channels.get(7).available, true);
    assert.equal(ctx.channels.get(7).dbc, ch.dbc);
    assert.equal(ctx.channels.get(7).config, ch.config);
    assert.equal(ctx.ghostChannels.length, 0);
});

test("saved plots and simulation settings restore while disconnected without transmitting", async () => {
    const signal = { name: "RPM", message_id: 123 };
    const message = { id: 123, name: "Engine", dlc: 8, signals: [signal] };
    const added = [];
    const ctx = harness(["restoreProjectEntries"], {
        channels: new Map([[7, { available: false, open: false, dbc: { messages: { 123: message } } }]]),
        pendingPaneSignals: [[{ channel: "kvaser:USB CAN", message_id: 123, signal_name: "RPM" }]],
        pendingSimMessages: [{ channel: "kvaser:USB CAN", message_id: 123, period_ms: 100, running: true, signals: [{ name: "RPM", value: 900 }] }],
        plotPanes: [{ id: 1 }], simEntries: new Map(), msgEntryCounter: 0,
        idToHandle: () => 7,
        addSignalToPane: async (pane, handle, sig) => added.push({ pane, handle, sig }),
        document: { getElementById: () => ({ appendChild: () => {} }) },
        createSimEntryEl: () => ({}), renderSimEntries: () => {}, updateSignalHighlights: () => {},
        invoke: () => assert.fail("Restoration must not transmit or open hardware"),
    });
    await ctx.restoreProjectEntries();
    assert.equal(added.length, 1);
    assert.equal(added[0].handle, 7);
    assert.equal(added[0].sig, signal);
    const entry = [...ctx.simEntries.values()][0];
    assert.equal(entry.signals[0].value, 900);
    assert.equal(entry.running, true);
    assert.equal(entry.periodicHandle, null);
    assert.equal(ctx.pendingPaneSignals.length, 0);
    assert.equal(ctx.pendingSimMessages.length, 0);
});

test("unreadable DBC preserves saved entries and retries restoration without duplicating entries", async () => {
    const signal = { name: "RPM", message_id: 123 };
    const savedSignal = { channel: "kvaser:USB CAN", message_id: 123, signal_name: "RPM" };
    const savedMessage = { channel: "kvaser:USB CAN", message_id: 123, period_ms: 100, running: true, signals: [{ name: "RPM", value: 900 }] };
    const added = [];
    const channel = { open: false, available: false, dbc: null };
    const ctx = harness(["restoreProjectEntries"], {
        channels: new Map([[7, channel]]), pendingPaneSignals: [[savedSignal]], pendingSimMessages: [savedMessage],
        plotPanes: [{ id: 1 }], simEntries: new Map(), msgEntryCounter: 0,
        idToHandle: () => 7, addSignalToPane: async (...args) => added.push(args),
        document: { getElementById: () => ({ appendChild: () => {} }) },
        createSimEntryEl: () => ({}), renderSimEntries: () => {}, updateSignalHighlights: () => {},
    });
    await ctx.restoreProjectEntries();
    assert.equal(ctx.pendingPaneSignals[0][0], savedSignal);
    assert.equal(ctx.pendingSimMessages[0], savedMessage);
    assert.equal(added.length, 0);
    assert.equal(ctx.simEntries.size, 0);

    channel.dbc = { messages: { 123: { id: 123, name: "Engine", dlc: 8, signals: [signal] } } };
    await ctx.restoreProjectEntries();
    await ctx.restoreProjectEntries();
    assert.equal(added.length, 1);
    assert.equal(ctx.simEntries.size, 1);
    assert.equal([...ctx.simEntries.values()][0].signals[0].value, 900);
    assert.equal(ctx.pendingPaneSignals.length, 0);
    assert.equal(ctx.pendingSimMessages.length, 0);
});

test("saving partially restored panes retains both pending and visible signals after closing a pane", () => {
    const saved = { channel: "kvaser:USB CAN", message_id: 123, signal_name: "RPM" };
    const pane = id => ({ id, series: new Map(), chart: { destroy() {} }, el: { remove() {} } });
    const remaining = pane("remaining");
    remaining.series.set("speed", { signalName: "Speed", channel: 7, messageId: 456 });
    const filters = Object.fromEntries([
        "Channels", "CanIds", "MsgNames", "Dir", "Formats", "Pgns", "Prios", "Sas", "Das", "Broadcast",
        "DlcMin", "DlcMax", "CycleMin", "CycleMax", "Data",
    ].map(name => [`traceFilter${name}`, null]));
    const ctx = harness(["buildProject", "closePlotPane"], {
        ...filters, channels: new Map(), ghostChannels: [], simEntries: new Map([["raw", {
            kind: "raw", channel: 0, pendingChannelId: "pcan:Missing", canId: 1,
            isExtended: false, dlc: 1, data: [0], periodMs: 100, running: false,
        }]]),
        plotPanes: [pane("closed"), remaining], pendingPaneSignals: [[], [saved]], pendingSimMessages: [],
        handleToId: () => "kvaser:USB CAN", updateSignalHighlights() {}, scheduleAutoSave() {},
        traceDataFormat: "hex", traceMaxRows: 100, windowSizeSec: 10, traceColOrder: [], traceColHidden: new Set(),
    });
    ctx.closePlotPane("closed");
    const project = ctx.buildProject();
    assert.equal(project.plot_panes.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(project.plot_panes[0].signals)), [saved,
        { signal_name: "Speed", channel: "kvaser:USB CAN", message_id: 456, message_is_extended: false }]);
    assert.equal(project.simulate_raw_frames[0].channel, "pcan:Missing");
});

test("saving and reopening with a partial DBC retains values and generators for missing simulation signals", async () => {
    const keep = { name: "Keep", min: 0 }, temporary = { name: "Temporary", min: 0 };
    const generator = { mode: "counter" };
    const channel = { info: { backend: "socketcand", name: "can://localhost/can0" }, config: config(),
        dbc: { messages: { 123: { id: 123, name: "Engine", dlc: 2, signals: [keep] } } } };
    const filters = Object.fromEntries([
        "Channels", "CanIds", "MsgNames", "Dir", "Formats", "Pgns", "Prios", "Sas", "Das", "Broadcast",
        "DlcMin", "DlcMax", "CycleMin", "CycleMax", "Data",
    ].map(name => [`traceFilter${name}`, null]));
    const ctx = harness(["restoreProjectEntries", "buildProject", "reconcileSimMessages"], {
        ...filters, channels: new Map([[7, channel]]), ghostChannels: [], simEntries: new Map(),
        plotPanes: [], msgEntryCounter: 0,
        pendingSimMessages: [{ channel: "remote", message_id: 123, message_is_extended: false, period_ms: 100, running: true, signals: [
            { name: "Keep", value: 3 }, { name: "Temporary", value: 12, generator },
        ] }],
        idToHandle: () => 7, handleToId: () => "remote",
        document: { getElementById: () => ({ appendChild() {}, querySelector: () => null }) },
        createSimEntryEl: () => ({}), renderSimEntries() {}, updateSignalHighlights() {}, log() {},
        simDefaultValue: sig => sig.min,
        traceDataFormat: "hex", traceMaxRows: 100, windowSizeSec: 10, traceColOrder: [], traceColHidden: new Set(),
    });
    await ctx.restoreProjectEntries();
    const entry = [...ctx.simEntries.values()][0];
    assert.equal(entry.signals.length, 1);
    entry.signals[0].value = 7;
    const project = JSON.parse(JSON.stringify(ctx.buildProject()));
    assert.equal(project.simulate_messages[0].signals.length, 2);
    assert.equal(project.simulate_messages[0].message_is_extended, false);
    ctx.simEntries.clear();
    ctx.pendingSimMessages = project.simulate_messages;
    await ctx.restoreProjectEntries();
    channel.dbc.messages[123].signals = [keep, temporary];
    ctx.reconcileSimMessages(7);
    const restored = [...ctx.simEntries.values()][0];
    assert.equal(restored.signals[0].value, 7);
    assert.equal(restored.signals[1].value, 12);
    assert.deepEqual(restored.signals[1].gen, generator);
    assert.equal(restored.running, true);
    assert.equal(restored.unresolvedSignals.length, 0);
});

test("a DBC frame format change disarms a saved or reconnecting simulation", async () => {
    const message = { id: 123, name: "Engine", dlc: 8, frame_format: "fd", signals: [] };
    const channel = { dbc: { messages: { 123: message } } };
    const ctx = harness(["restoreProjectEntries", "reconcileSimMessages"], {
        channels: new Map([[7, channel]]), pendingPaneSignals: [], simEntries: new Map(), msgEntryCounter: 0,
        pendingSimMessages: [
            { channel: "can", message_id: 123, format: "classical", running: true, period_ms: 100, signals: [] },
            { channel: "can", message_id: 123, format: "fd", brs: true, running: true, period_ms: 200, signals: [] },
        ],
        idToHandle: () => 7,
        document: { getElementById: () => ({ appendChild() {}, querySelector: () => null }) },
        createSimEntryEl: () => ({}), renderSimEntries() {}, updateSignalHighlights() {},
    });
    await ctx.restoreProjectEntries();
    const [changed, unchanged] = ctx.simEntries.values();
    assert.equal(changed.format, "fd");
    assert.equal(changed.running, false);
    assert.match(changed.txError, /DBC frame format changed/);
    assert.equal(unchanged.running, true);
    assert.equal(unchanged.brs, true);

    message.frame_format = "classical";
    ctx.reconcileSimMessages(7);
    assert.equal(unchanged.format, "classical");
    assert.equal(unchanged.running, false);
    assert.equal(unchanged.brs, false);
    assert.match(unchanged.txError, /DBC frame format changed/);
});

test("plot restoration autosaves retain unresolved entries in this pane and later panes", async () => {
    const restored = { channel: "kvaser:USB CAN", message_id: 123, signal_name: "RPM" };
    const missing = { channel: "pcan:Missing", message_id: 456, signal_name: "Speed" };
    const snapshots = [];
    const ctx = harness(["restoreProjectEntries"], {
        channels: new Map([[7, { dbc: { messages: { 123: { signals: [{ name: "RPM", message_id: 123 }] } } } }]]),
        pendingPaneSignals: [[restored, missing], [missing]], pendingSimMessages: [],
        plotPanes: [{ id: 1 }, { id: 2 }],
        idToHandle: id => id === restored.channel ? 7 : undefined,
        // Production addSignalToPane schedules autosave after inserting its series.
        addSignalToPane: async () => snapshots.push(JSON.parse(JSON.stringify(ctx.pendingPaneSignals))),
    });
    await ctx.restoreProjectEntries();
    assert.deepEqual(snapshots, [[[missing], [missing]]]);
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.pendingPaneSignals)), [[missing], [missing]]);
});

test("closing a pane during history loading keeps restoration attached to the remaining panes", async () => {
    const signal = { name: "RPM", message_id: 123 };
    const saved = { channel: "kvaser:USB CAN", message_id: 123, signal_name: "RPM" };
    const missing = { channel: "pcan:Missing", message_id: 456, signal_name: "Speed" };
    const pane = id => ({ id, chart: { destroy() {} }, el: { remove() {} } });
    const first = pane("first"), second = pane("second");
    const added = [];
    let finishHistory;
    const history = new Promise(resolve => { finishHistory = resolve; });
    const ctx = harness(["restoreProjectEntries", "closePlotPane"], {
        channels: new Map([[7, { dbc: { messages: { 123: { signals: [signal] } } } }]]),
        plotPanes: [first, second], pendingPaneSignals: [[saved, { ...saved }], [saved, missing]],
        idToHandle: id => id === saved.channel ? 7 : undefined,
        addSignalToPane: async target => { added.push(target.id); if (target === first) await history; },
        updateSignalHighlights() {}, scheduleAutoSave() {},
    });
    const restoring = ctx.restoreProjectEntries();
    ctx.closePlotPane("first");
    finishHistory();
    await restoring;
    assert.deepEqual(added, ["first", "second"]);
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.pendingPaneSignals)), [[missing]]);
});

test("overlapping restoration consumes each signal once and retains unresolved entries", async () => {
    const saved = name => ({ channel: "kvaser:USB CAN", message_id: 123, signal_name: name });
    const first = saved("RPM"), second = saved("Speed"), missing = saved("Missing");
    const added = [];
    let finishHistory;
    const history = new Promise(resolve => { finishHistory = resolve; });
    const ctx = harness(["restoreProjectEntries"], {
        channels: new Map([[7, { dbc: { messages: { 123: { signals: [
            { name: "RPM", message_id: 123 }, { name: "Speed", message_id: 123 },
        ] } } } }]]),
        plotPanes: [{ id: 1 }], pendingPaneSignals: [[first, second, missing]],
        idToHandle: () => 7,
        addSignalToPane: async (_pane, _handle, signal) => {
            added.push(signal.name);
            if (signal.name === "RPM") await history;
        },
    });
    const restoring = ctx.restoreProjectEntries();
    await ctx.restoreProjectEntries();
    finishHistory();
    await restoring;
    assert.deepEqual(added, ["RPM", "Speed"]);
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.pendingPaneSignals)), [[missing]]);
});

test("history completion skips closed charts and continues restoring the remaining pane", async () => {
    const signal = { name: "RPM", message_id: 123 };
    const saved = { channel: "kvaser:USB CAN", message_id: 123, signal_name: "RPM" };
    const pane = id => ({ id, series: new Map(), destroyed: false,
        chart: { destroy() {} }, el: { remove() {} } });
    const first = pane("first"), second = pane("second");
    first.chart.destroy = () => { first.destroyed = true; };
    let finishHistory;
    const history = new Promise(resolve => { finishHistory = resolve; });
    const rendered = [];
    const ctx = harness(["restoreProjectEntries", "addSignalToPane", "mergePlotHistory", "loadPlotSeriesHistory", "closePlotPane"], {
        channels: new Map([[7, { dbc: { messages: { 123: { signals: [signal] } } } }]]),
        plotPanes: [first, second], pendingPaneSignals: [[saved], [saved]], viewPaused: false,
        idToHandle: () => 7, plotKey: () => "rpm", pickPlotColor: () => "red", appStartTime: 0,
        invoke: async () => history,
        syncDatasets: target => {
            assert.equal(target.destroyed, false, "Must not update a destroyed chart");
            rendered.push(target.id);
        },
        updateSignalHighlights() {}, scheduleAutoSave() {},
    });
    const restoring = ctx.restoreProjectEntries();
    ctx.closePlotPane("first");
    finishHistory([{ sequence: 1, timestamp_ms: 1000, value: 900 }]);
    await restoring;
    assert.deepEqual(rendered, ["second"]);
    assert.equal(second.series.get("rpm").lastValue, 900);
    assert.equal(ctx.pendingPaneSignals.length, 0);
});

test("Start preserves duplicate offline channels, dependent entries and saved IDs until reconnection", async () => {
    for (const reverse of [false, true]) {
        const original = { config: config(), info: { backend: "kvaser", name: "USB CAN" }, dbc: { messages: {} }, open: false };
        const message = { id: 123, name: "Engine", dlc: 8, signals: [] };
        const duplicate = { config: { ...config(), backend: "pcan", bitrate: 250000 }, info: { backend: "pcan", name: "USB CAN" }, dbc: { messages: { 123: message } }, open: false };
        const entries = [[7, original], [8, duplicate]];
        const simulated = { kind: "message", channel: 8, messageId: 123, signals: [], running: false };
        const raw = { kind: "raw", channel: 8, running: false };
        const plotted = { channel: 8, data: [] };
        const pane = { series: new Map([["rpm", plotted]]), chart: { options: { scales: { x: {} } }, update: () => {} } };
        let reconnected = false;
        const opened = [];
        const element = { value: "", querySelector: () => null, classList: { add: () => {} } };
        const ctx = harness(["refreshHardware", "registerChannel", "handleToId", "idToHandle", "openConfiguredChannels", "startApp", "finishStartingCapture", "reconcileSimMessages"], {
            channels: new Map(reverse ? entries.reverse() : entries), ghostChannels: [], renderChannelList: () => {},
            simEntries: new Map([["message", simulated], ["raw", raw]]), plotPanes: [pane],
            document: { getElementById: () => element },
            appRunning: false, appStartTime: 0, traceFilterMsgNames: null,
            signalLastValues: new Map(), signalLastRaw: new Map(), signalLastSequences: new Map(), signalMinValues: new Map(), signalMaxValues: new Map(),
            viewPaused: false, sidebarSnapshot: null, windowSizeSec: 10,
            renderDbcTree: () => {}, updatePauseViewBtn: () => {}, setPaneCursors: () => {}, clearPaneZoom: () => {},
            updateSimTxStatus() {}, restoreProjectEntries: async () => {}, clearTrace: () => {}, startScrollLoop: () => {}, startBusStatsPoll: () => {}, log: () => {},
            openChannelByHandle: async handle => { opened.push(handle); return true; },
            invoke: async (command) => {
                if (command === "finish_capture_start") return { started_ms: Date.now(), capture_id: 1 };
                if (command === "reload_backends") return {
                    first_frame_sequence: 1,
                    remapped: [
                        { old_handle: 7, new_handle: 7, backend: "kvaser", available: true },
                        { old_handle: 8, new_handle: reconnected ? 8 : 7, backend: reconnected ? "pcan" : "kvaser", available: true },
                    ],
                };
                assert.fail(command);
            },
        });
        await ctx.startApp();
        assert.equal(ctx.firstCaptureFrameSequence, 1);
        assert.deepEqual(opened, [7]);
        assert.equal(ctx.channels.size, 2);
        assert.equal(ctx.channels.get(7).config, original.config);
        assert.equal(ctx.channels.get(7).dbc, original.dbc);
        assert.equal(ctx.channels.get(8).config, duplicate.config);
        assert.equal(ctx.channels.get(8).dbc, duplicate.dbc);
        assert.equal(ctx.channels.get(8).available, false);
        assert.equal(ctx.channels.get(8).error, "Resolves to an already-configured channel");
        assert.equal(ctx.ghostChannels.length, 0);
        assert.equal(duplicate.config.backend, "pcan");
        assert.equal(ctx.simEntries.get("message"), simulated);
        for (const entry of [simulated, raw, plotted]) {
            assert.equal(ctx.handleToId(entry.channel), "pcan:USB CAN");
            assert.equal(ctx.idToHandle(ctx.handleToId(entry.channel)), 8);
        }
        reconnected = true;
        assert.equal(await ctx.refreshHardware(), true);
        assert.equal(ctx.channels.get(8).available, true);
        assert.equal(ctx.channels.get(8).error, null);
        assert.equal(ctx.channels.get(8).dbc, duplicate.dbc);
        assert.equal(ctx.idToHandle("pcan:USB CAN"), 8);
    }
});

test("one-shot simulation sends only on an open channel and preserves offline settings", async () => {
    for (const kind of ["message", "raw"]) {
        const entry = { kind, channel: 7, messageId: 123, canId: 123, data: [1, 2, 3], dlc: 2, format: "classical", isExtended: true, running: true, periodicHandle: null };
        const before = structuredClone(entry);
        const calls = [], warnings = [];
        const ctx = harness(["sendSimOnce", "simFormatError"], {
            appRunning: true, simEntries: new Map([["entry", entry]]),
            channels: new Map([[7, { open: false, config: { mode: "classical" } }]]),
            invoke: async (command, args) => calls.push({ command, args }),
            log: (level, message) => warnings.push({ level, message }),
            simSignalValues: () => ({ RPM: 900 }), simGenerators: () => [],
        });
        await ctx.sendSimOnce("entry");
        assert.equal(calls.length, 0);
        assert.equal(warnings[0].level, "warn");
        assert.deepEqual(entry, before);
        ctx.channels.get(7).open = true;
        await ctx.sendSimOnce("entry");
        assert.equal(calls.length, 1);
        assert.equal(calls[0].command, kind === "message" ? "send_message" : "send_frame");
        assert.equal(calls[0].args.cmd.channel_handle, 7);
        if (kind === "raw") assert.deepEqual(calls[0].args.cmd.data, [1, 2]);
        ctx.channels.get(7).config.listen_only = true;
        assert.match(await ctx.sendSimOnce("entry"), /listen-only/);
        assert.equal(calls.length, 1);
    }
});

test("backend migration preserves pending entries until their DBC becomes readable", async () => {
    const signal = { name: "RPM", message_id: 123 };
    const savedSignal = { channel: "kvaser:USB CAN", message_id: 123, signal_name: "RPM" };
    const savedMessage = { channel: "kvaser:USB CAN", message_id: 123, period_ms: 100, signals: [{ name: "RPM", value: 900 }] };
    const unrelated = { channel: "pcan:Other", message_id: 456, signal_name: "Speed" };
    const added = [];
    const ctx = harness(["refreshHardware", "restoreProjectEntries", "idToHandle"], {
        channels: new Map([[7, { config: config(), info: { backend: "kvaser", name: "USB CAN" }, dbc: null, open: false }]]),
        ghostChannels: [], pendingPaneSignals: [[savedSignal, unrelated]], pendingSimMessages: [savedMessage],
        plotPanes: [{ id: 1 }], simEntries: new Map(), msgEntryCounter: 0,
        renderChannelList() {}, log: () => assert.fail("Refresh should succeed"),
        invoke: async () => ({
            remapped: [{ old_handle: 7, new_handle: 7, backend: "pcan", available: true }], first_frame_sequence: null,
        }),
        addSignalToPane: async (...args) => added.push(args),
        document: { getElementById: () => ({ appendChild() {} }) },
        createSimEntryEl: () => ({}), renderSimEntries() {}, updateSignalHighlights() {},
    });
    await ctx.refreshHardware();
    await ctx.restoreProjectEntries();
    assert.equal(savedSignal.channel, "pcan:USB CAN");
    assert.equal(savedMessage.channel, "pcan:USB CAN");
    assert.equal(unrelated.channel, "pcan:Other");
    assert.equal(added.length, 0);
    ctx.channels.get(7).dbc = { messages: { 123: { id: 123, name: "Engine", dlc: 8, signals: [signal] } } };
    await ctx.restoreProjectEntries();
    assert.equal(added.length, 1);
    assert.equal(added[0][1], 7);
    assert.equal(ctx.simEntries.size, 1);
    assert.equal([...ctx.simEntries.values()][0].signals[0].value, 900);
    assert.equal(ctx.pendingPaneSignals[0].length, 1);
    assert.equal(ctx.pendingPaneSignals[0][0], unrelated);
    assert.equal(ctx.pendingSimMessages.length, 0);
});

test("raw simulation keeps a ghost channel id and reconnects when hardware appears", async () => {
    const ghostConfig = { ...config(), backend: "pcan", dbc_path: null };
    const raw = {
        kind: "raw", channel: 0, pendingChannelId: "pcan:USB CAN",
        canId: 123, isExtended: false, dlc: 2, data: [1, 2],
        periodMs: 100, running: true, periodicHandle: null,
    };
    let rendered = 0;
    const ctx = harness(["refreshHardware", "registerChannel", "loadChannelDbc", "idToHandle"], {
        channels: new Map(), ghostChannels: [{ config: ghostConfig, error: "duplicate" }],
        simEntries: new Map([["raw", raw]]), pendingPaneSignals: [], pendingSimMessages: [],
        sigKeyCache: new Map(), pgnMapCache: new Map(),
        renderChannelList() {}, renderSimEntries: () => { rendered++; }, log: () => assert.fail("Refresh should succeed"),
        invoke: async command => {
            if (command === "reload_backends") return { remapped: [], first_frame_sequence: null };
            if (command === "create_channel") return { handle: 8, backend: "pcan", available: true };
            assert.fail(command);
        },
    });
    await ctx.refreshHardware();
    assert.equal(ctx.ghostChannels.length, 0);
    assert.equal(raw.channel, 8);
    assert.equal(raw.pendingChannelId, undefined);
    assert.equal(rendered, 1);
});

function assignmentHarness(confirmed = true, fail = false) {
    const channel = name => ({ info: { backend: "kvaser", name }, config: { ...config(), name }, available: true, dbc: { messages: {} } });
    const calls = [];
    const ctx = harness(["changeChannelAssignment", "handleToId", "channelName"], {
        channels: new Map([[1, channel("CAN A")], [2, channel("CAN B")]]),
        simEntries: new Map(), crypto: { randomUUID: () => "unassigned-id" },
        showConfirm: async () => confirmed, log() {},
        invoke: async (command, args) => { calls.push({ command, args }); if (fail) throw Error("failed"); return args.assignments.map(([, i]) => i.backend !== "none"); },
    });
    return { ctx, calls };
}

test("hardware reassignment requires confirmation and preserves channels when cancelled", async () => {
    const { ctx, calls } = assignmentHarness(false);
    assert.equal(await ctx.changeChannelAssignment(1, { backend: "kvaser", name: "CAN B" }), false);
    assert.equal(calls.length, 0);
    assert.equal(ctx.channels.get(1).info.name, "CAN A");
    assert.equal(ctx.channels.get(2).info.name, "CAN B");
});

test("confirmed reassignment detaches the previous owner and preserves data and pending references", async () => {
    const { ctx, calls } = assignmentHarness();
    const oldDbc = ctx.channels.get(2).dbc;
    ctx.pendingPaneSignals = [[{ channel: "kvaser:CAN A" }, { channel: "kvaser:CAN B" }]];
    assert.equal(await ctx.changeChannelAssignment(1, { backend: "kvaser", name: "CAN B" }), true);
    assert.equal(calls.length, 1);
    assert.equal(ctx.channels.get(1).info.name, "CAN B");
    assert.equal(ctx.channels.get(2).info.backend, "none");
    assert.equal(ctx.channels.get(2).available, false);
    assert.equal(ctx.channels.get(2).config.display_name, undefined);
    assert.equal(ctx.channelName(2), "Unassigned");
    assert.equal(ctx.channels.get(2).dbc, oldDbc);
    assert.equal(ctx.pendingPaneSignals[0][0].channel, "kvaser:CAN B");
    assert.equal(ctx.pendingPaneSignals[0][1].channel, "none:unassigned-id");
});

test("Unassigned persists a distinct identity and can be reassigned to hardware", async () => {
    const { ctx } = assignmentHarness();
    assert.equal(await ctx.changeChannelAssignment(1, null), true);
    assert.equal(ctx.handleToId(1), "none:unassigned-id");
    assert.equal(ctx.channels.get(1).config.backend, "none");
    assert.equal(ctx.channels.get(1).config.display_name, undefined);
    assert.equal(ctx.channelName(1), "Unassigned");
    assert.equal(await ctx.changeChannelAssignment(1, { backend: "pcan", name: "CAN C" }), true);
    assert.equal(ctx.handleToId(1), "pcan:CAN C");
    assert.equal(ctx.channels.get(1).available, true);
});

test("failed assignment leaves both channel configurations intact", async () => {
    const { ctx } = assignmentHarness(true, true);
    assert.equal(await ctx.changeChannelAssignment(1, { backend: "kvaser", name: "CAN B" }), false);
    assert.equal(ctx.channels.get(1).info.name, "CAN A");
    assert.equal(ctx.channels.get(2).info.name, "CAN B");
});
