import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = ts.createSourceFile("main.ts", readFileSync(new URL("../src/main.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const names = ["setInterfaceZoom", "changeInterfaceZoom", "showInterfaceZoomOverlay", "setupInterfaceZoomShortcuts", "loadPreferences", "savePreferences", "handleMenuAction", "runProjectAction", "reloadInterface", "flushPreferences"];
const code = ts.transpileModule(source.statements.filter(n => ts.isFunctionDeclaration(n) && names.includes(n.name?.text)).map(n => n.getText(source)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

function harness(saved = {}) {
    const zooms = [], writes = [], errors = [];
    const events = new EventTarget();
    const status = { textContent: "Interface zoom: 100%" };
    const body = {};
    const overlay = {
        textContent: "", hidden: true, parentElement: body, open: false,
        matches() { return this.open; },
        showPopover() { this.open = true; },
        hidePopover() { this.open = false; },
    };
    const timers = new Map();
    const rootStyles = new Map();
    let timerId = 0;
    const buttons = new Map(["zoom-in", "zoom-out"].map(action => [action, { disabled: false }]));
    const context = vm.createContext({
        interfaceZoomPercent: 100, interfaceZoomQueue: Promise.resolve(), interfaceZoomOverlayTimers: new WeakMap(),
        preferences: {}, preferencesPath: null, preferencesWriteQueue: Promise.resolve(true),
        projectActionPending: false, flushSessionAutosave: async () => {},
        tabs: { closeAll: async () => {}, setDetachedZoom: async () => {} },
        document: {
            body,
            documentElement: { style: { setProperty: (name, value) => rootStyles.set(name, value) } },
            addEventListener: events.addEventListener.bind(events),
            getElementById: id => id === "interface-zoom-overlay" ? overlay : status,
            querySelector: selector => buttons.get(selector.match(/data-action="([^"]+)"/)?.[1]),
            querySelectorAll: () => [],
        },
        setTimeout: callback => { timers.set(++timerId, callback); return timerId; },
        clearTimeout: id => timers.delete(id),
        getCurrentWebview: () => ({ setZoom: async factor => { zooms.push(factor); } }),
        invoke: async (command, args) => {
            if (command === "get_app_data_dir") return "/mock";
            if (command === "read_text_file") return JSON.stringify(saved);
            if (command === "write_text_file") {
                assert.equal(args.path, "/mock/preferences.json");
                writes.push(JSON.parse(args.content));
                return;
            }
            assert.fail(`Unexpected command: ${command}`);
        },
        log: (level, message) => errors.push([level, message]),
    });
    vm.runInContext(code, context);
    function shortcut(key, modifiers = { ctrlKey: true }) {
        const event = new Event("keydown", { cancelable: true });
        Object.assign(event, { key, ...modifiers });
        events.dispatchEvent(event);
        return event;
    }
    function wheel(deltaY, modifiers = { ctrlKey: true }) {
        const event = new Event("wheel", { cancelable: true });
        Object.assign(event, { deltaY, ...modifiers });
        events.dispatchEvent(event);
        return event;
    }
    return { context, status, overlay, timers, rootStyles, buttons, zooms, writes, errors, shortcut, wheel };
}

test("restores native zoom and preserves unrelated user preferences when saving", async () => {
    const h = harness({ interfaceZoomPercent: 150, sidebarWidth: 340, logPinned: true });
    await h.context.loadPreferences();
    await h.context.setInterfaceZoom(h.context.preferences.interfaceZoomPercent);
    assert.deepEqual(h.zooms, [1.5]);
    assert.equal(h.status.textContent, "Interface zoom: 150%");
    assert.equal(h.rootStyles.get("--interface-zoom"), "1.5");
    assert.equal(h.overlay.hidden, true, "restoring a preference does not show the overlay");
    assert.deepEqual(h.writes, []);
    h.context.handleMenuAction("zoom-in");
    await h.context.interfaceZoomQueue;
    assert.deepEqual(h.writes, [{ interfaceZoomPercent: 160, sidebarWidth: 340, logPinned: true }]);
    assert.equal(h.overlay.textContent, "160%");
    assert.equal(h.rootStyles.get("--interface-zoom"), "1.6");
    h.context.handleMenuAction("zoom-out");
    h.context.handleMenuAction("zoom-reset");
    await h.context.interfaceZoomQueue;
    assert.deepEqual(h.zooms, [1.5, 1.6, 1.5, 1]);
});

test("non-object preference files recover to defaults and can be saved again", async () => {
    for (const saved of [null, [], 42]) {
        const h = harness(saved);
        await h.context.loadPreferences();
        await h.context.setInterfaceZoom(h.context.preferences.interfaceZoomPercent ?? 100);
        h.context.changeInterfaceZoom(10);
        await h.context.interfaceZoomQueue;
        assert.deepEqual(h.zooms, [1, 1.1]);
        assert.deepEqual(h.writes, [{ interfaceZoomPercent: 110 }]);
    }
});

test("clamps zoom and keeps reset available at both limits", async () => {
    const h = harness();
    await h.context.setInterfaceZoom(500);
    assert.equal(h.buttons.get("zoom-in").disabled, true);
    assert.equal(h.buttons.get("zoom-out").disabled, false);
    h.context.changeInterfaceZoom(10);
    await h.context.interfaceZoomQueue;
    assert.equal(h.context.interfaceZoomPercent, 200);
    assert.deepEqual(h.zooms, [2], "repeat shortcuts at the limit skip redundant native calls");
    await h.context.setInterfaceZoom(-100);
    assert.equal(h.buttons.get("zoom-in").disabled, false);
    assert.equal(h.buttons.get("zoom-out").disabled, true);
    h.context.changeInterfaceZoom(null);
    await h.context.interfaceZoomQueue;
    assert.equal(h.context.interfaceZoomPercent, 100);
    assert.equal(h.buttons.get("zoom-in").disabled, false);
    assert.equal(h.buttons.get("zoom-out").disabled, false);
    for (const invalid of [NaN, Infinity, "large", null]) {
        await h.context.setInterfaceZoom(invalid);
        assert.equal(h.context.interfaceZoomPercent, 100);
    }
});

test("Ctrl, Command, shifted plus, equals, and numpad zoom shortcuts prevent native defaults", async () => {
    const h = harness();
    h.context.setupInterfaceZoomShortcuts();
    for (const [key, modifiers, expected] of [
        ["+", { ctrlKey: true, shiftKey: true }, 110],
        ["=", { ctrlKey: true }, 120],
        ["+", { metaKey: true }, 130],
        ["-", { metaKey: true }, 120],
        ["-", { ctrlKey: true }, 110],
        ["0", { ctrlKey: true }, 100],
        ["Unidentified", { ctrlKey: true, code: "NumpadAdd" }, 110],
        ["Unidentified", { ctrlKey: true, code: "NumpadSubtract" }, 100],
        ["Unidentified", { metaKey: true, code: "Numpad0" }, 100],
    ]) {
        assert.equal(h.shortcut(key, modifiers).defaultPrevented, true);
        await h.context.interfaceZoomQueue;
        assert.equal(h.context.interfaceZoomPercent, expected);
    }
    for (const [key, modifiers] of [["+", {}], ["-", {}], ["0", {}], ["o", { ctrlKey: true }], ["+", { ctrlKey: true, altKey: true }]]) {
        assert.equal(h.shortcut(key, modifiers).defaultPrevented, false);
    }
    assert.equal(h.zooms.length, 8);
});

test("zoom shortcuts remain available with a dialog or text field focused", async () => {
    const h = harness();
    const dialog = { append(element) { element.parentElement = this; } };
    h.context.document.activeElement = { tagName: "INPUT", closest: () => dialog };
    h.context.setupInterfaceZoomShortcuts();
    assert.equal(h.shortcut("+").defaultPrevented, true);
    await h.context.interfaceZoomQueue;
    assert.deepEqual(h.zooms, [1.1]);
    assert.equal(h.overlay.parentElement, dialog);
});

test("modified vertical wheel steps zoom and refresh the percentage overlay", async () => {
    const h = harness();
    h.context.setupInterfaceZoomShortcuts();
    for (const [deltaY, modifiers] of [[-120, {}], [120, { ctrlKey: true, altKey: true }], [0, { ctrlKey: true }]]) {
        assert.equal(h.wheel(deltaY, modifiers).defaultPrevented, false);
    }
    assert.equal(h.wheel(-120).defaultPrevented, true);
    await h.context.interfaceZoomQueue;
    assert.equal(h.overlay.textContent, "110%");
    assert.equal(h.overlay.hidden, false);
    const [firstTimer] = h.timers.keys();

    assert.equal(h.wheel(120, { metaKey: true }).defaultPrevented, true);
    await h.context.interfaceZoomQueue;
    assert.deepEqual(h.zooms, [1.1, 1]);
    assert.equal(h.overlay.textContent, "100%");
    assert.equal(h.timers.has(firstTimer), false);
    assert.equal(h.timers.size, 1);
    const [hideOverlay] = h.timers.values();
    hideOverlay();
    assert.equal(h.overlay.hidden, true);
});

test("rapid key repeats wait for native zoom and apply every step in order", async () => {
    const h = harness();
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    h.context.getCurrentWebview = () => ({ setZoom: async factor => {
        h.zooms.push(factor);
        if (h.zooms.length === 1) await pending;
    } });
    h.context.changeInterfaceZoom(10);
    h.context.changeInterfaceZoom(10);
    h.context.changeInterfaceZoom(-10);
    h.context.changeInterfaceZoom(null);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.zooms, [1.1]);
    release();
    await h.context.interfaceZoomQueue;
    assert.deepEqual(h.zooms, [1.1, 1.2, 1.1, 1]);
    assert.equal(h.context.interfaceZoomPercent, 100);
});

test("a pending preference write cannot overwrite a newer zoom preference", async () => {
    const h = harness();
    await h.context.loadPreferences();
    let rejectWrite;
    const pending = new Promise((_, reject) => { rejectWrite = reject; });
    const write = h.context.invoke;
    h.context.invoke = async (command, args) => {
        await write(command, args);
        if (h.writes.length === 1) await pending;
    };
    h.context.preferences.sidebarWidth = 340;
    h.context.savePreferences();
    h.context.changeInterfaceZoom(10);
    h.context.changeInterfaceZoom(10);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.zooms, [1.1, 1.2], "a slow preference write cannot block zoom interactions");
    assert.deepEqual(h.writes, [{ sidebarWidth: 340 }]);
    rejectWrite(new Error("Write failed"));
    await h.context.interfaceZoomQueue;
    await h.context.preferencesWriteQueue;
    assert.deepEqual(h.writes.slice(1), [
        { sidebarWidth: 340, interfaceZoomPercent: 110 },
        { sidebarWidth: 340, interfaceZoomPercent: 120 },
    ]);
});

test("Reload waits for queued zoom changes and their preference writes", async () => {
    const h = harness();
    await h.context.loadPreferences();
    let finishZoom, finishWrite, reloaded = false;
    const zoom = new Promise(resolve => { finishZoom = resolve; });
    const write = new Promise(resolve => { finishWrite = resolve; });
    h.context.getCurrentWebview = () => ({ setZoom: () => zoom });
    const invoke = h.context.invoke;
    h.context.invoke = async (command, args) => {
        if (command === "write_text_file") await write;
        return invoke(command, args);
    };
    h.context.location = { reload() { reloaded = true; } };
    h.context.handleMenuAction("zoom-in");
    h.context.handleMenuAction("reload");
    assert.equal(reloaded, false);
    finishZoom();
    await h.context.interfaceZoomQueue;
    assert.equal(reloaded, false);
    finishWrite();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reloaded, true);
    assert.deepEqual(h.writes, [{ interfaceZoomPercent: 110 }]);
});

test("Reload waits for another zoom change made during a pending preference write", async () => {
    const h = harness();
    await h.context.loadPreferences();
    const pendingWrites = [];
    const invoke = h.context.invoke;
    h.context.invoke = async (command, args) => {
        if (command === "write_text_file") await new Promise(resolve => pendingWrites.push(resolve));
        return invoke(command, args);
    };
    let reloaded = false;
    h.context.location = { reload() { reloaded = true; } };
    h.context.changeInterfaceZoom(10);
    const reload = h.context.reloadInterface();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pendingWrites.length, 1);
    h.context.changeInterfaceZoom(10);
    await h.context.interfaceZoomQueue;
    pendingWrites[0]();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pendingWrites.length, 2);
    assert.equal(reloaded, false);
    pendingWrites[1]();
    await reload;
    assert.equal(reloaded, true);
    assert.deepEqual(h.writes, [{ interfaceZoomPercent: 110 }, { interfaceZoomPercent: 120 }]);
});

test("Reload retries the latest zoom preference after a transient write failure", async () => {
    const h = harness({ sidebarWidth: 340 });
    await h.context.loadPreferences();
    const invoke = h.context.invoke;
    let attempts = 0;
    h.context.invoke = async (command, args) => {
        if (command === "write_text_file" && ++attempts === 1) throw new Error("Temporary write failure");
        return invoke(command, args);
    };
    let reloaded = false;
    h.context.location = { reload() { reloaded = true; } };
    h.context.changeInterfaceZoom(10);
    await h.context.reloadInterface();
    assert.equal(reloaded, true);
    assert.deepEqual(h.writes, [{ sidebarWidth: 340, interfaceZoomPercent: 110 }]);
});

test("native zoom failure leaves the display and saved preference unchanged and permits retry", async () => {
    const h = harness({ interfaceZoomPercent: 120 });
    await h.context.loadPreferences();
    await h.context.setInterfaceZoom(120);
    h.context.getCurrentWebview = () => ({ setZoom: async () => { throw new Error("Unavailable"); } });
    h.context.changeInterfaceZoom(10);
    await h.context.interfaceZoomQueue;
    assert.equal(h.context.interfaceZoomPercent, 120);
    assert.equal(h.context.preferences.interfaceZoomPercent, 120);
    assert.equal(h.status.textContent, "Interface zoom: 120%");
    assert.equal(h.rootStyles.get("--interface-zoom"), "1.2", "failed native zoom preserves the resize gutter scale");
    assert.equal(h.overlay.hidden, true, "failed zoom does not show the overlay");
    assert.deepEqual(h.writes, []);
    assert.match(h.errors[0][1], /Could not change interface zoom/);
    h.context.getCurrentWebview = () => ({ setZoom: async factor => { h.zooms.push(factor); } });
    h.context.changeInterfaceZoom(10);
    await h.context.interfaceZoomQueue;
    assert.equal(h.context.interfaceZoomPercent, 130);
    assert.deepEqual(h.writes, [{ interfaceZoomPercent: 130 }]);
});
