import { mockViewLookups } from "./view-lookup-fixture.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = ts.createSourceFile("main.ts", readFileSync(new URL("../src/main.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const names = ["updatePauseViewBtn", "updateTraceModeControls", "setTraceMode", "refreshAppendTrace", "setupTrace"];
const code = ts.transpileModule(source.statements.filter(n => ts.isFunctionDeclaration(n) && names.includes(n.name?.text)).map(n => n.getText(source)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

function button() {
    const classes = new Set();
    const attributes = new Map();
    return {
        textContent: "", title: "", disabled: false, attributes,
        classList: { toggle: (name, force) => force ? classes.add(name) : classes.delete(name), contains: name => classes.has(name) },
        setAttribute: (name, value) => attributes.set(name, value),
    };
}

function harness() {
    const buttons = new Map([["btn-pause-view", button()], ["btn-trace-latest", button()], ["btn-trace-all", button()]]);
    const listeners = new Map();
    const context = vm.createContext({
        document: { getElementById: id => Object.assign(buttons.get(id) ?? {}, {
            addEventListener: (event, listener) => listeners.set(`${id}:${event}`, listener),
        }) },
        traceMode: "overwrite", viewPaused: false, appRunning: true, pendingTraceClear: null, traceMaxRows: 100,
        clearTrace() { context.clears = (context.clears ?? 0) + 1; }, updateTraceEmptyState() {},
        rebuildTraceColumns() {}, trimTraceRows() {}, scheduleAutoSave() {}, setupAppendTraceViewport() {}, setupTraceFrameHover() {},
        traceAppendRenderPending: false, traceTabActive: true,
        async loadTraceFrames() { context.historyLoads = (context.historyLoads ?? 0) + 1; return true; },
        renderAppendTrace() { context.renders = (context.renders ?? 0) + 1; },
    });
    mockViewLookups(context);
    vm.runInContext(code, context);
    return { context, buttons, listeners };
}

test("pause control names the view and explains background capture", () => {
    const { context, buttons } = harness();
    context.updatePauseViewBtn();
    assert.equal(buttons.get("btn-pause-view").textContent, "Pause view");
    assert.match(buttons.get("btn-pause-view").title, /Capture and configured transmissions continue/);
    context.viewPaused = true;
    context.updatePauseViewBtn();
    assert.equal(buttons.get("btn-pause-view").textContent, "Resume view");
    assert.match(buttons.get("btn-pause-view").title, /have continued/);
});

test("trace mode choices expose matching active and pressed states", () => {
    const { context, buttons } = harness();
    context.updateTraceModeControls();
    assert.equal(buttons.get("btn-trace-latest").attributes.get("aria-pressed"), "true");
    assert.equal(buttons.get("btn-trace-all").attributes.get("aria-pressed"), "false");
    context.setTraceMode("append");
    assert.equal(context.clears, 1);
    assert.equal(buttons.get("btn-trace-latest").attributes.get("aria-pressed"), "false");
    assert.equal(buttons.get("btn-trace-all").attributes.get("aria-pressed"), "true");
});

test("All frames loads retained history immediately even after capture stops", async () => {
    const { context } = harness();
    context.appRunning = false;
    context.setTraceMode("append");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(context.historyLoads, 1);
    assert.equal(context.renders, 1);
});

test("raising the All frames limit reloads retained history while capture is stopped", async () => {
    const { context, listeners } = harness();
    context.appRunning = false;
    context.traceMode = "append";
    context.setupTrace();
    const changeLimit = listeners.get("input-trace-max:change");
    const input = { min: "10", max: "1000", valueAsNumber: 200 };

    changeLimit({ target: input });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(context.traceMaxRows, 200);
    assert.equal(context.historyLoads, 1);
    assert.equal(context.renders, 1);

    input.valueAsNumber = 50;
    changeLimit({ target: input });
    assert.equal(context.traceMaxRows, 50);
    assert.equal(context.historyLoads, 1);
    assert.equal(context.renders, 2);
});
