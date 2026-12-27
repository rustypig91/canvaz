import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = ts.createSourceFile("main.ts", readFileSync(new URL("../src/main.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
function harness(names, globals = {}) {
    const nodes = source.statements.filter(n => ts.isFunctionDeclaration(n) && names.includes(n.name?.text));
    assert.equal(nodes.length, names.length);
    const context = vm.createContext({ ...globals });
    vm.runInContext(ts.transpileModule(nodes.map(n => n.getText(source)).join("\n"), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText, context);
    return context;
}
const channel = (enabled = true) => ({ config: { enabled }, info: { backend: "socketcan", name: "vcan0" }, available: true, open: false });

test("Start skips disabled channels, including missing hardware, and keeps legacy channels enabled", async () => {
    const attempted = [], errors = [];
    const ctx = harness(["openConfiguredChannels"], {
        channels: new Map([[1, channel(false)], [2, { ...channel(false), available: false }], [3, channel(undefined)]]),
        ghostChannels: [{ config: { enabled: false, name: "missing" }, error: "missing" }],
        refreshHardware: async () => true, renderChannelList() {},
        openChannelByHandle: async h => { attempted.push(h); return true; },
        log: (...args) => errors.push(args),
    });
    delete ctx.channels.get(3).config.enabled;
    assert.equal(await ctx.openConfiguredChannels(true), true);
    assert.deepEqual(attempted, [3]);
    assert.deepEqual(errors, []);
});

test("recovery never opens a deliberately disabled channel", async () => {
    const ctx = harness(["recoverChannel"], {
        channels: new Map([[1, channel(false)]]), appRunning: true, failedChannelCloses: new Map(),
        openChannelByHandle: () => assert.fail("Disabled channel reopened"),
    });
    await ctx.recoverChannel(1, true);
});

test("disabled transmit entries show the reason and retain their armed state", () => {
    const ctx = harness(["simEntryStatus", "canRegisterSim"], {
        channels: new Map([[1, { ...channel(false), open: true }]]), appRunning: true,
        simFormatError: () => "",
    });
    const entry = { channel: 1, running: true, periodicHandle: null };
    const state = ctx.simEntryStatus(entry);
    assert.equal(state.label, "Disabled");
    assert.match(state.detail, /armed/);
    assert.equal(state.action, "Disarm");
    assert.equal(state.toggleDisabled, false);
    assert.equal(state.sendDisabled, true);
    assert.equal(ctx.canRegisterSim(entry), false);
});

test("removing a stopped channel requires confirmation and cancellation preserves it", async () => {
    const calls = [];
    let approve = false;
    const ctx = harness(["removeChannel"], {
        channels: new Map([[1, channel()]]), selectedChannel: 1,
        responses: { channelDisabled: handle => calls.push(["disarm", handle]) },
        restoringProject: false, startingCapture: null, stoppingCapture: null, appRunning: false,
        showConfirm: async (message, action) => { calls.push([message, action]); return approve; },
        confirmAndStop: async () => true,
        invoke: async command => calls.push(command), selectChannel() {}, renderChannelList() {},
        rebuildTraceColumns() {}, scheduleAutoSave() {},
    });
    await ctx.removeChannel(1, "Powertrain");
    assert.equal(ctx.channels.has(1), true);
    assert.equal(calls.length, 1);
    assert.match(calls[0][0], /Powertrain/);
    approve = true;
    await ctx.removeChannel(1, "Powertrain");
    assert.equal(ctx.channels.has(1), false);
    assert.deepEqual(calls.slice(-2), ["remove_channel", ["disarm", 1]]);
});

test("removing an unavailable channel also requires confirmation", async () => {
    const ghost = { config: { name: "Missing adapter" } };
    const ctx = harness(["removeGhostChannel"], {
        ghostChannels: [ghost], selectedGhost: ghost, restoringProject: false,
        showConfirm: async () => false, refreshChannelList() {}, rebuildTraceColumns() {}, scheduleAutoSave() {},
    });
    await ctx.removeGhostChannel(ghost);
    assert.equal(ctx.ghostChannels.length, 1);
    ctx.showConfirm = async () => true;
    await ctx.removeGhostChannel(ghost);
    assert.equal(ctx.ghostChannels.length, 0);
    assert.equal(ctx.selectedGhost, null);
});
