import { mockViewLookups } from "./view-lookup-fixture.mjs";
﻿import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = ts.createSourceFile("main.ts", readFileSync(new URL("../src/main.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const names = ["traceFilterCriteria", "traceHistoryFilter", "setAllTraceFiltersEnabled", "clearAllFilters", "parseByte", "traceHeaderTooltip", "setupTraceHeaders", "traceRowVisible", "traceFormatKey", "traceFormatName", "traceFormatLabel", "restoreTraceFilters", "buildProject"];
const code = ts.transpileModule(source.statements.filter(n => ts.isFunctionDeclaration(n) && names.includes(n.name?.text)).map(n => n.getText(source)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
function harness() {
    const context = vm.createContext({
        ctxMenu: null, traceMenuAnchors: new WeakMap(), traceDisabledFilters: new Set(),
        traceFilterChannels: null, traceFilterCanIds: null, traceFilterCanIdMask: null, traceMaskDraft: null,
        traceFilterMsgNames: null, traceFilterDir: null,
        traceFilterFormats: null, traceFilterUdsTypes: null, udsAllFrames: false,
        udsFrameTypes: ["Single frame", "First frame", "Consecutive frame", "Flow control"],
        setUdsAllFrames(enabled) { context.udsAllFrames = enabled; },
        traceFilterPgns: null, traceFilterPrios: null, traceFilterSas: null, traceFilterDas: null,
        traceFilterBroadcast: null, traceFilterDlcMin: null, traceFilterDlcMax: null,
        traceFilterCycleMin: null, traceFilterCycleMax: null, traceFilterData: Array(64).fill(null),
        channelName: h => `Channel ${h}`, fmtId: n => n.toString(16), fmtPgn: String, fmtJ1939Addr: n => n.toString(16),
        syncFilteredHeaders() {}, applyTraceFilter() {}, refreshAppendTrace() {}, viewPaused: false,
        getUdsSettings: () => undefined,
        getIsoTpSettings: () => undefined,
        document: { getElementById: () => null },
    });
    mockViewLookups(context);
    vm.runInContext(code, context);
    return context;
}

test("Trace uses 0x notation and distinguishes extended IDs with the same numeric value", () => {
    const fn = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === "fmtId");
    const fmtId = vm.runInNewContext(ts.transpile(fn.getText(source)) + "\nfmtId");
    assert.equal(fmtId(0x12, false), "0x012");
    assert.equal(fmtId(0x12, true), "0x00000012");
    assert.equal(fmtId(0x18ffabcd, true), "0x18FFABCD");
});

test("summaries include empty selections, unnamed messages, J1939 and each range/data criterion", () => {
    const h = harness();
    Object.assign(h, { traceFilterChannels: new Set([3]), traceFilterCanIds: new Set(), traceFilterMsgNames: new Set(["", "<Engine>"]),
        traceFilterDir: new Set(["rx"]), traceFilterPgns: new Set([-1, 61444]), traceFilterPrios: new Set([0]),
        traceFilterSas: new Set([128]), traceFilterDas: new Set([255]), traceFilterBroadcast: false,
        traceFilterDlcMin: 0, traceFilterDlcMax: 64, traceFilterCycleMin: 0, traceFilterCycleMax: 100 });
    h.traceFilterData[0] = 0;
    h.traceFilterData[63] = 255;
    const criteria = h.traceFilterCriteria();
    assert.equal(criteria.length, 15);
    const texts = Object.fromEntries(criteria.map(c => [c.key, c.text]));
    assert.equal(texts.canId, "CAN ID: None");
    assert.equal(texts.msg, "Message: (no message), <Engine>");
    assert.equal(texts.pgn, "PGN: (non-J1939), 61444");
    assert.equal(texts.broadcast, "PGN type: Destination-specific");
    assert.equal(texts["data-63"], "Data byte 64: 0xFF");
    for (const criterion of criteria) {
        const before = h.traceFilterCriteria().length;
        criterion.clear();
        assert.equal(h.traceFilterCriteria().length, before - 1, criterion.key);
    }
});

test("clear all removes every criterion and preserves byte count", () => {
    const h = harness();
    h.traceFilterDir = new Set(); h.traceFilterBroadcast = true; h.traceFilterFormats = new Set(["FD"]);
    h.traceFilterUdsTypes = new Set(["First frame"]); h.udsAllFrames = true;
    h.traceFilterDlcMax = 8; h.traceFilterData[63] = 1;
    h.clearAllFilters();
    assert.equal(h.traceFilterCriteria().length, 0);
    assert.equal(h.traceFilterData.length, 64);
    assert.equal(h.udsAllFrames, true, "Clear filters preserves the display scope");
});

test("History backfill sends only enabled criteria, including zero and empty selections", () => {
    const h = harness();
    h.traceFilterCanIds = new Set([0x123]);
    h.traceFilterFormats = new Set();
    h.traceFilterBroadcast = false;
    h.traceFilterDlcMin = 0;
    h.traceFilterData[0] = 0;
    h.traceFilterData[63] = 255;
    h.traceDisabledFilters.add("canId");
    h.traceDisabledFilters.add("data-0");
    assert.deepEqual(JSON.parse(JSON.stringify(h.traceHistoryFilter())), {
        formats: [], broadcast: false, dlc_min: 0, data: [[63, 255]],
    });
    h.setAllTraceFiltersEnabled(false);
    assert.equal(h.traceHistoryFilter(), null);
    h.setAllTraceFiltersEnabled(true);
    assert.deepEqual(JSON.parse(JSON.stringify(h.traceHistoryFilter())), {
        can_ids: [0x123], formats: [], broadcast: false, dlc_min: 0, data: [[0, 0], [63, 255]],
    });
});

test("masked CAN IDs combine with selected IDs and can be disabled or cleared independently", () => {
    const h = harness();
    const visible = (id, dir = "rx") => h.traceRowVisible(1, id, [], dir, null, 0);
    h.traceFilterCanIdMask = [0x30F, 0x7F0];
    assert.equal(visible(0x301), true);
    assert.equal(visible(0x310), false);
    h.traceFilterCanIds = new Set([0x302, 0x310]);
    assert.equal(visible(0x301), false);
    assert.equal(visible(0x302), true);
    assert.deepEqual(h.traceHistoryFilter().can_id_mask, [0x30F, 0x7F0]);
    h.traceDisabledFilters.add("canIdMask");
    assert.equal(visible(0x310), true);
    assert.equal(h.traceHistoryFilter().can_id_mask, undefined);
    h.clearAllFilters();
    assert.equal(h.traceFilterCanIdMask, null);
    h.traceFilterCanIdMask = [1, 0];
    assert.equal(visible(0), true);
    assert.equal(visible(0, "err"), false);
    h.traceFilterCriteria().find(c => c.key === "canIdMask").clear();
    assert.equal(h.traceHistoryFilter(), null);
});

test("data byte filters distinguish decimal and hexadecimal and reject partial values", () => {
    const h = harness();
    for (const [input, value] of [["10", 10], ["0x10", 16], ["0X09", 9], ["FF", 255], ["255", 255]]) {
        assert.equal(h.parseByte(input), value, input);
    }
    for (const input of ["", "0x", "0xGG", "1.5", "1 2", "12G", "-1", "256"]) {
        assert.equal(h.parseByte(input), null, input);
    }
});

const formatLabels = ["CAN", "CAN FD", "CAN FD · BRS", "CAN FD · ESI", "CAN FD · BRS · ESI", "J1939 TP", "ISO-TP", "Error"];
const formatFrames = [
    ["Classical CAN", { format: "classical" }],
    ["FD", { format: "fd" }],
    ["FD · BRS", { format: "fd", brs: true }],
    ["FD · ESI", { format: "fd", esi: true }],
    ["FD · BRS · ESI", { format: "fd", brs: true, esi: true }],
    ["J1939 TP", { format: "classical", reassembled: "j1939" }],
    ["ISO-TP", { format: "fd", brs: true, reassembled: "isotp" }],
    ["Error", { format: "classical", direction: "err" }],
].map(([label, frame], sequence) => [label, {
    channelHandle: 1, canId: 123, data: [], direction: "rx", cycleTimeMs: null, dlc: 0,
    messageName: null, j1939: null, brs: false, esi: false, sequence, ...frame,
}]);

test("Format selections match the displayed labels, combine with other filters and clear individually", () => {
    const h = harness();
    const visible = frame => h.traceRowVisible(frame.channelHandle, frame.canId, frame.data, frame.direction,
        frame.cycleTimeMs, frame.dlc, frame.messageName, frame.j1939, frame);
    for (const [i, [label, frame]] of formatFrames.entries()) {
        assert.equal(h.traceFormatLabel(frame)[0], formatLabels[i]);
        h.traceFilterFormats = new Set([label]);
        assert.deepEqual(formatFrames.filter(([, frame]) => visible(frame)).map(([name]) => name), [label]);
        const criterion = h.traceFilterCriteria().find(c => c.key === "format");
        assert.equal(criterion.text, `Format: ${formatLabels[i]}`);
        criterion.clear();
        assert.equal(h.traceFilterCriteria().length, 0);
        assert.ok(formatFrames.every(([, frame]) => visible(frame)));
    }
    h.traceFilterFormats = new Set(["Classical CAN", "FD"]);
    assert.equal(formatFrames.filter(([, frame]) => visible(frame)).length, 2);
    h.traceFilterDir = new Set(["tx"]);
    assert.ok(formatFrames.every(([, frame]) => !visible(frame)));
    h.traceFilterDir = null;
    h.traceFilterFormats = new Set();
    assert.ok(formatFrames.every(([, frame]) => !visible(frame)));
    assert.equal(h.traceFilterCriteria()[0].text, "Format: None");
});

test("Format selections survive project save and restore, including empty selections and older projects", () => {
    const h = harness();
    Object.assign(h, {
        channels: new Map(), ghostChannels: [], plotPanes: [], pendingSimMessages: [], simEntries: new Map(),
        windowSizeSec: 10, traceColOrder: [], traceColHidden: new Set(), traceDataFormat: "hex", traceMaxRows: 100,
        DEFAULT_TRACE_MAX_ROWS: 1000, MAX_DATA_FILTER_BYTES: 64, traceSeenPgns: new Set(), traceSeenPrios: new Set(),
        traceSeenSas: new Set(), traceSeenDas: new Set(),
    });
    const rowLimit = { value: "" };
    h.document.getElementById = () => rowLimit;
    h.traceFilterUdsTypes = new Set(["First frame", ""]);
    h.traceFilterCanIdMask = [0x18FF0000, 0x1FFF0000];
    h.udsAllFrames = true;
    const udsSettings = JSON.parse(JSON.stringify(h.buildProject())).trace_filters;
    h.restoreTraceFilters({});
    assert.equal(h.traceFilterUdsTypes, null);
    assert.equal(h.udsAllFrames, false);
    h.restoreTraceFilters(udsSettings);
    assert.deepEqual(h.traceFilterCanIdMask, [0x18FF0000, 0x1FFF0000]);
    assert.equal(h.udsAllFrames, true);
    assert.deepEqual([...h.traceFilterUdsTypes], ["First frame", ""]);
    for (const selection of [null, [], ["FD · BRS", "J1939 TP"]]) {
        h.traceFilterFormats = selection === null ? null : new Set(selection);
        const saved = JSON.parse(JSON.stringify(h.buildProject())).trace_filters;
        assert.deepEqual(saved.formats, selection);
        h.traceFilterFormats = null;
        h.restoreTraceFilters(saved);
        assert.deepEqual(h.traceFilterFormats === null ? null : [...h.traceFilterFormats], selection);
    }
    h.traceDisabledFilters.add("format");
    h.restoreTraceFilters({ formats: ["FD"], data_format: "ascii", max_rows: 4200 });
    assert.equal(h.traceDisabledFilters.size, 0);
    assert.equal(h.traceDataFormat, "ascii");
    assert.equal(rowLimit.value, "4200");
    let menuRemoved = false;
    h.ctxMenu = { remove() { menuRemoved = true; } };
    h.traceMenuAnchors.set(h.ctxMenu, { x: 0, y: 0 });
    h.restoreTraceFilters({});
    assert.equal(h.traceFilterFormats, null);
    assert.equal(h.traceFilterCanIdMask, null);
    assert.equal(h.traceDataFormat, "hex");
    assert.equal(h.traceMaxRows, 1000);
    assert.equal(rowLimit.value, "1000");
    assert.equal(menuRemoved, true, "a popup from the previous project closes on restore");
    assert.equal(h.ctxMenu, null);
});

for (const mode of ["append", "overwrite"]) {
    test(`Combined filters can be bypassed and restored in ${mode} mode while the Format column is hidden`, () => {
        const h = harness();
        const functions = source.statements.filter(n => ts.isFunctionDeclaration(n)
            && ["applyTraceFilter", "renderAppendTrace", "traceEntryVisible"].includes(n.name?.text));
        vm.runInContext(ts.transpileModule(functions.map(n => n.getText(source)).join("\n"), {
            compilerOptions: { target: ts.ScriptTarget.ES2022 },
        }).outputText, h);
        const entries = formatFrames.map(([, frame]) => frame);
        const rows = entries.map(frame => ({ style: {}, dataset: {
            channelHandle: "1", canid: "123", bytes: "[]", dir: frame.direction, dlc: "0",
            format: frame.format, brs: frame.brs ? "1" : "0", esi: frame.esi ? "1" : "0",
            reassembled: frame.reassembled,
        } }));
        const tbody = { rows: mode === "overwrite" ? rows : [], contains: () => false };
        Object.assign(h, {
            traceMode: mode, traceLocalBuffer: entries, traceAppendRenderPending: false, traceTabActive: true, traceSortCol: null,
            traceAppendVisible: [], traceAppendOffsets: [0], traceAppendExpanded: new Map(),
            updateTraceAppendOffsets() {},
            renderAppendTraceViewport() { tbody.rows = Array.from(h.traceAppendVisible, entry => rows[entries.indexOf(entry)]); },
            refreshAppendTrace() { h.traceLocalBuffer = entries.filter(h.traceEntryVisible); },
            document: { getElementById: id => id === "trace-container" ? { scrollTop: 0 } : tbody },
            scheduleAutoSave() {}, updateTraceEmptyState() {},
            traceFilterFormats: new Set(["FD · BRS", "J1939 TP"]), traceFilterDir: new Set(["rx"]),
        });
        h.applyTraceFilter();
        assert.deepEqual(tbody.rows.filter(row => row.style.display !== "none"), [rows[2], rows[5]]);
        h.traceDisabledFilters.add("format");
        h.applyTraceFilter({ save: false });
        assert.deepEqual(tbody.rows.filter(row => row.style.display !== "none"), rows.slice(0, -1));
        h.setAllTraceFiltersEnabled(false);
        assert.deepEqual(tbody.rows.filter(row => row.style.display !== "none"), rows);
        h.setAllTraceFiltersEnabled(true);
        assert.deepEqual(tbody.rows.filter(row => row.style.display !== "none"), [rows[2], rows[5]]);
        h.clearAllFilters();
        assert.deepEqual(tbody.rows.filter(row => row.style.display !== "none"), rows);
    });
}

for (const focusedInSummary of [true, false]) {
    test(`clear all restores header focus only when focus was in the summary (${focusedInSummary})`, () => {
        const h = harness();
        const activeElement = {};
        let focused = false;
        h.document = {
            activeElement,
            getElementById: () => ({ contains: el => el === activeElement && focusedInSummary }),
            querySelector: () => ({ focus() { focused = true; } }),
        };
        h.applyTraceFilter = () => { h.document.activeElement = null; };
        h.traceFilterDlcMin = 1;
        h.clearAllFilters();
        assert.equal(focused, focusedInSummary);
    });
}

for (const mode of ["append", "overwrite"]) {
    test(`applying a filter refreshes controls and saves changes in ${mode} mode`, () => {
        const h = harness();
        const traceFunctions = source.statements.filter(n => ts.isFunctionDeclaration(n) && ["applyTraceFilter", "renderAppendTrace", "traceEntryVisible"].includes(n.name?.text));
        const applyCode = ts.transpileModule(traceFunctions.map(n => n.getText(source)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
        const tbody = { rows: [], innerHTML: "" };
        let controlsUpdated = 0;
        let saves = 0;
        let emptyStateUpdated = 0;
        Object.assign(h, {
            traceMode: mode, traceLocalBuffer: [], traceAppendRenderPending: false, traceTabActive: true, traceSortCol: null,
            traceAppendVisible: [], traceAppendOffsets: [0], traceAppendExpanded: new Map(),
            document: { getElementById: id => id === "trace-container" ? { scrollTop: 0 } : tbody },
            updateTraceAppendOffsets() {}, renderAppendTraceViewport() {},
            syncFilteredHeaders() { controlsUpdated++; },
            scheduleAutoSave() { saves++; },
            updateTraceEmptyState() { emptyStateUpdated++; },
        });
        vm.runInContext(applyCode, h);
        h.traceFilterDir = new Set(["rx"]);
        const criterion = h.traceFilterCriteria()[0];
        criterion.clear();
        h.applyTraceFilter();
        assert.equal(h.traceFilterCriteria().length, 0);
        assert.equal(controlsUpdated, 1);
        assert.equal(saves, 1);
        assert.equal(emptyStateUpdated, 1);
    });
}

for (const column of ["dir", "format"]) {
    test(`visible ${column} filter activation and context menu share behavior without sorting or dragging`, () => {
        const h = harness();
        const element = () => ({ listeners: {}, classList: { add() {} }, dataset: {},
            addEventListener(name, fn) { this.listeners[name] = fn; },
            appendChild(child) { this.child = child; }, setAttribute() {},
            getBoundingClientRect() { return { left: 10, bottom: 30 }; }, focus() { this.focused = true; } });
        const th = element(); th.dataset.col = column;
        const input = element(); const menu = element();
        menu.querySelector = () => input; menu.remove = () => { menu.removed = true; };
        Object.assign(h, { traceHeaderEls: [th], TRACE_COL_DEFS: [{ key: column, label: column }],
            document: { querySelectorAll: () => [], createElement: element },
            traceAbsorberCol: () => column, visibleTraceCols: () => [column], updateSortIndicators() {},
            showFilterMenu(x, y, items, active, onChange) { h.coords = [x, y]; h.ctxMenu = menu; h.items = items; h.onChange = onChange; },
        });
        h.setupTraceHeaders();
        assert.equal(th.title, column === "dir"
            ? "Whether the frame was received or transmitted."
            : "CAN or CAN FD frame format.");
        let stopped = false;
        th.child.listeners.click({ stopPropagation() { stopped = true; } });
        assert.equal(stopped, true);
        assert.deepEqual(h.coords, [10, 30]);
        assert.equal(input.focused, true);
        if (column === "format") {
            assert.deepEqual(Array.from(h.items, item => item.label), formatLabels);
            assert.deepEqual(Array.from(h.items, item => item.key), formatFrames.map(([key]) => key));
            h.onChange(new Set(["FD · BRS"]));
            assert.deepEqual([...h.traceFilterFormats], ["FD · BRS"]);
        }
        th.child.listeners.click({ stopPropagation() {} });
        assert.equal(h.ctxMenu, null, "second click closes this button's menu");
        assert.equal(menu.removed, true);
        th.child.listeners.click({ stopPropagation() {} });
        assert.equal(h.ctxMenu, menu, "third click reopens the menu");
        h.ctxMenu = element();
        th.child.listeners.click({ stopPropagation() {} });
        assert.equal(h.ctxMenu, menu, "a different open menu does not toggle this button off");
        menu.listeners.keydown({ key: "Escape", stopPropagation() {} });
        assert.equal(menu.removed, true);
        assert.equal(th.child.focused, true);
        th.listeners.contextmenu({ clientX: 40, clientY: 50, preventDefault() {} });
        assert.deepEqual(h.coords, [40, 50]);
        th.child.listeners.click({ stopPropagation() {} });
        assert.equal(h.ctxMenu, null, "button also closes its menu opened by right-click");
        stopped = false;
        th.child.listeners.mousedown({ stopPropagation() { stopped = true; } });
        assert.equal(stopped, true);
        th.child.focused = false;
        h.ctxMenu = menu;
        menu.isConnected = true;
        menu.listeners.click();
        assert.equal(th.child.focused, false, "editing an open dialog retains focus inside it");
        menu.isConnected = false;
        h.ctxMenu = null;
        menu.listeners.click();
        assert.equal(th.child.focused, true, "a Clear action that removes the dialog restores header focus");
    });
}
