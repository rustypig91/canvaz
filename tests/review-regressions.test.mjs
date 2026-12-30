import { mockViewLookups } from "./view-lookup-fixture.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = ts.createSourceFile("main.ts", readFileSync(new URL("../src/main.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
function harness(names, globals = {}) {
    names = [...new Set([...names, "defaultSimFormat", "restoreSimMessageTransmission", "simFormatControls", "simFormatError", "canRegisterSim"])];
    if (names.includes("sendSimOnce")) names.push("simEntryStatus", "simMessageCommand");
    if (names.includes("createSimEntryEl")) names.push("simNameField", "simSendOnceControl", "bindSimSendOnce");
    if (names.includes("onCanFrameBatch")) {
        names.push("applyTraceEntries", "appendTraceEntries");
        if (!globals.refreshSidebarValues) names.push("refreshSidebarValues");
    }
    if (names.includes("applyTraceEntries") && !names.includes("traceKey")) names.push("traceKey");
    if (names.some(name => ["applyTraceEntries", "updateTraceRowEl", "resumeFromPause"].includes(name))) names.push("updateTraceCount");
    if (names.includes("renderDbcTree")) names.push("fmtId");
    if (names.includes("renderDbcTree") || names.includes("expandTraceRow")) names.push("inspectButton");
    if (names.includes("traceFormatLabel")) names.push("traceFormatKey", "traceFormatName");
    if (names.includes("updateTraceDataCell")) names.push("traceIsoTpPreview");
    if (names.includes("finishStoppingCapture") && !names.includes("plotWindowEnd")) names.push("plotWindowEnd");
    if (names.includes("snapshotPlotPanes") || names.includes("toggleTracePlot")) names.push("plotWindowRange");
    if (names.some(name => ["openProject", "saveProject", "saveProjectAs"].includes(name))) {
        names.push("rememberProject", "setRecentProjects", "recentProjectPaths");
    }
    const constants = source.statements.filter(n => ts.isVariableStatement(n)
        && n.declarationList.declarations.some(d => ["FD_LENGTHS", "MAX_HIGHLIGHT_BYTES"].includes(d.name.getText(source))));
    const functions = source.statements.filter(n => ts.isFunctionDeclaration(n) && names.includes(n.name?.text));
    assert.equal(functions.length, names.length);
    const code = ts.transpileModule([...constants, ...functions].map(n => n.getText(source)).join("\n").replaceAll("import.meta.env.DEV", "false"), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    const context = vm.createContext({
        statistics: { resetTiming() {} }, renderRecentProjects() {}, async savePreferences() { return true; },
        failedSessionSave: null,
        channelToggleTasks: new Map(), selectedGhost: null, resumeIsoTpChannel: async () => {},
        log() {}, clearTraceSourceFrames() {}, updateUdsCaptureState() {}, firstCaptureFrameSequence: 0, startupFirstFrameSequence: null, startupPreviousChannels: null,
        channelDialogGeneration: 0, traceColHidden: new Set(), traceCounts: new Map(), traceRowEls: new Map(), preferences: {},
        traceReducedMotion: { matches: false },
        nextChannelOpenAttempt: 0, traceAppendRenderPending: false, tracePendingAppend: [], traceSeenNoMsg: false,
        lastTraceSequence: 0, clearedTraceSequence: 0, pendingTraceClear: null, traceCaptureId: 0, viewPaused: false, signalLastSequences: new Map(),
        appStartTime: 0, stoppedPlotWindowEnd: 0, plotPanes: [], tracePlots: new Map(), tracePlotPause: null,
        traceMode: "overwrite", tipTarget: null, traceEntryVisible: () => true, queueAppendTraceRender() {},
        traceLocalBuffer: [], traceHistorySearchGeneration: null, traceHistoryFilter: () => null, refreshAppendTrace() {},
        setupAppendTraceViewport() {}, resetAppendTraceViewport() {}, setupTraceFrameHover() {}, updateQuickSend() {},
        simSendFeedback: new Map(), applyUdsSettings: async () => {}, restoreUdsTargets: async () => {},
        applyIsoTpSettings() {}, disarmIsoTpSchedules() {}, remapIsoTpChannel() {}, getIsoTpSettings: () => undefined, ...globals,
    });
    mockViewLookups(context);
    for (const channel of context.channels?.values() ?? []) channel.config ??= {};
    vm.runInContext(code, context);
    return context;
}
function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}
function simHarness(invoke) {
    const entry = { kind: "raw", channel: 1, canId: 0x123, isExtended: false, dlc: 1, data: [0], periodMs: 100, running: false, periodicHandle: null };
    const ctx = harness(["startSim", "sendSimOnce", "stopSim", "queueSimOperation", "removeSimEntry", "updateRunningSim"], {
        invoke, simEntries: new Map([["raw", entry]]), channels: new Map([[1, { open: true, config: { mode: "fd" } }]]), appRunning: true,
        document: { querySelector: () => null }, scheduleAutoSave() {}, updateSimTxStatus() {}, updateSignalHighlights() {},
    });
    return { ctx, entry };
}

test("Stop waits for delayed Start and removes its returned handle", async () => {
    const added = deferred(), entered = deferred(), removed = [];
    const { ctx, entry } = simHarness(async (command, args) => {
        if (command === "add_periodic_frame") { entered.resolve(); return added.promise; }
        assert.equal(command, "remove_periodic");
        removed.push(args.cmd.periodic_handle);
    });
    const starting = ctx.startSim("raw");
    await entered.promise;
    const stopping = ctx.stopSim("raw");
    added.resolve(42);
    await Promise.all([starting, stopping]);
    assert.deepEqual(removed, [42]);
    assert.equal(entry.running, false);
    assert.equal(entry.periodicHandle, null);
});

test("removing an entry during Start cleans up the backend periodic", async () => {
    const added = deferred(), entered = deferred(), calls = [];
    const { ctx } = simHarness(async command => {
        calls.push(command);
        if (command === "add_periodic_frame") { entered.resolve(); return added.promise; }
    });
    const starting = ctx.startSim("raw");
    await entered.promise;
    const removing = ctx.removeSimEntry("raw");
    added.resolve(9);
    await Promise.all([starting, removing]);
    assert.deepEqual(calls, ["add_periodic_frame", "remove_periodic"]);
    assert.equal(ctx.simEntries.size, 0);
});

test("failed Stop retains the handle and allows retry", async () => {
    let fail = true;
    const { ctx, entry } = simHarness(async command => {
        if (command === "add_periodic_frame") return 42;
        if (fail) throw new Error("temporary failure");
    });
    await ctx.startSim("raw");
    await assert.rejects(ctx.stopSim("raw"));
    assert.equal(entry.running, true);
    assert.equal(entry.periodicHandle, 42);
    fail = false;
    await ctx.stopSim("raw");
    assert.equal(entry.periodicHandle, null);
});

test("Start/Stop/Start keeps exactly one registered periodic", async () => {
    const added = deferred(), entered = deferred(), active = new Set();
    let next = 0;
    const { ctx, entry } = simHarness(async (command, args) => {
        if (command === "remove_periodic") { active.delete(args.cmd.periodic_handle); return; }
        const handle = ++next;
        if (handle === 1) { entered.resolve(); await added.promise; }
        active.add(handle);
        return handle;
    });
    const first = ctx.startSim("raw");
    await entered.promise;
    const stop = ctx.stopSim("raw"), second = ctx.startSim("raw");
    added.resolve();
    await Promise.all([first, stop, second]);
    assert.deepEqual([...active], [2]);
    assert.equal(entry.periodicHandle, 2);
    assert.equal(entry.running, true);
});

test("a failed in-flight update cannot restart an entry after Stop", async () => {
    const update = deferred(), entered = deferred(), calls = [];
    const { ctx, entry } = simHarness(async command => {
        calls.push(command);
        if (command === "add_periodic_frame") return 1;
        if (command === "update_periodic_frame") { entered.resolve(); return update.promise; }
    });
    await ctx.startSim("raw");
    const updating = ctx.updateRunningSim("raw");
    await entered.promise;
    const stopping = ctx.stopSim("raw");
    update.reject(new Error("update failed"));
    await Promise.all([updating, stopping]);
    assert.deepEqual(calls, ["add_periodic_frame", "update_periodic_frame", "remove_periodic"]);
    assert.equal(entry.running, false);
    assert.equal(entry.periodicHandle, null);
});

test("failed Save As preserves the old path and unsaved state", async () => {
    const ctx = harness(["saveProjectAs", "ensureCanvazExt"], {
        dialogSave: async () => "new.canvaz", projectPath: "old.canvaz", projectDirty: true, projectRevision: 0,
        buildProject: () => ({}), updateWindowTitle() {}, persistLastProjectPath: () => assert.fail("must not persist a failed save"),
        invoke: async () => { throw new Error("disk full"); },
    });
    await ctx.saveProjectAs();
    assert.equal(ctx.projectPath, "old.canvaz");
    assert.equal(ctx.projectDirty, true);
    assert.equal(ctx.preferences.recentProjects, undefined);
});

test("edits made during Save As remain dirty after the write completes", async () => {
    const write = deferred(), entered = deferred();
    let value = 1;
    const ctx = harness(["saveProjectAs", "ensureCanvazExt"], {
        dialogSave: async () => "new.canvaz", projectPath: "old.canvaz", projectDirty: true, projectRevision: 0,
        buildProject: () => ({ value }), updateWindowTitle() {}, persistLastProjectPath() {}, invoke: () => { entered.resolve(); return write.promise; },
    });
    const saving = ctx.saveProjectAs();
    await entered.promise;
    value = 2;
    write.resolve();
    await saving;
    assert.equal(ctx.projectPath, "new.canvaz");
    assert.equal(ctx.projectDirty, true);
    assert.deepEqual([...ctx.preferences.recentProjects], ["new.canvaz"]);
});

for (const recentPath of [undefined, "other.canvaz"]) {
    test(`canceling ${recentPath ? "Open Recent" : "Open Project"} preserves unsaved work and project history`, async () => {
        let prompted = false;
        const history = ["current.canvaz", "other.canvaz"];
        const ctx = harness(["openProject"], {
            preferences: { recentProjects: [...history] }, projectDirty: true, projectPath: "current.canvaz",
            showConfirm: async () => { prompted = true; return false; },
            log: () => assert.fail("must not attempt loading after cancellation"),
        });
        await ctx.openProject(recentPath);
        assert.deepEqual(ctx.preferences.recentProjects, history);
        assert.equal(prompted, true);
        assert.equal(ctx.projectPath, "current.canvaz");
        assert.equal(ctx.projectDirty, true);
    });
}

test("Open Recent keeps a project when its filesystem cannot be accessed", async () => {
    const path = "/offline/project.canvaz";
    const errors = [];
    const ctx = harness(["openProject"], {
        preferences: { recentProjects: [path] }, projectDirty: false, projectRevision: 0,
        invoke: async () => { throw new Error("Permission denied"); },
        log: (level, message) => errors.push([level, message]),
    });
    await ctx.openProject(path);
    assert.deepEqual(ctx.preferences.recentProjects, [path]);
    assert.deepEqual(errors, [["error", "Load error: Error: Permission denied"]]);
});

test("Open Recent reports an apply failure after successfully reading the project", async () => {
    const path = "/removable/project.canvaz";
    const errors = [];
    const commands = [];
    let prompted = false;
    const ctx = harness(["openProject"], {
        preferences: { recentProjects: [path] }, projectDirty: false, projectRevision: 0,
        restoringProject: false, autoSaveTimer: null, structuredClone, responses: { updateActivity() {} },
        invoke: async command => {
            commands.push(command);
            return command === "file_exists" ? false : {};
        },
        applyProject: async () => { throw new Error("Backend reset failed"); },
        showConfirm: async () => { prompted = true; return true; },
        log: (level, message) => errors.push([level, message]),
    });
    await ctx.openProject(path);
    assert.deepEqual(errors, [["error", "Load error: Error: Backend reset failed"]]);
    assert.deepEqual(commands, ["load_project"]);
    assert.equal(prompted, false);
    assert.deepEqual(ctx.preferences.recentProjects, [path]);
});

test("a delayed bus sample cannot restore readings from a disabled or reopened channel", async () => {
    let poll;
    const pending = deferred();
    const channels = new Map([1, 2, 3].map(h => [h, { open: true, openAttempt: h }]));
    let displayed;
    const ctx = harness(["startBusStatsPoll"], {
        appRunning: true, busStatsTimer: null, channels, stopBusStatsPoll() {},
        statistics: { setRunning() {} }, setInterval(callback) { poll = callback; return 1; },
        invoke: () => pending.promise, renderBusStats(sample) { displayed = sample; },
    });
    ctx.startBusStatsPoll();
    const loading = poll();
    channels.get(1).open = false;
    channels.get(2).openAttempt = 4;
    pending.resolve([1, 2, 3].map(channel_handle => ({ channel_handle })));
    await loading;
    assert.deepEqual(displayed, [{ channel_handle: 3 }]);
});

test("opening the virtual project keeps the resolved session clean before the first edit", async () => {
    const example = JSON.parse(readFileSync(new URL("../examples/debug/virtual-can.canvaz", import.meta.url), "utf8"));
    for (const channel of example.channels) channel.dbc_path = "/projects/" + channel.dbc_path;
    let session;
    const armed = { ...example.simulate_messages[0], kind: "message", channel: 1, messageId: 256, periodMs: 100, dlc: 8, periodicHandle: null };
    const ctx = harness(["openProject", "saveProject", "scheduleAutoSave", "syncSavedSession", "queueSessionSave", "flushSessionAutosave",
        "startSim", "queueSimOperation"], {
        appRunning: true, channels: new Map([[1, { open: true, config: example.channels[0] }]]),
        simEntries: new Map([["command", armed]]), simSignalValues: () => ({}), simGenerators: () => ({}), updateSimTxStatus() {},
        dialogOpen: async () => "/projects/virtual-can.canvaz", structuredClone,
        projectDirty: false, projectRevision: 0, projectPath: null, restoringProject: false,
        autoSaveTimer: null, sessionFilePath: "/sessions/last-session.canvaz", sessionSaveQueue: Promise.resolve(),
        setTimeout, clearTimeout, persistLastProjectPath() {}, updateWindowTitle() {},
        applyProject: async project => { project.plot_panes[0].signals.splice(0); },
        buildProject: () => ({ ...example, trace_filters: { max_rows: 1000 } }),
        invoke: async (command, args) => {
            if (command === "load_project") return structuredClone(example);
            if (command === "add_periodic_message") return 42;
            if (command === "project_has_changes") return JSON.stringify(args.project) !== JSON.stringify(example);
            if (command === "save_project" && args.path === ctx.sessionFilePath) session = args.project;
        },
    });
    await ctx.openProject();
    assert.deepEqual([...ctx.preferences.recentProjects], ["/projects/virtual-can.canvaz"]);
    // Start and reconnect both register the already armed example schedules.
    await ctx.startSim("command");
    assert.equal(armed.periodicHandle, 42);
    await ctx.flushSessionAutosave();
    assert.equal(ctx.projectDirty, false);
    assert.deepEqual(session, example);
    await ctx.saveProject();
    await ctx.flushSessionAutosave();
    assert.deepEqual(session, ctx.buildProject(), "explicit Save also updates the restored project");
    ctx.buildProject = () => ({ ...example, trace_filters: { max_rows: 2000 } });
    ctx.scheduleAutoSave("change row limit");
    await ctx.flushSessionAutosave();
    assert.equal(ctx.projectDirty, true);
    assert.equal(session.trace_filters.max_rows, 2000);
});

test("session restore compares resolved DBC paths and still detects edits", async () => {
    const saved = "/projects/example.canvaz";
    for (const bitrate of [500000, 250000]) {
        const session = { channels: [{ dbc_path: "/projects/example.dbc", bitrate }] };
        const ctx = harness(["restoreLastSession"], {
            projectDirty: false, projectPath: null, sessionFilePath: null, lastProjectIndexPath: null,
            applyProject: async () => {}, updateWindowTitle() {},
            invoke: async (command, args) => {
                if (command === "get_app_data_dir") return "/sessions";
                if (command === "file_exists") return args.path === saved;
                if (command === "load_project") return session;
                if (command === "read_text_file") {
                    if (args.path.endsWith("last-project.txt")) return saved;
                    return JSON.stringify(args.path === saved
                        ? { channels: [{ dbc_path: "example.dbc", bitrate: 500000 }] } : session);
                }
                assert.equal(command, "project_has_changes");
                assert.equal(args.path, saved);
                assert.equal(args.project.channels[0].dbc_path, "/projects/example.dbc");
                return args.project.channels[0].bitrate !== 500000;
            },
        });
        await ctx.restoreLastSession();
        assert.equal(ctx.projectDirty, bitrate !== 500000);
    }
});

test("New Project keeps session saving and dirty tracking active for subsequent edits", async () => {
    const writes = [], timers = new Map();
    let nextTimer = 0, value = 0;
    let formats = ["FD · BRS"];
    const ctx = harness(["newProject", "scheduleAutoSave", "queueSessionSave", "flushSessionAutosave"], {
        startingCapture: null, stoppingCapture: null,
        sessionFilePath: "session.canvaz", projectPath: "old.canvaz", projectDirty: false, projectRevision: 0, restoringProject: false,
        autoSaveTimer: null, sessionSaveQueue: Promise.resolve(), appRunning: false, channels: new Map(), ghostChannels: [], plotPanes: [], pendingPaneSignals: [], pendingSimMessages: [], simEntries: new Map(),
        signalLastValues: new Map(), signalLastRaw: new Map(), signalMinValues: new Map(), signalMaxValues: new Map(),
        document: { getElementById: () => ({ innerHTML: "" }) },
        resetDiagnostics() {}, clearTrace() {}, updateWindowTitle() {}, refreshChannelList() {}, rebuildTraceColumns() {}, renderDbcTree() {},
        restoreTraceFilters: filters => { formats = filters.formats ?? null; },
        persistLastProjectPath: path => assert.equal(path, ""), buildProject: () => ({ value, trace_filters: { formats } }),
        setTimeout: fn => { timers.set(++nextTimer, fn); return nextTimer; }, clearTimeout: id => timers.delete(id),
        invoke: async (command, args) => { writes.push({ command, ...args }); },
    });
    await ctx.newProject();
    assert.ok(ctx.traceColHidden.has("udsType"));
    assert.equal(ctx.channelDialogGeneration, 1);
    assert.equal(ctx.sessionFilePath, "session.canvaz");
    assert.equal(ctx.projectPath, null);
    assert.equal(formats, null);
    value = 2;
    ctx.scheduleAutoSave("edit after New");
    assert.equal(ctx.projectDirty, true);
    assert.equal(timers.size, 1);
    await ctx.flushSessionAutosave();
    assert.equal(timers.size, 0);
    assert.deepEqual(writes.map(write => write.command), ["reset_backend", "save_project"]);
    assert.equal(writes[1].path, "session.canvaz");
    assert.equal(writes[1].project.value, 2);
});

test("standard and extended IDs have separate trace, decoding and plot identities", () => {
    const std = { id: 0x123, key: 0x123, is_extended: false, signals: [{ name: "Value" }] };
    const ext = { id: 0x123, key: 0x80000123, is_extended: true, signals: [{ name: "Value" }] };
    const ctx = harness(["dbcMessageId", "dbcMessageFor", "traceKey", "sigKeysFor", "plotKey", "savedDbcMessage"], {
        channels: new Map([[1, { dbc: { messages: { [std.key]: std, [ext.key]: ext } }, config: {} }]]), sigKeyCache: new Map(),
    });
    assert.notEqual(ctx.traceKey(1, std.id, "rx", false), ctx.traceKey(1, ext.id, "rx", true));
    assert.equal(ctx.dbcMessageFor(1, 0x123, false), std);
    assert.equal(ctx.dbcMessageFor(1, 0x123, true), ext);
    assert.notEqual(ctx.sigKeysFor(1, std)[0].plot, ctx.sigKeysFor(1, ext)[0].plot);
    assert.equal(ctx.savedDbcMessage({ messages: { [ext.key]: ext } }, 0x123, undefined, ["Value"]), ext, "legacy unambiguous references still resolve");
});

test("restoring an armed DBC simulation preserves the identifier width", async () => {
    const id = 0x123;
    const std = { id, key: id, is_extended: false, dlc: 8, signals: [{ name: "Shared" }, { name: "Standard" }] };
    const ext = { id, key: 0x80000123, is_extended: true, dlc: 8, signals: [{ name: "Shared" }, { name: "Extended" }] };
    const both = { [std.key]: std, [ext.key]: ext };
    const cases = [
        { messages: { [ext.key]: ext }, savedWidth: false, signalName: "Shared" },
        { messages: { [ext.key]: ext }, savedWidth: false, legacyDbcKey: true, signalName: "Shared", expected: ext, armed: false },
        { messages: { [ext.key]: ext }, savedWidth: false, legacyDbcKey: true, signalName: "Standard" },
        { messages: both, savedWidth: false, legacyDbcKey: true, signalName: "Shared", expected: std },
        { messages: { [ext.key]: ext }, signalName: "Standard" },
        { messages: { [std.key]: std }, signalName: "Extended" },
        { messages: { [ext.key]: ext }, signalName: "Shared", otherSavedSignal: "Standard", plotExpected: ext },
        { messages: both, signalName: "Shared" },
        { messages: both, signalName: "Extended", expected: ext },
        { messages: both, savedWidth: false, signalName: "Shared", expected: std },
        { messages: both, savedWidth: true, signalName: "Shared", expected: ext },
        { messages: both, savedId: ext.key, savedWidth: true, signalName: "Shared", expected: ext },
    ];
    for (const { messages, savedId = id, savedWidth, legacyDbcKey, signalName, otherSavedSignal, expected, plotExpected = expected, armed = true } of cases) {
        const reference = { channel: "test", message_id: savedId, message_is_extended: savedWidth, legacy_dbc_key: legacyDbcKey };
        const plotted = [];
        const signalNames = otherSavedSignal ? [signalName, otherSavedSignal] : [signalName];
        const ctx = harness(["restoreProjectEntries", "savedDbcMessage", "dbcMessageId"], {
            channels: new Map([[1, { dbc: { messages } }]]),
            pendingPaneSignals: [[{ ...reference, signal_name: signalName }]],
            pendingSimMessages: [{ ...reference, format: "classical", running: true, period_ms: 100,
                signals: signalNames.map(name => ({ name, value: 5 })) }],
            plotPanes: [{}], simEntries: new Map(), msgEntryCounter: 0, idToHandle: () => 1,
            addSignalToPane: async (_pane, _handle, sig) => plotted.push(sig),
            simDefaultValue: () => 0,
            document: { getElementById: () => ({ appendChild() {} }) }, createSimEntryEl() {}, renderSimEntries() {}, updateSignalHighlights() {},
        });
        await ctx.restoreProjectEntries();
        const [entry] = ctx.simEntries.values();
        assert.equal(entry?.messageId, expected?.key);
        assert.equal(entry?.running, expected ? armed : undefined);
        if (entry && !armed) {
            assert.equal(entry.signals[0].value, 5);
            assert.match(entry.txError, /Review the identifier/);
        }
        assert.equal(plotted[0], plotExpected?.signals.find(s => s.name === signalName));
        assert.equal(ctx.pendingSimMessages.length, expected ? 0 : 1);
        assert.equal(ctx.pendingPaneSignals.length, plotExpected ? 0 : 1);
    }
});

test("legacy and new low extended IDs restore plots and simulator references", async () => {
    for (const savedId of [0x123, 0x80000123]) {
        const signal = { name: "Value", message_id: 0x80000123 };
        const message = { id: 0x123, key: 0x80000123, is_extended: true, signals: [signal] };
        const plotted = [];
        const ctx = harness(["restoreProjectEntries", "savedDbcMessage", "dbcMessageId"], {
            channels: new Map([[1, { dbc: { messages: { [message.key]: message } } }]]),
            pendingPaneSignals: [[{ channel: "test", message_id: savedId, signal_name: "Value" }]],
            pendingSimMessages: [{ channel: "test", message_id: savedId, period_ms: 100, signals: [{ name: "Value", value: 5 }] }],
            plotPanes: [{}], simEntries: new Map(), msgEntryCounter: 0, idToHandle: () => 1,
            addSignalToPane: async (_pane, _handle, sig) => plotted.push(sig),
            document: { getElementById: () => ({ appendChild() {} }) }, createSimEntryEl() {}, renderSimEntries() {}, updateSignalHighlights() {},
        });
        await ctx.restoreProjectEntries();
        assert.equal(plotted[0].message_id, message.key);
        assert.equal([...ctx.simEntries.values()][0].messageId, message.key);
        assert.equal(ctx.pendingPaneSignals.length, 0);
        assert.equal(ctx.pendingSimMessages.length, 0);
    }
});

test("raw frame edits and DBC period edits schedule persistence while stopped", async () => {
    class Element {
        dataset = {};
        listeners = new Map();
        children = new Map();
        setAttribute() {}
        addEventListener(type, fn) { this.listeners.set(type, fn); }
        querySelector(selector) {
            if (!this.children.has(selector)) this.children.set(selector, new Element());
            return this.children.get(selector);
        }
        querySelectorAll(selector) {
            if (selector === ".sim-byte") {
                const byte = this.querySelector(selector);
                byte.dataset.idx = "0";
                return [byte];
            }
            return [];
        }
        async fire(type, value, checked = false) {
            this.value = value;
            this.checked = checked;
            await this.listeners.get(type)({ target: this });
        }
    }
    const saved = [];
    const ctx = harness(["createSimEntryEl", "escapeHtml"], {
        updateSimEntryStatus() {}, updateSimTxStatus() {},
        document: { createElement: () => new Element() }, channels: new Map(), isChannelListenOnly: () => false,
        channelName: () => "Channel", scheduleAutoSave: reason => saved.push(reason), updateRunningSim: async () => {}, stopSim: async () => {},
    });
    const raw = { kind: "raw", channel: 1, canId: 0x123, isExtended: false, dlc: 1, data: [0], periodMs: 100, running: false, periodicHandle: null };
    const el = ctx.createSimEntryEl("raw", raw);
    assert.match(el.innerHTML, /<option value="0"/);
    for (const [selector, event, value, checked] of [
        [".sim-channel-sel", "change", "2"], [".sim-canid-input", "change", "321"],
        [".sim-ext-cb", "change", "", true], [".sim-dlc-sel", "change", "0"],
        [".sim-period", "input", "250"], [".sim-byte", "input", "AB"],
    ]) {
        const before = saved.length;
        await el.querySelector(selector).fire(event, value, checked);
        assert.equal(saved.length, before + 1, `${selector} must persist without a running transmission`);
    }
    assert.equal(raw.data[0], 0xAB);
    assert.equal(raw.canId, 0x321);
    assert.equal(raw.periodMs, 250);
    assert.equal(raw.dlc, 0);
    assert.equal(el.querySelector(".sim-byte").disabled, true);
    assert.match(ctx.createSimEntryEl("restored", raw).innerHTML, /<option value="0" selected>/);
    const beforeInvalidId = saved.length;
    const canIdInput = el.querySelector(".sim-canid-input");
    await canIdInput.fire("change", "");
    await canIdInput.fire("change", "123Z");
    await canIdInput.fire("change", "20000000");
    assert.equal(raw.canId, 0x321);
    assert.equal(canIdInput.value, "321");
    assert.equal(saved.length, beforeInvalidId);
    await canIdInput.fire("change", "0x1FFFFFFF");
    assert.equal(raw.canId, 0x1FFFFFFF);
    const message = { kind: "message", channel: 1, messageId: 1, messageName: "Message", signals: [], periodMs: 100, running: false };
    const msgEl = ctx.createSimEntryEl("msg", message);
    const before = saved.length;
    await msgEl.querySelector(".sim-period").fire("input", "500");
    assert.equal(saved.length, before + 1);
    assert.equal(message.periodMs, 500);
});

test("opening an older project resets backend registrations, cached traffic, and trace filters", async () => {
    const calls = [];
    const oldChannels = new Map([[7, { info: { name: "old" } }]]);
    const caches = Object.fromEntries(["signalLastValues", "signalLastRaw", "signalMinValues", "signalMaxValues", "sigKeyCache", "pgnMapCache"].map(k => [k, new Map([["old", 1]])]));
    const ctx = harness(["applyProject"], {
        ...caches, appRunning: true, channels: oldChannels, ghostChannels: [], plotPanes: [],
        simEntries: new Map(), pendingPaneSignals: [], pendingSimMessages: [], DEFAULT_WINDOW_SEC: 60,
        stopApp: async () => calls.push("stop"),
        invoke: async command => {
            assert.equal(command, "reset_backend");
            assert.equal(oldChannels.size, 1);
            calls.push("reset");
        },
        clearTrace: () => calls.push("clear trace"),
        resetDiagnostics: () => calls.push("reset diagnostics"),
        registerChannel: async config => {
            assert.equal(oldChannels.size, 0);
            for (const cache of Object.values(caches)) assert.equal(cache.size, 0);
            calls.push(`register ${config.name}`);
            return { handle: 8 };
        },
        document: { getElementById: () => ({ innerHTML: "" }) },
        refreshChannelList() {}, renderDbcTree() {}, rebuildTraceColumns() {}, setWindowSize() {},
        restoreProjectEntries: async () => {},
        restoreTraceFilters: filters => {
            assert.deepEqual(Object.keys(filters), []);
            calls.push("restore default filters");
        },
    });
    await ctx.applyProject({ channels: [{ name: "new" }], plot_panes: [] });
    assert.ok(ctx.traceColHidden.has("udsType"));
    assert.equal(ctx.channelDialogGeneration, 1);
    assert.deepEqual(calls, ["stop", "reset", "clear trace", "reset diagnostics", "register new", "restore default filters"]);
});

test("restored raw payloads transmit the chosen length and retain bytes beyond it", async () => {
    const stagedFdData = Array.from({ length: 64 }, (_, i) => i + 1);
    for (const [data, dlc] of [[[], 0], [[0xAB], 1], [stagedFdData, 8]]) {
        const caches = Object.fromEntries(["signalLastValues", "signalLastRaw", "signalMinValues", "signalMaxValues", "sigKeyCache", "pgnMapCache"].map(k => [k, new Map()]));
        const sent = [];
        const ctx = harness(["applyProject", "sendSimOnce", "startSim", "queueSimOperation", "updateRunningSim"], {
            ...caches, appRunning: false, startingCapture: null, stoppingCapture: null,
            channels: new Map(), ghostChannels: [], plotPanes: [], rawEntryCounter: 0,
            simEntries: new Map(), pendingPaneSignals: [], pendingSimMessages: [], DEFAULT_WINDOW_SEC: 60,
            invoke: async (command, args) => {
                if (command !== "reset_backend") sent.push([command, Array.from(args.cmd.data)]);
                return 42;
            },
            clearTrace() {}, resetDiagnostics() {}, idToHandle: () => 1,
            document: { getElementById: () => ({ innerHTML: "", appendChild() {} }) }, createSimEntryEl() {},
            refreshChannelList() {}, renderDbcTree() {}, rebuildTraceColumns() {}, setWindowSize() {},
            restoreProjectEntries: async () => {}, restoreTraceFilters() {}, updateSimTxStatus() {}, scheduleAutoSave() {},
        });
        await ctx.applyProject({ channels: [], plot_panes: [], simulate_raw_frames: [{
            channel: "socketcan:vcan0", can_id: 0x123, is_extended: false,
            dlc, data, period_ms: 100,
        }] });
        ctx.appRunning = true;
        ctx.channels.set(1, { open: true, config: { mode: "fd" } });
        const [key, entry] = [...ctx.simEntries][0];
        assert.equal(entry.data.length, Math.max(8, data.length));
        await ctx.sendSimOnce(key);
        assert.deepEqual(sent.pop(), ["send_frame", data.slice(0, dlc)]);
        entry.dlc = 8;
        const expected = Array.from({ length: 8 }, (_, i) => data[i] ?? 0);
        await ctx.sendSimOnce(key);
        await ctx.startSim(key);
        await ctx.updateRunningSim(key);
        assert.deepEqual(sent, [["send_frame", expected], ["add_periodic_frame", expected], ["update_periodic_frame", expected]]);
        if (data === stagedFdData) {
            entry.format = "fd";
            entry.dlc = 64;
            await ctx.sendSimOnce(key);
            assert.deepEqual(sent.pop(), ["send_frame", stagedFdData]);
        }
    }
});

test("switching a raw CAN FD frame to CAN requires an explicit length while periodic transmission is active or armed", async () => {
    class Element {
        dataset = {};
        handlers = new Map();
        children = new Map();
        setAttribute() {}
        addEventListener(event, callback) { this.handlers.set(event, callback); }
        querySelector(selector) {
            if (!this.children.has(selector)) this.children.set(selector, new Element());
            return this.children.get(selector);
        }
        querySelectorAll() { return []; }
        replaceWith(replacement) { this.replacement = replacement; }
        focus() {}
    }
    const sent = [];
    const ctx = harness(["createSimEntryEl", "escapeHtml", "sendSimOnce", "startSim", "queueSimOperation", "updateRunningSim"], {
        channels: new Map([[1, { open: true, info: { backend: "socketcan", name: "vcan0" }, config: { mode: "fd" } }]]),
        simEntries: new Map(), appRunning: true,
        document: { createElement: () => new Element() }, updateSimEntryStatus() {},
        updateSimTxStatus() {}, scheduleAutoSave() {}, log() {},
        invoke: async (command, { cmd }) => { sent.push([command, cmd]); return 42; },
    });
    const data = Array.from({ length: 64 }, (_, i) => i);
    const entry = {
        kind: "raw", channel: 1, canId: 0x123, isExtended: true, format: "fd", brs: true, dlc: 64,
        data, periodMs: 100, running: false, periodicHandle: null,
    };
    ctx.simEntries.set("fd", entry);
    const element = ctx.createSimEntryEl("fd", entry);
    const editor = element.innerHTML;
    assert.match(editor, /<option value="64" selected>/);
    assert.doesNotMatch(editor, /<option value="63"/);
    assert.match(editor, /Data byte 64 in hexadecimal/);
    await ctx.sendSimOnce("fd");
    await ctx.startSim("fd");
    await ctx.updateRunningSim("fd");
    assert.deepEqual(sent.map(([command]) => command), ["send_frame", "add_periodic_frame", "update_periodic_frame"]);
    for (const [, command] of sent) {
        assert.equal(command.format, "fd");
        assert.equal(command.brs, true);
        assert.equal(command.is_extended, true);
        assert.deepEqual(Array.from(command.data), data);
    }

    const select = element.querySelector(".sim-format-sel");
    await select.handlers.get("change")({ target: { value: "classical" } });
    assert.equal(entry.dlc, 64);
    assert.match(element.replacement.innerHTML, /Select length/);
    assert.match(entry.txError, /Select a valid payload length/);
    assert.match(await ctx.sendSimOnce("fd"), /Select a valid payload length/);
    assert.equal(sent.length, 3, "the original 64-byte transmission stays registered until a length is chosen");
    await element.replacement.querySelector(".sim-dlc-sel").handlers.get("change")({ target: { value: "8" } });
    assert.equal(entry.dlc, 8);
    assert.equal(sent.length, 4);
    assert.equal(sent.at(-1)[0], "update_periodic_frame");
    assert.equal(sent.at(-1)[1].format, "classical");
    assert.equal(sent.at(-1)[1].brs, false);
    assert.deepEqual(Array.from(sent.at(-1)[1].data), data.slice(0, 8));
    await ctx.sendSimOnce("fd");
    assert.equal(sent.at(-1)[0], "send_frame");
    assert.deepEqual(Array.from(sent.at(-1)[1].data), data.slice(0, 8));

    const classicalEditor = element.replacement;
    await classicalEditor.querySelector(".sim-format-sel").handlers.get("change")({ target: { value: "fd" } });
    const fdEditor = classicalEditor.replacement;
    assert.equal(entry.dlc, 8);
    await fdEditor.querySelector(".sim-dlc-sel").handlers.get("change")({ target: { value: "64" } });
    assert.deepEqual(Array.from(sent.at(-1)[1].data), data, "selecting 64 bytes restores the staged FD data");

    await fdEditor.querySelector(".sim-dlc-sel").handlers.get("change")({ target: { value: "3" } });
    await fdEditor.querySelector(".sim-format-sel").handlers.get("change")({ target: { value: "classical" } });
    assert.equal(entry.dlc, 3, "a length valid in CAN is preserved");
    assert.match(fdEditor.replacement.innerHTML, /<option value="3" selected>/);
    assert.deepEqual(Array.from(sent.at(-1)[1].data), data.slice(0, 3));

    for (const running of [true, false]) {
        Object.assign(entry, { format: "fd", dlc: 64, running, periodicHandle: null });
        ctx.appRunning = false;
        const stoppedEditor = ctx.createSimEntryEl("fd", entry);
        await stoppedEditor.querySelector(".sim-format-sel").handlers.get("change")({ target: { value: "classical" } });
        assert.equal(entry.dlc, running ? 64 : 8);
        if (running) {
            const sentBeforeRestart = sent.length;
            ctx.appRunning = true;
            await ctx.startSim("fd");
            assert.equal(sent.length, sentBeforeRestart, "restarting capture does not register a truncated frame");
            assert.equal(entry.periodicHandle, null);
        }
    }
});

test("rejected FD simulator edits leave the running registration active", async () => {
    const calls = [];
    const { ctx, entry } = simHarness(async command => {
        calls.push(command);
        if (command === "add_periodic_frame") return 42;
        throw new Error("Invalid CAN FD payload length");
    });
    entry.format = "fd";
    await ctx.startSim("raw");
    await ctx.updateRunningSim("raw");
    assert.deepEqual(calls, ["add_periodic_frame", "update_periodic_frame"]);
    assert.equal(entry.running, true);
    assert.equal(entry.periodicHandle, 42);
    assert.match(entry.txError, /Invalid CAN FD payload length/);
});

test("an armed FD simulation waits for an FD-enabled channel without disarming", async () => {
    const calls = [];
    const { ctx, entry } = simHarness(async command => {
        calls.push(command);
        return 42;
    });
    const channel = ctx.channels.get(1);
    channel.config.mode = "classical";
    entry.format = "fd";
    entry.running = true;
    await ctx.startSim("raw");
    assert.deepEqual(calls, []);
    assert.equal(entry.running, true);
    assert.equal(entry.periodicHandle, null);

    channel.config.mode = "fd";
    await ctx.startSim("raw");
    assert.deepEqual(calls, ["add_periodic_frame"]);
    assert.equal(entry.periodicHandle, 42);
});

test("an armed DBC simulation resumes after its transmit format is resolved", async () => {
    const sent = [];
    const { ctx, entry } = simHarness(async (command, { cmd }) => {
        sent.push([command, cmd.format]);
        return 42;
    });
    ctx.simSignalValues = () => ({});
    ctx.simGenerators = () => ({});
    Object.assign(entry, { kind: "message", messageId: 0x123, dlc: 12, format: null, running: true });
    await ctx.startSim("raw");
    assert.deepEqual(sent, []);
    assert.equal(entry.running, true);
    assert.equal(entry.periodicHandle, null);

    entry.format = "fd";
    await ctx.updateRunningSim("raw");
    assert.deepEqual(sent, [["add_periodic_message", "fd"]]);
    assert.equal(entry.periodicHandle, 42);
});

test("an armed legacy DBC simulation needs confirmation before switching to FD", () => {
    const { restoreSimMessageTransmission } = harness([]);
    const msg = { dlc: 8, frame_format: "fd" };
    for (const legacyFormat of [undefined, null, "classical"]) {
        const restored = restoreSimMessageTransmission(msg, legacyFormat, false, true);
        assert.equal(restored.format, "fd");
        assert.equal(restored.running, false);
        assert.match(restored.txError, /Review the format/);
    }
    const savedFd = restoreSimMessageTransmission(msg, "fd", true, true);
    assert.equal(savedFd.running, true);
    assert.equal(savedFd.brs, true);
    assert.equal(restoreSimMessageTransmission({ dlc: 8 }, undefined, false, true).running, true);
    assert.equal(restoreSimMessageTransmission({ dlc: 12 }, null, false, true).running, true);
});

test("a saved oversized raw length cannot silently transmit a shorter FD frame", async () => {
    const sent = [];
    const { ctx, entry } = simHarness(command => { sent.push(command); return 42; });
    Object.assign(entry, { format: "fd", dlc: 65, data: Array(64).fill(0) });
    await ctx.sendSimOnce("raw");
    await ctx.startSim("raw");
    assert.deepEqual(sent, []);
    assert.equal(entry.running, true);
    assert.equal(entry.periodicHandle, null);
});

test("Trace renders CAN FD ASCII payload characters as text", () => {
    const ctx = harness(["buildTraceCellHtml", "fmtData", "escapeHtml"], { traceDataFormat: "ascii" });
    const data = [...Array(60).fill(0x20), 0x3C, 0x26, 0x3E, 0x22];
    assert.equal(ctx.buildTraceCellHtml("data", { direction: "rx", format: "fd", data }),
        `<td data-col="data" class="td-data">${" ".repeat(60)}&lt;&amp;&gt;&quot;</td>`);
});

test("Trace preserves signed microseconds on both sides of the capture origin", () => {
    const appStartTime = 1_700_000_000_000;
    const ctx = harness(["fmtElapsed"], { appStartTime });
    assert.equal(ctx.fmtElapsed(appStartTime - 0.21), "-00:00:00.000210");
    assert.equal(ctx.fmtElapsed(appStartTime - 1.001), "-00:00:00.001001");
    assert.equal(ctx.fmtElapsed(appStartTime), "00:00:00.000000");
    assert.equal(ctx.fmtElapsed(appStartTime + 0.007), "00:00:00.000007");
    assert.equal(ctx.fmtElapsed(appStartTime + 3_600_123), "01:00:00.123000");
    assert.equal(ctx.fmtElapsed(appStartTime + 360_000_000), "100:00:00.000000");
});

test("Trace rounds Cycle for display only and pads the selected decimal places on live updates", () => {
    const cycle = {};
    const row = { dataset: {}, style: {}, classList: { toggle() {} },
        querySelector: key => key === ".td-cycle" ? cycle : null };
    const ctx = harness(["buildTraceCellHtml", "updateTraceRowEl", "fmtCycleMs"], {
        traceRowDecoded: new WeakMap(), traceRowVisible: () => true, preferences: {},
    });
    for (const [digits, cycleTimeMs, expected] of [
        [undefined, null, "—"], [undefined, 2, "2.0"], [undefined, 0.03, "0.0"], [undefined, 3.992, "4.0"],
        [undefined, 10.123, "10.1"], [0, 3.992, "4"], [1, 2, "2.0"], [2, 1.005, "1.01"],
        [3, 0.03, "0.030"], [3, 3.992, "3.992"], [3, 0, "0.000"],
    ]) {
        ctx.preferences.traceCycleDecimals = digits;
        const entry = { cycleTimeMs, data: [], direction: "rx", messageName: null };
        assert.equal(ctx.buildTraceCellHtml("cycle", entry), `<td data-col="cycle"><span class="td-cycle">${expected}</span></td>`);
        ctx.updateTraceRowEl(row, entry);
        assert.equal(cycle.textContent, expected);
        assert.equal(row.dataset.cycle, cycleTimeMs == null ? "" : String(cycleTimeMs));
    }
});

test("Trace can sort by format while the Format column is hidden", () => {
    const ctx = harness(["traceRowSortKey", "traceFormatLabel", "compareSortKeys"]);
    const rows = [
        { format: "fd", brs: "1", dir: "tx" },
        { format: "classical", reassembled: "j1939", dir: "rx" },
        { format: "fd", reassembled: "isotp", dir: "rx" },
        { format: "fd", esi: "1", dir: "rx" },
        { format: "classical", dir: "err" },
        { format: "fd", dir: "rx" },
        { format: "classical", dir: "rx" },
    ].map(dataset => ({ dataset, querySelector: () => null }));
    const keys = rows.map(row => ctx.traceRowSortKey(row, "format"));
    assert.deepEqual(keys.sort(ctx.compareSortKeys), [
        "CAN", "CAN FD", "CAN FD · BRS", "CAN FD · ESI", "Error", "ISO-TP", "J1939 TP",
    ]);
});

test("byte highlighting clears a first payload followed by a zero-length frame", () => {
    const ctx = harness(["updateTraceDataCell", "fmtData"], { traceDataFormat: "hex" });
    const cell = { textContent: "AB", childElementCount: 0, dataset: {} };
    ctx.updateTraceDataCell(cell, [], [0xAB]);
    assert.equal(cell.textContent, "");
});

test("Trace keeps live FD flags and clipped payload tooltips current", () => {
    const formatCell = { textContent: "CAN FD", dataset: { tip: "CAN FD · BRS off · ESI clear (error active)" } };
    const dataCell = { textContent: "00", dataset: { tip: "00", clipTip: "1" } };
    Object.defineProperty(formatCell, "outerHTML", {
        set() { assert.fail("A live flag update must keep the hovered cell in place"); },
    });
    const cells = { '[data-col="format"]': formatCell, '[data-col="data"]': dataCell };
    const row = { dataset: {}, style: {}, classList: { toggle() {} }, querySelector: key => cells[key] };
    const tooltipEl = { textContent: "" };
    const ctx = harness(["updateTraceRowEl", "traceFormatLabel", "updateTraceDataCell", "fmtData"], {
        traceDataFormat: "hex", traceRowDecoded: new WeakMap(), traceRowVisible: () => true, preferences: { highlightTraceChanges: false },
        tipTarget: formatCell, tooltipEl,
    });
    const entry = {
        sequence: 10, format: "fd", direction: "rx", brs: true, esi: true, data: Array(64).fill(0xAB),
        signals: [], timestampMs: 1, dlc: 64, messageName: null,
    };

    ctx.updateTraceRowEl(row, entry);
    assert.equal(formatCell.textContent, "CAN FD · BRS · ESI");
    assert.equal(tooltipEl.textContent, "CAN FD · BRS on · ESI set (error passive)");
    ctx.tipTarget = dataCell;
    entry.data[63] = 0xCD;
    entry.sequence = 11;
    ctx.updateTraceRowEl(row, entry);
    assert.equal(row.dataset.sequence, "11");
    assert.equal(tooltipEl.textContent, `${"AB ".repeat(63)}CD`);
});

test("Trace closes expanded details when the latest FD frame is filtered out or its DBC is reloaded", () => {
    const message = { id: 0x123, signals: [] };
    for (const change of ["payload", "reload"]) {
        const row = {
            dataset: { msg: "FD message" }, style: {},
            classList: { contains: name => name === "dbc-match", add() {} },
            querySelector: () => null,
            after(expansion) { this.nextElementSibling = expansion; },
        };
        const ctx = harness(["expandTraceRow", "traceSignalRanges", "updateTraceRowEl"], {
            traceRowDecoded: new WeakMap(),
            signalMinValues: new Map(), signalMaxValues: new Map(),
            traceRowVisible: (_handle, _id, bytes) => bytes[63] === 0xAB,
            visibleTraceCols: () => [],
            document: { createElement: () => ({ dataset: {}, appendChild() {}, querySelectorAll: () => [] }) },
            collapseTraceRow(parent, expansion) {
                assert.equal(parent, row);
                assert.equal(expansion, row.nextElementSibling);
                row.nextElementSibling = null;
            },
        });
        const entry = {
            format: "fd", direction: "rx", dbcMessage: message, messageName: "FD message",
            timestampMs: 1, dlc: 64, data: Array(64).fill(0xAB), signals: [],
        };

        ctx.updateTraceRowEl(row, entry);
        ctx.expandTraceRow(row);
        const expansion = row.nextElementSibling;
        assert.ok(expansion);
        ctx.updateTraceRowEl(row, entry);
        assert.equal(row.nextElementSibling, expansion);

        if (change === "payload") entry.data[63] = 0xCD;
        else entry.dbcMessage = { ...message, signals: [{ name: "NewSignal" }] };
        ctx.updateTraceRowEl(row, entry);
        assert.equal(row.nextElementSibling, null, change);
        assert.equal(row.style.display, change === "payload" ? "none" : "");
    }
});

test("Trace reuses the CAN ID and message cells until the message changes", () => {
    const replacements = [];
    const canIdCell = { set outerHTML(_) { assert.fail("CAN ID is part of the overwrite key"); } };
    const msgCell = { set outerHTML(html) { replacements.push(html); } };
    const cells = { '[data-col="canId"]': canIdCell, '[data-col="msg"]': msgCell };
    const row = {
        dataset: { msg: "First" }, style: {},
        classList: { toggle() {} }, querySelector: key => cells[key],
    };
    const ctx = harness(["updateTraceRowEl"], {
        buildTraceCellHtml: (col, entry) => [col, entry.messageName, entry.error],
        traceRowDecoded: new WeakMap(), traceRowVisible: () => true,
    });
    const entry = { data: [], signals: [], timestampMs: 1, dlc: 0, messageName: "First" };
    ctx.updateTraceRowEl(row, entry);
    assert.deepEqual(replacements, []);

    ctx.updateTraceRowEl(row, { ...entry, messageName: "Second" });
    assert.equal(row.dataset.msg, "Second");
    assert.deepEqual(replacements, [["msg", "Second", undefined]]);

    row.dataset.msg = "";
    row.dataset.err = "First bus error";
    const error = { ...entry, messageName: null, error: "Second bus error" };
    ctx.updateTraceRowEl(row, error);
    ctx.updateTraceRowEl(row, error);
    assert.equal(row.dataset.err, "Second bus error");
    assert.deepEqual(replacements.at(-1), ["msg", null, "Second bus error"]);
    assert.equal(replacements.length, 2);
});

test("Trace expansion uses the definition that decoded the row's signals", () => {
    const label = 'Low < High & "OK"';
    const message = { id: 0, signals: [
        { name: "OriginalSignal", unit: "V < Vmax", enum_values: [{ value: 11, description: label }] },
    ] };
    const replacement = { id: 0, signals: [{ name: "ReplacementSignal" }] };
    const channel = { dbc: { messages: { 0: message } }, config: {} };
    const ctx = harness(["buildTraceRow", "entryFromRow", "expandTraceRow", "traceSignalRanges", "dbcMessageFor", "escapeHtml", "enumLabelForRaw"], {
        channels: new Map([[1, channel]]), traceEntryRows: new WeakMap(), traceRowDecoded: new WeakMap(),
        traceRowVisible: () => true, visibleTraceCols: () => [],
        plotKey: () => "signal", signalMinValues: new Map(), signalMaxValues: new Map(), rawReading: (_sig, raw) => String(raw),
        formatSigValue: String,
        document: { createElement: () => ({
            dataset: {}, classList: { add() {}, contains: name => name === "dbc-match" },
            querySelector: () => null,
            after(expansion) { this.expansion = expansion; },
            appendChild(cell) { this.cell = cell; },
        }) },
    });
    const entry = {
        channelHandle: 1, canId: 0, isExtended: false, timestampMs: 100, format: "fd",
        direction: "rx", messageName: null, dlc: 0, data: [], signals: [],
    };
    const unmatched = ctx.buildTraceRow({ ...entry, dbcMessage: ctx.dbcMessageFor(1, 0, false, null) });
    assert.equal(ctx.entryFromRow(unmatched).dbcMessage, null);
    ctx.expandTraceRow(unmatched);
    assert.equal(unmatched.expansion, undefined);

    const decoded = ctx.buildTraceRow({ ...entry, messageName: "FD message",
        dbcMessage: ctx.dbcMessageFor(1, 0, false, 0), signals: [33, 11] });
    channel.dbc.messages[0] = replacement;
    assert.equal(ctx.entryFromRow(decoded).dbcMessage, message);
    ctx.expandTraceRow(decoded);
    assert.match(decoded.expansion.cell.innerHTML, /OriginalSignal/);
    assert.match(decoded.expansion.cell.innerHTML, /data-tip="Raw: 11">33/);
    assert.match(decoded.expansion.cell.innerHTML, /V &lt; Vmax<\/td>/);
    assert.match(decoded.expansion.cell.innerHTML, /Low &lt; High &amp; &quot;OK&quot;<\/td>/);
    assert.doesNotMatch(decoded.expansion.cell.innerHTML, /ReplacementSignal/);
});

test("Trace actions retain the signal, source and DBC revision after a reload", () => {
    const messageId = 0x80000123;
    const original = { name: "Status", unit: "V" };
    const current = { name: "Status", unit: "A" };
    const frame = { dataset: { channelHandle: "1" } };
    const expansion = { dataset: { expand: "1", handle: "1", msgid: String(messageId) }, previousElementSibling: frame };
    const signalRow = {
        dataset: { sig: original.name },
        closest: selector => selector === "tr[data-expand]" ? expansion : { parentElement: expansion },
    };
    const target = { closest: selector => selector === ".dbc-inspect" ? null : signalRow };
    const handlers = new Map();
    const plots = [];
    const metadata = { source: "original source" };
    const dbc = { revision: 1, metadata, messages: { [messageId]: { id: 0x123, key: messageId, signals: [original] } } };
    const channel = { dbc, captureDbcs: new Map([[1, dbc]]) };
    const inspections = [];
    const ctx = harness(["setupTrace", "traceSignalForRow", "dbcMessageFor"], {
        channels: new Map([[1, channel]]), traceRowDecoded: new WeakMap(),
        traceAppendExpanded: new Map(), traceAppendVisible: [], traceSignalRanges: () => [[2, 4]],
        inspector: { open: info => inspections.push(info) },
        document: { getElementById: id => ({
            addEventListener: (event, callback) => handlers.set(`${id}:${event}`, callback),
        }) },
        rebuildTraceColumns() {}, updateTraceEmptyState() {}, clearTrace() {}, updateTraceModeControls() {},
        toggleTracePlot: (...args) => plots.push(args),
        addSignalToNewPlotFromTrace: (...args) => plots.push(args),
        showContextMenu: (_x, _y, items) => items[0].action(),
    });
    const dbcMessage = ctx.dbcMessageFor(1, 0x123, true, messageId, 1);
    ctx.traceRowDecoded.set(frame, { dbcMessage, dbcRevision: 1, signals: [4, 4] });
    channel.dbc = { revision: 2, messages: { [messageId]: { signals: [current] } } };
    ctx.setupTrace();
    handlers.get("trace-tbody:click")({ target });
    handlers.get("trace-tbody:contextmenu")({ target, preventDefault() {} });
    assert.deepEqual(plots, [[signalRow, 1, messageId, original, 1], [1, original, 1]]);
    // Re-parsing an unchanged DBC on channel edit returns a fresh JS object
    // with the same revision. Removing a channel also leaves its Trace rows.
    for (const editor of [channel.dbc, structuredClone(dbc), null]) {
        if (editor) channel.dbc = editor;
        else ctx.channels.delete(1);
        handlers.get("trace-tbody:click")({ target: { closest: () => signalRow } });
        const info = inspections.pop();
        assert.equal(info.metadata?.source, metadata.source);
        assert.equal(info.read(0).value, 4);
    }
});

test("a second plot loads retained history while the first plot has only live samples", async () => {
    const signal = { name: "Value", message_id: 0x123, message_name: "Status", unit: "V" };
    const dbc = { revision: 1, messages: { [signal.message_id]: { signals: [signal] } } };
    const first = { series: new Map() };
    const second = { series: new Map() };
    const history = deferred();
    const ctx = harness(["addSignalToPane", "loadPlotSeriesHistory", "mergePlotHistory", "plotKey", "appendPlotPoint"], {
        channels: new Map([[1, { dbc }]]), plotPanes: [first, second], appStartTime: 100,
        invoke: async command => {
            assert.equal(command, "get_signal_history");
            return history.promise;
        },
        pickPlotColor: () => "red", syncDatasets() {}, updateSignalHighlights() {}, scheduleAutoSave() {},
    });

    const firstLoad = ctx.addSignalToPane(first, 1, signal);
    const [firstSeries] = first.series.values();
    ctx.appendPlotPoint(firstSeries, 2, 0.02, 20);
    const secondLoad = ctx.addSignalToPane(second, 1, signal);
    const [secondSeries] = second.series.values();
    ctx.appendPlotPoint(secondSeries, 2, 0.02, 20);
    history.resolve([
        { sequence: 1, timestamp_ms: 120, timestamp_sub_ms_us: 790, value: 10 },
        { sequence: 2, timestamp_ms: 120, value: 20 },
    ]);
    await Promise.all([firstLoad, secondLoad]);

    for (const series of [firstSeries, secondSeries]) {
        assert.deepEqual(Array.from(series.data, point => [point.sequence, point.x]), [[2, 0.02], [1, 0.02079]]);
        assert.equal(series.lastValue, 10);
    }
});

test("delayed history redraws the pane that now owns a moved signal", async () => {
    const signal = { name: "Speed", message_id: 123, unit: "km/h" };
    const source = { id: "source", series: new Map() };
    const target = { id: "target", series: new Map() };
    const history = deferred();
    const rendered = new Map();
    const ctx = harness(["addSignalToPane", "loadPlotSeriesHistory", "mergePlotHistory", "plotKey", "moveSigBetweenPanes"], {
        plotPanes: [source, target], invoke: () => history.promise,
        pickPlotColor: () => 0, updateSignalHighlights() {}, scheduleAutoSave() {},
        syncDatasets: pane => rendered.set(pane.id, [...pane.series.values()][0].data),
        closePlotPane: () => ctx.plotPanes.shift(),
    });

    const loading = ctx.addSignalToPane(source, 1, signal, 1);
    ctx.moveSigBetweenPanes(source, target, "1::123::Speed");
    assert.deepEqual(Array.from(rendered.get("target")), []);
    history.resolve([{ sequence: 10, timestamp_ms: 10000, value: 42 }]);
    await loading;
    assert.deepEqual(Array.from(rendered.get("target"), point => point.y), [42]);
});

test("Plot preserves inactive mux gaps across history, live data, cursors and pruning", () => {
    const series = { data: [] };
    const pane = { series: new Map([["Reading", series]]), chart: { scales: { x: { min: 0, max: 40 } } } };
    const ctx = harness(["appendPlotPoint", "mergePlotHistory", "pruneOldData", "seriesValueAt",
        "seriesViewData", "nearestSampleIdx", "snapToNearestSample", "applyYRange"], {
        appRunning: true, demoMode: false, Date: { now: () => 40000 }, windowSizeSec: 30,
        plotPanes: [pane], markPaneDirty() {},
    });
    ctx.appendPlotPoint(series, 3, 25, 0);
    ctx.appendPlotPoint(series, 4, 30, null);
    ctx.mergePlotHistory(series, [
        { sequence: 1, timestamp_ms: 0, value: 42 },
        { sequence: 2, timestamp_ms: 15000, value: null },
        { sequence: 3, timestamp_ms: 25000, value: 0 },
    ], 0, 1);
    assert.deepEqual(Array.from(series.data, p => p.y), [42, null, 0, null]);
    assert.equal(ctx.seriesValueAt(series, 15), null);
    assert.equal(ctx.seriesValueAt(series, 25), 0);
    assert.equal(ctx.snapToNearestSample(pane, 30), null);
    ctx.pruneOldData();
    assert.deepEqual(Array.from(series.data, p => p.y), [null, 0, null]);
    pane.chart.options = { scales: { y: {} } };
    ctx.applyYRange(pane);
    assert.deepEqual(pane.chart.options.scales.y, {});
});

test("Plot measurements prefer an active mux sample over gaps at the same timestamp", () => {
    const series = { data: [] };
    const pane = { series: new Map([["Reading", series]]), chart: { scales: { x: { min: 0, max: 30 } } } };
    const ctx = harness(["appendPlotPoint", "seriesValueAt", "seriesViewData", "nearestSampleIdx", "snapToNearestSample"]);
    for (const [sequence, time, value] of [[1, 5, null], [2, 10, null], [3, 10, 0], [4, 10, null], [5, 15, null]]) {
        ctx.appendPlotPoint(series, sequence, time, value);
    }
    for (const x of [9.99, 10, 10.01]) {
        assert.equal(ctx.seriesValueAt(series, x), 0);
        assert.equal(ctx.snapToNearestSample(pane, x), 10);
    }
    assert.equal(ctx.seriesValueAt(series, 15), null);
});

test("plot measurements skip the interpolated line anchor at the window edge", () => {
    const series = { data: [{ sequence: 1, x: 0, y: 0 }, { sequence: 2, x: 20, y: 100 }] };
    const pane = { series: new Map([["Speed", series]]), chart: { scales: { x: { min: 10, max: 40 } } } };
    const ctx = harness(["pruneOldData", "seriesValueAt", "seriesViewData", "nearestSampleIdx", "snapToNearestSample"], {
        appRunning: true, demoMode: false, Date: { now: () => 40000 }, windowSizeSec: 30,
        plotPanes: [pane], markPaneDirty() {},
    });
    ctx.pruneOldData();
    assert.equal(series.data[0].y, 50, "the rendered line still reaches the left edge");
    assert.equal(ctx.seriesValueAt(series, 11), 100);
    assert.equal(ctx.snapToNearestSample(pane, 11), 20);
});

test("cursor snapping finds the nearest visible sample on either side of a zoom boundary", () => {
    const series = { data: [9, 14, 16, 21].map(x => ({ x, y: x })) };
    const pane = { series: new Map([["Speed", series]]), chart: { scales: { x: { min: 10, max: 20 } } } };
    const ctx = harness(["snapToNearestSample", "seriesViewData", "nearestSampleIdx"]);
    assert.equal(ctx.snapToNearestSample(pane, 10), 14);
    assert.equal(ctx.snapToNearestSample(pane, 20), 16);
    pane.chart.scales.x = { min: 10, max: 12 };
    assert.equal(ctx.snapToNearestSample(pane, 11), null);
});

test("a live cursor that ages out stops reporting the next retained sample as its measurement", () => {
    const series = { signalName: "Speed", unit: "km/h", colorIndex: 0,
        data: [{ sequence: 1, x: 8, y: 8 }, { sequence: 2, x: 22, y: 22 }] };
    const x = { min: 0, max: 30 };
    const pane = { series: new Map([["Speed", series]]), chart: { scales: { x } },
        cursors: { a: 8, b: 22 }, el: { querySelector: () => ({}) } };
    const ctx = harness(["pruneOldData", "seriesValueAt", "seriesViewData", "nearestSampleIdx",
        "updateCursorReadout", "fmtCursorDt", "formatSigValue"], {
        appRunning: true, demoMode: false, Date: { now: () => 40000 }, windowSizeSec: 30,
        plotPanes: [pane], markPaneDirty() {}, preZoomX: null, PLOT_COLOR_PROPERTIES: ["--blue"], escapeHtml: String,
    });
    ctx.updateCursorReadout(pane);
    assert.match(pane.readoutHtml, /Δ \+14\.00 km\/h/);
    ctx.preZoomX = { ...x };
    x.min = 10;
    ctx.updateCursorReadout(pane);
    assert.match(pane.readoutHtml, /Δ \+14\.00 km\/h/, "zooming preserves measurements outside the viewport");
    ctx.preZoomX = null;
    x.max = 40;
    ctx.pruneOldData();
    ctx.updateCursorReadout(pane);
    assert.match(pane.readoutHtml, /A<\/b> —/);
    assert.match(pane.readoutHtml, /B<\/b> 22\.00/);
    assert.match(pane.readoutHtml, /Δ —/);
});

test("a signal added while paused measures only frozen samples until resume", async () => {
    const pane = { series: new Map() };
    const signal = { name: "Speed", message_id: 123, unit: "km/h" };
    const ctx = harness(["addSignalToPane", "loadPlotSeriesHistory", "mergePlotHistory", "plotKey",
        "seriesValueAt", "seriesViewData", "nearestSampleIdx"], {
        plotPanes: [pane], viewPaused: true, tracePlotPause: { lastSequence: 10, range: { min: 0, max: 30 } },
        invoke: async () => [
            { sequence: 10, timestamp_ms: 10000, value: 42 },
            { sequence: 11, timestamp_ms: 20000, value: 99 },
        ],
        pickPlotColor: () => 0, syncDatasets() {}, updateSignalHighlights() {}, scheduleAutoSave() {},
    });
    await ctx.addSignalToPane(pane, 1, signal, 1);
    const [series] = pane.series.values();
    assert.equal(ctx.seriesValueAt(series, 20), 42);
    ctx.viewPaused = false;
    assert.equal(ctx.seriesValueAt(series, 20), 99);
});

test("a paused plot keeps samples across delayed history and backend eviction", async () => {
    const pane = () => ({
        series: new Map(),
        chart: { data: { datasets: [] }, options: { scales: { x: {} } }, update() {} },
    });
    const first = pane(), second = pane();
    const signal = { name: "Speed", message_id: 123, unit: "km/h" };
    const history = deferred();
    const ctx = harness(["addSignalToPane", "loadPlotSeriesHistory", "mergePlotHistory", "plotKey", "snapshotPlotPanes"], {
        plotPanes: [first, second], plotTabActive: true, plotWindowEnd: () => 30, windowSizeSec: 30,
        lastTraceSequence: 10, sidebarSnapshot: null, channels: new Map(), signalLastValues: new Map(),
        signalLastRaw: new Map(), signalMinValues: new Map(), signalMaxValues: new Map(),
        invoke: () => history.promise,
        pickPlotColor: () => 0, syncDatasets() {}, updateSignalHighlights() {}, scheduleAutoSave() {},
    });
    const loading = ctx.addSignalToPane(first, 1, signal, 1);
    ctx.viewPaused = true;
    ctx.snapshotPlotPanes();
    const later = { sequence: 11, timestamp_ms: 20000, value: 99 };
    history.resolve([{ sequence: 10, timestamp_ms: 10000, value: 42 }, later]);
    await loading;
    const [original] = first.series.values();
    assert.deepEqual(Array.from(original.frozen.data, p => p.y), [42], "pause during history load");

    ctx.invoke = async () => [later];
    await ctx.addSignalToPane(second, 1, signal, 1);
    const [copy] = second.series.values();
    assert.deepEqual(Array.from(copy.frozen.data, p => p.y), [42], "the other plot still has the frozen sample");
    assert.deepEqual(Array.from(copy.data, p => p.y), [99], "resume uses the current history");

    const differentRevision = pane();
    ctx.plotPanes.push(differentRevision);
    await ctx.addSignalToPane(differentRevision, 1, signal, 2);
    const [changed] = differentRevision.series.values();
    assert.equal(changed.frozen.data.length, 0, "never copy a different DBC revision");
});

test("Add to Plot can recover the frozen inline Trace samples after backend eviction", async () => {
    const pane = { series: new Map() };
    const signal = { name: "Speed", message_id: 123, unit: "km/h" };
    const inline = (revision, value) => ({
        sigKey: `dbc:${revision}::1::123::Speed`,
        chart: { data: { datasets: [{ data: [{ sequence: 10, x: 10, y: value }] }] } },
        data: [{ sequence: 11, x: 45, y: 99 }],
    });
    const ctx = harness(["addSignalToPane", "loadPlotSeriesHistory", "mergePlotHistory", "plotKey"], {
        plotPanes: [pane], viewPaused: true, tracePlotPause: { lastSequence: 10, range: { min: 0, max: 30 } },
        tracePlots: new Map([[1, inline(1, 7)], [2, inline(2, 42)]]),
        invoke: async () => [{ sequence: 11, timestamp_ms: 45000, value: 99 }],
        pickPlotColor: () => 0, syncDatasets() {}, updateSignalHighlights() {}, scheduleAutoSave() {},
    });
    await ctx.addSignalToPane(pane, 1, signal, 2);
    const [copy] = pane.series.values();
    assert.deepEqual(Array.from(copy.frozen.data, p => p.y), [42]);
    assert.deepEqual(Array.from(copy.data, p => p.y), [99]);
});

test("delayed history fills the frozen plot after the live DBC changes", async () => {
    const history = deferred();
    const series = {
        channel: 1, signalName: "Speed", messageId: 123, dbcRevision: 1,
        data: [], frozen: { data: [], unit: "km/h", dbcRevision: 1 },
    };
    const ctx = harness(["loadPlotSeriesHistory", "mergePlotHistory"], {
        tracePlotPause: { lastSequence: 10, range: { min: 0, max: 30 } },
        invoke: () => history.promise,
    });
    const loading = ctx.loadPlotSeriesHistory(series);
    series.dbcRevision = 2;
    series.data.push({ sequence: 12, x: 25, y: 120 });
    history.resolve([
        { sequence: 10, timestamp_ms: 10000, value: 42 },
        { sequence: 11, timestamp_ms: 20000, value: 99 },
    ]);
    await loading;
    assert.deepEqual(Array.from(series.frozen.data, p => p.y), [42]);
    assert.deepEqual(series.data.map(p => p.y), [120]);
});

test("retained Trace plots use only history and live samples from their DBC revision", async () => {
    const messageId = 0x123;
    const oldSignal = { name: "Value", message_id: messageId, message_name: "Status", unit: "V" };
    const newSignal = { ...oldSignal, unit: "A" };
    const oldDbc = { revision: 1, messages: { [messageId]: { id: messageId, name: "Status", signals: [oldSignal] } } };
    const newDbc = { revision: 2, messages: { [messageId]: { id: messageId, name: "Status", signals: [newSignal] } } };
    const pane = { series: new Map() };
    const otherSeries = { dbcRevision: 2, data: [{ sequence: 2, x: 0.09, y: 700 }], lastValue: 700 };
    const other = { series: new Map([[`1::${messageId}::Value`, otherSeries]]) };
    const sidebarPane = { series: new Map() };
    const channel = { dbc: newDbc, captureDbcs: new Map([[1, oldDbc]]) };
    const inline = { sigKey: `dbc:1::1::${messageId}::Value`, data: [] };
    const pendingHistory = deferred();
    const ctx = harness([
        "addSignalToPane", "onCanFrameBatch", "sigKeysFor", "plotKey", "traceKey",
        "dbcMessageFor", "updateSignalRange", "pushTracePlotPoint", "rebindChannelPlots", "appendPlotPoint", "mergePlotHistory", "loadPlotSeriesHistory",
    ], {
        channels: new Map([[1, channel]]),
        plotPanes: [pane, sidebarPane], sigKeyCache: new Map(),
        tracePlotSigKeys: new Set([inline.sigKey]), tracePlots: new Map([[{}, inline]]),
        traceMode: "append", traceTabActive: false, viewPaused: false, appRunning: true, appStartTime: 0,
        traceLocalBuffer: [], traceMaxRows: 100, trimTraceRows() {},
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(),
        traceSeenMsgNames: new Set(), traceSeenNoJ1939: false,
        signalLastValues: new Map(), signalLastRaw: new Map(), signalMinValues: new Map(), signalMaxValues: new Map(),
        signalValueEls: new Map(), signalRangeEls: new Map(),
        invoke: async (command, args) => {
            assert.equal(command, "get_signal_history");
            assert.equal(args.dbcRevision, 1);
            return pendingHistory.promise;
        },
        pickPlotColor: () => "red", markPaneDirty() {}, syncDatasets() {},
        updateSignalHighlights() {}, scheduleAutoSave() {}, updateTraceEmptyState() {},
    });
    const frame = (sequence, revision, value) => ({
        sequence, format: "fd",
        channel_handle: 1, can_id: messageId, dbc_message_id: messageId, dbc_revision: revision,
        timestamp_ms: 100, data: [1], dlc: 1, signals: [value, 1],
    });
    const loading = ctx.addSignalToPane(pane, 1, oldSignal, 1);
    ctx.onCanFrameBatch([frame(3, 1, 2), frame(4, 1, 3)]);
    pendingHistory.resolve([
        { sequence: 1, timestamp_ms: 100, value: 1 },
        { sequence: 3, timestamp_ms: 100, value: 2 },
    ]);
    await loading;
    const [plotted] = pane.series.values();
    assert.equal(plotted.unit, "V");
    assert.equal(plotted.lastValue, 3);
    assert.deepEqual(Array.from(plotted.data, point => point.sequence), [1, 3, 4]);

    const historyRequests = [];
    ctx.invoke = async (_command, args) => {
        historyRequests.push(args.dbcRevision);
        return [{ sequence: 2, timestamp_ms: 90, value: 500 }];
    };
    // The DBC can change while an earlier history lookup in a bulk add is pending.
    await ctx.addSignalToPane(sidebarPane, 1, oldSignal);
    const [sidebarSeries] = sidebarPane.series.values();
    assert.deepEqual(historyRequests, [2]);
    assert.equal(sidebarSeries.unit, "A");
    ctx.plotPanes.push(other);

    ctx.onCanFrameBatch([frame(4, 1, 3), { ...frame(5, 2, 800), timestamp_sub_ms_us: 790 }]);
    assert.deepEqual(Array.from(plotted.data, point => point.y), [1, 2, 3]);
    assert.deepEqual(otherSeries.data.map(point => point.y), [700, 800]);
    assert.deepEqual(inline.data.map(point => point.y), [2, 3]);
    assert.equal(ctx.signalMaxValues.get(inline.sigKey), 3);
    // The DBC sidebar uses the same revision key as Trace signal ranges.
    const newKey = ctx.plotKey(1, messageId, oldSignal.name, 2);
    assert.equal(ctx.signalLastValues.get(inline.sigKey), 3);
    assert.equal(ctx.signalLastValues.get(newKey), 800);
    assert.equal(ctx.signalMinValues.get(newKey), 800);
    assert.deepEqual(Array.from(sidebarSeries.data, point => point.y), [500, 800]);

    // A buffered frame can reach the sidebar after a newer frame was displayed.
    ctx.onCanFrameBatch([{ ...frame(3, 2, 850), timestamp_ms: 95, signals: [850, 17] }]);
    assert.equal(ctx.signalLastValues.get(newKey), 800);
    assert.equal(ctx.signalLastRaw.get(newKey), 1);
    assert.equal(ctx.signalMaxValues.get(newKey), 850);

    // Buffered samples keep their source timing even when Trace uses host time.
    const lateSample = { ...frame(6, 2, 750), timestamp_ms: 105, timestamp_sub_ms_us: 120,
        sample_timestamp_ms: 100, sample_sub_ms_us: 450 };
    ctx.onCanFrameBatch([lateSample, lateSample]);
    assert.equal(ctx.traceLocalBuffer.find(entry => entry.sequence === 6).timestampMs, 105.12);
    assert.deepEqual(Array.from(sidebarSeries.data, point => point.y), [500, 850, 750, 800]);
    assert.deepEqual(Array.from(sidebarSeries.data, point => point.x), [0.09, 0.095, 0.10045, 0.10079]);
    assert.equal(sidebarSeries.lastValue, 800);

    const changedSignal = { ...newSignal, unit: "mA" };
    const changedDbc = { revision: 3, messages: { [messageId]: { id: messageId, name: "Status", signals: [changedSignal] } } };
    channel.captureDbcs.set(2, newDbc);
    channel.dbc = changedDbc;
    ctx.viewPaused = true;
    const frozen = sidebarSeries.data.slice();
    sidebarSeries.frozen = { data: frozen, unit: sidebarSeries.unit, dbcRevision: sidebarSeries.dbcRevision };
    ctx.rebindChannelPlots(1, changedDbc, false);
    ctx.onCanFrameBatch([frame(6, 3, 900)]);
    assert.equal(plotted.dbcRevision, 1);
    assert.equal(sidebarSeries.unit, "mA");
    assert.deepEqual(Array.from(sidebarSeries.data, point => point.y), [900]);
    assert.equal(sidebarSeries.frozen.data, frozen);
    assert.deepEqual(Array.from(frozen, point => point.y), [500, 850, 750, 800]);
    assert.equal(sidebarSeries.frozen.unit, "A");
    assert.equal(sidebarSeries.frozen.dbcRevision, 2);

    ctx.viewPaused = false;
    ctx.rebindChannelPlots(1, newDbc, true);
    assert.equal(plotted.dbcRevision, 2);
    assert.equal(plotted.unit, "A");
    assert.equal(plotted.lastValue, null);
    assert.equal(plotted.data.length, 0);
});

test("moving a plot signal preserves the source when the target has another DBC revision", () => {
    const key = "1::291::Value";
    const sourceSeries = { dbcRevision: 1 };
    const targetSeries = { dbcRevision: 2 };
    const source = { id: "source", series: new Map([[key, sourceSeries]]) };
    const target = { id: "target", series: new Map([[key, targetSeries]]) };
    const closed = [];
    const ctx = harness(["moveSigBetweenPanes"], {
        closePlotPane: id => { closed.push(id); },
        syncDatasets() {}, updateSignalHighlights() {}, scheduleAutoSave() {},
    });

    ctx.moveSigBetweenPanes(source, target, key);
    assert.equal(source.series.get(key), sourceSeries);
    assert.equal(target.series.get(key), targetSeries);
    assert.deepEqual(closed, []);

    targetSeries.dbcRevision = 1;
    ctx.moveSigBetweenPanes(source, target, key);
    assert.equal(source.series.size, 0);
    assert.equal(target.series.get(key), targetSeries);
    assert.deepEqual(closed, ["source"]);
});

test("the paused DBC sidebar keeps its signal definitions and values across reconnects", () => {
    const makeDbc = (revision, name, unit) => ({
        revision, messages: { 291: { id: 291, name: "Status", signals: [{ name, message_id: 291, unit }] } },
    });
    const oldDbc = makeDbc(1, "Voltage", "V");
    const newDbc = makeDbc(2, "Current", "A");
    const channel = { dbc: oldDbc };
    const makeElement = () => ({
        dataset: {}, classList: { add() {} }, setAttribute() {}, addEventListener() {},
        append(el) { this.appendChild(el); }, insertAdjacentHTML() {},
        appendChild(el) { (this.children ??= []).push(el); }, querySelector() { return {}; },
        set innerHTML(html) { this.html = html; this.children = []; }, get innerHTML() { return this.html; },
    });
    const tree = makeElement();
    const ctx = harness(["snapshotPlotPanes", "renderDbcTree", "resumeFromPause", "plotKey", "plotWindowEnd"], {
        channels: new Map([[1, channel]]), selectedChannel: 1, sidebarSnapshot: null, viewPaused: true, appStartTime: 0,
        appRunning: true, windowSizeSec: 60,
        document: { createElement: makeElement, getElementById: id => id === "dbc-tree" ? tree : { value: "Status" } },
        signalLastValues: new Map([["dbc:1::1::291::Voltage", 12]]), signalLastRaw: new Map(),
        signalMinValues: new Map(), signalMaxValues: new Map(), signalValueEls: new Map(), signalRangeEls: new Map(),
        signalEnums: new Map(), signalUnits: new Map(), plotPanes: [], traceMode: "overwrite", tracePendingOverwrite: new Map(),
        updateSignalHighlights() {}, isKeyPlotted: () => false, escapeHtml: String,
        sidebarValueText: (_key, value, unit) => `${value} ${unit}`,
        refreshSidebarValues() {}, applyTraceSort() {}, updateTraceEmptyState() {}, startScrollLoop() {},
    });

    ctx.snapshotPlotPanes();
    channel.dbc = newDbc;
    ctx.signalLastValues.set("dbc:2::1::291::Current", 3);
    ctx.renderDbcTree("Status");
    assert.match(tree.children[0].children[1].children[0].innerHTML, /12 V/);
    assert.ok(ctx.signalValueEls.has("dbc:1::1::291::Voltage"));

    ctx.viewPaused = false;
    ctx.resumeFromPause();
    assert.match(tree.children[0].children[1].children[0].innerHTML, /3 A/);
    assert.ok(ctx.signalValueEls.has("dbc:2::1::291::Current"));
});

test("Trace updates a hovered signal tooltip and removes it when the mux signal becomes inactive", () => {
    const cell = { dataset: { tip: "Raw: 11" } };
    const tooltipEl = { textContent: "Raw: 11", style: { display: "block" } };
    const ctx = harness(["updateTraceSignalCell", "hideTooltip"], {
        tooltipEl, tipTarget: cell, formatSigValue: String,
    });
    ctx.updateTraceSignalCell(cell, 42, 14);
    assert.equal(cell.textContent, "42");
    assert.equal(cell.dataset.tip, "Raw: 14");
    assert.equal(tooltipEl.textContent, "Raw: 14");
    ctx.updateTraceSignalCell(cell, undefined, undefined);
    assert.equal(cell.textContent, "—");
    assert.equal(cell.dataset.tip, undefined);
    assert.equal(ctx.tipTarget, null);
    assert.equal(tooltipEl.style.display, "none");
});

test("retained Trace rows resolve their original DBC after a reconnect", async () => {
    const original = { id: 0x123, signals: [{ name: "OldSignal", unit: "V" }] };
    const updated = { id: 0x123, signals: [{ name: "NewSignal", unit: "A" }] };
    const oldDbc = { revision: 1, messages: { 0x123: original } };
    const newDbc = { revision: 2, messages: { 0x123: updated } };
    const channel = { dbc: null, info: { backend: "socketcan" }, config: {}, available: true };
    const frame = {
        sequence: 1, dbc_message_id: 0x123, dbc_revision: 1, can_id: 0x123, timestamp_ms: 100, direction: "rx",
        channel_handle: 1, is_extended: false, format: "fd", message_name: "Status", data: [33], dlc: 1,
        signals: [{ name: "OldSignal", value: 33, raw: 11, unit: "V" }],
    };
    const openedDbcs = [oldDbc, newDbc];
    const ctx = harness(["openChannelByHandle", "loadTraceFrames", "traceKey", "dbcMessageFor", "interleaveFrameSignals"], {
        channels: new Map([[1, channel]]), sigKeyCache: new Map(), pgnMapCache: new Map(),
        rebindChannelPlots() {},
        invoke: async command => command === "open_channel" ? openedDbcs.shift() : [frame],
        traceMaxRows: 100, traceLoadGeneration: 0, traceLocalBuffer: [], traceSeenNoJ1939: false,
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(),
    });
    assert.equal(await ctx.openChannelByHandle(1), true);
    channel.open = false;
    assert.equal(await ctx.openChannelByHandle(1, true), true);
    assert.equal(channel.dbc, newDbc);
    assert.equal(await ctx.loadTraceFrames(), true);
    const [entry] = ctx.traceLocalBuffer;
    assert.equal(entry.dbcMessage, original);
    assert.equal(entry.dbcRevision, 1);
    assert.deepEqual(Array.from(entry.signals), [33, 11]);
});

test("Trace history waits for the reconnect response to install its DBC", async () => {
    const opened = deferred();
    const message = { id: 0x123, signals: [{ name: "Voltage", unit: "V" }] };
    const dbc = { revision: 2, messages: { 0x123: message } };
    const channel = { dbc: null, info: { backend: "socketcan" }, config: {} };
    const frame = {
        sequence: 1, dbc_message_id: 0x123, dbc_revision: 2, can_id: 0x123, timestamp_ms: 100,
        direction: "rx", channel_handle: 1, is_extended: false, format: "fd", message_name: "Status",
        data: [33], dlc: 1, signals: [{ name: "Voltage", value: 33, raw: 11, unit: "V" }],
    };
    const ctx = harness(["openChannelByHandle", "loadTraceFrames", "traceKey", "dbcMessageFor", "interleaveFrameSignals"], {
        channels: new Map([[1, channel]]), sigKeyCache: new Map(), pgnMapCache: new Map(),
        rebindChannelPlots() {},
        invoke: command => command === "open_channel" ? opened.promise : [frame],
        traceMaxRows: 100, traceLoadGeneration: 0, traceLocalBuffer: [], traceSeenNoJ1939: false,
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(),
    });
    const opening = ctx.openChannelByHandle(1, true);
    const loading = ctx.loadTraceFrames();
    await Promise.resolve();
    assert.equal(ctx.traceLocalBuffer.length, 0);
    opened.resolve(dbc);
    assert.equal(await opening, true);
    assert.equal(await loading, true);
    const [entry] = ctx.traceLocalBuffer;
    assert.equal(entry.dbcMessage, message);
    assert.deepEqual(Array.from(entry.signals), [33, 11]);
});

test("Trace keeps separate cycle times for CAN FD and Classical frames across history and live capture", async () => {
    const frames = [
        { format: "fd", brs: true, esi: true, timestamp_ms: 100, cycle_time_ms: null, dlc: 8, data: Array(8).fill(0) },
        { format: "classical", timestamp_ms: 103, cycle_time_ms: null, dlc: 8, data: Array(8).fill(0) },
        { format: "fd", brs: true, timestamp_ms: 110, cycle_time_ms: 10, dlc: 64, data: Array(64).fill(0xAB) },
        { format: "classical", timestamp_ms: 123, cycle_time_ms: 20, dlc: 8, data: Array(8).fill(0) },
    ].map((frame, i) => ({ ...frame, sequence: i + 1, can_id: 0x123, is_extended: true, channel_handle: 1, direction: "rx" }));
    const ctx = harness(["loadTraceFrames", "onCanFrameBatch", "traceKey"], {
        invoke: async () => frames, traceMaxRows: 100, traceLoadGeneration: 0, traceLocalBuffer: [],
        channels: new Map(), appRunning: true, traceMode: "append", traceTabActive: false,
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(),
        traceSeenNoJ1939: false, dbcMessageFor: () => null, interleaveFrameSignals: () => [],
        trimTraceRows() {}, updateTraceEmptyState() {},
    });
    const loading = ctx.loadTraceFrames();
    ctx.onCanFrameBatch([{ ...frames[2], sequence: 5, timestamp_ms: 130, cycle_time_ms: 20, signals: [] }]);
    assert.equal(await loading, true);
    const [inFlightFd, classic, longFd, firstClassic, shortFd] = ctx.traceLocalBuffer;
    assert.equal(inFlightFd.cycleTimeMs, 20);
    assert.equal(classic.cycleTimeMs, 20);
    assert.equal(longFd.cycleTimeMs, 10);
    assert.equal(longFd.brs, true);
    assert.equal(longFd.data[63], 0xAB);
    assert.equal(firstClassic.cycleTimeMs, null);
    assert.equal(shortFd.cycleTimeMs, null);
    assert.equal(shortFd.esi, true);

    // An older batched FD event can still be in flight when the snapshot arrives.
    ctx.onCanFrameBatch([
        { ...frames[0], signals: [] },
        { ...frames[3], sequence: 6, timestamp_ms: 148, cycle_time_ms: 25, signals: [] },
        { ...frames[2], sequence: 7, timestamp_ms: 150, cycle_time_ms: 20, signals: [] },
    ]);
    assert.deepEqual(Array.from(ctx.traceLocalBuffer.slice(0, 2), e => [e.format, e.cycleTimeMs]), [
        ["fd", 20], ["classical", 25],
    ]);
});

test("Trace merges in-flight CAN FD events with history without dropping equal-timestamp frames", async () => {
    const pending = deferred();
    const frame = sequence => ({
        sequence, format: "fd", brs: true, dlc: 12, data: Array(12).fill(0),
        can_id: 0x123, timestamp_ms: 100, cycle_time_ms: sequence === 1 ? null : 0, channel_handle: 1, direction: "rx", signals: [],
    });
    const ctx = harness(["loadTraceFrames", "onCanFrameBatch", "traceKey"], {
        invoke: () => pending.promise, traceMaxRows: 3, traceLoadGeneration: 0, traceLocalBuffer: [],
        channels: new Map(), appRunning: true, viewPaused: false, traceMode: "append", traceTabActive: false,
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(),
        traceSeenNoJ1939: false, dbcMessageFor: () => null, interleaveFrameSignals: () => [],
        trimTraceRows() {}, updateTraceEmptyState() {},
    });
    const loading = ctx.loadTraceFrames();
    ctx.onCanFrameBatch([frame(1), frame(2), frame(3)]);
    pending.resolve([frame(1), frame(2)]);
    assert.equal(await loading, false);
    assert.deepEqual(Array.from(ctx.traceLocalBuffer, f => f.sequence), [3, 2, 1]);
    assert.equal(ctx.traceSeenNoMsg, true);

    // A batch can also arrive after a later history response already included it.
    const next = deferred();
    ctx.invoke = () => next.promise;
    const reloading = ctx.loadTraceFrames();
    next.resolve([frame(2), frame(3), frame(4)]);
    assert.equal(await reloading, true);
    ctx.onCanFrameBatch([frame(4)]);
    assert.deepEqual(Array.from(ctx.traceLocalBuffer, f => f.sequence), [4, 3, 2]);
    assert.equal(ctx.traceLocalBuffer[2].cycleTimeMs, 0);

    const paused = deferred();
    ctx.invoke = () => paused.promise;
    const pausing = ctx.loadTraceFrames();
    ctx.viewPaused = true;
    paused.resolve([frame(5)]);
    assert.equal(await pausing, false);
    assert.deepEqual(Array.from(ctx.traceLocalBuffer, f => f.sequence), [4, 3, 2]);
});

test("Trace history keeps exact cycle times when a same-ID frame arrives after the snapshot", async () => {
    const frame = (sequence, timestamp, cycleTime) => ({
        sequence, can_id: 0x123, channel_handle: 1, format: "fd", direction: "rx",
        timestamp_ms: timestamp, cycle_time_ms: cycleTime, dlc: 1, data: [sequence], signals: [],
    });
    const [first, second, delayed, latest] = [frame(1, 10, null), frame(2, 20, 10), frame(3, 26, 6), frame(4, 40, 14)];
    const ctx = harness(["loadTraceFrames", "onCanFrameBatch", "traceKey"], {
        invoke: async () => [second, latest], traceMaxRows: 4, traceLoadGeneration: 0, traceLocalBuffer: [],
        channels: new Map(), appRunning: true, traceMode: "append", traceTabActive: false,
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(),
        traceSeenNoJ1939: false, dbcMessageFor: () => null, interleaveFrameSignals: () => [],
        trimTraceRows() { ctx.traceLocalBuffer.splice(ctx.traceMaxRows); }, updateTraceEmptyState() {},
    });
    ctx.onCanFrameBatch([first, second]);
    assert.equal(await ctx.loadTraceFrames(), true);
    ctx.onCanFrameBatch([delayed, latest]);
    assert.deepEqual(Array.from(ctx.traceLocalBuffer, frame => [frame.sequence, frame.cycleTimeMs]), [
        [4, 14], [3, 6], [2, 10], [1, null],
    ]);
});

test("A superseded Trace filter search cannot restore rows or schedule another history page", async () => {
    const previousPage = deferred();
    const frame = (sequence, canId) => ({
        sequence, can_id: canId, channel_handle: 1, direction: "rx",
        timestamp_ms: 100, dlc: 1, data: [sequence], signals: [],
    });
    const calls = [];
    const ctx = harness(["loadTraceFrames", "searchTraceHistory"], {
        firstCaptureFrameSequence: 4, clearedTraceSequence: 5, startupFirstFrameSequence: 20,
        traceLoadGeneration: 0, traceMaxRows: 2, channels: new Map(),
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(),
        traceSeenNoJ1939: false,
        dbcMessageFor: () => null, interleaveFrameSignals: () => [], updateTraceEmptyState() {},
        traceHistoryFilter: () => ({ can_ids: [1] }),
        invoke(command, { query }) {
            assert.equal(command, "trace_history_page");
            calls.push([query.first_sequence, query.before_sequence, query.filter.can_ids[0]]);
            return query.filter.can_ids[0] === 1 ? previousPage.promise
                : Promise.resolve({ frames: [frame(11, 2)], latest_sequence: 12, next_before_sequence: null });
        },
    });
    const previous = ctx.loadTraceFrames();
    ctx.traceHistoryFilter = () => ({ can_ids: [2] });
    assert.equal(await ctx.loadTraceFrames(), true);
    previousPage.resolve({ frames: [frame(15, 1)], latest_sequence: 15, next_before_sequence: 15 });
    assert.equal(await previous, false);
    assert.deepEqual(calls, [[6, 20, 1], [6, 20, 2]]);
    assert.deepEqual(Array.from(ctx.traceLocalBuffer, entry => entry.sequence), [11]);
    assert.equal(ctx.lastTraceSequence, 12);
});

test("Append Trace retains paused frames after backend history expires", async () => {
    const frame = sequence => ({
        sequence, can_id: 0x123, channel_handle: 1, format: "fd", direction: "rx",
        timestamp_ms: sequence * 10, dlc: 1, data: [sequence], signals: [],
    });
    const rendered = [];
    const ctx = harness(["onCanFrameBatch", "traceKey", "resumeFromPause", "refreshAppendTrace", "loadTraceFrames"], {
        invoke: async () => [frame(5)], traceMaxRows: 3, traceLoadGeneration: 0, traceLocalBuffer: [],
        channels: new Map(), appRunning: true, appStartTime: 0, traceMode: "append", traceTabActive: false,
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(),
        traceSeenNoJ1939: false, dbcMessageFor: () => null, interleaveFrameSignals: () => [],
        sidebarSnapshot: null, document: { getElementById: () => ({}) }, plotPanes: [],
        updateTraceEmptyState() {}, refreshSidebarValues() {}, startScrollLoop() {},
        trimTraceRows() { ctx.traceLocalBuffer.splice(ctx.traceMaxRows); },
        renderAppendTrace() {
            rendered.push(Array.from(ctx.traceLocalBuffer, entry => entry.sequence));
            ctx.traceAppendRenderPending = false;
        },
    });
    ctx.onCanFrameBatch([frame(1)]);
    ctx.viewPaused = true;
    ctx.onCanFrameBatch([frame(2), frame(3), frame(4), frame(5)]);
    assert.deepEqual(Array.from(ctx.traceLocalBuffer, entry => entry.sequence), [1]);
    assert.deepEqual(Array.from(ctx.tracePendingAppend, entry => entry.sequence), [5, 4, 3]);
    assert.deepEqual(rendered, []);

    ctx.viewPaused = false;
    ctx.resumeFromPause();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(rendered, [[5, 4, 3]]);
    assert.equal(ctx.tracePendingAppend.length, 0);

    ctx.onCanFrameBatch([frame(6)]);
    ctx.viewPaused = true;
    ctx.onCanFrameBatch([frame(7)]);
    ctx.traceTabActive = true;
    let historyRequests = 0;
    ctx.invoke = async () => { historyRequests++; throw new Error("history unavailable"); };
    await ctx.refreshAppendTrace();
    assert.deepEqual(rendered.at(-1), [6, 5, 4]);
    assert.deepEqual(Array.from(ctx.tracePendingAppend, entry => entry.sequence), [7]);
    assert.equal(historyRequests, 0);
});

function appendTraceHarness(globals = {}) {
    return harness(["appendTraceEntries", "trimTraceRows", "renderAppendTrace", "traceEntrySortKey", "compareSortKeys", "traceFormatLabel"], {
        traceLocalBuffer: [], traceMaxRows: 3, traceTabActive: true, traceSortCol: null,
        traceAppendVisible: [], traceAppendOffsets: [0], traceAppendExpanded: new Map(),
        document: { getElementById: () => ({ scrollTop: 0 }) },
        updateTraceAppendOffsets() {}, renderAppendTraceViewport() {}, updateTraceEmptyState() {},
        ...globals,
    });
}

test("All frames displays delayed TX by timestamp while retaining rows in capture order", () => {
    const ctx = appendTraceHarness();
    const rx = { sequence: 1, timestampMs: 102, direction: "rx" };
    const tx = { sequence: 2, timestampMs: 100, direction: "tx" };
    const sameTick = { sequence: 3, timestampMs: 102, direction: "rx" };
    ctx.appendTraceEntries([rx]);
    ctx.renderAppendTrace();
    ctx.appendTraceEntries([tx, sameTick]);
    ctx.renderAppendTrace();
    assert.deepEqual(Array.from(ctx.traceAppendVisible), [sameTick, rx, tx]);
    assert.deepEqual(Array.from(ctx.traceLocalBuffer), [sameTick, tx, rx]);

    ctx.traceSortCol = "ts";
    ctx.traceSortDir = "asc";
    ctx.renderAppendTrace();
    assert.deepEqual(Array.from(ctx.traceAppendVisible), [tx, sameTick, rx]);
});

test("Append Trace retains expanded frames across delayed batches and refreshes", () => {
    const ctx = appendTraceHarness();
    const append = (...sequences) => ctx.appendTraceEntries(sequences.map(sequence => ({ sequence, canId: sequence })));
    append(3, 4);
    const expanded = ctx.traceLocalBuffer[0];
    ctx.traceAppendExpanded.set(expanded, []);
    append(1, 2);
    assert.deepEqual(Array.from(ctx.traceLocalBuffer, e => e.sequence), [4, 3, 2]);

    ctx.traceTabActive = false;
    append(5);
    assert.equal(ctx.traceAppendRenderPending, true);
    ctx.traceTabActive = true;
    ctx.renderAppendTrace();
    assert.deepEqual(Array.from(ctx.traceAppendVisible, e => e.sequence), [5, 4, 3]);
    assert.equal(ctx.traceAppendVisible[1], expanded);
    assert.deepEqual([...ctx.traceAppendExpanded.keys()], [expanded]);
    assert.equal(ctx.traceAppendRenderPending, false);

    ctx.traceEntryVisible = entry => entry.canId !== 4;
    ctx.renderAppendTrace();
    assert.deepEqual(Array.from(ctx.traceAppendVisible, e => e.sequence), [5, 3]);
    assert.equal(ctx.traceAppendExpanded.size, 0);

    ctx.traceEntryVisible = () => true;
    const retained = ctx.traceAppendVisible[0];
    append(7, 5, 6, 6);
    ctx.renderAppendTrace();
    assert.deepEqual(Array.from(ctx.traceAppendVisible, entry => entry.sequence), [7, 6, 5]);
    assert.equal(ctx.traceAppendVisible[2], retained);
});

test("Append Trace sorts equal-format frames newest first after a delayed reconnect batch", () => {
    const ctx = appendTraceHarness({ traceSortCol: "format", traceSortDir: "asc" });
    ctx.appendTraceEntries([{ format: "classical", sequence: 2 }, { format: "fd", sequence: 4 }]);
    ctx.renderAppendTrace();
    ctx.appendTraceEntries([{ format: "fd", sequence: 3 }]);
    ctx.renderAppendTrace();
    assert.deepEqual(Array.from(ctx.traceAppendVisible, entry => entry.sequence), [2, 4, 3]);
});

for (const traceMode of ["append", "overwrite"]) test(`Trace keeps startup CAN FD frames in ${traceMode} mode`, async () => {
    const opened = deferred(), restore = deferred(), restoring = deferred();
    const channel = { info: { backend: "socketcan" }, open: false };
    const sparseMessage = { id: 0x456, name: "Sparse", signals: [{ name: "Value" }] };
    const ctx = harness(["startApp", "finishStartingCapture", "onCanFrameBatch", "traceKey", "updateSignalRange"], {
        channels: new Map([[1, channel]]), appRunning: false, appStartTime: 0,
        startingCapture: null, stoppingCapture: null, startupFrames: [], startupEarlierFrames: new Map(), startupSignalFrames: new Map(),
        traceMaxRows: 2, traceMode, traceTabActive: false, traceLocalBuffer: [{ sequence: 0 }], traceRowEls: new Map(),
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(),
        traceSeenNoJ1939: false, traceFilterMsgNames: null, sidebarSnapshot: null,
        signalLastValues: new Map(), signalLastRaw: new Map(), signalMinValues: new Map(), signalMaxValues: new Map(),
        signalValueEls: new Map(), signalRangeEls: new Map(), tracePlotSigKeys: new Set(),
        sigKeysFor: () => [{ plot: "sparse", trace: "sparse" }],
        simEntries: new Map(), plotPanes: [], document: { getElementById: () => ({ value: "", classList: { add() {} }, appendChild() {} }) },
        invoke: async command => {
            assert.equal(command, "finish_capture_start");
            return { started_ms: 80, capture_id: 1 };
        },
        openConfiguredChannels: () => { ctx.startupFirstFrameSequence = 1; return opened.promise; },
        restoreProjectEntries: () => { restoring.resolve(); return restore.promise; },
        clearTrace: () => { ctx.traceLocalBuffer = []; },
        dbcMessageFor: (_handle, canId) => { assert.equal(channel.dbc.revision, 1); return canId === 0x456 ? sparseMessage : null; },
        trimTraceRows() { ctx.traceLocalBuffer.splice(ctx.traceMaxRows); }, updateTraceEmptyState() {}, reconcileSimMessages() {}, renderDbcTree() {},
        updatePauseViewBtn() {}, updateSimTxStatus() {}, startScrollLoop() {}, startBusStatsPoll() {},
        buildTraceRow: entry => ({ ...entry }), updateTraceRowEl: Object.assign, applyTraceSort() {},
    });
    const frame = (sequence, canId = 0x123, timestamp = 100 + sequence) => ({ sequence, channel_handle: 1, can_id: canId, timestamp_ms: timestamp,
        cycle_time_ms: sequence === 1 || sequence === 6 ? null : 1,
        format: "fd", direction: "rx", dlc: 12, data: Array(12).fill(0), signals: canId === 0x456 ? [sequence, sequence * 2] : [] });
    const starting = ctx.startApp();
    ctx.onCanFrameBatch([frame(0)]); // an event from the previous capture
    channel.opening = {};
    ctx.onCanFrameBatch([
        { ...frame(1, 0x456, 80), signals: [1, 2] },
        { ...frame(2, 0x456, 81), signals: [8, 16] },
        { ...frame(3, 0x456, 82), signals: [4, 8] },
        { ...frame(4, 0x456, 83), signals: [null, null] },
        { ...frame(5, 0x456, 84), signals: [null, null] },
    ].map(event => ({ ...event, dbc_message_id: 0x456, dbc_revision: 1 })));
    ctx.onCanFrameBatch([frame(6), frame(7)]);
    assert.equal(ctx.traceLocalBuffer[0].sequence, 0);
    Object.assign(channel, { open: true, dbc: { revision: 1 } });
    delete channel.opening;
    opened.resolve(true);
    await restoring.promise;
    ctx.onCanFrameBatch([frame(0)]);
    ctx.onCanFrameBatch([frame(8)]);
    restore.resolve();
    await starting;
    if (traceMode === "append") {
        assert.deepEqual(Array.from(ctx.traceLocalBuffer, f => f.sequence), [8, 7]);
    } else {
        const byId = new Map([...ctx.traceRowEls.values()].map(row => [row.canId, row]));
        assert.equal(byId.get(0x456)?.sequence, 5);
        assert.equal(byId.get(0x456)?.count, 5, "earlier signal extrema are counted once");
        assert.equal(byId.get(0x456)?.cycleTimeMs, 1);
        assert.equal(byId.get(0x123)?.sequence, 8);
        assert.equal(byId.get(0x123)?.count, 3);
    }
    assert.equal(ctx.appStartTime, 80);
    assert.equal(ctx.firstCaptureFrameSequence, 1);
    assert.equal(ctx.signalLastValues.get("sparse"), 4);
    assert.equal(ctx.signalLastRaw.get("sparse"), 8);
    assert.equal(ctx.signalMinValues.get("sparse"), 1);
    assert.equal(ctx.signalMaxValues.get("sparse"), 8);
});

for (const delayed of [false, true]) test(delayed
    ? "FD samples in the first delayed batch use the backend capture clock"
    : "capture startup retains plotted FD samples and cycle timing beyond the Trace row limit", async () => {
    const opened = deferred();
    const signal = { name: "Value", message_id: 0x123, message_name: "Status", unit: "V" };
    const message = { id: 0x123, name: "Status", signals: [signal] };
    const channel = { info: { backend: "socketcan" }, open: true, dbc: { revision: 1 } };
    const series = { channel: 1, messageId: 0x123, signalName: "Value", dbcRevision: 1, data: [] };
    const pane = { series: new Map([["1::291::Value", series]]), chart: { options: { scales: { x: {} } }, update() {} } };
    const ctx = harness([
        "startApp", "finishStartingCapture", "onCanFrameBatch", "traceKey", "plotKey", "sigKeysFor",
        "appendPlotPoint", "mergePlotHistory", "loadPlotSeriesHistory", "updateSignalRange",
    ], {
        channels: new Map([[1, channel]]), appRunning: false, appStartTime: 0,
        startingCapture: null, stoppingCapture: null, startupFrames: [], startupEarlierFrames: new Map(), startupSignalFrames: new Map(), startupFirstFrameSequence: 2,
        traceMaxRows: 2, traceMode: "append", traceTabActive: false, traceLocalBuffer: [], traceFilterMsgNames: null, sidebarSnapshot: null,
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(),
        traceSeenNoJ1939: false,
        signalLastValues: new Map(), signalLastRaw: new Map(), signalMinValues: new Map(), signalMaxValues: new Map(),
        signalValueEls: new Map(), signalRangeEls: new Map(), sigKeyCache: new Map(), tracePlotSigKeys: new Set(),
        simEntries: new Map(), plotPanes: [pane], windowSizeSec: 60,
        document: { getElementById: () => ({ value: "", classList: { add() {} } }) },
        openConfiguredChannels: () => opened.promise, restoreProjectEntries: async () => {},
        dbcMessageFor: () => message, clearTrace() {}, trimTraceRows() { ctx.traceLocalBuffer.splice(ctx.traceMaxRows); }, updateTraceEmptyState() {},
        reconcileSimMessages() {}, renderDbcTree() {}, updatePauseViewBtn() {}, updateSimTxStatus() {},
        setPaneCursors() {}, clearPaneZoom() {}, startScrollLoop() {}, startBusStatsPoll() {}, markPaneDirty() {}, syncDatasets() {},
        invoke: async (command, args) => {
            if (command === "finish_capture_start") return { started_ms: 102, capture_id: 1 };
            assert.equal(command, "get_signal_history");
            assert.equal(args.dbcRevision, 1);
            return [1, 2, 3, 4].map(sequence => ({ sequence, timestamp_ms: 100 + sequence, value: sequence }));
        },
    });
    const batch = [2, 3, 4].map(sequence => ({
        sequence, channel_handle: 1, can_id: 0x123, timestamp_ms: 100 + sequence, format: "fd",
        direction: "rx", cycle_time_ms: sequence === 2 ? null : 1, dlc: 12, data: Array(12).fill(0), signals: [sequence, sequence], dbc_revision: 1,
    }));
    const starting = ctx.startApp();
    if (!delayed) ctx.onCanFrameBatch(batch);
    opened.resolve(true);
    await starting;
    if (delayed) ctx.onCanFrameBatch(batch);
    assert.deepEqual(Array.from(ctx.traceLocalBuffer, frame => [frame.sequence, frame.cycleTimeMs]), [[4, 1], [3, 1]]);
    assert.deepEqual(Array.from(series.data, point => point.sequence), [2, 3, 4]);
    assert.deepEqual(Array.from(series.data, point => point.x), [0, 0.001, 0.002]);
});

test("dropping a message or signal resolves its current DBC definition", () => {
    const messageId = 0x123;
    const signal = { name: "Value", message_id: messageId, unit: "V" };
    const message = { key: messageId, dlc: 8, signals: [signal] };
    const channel = { dbc: { messages: { [messageId]: message } } };
    const ctx = harness(["parseDragSignal", "parseDragMessage", "sidebarActionDbc"], { channels: new Map([[1, channel]]) });
    const drag = payload => ({ dataTransfer: { getData: () => JSON.stringify(payload) } });
    const signalDrag = drag({ channel: 1, messageId, signalName: signal.name });
    const messageDrag = drag({ channel: 1, messageId });
    const editedSignal = { ...signal, unit: "A" };
    const editedMessage = { ...message, dlc: 12, frame_format: "fd", signals: [editedSignal] };

    channel.dbc = { messages: { [messageId]: editedMessage } };
    assert.equal(ctx.parseDragSignal(signalDrag)?.sig, editedSignal);
    assert.equal(ctx.parseDragMessage(messageDrag)?.msg, editedMessage);

    channel.dbc = { messages: {} };
    assert.equal(ctx.parseDragSignal(signalDrag), null);
    assert.equal(ctx.parseDragMessage(messageDrag), null);
});

test("paused sidebar actions reject stale definitions after a reconnect", () => {
    const originalSignal = { name: "Value", message_id: 291, unit: "V" };
    const originalMessage = { key: 291, signals: [originalSignal] };
    const originalDbc = { revision: 1, messages: { 291: originalMessage } };
    const editedSignal = { ...originalSignal, unit: "A" };
    const editedMessage = { ...originalMessage, dlc: 12, frame_format: "fd", signals: [editedSignal] };
    const channel = { dbc: originalDbc };
    const warnings = [];
    const ctx = harness(["sidebarActionDbc", "sigFromRow", "msgFromSummary", "parseDragSignal", "parseDragMessage"], {
        channels: new Map([[1, channel]]), viewPaused: true,
        sidebarSnapshot: { dbcs: new Map([[1, originalDbc]]) },
        log: (_level, message) => warnings.push(message),
    });
    const row = { dataset: { channel: "1", messageId: "291", signal: "Value" } };
    const summary = { closest: () => row };
    const drag = { dataTransfer: { getData: () => JSON.stringify({ channel: 1, messageId: 291, signalName: "Value" }) } };
    const lookup = () => [ctx.sigFromRow(row)?.sig, ctx.msgFromSummary(summary)?.msg,
        ctx.parseDragSignal(drag)?.sig, ctx.parseDragMessage(drag)?.msg];

    assert.deepEqual(lookup(), [originalSignal, originalMessage, originalSignal, originalMessage]);

    channel.dbc = { revision: 2, messages: { 291: editedMessage } };
    assert.deepEqual(lookup(), [undefined, undefined, undefined, undefined]);
    assert.equal(warnings.length, 4);
    assert.match(warnings[0], /Resume the view/);

    ctx.viewPaused = false;
    assert.deepEqual(lookup(), [editedSignal, editedMessage, editedSignal, editedMessage]);
});

test("the stopped capture can reload history and receive delayed batches across a failed restart", async () => {
    const reload = deferred();
    const opening = deferred();
    const attempted = deferred();
    const previousFrame = { sequence: 12, channel_handle: 1, can_id: 0x123, data: [1], signals: [] };
    const ctx = harness(["startApp", "finishStartingCapture", "openConfiguredChannels", "refreshHardware", "loadTraceFrames", "onCanFrameBatch"], {
        firstCaptureFrameSequence: 10, appRunning: false, appStartTime: 100,
        startingCapture: null, stoppingCapture: null, startupFrames: [], startupEarlierFrames: new Map(), startupSignalFrames: new Map(),
        channels: new Map([[1, { info: { backend: "socketcan", name: "can0" }, config: {}, openedInCapture: true }],
            [2, { info: { backend: "socketcand", name: "can://localhost/vcan0" }, config: {}, openedInCapture: true,
                openAttempt: 4, firstOpenAttempt: 3 }]]),
        ghostChannels: [], pendingPaneSignals: [], pendingSimMessages: [], simEntries: new Map(),
        traceLocalBuffer: [], traceLoadGeneration: 0, traceMaxRows: 100,
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(), traceSeenNoJ1939: false,
        traceMode: "append", traceTabActive: false, trimTraceRows() {}, updateTraceEmptyState() {},
        renderChannelList() {}, dbcMessageFor: () => null, interleaveFrameSignals: () => [],
        openChannelByHandle: () => { attempted.resolve(); return opening.promise; },
        invoke: async command => {
            if (command === "reload_backends") return reload.promise;
            assert.equal(command, "get_frames", "a failed restart must not commit a new capture");
            return [previousFrame];
        },
        clearTrace: () => assert.fail("the previous Trace must stay visible"),
    });

    const restarting = ctx.startApp();
    ctx.onCanFrameBatch([{ ...previousFrame, sequence: 10 }]);
    reload.resolve({
        first_frame_sequence: 14,
        remapped: [{ old_handle: 1, new_handle: 1, backend: "socketcan", available: true },
            { old_handle: 2, new_handle: 2, backend: "socketcand", available: false }],
    });
    await attempted.promise;
    ctx.onCanFrameBatch([{ ...previousFrame, sequence: 11, channel_handle: 2, open_attempt: 3 }]);
    assert.deepEqual(Array.from(ctx.traceLocalBuffer, frame => frame.sequence), [11, 10]);
    const loaded = await ctx.loadTraceFrames();
    opening.resolve(false);
    await restarting;
    ctx.onCanFrameBatch([{ ...previousFrame, sequence: 13, channel_handle: 2, open_attempt: 4 }]);

    assert.equal(loaded, true);
    assert.deepEqual(Array.from(ctx.traceLocalBuffer, frame => frame.sequence), [13, 12, 11, 10]);
    assert.equal(ctx.channels.get(2).openAttempt, 4);
    assert.equal(ctx.firstCaptureFrameSequence, 10);
    assert.equal(ctx.startupFirstFrameSequence, null);
    assert.equal(ctx.appStartTime, 100);
    assert.equal(ctx.appRunning, false);
});

test("a local channel opening during restart keeps the stopped Trace's DBC and plot", async () => {
    const oldMessage = { id: 0x123, signals: [{ name: "Value", unit: "V" }] };
    const oldDbc = { revision: 1, messages: { 0x123: oldMessage } };
    const newMessage = { id: 0x123, signals: [{ name: "Value", unit: "A" }] };
    const newDbc = { revision: 2, messages: { 0x123: newMessage } };
    const channel = { info: { backend: "socketcan" }, config: {}, dbc: oldDbc, captureDbcs: new Map([[1, oldDbc]]) };
    const oldFrame = {
        sequence: 4, channel_handle: 1, can_id: 0x123, dbc_message_id: 0x123, dbc_revision: 1,
        data: [33], signals: [{ name: "Value", value: 33, raw: 33 }],
    };
    const ctx = harness(["openChannelByHandle", "loadTraceFrames", "dbcMessageFor", "interleaveFrameSignals"], {
        channels: new Map([[1, channel]]), startupFirstFrameSequence: 5,
        sigKeyCache: new Map(), pgnMapCache: new Map(),
        rebindChannelPlots: () => assert.fail("the stopped plot must survive until the restart commits"),
        invoke: async command => command === "open_channel" ? newDbc : [oldFrame],
        traceMaxRows: 1, traceLoadGeneration: 0, traceLocalBuffer: [],
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(), traceSeenNoJ1939: false,
    });

    assert.equal(await ctx.openChannelByHandle(1), true);
    assert.equal(channel.dbc, newDbc);
    assert.equal(await ctx.loadTraceFrames(), true);
    assert.equal(ctx.traceLocalBuffer[0].dbcMessage, oldMessage);
    assert.deepEqual(Array.from(ctx.traceLocalBuffer[0].signals), [33, 33]);
});

test("clearing the stopped Trace during restart preserves incoming startup frames", async () => {
    const ctx = harness(["clearCapturedTrace"], {
        traceCaptureId: 3, startupFirstFrameSequence: 5, lastTraceSequence: 3,
        invoke: async (command, args) => {
            assert.equal(command, "clear_trace_timing");
            assert.equal(args.captureId, 3);
            return 4;
        },
        clearTrace() {}, applyTraceEntries() {},
    });

    await ctx.clearCapturedTrace();
    assert.equal(ctx.clearedTraceSequence, 4);
});

test("the first Socketcand connection after a restart rebinds Trace plots even after a retry", async () => {
    const oldSignal = { name: "Value", message_id: 291, message_name: "Status", unit: "V" };
    const newSignal = { ...oldSignal, unit: "A" };
    const oldDbc = { revision: 1, messages: { 291: { signals: [oldSignal] } } };
    const newDbc = { revision: 2, messages: { 291: { signals: [newSignal] } } };
    const series = { channel: 1, messageId: 291, signalName: "Value", unit: "V", dbcRevision: 1,
        followsChannelDbc: false, data: [], lastValue: null };
    const channel = { info: { backend: "socketcand", name: "can://localhost/vcan0" }, config: {}, open: false, dbc: oldDbc };
    let response = oldDbc;
    const ctx = harness(["refreshHardware", "openChannelByHandle", "rebindChannelPlots", "onCanFrameBatch"], {
        channels: new Map([[1, channel]]), firstCaptureFrameSequence: 10,
        appRunning: true, pendingTraceClear: { entries: [], repeat: false }, dbcMessageFor: () => null,
        sigKeyCache: new Map(), pgnMapCache: new Map(), plotPanes: [{ series: new Map([["Value", series]]) }],
        ghostChannels: [], pendingPaneSignals: [], pendingSimMessages: [], simEntries: new Map(),
        startupFrames: [], startupEarlierFrames: new Map(), startupSignalFrames: new Map(),
        renderChannelList() {}, syncDatasets() {},
        invoke: async command => {
            if (command === "reload_backends") {
                return { first_frame_sequence: 10, remapped: [{ old_handle: 1, new_handle: 1, backend: "socketcand", available: true }] };
            }
            assert.equal(command, "open_channel");
            if (!response) throw new Error("server unavailable");
            return response;
        },
    });

    assert.equal(await ctx.openChannelByHandle(1), true);
    assert.equal(await ctx.refreshHardware(true), true);
    ctx.startupFirstFrameSequence = null; // Remote attempts start after capture commits.
    const remapped = ctx.channels.get(1);
    response = null;
    assert.equal(await ctx.openChannelByHandle(1), false);

    response = newDbc;
    assert.equal(await ctx.openChannelByHandle(1, true), true);
    assert.equal(series.dbcRevision, 2);
    assert.equal(series.unit, "A");
    assert.deepEqual([...remapped.captureDbcs.keys()], [2]);

    // A later reconnect in the same capture should still retain historical definitions.
    remapped.open = false;
    response = { ...newDbc, revision: 3 };
    assert.equal(await ctx.openChannelByHandle(1, true), true);
    assert.equal(series.dbcRevision, 2);
    assert.deepEqual([...remapped.captureDbcs.keys()], [2, 3]);
    assert.equal(remapped.firstOpenAttempt, 3);

    // A previous connection's batch can arrive after the new open response.
    // Keep frames from this capture, even if a newer attempt is already active.
    const frame = (sequence, open_attempt) => ({
        sequence, open_attempt, channel_handle: 1, can_id: 0x123, is_extended: false,
        format: "fd", data: [sequence], dlc: 1, timestamp_ms: 100, signals: [],
    });
    ctx.onCanFrameBatch([frame(9, 1), frame(11, 3), frame(12, 4), frame(13, 5)]);
    assert.deepEqual(ctx.pendingTraceClear.entries.map(entry => entry.sequence), [11, 12]);
});

test("stopping capture fills in the final frames before freezing Append Trace", async () => {
    const frame = { sequence: 2, channel_handle: 1, can_id: 0x123, format: "fd", dlc: 12,
        timestamp_ms: 100, direction: "rx", data: Array(12).fill(0), signals: [] };
    const channel = { open: true, info: { name: "vcan0" } };
    const calls = [];
    const ctx = harness(["finishStoppingCapture", "refreshAppendTrace", "loadTraceFrames"], {
        traceMode: "append", traceTabActive: true, traceLoadGeneration: 0, traceMaxRows: 100,
        traceLocalBuffer: [{ sequence: 1 }], appRunning: true, simEntries: new Map(), channels: new Map([[1, channel]]),
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(), traceSeenNoJ1939: false,
        channelRecoveryTimers: new Map(), channelRecoveryTasks: new Map(), failedChannelCloses: new Map(),
        document: { getElementById: () => ({ classList: { remove() {} } }) },
        dbcMessageFor: () => null, interleaveFrameSignals: () => [],
        updateSimTxStatus() {}, updatePauseViewBtn() {}, stopBusStatsPoll() {}, renderChannelList() {},
        renderAppendTrace() { calls.push("render"); },
        invoke: async command => {
            calls.push(command);
            if (command === "get_frames") return [frame];
        },
    });

    await ctx.finishStoppingCapture();
    assert.deepEqual(calls, ["stop_capture_protocols", "close_channel", "get_frames", "render"]);
    assert.deepEqual(Array.from(ctx.traceLocalBuffer, entry => entry.sequence), [2, 1]);
});

for (const connected of [true, false]) test(connected
    ? "stopping a Socketcand open preserves frames captured before its response"
    : "stopping a pending Socketcand handshake does not wait for the open response", async () => {
    const openReply = deferred();
    const closeReply = deferred();
    const channel = { info: { backend: "socketcand", name: "can://localhost/vcan0" }, config: {}, open: false };
    const dbc = { revision: 1, messages: {} };
    const ctx = harness(["openChannelByHandle", "finishStoppingCapture", "onCanFrameBatch", "traceKey"], {
        appRunning: true, startingCapture: null, channels: new Map([[1, channel]]),
        traceMode: "overwrite", traceRowEls: new Map(), pendingTraceClear: { entries: [], repeat: false },
        channelRecoveryTimers: new Map(), channelRecoveryTasks: new Map(), failedChannelCloses: new Map(),
        sigKeyCache: new Map(), pgnMapCache: new Map(), simEntries: new Map(),
        dbcMessageFor() { return channel.dbc === dbc ? { name: "Status" } : null; },
        document: { getElementById: () => ({ classList: { remove() {} } }) },
        rebindChannelPlots() {}, updateSimTxStatus() {}, updatePauseViewBtn() {}, stopBusStatsPoll() {}, renderChannelList() {},
        invoke(command, args) {
            if (command === "open_channel") return openReply.promise;
            if (command === "stop_capture_protocols") return Promise.resolve();
            assert.equal(command, "close_channel");
            assert.equal(args.socketcandAttempt, 1);
            return closeReply.promise;
        },
    });
    const frame = sequence => ({
        sequence, open_attempt: 1, channel_handle: 1, can_id: 0x123, is_extended: false,
        format: "fd", timestamp_ms: 100, dlc: 12, data: Array(12).fill(0), signals: [], dbc_revision: 1,
    });

    const opening = ctx.openChannelByHandle(1);
    if (connected) ctx.onCanFrameBatch([frame(1)]);
    const stopping = ctx.finishStoppingCapture();
    closeReply.resolve(connected);
    if (connected) {
        let stopped = false;
        void stopping.then(() => { stopped = true; });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(stopped, false);
        ctx.onCanFrameBatch([frame(2)]);
        openReply.resolve(dbc);
        await stopping;
        assert.equal(await opening, true);
        ctx.onCanFrameBatch([frame(3)]);
        assert.deepEqual(Array.from(ctx.pendingTraceClear.entries, entry => [entry.sequence, entry.messageName]), [
            [1, "Status"], [2, "Status"], [3, "Status"],
        ]);
    } else {
        await stopping;
        openReply.reject(new Error("Socketcand open cancelled"));
        assert.equal(await opening, false);
        assert.equal(ctx.pendingTraceClear.entries.length, 0);
    }
    assert.equal(channel.open, false);
    assert.equal(channel.opening, undefined);
});

test("Latest Trace and plots retain the final CAN FD batch delivered after Stop", async () => {
    const channel = { open: true, openedInCapture: true, openAttempt: 4, firstOpenAttempt: 3,
        info: { name: "can0", backend: "socketcand" } };
    const row = { dataset: { sequence: "10" } };
    const series = { dbcRevision: 1, data: [] };
    let inlineUpdates = 0;
    const axis = {};
    const inline = { sigKey: "sample", data: [], chart: { options: { scales: { x: axis } }, update: () => { inlineUpdates++; } } };
    let now = 120_100;
    const ctx = harness(["finishStoppingCapture", "onCanFrameBatch", "traceKey", "pushTracePlotPoint", "tracePlotTick"], {
        appRunning: true, appStartTime: 100, startingCapture: null, firstCaptureFrameSequence: 10,
        Date: { now: () => now },
        channels: new Map([[1, channel]]), simEntries: new Map(),
        channelRecoveryTimers: new Map(), channelRecoveryTasks: new Map(), failedChannelCloses: new Map(),
        traceMode: "overwrite", traceRowEls: new Map([["1::291::rx::std::fd", row]]),
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(), traceSeenNoJ1939: false,
        tracePlotSigKeys: new Set(["sample"]), plotPanes: [{ series: new Map([["plot", series]]) }],
        tracePlots: new Map([[{ isConnected: true }, inline]]), tracePlotRaf: null, traceTabActive: true, windowSizeSec: 60,
        signalLastValues: new Map(), signalLastRaw: new Map(), signalValueEls: new Map(), signalRangeEls: new Map(),
        document: { getElementById: () => ({ classList: { remove() {} } }) },
        dbcMessageFor: () => ({ name: "Status" }), sigKeysFor: () => [{ plot: "plot", trace: "sample" }],
        appendPlotPoint: (target, sequence, x, y) => target.data.push({ sequence, x, y }),
        updateTraceRowEl(tr, entry) { tr.dataset.sequence = String(entry.sequence); },
        updateSimTxStatus() {}, updatePauseViewBtn() {}, stopBusStatsPoll() {}, renderChannelList() {},
        applyTraceSort() {}, updateTraceEmptyState() {}, updateSignalRange() {}, markPaneDirty() {},
        invoke: async command => {
            assert.equal(command, "close_channel");
            now += 1_000;
        },
        requestAnimationFrame: () => 1,
    });
    const frame = (sequence, open_attempt, channel_handle = 1) => ({
        sequence, open_attempt, channel_handle, can_id: 0x123, format: "fd",
        timestamp_ms: 120_100 + sequence, dlc: 1, data: [sequence], dbc_revision: 1, signals: [sequence, sequence],
    });

    await ctx.finishStoppingCapture();
    ctx.onCanFrameBatch([frame(9, 3), frame(11, 3), frame(12, 4), frame(13, 5), frame(14, 4, 2)]);
    assert.equal(row.dataset.sequence, "12");
    assert.deepEqual(series.data.map(point => point.sequence), [11, 12]);
    assert.equal(ctx.signalLastValues.get("sample"), 12);
    assert.deepEqual(inline.data.map(point => point.sequence), [11, 12]);
    now += 120_000;
    ctx.tracePlotTick();
    ctx.tracePlotTick();
    assert.equal(inlineUpdates, 1);
    assert.deepEqual(axis, { min: 61, max: 121 });
});

test("an inline plot opened after Stop shows samples in the stopped capture's window", async () => {
    const makeElement = () => ({ dataset: {}, appendChild() {} });
    const signalRow = { cells: [], classList: { add() {} }, after() {}, querySelector: () => null };
    let chart;
    const ctx = harness(["toggleTracePlot", "plotWindowEnd", "mergePlotHistory", "plotScaleStyle", "plotDatasetColors"], {
        appRunning: false, appStartTime: 100, stoppedPlotWindowEnd: 120, windowSizeSec: 60,
        Date: { now: () => 300_100 }, traceMode: "overwrite",
        plotColors: { series: ["red"], border: "gray", grid: "gray", ticks: "black" },
        document: { createElement: makeElement }, plotKey: () => "sample",
        Chart: class { constructor(_canvas, config) { Object.assign(this, config); chart = this; } update() {} },
        invoke: async () => [{ sequence: 10, timestamp_ms: 100_100, value: 42 }],
        rebuildTracePlotKeys() {}, startTracePlotLoop() {},
    });
    await ctx.toggleTracePlot(signalRow, 1, 0x123, { name: "Status" }, 2);
    const { min, max } = chart.options.scales.x;
    const { data: [point], borderColor, pointBackgroundColor } = chart.data.datasets[0];
    assert.deepEqual([min, point.x, max], [60, 100, 120]);
    // Scalar colors keep Chart.js point options shareable on each live update.
    assert.equal(borderColor, "red");
    assert.equal(pointBackgroundColor, "red");
});

test("pausing synchronizes the visible Plot and inline charts still loading history", async () => {
    let now = 50_100;
    const history = deferred();
    const paneX = { min: 0, max: 60 };
    const pane = { series: new Map(), chart: { options: { scales: { x: paneX } }, update() {} } };
    const makeElement = () => ({ dataset: {}, appendChild() {} });
    const signalRow = { cells: [], classList: { add() {} }, after() {}, querySelector: () => null };
    const ctx = harness(["snapshotPlotPanes", "toggleTracePlot", "plotWindowEnd", "mergePlotHistory", "plotScaleStyle", "plotDatasetColors"], {
        appRunning: true, appStartTime: 100, windowSizeSec: 60, lastTraceSequence: 10,
        plotTabActive: true, plotPanes: [pane],
        Date: { now: () => now }, traceMode: "overwrite", sidebarSnapshot: null,
        channels: new Map(), signalLastValues: new Map(), signalLastRaw: new Map(),
        signalMinValues: new Map(), signalMaxValues: new Map(),
        plotColors: { series: ["red"], border: "gray", grid: "gray", ticks: "black" },
        document: { createElement: makeElement }, plotKey: () => "sample",
        Chart: class { constructor(_canvas, config) { Object.assign(this, config); } update() {} },
        invoke: () => history.promise,
        rebuildTracePlotKeys() {}, startTracePlotLoop() {},
    });
    const loading = ctx.toggleTracePlot(signalRow, 1, 0x123, { name: "Status" }, 2);
    now = 120_100;
    ctx.viewPaused = true;
    ctx.snapshotPlotPanes();
    now = 180_100;
    ctx.lastTraceSequence = 11;
    ctx.windowSizeSec = 30;

    const openedWhilePaused = ctx.toggleTracePlot(signalRow, 1, 0x123, { name: "Status" }, 2);
    history.resolve([
        { sequence: 10, timestamp_ms: 80_100, value: 42 },
        // A later frame may have an earlier timestamp than the pause.
        { sequence: 11, timestamp_ms: 110_100, value: 72 },
    ]);
    await Promise.all([loading, openedWhilePaused]);
    for (const plot of ctx.tracePlots.values()) {
        const { min, max } = plot.chart.options.scales.x;
        assert.deepEqual([min, max], [60, 120]);
        assert.deepEqual(paneX, { min, max });
        assert.deepEqual(Array.from(plot.chart.data.datasets[0].data, point => point.sequence), [10]);
        assert.deepEqual(Array.from(plot.data, point => point.sequence), [10, 11]);
    }
});

test("inline Trace plots prune live samples while paused and keep the frozen samples", () => {
    const frozen = [{ x: 10, y: 1 }];
    const inline = {
        data: [...frozen, { x: 80, y: 2 }, { x: 120, y: 3 }],
        chart: { data: { datasets: [{ data: frozen }] } },
    };
    const ctx = harness(["pruneOldData"], {
        appRunning: true, demoMode: false, viewPaused: true, windowSizeSec: 30,
        Date: { now: () => 120_000 },
        tracePlots: new Map([[{}, inline]]),
    });

    ctx.pruneOldData();
    assert.deepEqual(inline.data.map(point => point.x), [120]);
    assert.deepEqual(inline.chart.data.datasets[0].data.map(point => point.x), [10]);
});

test("a forced redraw while paused does not rely on the live scroll loop", () => {
    let redraw;
    let updates = 0;
    const pane = { chart: { update() { updates++; } } };
    const ctx = harness(["markPaneDirty"], {
        appRunning: true, plotTabActive: true, viewPaused: true, scrollRafId: 1,
        dirtyPanes: new Set(), plotRedrawRaf: null, applyYRange() {},
        document: { defaultView: { requestAnimationFrame(callback) { redraw = callback; return 2; } } },
    });
    ctx.markPaneDirty(pane, true);
    assert.equal(typeof redraw, "function");
    redraw();
    assert.equal(updates, 1);
});

test("tooltip timestamps stay aligned after resuming with new DBC units", () => {
    const speed = { signalName: "Speed", unit: "m/s", data: [], frozen: { unit: "m", data: [] } };
    const count = { signalName: "Count", unit: "", data: [], frozen: { unit: "", data: [] } };
    const datasets = [];
    const pane = { series: new Map([["Speed", speed], ["Count", count]]), chart: { data: { datasets } } };
    const ctx = harness(["syncDatasets", "seriesViewData"], {
        viewPaused: true, plotDatasetColors: () => ({}), renderPaneLegend() {}, updateCursorReadout() {}, markPaneDirty() {},
    });
    ctx.syncDatasets(pane);
    const timestampColumns = () => datasets.map(ds => ds.tooltip.callbacks.label.call({ title: [] }, {
        label: "42", formattedValue: "1",
    }).indexOf("(42 s)"));
    assert.equal(new Set(timestampColumns()).size, 1);
    ctx.viewPaused = false;
    speed.frozen = count.frozen = null;
    assert.equal(new Set(timestampColumns()).size, 1);
});

test("tooltip timestamps keep their width after a long, precise reading", () => {
    const datasets = [];
    const pane = {
        series: new Map([["Speed", { signalName: "Speed", unit: "km/h", data: [] }]]),
        chart: { data: { datasets } },
    };
    const ctx = harness(["syncDatasets", "seriesViewData", "reservePlotTooltipWidths"], {
        plotDatasetColors: () => ({}), renderPaneLegend() {}, updateCursorReadout() {}, markPaneDirty() {},
    });
    ctx.syncDatasets(pane);
    const label = timestamp => {
        const item = { label: timestamp, formattedValue: "1" };
        ctx.reservePlotTooltipWidths(pane, [item]);
        return datasets[0].tooltip.callbacks.label.call({ title: [] }, item);
    };
    assert.equal(label("10,000.123456").length, label("10,001").length);
});

test("a failed local reopen keeps delayed frames from the previous connection", async () => {
    const opening = deferred();
    const channel = {
        info: { backend: "socketcan" }, config: { mode: "fd" }, open: false, openedInCapture: true,
        firstOpenAttempt: 1, openAttempt: 1,
    };
    const rendered = [];
    const ctx = harness(["openChannelByHandle", "onCanFrameBatch", "traceKey"], {
        appRunning: true, channels: new Map([[1, channel]]), nextChannelOpenAttempt: 1,
        traceMode: "overwrite", traceTabActive: true, traceRowEls: new Map(), traceSeenChannels: new Set(),
        traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(), traceSeenNoJ1939: false,
        dbcMessageFor: () => null, buildTraceRow: entry => entry,
        renderChannelList() {},
        document: { getElementById: () => ({ appendChild: entry => rendered.push(entry.sequence) }) },
        applyTraceSort() {}, updateTraceEmptyState() {},
        invoke: command => {
            assert.equal(command, "open_channel");
            return opening.promise;
        },
    });
    const reopen = ctx.openChannelByHandle(1, true);
    ctx.onCanFrameBatch([{
        sequence: 10, channel_handle: 1, open_attempt: 1, can_id: 0x123,
        format: "fd", timestamp_ms: 100, dlc: 12, data: Array(12).fill(0), signals: [],
    }]);
    opening.reject("device unavailable");
    assert.equal(await reopen, false);
    assert.deepEqual(rendered, [10]);
});

test("the only local channel can disconnect before its open response without aborting capture", async () => {
    const opened = deferred();
    const opening = deferred();
    const channel = { info: { backend: "socketcan" }, config: { mode: "fd" }, available: true, open: false };
    const recovery = [];
    const ctx = harness(["startApp", "finishStartingCapture", "openConfiguredChannels", "openChannelByHandle", "onChannelError", "onCanFrameBatch"], {
        channels: new Map([[1, channel]]), ghostChannels: [],
        appRunning: false, appStartTime: 0, startingCapture: null, stoppingCapture: null,
        startupFrames: [], startupEarlierFrames: new Map(), startupSignalFrames: new Map(),
        failedChannelCloses: new Map(), channelName: String,
        closeFailedChannel: async () => {}, scheduleChannelRecovery: handle => recovery.push(handle),
        traceMaxRows: 100, traceMode: "append", traceTabActive: false, traceLocalBuffer: [], traceFilterMsgNames: null, sidebarSnapshot: null,
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(), traceSeenNoJ1939: false,
        signalLastValues: new Map(), signalLastRaw: new Map(), signalMinValues: new Map(), signalMaxValues: new Map(),
        signalValueEls: new Map(), signalRangeEls: new Map(), dbcMessageFor: () => null,
        sigKeyCache: new Map(), pgnMapCache: new Map(),
        simEntries: new Map(), plotPanes: [],
        document: { getElementById: () => ({ value: "", classList: { add() {} } }) },
        refreshHardware: async () => { ctx.startupFirstFrameSequence = 1; return true; },
        renderChannelList() {}, restoreProjectEntries: async () => {},
        clearTrace() {}, trimTraceRows() {}, updateTraceEmptyState() {}, reconcileSimMessages() {}, renderDbcTree() {},
        updatePauseViewBtn() {}, updateSimTxStatus() {}, startScrollLoop() {}, startBusStatsPoll() {},
        invoke: async command => {
            if (command === "open_channel") {
                opening.resolve();
                return opened.promise;
            }
            assert.equal(command, "finish_capture_start");
            return { started_ms: 100, capture_id: 1 };
        },
    });
    const frame = sequence => ({
        sequence, channel_handle: 1, can_id: 0x123, timestamp_ms: 100 + sequence,
        format: "fd", dlc: 12, data: Array(12).fill(0), signals: [],
    });

    const starting = ctx.startApp();
    await opening.promise;
    ctx.onCanFrameBatch([frame(1)]);
    const handlingError = ctx.onChannelError({ channel_handle: 1, error: "adapter unplugged", fatal: true });
    await ctx.failedChannelCloses.get(1);
    assert.deepEqual(recovery, []);
    ctx.onCanFrameBatch([frame(2)]);
    opened.resolve(null);
    await Promise.all([starting, handlingError]);

    assert.equal(ctx.appRunning, true);
    assert.equal(channel.open, false);
    assert.equal(channel.error, "adapter unplugged");
    assert.deepEqual(Array.from(ctx.traceLocalBuffer, entry => entry.sequence), [2, 1]);
    assert.deepEqual(recovery, [1]);
});

test("clearing trace invalidates an in-flight fetch from the previous project", async () => {
    const pending = deferred();
    const caches = Object.fromEntries([
        "traceRowEls", "tracePendingOverwrite", "traceSeenChannels",
        "traceSeenCanIds", "traceSeenMsgNames", "traceSeenPgns", "traceSeenPrios",
        "traceSeenSas", "traceSeenDas",
    ].map(key => [key, new Map([["old", 1]])]));
    const ctx = harness(["loadTraceFrames", "clearTrace"], {
        ...caches, traceLoadGeneration: 0, traceMaxRows: 100,
        traceLocalBuffer: ["old"], traceSeenNoMsg: true, traceSeenNoJ1939: true,
        invoke: () => pending.promise,
        destroyAllTracePlots() {}, updateTraceEmptyState() {},
        document: { getElementById: () => ({ innerHTML: "old" }) },
    });
    const loading = ctx.loadTraceFrames();
    ctx.clearTrace();
    // A stale frame must never reach mapping (or repopulate filter caches).
    pending.resolve([{ channel_handle: 7, can_id: 123 }]);
    assert.equal(await loading, false);
    assert.equal(ctx.traceLocalBuffer.length, 0);
    for (const cache of Object.values(caches)) assert.equal(cache.size, 0);
});

test("the Trace Clear button discards in-flight frames up to the backend boundary", async () => {
    const handlers = new Map();
    const firstBoundary = deferred();
    const secondBoundary = deferred();
    let clearRequests = 0;
    const frame = sequence => ({
        sequence, channel_handle: 1, can_id: sequence, is_extended: false, format: "fd",
        direction: "rx", timestamp_ms: sequence * 10, cycle_time_ms: null, dlc: 0, data: [], signals: [],
    });
    const ctx = harness(["setupTrace", "clearTrace", "clearCapturedTrace", "refreshAppendTrace", "loadTraceFrames", "onCanFrameBatch", "traceKey"], {
        channels: new Map(), traceMode: "append", traceTabActive: false, appRunning: true,
        traceLocalBuffer: [], traceLoadGeneration: 0, traceMaxRows: 10,
        traceRowEls: new Map(), tracePendingOverwrite: new Map(),
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(), traceSeenNoJ1939: false,
        traceSeenPgns: new Set(), traceSeenPrios: new Set(), traceSeenSas: new Set(), traceSeenDas: new Set(),
        document: { getElementById: id => ({ addEventListener: (event, fn) => handlers.set(`${id}:${event}`, fn) }) },
        rebuildTraceColumns() {}, updateTraceEmptyState() {}, updateTraceModeControls() {},
        destroyAllTracePlots() {}, trimTraceRows() {}, dbcMessageFor: () => null, interleaveFrameSignals: () => [],
        invoke: async command => {
            if (command !== "clear_trace_timing") return [frame(1), frame(2), frame(3)];
            return (++clearRequests === 1 ? firstBoundary : secondBoundary).promise;
        },
        renderAppendTrace() { ctx.traceAppendRenderPending = false; },
    });
    ctx.setupTrace();
    ctx.onCanFrameBatch([frame(2)]);
    assert.equal(await ctx.loadTraceFrames(), true);
    const clear = handlers.get("btn-clear-trace:click");
    const clearing = clear();
    ctx.onCanFrameBatch([frame(4)]);
    await clear();
    assert.equal(clearRequests, 1);
    assert.equal(await ctx.loadTraceFrames(), false);
    // The second Clear suppresses frame 4, even though the first reply is pending.
    ctx.onCanFrameBatch([frame(5)]);
    assert.equal(ctx.traceLocalBuffer.length, 0);
    firstBoundary.resolve(3);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(clearRequests, 2);
    secondBoundary.resolve(4);
    await clearing;
    ctx.onCanFrameBatch([frame(3), frame(4)]);
    ctx.invoke = async () => [frame(3), frame(4), frame(5), frame(6)];
    assert.equal(await ctx.loadTraceFrames(), true);
    assert.deepEqual(Array.from(ctx.traceLocalBuffer, entry => entry.sequence), [6, 5]);
    assert.deepEqual([...ctx.traceSeenCanIds], [5, 6]);

    // An overlapping snapshot leaves the already-rendered rows and plots alone.
    ctx.traceTabActive = true;
    ctx.traceAppendRenderPending = false;
    const retained = ctx.traceLocalBuffer;
    ctx.renderAppendTrace = () => assert.fail("unchanged history should keep the existing Trace rows");
    await ctx.refreshAppendTrace();
    assert.equal(ctx.traceLocalBuffer, retained);

    ctx.traceTabActive = false;
    const opening = deferred();
    const channel = { opening: { attempt: 1, frames: [], finished: opening.promise } };
    ctx.channels.set(1, channel);
    const buffered = { ...frame(7), open_attempt: 1 };
    ctx.onCanFrameBatch([buffered]);
    assert.deepEqual(channel.opening.frames, [buffered]);
    ctx.invoke = async () => 7;
    await clear();
    assert.equal(ctx.clearedTraceSequence, 7);

    const waitingForDbc = { ...frame(8), dbc_revision: 2 };
    ctx.invoke = async command => command === "clear_trace_timing" ? 8 : [buffered, waitingForDbc];
    const loading = ctx.loadTraceFrames();
    await new Promise(resolve => setImmediate(resolve));
    await clear();
    assert.equal(ctx.clearedTraceSequence, 8);
    channel.openAttempt = 1;
    channel.firstOpenAttempt = 1;
    delete channel.opening;
    opening.resolve();
    assert.equal(await loading, false);

    ctx.onCanFrameBatch([buffered, waitingForDbc]);
    assert.equal(ctx.traceLocalBuffer.length, 0);
    ctx.invoke = async () => [buffered, waitingForDbc, frame(9)];
    assert.equal(await ctx.loadTraceFrames(), true);
    assert.deepEqual(Array.from(ctx.traceLocalBuffer, entry => entry.sequence), [9]);
});

test("Latest Trace keeps the newest frame when batches arrive out of capture order", () => {
    const row = { dataset: { sequence: "5" }, querySelector: () => null };
    const updates = [];
    const ctx = harness(["applyTraceEntries", "traceKey"], {
        traceMode: "overwrite", traceTabActive: true, traceRowEls: new Map([["1::291::rx::std::fd", row]]),
        tracePendingOverwrite: new Map(), traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenNoJ1939: false,
        document: { getElementById: () => ({}) }, applyTraceSort() {}, updateTraceEmptyState() {},
        updateTraceRowEl(tr, entry) {
            assert.equal(tr, row);
            tr.dataset.sequence = String(entry.sequence);
            updates.push(entry.sequence);
        },
    });
    const frame = sequence => ({
        sequence, channelHandle: 1, canId: 0x123, direction: "rx",
        isExtended: false, format: "fd", error: null,
    });
    ctx.applyTraceEntries([frame(7), frame(6)]);
    ctx.applyTraceEntries([frame(4)]);
    assert.deepEqual(updates, [7]);
    assert.equal(row.dataset.count, "3", "a delayed batch increments Count without replacing the frame");
    ctx.viewPaused = true;
    ctx.applyTraceEntries([frame(9)]);
    ctx.applyTraceEntries([frame(8)]);
    assert.deepEqual([...ctx.tracePendingOverwrite.values()].map(entry => entry.sequence), [9]);
});

test("an older trace response cannot overwrite a newer load", async () => {
    const first = deferred(), second = deferred();
    const responses = [first.promise, second.promise];
    const ctx = harness(["loadTraceFrames", "traceKey"], {
        traceLoadGeneration: 0, traceMaxRows: 100, traceLocalBuffer: [],
        invoke: () => responses.shift(), channels: new Map(),
        traceSeenChannels: new Set(), traceSeenCanIds: new Set(), traceSeenMsgNames: new Set(),
        traceSeenNoJ1939: false, dbcMessageFor: () => null, interleaveFrameSignals: () => [],
    });
    const older = ctx.loadTraceFrames();
    const newer = ctx.loadTraceFrames();
    second.resolve([{ sequence: 2, channel_handle: 7, can_id: 123, direction: "rx", timestamp_ms: 20 }]);
    assert.equal(await newer, true);
    first.resolve([{ sequence: 1, channel_handle: 7, can_id: 123, direction: "rx", timestamp_ms: 10 }]);
    assert.equal(await older, false);
    assert.deepEqual(Array.from(ctx.traceLocalBuffer, frame => frame.sequence), [2]);
});

test("lowering Max rows trims the history before refreshing the Append Trace viewport", () => {
    const entries = Array.from({ length: 101 }, () => ({}));
    const oldEntry = entries.at(-1);
    const handlers = new Map();
    let updated = false;
    const ctx = harness(["setupTrace", "trimTraceRows"], {
        traceMaxRows: entries.length, traceLocalBuffer: entries, traceMode: "append",
        document: { getElementById: id => ({
            addEventListener: (event, callback) => handlers.set(`${id}:${event}`, callback),
        }) },
        renderAppendTrace() {
            assert.equal(ctx.traceLocalBuffer.length, 100);
            assert.ok(!ctx.traceLocalBuffer.includes(oldEntry));
            updated = true;
        },
        rebuildTraceColumns() {}, updateTraceModeControls() {}, updateTraceEmptyState() {}, scheduleAutoSave() {}, clearTrace() {},
    });
    ctx.setupTrace();
    handlers.get("input-trace-max:change")({ target: { valueAsNumber: 100, min: "100", max: "10000" } });
    assert.equal(updated, true);
});

test("a superseded resume fetch leaves the current trace view intact", async () => {
    const pending = deferred();
    const tbody = { innerHTML: "new project rows" };
    const ctx = harness(["resumeFromPause", "refreshAppendTrace"], {
        sidebarSnapshot: {}, refreshSidebarValues() {},
        document: { getElementById: () => tbody },
        appRunning: true, traceMode: "append", loadTraceFrames: () => pending.promise,
        renderAppendTrace() { tbody.innerHTML = "stale rows"; },
        appStartTime: Date.now(), plotPanes: [], startScrollLoop() {},
    });
    ctx.resumeFromPause();
    pending.resolve(false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(tbody.innerHTML, "new project rows");
});
