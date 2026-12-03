import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = ts.createSourceFile("main.ts", readFileSync(new URL("../src/main.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const names = ["scheduleTimingOptions", "refreshTimingOptions", "timingOptionMatches"];
const code = ts.transpileModule(source.statements.filter(n => ts.isFunctionDeclaration(n) && names.includes(n.name?.text))
    .map(n => n.getText(source)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const options = [1, 2].map(brp => ({ clock_hz: 60000000,
    nominal: { bitrate: 500000, brp, tseg1: 47, tseg2: 12, sjw: 4 },
    data: { bitrate: 3000000, brp, tseg1: 15, tseg2: 4, sjw: 2 },
}));

function harness() {
    const elements = new Map(), timers = new Map(), requests = [];
    let timerId = 0;
    const createElement = () => ({ children: [], textContent: "", hidden: false, value: "nominal", validity: { valid: true },
        appendChild(child) { this.children.push(child); return child; },
        append(child) { this.children.push(child); },
        replaceChildren(...children) { this.children = children; },
        insertCell() { return this.appendChild(createElement()); },
        setAttribute() {},
        addEventListener() {},
    });
    const element = id => {
        if (!elements.has(id)) elements.set(id, createElement());
        return elements.get(id);
    };
    element("dialog-channel").open = element("advanced-timing").open = true;
    element("select-can-mode").value = "fd";
    const h = vm.createContext({
        document: { getElementById: element, createElement, querySelectorAll: () => [element("target")] },
        dialogTimingInterface: { backend: "kvaser", name: "USB" }, dialogTimingKey: "initial",
        dialogCalculatedTiming: undefined, dialogCalculatedTimingUnavailable: false,
        timingOptionsRequest: 0, timingOptionsTimer: undefined,
        setTimeout(callback) { timers.set(++timerId, callback); return timerId; },
        clearTimeout(id) { timers.delete(id); },
        getBitrateFromDialog: field => field === "data-bitrate" ? 3000000 : 500000,
        readTimingTargetsFromDialog: () => ({}), updateChannelTimingInDialog() {},
        invoke(command, args) { requests.push({ command, args }); return Promise.resolve(options); },
    });
    vm.runInContext(code, h);
    const radios = () => element("timing-options-rows").children.map(row => row.children[0].children[0].children[0]);
    const flush = async () => {
        const callbacks = [...timers.values()]; timers.clear();
        callbacks.forEach(callback => callback());
        await new Promise(resolve => setImmediate(resolve));
    };
    return { h, element, radios, timers, requests, flush };
}

test("rapid edits make one request for the latest inputs and immediately remove stale options", async () => {
    const { h, element, timers, requests, flush } = harness();
    element("timing-options-rows").children.push({ stale: true });
    for (const key of ["a", "b", "c"]) {
        h.dialogTimingKey = key;
        h.scheduleTimingOptions();
    }
    assert.equal(element("timing-options-rows").children.length, 0);
    assert.equal(element("timing-options-results").hidden, true);
    assert.equal(timers.size, 1);
    await flush();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].command, "timing_options");
    assert.equal(requests[0].args.dataBitrate, 3000000);
    assert.equal(element("timing-options-results").hidden, false);
});

test("late successes and failures cannot replace newer results, even after returning to the same inputs", async () => {
    const { h, element, flush } = harness();
    const pending = [];
    h.invoke = () => new Promise((resolve, reject) => pending.push({ resolve, reject }));
    for (const key of ["a", "b", "a"]) {
        h.dialogTimingKey = key; h.scheduleTimingOptions(); await flush();
    }
    pending[2].resolve(options);
    await flush();
    const rows = element("timing-options-rows").children;
    pending[0].resolve([]);
    pending[1].reject(new Error("Old adapter error"));
    await flush();
    assert.equal(element("timing-options-rows").children, rows);
    assert.equal(element("timing-options-results").hidden, false);
    assert.equal(element("timing-options-status").textContent, "");
});

test("viewing options keeps automatic timing; selection includes both phases and survives preview changes", async () => {
    const { h, element, radios, flush } = harness();
    h.scheduleTimingOptions(); await flush();
    assert.ok(radios().every(radio => !radio.checked));
    assert.equal(h.dialogCalculatedTiming, undefined);
    radios()[1].onchange();
    assert.equal(h.dialogCalculatedTiming, options[1]);
    element("select-timing-options-phase").value = "data";
    element("select-timing-options-phase").onchange();
    assert.equal(radios()[1].checked, true);
    h.dialogCalculatedTiming = undefined;
    element("select-timing-options-phase").value = "nominal";
    element("select-timing-options-phase").onchange();
    assert.ok(radios().every(radio => !radio.checked), "previewing cannot restore a cleared selection");
    h.dialogCalculatedTiming = { data: { ...options[1].data }, nominal: { ...options[1].nominal }, clock_hz: options[1].clock_hz };
    h.scheduleTimingOptions(); await flush();
    assert.equal(radios()[1].checked, true, "saved option matching ignores JSON field order");
});

test("invalid inputs skip adapter queries and show an inline message", async () => {
    for (const invalid of ["bitrate", "data-bitrate", "target"]) {
        const { h, element, requests, flush } = harness();
        if (invalid === "target") element("target").validity.valid = false;
        else h.getBitrateFromDialog = field => (field ?? "bitrate") === invalid ? NaN : 500000;
        h.scheduleTimingOptions(); await flush();
        assert.equal(requests.length, 0, invalid);
        assert.match(element("timing-options-status").textContent, /valid/);
        assert.equal(element("timing-options-results").hidden, true);
    }
});

test("no matches and adapter errors clear the table, and valid edits recover", async () => {
    const { h, element, flush } = harness();
    h.invoke = async () => [];
    h.scheduleTimingOptions(); await flush();
    assert.match(element("timing-options-status").textContent, /No options match/);
    assert.equal(element("timing-options-results").hidden, true);
    h.invoke = async () => { throw "Adapter clock unavailable"; };
    h.scheduleTimingOptions(); await flush();
    assert.ok(element("timing-options-status").children.includes("Adapter clock unavailable"));
    assert.equal(element("timing-options-results").hidden, true);
    h.invoke = async () => options;
    h.scheduleTimingOptions(); await flush();
    assert.equal(element("timing-options-results").hidden, false);
    assert.equal(element("timing-options-rows").children.length, 2);
});

for (const closed of ["dialog-channel", "advanced-timing", "interface"]) {
    test(`closing ${closed} cancels pending refreshes and invalidates row actions`, async () => {
        const { h, element, radios, requests, flush } = harness();
        h.scheduleTimingOptions(); await flush();
        const oldRadio = radios()[0];
        h.scheduleTimingOptions();
        if (closed === "interface") h.dialogTimingInterface = null;
        else element(closed).open = false;
        h.scheduleTimingOptions(); await flush();
        oldRadio.onchange();
        assert.equal(requests.length, 1);
        assert.equal(h.dialogCalculatedTiming, undefined);
        assert.equal(element("timing-options-results").hidden, true);
    });
}
