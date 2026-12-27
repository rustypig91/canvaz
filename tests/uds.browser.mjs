import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

// Run after npm run build. See the README for the Playwright setup.
const server = createServer(async (req, res) => {
    try {
        const path = req.url === "/" ? "index.html" : req.url.slice(1);
        const data = await readFile(new URL(`../dist/${path}`, import.meta.url));
        res.setHeader("Content-Type", path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "text/html");
        res.end(data);
    } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
let browser;
const fieldsWithoutTooltips = container => container.locator("input, select, textarea").evaluateAll(fields =>
    fields.filter(field => !field.closest("[title]")?.title).map(field => field.id || field.name),
);
try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1220, height: 900 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
        const callbacks = new Map(), listeners = new Map();
        const network = window.testUds = { targets: [], history: [], reads: [], live: false, transmit: true, calls: [], nextTarget: 1, captureCount: 0 };
        const channels = new Map();
        const channelName = handle => {
            const info = channels.get(handle);
            return info?.backend === "none" ? "Unassigned" : info?.name;
        };
        network.nextRead = 1;
        network.periodicIsoTp = new Map();
        network.nextSchedule = 1;
        network.emit = (event, payload) => callbacks.get(listeners.get(event))?.({ event, payload });
        network.changed = () => network.emit("uds-changed", { revision: network.calls.length });
        window.__TAURI_INTERNALS__ = {
            metadata: { currentWindow: { label: "main" } },
            transformCallback(callback) { const id = callbacks.size + 1; callbacks.set(id, callback); return id; },
            async invoke(command, args) {
                if (command === "plugin:event|listen") {
                    listeners.set(args.event, args.handler);
                    return args.handler;
                }
                if (command.startsWith("uds_") || command.startsWith("isotp_")) network.calls.push([command, args]);
                switch (command) {
                    case "get_version": return "dev";
                    case "update_channel": return "github";
                    case "get_app_data_dir": return "/mock";
                    case "read_text_file": throw new Error("No saved data");
                    case "load_project": return JSON.parse(sessionStorage.getItem("test-project")) ??
                        { channels: [{ name: "vcan0", backend: "socketcan", dbc_path: null }], plot_panes: [] };
                    case "save_project": sessionStorage.setItem("test-project", JSON.stringify(args.project)); return null;
                    case "reset_backend":
                        channels.clear();
                        network.targets = [];
                        network.history = [];
                        network.reads = [];
                        network.live = false;
                        return null;
                    case "create_channel": {
                        const handle = Number(sessionStorage.getItem("test-handle") ?? 1);
                        const backend = args.backendName === "none" ? "none" : sessionStorage.getItem("test-backend") ?? "socketcan";
                        channels.set(handle, { name: args.channelName, backend });
                        return { handle, backend, available: backend !== "none" };
                    }
                    case "list_can_interfaces": return ["vcan0", "vcan1"].map(name => ({ backend: "socketcan", name }));
                    case "assign_channels":
                        for (const [handle, info] of args.assignments) {
                            channels.set(handle, info);
                            network.reads = network.reads.filter(read => read.channel !== handle);
                            for (const target of network.targets.filter(target => target.config.channel === handle)) {
                                target.channel_name = channelName(handle);
                            }
                        }
                        return args.assignments.map(([, info]) => info.backend !== "none");
                    case "reload_backends": {
                        const handle = Number(sessionStorage.getItem("test-handle") ?? 1);
                        const backend = channels.get(handle)?.backend === "none" ? "none" : sessionStorage.getItem("test-backend") ?? "socketcan";
                        return { remapped: [{ old_handle: handle, new_handle: handle,
                            backend, available: backend !== "none" }], first_frame_sequence: 1 };
                    }
                    case "open_channel": network.live = true; return null;
                    case "close_channel":
                        network.periodicIsoTp.clear();
                        network.live = false;
                        network.changed();
                        return true;
                    case "finish_capture_start":
                        network.captureCount++;
                        if (sessionStorage.getItem("test-hold-uds-startup") === "true") {
                            sessionStorage.removeItem("test-hold-uds-startup");
                            network.holdStartupRestoration = true;
                            await new Promise(resolve => { network.finishStartupCapture = resolve; });
                        }
                        return { started_ms: Date.now() - 1000, capture_id: network.captureCount };
                    case "add_periodic_frame":
                        if (network.holdStartupRestoration) {
                            network.holdStartupRestoration = false;
                            await new Promise(resolve => { network.finishStartupRestoration = resolve; });
                        }
                        return 1;
                    case "get_frames": return network.frames ?? [];
                    case "trace_history_page":
                        network.traceFilter = args.query.filter;
                        return { frames: network.frames ?? [], latest_sequence: null, next_before_sequence: null };
                    case "get_logs": case "get_signal_history": case "get_bus_stats": return [];
                    case "uds_snapshot": {
                        const snapshot = structuredClone({
                            targets: network.targets.map(target => ({ ...target, live: network.live, can_read: network.transmit && network.live })),
                            history: network.history.filter(message => args?.afterHistoryId == null || message.id > args.afterHistoryId),
                            history_pairings: network.history.map(message => [message.id, message.pairing]),
                            history_sources: network.historySources,
                            reads: network.reads.filter(read => !read.done || !args?.knownSettledReads?.includes(read.id)),
                            settled_read_ids: network.reads.filter(read => read.done).map(read => read.id),
                        });
                        if (network.holdSnapshot) {
                            network.holdSnapshot = false;
                            await new Promise(resolve => { network.releaseSnapshot = resolve; });
                        }
                        return snapshot;
                    }
                    case "uds_save_target": {
                        const previous = network.targets.find(target => target.id === args.id)?.config;
                        if (args.id !== null && !previous) throw new Error("UDS target no longer exists");
                        const { config } = args;
                        const sameEndpoints = previous && previous.channel === config.channel && previous.format === config.format
                            && ["request", "response"].every(side => previous[side].id === config[side].id
                                && previous[side].extended === config[side].extended);
                        const id = sameEndpoints ? args.id : network.nextTarget++;
                        network.targets = network.targets.filter(target => target.id !== args.id);
                        network.targets.push({ id, config, channel_name: channelName(config.channel), busy: false, seen: false });
                        if (network.holdSave) {
                            await new Promise(resolve => { network.releaseSave = resolve; });
                        }
                        return id;
                    }
                    case "uds_read": {
                        const id = network.nextRead++;
                        const channel = network.targets.find(target => target.id === args.id).config.channel;
                        if (args.read.service === "did") {
                            network.reads = [{
                                id, target: args.id, channel, instance: 1, read: args.read, requested: [0x22, 0xf1, 0x90],
                                status: "positive", done: true, sent: true, reply: [0x62, 0xf1, 0x90, 0x42], detail: null,
                                decoded: { kind: "did_data", did: 0xf190, data: [0x42] },
                            }];
                            return id;
                        }
                        if (args.read.service === "custom") {
                            const reply = args.read.payload[0] === 0x3e ? [0x7e, 0] : [0xab, 0x42];
                            network.reads = [{
                                id, target: args.id, channel, instance: 1, read: args.read, requested: args.read.payload,
                                status: "positive", done: true, sent: true, reply, detail: null, decoded: null,
                            }];
                            return id;
                        }
                        network.targets[0].busy = true;
                        network.reads = [{
                            id, target: args.id, channel, instance: 1, read: args.read, requested: [0x19, 2, args.read.mask],
                            status: "response_pending", done: false, sent: true, reply: [0x7f, 0x19, 0x78], detail: null,
                            decoded: { kind: "negative", code: 0x78, name: "Response pending" },
                        }];
                        return id;
                    }
                    case "uds_remove_target":
                        network.targets = network.targets.filter(target => target.id !== args.id);
                        return null;
                    case "uds_cancel":
                        network.reads[0].status = "cancelled";
                        network.reads[0].done = true;
                        network.targets[0].busy = false;
                        return null;
                    case "stop_capture_protocols":
                        network.periodicIsoTp.clear();
                        network.live = false;
                        network.changed();
                        return null;
                    case "isotp_send":
                        network.isotp = { status: "waiting_flow_control", done: false, detail: null };
                        return 1;
                    case "isotp_result": return network.isotp;
                    case "isotp_cancel":
                        network.isotp = { status: "cancelled", done: true, detail: null };
                        return null;
                    case "isotp_start_periodic": {
                        const id = network.nextSchedule++;
                        network.periodicIsoTp.set(id, {
                            current: { status: "waiting_flow_control", done: false, detail: null }, last: null,
                        });
                        if (network.holdPeriodicStart) {
                            network.holdPeriodicStart = false;
                            await new Promise(resolve => { network.releasePeriodicStart = resolve; });
                        }
                        return id;
                    }
                    case "isotp_periodic_result": {
                        const result = network.periodicIsoTp.get(args.id) ?? null;
                        if (network.holdPeriodicResult) {
                            network.holdPeriodicResult = false;
                            await new Promise(resolve => { network.releasePeriodicResult = resolve; });
                        }
                        return result;
                    }
                    case "isotp_stop_periodic": network.periodicIsoTp.delete(args.id); return null;
                    case "uds_trace_frames":
                        if (network.captureCount > 1) return [];
                        return [{ sequence: args.sequences[0], timestamp_ms: 100, timestamp_sub_ms_us: 7, direction: "rx",
                            can_id: 0x7e8, is_extended: false, format: "classical", data: [4, 0x62, 0xf1, 0x90, 0x42] }];
                    default: return null;
                }
            },
        };
    });
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    assert.deepEqual(await page.locator("#tab-bar button").allTextContents(), ["Trace", "Statistics", "Diagnostics", "Plot", "Transmit"]);

    await page.evaluate(() => {
        const base = { channel_handle: 1, can_id: 0x7e8, is_extended: false, format: "classical", dlc: 5, timestamp_ms: Date.now(),
            direction: "rx", signals: [] };
        window.testUds.emit("can-frame-batch", [
            { ...base, sequence: 10, data: [4, 0x62, 0xf1, 0x90, 0x41] },
            { ...base, sequence: 11, data: [4, 0x62, 0xf1, 0x90, 0x42] },
        ]);
    });
    await page.locator("#trace-tbody tr[data-sequence='11']").click({ button: "right" });
    assert.equal(await page.locator(".ctx-menu:visible").count(), 0);
    const typeHeader = page.locator('#trace-table th[data-col="udsType"]');
    const typeCell = sequence => page.locator(`#trace-tbody tr[data-sequence="${sequence}"] td[data-col="udsType"]`);
    const columns = page.locator("#btn-trace-cols");
    const typeCheckbox = page.getByRole("checkbox", { name: "UDS frame type" });
    assert.equal(await typeHeader.count(), 0);
    await columns.click();
    await typeCheckbox.check();
    await columns.click();
    assert.equal(await typeCell(11).innerText(), "—", "A plausible header alone is not a configured target");
    const frameTip = page.locator(".app-tooltip");
    await typeCell(11).hover();
    assert.equal(await frameTip.isVisible(), false);
    const typeFilter = typeHeader.getByRole("button");
    const typeMenu = page.getByRole("dialog", { name: "UDS frame type filter" });
    const scope = typeMenu.getByRole("combobox", { name: "Show types for" });
    const chooseType = async name => {
        await typeMenu.getByRole("button", { name: "None", exact: true }).click();
        await typeMenu.getByRole("checkbox", { name, exact: true }).check();
    };
    await typeFilter.click();
    assert.equal(await scope.inputValue(), "targets");
    await chooseType("Single frame");
    assert.equal(await typeCell(11).isVisible(), false);
    await scope.selectOption("all");
    assert.equal(await typeCell(11).innerText(), "Single frame");
    assert.equal(await typeCell(11).isVisible(), true);
    await page.keyboard.press("Escape");
    await typeCell(11).hover();
    const singleFrameTip = "SingleFrame (SF)\nCAN_DL (CAN data length) = 5 B\nN_PCI (header) = 1 B\nSF_DL (message length) = 4 B";
    assert.equal(await frameTip.innerText(), singleFrameTip);
    await typeFilter.click();
    await scope.selectOption("targets");
    assert.equal(await typeCell(11).isVisible(), false);
    await page.keyboard.press("Escape");
    await page.getByRole("tab", { name: "Diagnostics" }).click();
    await page.getByRole("button", { name: "Add target…" }).click();
    const targetDialog = page.getByRole("dialog", { name: "Add UDS target" });
    await targetDialog.waitFor();
    assert.deepEqual(await fieldsWithoutTooltips(targetDialog), []);
    assert.deepEqual(await targetDialog.getByRole("button").allTextContents(), ["Save target", "Cancel"]);
    assert.equal(await page.locator("#uds-request-id").inputValue(), "");
    await page.locator("#uds-response-id").fill("7E8");
    const [requestId, requestWidth, responseId, responseWidth] = await page.locator(
        "#uds-request-id, #uds-request-width, #uds-response-id, #uds-response-width",
    ).evaluateAll(inputs => inputs.map(input => input.getBoundingClientRect().toJSON()));
    assert.ok(Math.abs(requestId.y - requestWidth.y) < 1 && requestId.x < requestWidth.x);
    assert.ok(Math.abs(responseId.y - responseWidth.y) < 1 && responseId.x < responseWidth.x);
    assert.ok(responseId.y >= requestId.bottom);
    await page.locator("#uds-name").fill("Example ECU");
    await page.locator("#uds-request-id").fill("800");
    await page.getByRole("button", { name: "Save target" }).click();
    await page.getByText("Request ID must be a hexadecimal value", { exact: false }).waitFor();
    await page.locator("#uds-request-id").fill("7E0");
    await page.locator("#uds-name").fill("Initial ECU");
    await page.evaluate(() => {
        window.testUds.holdSave = true;
        document.getElementById("uds-target-error")?.remove();
    });
    await page.getByRole("button", { name: "Save target" }).click();
    await page.waitForFunction(() => window.testUds.releaseSave);
    await page.evaluate(() => {
        const error = document.createElement("p");
        error.id = "uds-target-error";
        error.setAttribute("role", "status");
        document.getElementById("uds-target-dialog")?.append(error);
    });
    await page.locator("#uds-name").fill("Example ECU");
    await page.evaluate(() => {
        window.testUds.holdSave = false;
        window.testUds.releaseSave();
        delete window.testUds.releaseSave;
    });
    await page.getByTitle("Waiting for traffic on these IDs").waitFor();
    assert.equal(await page.locator("#uds-name").inputValue(), "Example ECU");
    assert.equal(await page.locator("#uds-save-target").innerText(), "Save target");
    await page.getByRole("button", { name: "Save target" }).click();
    assert.equal(await page.evaluate(() => window.testUds.calls.findLast(([command]) => command === "uds_save_target")[1].id), 1);
    await page.locator("#uds-target-dialog").waitFor({ state: "hidden" });
    const targetPicker = page.locator("#uds-read-target");
    assert.deepEqual(await targetPicker.locator("option").allTextContents(), ["Example ECU · vcan0"]);
    assert.equal(await targetPicker.inputValue(), "0");
    await page.getByRole("tab", { name: "Trace" }).click();
    assert.equal(await typeCell(11).innerText(), "Single frame", "Saving a target updates existing rows");
    assert.equal(await typeCell(11).isVisible(), true);
    const typeChip = page.locator('[data-criterion="udsType"] .trace-filter-chip-toggle');
    assert.equal(await typeChip.innerText(), "UDS frame type: Single frame");
    await page.evaluate(() => {
        const frame = (sequence, data, overrides = {}) => ({
            sequence, channel_handle: 1, can_id: 0x7e8, is_extended: false, format: "classical", dlc: data.length,
            timestamp_ms: Date.now() + sequence, direction: "rx", signals: [], message_name: null, cycle_time_ms: null, data, ...overrides,
        });
        const frames = window.testUds.frames = [
            frame(12, [3, 0x22, 0xf1, 0x90], { can_id: 0x7e0, direction: "tx" }),
            frame(13, [0x10, 9, 0x62, 0xf1, 0x90, 1, 2, 3]),
            frame(14, [0x30, 0, 0], { can_id: 0x7e0, direction: "tx" }),
            frame(15, [0x21, 4, 5, 6]),
            frame(16, [0x21, 4], { channel_handle: 2 }),
            frame(17, [0x21, 4], { is_extended: true }),
            frame(18, [0x21, 4], { format: "fd" }),
            frame(19, [0x21, 4], { can_id: 0x7e9 }),
            frame(20, []),
            frame(21, [0x40]),
            frame(22, [0x21, 4], { direction: "err", error: "Bus error" }),
            frame(23, [0x62, 0xf1, 0x90, 1, 2, 3, 4, 5, 6], { reassembled: "isotp" }),
        ];
        window.testUds.emit("can-frame-batch", [...frames.slice(0, 4), frames.at(-1)]);
    });
    assert.equal(await typeCell(15).isVisible(), false, "Latest per ID reapplies the type filter on overwrite");
    await typeChip.click();
    assert.equal(await typeCell(15).isVisible(), true);
    assert.equal(await typeCell(15).innerText(), "Consecutive frame");
    assert.equal(await typeCell(14).innerText(), "Flow control");
    const isoTpRow = page.locator('#trace-tbody tr[data-reassembled="isotp"]');
    const checkIsoTpRow = async () => {
        assert.equal(await isoTpRow.count(), 1);
        assert.equal(await isoTpRow.locator(".tp-badge").innerText(), "0x7E8");
        assert.equal(await isoTpRow.locator('[data-col="format"]').innerText(), "ISO-TP");
        assert.equal(await isoTpRow.locator('[data-col="format"]').getAttribute("title"), "ISO-TP over CAN");
        assert.equal(await isoTpRow.locator('[data-col="dlc"]').innerText(), "9");
        assert.equal(await isoTpRow.locator('[data-col="data"]').innerText(), "62 F1 90 01 02 03 04 05 06");
        assert.equal(await isoTpRow.locator('[data-col="udsType"]').innerText(), "—");
    };
    await checkIsoTpRow();
    await page.locator('[data-criterion="udsType"] .trace-filter-chip-remove').click();
    await typeCell(15).hover();
    assert.equal(await frameTip.isVisible(), true, "Trace shows frame details immediately");
    assert.match(await frameTip.innerText(), /SN \(sequence number\) = 1\nN_Data \+ padding = 3 B/);
    const overwrite = (sequence, data) => page.evaluate(({ sequence, data }) => {
        window.testUds.emit("can-frame-batch", [{ ...window.testUds.frames[3], sequence, data, dlc: data.length }]);
    }, { sequence, data });
    await overwrite(16, [0x22, 7, 8]);
    assert.match(await frameTip.innerText(), /SN \(sequence number\) = 2\nN_Data \+ padding = 2 B/);
    await overwrite(17, [0x30, 4, 0xf3]);
    assert.match(await frameTip.innerText(), /BS .* = 4\nSTmin .* = 300 µs/);
    await overwrite(18, [0x40]);
    assert.equal(await frameTip.isVisible(), false);
    const emitLongTransfer = (sequence, size) => page.evaluate(({ sequence, size }) => {
        const data = Array(size).fill(0xa5);
        window.testUds.emit("can-frame-batch", [{ ...window.testUds.frames.at(-1), sequence, data, dlc: size }]);
    }, { sequence, size });
    await emitLongTransfer(24, 65536);
    const longData = isoTpRow.locator('[data-col="data"]');
    await longData.hover();
    const dataTip = page.locator(".app-tooltip");
    assert.ok((await dataTip.innerText()).length < 800, "Hovering over a 64 KiB payload keeps the preview bounded");
    assert.match(await dataTip.innerText(), /65536 bytes total/);
    assert.equal((await longData.textContent()).length, 65536 * 3 - 1, "The row retains the full payload");
    await emitLongTransfer(25, 32768);
    assert.match(await dataTip.innerText(), /32768 bytes total/, "The preview follows live updates");
    await page.locator("#btn-trace-all").click();
    await typeCell(12).waitFor();
    await checkIsoTpRow();
    for (const [i, label] of ["Single frame", "First frame", "Flow control", "Consecutive frame"].entries()) {
        assert.equal(await typeCell(12 + i).innerText(), label);
    }
    for (let sequence = 16; sequence <= 23; sequence++) assert.equal(await typeCell(sequence).innerText(), "—");
    await typeCell(12).hover();
    assert.match(await frameTip.innerText(), /N_PCI .* = 1 B\nSF_DL .* = 3 B$/);
    await typeCell(13).hover();
    assert.match(await frameTip.innerText(), /N_PCI .* = 2 B\nFF_DL .* = 9 B\nN_Data .* = 6 B/);
    await typeCell(14).hover();
    assert.match(await frameTip.innerText(), /FS .* = ContinueToSend \(CTS\)\nBS .* = 0\nSTmin .* = 0 ms/);
    await typeCell(16).hover();
    assert.equal(await frameTip.isVisible(), false);
    await typeHeader.click();
    const types = page.locator('#trace-tbody td[data-col="udsType"]');
    assert.deepEqual((await types.allTextContents()).slice(-4), ["Consecutive frame", "First frame", "Flow control", "Single frame"]);
    await typeHeader.click();
    await typeHeader.click();
    await typeHeader.click({ button: "right" });
    await chooseType("Consecutive frame");
    assert.deepEqual(await types.allTextContents(), ["Consecutive frame"]);
    assert.deepEqual(await page.evaluate(() => window.testUds.traceFilter.uds), {
        types: [2], endpoints: [[1, "classical", 0x7e0, false], [1, "classical", 0x7e8, false]],
    });
    await scope.selectOption("all");
    await typeCell(19).waitFor();
    assert.deepEqual(await types.allTextContents(), Array(5).fill("Consecutive frame"));
    assert.equal(await page.evaluate(() => window.testUds.traceFilter.uds.endpoints), undefined);
    await chooseType("No frame type");
    await typeCell(23).waitFor();
    assert.deepEqual(await types.allTextContents(), Array(4).fill("—"));
    await scope.selectOption("targets");
    await typeCell(16).waitFor();
    assert.deepEqual(await types.allTextContents(), Array(8).fill("—"));
    await typeMenu.getByRole("button", { name: "All", exact: true }).click();
    await page.keyboard.press("Escape");
    await typeCell(12).waitFor();
    await page.locator("#btn-trace-latest").click();
    await page.evaluate(() => {
        window.testUds.frames = [];
        window.testUds.emit("can-frame-batch", [{ sequence: 11, channel_handle: 1, can_id: 0x7e8, is_extended: false,
            format: "classical", dlc: 5, timestamp_ms: Date.now(), direction: "rx", signals: [], data: [4, 0x62, 0xf1, 0x90, 0x42] }]);
    });
    await page.getByRole("tab", { name: "Diagnostics" }).click();
    const targetActions = page.locator("#uds-target-actions");
    await page.locator("#uds-read-service").focus();
    await page.keyboard.press("Shift+Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "uds-target-actions");
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "uds-add-target");
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "uds-target-actions");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "uds-read-target");
    assert.equal(await page.evaluate(() => window.testUds.calls.filter(([cmd]) => cmd === "uds_read").length), 0);
    const setFilter = async (name, value) => {
        await page.getByRole("button", { name: "Filter by " + name, exact: true }).click();
        await page.locator("#uds-filter-" + name).selectOption(value);
        await page.locator("#uds-filter-menu").waitFor({ state: "hidden" });
    };
    const history = page.locator("#uds-history");
    // Match by backend ID, including zero, and retain every pending response.
    await page.evaluate(() => {
        const bus = window.testUds;
        const request = { id: 0, target: 1, target_name: "Example ECU", channel: 1, channel_name: "vcan0", timestamp_ms: 100,
            direction: "request", local: true, request_id: null, latency_ms: null, detail: null, endpoint: { id: 0x7e0, extended: false },
            sid: 0x22, service: "ReadDataByIdentifier", service_sid: 0x22, result: "request", pairing: "awaiting",
            decoded: { kind: "did_request", dids: [0xf190] }, payload: [0x22, 0xf1, 0x90], sequences: [1] };
        bus.history = [request];
        bus.changed();
    });
    await history.locator(".uds-toggle").click();
    await history.getByText("Awaiting response").waitFor();
    await page.evaluate(() => {
        const bus = window.testUds;
        const request = bus.history[0];
        request.pairing = "matched";
        bus.history.unshift({ ...request, id: 1, request_id: 0, direction: "response", local: false, latency_ms: 1,
            endpoint: { id: 0x7e8, extended: false }, sid: 0x7f, result: "pending", payload: [0x7f, 0x22, 0x78],
            decoded: { kind: "negative", code: 0x78, name: "Response pending" }, sequences: [2] });
        bus.changed();
    });
    await history.getByText("NRC 0x78 · Response pending").waitFor();
    await page.evaluate(() => {
        const bus = window.testUds;
        bus.history.unshift({ ...bus.history[1], id: 2, target: 2, target_name: "Another ECU", pairing: "awaiting",
            endpoint: { id: 0x7e1, extended: false }, sequences: [3] });
        bus.changed();
    });
    await history.getByText("Another ECU", { exact: true }).waitFor();
    const pendingSource = history.getByRole("button", { name: "Show in Trace" }).last();
    await pendingSource.focus();
    await page.evaluate(() => {
        const bus = window.testUds;
        bus.history.unshift({ ...bus.history[1], id: 3, latency_ms: 8.4, result: "negative", payload: [0x7f, 0x22, 0x31],
            decoded: { kind: "negative", code: 0x31, name: "Request out of range" }, sequences: [4] });
        bus.changed();
    });
    await history.getByText("NRC 0x31 · Request out of range").waitFor();
    assert.equal(await history.getByRole("button", { name: "Show in Trace" }).nth(1)
        .evaluate(button => button === button.ownerDocument.activeElement), true,
        "A reply keeps the pending source button focused");
    assert.equal(await history.locator("tr[data-message-id]").first().getAttribute("data-message-id"), "2",
        "A reply keeps the existing exchange in request order");
    await page.evaluate(() => {
        const bus = window.testUds;
        bus.history = bus.history.filter(message => message.id !== 2);
        bus.changed();
    });
    await history.getByText("Another ECU", { exact: true }).waitFor({ state: "detached" });
    assert.equal(await history.locator(".uds-toggle").count(), 1);
    assert.deepEqual(await history.locator(".td-canid").allTextContents(), ["0x7E0", "0x7E8", "0x7E8"]);
    assert.equal(await history.locator(".uds-latency").innerText(), "8.40");
    assert.equal(await history.getByRole("button", { name: "Show in Trace" }).count(), 3);
    await page.setViewportSize({ width: 900, height: 700 });
    const scroll = page.locator("#uds-history-scroll");
    assert.equal(await scroll.evaluate(panel => panel.scrollWidth <= panel.clientWidth), true);
    assert.equal((await history.locator(".uds-detail-latency").last().innerText()).trim(), "· 8.40 ms");
    assert.equal(await history.locator(".uds-latency").isVisible(), false);
    assert.equal(await scroll.locator("th[data-filter]").evaluateAll(headers =>
        headers.every(header => header.scrollWidth <= header.clientWidth)), true);
    await page.setViewportSize({ width: 1220, height: 900 });
    await setFilter("result", "pending");
    assert.equal(await history.locator(".uds-detail-line").count(), 3);
    await page.locator("#uds-messages").click();
    assert.equal(await history.locator("tr").count(), 1);
    await page.locator("#uds-active-filters button:visible").click();
    assert.equal(await history.locator("tr").count(), 3);
    await page.locator("#uds-exchanges").click();
    await page.locator("#uds-collapse").click();
    assert.equal(await history.locator(".uds-detail-line").count(), 0);
    await page.evaluate(() => { window.testUds.history.pop(); window.testUds.changed(); });
    await page.getByText("2 exchanges").waitFor();
    assert.equal(await history.locator(".uds-toggle").count(), 2, "Expired request must not merge retained replies");

    const editTarget = page.locator("#uds-edit-target");
    await targetActions.click();
    await editTarget.focus();

    await page.evaluate(() => {
        const bus = window.testUds;
        const base = { target: 1, target_name: "Example ECU", channel: 1, channel_name: "vcan0", timestamp_ms: 100,
            endpoint: { id: 0x7e8, extended: false }, direction: "response", local: false, request_id: null, latency_ms: null, detail: null };
        bus.targets[0].seen = true;
        bus.history = [
            { ...base, id: 8, sid: 0x62, service: "ReadDataByIdentifier", service_sid: 0x22, result: "positive", pairing: "unmatched",
                decoded: { kind: "did_header", did: 0xf190 }, payload: [0x62, 0xf1, 0x90, 0x42], sequences: [11] },
            { ...base, id: 7, sid: 0xaa, service: null, service_sid: null, result: "unknown", pairing: "uncertain",
                decoded: null, payload: [0xaa, 0x53], sequences: [10] },
            { ...base, id: 6, endpoint: { id: 0x7e0, extended: false }, sid: 0x3e, service: "TesterPresent", service_sid: 0x3e, direction: "request", result: "request",
                pairing: "suppressed", decoded: null, payload: [0x3e, 0x80], sequences: [9] },
        ];
        bus.changed();
    });
    await page.locator("#uds-history tr").nth(1).waitFor();
    await page.getByTitle("Observing traffic").waitFor();
    assert.equal(await editTarget.evaluate(button => button === document.activeElement), true);
    await page.keyboard.press("Escape");
    await page.locator("#uds-messages").click();
    await page.getByText("Positive response suppression requested", { exact: false }).waitFor();
    await setFilter("channel", "1");
    await setFilter("target", "1");
    await setFilter("result", "uncertain");
    assert.equal(await page.locator("#uds-history tr").count(), 1);
    assert.match(await page.locator("#uds-history").innerText(), /Unknown service.*0xAA/s);
    await setFilter("result", "");
    await setFilter("service", "34");
    assert.equal(await page.locator("#uds-history tr").count(), 1);
    await page.getByRole("tab", { name: "Trace" }).click();
    await page.locator('#trace-table th[data-col="canId"] button').click();
    await page.getByRole("button", { name: "None", exact: true }).click();
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#trace-tbody tr[data-sequence='11']").isVisible(), false);
    await page.getByRole("tab", { name: "Diagnostics" }).click();
    await page.getByRole("button", { name: "Pause view" }).click();
    const sourceButton = page.getByRole("button", { name: "Show in Trace" });
    await sourceButton.evaluate(button => { button.dataset.retained = "true"; });
    await sourceButton.hover();
    await page.mouse.down();
    await page.evaluate(() => {
        const bus = window.testUds;
        const message = bus.history[0];
        message.pairing = "uncertain";
        message.sequences.push(12);
        bus.historySources = [[message.id, message.sequences]];
        bus.changed();
    });
    await page.locator("#uds-history").getByText("Pairing uncertain", { exact: false }).waitFor();
    assert.equal(await page.evaluate(() => window.testUds.calls.findLast(([command]) => command === "uds_snapshot")[1]?.afterHistoryId), 8);
    await page.locator("#uds-history").getByText("62 F1 90 42", { exact: false }).waitFor();
    assert.equal(await sourceButton.getAttribute("data-retained"), "true");
    await page.mouse.up();
    await page.locator("#trace-uds-rows tr").first().waitFor();
    assert.match(await page.locator("#trace-uds-status").innerText(), /1 expired from Trace/);
    assert.deepEqual(await page.locator("#trace-uds-rows tr").evaluateAll(rows => rows.map(row => row.dataset.sequence)), ["11"]);
    assert.match(await page.locator("#trace-uds-rows td").nth(1).innerText(), /\.100007$/);
    assert.match(await page.locator("#trace-uds-rows").innerText(), /04 62 F1 90 42/);
    const sourceType = page.locator("#trace-uds-rows .uds-frame-type");
    assert.equal(await sourceType.innerText(), "Single frame");
    await sourceType.hover();
    assert.equal(await frameTip.innerText(), singleFrameTip);
    await columns.click();
    await page.getByRole("button", { name: "Reset columns" }).click();
    assert.equal(await typeHeader.count(), 0);
    assert.equal(await sourceType.isVisible(), false);
    await columns.click();
    await typeCheckbox.check();
    await columns.click();
    assert.equal(await sourceType.isVisible(), true);
    assert.deepEqual(await page.evaluate(() => window.testUds.calls.find(([cmd]) => cmd === "uds_trace_frames")[1]), { channel: 1, sequences: [11, 12] });

    await page.getByRole("tab", { name: "Diagnostics" }).click();
    await page.evaluate(() => { window.testUds.transmit = false; window.testUds.changed(); });
    await page.getByText("This channel is listen-only.", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Send request" }).isDisabled(), true);
    await page.evaluate(() => { window.testUds.live = false; window.testUds.changed(); });
    await page.getByText("Waiting for a compatible CAN link on this channel.").waitFor();
    await page.evaluate(() => { window.testUds.live = true; window.testUds.transmit = true; window.testUds.changed(); });
    await page.locator("#uds-read-service").selectOption("dtcs");
    await page.locator("#uds-mask").fill("08");
    assert.match(await page.locator("#uds-selected-request").innerText(), /19 02 08/);
    await page.getByText("DTC status bits").click();
    assert.equal(await page.getByLabel("Bit 3 · Confirmed DTC").isChecked(), true);
    assert.equal(await page.getByLabel("Bit 0 · Test failed", { exact: true }).isChecked(), false);
    await page.waitForFunction(() => !document.getElementById("uds-send").disabled);
    await page.evaluate(() => { window.testUds.holdSnapshot = true; window.testUds.changed(); });
    await page.waitForFunction(() => window.testUds.releaseSnapshot);
    const sendRead = page.getByRole("button", { name: "Send request" });
    await sendRead.click();
    await page.waitForFunction(() => window.testUds.calls.some(([cmd]) => cmd === "uds_read"));
    assert.equal(await sendRead.isDisabled(), true, "Send read stays disabled while an older snapshot is in flight");
    await page.evaluate(() => {
        window.testUds.releaseSnapshot();
        delete window.testUds.releaseSnapshot;
    });
    await page.getByText("Response pending · Request sent", { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.testUds.calls.find(([cmd]) => cmd === "uds_read")[1]),
        { id: 1, read: { service: "dtcs", mask: 8 } });
    await page.getByRole("button", { name: "Cancel request" }).click();
    await page.getByText("Cancelled · Request sent", { exact: true }).waitFor();
    await page.locator("#uds-mask").fill("invalid");
    await page.getByRole("button", { name: "Send request" }).click();
    await page.getByText("DTC status mask must be a hexadecimal value", { exact: false }).waitFor();
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await page.getByRole("button", { name: "Start", exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.testUds.calls.filter(([cmd]) => cmd === "uds_read").length), 1);
    await page.getByText("Cancelled · Request sent", { exact: true }).waitFor();
    await page.getByRole("tab", { name: "Trace" }).click();
    const sourcePanel = page.locator("#trace-uds-source");
    assert.equal(await sourcePanel.isVisible(), true, "Stopping preserves the retained source frames");
    await page.getByRole("button", { name: "Start", exact: true }).click();
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    await sourcePanel.waitFor({ state: "hidden", timeout: 2000 });
    await page.evaluate(() => {
        const base = { channel_handle: 1, is_extended: false, format: "classical", dlc: 2, timestamp_ms: Date.now(),
            direction: "rx", signals: [], data: [0x21, 4] };
        window.testUds.emit("can-frame-batch", [{ ...base, can_id: 0x7e8, sequence: 24 }, { ...base, can_id: 0x7e9, sequence: 25 }]);
    });
    assert.equal(await typeCell(24).textContent(), "Consecutive frame");
    assert.equal(await typeCell(25).textContent(), "—");
    await page.getByRole("tab", { name: "Diagnostics" }).click();
    await sourceButton.click();
    await page.getByText("2 expired from Trace", { exact: false }).waitFor();
    assert.equal(await page.locator("#trace-uds-rows tr").count(), 0);
    await page.getByRole("tab", { name: "Diagnostics" }).click();
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await page.getByRole("button", { name: "Start", exact: true }).waitFor();

    // Completing a target save must leave a newer draft in the same project alone.
    await targetActions.click();
    await editTarget.click();
    await page.locator("#uds-name").fill("Renamed ECU");
    await page.evaluate(() => { window.testUds.holdSave = true; });
    await page.getByRole("button", { name: "Save target" }).click();
    await page.waitForFunction(() => window.testUds.releaseSave);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await targetActions.click();
    await page.getByRole("button", { name: "Add target…" }).click();
    await page.locator("#uds-name").fill("Another ECU");
    await page.evaluate(() => {
        window.testUds.holdSave = false;
        window.testUds.releaseSave();
        delete window.testUds.releaseSave;
    });
    await page.locator("#uds-read-target option", { hasText: "Renamed ECU · vcan0" }).waitFor({ state: "attached" });
    assert.equal(await page.locator("#uds-name").inputValue(), "Another ECU");
    await page.keyboard.press("Escape");

    // Saving changed endpoints replaces the target ID while the draft is still open.
    await targetActions.click();
    await editTarget.click();
    await page.locator("#uds-response-id").fill("7E9");
    await page.evaluate(() => { window.testUds.holdSave = true; });
    await page.getByRole("button", { name: "Save target" }).click();
    await page.waitForFunction(() => window.testUds.releaseSave);
    const disableTarget = page.getByRole("button", { name: "Remove target", includeHidden: true });
    assert.equal(await disableTarget.isDisabled(), true, "Disable waits for a save that can replace the target ID");
    await page.locator("#uds-name").fill("Updated ECU");
    const replacementId = await page.evaluate(() => {
        window.testUds.holdSave = false;
        window.testUds.releaseSave();
        delete window.testUds.releaseSave;
        return window.testUds.targets[0].id;
    });
    assert.notEqual(replacementId, 1);
    await page.getByText("0x7E0 → 0x7E9 · 11-bit · CAN", { exact: false }).waitFor();
    await page.waitForFunction(() => !document.getElementById("uds-save-target").disabled);
    assert.equal(await page.locator("#uds-name").inputValue(), "Updated ECU");
    await page.getByRole("button", { name: "Save target" }).click();
    assert.equal(await page.evaluate(() => window.testUds.calls.findLast(([command]) => command === "uds_save_target")[1].id), replacementId);
    await page.locator("#uds-target-dialog").waitFor({ state: "hidden" });
    assert.equal(await page.locator("#uds-read-target option:checked").innerText(), "Updated ECU · vcan0");
    assert.equal(await typeCell(24).textContent(), "—");
    assert.equal(await typeCell(25).textContent(), "Consecutive frame");

    // Requests for the old project can complete after the reset.
    await setFilter("result", "positive");
    await targetActions.click();
    await editTarget.click();
    await page.evaluate(() => { window.testUds.holdSave = true; window.testUds.holdSnapshot = true; window.testUds.changed(); });
    await page.getByRole("button", { name: "Save target" }).click();
    await page.waitForFunction(() => window.testUds.releaseSave && window.testUds.releaseSnapshot);
    await page.keyboard.press("Escape");
    await page.locator("#menu-project .menu-trigger").click();
    await page.locator('[data-action="new-project"]').click();
    const emptyTargets = page.locator("#uds-read-target:disabled");
    const discard = page.getByRole("button", { name: "Discard changes" });
    await emptyTargets.or(discard).waitFor();
    if (await discard.isVisible()) await discard.click();
    await emptyTargets.waitFor();
    assert.equal(await targetPicker.isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: "Add target…" }).isEnabled(), true);
    assert.equal(await page.getByRole("button", { name: "Send request" }).isDisabled(), true);
    await page.getByRole("button", { name: "Add target…" }).click();
    assert.equal(await page.locator("#uds-name").inputValue(), "");
    await page.locator("#uds-name").fill("New project draft");
    await page.evaluate(async () => {
        window.testUds.releaseSave();
        window.testUds.releaseSnapshot();
        await new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.equal(await page.locator("#uds-name").inputValue(), "New project draft");
    assert.equal(await page.locator("#uds-filter-result").inputValue(), "");
    assert.equal(await page.locator("#uds-read-service").inputValue(), "did");
    assert.equal(await page.locator("#uds-mask").inputValue(), "FF");
    assert.equal(await page.locator("#uds-read-error").innerText(), "");
    assert.deepEqual(await targetPicker.locator("option").allTextContents(), ["No UDS targets yet"]);
    assert.equal(await page.locator("#uds-read-result").innerText(), "");
    assert.equal(await page.locator("#uds-history tr").count(), 0);
    assert.equal(await page.locator("#trace-uds-source").getAttribute("hidden"), "");
    assert.equal(await page.locator("#trace-uds-rows tr").count(), 0);

    await page.evaluate(() => {
        sessionStorage.setItem("test-project", JSON.stringify({
            channels: [{ name: "vcan0", backend: "socketcan", dbc_path: null, mode: "fd" }], plot_panes: [],
            trace_columns: { order: ["canId", "data", "format"], hidden: [] },
        }));
    });
    await page.reload();
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    assert.equal(await typeHeader.count(), 0, "Opening an older layout keeps the optional column hidden");
    await columns.click();
    await typeCheckbox.check();
    await columns.click();
    await page.getByRole("tab", { name: "Diagnostics" }).click();
    await page.getByRole("button", { name: "Add target…" }).click();
    await page.locator("#uds-name").fill("CAN FD ECU");
    assert.equal(await page.locator("#uds-channel").inputValue(), "1");
    await page.locator("#uds-request-id").fill("7E0");
    await page.locator("#uds-response-id").fill("7E8");
    const udsFormat = page.locator("#uds-format");
    const udsTxDl = page.locator("#uds-tx-dl");
    const udsBrs = page.getByRole("checkbox", { name: "Bit rate switching (BRS)" });
    assert.equal(await udsBrs.isVisible(), true);
    assert.equal(await udsBrs.isDisabled(), true);
    assert.equal(await udsBrs.isChecked(), false);
    assert.match(await udsBrs.locator("..").getAttribute("title"), /CAN FD data bitrate.*nominal bitrate/);
    assert.equal(await udsTxDl.isVisible(), true);
    assert.equal(await udsTxDl.isDisabled(), true);
    assert.deepEqual(await udsTxDl.locator("option").allTextContents(), ["8"]);
    assert.equal(await udsTxDl.inputValue(), "8");
    assert.match(await udsTxDl.locator("..").getAttribute("title"), /maximum data length.*transmitted CAN frame.*ISO-TP header/);
    await udsFormat.selectOption("fd");
    assert.equal(await udsTxDl.inputValue(), "64");
    await udsTxDl.selectOption("24");
    await udsBrs.check();
    await udsFormat.selectOption("classical");
    assert.equal(await udsTxDl.inputValue(), "8");
    assert.equal(await udsBrs.isDisabled(), true);
    assert.equal(await udsBrs.isChecked(), false);
    await udsFormat.selectOption("fd");
    assert.equal(await udsTxDl.inputValue(), "24");
    assert.equal(await udsBrs.isEnabled(), true);
    assert.equal(await udsBrs.isChecked(), true);
    await page.getByRole("button", { name: "Save target" }).click();
    await page.locator("#uds-target-dialog").waitFor({ state: "hidden" });
    const requestDialog = page.getByRole("dialog", { name: /custom request/i });
    const serviceDropdown = page.locator("#uds-read-service");
    const requestActions = page.locator("#uds-request-actions");
    const addRequest = page.locator("#uds-add-request");
    const editRequest = page.locator("#uds-edit-request");
    await page.locator("#uds-did").fill("F190");
    assert.match(await page.locator("#uds-selected-request").innerText(), /22 F1 90/);
    await sendRead.click();
    await page.getByText("Reply 62 F1 90 42", { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.testUds.calls.findLast(([command]) => command === "uds_read")[1].read),
        { service: "did", did: 0xf190 });
    assert.equal(await requestDialog.isVisible(), false);
    assert.equal(await editRequest.isDisabled(), true);
    await page.locator("#uds-did").focus();
    await page.keyboard.press("Shift+Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), "uds-request-actions");
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement.id), "uds-add-request");
    await page.keyboard.press("Enter");
    await page.getByRole("dialog", { name: "Add custom request" }).waitFor();
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.textContent), "Build request from fields");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), "uds-custom-sid");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), "uds-custom-subfunction");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), "uds-custom-sid");
    const focusedSid = await page.locator("#uds-custom-sid").evaluate(input => {
        const style = getComputedStyle(input);
        return { outline: style.outlineStyle, background: style.backgroundColor, shadow: style.boxShadow };
    });
    const idleUdsField = await page.locator("#uds-custom-subfunction").evaluate(input => getComputedStyle(input).backgroundColor);
    assert.equal(focusedSid.outline, "none");
    assert.equal(focusedSid.shadow, "none");
    assert.notEqual(focusedSid.background, idleUdsField);
    await page.locator("#uds-custom-data").focus();
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), "uds-build-request");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), "uds-custom-payload");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), "uds-build-request");
    await page.locator("#uds-custom-sid").fill("B2");
    await page.locator("#uds-custom-subfunction").fill("01");
    await page.locator("#uds-custom-dids").fill("F18C, F190");
    await page.locator("#uds-custom-data").fill("AABB CC");
    await page.getByRole("button", { name: "Copy to request" }).click();
    assert.equal(await page.locator("#uds-custom-payload").inputValue(), "B2 01 F1 8C F1 90 AA BB CC");
    await page.locator("#uds-custom-payload").fill("B2 01 F1 8C F1 90 AA BB CC 00");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), "uds-custom-reply");
    await page.locator("#uds-custom-reply").selectOption("prefix");
    await page.locator("#uds-custom-prefix").fill("AB");
    await page.locator("#uds-template-name").fill("Custom ECU query");
    await page.locator("#uds-custom-prefix").focus();
    await page.keyboard.press("Enter");
    await requestDialog.waitFor({ state: "hidden" });
    assert.equal(await serviceDropdown.locator("option:checked").innerText(), "Custom ECU query");
    assert.equal(await page.locator("#uds-selected-request").innerText(), "10 bytes · B2 01 F1 8C F1 90 AA BB CC 00");
    assert.equal(await serviceDropdown.evaluate(select => select === document.activeElement), true);

    await requestActions.click();
    await addRequest.click();
    await page.locator("#uds-template-name").fill("Custom ECU query");
    await page.locator("#uds-custom-payload").fill("B2 02");
    await requestDialog.getByRole("button", { name: "Save request" }).click();
    await requestDialog.getByText("A custom request already uses this name.").waitFor();
    await requestDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(await serviceDropdown.locator("option:checked").innerText(), "Custom ECU query");

    await requestActions.click();
    await editRequest.click();
    await page.getByRole("dialog", { name: "Edit custom request" }).waitFor();
    assert.equal(await page.locator("#uds-custom-payload").inputValue(), "B2 01 F1 8C F1 90 AA BB CC 00");
    assert.equal(await page.locator("#uds-custom-prefix").inputValue(), "AB");
    await page.locator("#uds-template-name").fill("ECU version query");
    await requestDialog.getByRole("button", { name: "Save request" }).click();
    assert.equal(await serviceDropdown.locator("option:checked").innerText(), "ECU version query");
    assert.equal(await serviceDropdown.getByRole("option", { name: "Custom ECU query" }).count(), 0);

    await requestActions.click();
    await editRequest.click();
    await page.locator("#uds-custom-payload").fill("00");
    await page.keyboard.press("Escape");
    assert.equal(await requestDialog.isVisible(), false);
    assert.equal(await page.evaluate(() => document.activeElement.id), "uds-request-actions");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement.id), "uds-send");
    await page.keyboard.press("Enter");
    await page.getByText("Reply AB 42", { exact: true }).waitFor();
    const sent = await page.evaluate(() => window.testUds.calls.findLast(([command]) => command === "uds_read")[1].read);
    assert.deepEqual(sent, { service: "custom", payload: [0xb2, 1, 0xf1, 0x8c, 0xf1, 0x90, 0xaa, 0xbb, 0xcc, 0],
        response_prefix: [0xab], send_only: false });
    await requestActions.click();
    await addRequest.click();
    await page.locator("#uds-template-name").fill("Tester Present");
    await page.locator("#uds-custom-payload").fill("3E 00");
    await requestDialog.getByRole("button", { name: "Save request" }).click();
    await requestDialog.waitFor({ state: "hidden" });
    await sendRead.click();
    await page.getByText("Reply 7E 00", { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.testUds.calls.findLast(([command]) => command === "uds_read")[1].read),
        { service: "custom", payload: [0x3e, 0], response_prefix: [], send_only: false });
    await serviceDropdown.selectOption({ label: "ECU version query" });
    await requestActions.click();
    await addRequest.click();
    await page.evaluate(async () => {
        sessionStorage.setItem("test-handle", "7");
        sessionStorage.setItem("test-backend", "kvaser");
        const draft = document.getElementById("uds-custom-payload");
        draft.value = "B2 02";
        draft.dispatchEvent(new Event("input", { bubbles: true }));
        await window.testUds.emit("tauri://close-requested", {});
    });
    await page.reload();
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    assert.equal(await typeHeader.count(), 1, "The project restores the selected column");
    await page.evaluate(() => window.testUds.emit("can-frame-batch", [{
        channel_handle: 7, sequence: 1, can_id: 0x7e8, is_extended: false, format: "fd", dlc: 12, timestamp_ms: Date.now(),
        direction: "rx", signals: [], data: [0, 10, 0x62, 0xf1, 0x90, 1, 2, 3, 4, 5, 6, 7],
    }]));
    assert.equal(await typeCell(1).innerText(), "Single frame");
    await typeCell(1).hover();
    assert.match(await frameTip.innerText(), /N_PCI .* = 2 B\nSF_DL .* = 10 B/);
    await page.getByRole("tab", { name: "Diagnostics" }).click();
    assert.equal(await page.locator("#uds-target-dialog").isVisible(), false);
    assert.equal(await requestDialog.isVisible(), false);
    assert.equal(await page.locator("#uds-read-target option:checked").innerText(), "CAN FD ECU · vcan0");
    assert.equal(await serviceDropdown.locator("option:checked").innerText(), "ECU version query");
    await requestActions.click();
    await editRequest.click();
    assert.equal(await page.locator("#uds-custom-prefix").inputValue(), "AB");
    assert.equal(await page.locator("#uds-custom-payload").inputValue(), "B2 01 F1 8C F1 90 AA BB CC 00");
    await requestDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await serviceDropdown.selectOption({ label: "Custom request draft" });
    await requestActions.click();
    await editRequest.click();
    assert.equal(await page.locator("#uds-custom-payload").inputValue(), "B2 02");
    await requestDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await serviceDropdown.selectOption({ label: "ECU version query" });
    await requestActions.click();
    await page.getByRole("button", { name: "Remove request" }).click();
    assert.equal(await serviceDropdown.getByRole("option", { name: "ECU version query" }).count(), 0);
    const calls = await page.evaluate(() => window.testUds.calls);
    assert.equal(calls.find(([command]) => command === "uds_save_target")[1].config.channel, 7);
    assert.equal(calls.find(([command]) => command === "uds_save_target")[1].config.brs, true);
    assert.equal(calls.find(([command]) => command === "uds_save_target")[1].config.tx_dl, 24);
    assert.equal(calls.some(([command]) => command === "uds_read"), false);
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await page.getByRole("button", { name: "Start", exact: true }).waitFor();
    await page.evaluate(() => sessionStorage.setItem("test-backend", "socketcan"));
    await page.getByRole("button", { name: "Start", exact: true }).click();
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    await page.locator("#uds-did").fill("F190");
    await sendRead.click();
    await page.getByText("Reply 62 F1 90 42", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.testUds.calls.filter(([command]) => command === "uds_save_target").length), 1);
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem("test-project")).uds.targets[0].channel === "socketcan:vcan0");
    const assignInterface = async label => {
        await page.locator(".btn-edit-ch").click();
        await page.locator("#select-iface").selectOption({ label });
        await page.locator("#btn-channel-apply").click();
        await page.locator("#dialog-channel").waitFor({ state: "hidden" });
    };
    for (const name of ["vcan1", "vcan0"]) {
        await page.locator("#btn-app-run").click();
        await page.locator("#btn-app-run").getByText("Start", { exact: true }).waitFor();
        await page.getByText("Reply 62 F1 90 42", { exact: true }).waitFor();
        await assignInterface(`${name} (socketcan)`);
        await page.waitForFunction(name => JSON.parse(sessionStorage.getItem("test-project")).uds.targets[0].channel === `socketcan:${name}`, name);
        await page.locator("#btn-app-run").click();
        await page.locator("#btn-app-run").getByText("Stop", { exact: true }).waitFor();
        await page.waitForFunction(() => !document.getElementById("uds-send").disabled);
        assert.equal(await targetPicker.locator("option:checked").innerText(), `CAN FD ECU · ${name}`);
        await page.getByText("Reply 62 F1 90 42", { exact: true }).waitFor({ state: "hidden" });
        await sendRead.click();
        await page.getByText("Reply 62 F1 90 42", { exact: true }).waitFor();
    }
    assert.equal(await page.evaluate(() => window.testUds.calls.filter(([command]) => command === "uds_save_target").length), 1);
    await page.locator("#btn-app-run").click();
    await page.locator("#btn-app-run").getByText("Start", { exact: true }).waitFor();
    await assignInterface("No hardware channel");
    await page.waitForFunction(() => {
        const project = JSON.parse(sessionStorage.getItem("test-project"));
        return project.channels[0].backend === "none" && project.uds.targets[0].channel === `none:${project.channels[0].name}`;
    });
    await page.evaluate(() => {
        const project = JSON.parse(sessionStorage.getItem("test-project"));
        project.uds.selected = -1;
        sessionStorage.setItem("test-project", JSON.stringify(project));
    });
    await page.reload();
    await page.getByRole("tab", { name: "Diagnostics" }).click();
    await targetPicker.locator("option", { hasText: "CAN FD ECU · Unassigned" }).waitFor({ state: "attached" });
    assert.equal(await targetPicker.inputValue(), "0");
    assert.equal(await sendRead.isDisabled(), true);
    assert.equal(await page.locator("#uds-settings-error").textContent(), "");
    await targetActions.click();
    await editTarget.click();
    assert.equal(await page.locator("#uds-channel option:checked").innerText(), "Unassigned");
    assert.equal(await udsTxDl.inputValue(), "24");
    await page.locator("#uds-name").fill("Offline CAN FD ECU");
    await page.getByRole("button", { name: "Save target" }).click();
    await page.locator("#uds-target-dialog").waitFor({ state: "hidden" });
    await page.waitForFunction(() => {
        const project = JSON.parse(sessionStorage.getItem("test-project"));
        return project.uds.targets[0].name === "Offline CAN FD ECU" && project.uds.targets[0].channel === `none:${project.channels[0].name}`;
    });
    assert.equal(await sendRead.isDisabled(), true);
    await assignInterface("vcan0 (socketcan)");
    await page.locator("#btn-app-run").click();
    await page.locator("#btn-app-run").getByText("Stop", { exact: true }).waitFor();
    await page.waitForFunction(() => !document.getElementById("uds-send").disabled);
    assert.deepEqual(await targetPicker.locator("option").allTextContents(), ["Offline CAN FD ECU · vcan0"]);
    assert.equal(await targetPicker.inputValue(), "0");
    await targetActions.click();
    await page.getByRole("button", { name: "Remove target" }).click();
    await emptyTargets.waitFor();
    assert.equal(await targetPicker.isDisabled(), true);
    assert.deepEqual(await targetPicker.locator("option").allTextContents(), ["No UDS targets yet"]);
    for (const control of [editTarget, disableTarget]) {
        assert.equal(await control.isVisible(), false);
        assert.equal(await control.isDisabled(), true);
    }
    assert.equal(await addRequest.isEnabled(), true);
    assert.equal(await page.evaluate(() => document.activeElement?.id), "uds-first-target");

    await page.getByRole("tab", { name: "Transmit" }).click();
    const addIsoTp = page.getByRole("button", { name: "+ ISO-TP Frame", exact: true });
    await page.getByRole("button", { name: "+ Raw Frame", exact: true }).click();
    await addIsoTp.click();
    const entries = page.getByRole("form", { name: "ISO-TP frame" });
    const isoTp = entries.first();
    assert.deepEqual(await fieldsWithoutTooltips(isoTp), []);
    assert.equal(await page.locator("#view-simulate").getAttribute("aria-selected"), "true");
    assert.equal(await page.getByRole("dialog", { name: "Send ISO-TP" }).count(), 0);
    assert.equal(await page.locator("#sim-entries .sim-group").count(), 2);
    assert.equal(await page.locator("#sim-toolbar").getByRole("button", { name: /send/i }).count(), 0);
    const sendIsoTp = isoTp.getByRole("button", { name: "Send once", exact: true });
    await isoTp.getByLabel("Name", { exact: true }).fill("Transport test");
    await isoTp.getByLabel("Transmit CAN ID (hex)").fill("700");
    await isoTp.getByLabel("Flow Control CAN ID (hex)").fill("708");
    const isoTpFormat = isoTp.getByLabel("Link format");
    const isoTpTxDl = isoTp.getByLabel("TX_DL (bytes)");
    const isoTpBrs = isoTp.getByRole("checkbox", { name: "BRS" });
    assert.equal(await isoTpBrs.isVisible(), true);
    assert.equal(await isoTpBrs.isDisabled(), true);
    assert.equal(await isoTpBrs.isChecked(), false);
    assert.match(await isoTpBrs.locator("..").getAttribute("title"), /CAN FD data bitrate.*nominal bitrate/);
    assert.equal(await isoTpTxDl.isVisible(), true);
    assert.equal(await isoTpTxDl.isDisabled(), true);
    assert.deepEqual(await isoTpTxDl.locator("option").allTextContents(), ["8"]);
    assert.equal(await isoTpTxDl.inputValue(), "8");
    assert.match(await isoTpTxDl.locator("..").getAttribute("title"), /maximum data length.*transmitted CAN frame.*ISO-TP header/);
    await isoTpFormat.selectOption("fd");
    assert.equal(await isoTpTxDl.inputValue(), "64");
    assert.deepEqual(await isoTpTxDl.locator("option").allTextContents(), ["8", "12", "16", "20", "24", "32", "48", "64"]);
    await isoTpTxDl.selectOption("16");
    await isoTpBrs.check();
    await isoTpFormat.selectOption("classical");
    assert.equal(await isoTpTxDl.inputValue(), "8");
    assert.equal(await isoTpBrs.isDisabled(), true);
    assert.equal(await isoTpBrs.isChecked(), false);
    await isoTpFormat.selectOption("fd");
    assert.equal(await isoTpTxDl.inputValue(), "16");
    assert.equal(await isoTpBrs.isEnabled(), true);
    assert.equal(await isoTpBrs.isChecked(), true);
    await page.getByRole("button", { name: "Quick Send", exact: true }).click();
    const quickFilter = page.getByRole("searchbox", { name: "Filter Quick Send entries" });
    const quickIsoTp = page.locator("#quick-send-list .quick-send-row").filter({ hasText: "Transport test" });
    const quickSendIsoTp = quickIsoTp.getByRole("button", { name: /Send once: Transport test, ISO-TP · 0x700/ });
    for (const search of ["Transport test", "0x700", "0x708", "ISO-TP"]) {
        await quickFilter.fill(search);
        assert.equal(await page.locator("#quick-send-list .quick-send-row:visible").count(), 1);
        assert.equal(await quickIsoTp.isVisible(), true);
    }
    const payload = isoTp.getByLabel("Payload (hex)");
    const payloadControl = isoTp.locator(".isotp-payload-control");
    const readPayloadStyle = element => {
        const style = getComputedStyle(element);
        return { background: style.backgroundColor, border: style.borderColor, shadow: style.boxShadow };
    };
    const idlePayloadStyle = await payloadControl.evaluate(readPayloadStyle);
    await payload.focus();
    const focusedPayloadStyle = await payloadControl.evaluate(readPayloadStyle);
    assert.equal(focusedPayloadStyle.border, idlePayloadStyle.border);
    assert.equal(focusedPayloadStyle.shadow, "none");
    assert.notEqual(focusedPayloadStyle.background, idlePayloadStyle.background);
    const payloadSize = isoTp.locator(".isotp-payload-size");
    const payloadLimit = await page.evaluate(() => (65_536).toLocaleString());
    assert.equal(await payloadSize.textContent(), `0 / ${payloadLimit} bytes`);
    const fieldBox = await payloadControl.boundingBox();
    const textBox = await payload.boundingBox();
    const grip = isoTp.getByRole("button", { name: "Resize payload field" });
    const handleBox = await grip.boundingBox();
    assert.ok(fieldBox.x + fieldBox.width - handleBox.x - handleBox.width <= 2);
    assert.ok(fieldBox.y + fieldBox.height - handleBox.y - handleBox.height <= 2);
    await page.mouse.move(handleBox.x + 7, handleBox.y + 7);
    await page.mouse.down();
    await page.mouse.move(handleBox.x - 50, handleBox.y + 39, { steps: 4 });
    await page.mouse.up();
    assert.ok((await payloadControl.boundingBox()).height >= fieldBox.height + 24, "Dragging the field corner resizes the field");
    assert.ok((await payload.boundingBox()).height >= textBox.height + 24, "The textarea grows with the field");
    const countInCorner = await payloadSize.evaluate(counter => {
        const text = counter.previousElementSibling.getBoundingClientRect();
        const field = counter.parentElement.getBoundingClientRect();
        const count = counter.getBoundingClientRect();
        return count.top >= text.bottom && field.bottom - count.bottom <= 2 && field.right - count.right <= 2
            && getComputedStyle(counter).textAlign === "end";
    });
    assert.equal(countInCorner, true, "The byte count sits below the text at the field's bottom right");
    const resizedHeight = (await payloadControl.boundingBox()).height;
    await grip.press("ArrowUp");
    assert.ok((await payloadControl.boundingBox()).height < resizedHeight, "Arrow keys resize the field");
    await grip.press("Enter");
    assert.equal((await payloadControl.boundingBox()).height, fieldBox.height, "Keyboard activation restores the default size");
    await payload.fill("00");
    assert.equal(await payloadSize.textContent(), `1 / ${payloadLimit} bytes`);
    await payload.fill("0x0011, 22\n33");
    assert.equal(await payloadSize.textContent(), `4 / ${payloadLimit} bytes`);
    await payload.fill("A");
    assert.equal(await payloadSize.textContent(), `— / ${payloadLimit} bytes`);
    await sendIsoTp.click();
    await isoTp.getByText("Transfer failed · Payload must contain complete hexadecimal bytes.", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.testUds.calls.some(([cmd]) => cmd === "isotp_send")), false);

    const payloadText = "00 01 02 03 04 05 06 07 08";
    await payload.fill(payloadText);
    assert.equal(await payloadSize.textContent(), `9 / ${payloadLimit} bytes`);
    const idleButton = await sendIsoTp.boundingBox();
    await sendIsoTp.evaluate(button => { button.dataset.originalAction = "true"; });
    await sendIsoTp.click();
    await isoTp.getByText("Waiting for Flow Control…", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.testUds.calls.findLast(([cmd]) => cmd === "isotp_send")[1].request.tx_dl), 16);
    assert.equal(await quickSendIsoTp.isDisabled(), true);
    await quickIsoTp.getByText("Waiting for Flow Control…", { exact: true }).waitFor();
    const cancelIsoTp = isoTp.getByRole("button", { name: "Cancel transfer" });
    assert.equal(await cancelIsoTp.getAttribute("data-original-action"), "true");
    const activeButton = await cancelIsoTp.boundingBox();
    assert.equal(activeButton.x, idleButton.x, "The action stays in the same column");
    assert.equal(activeButton.width, idleButton.width, "Send once and Cancel transfer have the same width");
    await cancelIsoTp.click();
    await quickIsoTp.getByText("Transfer cancelled", { exact: true }).waitFor();
    await page.getByRole("tab", { name: "Trace", exact: true }).click();
    await quickSendIsoTp.click();
    await quickIsoTp.getByText("Waiting for Flow Control…", { exact: true }).waitFor();
    await page.evaluate(() => {
        window.testUds.isotp = { status: "failed", done: true, detail: "Timed out waiting for Flow Control" };
    });
    const failedText = "Transfer failed · Timed out waiting for Flow Control";
    const quickFailure = quickIsoTp.getByText(failedText, { exact: true });
    await quickFailure.waitFor();
    const quickFailureStyle = await quickFailure.evaluate(element => {
        const style = getComputedStyle(element);
        return { color: style.color, border: style.borderInlineStartWidth, background: style.backgroundColor };
    });
    assert.equal(quickFailureStyle.border, "0px");
    assert.equal(quickFailureStyle.background, "rgba(0, 0, 0, 0)");
    assert.equal(await page.locator("#log-entries .log-error").filter({ hasText: failedText }).count(), 0);
    await page.getByRole("tab", { name: "Transmit" }).click();
    const transferStatus = isoTp.locator(".sim-group-header").getByRole("status");
    assert.equal(await transferStatus.textContent(), failedText);
    const colors = await transferStatus.evaluate(element => [
        getComputedStyle(element).color,
        getComputedStyle(element.closest("form").querySelector(".isotp-remove")).color,
    ]);
    assert.equal(colors[0], colors[1], "The header status uses the app's error color");
    assert.equal(quickFailureStyle.color, colors[0], "Quick Send uses the same error color as Transmit");
    await payload.fill(`${payloadText} `);
    assert.equal(await transferStatus.textContent(), failedText, "Editing the payload keeps the previous failure visible");
    await payload.fill(payloadText);
    await quickSendIsoTp.click();
    await quickIsoTp.getByText("Waiting for Flow Control…", { exact: true }).waitFor();
    assert.equal(await transferStatus.textContent(), "Waiting for Flow Control…");
    assert.equal(await transferStatus.getAttribute("data-state"), null);
    await page.evaluate(() => { window.testUds.isotp = { status: "sent", done: true, detail: null }; });
    await quickIsoTp.getByText("Sent", { exact: true }).waitFor();
    await isoTp.getByText("Sent", { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.testUds.calls.findLast(([cmd]) => cmd === "isotp_send")[1].request), {
        channel: 7, tx: { id: 0x700, extended: false }, rx: { id: 0x708, extended: false },
        format: "fd", brs: true, tx_dl: 16, padding: null, timeout_ms: 15000, payload: [0, 1, 2, 3, 4, 5, 6, 7, 8],
    });
    const period = isoTp.getByRole("spinbutton", { name: "Transmission period in milliseconds" });
    const startPeriodic = isoTp.getByRole("button", { name: "Start", exact: true });
    const stopPeriodic = isoTp.getByRole("button", { name: "Stop", exact: true });
    const periodicFooter = page.locator("#sim-tx-status");
    assert.equal(await period.inputValue(), "100");
    await period.fill("5");
    await startPeriodic.click();
    assert.equal(await page.evaluate(() => window.testUds.calls.some(([cmd]) => cmd === "isotp_start_periodic")), false);
    await period.fill("250");
    await startPeriodic.click();
    await stopPeriodic.waitFor();
    await transferStatus.getByText("Waiting for Flow Control…", { exact: true }).waitFor();
    assert.equal(await period.isDisabled(), true);
    assert.equal(await payload.isDisabled(), true);
    assert.equal(await isoTpTxDl.isDisabled(), true);
    assert.equal(await isoTpBrs.isDisabled(), true);
    assert.equal(await quickSendIsoTp.isDisabled(), true);
    assert.match(await periodicFooter.getAttribute("data-tip"), /ISO-TP Transport test @ 250 ms/);
    assert.deepEqual(await page.evaluate(() => {
        const { calls } = window.testUds;
        const start = calls.findLast(([cmd]) => cmd === "isotp_start_periodic")[1];
        const { request } = calls.findLast(([cmd]) => cmd === "isotp_send")[1];
        return { periodMs: start.periodMs, sameRequest: JSON.stringify(start.request) === JSON.stringify(request) };
    }), { periodMs: 250, sameRequest: true });
    await page.evaluate(() => {
        const schedule = window.testUds.periodicIsoTp.get(1);
        schedule.last = { status: "failed", done: true, detail: "Timed out waiting for Flow Control" };
    });
    await transferStatus.getByText(failedText, { exact: true }).waitFor();
    await page.evaluate(() => {
        window.testUds.periodicIsoTp.set(1, { current: null, last: { status: "sent", done: true, detail: null } });
    });
    await transferStatus.getByText("Transmitting", { exact: true }).waitFor();
    await page.getByRole("switch", { name: "Disable vcan0", exact: true }).click();
    await page.getByRole("switch", { name: "Enable vcan0", exact: true }).waitFor({ state: "visible" });
    await isoTp.getByRole("button", { name: "Disarm", exact: true }).waitFor();
    await transferStatus.getByText("Channel disabled. · armed", { exact: true }).waitFor();
    await periodicFooter.waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => window.testUds.periodicIsoTp.size), 0);
    assert.equal(await quickSendIsoTp.isDisabled(), true);
    assert.equal(await page.locator("#btn-app-run").textContent(), "Stop", "Disabling a channel leaves capture running");
    await page.getByRole("switch", { name: "Enable vcan0", exact: true }).click();
    await stopPeriodic.waitFor();
    await periodicFooter.waitFor({ state: "visible" });
    assert.equal(await page.evaluate(() => window.testUds.periodicIsoTp.size), 1, "Enabling resumes the armed ISO-TP schedule");
    assert.deepEqual(await page.evaluate(() => {
        const starts = window.testUds.calls.filter(([cmd]) => cmd === "isotp_start_periodic");
        return starts.at(-1)[1];
    }), await page.evaluate(() => window.testUds.calls.find(([cmd]) => cmd === "isotp_start_periodic")[1]));
    await stopPeriodic.click();
    await startPeriodic.waitFor();
    await periodicFooter.waitFor({ state: "hidden" });
    assert.equal(await period.isEnabled(), true);
    assert.equal(await page.evaluate(() => window.testUds.periodicIsoTp.size), 0);

    await page.evaluate(() => { window.testUds.holdPeriodicStart = true; });
    await startPeriodic.click();
    await page.waitForFunction(() => typeof window.testUds.releasePeriodicStart === "function");
    await page.getByRole("switch", { name: "Disable vcan0", exact: true }).click();
    await page.evaluate(() => window.testUds.releasePeriodicStart());
    await isoTp.getByRole("button", { name: "Disarm", exact: true }).waitFor();
    await periodicFooter.waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => window.testUds.periodicIsoTp.size), 0, "Disable drains a pending ISO-TP registration");
    await isoTp.getByRole("button", { name: "Disarm", exact: true }).click();
    await page.locator(".ch-name").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Enable channel", exact: true }).click();
    await page.waitForFunction(() => !document.querySelector(".btn-toggle-ch").matches(':disabled, [aria-disabled="true"]'));
    assert.equal(await page.evaluate(() => window.testUds.periodicIsoTp.size), 0, "A disarmed schedule stays stopped on enable");

    await page.evaluate(() => { window.testUds.holdPeriodicResult = true; });
    await startPeriodic.click();
    await stopPeriodic.waitFor();
    await page.waitForFunction(() => window.testUds.releasePeriodicResult);
    await page.locator("#btn-app-run").click();
    await page.locator("#btn-app-run").getByText("Start", { exact: true }).waitFor();
    assert.equal(await startPeriodic.isVisible(), true, "Stop clears the schedule even while its status poll is in flight");
    assert.equal(await periodicFooter.isVisible(), false);
    await page.evaluate(() => window.testUds.releasePeriodicResult());
    await page.locator("#btn-app-run").click();
    await page.locator("#btn-app-run").getByText("Stop", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.testUds.periodicIsoTp.size), 0, "Restarting capture leaves ISO-TP schedules stopped");

    await page.evaluate(() => { window.testUds.holdPeriodicStart = true; });
    await startPeriodic.click();
    await page.waitForFunction(() => window.testUds.releasePeriodicStart && !window.testUds.holdPeriodicStart);
    const delayedSchedule = await page.evaluate(() => window.testUds.nextSchedule - 1);
    await page.locator("#btn-app-run").click();
    await page.locator("#btn-app-run").getByText("Start", { exact: true }).waitFor();
    await page.locator("#btn-app-run").click();
    await page.locator("#btn-app-run").getByText("Stop", { exact: true }).waitFor();
    await page.evaluate(() => window.testUds.releasePeriodicStart());
    await page.waitForFunction(() => !document.querySelector(".isotp-periodic").disabled);
    assert.deepEqual(await page.evaluate(id => window.testUds.calls.filter(([command, args]) =>
        ["isotp_periodic_result", "isotp_stop_periodic"].includes(command) && args.id === id), delayedSchedule),
    [["isotp_stop_periodic", { id: delayedSchedule }]], "A late registration is discarded before polling it");

    await startPeriodic.click();
    await stopPeriodic.waitFor();
    await page.getByRole("switch", { name: "Disable vcan0", exact: true }).click();
    await isoTp.getByRole("button", { name: "Disarm", exact: true }).waitFor();
    await page.locator("#btn-app-run").click();
    await page.locator("#btn-app-run").getByText("Start", { exact: true }).waitFor();
    await page.getByRole("switch", { name: "Enable vcan0", exact: true }).click();
    await page.locator("#btn-app-run").click();
    await page.locator("#btn-app-run").getByText("Stop", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.testUds.periodicIsoTp.size), 0, "Stopping capture also disarms suspended schedules");

    await page.waitForFunction(text => {
        const project = JSON.parse(sessionStorage.getItem("test-project"));
        const entry = project.simulate_isotp_frames?.[0];
        return entry?.payload === text && entry.tx_dl === 16 && !project.uds?.targets.length;
    }, payloadText);
    await isoTp.press("Shift+F10");
    await page.getByRole("menuitem", { name: "Duplicate" }).click();
    assert.equal(await entries.count(), 2);
    assert.equal(await entries.last().getByLabel("Name", { exact: true }).inputValue(), "Transport test (copy)");
    await entries.last().getByLabel("Payload (hex)").fill("F0");
    assert.equal(await payload.inputValue(), payloadText);
    assert.equal(await period.inputValue(), "250");
    assert.equal(await startPeriodic.isVisible(), true);
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem("test-project")).simulate_isotp_frames?.[1]?.payload === "F0");

    await page.reload();
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    await page.getByRole("tab", { name: "Transmit" }).click();
    await entries.last().waitFor();
    assert.equal(await entries.count(), 2);
    const quickCopy = page.locator("#quick-send-list .quick-send-row").filter({ hasText: "Transport test (copy)" });
    assert.equal(await quickCopy.count(), 1);
    assert.equal(await payload.inputValue(), payloadText);
    assert.equal(await isoTp.getByLabel("Transmit CAN ID (hex)").inputValue(), "700");
    assert.equal(await isoTpTxDl.inputValue(), "16");
    assert.equal(await isoTpBrs.isChecked(), true);
    assert.equal(await entries.last().getByLabel("TX_DL (bytes)").inputValue(), "16");
    assert.equal(await entries.last().getByLabel("Payload (hex)").inputValue(), "F0");
    assert.equal(await payloadSize.textContent(), `9 / ${payloadLimit} bytes`);
    assert.equal(await entries.last().locator(".isotp-payload-size").textContent(), `1 / ${payloadLimit} bytes`);
    await entries.last().getByRole("button", { name: "Remove ISO-TP frame" }).click();
    assert.equal(await entries.count(), 1);
    assert.equal(await quickCopy.count(), 0);
    await page.getByRole("switch", { name: "Disable vcan0", exact: true }).click();
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem("test-project")).channels[0].enabled === false);
    await page.reload();
    await page.getByRole("switch", { name: "Enable vcan0", exact: true }).waitFor();
    assert.equal(await page.getByRole("switch").getAttribute("aria-checked"), "false");
    assert.equal(await page.locator("#btn-app-run").textContent(), "Start", "Reopening a disabled project does not start capture");
    assert.equal(await page.locator("#channel-list .ch-status").textContent(), "Disabled");
    await page.locator("#btn-remove-channel").click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(await page.locator(".channel-item").count(), 1);
    await page.locator(".ch-name").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Enable channel", exact: true }).click();
    await page.locator("#btn-app-run").click();
    await page.locator("#btn-app-run").getByText("Stop", { exact: true }).waitFor();
    await page.locator("#btn-remove-channel").click();
    await page.getByRole("dialog").getByRole("button", { name: "Stop & remove channel", exact: true }).waitFor();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(await page.locator("#btn-app-run").textContent(), "Stop");
    await page.locator("#btn-app-run").click();
    await page.locator("#btn-app-run").getByText("Start", { exact: true }).waitFor();
    await page.locator("#btn-remove-channel").click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove channel", exact: true }).click();
    await page.locator(".channel-item").waitFor({ state: "detached" });
    assert.equal(await page.locator("#btn-remove-channel").isDisabled(), true);

    await page.evaluate(() => {
        sessionStorage.setItem("test-hold-uds-startup", "true");
        sessionStorage.setItem("test-project", JSON.stringify({
            channels: [{ name: "vcan0", backend: "socketcan" }],
            plot_panes: [],
            simulate_raw_frames: [{
                channel: "socketcan:vcan0", can_id: 0x123, is_extended: false,
                dlc: 1, data: [0], period_ms: 100, running: true,
            }],
            uds: {
                targets: [{ name: "Saved ECU", channel: "socketcan:vcan0", format: "classical",
                    request: { id: 0x7e0, extended: false }, response: { id: 0x7e8, extended: false } }],
                selected: 0, service: "did", did: "F190", mask: "FF", templates: [],
                custom: { sid: "", subfunction: "", dids: "", data: "", payload: "", reply: "standard", prefix: "" },
            },
        }));
    });
    await page.reload();
    await page.waitForFunction(() => window.testUds.finishStartupCapture);
    await page.getByRole("tab", { name: "Diagnostics" }).click();
    await page.getByTitle("Waiting for traffic on these IDs").waitFor();
    assert.equal(await sendRead.isDisabled(), true, "Requests wait until automatic capture has started");
    await page.evaluate(() => window.testUds.finishStartupCapture());
    await page.waitForFunction(() => window.testUds.finishStartupRestoration);
    await page.waitForFunction(() => !document.getElementById("uds-send").disabled, undefined, { timeout: 5000 });
    assert.equal(await page.evaluate(() => window.testUds.captureCount), 1);
    await sendRead.click();
    await page.getByText("Reply 62 F1 90 42", { exact: true }).waitFor();
    await page.evaluate(() => window.testUds.finishStartupRestoration());
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await page.getByRole("button", { name: "Start", exact: true }).waitFor();
    assert.equal(await sendRead.isDisabled(), true);

    await page.reload();
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    const snapshotsBeforeOpen = await page.evaluate(() => {
        window.testUds.live = false;
        return window.testUds.calls.filter(([command]) => command === "uds_snapshot").length;
    });
    await page.getByRole("tab", { name: "Diagnostics" }).click();
    await page.waitForFunction(count => window.testUds.calls.filter(([command]) => command === "uds_snapshot").length > count,
        snapshotsBeforeOpen);
    await page.getByText("Waiting for a compatible CAN link on this channel.").waitFor();
    assert.equal(await sendRead.isDisabled(), true);
    // The link becomes ready after the first snapshot, with no new UI or IPC event.
    await page.evaluate(() => { window.testUds.live = true; });
    await page.waitForFunction(() => !document.getElementById("uds-send").disabled, undefined, { timeout: 5000 });
    assert.equal(await page.evaluate(() => window.testUds.captureCount), 1);
    await sendRead.click();
    await page.getByText("Reply 62 F1 90 42", { exact: true }).waitFor();

    assert.deepEqual(errors, []);
    console.log("UDS monitoring, CAN FD requests, standalone ISO-TP transmission, and session restore passed with mocked Tauri IPC");
} finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
}
