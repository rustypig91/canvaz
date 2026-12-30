import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

// Run with node tests/trace.browser.mjs after npm run build and Playwright's Chromium install.
const server = createServer(async (req, res) => {
    try {
        const path = new URL(req.url, "http://localhost").pathname.slice(1) || "index.html";
        const body = await readFile(new URL(`../dist/${path}`, import.meta.url));
        res.setHeader("Content-Type", path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "text/html");
        res.end(body);
    } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
let browser;
try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
        const callbacks = new Map(), listeners = new Map();
        const demo = new URLSearchParams(location.search).has("demo");
        const virtual = new URLSearchParams(location.search).has("virtual");
        if (demo) {
            const fillText = CanvasRenderingContext2D.prototype.fillText;
            CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
                if (this.canvas.matches(".te-plot canvas")) (this.canvas.drawnLabels ??= []).push(text);
                return fillText.call(this, text, ...args);
            };
        }
        const nodes = ["Virtual CAN 1A", "Virtual CAN 1B"].map(name => ({
            name, backend: "virtual", capabilities: { fd: true, external_timing: false },
        }));
        window.testNodes = nodes;
        window.disconnect = handle => callbacks.get(listeners.get("channel-error"))({
            payload: { channel_handle: handle, error: "Adapter unplugged", fatal: true },
        });
        const canId = sequence => 0x120 + sequence % 2;
        const signal = { name: "Speed", start_bit: 0, length: 16, little_endian: true, signed: false,
            factor: 1, offset: 0, min: 0, max: 65535, unit: "km/h", enum_values: [] };
        const dbc = { revision: 1, nodes: ["ECU"], messages: {
            288: { id: 288, key: 288, name: "Status", transmitter: "ECU", dlc: 8, signals: [signal] },
        } };
        const inspect = location.search === "?inspect";
        const mux = location.search === "?mux";
        if (mux) {
            const field = { ...signal, message_id: 288, message_name: "Status", length: 8, max: 255, unit: "" };
            const mode = { switch: 3, ranges: [[1, 3], [7, 7]] };
            dbc.messages[288].signals = [
                { ...field, name: "Reading", start_bit: 16, mux: [mode, { switch: 2, ranges: [[2, 3]] }] },
                { ...field, name: "Check", start_bit: 16, mux: [{ switch: 3, ranges: [[0, 0], [4, 6], [8, 15]] }] },
                { ...field, name: "Page", start_bit: 8, multiplexor: true, mux: [mode] },
                { ...field, name: "Mode", length: 4, factor: 2, offset: 10, min: 10, max: 40, multiplexor: true },
            ];
        }
        if (inspect) {
            dbc.path = "/mock/bench.dbc";
            dbc.metadata = {
                version: "2.0", comments: ["Bench <network>"], node_comments: { ECU: "Drive controller" },
                definitions: [
                    { scope: "BU_", name: "NodeRole", kind: "STRING", choices: [] },
                    { scope: "BO_", name: "MessageClass", kind: "ENUM", choices: ["Command", "Status"] },
                    { scope: "SG_", name: "Precision", kind: "INT", choices: [], range: ["0", "6"] },
                ],
                defaults: { MessageClass: "Command", Precision: "1" },
                assignments: { "BO_ 288": { MessageClass: "1" }, "SG_ 288 Speed": { Precision: "0" } },
                tables: [["States", [["2", "Idle"], ["5", "Fast"]]]],
                groups: [[288, "Motion", ["Speed", "Mode"]]], variables: [],
                source: 'VERSION "2.0"\r\nBO_ 288 Status: 64 ECU\r\n SG_ Speed : 0|16@1+ (1,0) [0|65535] "km/h" Dash\r\n'
                    + 'CM_ SG_ 288 Speed "Speed < limit;\nBO_ 289 fake: 1 ECU";\n'
                    + 'BA_DEF_ BO_ "MessageClass" ENUM "Command","Status";\nBA_DEF_DEF_ "MessageClass" "Command";\n'
                    + 'BA_ "MessageClass" BO_ 288 1;\nBA_ "Precision" SG_ 288 Speed 0;\n'
                    + 'BO_ 289 LongPayload: 67 ECU\n SG_ Speed : 0|8@1+ (1,0) [0|255] "" ECU\n'
                    + '// metadata test padding\n'.repeat(3000) + 'CM_ "End of database";\n',
            };
            window.originalSource = dbc.metadata.source;
            Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { window.copied = text; } } });
            window.sourceObservers = new WeakMap();
            const NativeObserver = window.IntersectionObserver;
            window.IntersectionObserver = class extends NativeObserver {
                constructor(callback, options) {
                    super(callback, options);
                    if (options?.root?.matches(".di-code pre")) window.sourceObservers.set(options.root, this);
                }
                disconnect() {
                    this.disconnected = true;
                    super.disconnect();
                }
            };
            Object.assign(signal, { message_id: 288, message_name: "Status", receivers: ["Dash"], comment: "Speed < limit",
                enum_values: [{ value: 2, description: "Idle" }, { value: 5, description: "Fast" }] });
            Object.assign(dbc.messages[288], { dlc: 64, frame_format: "fd", additional_transmitters: ["Backup"] });
            dbc.nodes.push("Backup");
            dbc.messages[290] = { id: 290, key: 290, name: "Counters", transmitter: "ECU", dlc: 8, signals: [
                { ...signal, name: "Count64", message_id: 290, length: 64 },
                { ...signal, name: "Signed64", message_id: 290, length: 64, start_bit: 7, little_endian: false, signed: true,
                    enum_values: ["72057594037928064", "72057594037928065"].map((exact_value, i) =>
                        ({ value: Number(exact_value), exact_value, description: i ? "Next" : "Match" })) },
                { ...signal, name: "Float", message_id: 290, length: 32, float_bits: 32, offset: 10,
                    enum_values: [{ value: 0, description: "Zero" }] },
            ] };
            dbc.messages[291] = { id: 291, key: 291, name: "Transport", transmitter: "ECU", dlc: 1680,
                signals: [{ ...signal, message_id: 291, name: "LastBit", start_bit: 13432, length: 1 }] };
            dbc.messages[289] = { id: 289, key: 289, name: "LongPayload", transmitter: "ECU", dlc: 67,
                signals: [{ ...signal, message_id: 289, message_name: "LongPayload", name: "Tail", start_bit: 512, length: 8 }] };
            dbc.messages[288].signals.push(
                { ...signal, name: "Mode", unit: "", start_bit: 16, length: 4, multiplexor: true },
                { ...signal, name: "Temp", unit: "°C", start_bit: 35, length: 8, little_endian: false, mux: [{ switch: 1, ranges: [[0, 0]] }] },
                { ...signal, name: "Load", start_bit: 35, length: 8, little_endian: false, mux: [{ switch: 1, ranges: [[1, 1]] }] },
                { ...signal, name: "Counter", start_bit: 504, length: 8 },
                { ...signal, name: "Flag", start_bit: 504, length: 1 },
            );
        }
        let sequence = 0;
        let captureId = 0;
        let history = [];
        window.expireThrough = end => { history = history.filter(frame => frame.sequence > end); };
        window.transmissions = [];
        window.responseArms = [];
        window.responses = [];
        window.messageEncodes = [];
        window.backendResets = 0;
        window.traceHistoryLoads = 0;
        window.webviewZooms = {};
        const detachedWindows = new Map();
        const open = window.open.bind(window);
        window.open = (url, ...args) => {
            const popup = open(url, ...args);
            if (popup && url?.startsWith("about:blank#canvaz-tab-")) {
                const label = url.replace("about:blank#canvaz-tab-", "detached-tab-");
                detachedWindows.set(label, popup);
                delete window.webviewZooms[label];
            }
            return popup;
        };
        const start = demo ? 1_700_000_000_000 : Date.now() - 15000;
        window.addCounter = (low, invalidFloat = false) => {
            // Like the live event, the raw i64 has been converted to a JS number.
            const data = [low, 0, 0, 0, 0, 0, 0, 128];
            if (invalidFloat) data.splice(0, 4, 0, 0, 192, 127); // IEEE 754 NaN
            const view = new DataView(Uint8Array.from(data).buffer);
            const signed = Number(view.getBigInt64(0));
            callbacks.get(listeners.get("can-frame-batch"))({ payload: [{
                sequence: ++sequence, channel_handle: 1, can_id: 290, dbc_message_id: 290, dbc_revision: 1,
                is_extended: false, format: "classical", dlc: 8, timestamp_ms: start + sequence, data,
                signals: [Number(view.getBigUint64(0, true)), Number(view.getBigInt64(0, true)), signed, signed,
                    invalidFloat ? null : view.getFloat32(0, true) + 10, 0],
            }] });
        };
        const historyFrame = frame => ({
            ...frame, signals: (dbc.messages[frame.can_id]?.signals ?? []).flatMap(({ name }, i) =>
                frame.signals[2 * i + 1] == null ? [] : [{ name, value: frame.signals[2 * i], raw: frame.signals[2 * i + 1] }]),
        });
        window.addFrames = (count, { id: forcedCanId, value: forcedValue, direction = "rx", timestampOffset = 0, subMsUs, cycleMs = 2, signals } = {}) => {
            const batch = Array.from({ length: count }, () => {
                sequence++;
                const id = forcedCanId ?? canId(sequence);
                const value = forcedValue ?? sequence % 256;
                return { sequence, channel_handle: 1, can_id: id, dbc_message_id: id === 288 ? id : null,
                    dbc_revision: inspect || mux ? 1 : undefined,
                    message_name: id === 288 ? "Status" : null, is_extended: false, format: "classical", dlc: 8,
                    timestamp_ms: start + sequence + timestampOffset, timestamp_sub_ms_us: subMsUs,
                    data: [value & 0xff, value >> 8, 2, 3, 4, 5, 6, 7],
                    cycle_time_ms: cycleMs, direction, signals: signals ?? (id === 288 ? [value, value] : []) };
            });
            history = history.concat(batch).slice(-10000);
            callbacks.get(listeners.get("can-frame-batch"))?.({ event: "can-frame-batch", payload: batch });
            return sequence;
        };
        window.__TAURI_INTERNALS__ = {
            metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
            transformCallback(callback) { const id = callbacks.size + 1; callbacks.set(id, callback); return id; },
            async invoke(command, args) {
                if (virtual) {
                    if (window.dbcFormat) dbc.messages[288].frame_format = window.dbcFormat;
                    if (command === "plugin:dialog|open") return window.browsePath ?? "/mock/bench.canvaz";
                    if (command === "parse_dbc") return {...dbc, revision: window.openRevision ?? dbc.revision};
                    if (command === "plugin:dialog|save") return window.savePath;
                    if (command === "file_exists") return sessionStorage.getItem(args.path) !== null;
                    if (command === "load_project") {
                        const content = sessionStorage.getItem(args.path);
                        if (content === null) throw new Error("Missing project");
                        if (window.delayProjectLoad === args.path) {
                            await new Promise(resolve => { window.finishProjectLoad = resolve; });
                        }
                        return JSON.parse(content);
                    }
                    if (command === "list_can_interfaces") return nodes;
                    if (command === "create_channel") {
                        const index = nodes.findIndex(node => node.name === args.channelName && node.backend === args.backendName);
                        if (index < 0) throw new Error("Unexpected virtual channel");
                        return { ...nodes[index], available: true, handle: index + 1 };
                    }
                    if (command === "reload_backends") return {
                        remapped: nodes.map((node, i) => ({ ...node, old_handle: i + 1, new_handle: i + 1, available: true })),
                        first_frame_sequence: 1,
                    };
                    if (command === "open_channel") {
                        (window.virtualOpens ??= []).push(args);
                        if (args.channelHandle === 1 && window.failLocal) throw new Error("Adapter unavailable");
                        if (args.channelHandle === 2 && window.deferRemote) {
                            await new Promise(resolve => { window.connectRemote = resolve; });
                        }
                        return args.dbcPath ? {...dbc, revision: window.openRevision ?? dbc.revision} : null;
                    }
                }
                switch (command) {
                    case "list_can_interfaces": return [{ backend: "socketcan", name: "vcan0", capabilities: { fd: true, external_timing: true } }];
                    case "plugin:event|listen": listeners.set(args.event, args.handler); return args.handler;
                    case "plugin:window|get_all_windows": return ["main", ...[...detachedWindows.keys()].filter(label => !detachedWindows.get(label).closed)];
                    case "plugin:window|destroy": detachedWindows.get(args.label)?.close(); return null;
                    case "plugin:webview|set_webview_zoom": window.webviewZooms[args.label] = args.value; return null;
                    case "reset_backend": window.backendResets++; window.responses = []; return null;
                    case "get_version": return "dev";
                    case "update_channel": return demo ? "demo" : "github";
                    case "demo_scene": {
                        if (!demo) return null;
                        const engine = { ...dbc.messages[288], id: 256, key: 256, name: "Engine",
                            signals: ["EngineRPM", "ThrottlePercent"].map(name => ({ ...signal, name })) };
                        dbc.messages = { 256: engine };
                        history = [{ sequence: 1, channel_handle: 1, can_id: 256, dbc_message_id: 256,
                            message_name: "Engine", is_extended: false, format: "classical", dlc: 2,
                            timestamp_ms: start, data: [50, 20], direction: "rx", signals: [50, 50, 20, 20] }];
                        return { dbc: { ...dbc, path: "powertrain.dbc" }, start_ms: start, duration_ms: 30000 };
                    }
                    case "demo_ready": window.demoReady = true; return null;
                    case "get_app_data_dir": return "/mock";
                    case "read_text_file": {
                        const content = sessionStorage.getItem(args.path);
                        if (content !== null) return content;
                        throw new Error("No saved data");
                    }
                    case "write_text_file":
                        if (window.readOnlyPreferences && args.path === "/mock/preferences.json") throw new Error("Permission denied");
                        sessionStorage.setItem(args.path, args.content);
                        return null;
                    case "save_project": sessionStorage.setItem(args.path, JSON.stringify(args.project)); return null;
                    case "load_project": return JSON.parse(sessionStorage.getItem(args.path)) ??
                        { channels: [{ name: "vcan0", backend: "socketcan", dbc_path: "mock.dbc" }],
                            plot_panes: [], trace_filters: { max_rows: 10000 } };
                    case "encode_message": {
                        window.messageEncodes.push(args);
                        if (window.failEncode) throw new Error("DBC no longer available");
                        const speed = args.cmd.signal_values.Speed;
                        return { can_id: args.cmd.message_id, is_extended: false, format: "classical",
                            brs: false, data: [speed & 0xFF, speed >> 8, 0, 0, 0, 0, 0, 0] };
                    }
                    case "send_message": case "send_frame": case "add_periodic_message": case "add_periodic_frame":
                        window.transmissions.push([command, args.cmd]);
                        if (window.deferSend) {
                            window.deferSend = false;
                            await new Promise(resolve => { window.finishSend = resolve; });
                        }
                        if (window.failSend) throw new Error("Adapter rejected the frame because the transmit queue is full. Wait for the queue to drain before trying again.");
                        return command.startsWith("add_periodic") ? 42 : null;
                    case "create_channel": return { handle: 1, backend: "socketcan", available: true };
                    case "reload_backends": return { remapped: [{ old_handle: 1, new_handle: 1, backend: "socketcan", available: true }],
                        first_frame_sequence: args.startCapture ? sequence + 1 : null };
                    case "finish_capture_start": return { started_ms: start, capture_id: ++captureId };
                    case "arm_response":
                        if (window.rejectResponse) throw new Error("This reply matches its own request.");
                        window.responseArms.push(args.cmd);
                        window.responses = [{ id: args.cmd.rule.id, armed: true, reason: "", matched: 0,
                            accepted: 0, pending: 0, throttled: 0, failed: 0, events: [] }];
                        if (window.deferArmReply) await new Promise(resolve => { window.finishArm = resolve; });
                        return;
                    case "response_snapshot": return structuredClone(window.responses);
                    case "stop_capture_protocols": {
                        const armed = window.responses.filter(s => s.armed).map(s => s.id);
                        for (const s of window.responses) {
                            s.armed = false;
                            s.pending = 0;
                            for (const event of s.events) if (event.result === "Pending") event.result = "Cancelled";
                        }
                        return armed;
                    }
                    case "disable_response_channel": case "disarm_response":
                        for (const s of window.responses) if (!args?.id || args.id === s.id) s.armed = false;
                        return;
                    case "parse_dbc": case "open_channel": return dbc;
                    case "clear_trace_timing": {
                        if (args.captureId !== captureId) return 0;
                        const boundary = sequence;
                        window.timingRows = [];
                        if (window.holdTraceClear) {
                            window.holdTraceClear = false;
                            await new Promise(resolve => { window.releaseTraceClear = resolve; });
                        }
                        return boundary;
                    }
                    case "trace_timing":
                        return { rows: structuredClone(window.timingRows ?? []), limited: false };
                    case "uds_trace_frames":
                        return history.filter(frame => args.sequences.includes(frame.sequence));
                    case "get_frames":
                        window.traceHistoryLoads++;
                        return history.slice(-args.limit).map(historyFrame);
                    case "trace_history_page": {
                        const { first_sequence, before_sequence, limit, filter } = args.query;
                        const candidates = history.filter(frame => frame.sequence >= first_sequence
                            && (before_sequence == null || frame.sequence < before_sequence)).reverse();
                        const frames = [];
                        let scanned = 0;
                        while (scanned < Math.min(candidates.length, 64) && frames.length < limit) {
                            const frame = candidates[scanned++];
                            const [id, mask] = filter.can_id_mask ?? [0, 0];
                            if ((!filter.can_ids || filter.can_ids.includes(frame.can_id)) && (frame.can_id & mask) === (id & mask)) {
                                frames.push(historyFrame(frame));
                            }
                        }
                        if (window.holdMatchingHistory && filter.can_ids?.includes(288)) {
                            window.holdMatchingHistory = false;
                            await new Promise(resolve => { window.releaseMatchingHistory = resolve; });
                        }
                        return {
                            frames, latest_sequence: candidates[0]?.sequence ?? null,
                            next_before_sequence: scanned < candidates.length ? candidates[scanned - 1].sequence : null,
                        };
                    }
                    case "get_signal_history": return demo ? [{ sequence: 1, timestamp_ms: start, value: 50 }] : [];
                    case "get_logs": return [];
                    case "get_bus_stats": return structuredClone(window.busRows ?? []);
                    case "uds_snapshot": return { targets: [], history: [], history_pairings: [], reads: [], settled_read_ids: [] };
                    default: return null;
                }
            },
        };
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/?virtual`);
    await checkRecentProjects(page);
    await page.evaluate(() => sessionStorage.clear());
    await page.goto(`http://127.0.0.1:${server.address().port}/?mux`);
    await page.waitForSelector("#btn-app-run.running");
    await page.locator("#view-simulate").click();
    await page.locator('#dbc-tree [data-message-id="288"] > summary').dblclick();
    const rawInput = name => page.locator(`#sim-entries [aria-label="${name}: Raw signal value"]`);
    const setRaw = async (name, value) => {
        await rawInput(name).fill(String(value));
        await rawInput(name).blur();
    };
    await setRaw("Mode", 1);
    await setRaw("Page", 2);
    await setRaw("Reading", 42);
    for (const mode of [0, 1, 3, 4, 8, 7]) {
        await setRaw("Mode", mode);
        const selected = [1, 3, 7].includes(mode);
        assert.equal(await rawInput("Page").isVisible(), selected);
        assert.equal(await rawInput("Reading").isVisible(), selected);
        assert.equal(await rawInput("Check").isVisible(), !selected);
    }
    await setRaw("Page", 4);
    assert.equal(await rawInput("Reading").isVisible(), false);
    await setRaw("Page", 2);
    const modeGenerator = page.getByLabel("Mode: Signal generator");
    assert.ok(await modeGenerator.locator('option[value="xor8"]').isDisabled());
    await modeGenerator.selectOption("counter");
    assert.equal(await rawInput("Check").isVisible(), true, "generated switches keep possible branches editable");
    await modeGenerator.selectOption("");
    assert.equal(await rawInput("Check").isVisible(), false);
    await page.locator("#sim-entries .sim-send-once").click();
    await page.waitForFunction(() => window.transmissions.length);
    assert.deepEqual(await page.evaluate(() => window.transmissions[0][1].signal_values),
        { Mode: 24, Page: 2, Reading: 42, Check: 0 });
    await page.locator("#view-trace").click();
    await page.evaluate(() => window.addFrames(1, { id: 288, signals: [42, 42, null, null, 2, 2, 24, 7] }));
    await page.locator("#trace-tbody .trace-disclosure").click();
    const reading = page.locator('#trace-tbody [data-sig="Reading"]');
    assert.equal(Number(await reading.locator(".te-val").textContent()), 42);
    await reading.locator(".dbc-inspect").click();
    assert.match(await page.locator(".di-definition").innerText(), /Mode = 1–3, 7 and Page = 2–3/);
    await page.getByLabel("Mode multiplexer group").selectOption("4");
    assert.equal(await page.getByLabel("Page multiplexer group").isVisible(), false);
    assert.equal(await page.locator(".di-legend").getByText("Reading").count(), 0);
    await page.getByRole("button", { name: "Close DBC Inspector" }).click();
    await page.locator("#btn-pause-view").click();
    await page.evaluate(() => window.addFrames(1, { id: 288, signals: [null, null, 77, 77, null, null, 18, 4] }));
    assert.equal(await reading.isVisible(), true);
    await page.locator("#btn-pause-view").click();
    assert.equal(await reading.isVisible(), false);
    const check = page.locator('#trace-tbody [data-sig="Check"] .te-val');
    assert.equal(Number(await check.innerText()), 77);
    for (const action of ["Disable", "Enable"]) {
        await page.getByRole("switch", { name: action + " vcan0" }).click();
        await page.waitForFunction(() => document.querySelector(".btn-toggle-ch").getAttribute("aria-disabled") === "false");
        assert.equal(Number(await check.innerText()), 77);
    }
    await page.evaluate(() => window.addFrames(1, { id: 288, signals: [0, 0, null, null, 2, 2, 12, 1] }));
    await page.locator("#btn-app-run").click();
    await page.waitForSelector("#btn-app-run:not(.running)");
    assert.equal(await reading.isVisible(), true);
    assert.equal(Number(await reading.locator(".te-val").innerText()), 0);
    await page.locator("#btn-trace-all").click();
    await page.locator('#trace-tbody [data-sequence="1"]').waitFor();
    await page.locator("#btn-trace-expand-all").click();
    await page.locator('#trace-tbody [data-sig="Check"]:visible').waitFor();
    assert.equal(await page.locator('#trace-tbody [data-sig="Reading"]:visible').count(), 2);
    await page.evaluate(() => sessionStorage.clear());
    await page.goto(`http://127.0.0.1:${server.address().port}/?inspect`);
    await page.waitForSelector("#btn-app-run.running");
    const inspector = page.locator("#dbc-inspector");
    const inspectorTab = page.getByRole("tab", { name: "DBC Inspector" });
    const closeInspector = page.getByRole("button", { name: "Close DBC Inspector" });
    assert.equal(await inspectorTab.count(), 0);
    const databaseButton = page.getByRole("button", { name: "Inspect database" });
    await databaseButton.click();
    const overview = inspector.locator(".di-overview");
    assert.match(await overview.innerText(), /bench\.dbc/);
    assert.match(await overview.innerText(), /Bench <network>/);
    assert.equal(await overview.getByText("Environment variables").count(), 0);
    const expandAll = inspector.getByRole("button", { name: "Expand all", exact: true });
    const collapseAll = inspector.getByRole("button", { name: "Collapse all", exact: true });
    await overview.locator("dl + .di-section-bar + details").waitFor();
    const definitions = overview.locator("details").filter({ has: page.getByText("Attribute definitions") }).first();
    const definitionsHeader = definitions.locator(":scope > summary");
    await definitionsHeader.click();
    const initialHeight = await definitions.evaluate(el => el.offsetHeight);
    await expandAll.press("Enter");
    await collapseAll.waitFor();
    assert.equal(await overview.locator("details:not([open])").count(), 0);
    const node = overview.locator("details details").filter({ hasText: "Drive controller" });
    await node.getByText("NodeRole").waitFor();
    const backup = overview.locator("details details").filter({ has: page.getByText("Backup", { exact: true }) });
    assert.match(await backup.innerText(), /Transmits\s+Status/);
    await overview.getByText("Idle").waitFor();
    await collapseAll.click();
    assert.equal(await overview.locator("details[open]").count(), 0);
    await definitionsHeader.click();
    assert.equal(await definitions.evaluate(el => el.offsetHeight), initialHeight);
    const oldSourceObserver = await overview.locator(":scope > .di-code pre").evaluateHandle(el => window.sourceObservers.get(el));
    await databaseButton.click();
    assert.equal(await oldSourceObserver.evaluate(observer => observer.disconnected), true,
        "reopening the overview releases the old source highlighter");
    await oldSourceObserver.dispose();
    await overview.locator("summary").filter({ hasText: "Network nodes" }).click();
    await overview.locator("summary").filter({ hasText: "ECU" }).click();
    await overview.getByText("Drive controller").waitFor();
    await overview.locator("summary").filter({ hasText: "Value tables" }).click();
    await overview.locator("summary").filter({ hasText: "States" }).click();
    await overview.getByText("Idle").waitFor();
    await overview.locator(":scope > .di-code > summary").click();
    await overview.getByRole("button", { name: "Copy source" }).click();
    assert.ok(await page.evaluate(() => window.copied === window.originalSource));
    await overview.locator("pre .di-keyword").first().waitFor();
    await page.keyboard.press("Tab");
    assert.ok(await overview.locator("pre").evaluate(el => el === document.activeElement));
    await page.keyboard.press("PageDown");
    await page.waitForFunction(() => document.querySelector(".di-overview pre").scrollTop > 0, null, { timeout: 2000 });
    await overview.locator("pre").evaluate(el => { el.scrollTop = el.scrollHeight; });
    await overview.locator("pre .di-string").filter({ hasText: "End of database" }).waitFor();
    assert.ok(await overview.locator("pre").evaluate(el => el.textContent === window.originalSource));
    const statusGroups = page.locator('.msg-group[data-message-id="288"]');
    assert.equal(await statusGroups.count(), 2, "each transmitter lists the shared message");
    const statusGroup = statusGroups.last();
    await page.getByRole("button", { name: "Inspect LongPayload" }).click();
    assert.equal(await inspectorTab.getAttribute("aria-selected"), "true");
    const bytePage = inspector.locator(".di-page");
    assert.deepEqual(await bytePage.locator("option").allTextContents(), ["Bytes 0–63", "Bytes 64–66"]);
    await inspector.locator(".di-selection").selectOption({ label: "Tail" });
    assert.equal(await bytePage.inputValue(), "64");
    assert.equal(await inspector.locator(".di-grid > *").count(), 4 * 9);
    await bytePage.selectOption("0");
    assert.equal(await inspector.locator(".di-grid button").count(), 0);
    await page.locator("#view-trace").click();
    await statusGroup.locator("summary .dbc-inspect").click();
    assert.equal(await inspectorTab.count(), 1);
    assert.equal(await inspectorTab.getAttribute("aria-selected"), "true");
    assert.match(await inspector.innerText(), /CAN FD/);
    assert.match(await inspector.innerText(), /ECU, Backup/);
    const extra = inspector.locator(".di-extra");
    await extra.locator(".di-section-bar + details").waitFor();
    await extra.locator("summary").filter({ hasText: "Attributes" }).click();
    await extra.locator("summary").filter({ hasText: "MessageClass" }).click();
    assert.match(await extra.innerText(), /Command/);
    assert.match(await extra.innerText(), /Status/);
    await extra.locator("details details .di-code > summary").click();
    await extra.locator("pre").waitFor();
    assert.deepEqual((await extra.locator("pre").textContent()).split("\n"), [
        'BA_DEF_ BO_ "MessageClass" ENUM "Command","Status";',
        'BA_DEF_DEF_ "MessageClass" "Command";',
        'BA_ "MessageClass" BO_ 288 1;',
    ]);
    assert.match(await inspector.innerText(), /Dash/);
    await expandAll.click();
    await collapseAll.waitFor();
    assert.equal(await extra.locator("details:not([open])").count(), 0);
    await extra.locator(":scope > .di-code > summary").click();
    await expandAll.waitFor();
    assert.equal(await statusGroup.evaluate(el => el.open), false);
    await inspector.locator(".di-grid button").getByText("35", { exact: true }).click();
    const selectedBits = () => inspector.locator('.di-grid [aria-pressed=true]').allTextContents();
    assert.deepEqual(await selectedBits(), ["35", "34", "33", "32", "47", "46", "45", "44"]);
    await extra.locator("summary").filter({ hasText: "Attributes" }).click();
    assert.match(await extra.innerText(), /1 \(default\)/);
    await inspector.locator(".di-mux").selectOption("1");
    assert.equal(await inspector.locator(".di-legend").getByText("Temp").count(), 0);
    await inspector.locator(".di-legend").getByText("Load").click();
    assert.match(await inspector.innerText(), /Mode = 1/);
    await inspector.locator(".di-selection").selectOption({ label: "Counter" });
    assert.equal(await bytePage.isVisible(), false);
    assert.equal(await inspector.locator(".di-grid > *").count(), 65 * 9);
    assert.deepEqual(await inspector.locator(".di-grid > :nth-child(-n+9)").allTextContents(),
        ["Byte ↓", "Bit 7", "Bit 6", "Bit 5", "Bit 4", "Bit 3", "Bit 2", "Bit 1", "Bit 0"]);
    assert.match(await inspector.locator(".di-grid .overlap").getAttribute("title"), /^Byte 63, bit 0 · DBC bit 504/);
    assert.ok(await inspector.locator(".di-grid").evaluate(grid =>
        grid.querySelector(".overlap").getBoundingClientRect().bottom <= grid.getBoundingClientRect().bottom));
    assert.equal((await selectedBits()).length, 8);
    await inspector.locator(".di-grid .overlap").click();
    assert.deepEqual(await selectedBits(), ["504"]);
    await inspector.locator(".di-grid .overlap").click();
    assert.equal((await selectedBits()).length, 8);
    async function checkResizeDrag(handle, x, y, endX, endY) {
        // Chromium can leave the selection empty over blank space even when
        // the webview would start a native selection drag.
        await page.evaluate(() => {
            getSelection().removeAllRanges();
            window.resizeMouseDown = false;
            const onMouseDown = () => { window.resizeMouseDown = true; };
            document.addEventListener("mousedown", onMouseDown);
            document.addEventListener("pointerup", () => document.removeEventListener("mousedown", onMouseDown), { once: true });
        });
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(endX, endY, { steps: 8 });
        assert.equal(await page.evaluate(() => getSelection().isCollapsed), true, "resizing must not select text");
        await page.mouse.up();
        assert.equal(await page.evaluate(() => window.resizeMouseDown), false, "resize must suppress native mousedown");
        assert.equal(await handle.evaluate(el => el.contains(document.activeElement)), true);
    }
    const workspace = await page.locator("#content").boundingBox();
    await dragTab("DBC Inspector", workspace.x + workspace.width - 15, workspace.y + workspace.height / 2);
    assert.ok(await page.locator("#tab-trace").isVisible());
    await resizeTabGroups("vertical", page.locator("#tab-trace"), 60);
    await page.waitForFunction(() => {
        const grid = document.querySelector(".di-grid");
        return grid.querySelector(".overlap").getBoundingClientRect().bottom <= grid.getBoundingClientRect().bottom;
    }, null, { timeout: 2000 });
    await page.setViewportSize({ width: 720, height: 600 });
    assert.ok(await inspector.locator(".di-body").evaluate(el => el.scrollWidth <= el.clientWidth));
    await inspector.locator(".di-legend").getByText("Flag").press("Enter");
    assert.ok(await inspector.locator(".di-selection").evaluate(el =>
        document.activeElement === el && el.getBoundingClientRect().top >= el.closest(".di-body").getBoundingClientRect().top));
    await page.getByRole("button", { name: "Inspect Transport" }).click();
    await inspector.locator(".di-selection").selectOption({ label: "LastBit" });
    const lastBit = inspector.locator(".di-grid button[aria-pressed=true]");
    assert.equal(await lastBit.textContent(), "13432");
    assert.ok(await lastBit.evaluate(cell => cell.offsetHeight <= parseFloat(getComputedStyle(cell).lineHeight) + 2),
        "a bit position must stay on a single line");
    assert.ok(await lastBit.evaluate(cell => cell.getBoundingClientRect().right <= cell.parentElement.getBoundingClientRect().right + 1),
        "selecting a signal reveals its bit even in a horizontally scrolling grid");
    assert.ok(await inspector.locator(".di-grid").evaluate(grid =>
        grid.children[grid.childElementCount - 9].getBoundingClientRect().left >= grid.getBoundingClientRect().left),
        "the row's byte number stays visible when scrolled right");
    await page.setViewportSize({ width: 1200, height: 800 });
    await inspector.locator(".di-selection").press("Escape");
    assert.equal(await inspector.isVisible(), false);
    assert.equal(await inspectorTab.count(), 0);
    assert.equal(await page.locator(".tab-divider").count(), 0);
    await statusGroup.locator("summary").click();
    const inspectSpeed = statusGroup.getByRole("button", { name: "Inspect Speed" });
    await inspectSpeed.press("Enter");
    assert.equal(await inspector.locator(".di-comment").textContent(), "Speed < limit");
    await extra.locator("summary").filter({ hasText: "Attributes" }).click();
    assert.equal(await extra.locator("summary span").last().textContent(), "0");
    await extra.locator(":scope > .di-code > summary").click();
    await extra.locator("pre").waitFor();
    const speedSource = await extra.locator("pre").textContent();
    assert.match(speedSource, /Speed < limit;\nBO_ 289 fake/);
    assert.match(speedSource, /BA_ "Precision" SG_ 288 Speed 0;/);
    assert.doesNotMatch(speedSource, /LongPayload|0\|8@/);
    assert.equal((await selectedBits()).length, 16);
    await statusGroups.first().locator("summary").click();
    const speeds = page.locator('#dbc-tree [data-signal="Speed"] .sig-value');
    await speeds.nth(1).waitFor();
    await page.evaluate(() => window.addFrames(2));
    assert.deepEqual(await speeds.allTextContents(), Array(2).fill("2.000 km/h (Idle)"));
    const enumLabel = inspector.locator(".di-enums .current");
    assert.equal(await enumLabel.textContent(), "Idle");
    await page.locator("#btn-pause-view").click();
    await page.evaluate(() => window.addFrames(2, { value: 5 }));
    assert.equal(await enumLabel.textContent(), "Idle");
    await page.locator("#btn-pause-view").click();
    assert.equal(await enumLabel.textContent(), "Fast");
    assert.deepEqual(await speeds.allTextContents(), Array(2).fill("5.000 km/h (Fast)"));
    assert.ok(await statusGroup.locator('[data-signal="Speed"] .sig-name').evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.match(await inspector.innerText(), /2 – 5 km\/h/);
    await closeInspector.click();
    assert.equal(await inspectSpeed.evaluate(el => el === document.activeElement), true);
    assert.equal(await page.locator("#view-trace").getAttribute("aria-selected"), "true");
    await page.locator("#trace-tbody .dbc-match").click();
    await page.locator("#trace-tbody").getByRole("button", { name: "Inspect Speed" }).click();
    await page.evaluate(() => window.addFrames(2, { value: 2 }));
    assert.equal(await enumLabel.textContent(), "Fast", "Trace keeps the selected frame");
    await extra.locator(":scope > .di-code > summary").click();
    await extra.locator("pre").waitFor();
    assert.equal(await extra.locator("pre").textContent(), speedSource);
    await inspectSpeed.click();
    assert.equal(await inspectorTab.count(), 1);
    assert.equal(await enumLabel.textContent(), "Idle");
    const inspectorPopup = page.waitForEvent("popup");
    await dragTab("DBC Inspector", 1240, 180);
    const inspectorWindow = await inspectorPopup;
    await inspectorWindow.getByRole("main", { name: "DBC Inspector" }).waitFor();
    await statusGroup.locator("summary .dbc-inspect").click();
    assert.equal(await inspectorTab.count(), 0);
    assert.equal(await inspectorWindow.locator(".di-selection").inputValue(), "-1");
    await inspectorWindow.close();
    await inspectorTab.waitFor();
    const reopenedPopup = page.waitForEvent("popup");
    await dragTab("DBC Inspector", 1240, 180);
    const reopenedWindow = await reopenedPopup;
    await reopenedWindow.locator(".di-selection").focus();
    const inspectorClosed = reopenedWindow.waitForEvent("close", { timeout: 5000 });
    // Escape closes the popup on keydown, before Playwright can send keyup.
    await reopenedWindow.keyboard.down("Escape").catch(error => {
        if (!error.message.includes("Target page, context or browser has been closed")) throw error;
    });
    await inspectorClosed;
    assert.equal(await statusGroup.locator("summary .dbc-inspect").evaluate(el => el === document.activeElement), true,
        "closing the detached inspector returns focus to its opener");
    await statusGroup.locator("summary .dbc-inspect").click();
    await inspectorTab.press("Delete");
    assert.equal(await inspectorTab.count(), 0);
    await page.getByRole("button", { name: "View", exact: true }).click();
    await page.getByRole("button", { name: "Reset Tab Layout", exact: true }).click();
    assert.equal(await inspectorTab.count(), 0, "resetting the layout leaves closed tabs closed");
    await inspectSpeed.click();
    await page.locator("#btn-app-run").click();
    await page.waitForSelector("#btn-app-run:not(.running)");
    assert.equal(await enumLabel.textContent(), "Idle", "Stop keeps the latest sample");
    async function renameChannel(name) {
        await page.locator(".btn-edit-ch").click();
        await page.locator("#input-channel-name").fill(name);
        await page.locator("#btn-channel-apply").click();
        await page.locator("#dialog-channel").waitFor({ state: "hidden" });
    }
    await renameChannel("Bench");
    assert.match(await inspector.locator(".di-source").textContent(), /^Bench · Status/);
    assert.equal(await enumLabel.textContent(), "Idle");
    await databaseButton.click();
    await renameChannel("Drive");
    assert.equal(await overview.locator("dd").first().textContent(), "Drive");
    await statusGroup.locator("summary").click();
    await inspectSpeed.click();
    await page.locator("#btn-app-run").click();
    await page.waitForSelector("#btn-app-run.running");
    assert.equal(await inspector.locator(".di-capture dd").first().textContent(), "—");
    await page.evaluate(() => window.addCounter(255));
    await page.locator('.msg-group[data-message-id="290"] summary').click();
    await page.getByRole("button", { name: "Inspect Count64" }).click();
    const rawValue = inspector.locator(".di-capture dd").nth(1);
    assert.equal(await rawValue.textContent(), "9223372036854776063");
    await page.locator("#btn-pause-view").click();
    await page.evaluate(() => window.addCounter(1));
    await inspector.locator(".di-selection").selectOption({ label: "Signed64" });
    assert.equal(await rawValue.textContent(), "-72057594037927808");
    await page.locator("#btn-pause-view").click();
    assert.equal(await rawValue.textContent(), "72057594037928064");
    assert.match(await inspector.locator(".di-capture dd").first().textContent(), /^72057594037928064 /);
    assert.deepEqual(await inspector.locator(".di-enums dt").allTextContents(), ["72057594037928064", "72057594037928065"]);
    assert.equal(await enumLabel.textContent(), "Match");
    await inspector.locator(".di-selection").selectOption({ label: "Float" });
    assert.equal(await rawValue.textContent(), "1.401298464324817e-45");
    assert.equal(await enumLabel.count(), 0, "a nonzero float must not match the rounded integer zero");
    assert.doesNotMatch(await page.locator('#dbc-tree [data-signal="Float"] .sig-value').textContent(), /Zero/);
    await closeInspector.click();
    await page.locator('#trace-tbody tr[data-canid="290"]').click();
    const floatRow = page.locator('#trace-tbody [data-sig="Float"]');
    assert.equal(await floatRow.locator(".te-enum").textContent(), "—");
    assert.equal(await floatRow.locator(".te-val").getAttribute("data-tip"), "Raw: 1.401298464324817e-45");
    await page.locator("#trace-tbody").getByRole("button", { name: "Inspect Count64" }).click();
    await page.evaluate(() => window.addCounter(2));
    assert.equal(await rawValue.textContent(), "9223372036854775809");
    assert.equal(await floatRow.locator(".te-val").getAttribute("data-tip"), "Raw: 2.802596928649634e-45");
    await closeInspector.click();
    await page.evaluate(() => window.addCounter(0, true));
    assert.equal(await floatRow.isVisible(), true, "an active IEEE NaN still has raw bits");
    assert.equal(await floatRow.locator(".te-val").textContent(), "—");
    assert.equal(await floatRow.locator(".te-val").getAttribute("data-tip"), "Raw: NaN");
    await page.locator("#dbc-tree").getByRole("button", { name: "Inspect Float" }).first().click();
    assert.equal(await rawValue.textContent(), "NaN");
    assert.equal(await inspector.locator(".di-capture dd").first().textContent(), "—");
    // Reload with the inspector still open and the saved session intact.
    await page.reload();
    await page.waitForSelector("#btn-app-run.running");
    assert.equal(await inspectorTab.count(), 0, "the inspector is not restored on startup");

    // Speed and unitless Mode update five times as often as Temp. Load has no samples.
    await page.locator("#select-window").selectOption("30");
    await page.locator("#view-plot").click();
    await statusGroup.locator("summary").dblclick();
    await page.locator(".legend-label", { hasText: "Temp" }).waitFor();
    await page.evaluate(() => {
        for (let second = 0; second <= 15; second++) {
            const speed = second < 4 ? 8 : second < 8 ? 1000 : 60.375 + second;
            const temp = second === 10 ? -123456789012 : second % 5 === 0 ? 20 + second : null;
            const mode = temp === null ? 1 : 0;
            window.addFrames(1, { id: 288, timestampOffset: second * 1000, subMsUs: 123, signals: [speed, speed, mode, mode, temp, temp] });
        }
    });
    const hoverCanvas = page.locator(".plot-pane canvas").first();
    await hoverCanvas.evaluate(canvas => {
        const ctx = canvas.getContext("2d");
        const draw = ctx.fillText.bind(ctx);
        const clear = ctx.clearRect.bind(ctx);
        const arc = ctx.arc.bind(ctx);
        let frame = 0;
        ctx.arc = (x, ...args) => {
            window.pointPositions.push(x);
            arc(x, ...args);
        };
        window.pointPositions = [];
        ctx.clearRect = (...args) => {
            frame++;
            window.pointPositions = [];
            clear(...args);
        };
        window.tooltipLines = [];
        window.tickPositions = {};
        ctx.fillText = (text, x, y, ...args) => {
            if (/^\d+s$/.test(text)) window.tickPositions[text] = ctx.getTransform().e + x;
            if (/^(Speed|Temp|Mode|Load):/.test(text)) {
                window.tooltipLines.push({ frame, text: text.replace(/ +/g, " "), width: ctx.measureText(text).width, y });
            }
            draw(text, x, y, ...args);
        };
    });
    await page.locator("#btn-pause-view").click();
    const hoverBounds = await hoverCanvas.boundingBox();
    const readings = [];
    // Hover actual samples. Between them Temp is inactive, even when it
    // has a nearby sample on either side of the gap.
    const ticks = await page.evaluate(() => window.tickPositions);
    const points = await page.evaluate(() => window.pointPositions);
    for (const tick of ["0s", "5s", "10s", "15s"]) {
        assert.ok(points.some(x => Math.abs(x - ticks[tick]) < 2), `isolated Temp sample at ${tick} is visible by default`);
    }
    for (const [tick, expectedTemp] of [["10s", "-123,456,789,012"], ["0s", "20"], ["5s", "25"]]) {
        const tempLabel = `Temp: ${expectedTemp} °C`;
        await page.evaluate(() => { window.tooltipLines = []; });
        await page.mouse.move(hoverBounds.x + ticks[tick] + 2, hoverBounds.y + hoverBounds.height / 2);
        const rows = await (await page.waitForFunction(label => {
            const reading = window.tooltipLines.find(row => row.text.startsWith(label));
            if (reading) return window.tooltipLines.filter(row => row.frame === reading.frame);
        }, tempLabel)).jsonValue();
        const lines = rows.map(row => row.text);
        readings.push(rows.find(row => row.text.startsWith("Speed:")));
        assert.match(readings.at(-1).text, /^Speed: [\d,.]+ km\/h \(.+123 s\)$/, "sample times retain microseconds");
        const temp = rows.find(row => row.text.startsWith(tempLabel));
        assert.equal(temp.width, readings.at(-1).width, "the first wide reading aligns every row in the same redraw");
        assert.match(lines.find(line => line.startsWith("Mode:")), /^Mode: [01] \(.+ s\)$/);
        assert.ok(!lines.some(line => line.startsWith("Load:")), "empty signals are skipped");
    }
    assert.equal(new Set(readings.map(row => row.width)).size, 1, "changing digits and timestamps keep the same width");
    assert.equal(new Set(readings.map(row => row.y)).size, 1, "the tooltip stays at the pointer height as samples change");
    await page.evaluate(() => { window.tooltipLines = []; });
    await page.mouse.move(hoverBounds.x + (ticks["5s"] + ticks["10s"]) / 2, hoverBounds.y + hoverBounds.height / 2);
    await page.waitForFunction(() => window.tooltipLines.some(row => row.text.startsWith("Speed:")));
    assert.ok(!await page.evaluate(() => window.tooltipLines.some(row => row.text.startsWith("Temp:"))));
    await page.evaluate(() => sessionStorage.clear());
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const frames = page.locator("#trace-tbody tr[data-sequence]");
    const viewport = page.locator("#trace-container");
    const frame = sequence => frames.and(page.locator(`tr[data-sequence="${sequence}"]`));
    const waitForFrame = sequence => frame(sequence).waitFor({ state: "attached" });
    const scrollTo = fraction => viewport.evaluate((el, f) => { el.scrollTop = (el.scrollHeight - el.clientHeight) * f; }, fraction);
    const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const topFrame = () => viewport.evaluate(el => {
        const top = el.getBoundingClientRect().top + el.querySelector("thead").offsetHeight;
        return [...el.querySelectorAll("tr[data-sequence]")].find(row => row.getBoundingClientRect().bottom > top)?.dataset.sequence;
    });
    const pointerOnFormat = async sequence => {
        const cell = frame(sequence).locator('td[data-col="format"]');
        const rect = await cell.boundingBox();
        assert.ok(rect);
        const point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        await page.mouse.move(point.x, point.y);
        return point;
    };
    const rowAtPointer = point => page.evaluate(({ x, y }) => {
        const cell = document.elementFromPoint(x, y)?.closest("td");
        return { sequence: Number(cell?.parentElement.dataset.sequence), color: cell && getComputedStyle(cell).backgroundColor };
    }, point);
    const run = page.locator("#btn-app-run");
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    assert.equal(await page.locator("#capture-status").textContent(), "Capturing");
    assert.equal(await page.locator("#input-trace-max").isVisible(), false);
    assert.equal(await page.locator('th[data-col="count"]').count(), 0);
    await page.evaluate(() => window.addFrames(9998));
    await waitForFrame(9998);
    assert.equal(await frame(9998).locator('[data-col="canId"]').textContent(), "0x120");
    assert.equal(await frame(9998).locator('[data-col="format"]').textContent(), "CAN");
    const columns = page.locator("#btn-trace-cols");
    const columnSettings = page.getByRole("dialog", { name: "Trace columns" });
    const countOption = columnSettings.getByRole("checkbox", { name: "Count", exact: true });
    const comfortableOption = columnSettings.getByRole("checkbox", { name: "Comfortable rows" });
    await page.locator("#btn-trace-collapse-all").press("Tab");
    assert.equal(await columns.evaluate(button => button === document.activeElement), true);
    await page.keyboard.press("Enter");
    const columnOptions = columnSettings.getByRole("checkbox");
    assert.equal(await columnOptions.first().evaluate(input => input === document.activeElement), true);
    for (let index = 2, count = await columnOptions.count(); index < count; index++) await page.keyboard.press("Tab");
    assert.equal(await countOption.evaluate(input => input === document.activeElement), true);
    await page.keyboard.press("Space");
    assert.equal(await frame(9998).locator('[data-col="count"]').textContent(), "4999");
    await page.keyboard.press("Space");
    await page.keyboard.press("Tab");
    assert.equal(await comfortableOption.evaluate(input => input === document.activeElement), true);
    await page.keyboard.press("Escape");
    assert.equal(await columns.evaluate(button => button === document.activeElement), true);
    const disclosure = frame(9998).locator(".trace-disclosure");
    await page.locator("#trace-table .trace-filter-button").last().press("Tab");
    assert.equal(await disclosure.evaluate(button => button === document.activeElement), true);
    await page.keyboard.press("Enter");
    assert.equal(await disclosure.getAttribute("aria-expanded"), "true");
    const chart = page.getByRole("button", { name: "Plot Speed inline" });
    await page.keyboard.press("Tab");
    assert.equal(await chart.evaluate(button => button === document.activeElement), true);
    await page.keyboard.press("Space");
    assert.equal(await chart.getAttribute("aria-pressed"), "true");
    await chart.click();
    assert.equal(await chart.getAttribute("aria-pressed"), "false");
    await disclosure.click();
    assert.equal(await disclosure.getAttribute("aria-expanded"), "false");
    const retainedFrame = await frame(9998).innerText();
    await page.getByRole("switch", { name: "Disable vcan0", exact: true }).click();
    await page.waitForFunction(() => document.querySelector(".btn-toggle-ch").getAttribute("aria-disabled") === "false");
    assert.equal(await frame(9998).innerText(), retainedFrame, "Disable retains the captured Trace row");
    assert.equal(await run.textContent(), "Stop");
    const enableChannel = page.getByRole("switch", { name: "Enable vcan0", exact: true });
    assert.equal(await enableChannel.evaluate(button => button === document.activeElement), true, "The switch retains keyboard focus after disabling");
    await enableChannel.press("Space");
    await page.waitForFunction(() => document.querySelector(".btn-toggle-ch").getAttribute("aria-disabled") === "false");
    assert.equal(await frame(9998).innerText(), retainedFrame, "Enable resumes capture without clearing Trace");
    const latestPointer = await pointerOnFormat(9998);
    const latestHover = await rowAtPointer(latestPointer);
    assert.equal(latestHover.sequence, 9998);
    await page.locator(".app-tooltip").waitFor();
    await page.mouse.move(latestPointer.x, 5);
    assert.equal(await page.locator(".app-tooltip").isVisible(), false);
    await page.mouse.move(latestPointer.x, latestPointer.y);
    assert.equal(await page.locator(".app-tooltip").isVisible(), true,
        "returning to the same Trace cell after leaving the table restores its tooltip");
    await page.evaluate(() => window.addFrames(2));
    await waitForFrame(10000);
    assert.deepEqual(await rowAtPointer(latestPointer), { sequence: 10000, color: latestHover.color });
    assert.equal(await page.locator(".app-tooltip").isVisible(), true);
    await run.click();
    await page.locator("#btn-trace-all").click();
    assert.equal(await page.locator("#capture-status").textContent(), "Stopped");
    assert.equal(await page.locator("#input-trace-max").isVisible(), true);
    await waitForFrame(10000);
    const initialMount = await frames.count();
    assert.ok(initialMount < 100, `mounted ${initialMount} rows for a 10,000-frame capture`);
    await scrollTo(1);
    await waitForFrame(1);
    assert.equal(await frames.last().getAttribute("data-sequence"), "1");
    assert.ok(await frames.count() < 100);

    await scrollTo(0);
    await waitForFrame(10000);
    const collapsedHeight = await viewport.evaluate(el => el.scrollHeight);
    await frame(10000).click();
    const details = page.locator('tr[data-sequence="10000"] + tr[data-expand]');
    assert.equal(Number(await details.locator(".te-val").textContent()), 16);
    await details.locator(".dbc-inspect").click();
    assert.equal(await inspector.locator(".di-capture dd").first().textContent(), "16 km/h");
    await page.keyboard.press("Escape");
    const expandedHeight = await viewport.evaluate(el => el.scrollHeight);
    const detailsHeight = await details.evaluate(el => el.offsetHeight);
    assert.equal(expandedHeight, collapsedHeight + detailsHeight);
    // Fractional zoom can round borders down. A mounted expansion must still
    // have the same height as the space reserved for it outside the viewport.
    const zoomedDetailsHeight = await details.evaluate(el => {
        const root = document.documentElement;
        const previousZoom = root.style.zoom;
        root.style.zoom = "0.9";
        const height = el.offsetHeight;
        root.style.zoom = previousZoom;
        return height;
    });
    assert.equal(zoomedDetailsHeight, detailsHeight);
    await scrollTo(1);
    await waitForFrame(1);
    await scrollTo(0);
    await waitForFrame(10000);
    assert.equal(Number(await details.locator(".te-val").textContent()), 16);
    await page.locator("#btn-trace-expand-all").click();
    assert.equal(await viewport.evaluate(el => el.scrollHeight), collapsedHeight + 5000 * detailsHeight);
    await scrollTo(1);
    await waitForFrame(1);
    assert.equal(Number(await page.locator('tr[data-sequence="2"] + tr[data-expand] .te-val').textContent()), 2);
    await page.locator("#btn-trace-collapse-all").click();
    assert.equal(await page.locator("#trace-tbody tr[data-expand]").count(), 0);

    await scrollTo(0);
    await waitForFrame(10000);
    const idHeader = page.locator('#trace-table th[data-col="canId"]');
    await idHeader.click();
    // Both IDs occur throughout the capture. Sorting must include offscreen frames.
    await scrollTo(1);
    await waitForFrame(1);
    assert.equal(await frames.last().getAttribute("data-canid"), "289");
    await idHeader.locator("button").click();
    await page.getByRole("button", { name: "None", exact: true }).click();
    await page.keyboard.press("Escape");
    assert.equal(await frames.count(), 0);
    await page.getByText("All frames are hidden by filters", { exact: true }).waitFor();
    const enableAllFilters = page.getByRole("button", { name: "Enable all", exact: true });
    const disableAllFilters = page.getByRole("button", { name: "Disable all", exact: true });
    const filterChip = page.locator('[data-criterion="canId"]');
    const canIdFilter = filterChip.getByRole("button", { name: "CAN ID: None", exact: true });
    const chipLayout = await filterChip.evaluate(async chip => {
        await document.fonts.ready;
        const toolbar = chip.closest("#trace-filter-summary");
        const actions = toolbar.querySelector(".toolbar-group");
        const style = getComputedStyle(toolbar);
        const { width, height } = chip.getBoundingClientRect();
        const requiredWidth = actions.getBoundingClientRect().width + width + parseFloat(style.columnGap)
            + parseFloat(style.paddingInlineStart) + parseFloat(style.paddingInlineEnd)
            + parseFloat(style.borderInlineStartWidth) + parseFloat(style.borderInlineEndWidth);
        const originalWidth = toolbar.style.inlineSize;
        try {
            // Exercise both sides of the wrap threshold with the runner's fonts.
            toolbar.style.inlineSize = `${Math.ceil(requiredWidth) + 2}px`;
            const beside = chip.getBoundingClientRect();
            const actionBounds = actions.getBoundingClientRect();
            toolbar.style.inlineSize = `${Math.floor(requiredWidth) - 2}px`;
            const wrapped = chip.getBoundingClientRect();
            return {
                usesAvailableSpace: beside.left >= actionBounds.right && beside.top < actionBounds.bottom
                    && beside.bottom > actionBounds.top,
                wrapsIntact: wrapped.top >= actions.getBoundingClientRect().bottom
                    && wrapped.width === width && wrapped.height === height,
            };
        } finally {
            toolbar.style.inlineSize = originalWidth;
        }
    });
    assert.equal(chipLayout.usesAvailableSpace, true, "a short chip shares the row when there is room");
    assert.equal(chipLayout.wrapsIntact, true, "a short chip moves intact to the next row when space runs out");
    await canIdFilter.click();
    assert.equal(await canIdFilter.getAttribute("aria-pressed"), "false");
    await waitForFrame(10000);
    await canIdFilter.click();
    await page.getByText("All frames are hidden by filters", { exact: true }).waitFor();
    const emptyAction = page.getByRole("button", { name: "Disable all filters", exact: true });
    await emptyAction.focus();
    await page.keyboard.press("Enter");
    await waitForFrame(10000);
    assert.equal(await canIdFilter.getAttribute("aria-pressed"), "false");
    assert.equal(await disableAllFilters.evaluate(el => el === el.ownerDocument.activeElement), true);
    assert.equal(await filterChip.isVisible(), true);
    await enableAllFilters.press("Space");
    await page.getByText("All frames are hidden by filters", { exact: true }).waitFor();
    assert.equal(await canIdFilter.getAttribute("aria-pressed"), "true");
    assert.equal(await frames.count(), 0);
    await canIdFilter.click();
    await page.locator('th[data-col="dir"] .trace-filter-button').click();
    await page.getByRole("button", { name: "None", exact: true }).click();
    await page.getByRole("checkbox", { name: "RX", exact: true }).check();
    await page.keyboard.press("Escape");
    const directionFilter = page.getByRole("button", { name: "Direction: RX", exact: true });
    assert.equal(await canIdFilter.getAttribute("aria-pressed"), "false");
    assert.equal(await directionFilter.getAttribute("aria-pressed"), "true");
    await disableAllFilters.click();
    assert.equal(await directionFilter.getAttribute("aria-pressed"), "false");
    await enableAllFilters.click();
    await page.getByText("All frames are hidden by filters", { exact: true }).waitFor();
    assert.equal(await canIdFilter.getAttribute("aria-pressed"), "true");
    assert.equal(await directionFilter.getAttribute("aria-pressed"), "true");
    await page.getByRole("button", { name: "Clear filters", exact: true }).click();
    assert.equal(await filterChip.count(), 0);
    await waitForFrame(10000);
    await run.click();
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    // Starting capture resets the old history. Feed a new full window through live batches.
    for (let i = 0; i < 10; i++) await page.evaluate(() => window.addFrames(1000));
    await waitForFrame(20000);
    await scrollTo(0.25);
    await settle();
    const liveAnchor = await topFrame();
    assert.ok(Number(liveAnchor) > 10000);
    // Hover a frame below the sticky header while inspecting older traffic.
    const nextVisible = await frame(liveAnchor).evaluate(row => Number(row.nextElementSibling.dataset.sequence));
    const historyPointer = await pointerOnFormat(nextVisible);
    const historyHover = await rowAtPointer(historyPointer);
    assert.equal(historyHover.sequence, nextVisible);
    await page.locator(".app-tooltip").waitFor();
    await page.evaluate(() => { window.addFrames(100); window.addFrames(100); });
    await settle();
    assert.equal(await topFrame(), liveAnchor);
    assert.deepEqual(await rowAtPointer(historyPointer), historyHover);
    assert.equal(await page.locator(".app-tooltip").isVisible(), true);
    assert.ok(await frames.count() < 100);

    await scrollTo(0);
    await waitForFrame(20200);
    await frame(20200).click();
    const pausedDetails = page.locator('tr[data-sequence="20200"] + tr[data-expand]');
    assert.equal(Number(await pausedDetails.locator(".te-max").textContent()), 254);
    await page.locator("#btn-pause-view").click();
    await page.evaluate(() => window.addFrames(2, { value: 500 }));
    await scrollTo(1);
    await waitForFrame(10201);
    assert.equal(await pausedDetails.count(), 0);
    await scrollTo(0);
    await waitForFrame(20200);
    assert.equal(Number(await pausedDetails.locator(".te-max").textContent()), 254);
    await frame(20200).click();
    assert.equal(await frame(20202).count(), 0);
    const livePointer = await pointerOnFormat(20198);
    const liveHover = await rowAtPointer(livePointer);
    assert.equal(liveHover.sequence, 20198);
    await page.locator(".app-tooltip").waitFor();
    // Resume without moving the mouse, so a new frame slides beneath it.
    await page.locator("#btn-pause-view").evaluate(button => button.click());
    await waitForFrame(20202);
    await settle();
    const afterResume = await rowAtPointer(livePointer);
    assert.equal(afterResume.sequence, 20200);
    assert.notEqual(afterResume.color, liveHover.color, "incoming rows must not inherit hover");
    assert.equal(await page.locator(".app-tooltip").isVisible(), false);
    await page.mouse.move(livePointer.x + 2, livePointer.y);
    assert.deepEqual(await rowAtPointer(livePointer), { sequence: 20200, color: liveHover.color });
    await page.locator(".app-tooltip").waitFor();

    await page.evaluate(() => window.addFrames(98));
    await waitForFrame(20300);
    await settle();
    assert.equal(await page.locator(".app-tooltip").isVisible(), false);

    // The oldest frame of the first sort group is directly above the next
    // group. Evicting it must keep the surviving frames in view.
    await viewport.evaluate(el => {
        el.scrollTop = (el.scrollHeight - el.querySelector("thead").offsetHeight) / 2 - 12;
    });
    await settle();
    assert.equal(await topFrame(), "10302");
    await page.evaluate(() => window.addFrames(100, { id: 288 }));
    await settle();
    assert.equal(await topFrame(), "20299");

    await run.click();
    await page.getByRole("button", { name: "Start", exact: true }).waitFor();
    const maxRows = page.locator("#input-trace-max");
    await maxRows.fill("100");
    await maxRows.blur();
    await scrollTo(1);
    await waitForFrame(20301);
    assert.equal(await frames.last().getAttribute("data-sequence"), "20301");
    await page.locator('.tab-btn[data-tab="plot"]').click();
    await page.locator('.tab-btn[data-tab="trace"]').click();
    assert.equal(await frames.last().getAttribute("data-sequence"), "20301");
    const clearTrace = page.locator("#btn-clear-trace");
    await clearTrace.focus();
    await scrollTo(0);
    await waitForFrame(20400);
    await pointerOnFormat(20400);
    await page.locator(".app-tooltip").waitFor();
    await page.keyboard.press("Enter");
    await settle();
    assert.equal(await frames.count(), 0);
    assert.equal(await page.locator(".app-tooltip").isVisible(), false);
    assert.ok(await viewport.evaluate(el => el.scrollHeight < 1000));

    // Scrolling an already-open expansion out of view must preserve its details.
    await run.click();
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    await page.evaluate(() => window.addFrames(100, { value: 100 }));
    await waitForFrame(20500);
    await frame(20500).click();
    const retainedMax = page.locator('tr[data-sequence="20500"] + tr[data-expand] .te-max');
    assert.equal(Number(await retainedMax.textContent()), 100);
    await page.evaluate(() => window.addFrames(2, { value: 500 }));
    await waitForFrame(20502);
    await page.locator("#btn-pause-view").click();
    assert.equal(Number(await retainedMax.textContent()), 100);
    await scrollTo(1);
    await waitForFrame(20403);
    assert.equal(await retainedMax.count(), 0);
    await scrollTo(0);
    await waitForFrame(20500);
    assert.equal(Number(await retainedMax.textContent()), 100);
    await page.evaluate(() => window.addFrames(2, { value: 1000 }));
    await frame(20500).click();
    await frame(20500).click();
    assert.equal(Number(await retainedMax.textContent()), 500);

    // Expand all snapshots ranges for offscreen frames at the time of the click.
    await page.locator("#btn-pause-view").click();
    await waitForFrame(20504);
    assert.equal(await frame(20408).count(), 0);
    await page.locator("#btn-trace-expand-all").click();
    await page.evaluate(() => window.addFrames(2, { value: 1500 }));
    await waitForFrame(20506);
    await scrollTo(0.8);
    const offscreenMax = page.locator('tr[data-sequence="20408"] + tr[data-expand] .te-max');
    assert.equal(Number(await offscreenMax.textContent()), 1000);
    console.log(`All frames mounts ${initialMount} rows for 10,000 captured frames. Trace hover stays stable through live updates.`);

    // Configure entries in Transmit, then send while Trace is still paused.
    const quickSend = page.getByRole("button", { name: "Quick Send", exact: true });
    const list = page.locator("#quick-send-list");
    const filter = page.getByRole("searchbox", { name: "Filter Quick Send entries" });
    assert.equal(await page.locator("#quick-send-empty").textContent(), "Add an entry in Transmit.");
    await page.getByRole("tab", { name: "Transmit" }).click();
    await page.locator('#dbc-tree [data-message-id="288"] > summary').dblclick();
    await page.getByRole("button", { name: "+ Raw Frame", exact: true }).click();
    assert.equal(await quickSend.getAttribute("aria-expanded"), "false");
    await quickSend.press("Enter");
    const names = page.locator("#sim-entries").getByRole("textbox", { name: "Name", exact: true });
    const dbcRow = list.locator(".quick-send-row").filter({ hasText: "0x120" });
    const rawRow = list.locator(".quick-send-row").filter({ hasText: "0x100" });
    assert.equal(await dbcRow.locator(".quick-send-name").textContent(), "Status");
    assert.equal(await rawRow.locator(".quick-send-name").textContent(), "0x100");
    assert.equal(await page.locator("#sim-entries").getByRole("button", { name: "Send once", exact: true }).count(), 2);
    await names.nth(0).fill('Request "status"');
    await names.nth(1).fill("Wake up");
    await page.getByRole("tab", { name: "Trace" }).click();
    await filter.fill("STATUS");
    assert.equal(await dbcRow.isVisible(), true);
    assert.equal(await rawRow.isVisible(), false);
    await dbcRow.getByRole("button", { name: /Send once/ }).press("Enter");
    await dbcRow.getByText("Sent", { exact: true }).waitFor();
    await filter.fill("0x100");
    assert.equal(await dbcRow.isVisible(), false);
    const rawSend = rawRow.getByRole("button", { name: /Send once/ });
    const sent = rawRow.getByText("Sent", { exact: true });
    const sendPosition = await rawSend.boundingBox();
    await rawSend.click();
    await sent.waitFor();
    assert.deepEqual(await rawSend.boundingBox(), sendPosition, "the button stays in place when feedback appears");
    const feedbackPosition = await sent.boundingBox();
    assert.ok(feedbackPosition.y >= sendPosition.y && feedbackPosition.y + feedbackPosition.height <= sendPosition.y + sendPosition.height,
        "feedback sits inside the button");
    assert.ok(feedbackPosition.x >= sendPosition.x && feedbackPosition.x + feedbackPosition.width <= sendPosition.x + sendPosition.width,
        "feedback stays within the button column");
    const rowPosition = await rawRow.boundingBox();
    assert.ok(rowPosition.height <= 42, "feedback fits inside the compact row");
    await sent.waitFor({ state: "hidden" });
    assert.deepEqual(await rawSend.boundingBox(), sendPosition, "the button stays in place when feedback clears");
    assert.equal(await page.getByRole("tab", { name: "Trace" }).getAttribute("aria-selected"), "true");
    assert.deepEqual(await page.evaluate(() => window.transmissions.map(([command, cmd]) =>
        [command, cmd.channel_handle, cmd.message_id ?? cmd.can_id])), [["send_message", 1, 0x120], ["send_frame", 1, 0x100]]);

    await page.getByRole("tab", { name: "Plot" }).click();
    await filter.fill("vcan0");
    assert.equal(await dbcRow.isVisible(), true);
    assert.equal(await rawRow.isVisible(), true);
    await rawSend.click();
    await sent.waitFor();
    await rawSend.click();
    await rawRow.getByText("Sent ×2", { exact: true }).waitFor();
    await page.getByRole("tab", { name: "Transmit" }).click();
    const rawTransmitButton = page.locator('.sim-group[data-sim-key^="raw::"] .sim-send-once');
    await page.evaluate(() => { window.failSend = true; });
    await rawTransmitButton.click();
    await rawRow.getByText("Failed", { exact: true }).waitFor({ timeout: 5000 });
    await page.evaluate(() => { window.failSend = false; });
    await page.getByRole("tab", { name: "Plot" }).click();
    await rawSend.click();
    await sent.waitFor();
    await page.evaluate(() => { window.failSend = true; });
    const positionBeforeError = await rawSend.boundingBox();
    await rawSend.click();
    await rawRow.getByText("Failed", { exact: true }).waitFor();
    assert.equal(await rawSend.getAttribute("title"), "Send one frame");
    assert.equal(await rawSend.getAttribute("data-tip"), null);
    await rawSend.click();
    const failedTwice = rawRow.getByText("Failed ×2", { exact: true });
    await failedTwice.waitFor();
    assert.ok(await failedTwice.evaluate(el => el.scrollWidth <= el.clientWidth), "the failure count fits inside the button");
    assert.deepEqual(await rawSend.boundingBox(), positionBeforeError, "a long error keeps the button in place");
    await page.evaluate(() => { window.failSend = false; });
    await rawSend.click();
    await sent.waitFor();
    assert.equal(await page.getByRole("tab", { name: "Plot" }).getAttribute("aria-selected"), "true");
    await run.click();
    await rawRow.getByText("Start capture to send this frame once").waitFor();
    assert.equal(await rawRow.getByRole("button", { name: /Send once/ }).isDisabled(), true);
    assert.equal(await rawSend.getAttribute("title"), "Start capture to send this frame once");
    await page.getByRole("tab", { name: "Transmit" }).click();
    const stoppedSend = page.locator('.sim-group[data-sim-key^="raw::"] .send-once-control');
    assert.equal(await stoppedSend.locator("button").getAttribute("title"), "Start capture to send this frame once");
    await page.waitForFunction(() => {
        const saved = JSON.parse(sessionStorage.getItem("/mock/last-session.canvaz"));
        return saved?.simulate_messages[0]?.name === 'Request "status"' && saved?.simulate_raw_frames[0]?.name === "Wake up";
    });
    await page.reload();
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    assert.equal(await quickSend.getAttribute("aria-expanded"), "true");
    await dbcRow.getByText('Request "status"', { exact: true }).waitFor();
    await rawRow.getByText("Wake up", { exact: true }).waitFor();
    assert.equal(await rawRow.getByRole("button", { name: /Send once/ }).isEnabled(), true);
    assert.deepEqual(await page.evaluate(() => window.transmissions), []);
    await quickSend.click();
    assert.equal(await filter.isVisible(), false);
    assert.equal(await quickSend.getAttribute("aria-expanded"), "false");

    await page.getByRole("tab", { name: "Transmit" }).click();
    const rawEditor = page.locator('.sim-group[data-sim-key^="raw::"]');
    const format = rawEditor.getByRole("combobox", { name: "Transmit frame format" });
    const length = rawEditor.getByRole("combobox", { name: "Data length" });
    await format.selectOption("fd");
    await length.selectOption("64");
    await format.selectOption("classical");
    assert.equal(await length.inputValue(), "8");
    const rawControl = rawEditor.locator(".send-once-control");
    const transmitButton = rawControl.getByRole("button", { name: "Send once", exact: true });
    const transmitFeedback = rawControl.getByRole("status");
    const transmitPosition = await transmitButton.boundingBox();
    await quickSend.click();
    await page.evaluate(() => { window.deferSend = true; });
    await transmitButton.click();
    await transmitFeedback.getByText("Sending…", { exact: true }).waitFor();
    await rawRow.getByText("Sending…", { exact: true }).waitFor();
    assert.equal(await transmitButton.isDisabled(), true);
    await transmitButton.dispatchEvent("click");
    await page.getByRole("tab", { name: "Trace" }).click();
    assert.equal(await rawSend.isDisabled(), true, "Quick Send must wait for the pending Transmit send");
    await rawSend.dispatchEvent("click");
    assert.deepEqual(await page.evaluate(() => window.transmissions.map(([command, cmd]) =>
        [command, cmd.format, cmd.data.length])), [["send_frame", "classical", 8]]);
    await page.getByRole("tab", { name: "Transmit" }).click();
    await format.selectOption("fd");
    await format.selectOption("classical");
    assert.equal(await transmitFeedback.textContent(), "Sending…", "redrawing the editor preserves pending feedback");
    await page.evaluate(() => window.finishSend());
    await transmitFeedback.getByText("Sent", { exact: true }).waitFor();
    assert.equal(await rawSend.isEnabled(), true);
    await transmitButton.click();
    await transmitFeedback.getByText("Sent ×2", { exact: true }).waitFor();
    assert.deepEqual(await transmitButton.boundingBox(), transmitPosition);
    await page.evaluate(() => { window.failSend = true; });
    await transmitButton.click();
    await transmitFeedback.getByText("Failed", { exact: true }).waitFor();
    await transmitButton.click();
    const transmitFailedTwice = transmitFeedback.getByText("Failed ×2", { exact: true });
    await transmitFailedTwice.waitFor();
    assert.deepEqual(await transmitButton.boundingBox(), transmitPosition);
    await transmitFailedTwice.waitFor({ state: "hidden" });
    assert.equal(await transmitFeedback.textContent(), "");
    assert.deepEqual(await transmitButton.boundingBox(), transmitPosition);
    await transmitButton.click();
    await transmitFeedback.getByText("Failed", { exact: true }).waitFor();

    await page.evaluate(() => { window.failSend = false; });
    const messageEntries = page.locator('.sim-group[data-sim-key^="msg::"]');
    const message = messageEntries.first();
    const speed = { name: "Speed: Physical signal value", exact: true };
    const transmitMenu = page.locator('.ctx-menu[role="menu"]');
    assert.match(await message.getByRole("button", { name: "Start", exact: true }).getAttribute("title"), /configured interval/);
    assert.equal(await message.getByRole("button", { name: "Duplicate", exact: true }).count(), 0);
    await message.getByRole("spinbutton", speed).fill("12");
    await message.getByRole("button", { name: "Start", exact: true }).click();
    await message.getByRole("button", { name: "Stop", exact: true }).waitFor();
    const sendsBeforeDuplicate = await page.evaluate(() => window.transmissions.length);
    await message.getByText("MSG", { exact: true }).click({ button: "right" });
    assert.deepEqual(await transmitMenu.getByRole("menuitem").allTextContents(), ["Duplicate", "Convert to Raw", "Create response rule…", "Remove"]);
    assert.equal(await transmitMenu.getByRole("menuitem", { name: "Convert to Raw" }).isDisabled(), true);
    await transmitMenu.getByRole("menuitem", { name: "Duplicate" }).click();
    const messageCopy = messageEntries.last();
    const copyName = messageCopy.getByRole("textbox", { name: "Name", exact: true });
    assert.equal(await messageEntries.count(), 2);
    assert.equal(await copyName.inputValue(), 'Request "status" (copy)');
    assert.equal(await copyName.evaluate(el => el === document.activeElement), true);
    assert.equal(await messageCopy.getByRole("spinbutton", speed).inputValue(), "12");
    await messageCopy.getByRole("button", { name: "Start", exact: true }).waitFor();
    await messageCopy.getByRole("spinbutton", speed).fill("34");
    await messageCopy.getByRole("spinbutton", speed).blur();
    assert.equal(await message.getByRole("spinbutton", speed).inputValue(), "12");

    const raw = rawEditor.first();
    const byte = { name: "Data byte 1 in hexadecimal", exact: true };
    await raw.getByRole("textbox", byte).fill("AB");
    await raw.press("Shift+F10");
    assert.deepEqual(await transmitMenu.getByRole("menuitem").allTextContents(), ["Duplicate", "Create response rule…", "Remove"]);
    const removeAction = transmitMenu.getByRole("menuitem", { name: "Remove", exact: true });
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    assert.equal(await removeAction.evaluate(item => item === document.activeElement), true);
    await page.keyboard.press("Escape");
    assert.equal(await raw.evaluate(entry => entry === document.activeElement), true);
    await raw.press("Shift+F10");
    await page.keyboard.press("Tab");
    assert.equal(await transmitMenu.count(), 0);
    assert.equal(await raw.getByRole("spinbutton", { name: "Transmission period in milliseconds" })
        .evaluate(input => input === document.activeElement), true);
    await raw.press("Shift+F10");
    await page.keyboard.press("Enter");
    const rawCopy = rawEditor.last();
    assert.equal(await rawEditor.count(), 2);
    assert.equal(await rawCopy.getByRole("textbox", byte).inputValue(), "AB");
    await rawCopy.getByRole("textbox", byte).fill("CD");
    assert.equal(await raw.getByRole("textbox", byte).inputValue(), "AB");
    assert.equal(await page.evaluate(() => window.transmissions.length), sendsBeforeDuplicate);

    await list.getByText('Request "status" (copy)', { exact: true }).waitFor();
    await list.getByText("Wake up (copy)", { exact: true }).waitFor();
    await page.waitForFunction(() => {
        const saved = JSON.parse(sessionStorage.getItem("/mock/last-session.canvaz"));
        return saved?.simulate_messages[0]?.running === true &&
            saved.simulate_messages[1]?.running === false &&
            saved.simulate_messages[1]?.signals[0]?.value === 34 &&
            saved.simulate_raw_frames[1]?.data[0] === 0xCD;
    });
    // At 200% zoom, a minimum-height window has a 300px CSS viewport.
    await page.getByRole("tab", { name: "Trace" }).click();
    await page.setViewportSize({ width: 900, height: 300 });
    const sidebar = page.locator("#sidebar");
    const sidebarBounds = await sidebar.boundingBox();
    await page.mouse.move(sidebarBounds.x + 15, sidebarBounds.y + 15);
    await page.mouse.wheel(0, 300);
    await page.waitForFunction(() => document.getElementById("sidebar").scrollTop > 0, null, { timeout: 5000 });
    const copySend = list.getByRole("button", { name: /Send once: Wake up \(copy\)/ });
    await copySend.click();
    await copySend.locator("..").getByText("Sent", { exact: true }).waitFor();

    await page.setViewportSize({ width: 1200, height: 800 });
    await page.locator("#btn-trace-latest").click();
    async function dragTab(name, x, y) {
        const tab = page.getByRole("tab", { name, exact: true });
        const bounds = await tab.boundingBox();
        await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        assert.equal(await tab.evaluate(element => getComputedStyle(element).cursor), "default");
        await page.mouse.down();
        await page.mouse.move(x, y, { steps: 10 });
        const preview = page.locator(".tab-drag-preview");
        await preview.getByText(name, { exact: true }).waitFor();
        const viewport = page.viewportSize();
        const outside = x < 0 || x >= viewport.width || y < 0 || y >= viewport.height;
        assert.match(await preview.textContent(), outside ? /Release to detach/ : /Drag outside the window to detach/);
        const previewBounds = await preview.boundingBox();
        assert.ok(previewBounds.x >= 0 && previewBounds.y >= 0 && previewBounds.x + previewBounds.width <= viewport.width
            && previewBounds.y + previewBounds.height <= viewport.height, "the drag preview stays visible at the window edge");
        await page.mouse.up();
        await preview.waitFor({ state: "hidden" });
    }
    async function resizeTabGroups(orientation, panel, offset) {
        const divider = page.getByRole("separator", { name: "Resize tab groups" });
        assert.equal(await divider.getAttribute("aria-orientation"), orientation);
        const sideBySide = orientation === "vertical";
        const dimension = sideBySide ? "width" : "height";
        const before = (await panel.boundingBox())[dimension];
        const bounds = await divider.boundingBox();
        const x = bounds.x + bounds.width / 2;
        const y = bounds.y + bounds.height / 2;
        await checkResizeDrag(divider, x, y, x + (sideBySide ? offset : 80), y + (sideBySide ? 100 : offset));
        assert.ok((await panel.boundingBox())[dimension] > before + offset - 12);
        const pointerSize = Number(await divider.getAttribute("aria-valuenow"));
        await divider.press(sideBySide ? "ArrowLeft" : "ArrowUp");
        assert.equal(Number(await divider.getAttribute("aria-valuenow")), pointerSize - 5);
    }
    const traceTab = await page.locator("#view-trace").boundingBox();
    await dragTab("Plot", traceTab.x + 3, traceTab.y + traceTab.height / 2);
    const defaultTabs = ["Trace", "Statistics", "Diagnostics", "Plot", "Transmit"];
    assert.deepEqual(await page.getByRole("tab").allTextContents(), ["Plot", "Trace", "Statistics", "Diagnostics", "Transmit"]);
    await page.locator("#view-trace").click();
    const content = await page.locator("#content").boundingBox();
    await dragTab("Diagnostics", content.x + content.width - 15, content.y + content.height / 2);
    assert.equal(await page.locator("#tab-diagnostics").isVisible(), true);
    assert.equal(await page.locator("#tab-trace").isVisible(), true);
    await resizeTabGroups("vertical", page.locator("#tab-trace"), 100);

    const popupOpened = page.waitForEvent("popup");
    await dragTab("Transmit", 1240, 180);
    const detached = await popupOpened;
    detached.on("pageerror", error => errors.push(error.message));
    await detached.getByRole("main", { name: "Transmit" }).waitFor();
    assert.equal(await detached.getByRole("tablist").count(), 0);
    assert.equal(await detached.getByRole("button", { name: "Dock tab", exact: true }).count(), 0);
    assert.equal(await page.getByRole("tab", { name: "Transmit" }).count(), 0);
    const detachedRaw = detached.locator('.sim-group[data-sim-key^="raw::"]').first();
    assert.equal(await detachedRaw.getByRole("textbox", byte).inputValue(), "AB");
    await detachedRaw.getByRole("button", { name: "Send once", exact: true }).click();
    await detachedRaw.getByText(/^Sent/).waitFor();
    const detachedMessage = detached.locator('.sim-group[data-sim-key^="msg::"]').last();
    await detachedMessage.getByText("MSG", { exact: true }).click({ button: "right" });
    await detached.getByRole("menuitem", { name: "Convert to Raw" }).click();
    await detached.getByRole("dialog", { name: "Confirm action" }).getByRole("button", { name: "No", exact: true }).click();
    assert.equal(await detachedMessage.getByText("MSG", { exact: true }).isVisible(), true);
    await waitForFrame(await page.evaluate(() => window.addFrames(1, { id: 288, value: 201 })));
    await detached.close();
    await page.getByRole("tab", { name: "Transmit" }).waitFor();
    assert.equal(await rawEditor.first().getByRole("textbox", byte).inputValue(), "AB");

    const reopened = page.waitForEvent("popup");
    await dragTab("Transmit", 1240, 180);
    const detachedAgain = await reopened;
    await detachedAgain.getByRole("main", { name: "Transmit" }).waitFor();
    await detachedAgain.close();
    await page.getByRole("tab", { name: "Transmit" }).waitFor();

    const diagnosticsTab = page.getByRole("tab", { name: "Diagnostics", exact: true });
    const detachItem = page.getByRole("menuitem", { name: "Detach tab", exact: true });
    await diagnosticsTab.press("Shift+F10");
    await detachItem.waitFor();
    await page.keyboard.press("Escape");
    await detachItem.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.id === "view-diagnostics");
    await diagnosticsTab.click({ button: "right" });
    const diagnosticsOpened = page.waitForEvent("popup");
    await detachItem.click();
    const diagnostics = await diagnosticsOpened;
    await diagnostics.getByRole("button", { name: "Add target…" }).click();
    const targetDialog = diagnostics.getByRole("dialog", { name: "Add UDS target" });
    await targetDialog.waitFor();
    await diagnostics.locator("#uds-request-id").fill("120");
    assert.deepEqual(await targetDialog.getByRole("button").evaluateAll(buttons => buttons.map(button => button.tabIndex)), [0, 0]);
    await diagnostics.keyboard.press("Shift+Tab");
    assert.equal(await diagnostics.evaluate(() => document.activeElement?.id), "uds-channel");
    await diagnostics.keyboard.press("Tab");
    assert.equal(await diagnostics.evaluate(() => document.activeElement?.id), "uds-request-id");
    await targetDialog.getByRole("button", { name: "Save target" }).focus();
    await diagnostics.keyboard.press("Tab");
    assert.equal(await diagnostics.evaluate(() => document.activeElement?.id), "uds-cancel-edit");
    await diagnostics.keyboard.press("Enter");
    await diagnostics.close();
    assert.equal(await page.locator("#uds-request-id").inputValue(), "");
    assert.equal(await page.getByRole("separator", { name: "Resize tab groups" }).count(), 0);
    assert.deepEqual(await page.getByRole("tab").allTextContents(), ["Plot", "Trace", "Statistics", "Transmit", "Diagnostics"],
        "restoring the only tab from a right split keeps it after the surviving group");

    await page.getByRole("tab", { name: "Trace", exact: true }).click();
    const sourceFrame = await page.evaluate(() => window.addFrames(1, { id: 288, value: 212 }));
    await dragTab("Diagnostics", content.x + content.width / 2, content.y + content.height - 15);
    await resizeTabGroups("horizontal", page.locator("#tab-trace"), 100);

    await page.getByRole("tab", { name: "Plot", exact: true }).click();
    await page.locator('#dbc-tree [data-message-id="288"] > summary').dblclick();
    const pane = page.locator(".plot-pane").first();
    await pane.getByRole("button", { name: "Show data points", pressed: false }).click();
    const plotOpened = page.waitForEvent("popup");
    await dragTab("Plot", 1240, 180);
    const plot = await plotOpened;
    const plotView = plot.getByRole("main", { name: "Plot" });
    await plotView.waitFor();
    assert.equal((await plotView.boundingBox()).y, 0, "Plot starts at the top of the detached window's content area");
    const detachedPane = plot.locator(".plot-pane").first();
    const showPoints = detachedPane.getByRole("button", { name: "Show data points", pressed: true });
    await showPoints.waitFor();
    const canvas = detachedPane.locator("canvas");
    await plot.waitForFunction(() => {
        const canvas = document.querySelector(".plot-pane canvas");
        if (!canvas?.width || !canvas.height) return false;
        const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
        for (let i = 3; i < data.length; i += 4) if (data[i]) return true;
        return false;
    });
    const canvasBounds = await canvas.boundingBox();
    assert.ok(canvasBounds.width > 100);
    const resetPlotZoom = detachedPane.getByRole("button", { name: "Reset zoom", exact: true });
    const zoomStart = canvasBounds.x + canvasBounds.width * 0.3;
    const zoomEnd = canvasBounds.x + canvasBounds.width * 0.7;
    const zoomY = canvasBounds.y + canvasBounds.height / 2;
    await plot.mouse.move(zoomStart, zoomY);
    await plot.mouse.down();
    await plot.mouse.move(zoomEnd, zoomY, { steps: 4 });
    await plot.keyboard.press("Escape");
    await plot.mouse.up();
    assert.equal(await resetPlotZoom.isVisible(), false, "Escape cancels drag-to-zoom in the detached Plot");

    await plot.mouse.move(zoomStart, zoomY);
    await plot.mouse.down({ button: "right" });
    await plot.mouse.move(zoomEnd, zoomY, { steps: 4 });
    await plot.mouse.up({ button: "right" });
    assert.equal(await resetPlotZoom.isVisible(), true, "right-drag pans the detached plot");
    await canvas.dblclick();
    assert.equal(await resetPlotZoom.isVisible(), false, "double-click resets the detached plot");

    await plot.mouse.move(zoomStart, zoomY);
    await plot.mouse.down();
    await plot.mouse.move(zoomEnd, zoomY, { steps: 4 });
    await plot.mouse.up();
    await resetPlotZoom.click();
    await showPoints.click();
    await plot.mouse.move(zoomStart, zoomY);
    await plot.mouse.down();
    await plot.mouse.move(zoomEnd, zoomY, { steps: 4 });
    await plot.close();
    await pane.getByRole("button", { name: "Show data points", pressed: false }).waitFor();
    const restoredCanvas = await pane.locator("canvas").boundingBox();
    await page.mouse.click(restoredCanvas.x + restoredCanvas.width * 0.9, restoredCanvas.y - 5);
    assert.equal(await pane.getByRole("button", { name: "Reset zoom", exact: true }).isVisible(), false,
        "closing the detached Plot during a zoom drag cancels the gesture before docking");
    await page.getByRole("button", { name: "Resume view", exact: true }).click();

    const windowsClosed = [];
    for (const name of ["Plot", "Transmit", "Statistics"]) {
        const opened = page.waitForEvent("popup");
        await dragTab(name, 1240, 180);
        const detached = await opened;
        await detached.getByRole("main", { name }).waitFor();
        windowsClosed.push(detached.waitForEvent("close"));
    }
    assert.equal(await page.getByRole("separator", { name: "Resize tab groups" }).count(), 1);
    const backendResets = await page.evaluate(() => window.backendResets);
    await page.getByRole("button", { name: "View", exact: true }).click();
    await page.getByRole("button", { name: "Reset Tab Layout", exact: true }).click();
    await Promise.all(windowsClosed);
    await page.waitForFunction(() => document.querySelectorAll("#content [role=tablist]").length === 1);
    assert.deepEqual(await page.getByRole("tab").allTextContents(), defaultTabs);
    assert.equal(await page.getByRole("tab", { name: "Trace" }).getAttribute("aria-selected"), "true");
    assert.equal(await page.evaluate(() => window.backendResets), backendResets, "resetting layout keeps the existing capture session");
    await waitForFrame(sourceFrame);
    const latestSequence = await page.evaluate(() => window.addFrames(1, { id: 288, value: 213 }));
    await waitForFrame(latestSequence);
    await page.getByRole("tab", { name: "Transmit", exact: true }).click();
    assert.equal(await rawEditor.first().getByRole("textbox", byte).inputValue(), "AB");

    await page.keyboard.press("Control+=");
    await page.waitForFunction(() => window.webviewZooms.main === 1.1);
    const traceOpened = page.waitForEvent("popup");
    await dragTab("Trace", 1240, 180);
    const trace = await traceOpened;
    trace.on("pageerror", error => errors.push(error.message));
    await trace.getByRole("main", { name: "Trace" }).waitFor();
    const traceFrame = sequence => trace.locator(`#trace-tbody tr[data-sequence="${sequence}"]`);
    await traceFrame(latestSequence).waitFor();
    const formatBounds = await traceFrame(latestSequence).locator('td[data-col="format"]').boundingBox();
    const formatX = formatBounds.x + formatBounds.width / 2;
    const formatY = formatBounds.y + formatBounds.height / 2;
    const detachedTooltip = trace.locator(".app-tooltip");
    await trace.mouse.move(formatX, formatY);
    await detachedTooltip.waitFor();
    await trace.mouse.move(formatX, 5);
    await detachedTooltip.waitFor({ state: "hidden" });
    await trace.mouse.move(formatX, formatY);
    await detachedTooltip.waitFor();
    await trace.mouse.move(formatX, -1);
    await detachedTooltip.waitFor({ state: "hidden" });
    await trace.mouse.move(formatX, formatY);
    assert.equal(await detachedTooltip.isVisible(), true,
        "returning directly to the same cell from outside detached Trace restores its tooltip");
    await trace.locator('#trace-table th[data-col="canId"] .trace-filter-button').click();
    await trace.getByRole("button", { name: "None", exact: true }).click();
    await trace.keyboard.press("Escape");
    await trace.getByText("All frames are hidden by filters").waitFor();
    const detachedEnableAll = trace.getByRole("button", { name: "Enable all", exact: true });
    const detachedDisableAll = trace.getByRole("button", { name: "Disable all", exact: true });
    const detachedCanIdFilter = trace.getByRole("button", { name: "CAN ID: None", exact: true });
    await trace.locator("#trace-empty-action").click();
    await traceFrame(latestSequence).waitFor();
    assert.equal(await detachedCanIdFilter.getAttribute("aria-pressed"), "false");
    const bypassedSequence = await page.evaluate(() => window.addFrames(1, { id: 288, value: 214 }));
    await traceFrame(bypassedSequence).waitFor();
    await detachedEnableAll.click();
    await trace.getByText("All frames are hidden by filters").waitFor();
    assert.equal(await trace.locator("#trace-timing").count(), 0);
    await detachedDisableAll.click();
    await trace.getByRole("button", { name: "Clear filters", exact: true }).click();
    assert.equal(await detachedEnableAll.isVisible(), false);
    assert.equal(await trace.locator("#trace-empty").isVisible(), false);

    await trace.getByRole("button", { name: "All frames" }).click();
    const liveSequence = await page.evaluate(() => window.addFrames(1, { id: 288, value: 214 }));
    await traceFrame(liveSequence).waitFor();
    const historyLoads = await page.evaluate(() => window.traceHistoryLoads);
    await page.getByRole("tab", { name: "Plot", exact: true }).click();
    await page.getByRole("tab", { name: "Transmit", exact: true }).click();
    assert.equal(await page.evaluate(() => window.traceHistoryLoads), historyLoads, "changing other tabs keeps the visible Trace in place");

    await run.click();
    await run.getByText("Start", { exact: true }).waitFor();
    await traceFrame(liveSequence).waitFor();
    await trace.getByRole("button", { name: "Clear", exact: true }).click();
    await trace.getByText("Capture stopped").waitFor();
    await trace.locator("#trace-empty-action").click();
    await run.getByText("Stop", { exact: true }).waitFor();
    const restartedSequence = await page.evaluate(() => window.addFrames(1, { id: 288, value: 215 }));
    await traceFrame(restartedSequence).waitFor();
    assert.equal(await traceFrame(liveSequence).count(), 0);

    assert.equal(await page.evaluate(() => window.webviewZooms["detached-tab-trace"]), 1.1, "detaching keeps the user's interface zoom");
    await trace.keyboard.press("Control+=");
    await trace.locator("#interface-zoom-overlay").filter({ hasText: "120%" }).waitFor();
    assert.deepEqual(await page.evaluate(() => [window.webviewZooms.main, window.webviewZooms["detached-tab-trace"]]), [1.2, 1.2]);
    await page.keyboard.press("Control+0");
    await page.waitForFunction(() => window.webviewZooms["detached-tab-trace"] === 1);
    const columnResizer = trace.locator('#trace-table th[data-col="canId"] .col-resizer');
    const resizerBounds = await columnResizer.boundingBox();
    const resizerX = resizerBounds.x + resizerBounds.width / 2;
    const resizerY = resizerBounds.y + resizerBounds.height / 2;
    await trace.mouse.move(resizerX, resizerY);
    await trace.mouse.down();
    await trace.mouse.move(resizerX + 30, resizerY);
    assert.equal(await trace.locator(".col-resizer.active").count(), 1);
    await trace.close();
    await waitForFrame(restartedSequence);
    assert.equal(await page.locator(".col-resizer.active").count(), 0,
        "closing detached Trace during a column resize clears the active handle");
    const traceHeaders = page.locator("#trace-table th");
    const firstHeader = await traceHeaders.first().boundingBox();
    const restoredIdHeader = await page.locator('#trace-table th[data-col="canId"]').boundingBox();
    await page.mouse.move(restoredIdHeader.x + 10, restoredIdHeader.y + restoredIdHeader.height / 2);
    await page.mouse.down();
    await page.mouse.move(firstHeader.x + 5, firstHeader.y + firstHeader.height / 2, { steps: 4 });
    await page.mouse.up();
    assert.equal(await traceHeaders.first().getAttribute("data-col"), "canId",
        "Trace columns can still be reordered after docking");

    const restoredTrace = await page.getByRole("tab", { name: "Trace", exact: true }).boundingBox();
    await dragTab("Transmit", restoredTrace.x + 3, restoredTrace.y + restoredTrace.height / 2);
    assert.equal(await page.getByRole("tab").first().textContent(), "Transmit");
    await page.reload();
    await run.getByText("Stop", { exact: true }).waitFor();
    assert.deepEqual(await page.getByRole("tab").allTextContents(), defaultTabs);
    assert.equal(await page.getByRole("tablist", { name: "Views", exact: true }).count(), 1);

    const openedWindows = [];
    for (const name of ["Trace", "Diagnostics"]) {
        const opened = page.waitForEvent("popup");
        await page.getByRole("tab", { name, exact: true }).click({ button: "right" });
        await detachItem.click();
        const popup = await opened;
        await popup.getByRole("main", { name, exact: true }).waitFor();
        openedWindows.push(popup);
    }
    for (const [index, name] of ["Trace", "Diagnostics"].entries()) {
        if (name === "Diagnostics") {
            await openedWindows[index].getByRole("button", { name: "Manage custom requests", exact: true }).click();
            await openedWindows[index].locator("#uds-request-menu").waitFor();
        }
        await openedWindows[index].close();
        await page.getByRole("tab", { name, exact: true }).waitFor();
    }
    assert.equal(await page.locator("#uds-request-menu").isVisible(), false,
        "docking Diagnostics dismisses the menu from the detached window");
    assert.deepEqual(await page.getByRole("tab").allTextContents(), defaultTabs,
        "multiple detached tabs return to their original positions when closed in opening order");

    await page.getByRole("tab", { name: "Trace", exact: true }).click();
    await page.locator("#btn-trace-all").click();
    await page.getByRole("tab", { name: "Trace", exact: true }).press("Shift+F10");
    const keyboardOpened = page.waitForEvent("popup");
    await detachItem.press("Enter");
    const keyboardPopup = await keyboardOpened;
    const detachedPanel = keyboardPopup.getByRole("main", { name: "Trace", exact: true });
    await detachedPanel.waitFor();
    await keyboardPopup.waitForFunction(() =>
        Array.from(document.querySelectorAll('link[rel="stylesheet"]')).every(link => link.sheet));
    assert.equal(await keyboardPopup.evaluate(() => document.activeElement?.id), "tab-trace",
        "keyboard detachment moves focus into the detached panel");
    assert.equal(await detachedPanel.evaluate(panel => getComputedStyle(panel).outlineStyle), "none",
        "the detached panel container does not draw an outline around the window");
    const readFocusStyle = input => {
        const style = getComputedStyle(input);
        return { background: style.backgroundColor, border: style.borderColor, outline: style.outlineStyle, shadow: style.boxShadow };
    };
    const detachedMaxRows = keyboardPopup.locator("#input-trace-max");
    const idleDetachedStyle = await detachedMaxRows.evaluate(readFocusStyle);
    await keyboardPopup.keyboard.press("Tab");
    assert.equal(await detachedMaxRows.evaluate(input => input === document.activeElement), true,
        "Tab skips the toolbar buttons in the detached panel");
    const focusedDetachedStyle = await detachedMaxRows.evaluate(readFocusStyle);
    assert.equal(focusedDetachedStyle.outline, "none");
    assert.equal(focusedDetachedStyle.border, idleDetachedStyle.border);
    assert.equal(focusedDetachedStyle.shadow, "none");
    assert.notEqual(focusedDetachedStyle.background, idleDetachedStyle.background,
        "the detached window highlights the focused input");
    await keyboardPopup.close();
    const restoredTraceTab = page.getByRole("tab", { name: "Trace", exact: true });
    await restoredTraceTab.waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.id), "view-trace",
        "closing a keyboard-detached panel restores focus to its tab");
    const idleMainStyle = await maxRows.evaluate(readFocusStyle);
    await maxRows.focus();
    const focusedMainStyle = await maxRows.evaluate(readFocusStyle);
    assert.equal(focusedMainStyle.outline, "none");
    assert.equal(focusedMainStyle.border, idleMainStyle.border);
    assert.equal(focusedMainStyle.shadow, "none");
    assert.notEqual(focusedMainStyle.background, idleMainStyle.background,
        "the main window highlights the focused input");

    await dragTab("Transmit", content.x + content.width - 15, content.y + content.height / 2);
    await page.getByRole("tab", { name: "Trace", exact: true }).click();
    await page.locator("#btn-add-raw-frame").click();
    const messageCount = await messageEntries.count();
    await page.locator('#dbc-tree [data-message-id="288"] > summary').dblclick();
    assert.equal(await messageEntries.count(), messageCount + 1,
        "double-clicking a DBC message targets the split view the user last interacted with");

    await page.getByRole("button", { name: "View", exact: true }).click();
    await page.getByRole("button", { name: "Reset Tab Layout", exact: true }).click();
    await page.getByRole("separator", { name: "Resize tab groups" }).waitFor({ state: "detached" });
    await dragTab("Trace", content.x + 15, content.y + content.height / 2);
    const leftGroup = await page.locator("#tab-trace").boundingBox();
    await dragTab("Diagnostics", leftGroup.x + leftGroup.width / 2, leftGroup.y + leftGroup.height / 2);
    const leftWindows = [];
    for (const name of ["Trace", "Diagnostics"]) {
        const opened = page.waitForEvent("popup");
        await page.getByRole("tab", { name, exact: true }).click({ button: "right" });
        await detachItem.click();
        const popup = await opened;
        await popup.getByRole("main", { name, exact: true }).waitFor();
        leftWindows.push(popup);
    }
    await page.getByRole("separator", { name: "Resize tab groups" }).waitFor({ state: "detached" });
    for (const popup of leftWindows.reverse()) await popup.close();
    await page.getByRole("tab", { name: "Trace", exact: true }).waitFor();
    assert.deepEqual(await page.getByRole("tab").allTextContents(), ["Trace", "Diagnostics", "Statistics", "Plot", "Transmit"],
        "tabs from a collapsed left split retain their order even when closed in reverse");

    await page.getByRole("tab", { name: "Transmit", exact: true }).click();
    await run.getByText("Stop", { exact: true }).waitFor();
    await run.click();
    await page.locator('#dbc-tree [data-message-id="288"] > summary').dblclick();
    const sourceMessage = messageEntries.last();
    const conversionKey = await sourceMessage.getAttribute("data-sim-key");
    const conversionRow = page.locator(`[data-sim-key="${conversionKey}"]`);
    const msgTag = conversionRow.getByText("MSG", { exact: true });
    const convert = transmitMenu.getByRole("menuitem", { name: "Convert to Raw" });
    await conversionRow.getByRole("textbox", { name: "Name", exact: true }).fill("Conversion check");
    const period = conversionRow.getByRole("spinbutton", { name: "Transmission period in milliseconds" });
    await period.fill("250");
    await conversionRow.getByRole("spinbutton", { name: "Speed: Physical signal value" }).fill("4660");
    await conversionRow.getByRole("button", { name: "Arm", exact: true }).click();
    await msgTag.click({ button: "right" });
    assert.equal(await convert.isDisabled(), true);
    await page.keyboard.press("Escape");
    await conversionRow.getByRole("button", { name: "Disarm", exact: true }).click();
    const sendsBeforeConversion = await page.evaluate(() => window.transmissions.length);
    await conversionRow.press("Shift+F10");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    const confirmation = page.getByRole("dialog", { name: "Confirm action" });
    await confirmation.getByText(/irreversible/).waitFor();
    const no = confirmation.getByRole("button", { name: "No", exact: true });
    const yes = confirmation.getByRole("button", { name: "Yes", exact: true });
    assert.equal(await no.evaluate(button => button === document.activeElement), true);
    await no.click();
    assert.equal(await msgTag.isVisible(), true);
    assert.deepEqual(await page.evaluate(() => window.messageEncodes), []);

    await page.evaluate(() => { window.failEncode = true; });
    await msgTag.click({ button: "right" });
    await convert.click();
    await yes.click();
    await page.waitForFunction(() => window.messageEncodes.length === 1);
    await msgTag.waitFor();
    await page.evaluate(() => { window.failEncode = false; });
    await msgTag.click({ button: "right" });
    await convert.click();
    await page.keyboard.press("Tab");
    assert.equal(await yes.evaluate(button => button === document.activeElement), true);
    await page.keyboard.press("Enter");
    await conversionRow.getByText("RAW", { exact: true }).waitFor();
    assert.equal(await conversionRow.getByRole("textbox", { name: "CAN ID in hexadecimal" }).inputValue(), "120");
    assert.equal(await conversionRow.getByRole("combobox", { name: "Data length" }).inputValue(), "8");
    assert.equal(await period.inputValue(), "250");
    assert.equal(await conversionRow.getByRole("textbox", { name: "Data byte 1 in hexadecimal" }).inputValue(), "34");
    assert.equal(await conversionRow.getByRole("textbox", { name: "Data byte 2 in hexadecimal" }).inputValue(), "12");
    assert.deepEqual(await page.evaluate(() => window.messageEncodes.at(-1)), {
        cmd: { format: "classical", brs: false, channel_handle: 1, message_id: 0x120,
            signal_values: { Speed: 4660 }, generators: {} },
        dbcRevision: 1,
    });
    assert.equal(await page.evaluate(() => window.transmissions.length), sendsBeforeConversion);
    await page.waitForFunction(() => {
        const saved = JSON.parse(sessionStorage.getItem("/mock/last-session.canvaz"));
        return saved?.simulate_raw_frames.some(frame => frame.name === "Conversion check")
            && saved.simulate_messages.every(message => message.name !== "Conversion check");
    });
    await page.reload();
    await run.getByText("Stop", { exact: true }).waitFor();
    await page.getByRole("tab", { name: "Transmit", exact: true }).click();
    const reopenedRaw = page.locator(".sim-group").filter({ has: page.getByText("RAW", { exact: true }) });
    const reopenedNames = await reopenedRaw.locator(".sim-name").evaluateAll(inputs => inputs.map(input => input.value));
    const reopenedIndex = reopenedNames.indexOf("Conversion check");
    assert.ok(reopenedIndex >= 0);
    const rawConversion = reopenedRaw.nth(reopenedIndex);
    assert.equal(await rawConversion.getByRole("textbox", { name: "Data byte 1 in hexadecimal" }).inputValue(), "34");
    assert.equal(await rawConversion.getByRole("button", { name: "Remove simulation entry" }).isVisible(), true);
    await rawConversion.getByText("RAW", { exact: true }).click({ button: "right" });
    await removeAction.click();
    await page.waitForFunction(() => {
        const saved = JSON.parse(sessionStorage.getItem("/mock/last-session.canvaz"));
        return saved?.simulate_raw_frames.every(frame => frame.name !== "Conversion check");
    });

    await page.getByRole("tab", { name: "Trace", exact: true }).click();
    await page.getByRole("button", { name: "All frames", exact: true }).click();
    await page.locator("#btn-clear-trace").click();
    await page.getByText("Waiting for traffic", { exact: true }).waitFor();
    await maxRows.fill("100");
    await maxRows.press("Tab");
    const oldMatch = await page.evaluate(() => window.addFrames(1, { id: 288 }));
    const newestNonMatch = await page.evaluate(() => window.addFrames(140, { id: 289 }));
    await waitForFrame(newestNonMatch);
    await scrollTo(1);
    await waitForFrame(newestNonMatch - 99);
    assert.equal(await frame(oldMatch).count(), 0, "the older match is outside the unfiltered limit");
    await scrollTo(0);
    await page.evaluate(() => { window.holdMatchingHistory = true; });
    await page.locator('th[data-col="canId"] .trace-filter-button').click();
    await page.getByRole("button", { name: "None", exact: true }).click();
    await page.getByRole("checkbox", { name: "0x120", exact: true }).check();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => window.releaseMatchingHistory !== undefined);
    await page.getByText("Searching retained frames", { exact: true }).waitFor();
    const liveMatch = await page.evaluate(() => window.addFrames(1, { id: 288 }));
    await waitForFrame(liveMatch);
    await page.evaluate(() => window.releaseMatchingHistory());
    await waitForFrame(oldMatch);
    await page.evaluate(() => window.addFrames(140, { id: 289 }));
    await settle();
    assert.deepEqual(await frames.evaluateAll(rows => rows.map(row => Number(row.dataset.sequence))), [liveMatch, oldMatch]);
    const newestMatch = await page.evaluate(() => window.addFrames(110, { id: 288 }));
    await waitForFrame(newestMatch);
    await scrollTo(1);
    await waitForFrame(newestMatch - 99);
    assert.equal(await frames.last().getAttribute("data-sequence"), String(newestMatch - 99));
    assert.equal(await frame(oldMatch).count(), 0, "only new matches consume the row budget");
    await page.evaluate(() => window.addFrames(140, { id: 289 }));
    await run.click();
    await run.getByText("Start", { exact: true }).waitFor();
    await page.getByRole("tab", { name: "Transmit", exact: true }).click();
    await page.getByRole("tab", { name: "Trace", exact: true }).click();
    await scrollTo(0);
    await waitForFrame(newestMatch);
    await run.click();
    await run.getByText("Stop", { exact: true }).waitFor();
    const matchAfterRestart = await page.evaluate(() => window.addFrames(1, { id: 288 }));
    await waitForFrame(matchAfterRestart);
    assert.deepEqual(await frames.evaluateAll(rows => rows.map(row => Number(row.dataset.sequence))), [matchAfterRestart]);

    await page.evaluate(() => {
        window.addFrames(1, { id: 0x7e5 });
        window.addFrames(1, { id: 0x7ed });
    });
    await idHeader.locator("button").click();
    await page.getByRole("button", { name: "None", exact: true }).click();
    await page.getByRole("checkbox", { name: "0x7E5", exact: true }).check();
    await page.getByRole("checkbox", { name: "0x7ED", exact: true }).check();
    await page.keyboard.press("Escape");
    const multiIdLabel = filterChip.getByRole("button", { name: "CAN ID: 0x7E5, 0x7ED", exact: true });
    const multiIdLayout = await multiIdLabel.evaluate(async label => {
        await document.fonts.ready;
        const chip = label.parentElement;
        const range = label.ownerDocument.createRange();
        range.selectNodeContents(label);
        const lineCount = () => new Set(Array.from(range.getClientRects(), rect => rect.top)).size;
        const fullLabel = lineCount() === 1 && label.scrollWidth <= label.clientWidth;
        const originalCap = chip.style.maxInlineSize;
        try {
            chip.style.maxInlineSize = `${Math.floor(chip.getBoundingClientRect().width) - 24}px`;
            const remove = chip.querySelector(".trace-filter-chip-remove");
            return {
                fullLabel,
                narrowLineCount: lineCount(),
                clipsLabel: label.scrollWidth > label.clientWidth,
                removeFits: remove.getBoundingClientRect().right <= chip.getBoundingClientRect().right,
            };
        } finally {
            chip.style.maxInlineSize = originalCap;
        }
    });
    assert.deepEqual(multiIdLayout, { fullLabel: true, narrowLineCount: 1, clipsLabel: true, removeFits: true });
    assert.match(await multiIdLabel.getAttribute("title"), /CAN ID: 0x7E5, 0x7ED/);

    // The RX thread delivers the reply before the TX thread reports its earlier send.
    await page.locator("#btn-clear-trace").click();
    await page.getByText("Waiting for traffic", { exact: true }).waitFor();
    // Both frames have the same whole millisecond. Only the CANlib ticks distinguish them.
    const reply = await page.evaluate(() => window.addFrames(1, { id: 0x7ed, timestampOffset: 36_000_000, subMsUs: 790 }));
    await waitForFrame(reply);
    const request = await page.evaluate(() => window.addFrames(1, { id: 0x7e5, direction: "tx", timestampOffset: 35_999_999, subMsUs: 120 }));
    const checkTimestampOrder = async () => {
        await waitForFrame(request);
        assert.deepEqual(await frames.evaluateAll(rows => rows.map(row => Number(row.dataset.sequence))), [reply, request]);
        assert.match(await frame(reply).locator(".td-ts").textContent(), /\.\d{3}790$/);
        assert.match(await frame(request).locator(".td-ts").textContent(), /\.\d{3}120$/);
        assert.ok(await frame(request).locator(".td-ts").evaluate(cell => cell.scrollWidth <= cell.clientWidth),
            "The default Timestamp column shows microseconds after ten hours of capture");
    };
    await checkTimestampOrder();
    await run.click();
    await run.getByText("Start", { exact: true }).waitFor();
    await page.locator("#btn-trace-latest").click();
    await page.locator("#btn-trace-all").click();
    await checkTimestampOrder();

    const timestampHeader = page.locator('#trace-table th[data-col="ts"]');
    assert.equal(await timestampHeader.getAttribute("title"), "Time when the frame was captured.");
    const displayedSequences = () => frames.evaluateAll(rows => rows.map(row => Number(row.dataset.sequence)));
    await timestampHeader.click();
    assert.deepEqual(await displayedSequences(), [request, reply]);
    await timestampHeader.click();
    assert.deepEqual(await displayedSequences(), [reply, request]);
    await timestampHeader.click();
    assert.deepEqual(await displayedSequences(), [request, reply], "reset restores newest arrivals first");
    assert.equal(await timestampHeader.textContent(), "Timestamp");
    await run.click();
    await run.getByText("Stop", { exact: true }).waitFor();
    const nextReply = await page.evaluate(() => window.addFrames(1, { id: 0x7ed }));
    const nextRequest = await page.evaluate(() => window.addFrames(1, { id: 0x7e5, direction: "tx", timestampOffset: -3 }));
    await waitForFrame(nextRequest);
    assert.deepEqual(await displayedSequences(), [nextRequest, nextReply]);

    await page.locator("#btn-trace-latest").click();
    await page.getByRole("button", { name: "Clear filters", exact: true }).click();
    const firstId = await page.evaluate(() => window.addFrames(1, { id: 288, subMsUs: 790 }));
    const secondId = await page.evaluate(() => window.addFrames(1, { id: 290, direction: "tx", timestampOffset: -1, subMsUs: 120 }));
    const thirdId = await page.evaluate(() => window.addFrames(1, { id: 289 }));
    await waitForFrame(thirdId);
    await timestampHeader.click();
    assert.deepEqual(await displayedSequences(), [secondId, firstId, thirdId]);
    await frame(firstId).click();
    await idHeader.click();
    assert.deepEqual(await displayedSequences(), [firstId, thirdId, secondId]);
    await idHeader.click();
    assert.deepEqual(await displayedSequences(), [secondId, thirdId, firstId]);
    const updated = await page.evaluate(() => window.addFrames(1, { id: 288, cycleMs: 1.992 }));
    await waitForFrame(updated);
    await idHeader.click();
    assert.deepEqual(await displayedSequences(), [updated, secondId, thirdId], "reset restores first-seen IDs");
    assert.equal(await frame(updated).locator("+ tr[data-expand]").count(), 1);
    await idHeader.click();
    assert.deepEqual(await displayedSequences(), [updated, thirdId, secondId]);

    const cycleFilter = page.locator('#trace-table th[data-col="cycle"] button');
    const precision = page.getByRole("combobox", { name: "Display precision" });
    const cycleCell = seq => frame(seq).locator(".td-cycle");
    assert.match(await frame(updated).locator(".td-ts").innerText(), /^\d{2}:\d{2}:\d{2}\.\d{3}000$/);
    assert.equal(await cycleCell(updated).innerText(), "2.0");
    await cycleFilter.click();
    assert.equal(await precision.inputValue(), "1");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    assert.ok(await precision.evaluate(select => select === document.activeElement));
    // Both rows display 2.0 ms, but the filter still compares the original intervals.
    await page.getByLabel("Cycle (ms) minimum").fill("1.993");
    assert.equal(await frame(updated).isVisible(), false);
    assert.equal(await frame(thirdId).isVisible(), true);
    await precision.selectOption({ label: "0.001 ms" });
    assert.equal(await cycleCell(thirdId).innerText(), "2.000");
    await page.getByRole("dialog", { name: "Cycle (ms) filter" }).getByText("Clear", { exact: true }).click();
    assert.equal(await cycleCell(updated).innerText(), "1.992");
    const live = await page.evaluate(() => window.addFrames(1, { id: 288, cycleMs: 1.2 }));
    await waitForFrame(live);
    assert.equal(await cycleCell(live).innerText(), "1.200");
    await page.locator("#btn-trace-all").click();
    await waitForFrame(live);
    await cycleFilter.click();
    assert.equal(await precision.inputValue(), "3");
    await precision.selectOption({ label: "0.01 ms" });
    assert.equal(await cycleCell(live).innerText(), "1.20");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem("/mock/preferences.json"))?.traceCycleDecimals === 2);

    await page.locator("#btn-trace-latest").click();
    await clearTrace.click();
    await columns.click();
    await countOption.check();
    await columns.click();
    const baseline = await page.evaluate(() => window.addFrames(1, { id: 288, value: 1 }));
    await waitForFrame(baseline);
    const latestRow = page.locator('#trace-tbody tr[data-canid="288"]');
    const countCell = latestRow.locator('[data-col="count"]');
    assert.equal(await countCell.textContent(), "1");
    const highlighted = await page.evaluate(() => {
        window.addFrames(2, { id: 288, value: 2 });
        const bytes = document.querySelectorAll('#trace-tbody tr[data-canid="288"] .td-data span');
        return Array.from(bytes, b => b.getAnimations().length);
    });
    assert.deepEqual(highlighted, [1, 0, 0, 0, 0, 0, 0, 0]);
    const normalText = await latestRow.locator(".td-data").evaluate(cell =>
        getComputedStyle(cell.firstElementChild).color === getComputedStyle(cell).color);
    assert.equal(normalText, true, "byte highlights preserve the normal text color");
    await page.locator("#btn-pause-view").click();
    assert.equal(await page.locator("#pause-status").isVisible(), true);
    assert.equal(await page.locator("#capture-status").textContent(), "Capturing");
    await page.evaluate(() => window.addFrames(10, { id: 288, value: 3 }));
    assert.equal(await countCell.textContent(), "3");
    await page.locator("#btn-pause-view").click();
    assert.equal(await countCell.textContent(), "13");
    await page.evaluate(() => window.addFrames(1, { id: 0x132 }));
    const latestDisclosure = latestRow.locator(".trace-disclosure");
    await latestDisclosure.focus();
    await page.locator('th[data-col="count"]').evaluate(header => header.click());
    assert.equal(await frames.first().getAttribute("data-canid"), "306");
    assert.equal(await latestDisclosure.evaluate(button => button === document.activeElement), true,
        "sorting by Count keeps keyboard focus on the same Trace control");
    await page.setViewportSize({ width: 1600, height: 900 });
    await settle();
    await page.locator('th[data-col="channel"] .trace-filter-button').press("Tab");
    assert.equal(await idHeader.locator("button").evaluate(button => button === document.activeElement), true);
    await page.keyboard.press("Enter");
    const maskInput = page.getByLabel("Mask (hex)", { exact: true });
    const idInput = page.getByLabel("CAN ID (hex)", { exact: true });
    const maskToggle = page.getByRole("checkbox", { name: "Use CAN ID and mask" });
    const idFilter = page.getByRole("dialog", { name: "CAN ID filter" });
    const exactId = idFilter.getByRole("checkbox", { name: "0x120", exact: true });
    for (let i = 0; i < 5; i++) await page.keyboard.press("Tab");
    assert.equal(await exactId.evaluate(input => input === document.activeElement), true,
        "Tab reaches the exact-ID checklist after the mask controls");
    await page.keyboard.press("Space");
    assert.equal(await latestRow.isVisible(), false);
    await page.keyboard.press("Space");
    assert.equal(await latestRow.isVisible(), true);
    assert.equal(await maskToggle.isChecked(), false);
    assert.equal(await page.getByRole("button", { name: /^(Apply|Clear) mask$/ }).count(), 0);
    await idInput.fill("120");
    await page.keyboard.press("Escape");
    await idHeader.locator("button").click();
    assert.equal(await idInput.inputValue(), "120", "a draft ID survives closing the menu before enabling it");
    await maskToggle.check();
    assert.equal(await page.locator('tr[data-canid="306"]').isVisible(), false);
    await maskToggle.uncheck();
    assert.equal(await page.locator('tr[data-canid="306"]').isVisible(), true);
    await page.keyboard.press("Escape");
    await idHeader.locator("button").click();
    assert.equal(await idInput.inputValue(), "120");
    assert.equal(await maskToggle.isChecked(), false);
    await idInput.fill("0x12F");
    await maskInput.fill("20000000");
    await maskInput.press("Enter");
    assert.equal(await maskInput.evaluate(input => input.validity.valid), false);
    assert.equal(await maskToggle.isChecked(), false);
    await maskInput.fill("7F0");
    await maskToggle.check();
    await idInput.fill("0x130");
    assert.equal(await latestRow.isVisible(), false);
    await idInput.fill("0x12F");
    await page.keyboard.press("Escape");
    await idHeader.locator("button").click();
    assert.equal(await maskToggle.isChecked(), true);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator('tr[data-canid="306"]').isVisible(), false);
    assert.equal(await latestRow.isVisible(), true);
    await page.locator("#btn-trace-all").click();
    await waitForFrame(baseline);
    assert.equal(await frames.count(), 13);
    assert.equal(await page.locator('th[data-col="count"]').count(), 0);
    await page.getByRole("button", { name: "Clear filters", exact: true }).click();
    await page.locator('tr[data-canid="306"]').waitFor();
    await columns.click();
    await page.getByRole("checkbox", { name: "Comfortable rows" }).check();
    assert.equal(await frames.first().evaluate(row => row.offsetHeight), 32);
    await columns.click();
    await page.locator("#btn-trace-latest").click();
    await page.evaluate(() => window.addFrames(1, { id: 288 }));
    assert.equal(await countCell.textContent(), "14", "history reloads do not count twice");
    await columns.click();
    const highlightOption = page.getByRole("checkbox", { name: "Highlight changed bytes" });
    assert.equal(await highlightOption.count(), 0);
    await columns.click();
    await page.locator('th[data-col="data"] .trace-filter-button').click();
    assert.equal(await highlightOption.isChecked(), true);
    await highlightOption.uncheck();
    await page.keyboard.press("Escape");
    await page.evaluate(() => window.addFrames(1, { id: 288 }));
    assert.equal(await latestRow.locator(".td-data span").count(), 0);
    await page.waitForFunction(() => {
        const saved = JSON.parse(sessionStorage.getItem("/mock/last-session.canvaz"));
        return saved?.trace_columns.order.includes("count") && !saved.trace_columns.hidden.includes("count")
            && JSON.parse(sessionStorage.getItem("/mock/preferences.json"))?.highlightTraceChanges === false;
    });
    await page.reload();
    await run.getByText("Stop", { exact: true }).waitFor();
    await page.evaluate(() => window.addFrames(2, { id: 288 }));
    assert.equal(await countCell.textContent(), "2", "Count visibility persists, capture totals reset");
    assert.equal(await latestRow.locator(".td-data span").count(), 0);
    assert.equal(await latestRow.evaluate(row => row.offsetHeight), 32);
    await page.locator('th[data-col="data"] .trace-filter-button').click();
    await highlightOption.check();
    await page.keyboard.press("Escape");
    await page.emulateMedia({ reducedMotion: "reduce" });
    const animations = await page.evaluate(() => {
        window.addFrames(1, { id: 288, value: 42 });
        return document.querySelector('#trace-tbody tr[data-canid="288"] .td-data').getAnimations({ subtree: true }).length;
    });
    assert.equal(animations, 0, "byte highlighting respects the system reduced-motion setting");

    await page.locator("#btn-clear-trace").click();
    const gapEnd = await page.evaluate(() => {
        window.addFrames(1, { id: 288 });
        window.addFrames(1, { id: 288, timestampOffset: 9, cycleMs: 10 });
        window.addFrames(1, { id: 288, timestampOffset: 20, cycleMs: 12 });
        const end = window.addFrames(1, { id: 288, timestampOffset: 27, cycleMs: 8 });
        window.addFrames(1, { id: 289, timestampOffset: 27, cycleMs: null });
        const sample = {
            channel: 1, can_id: 288, is_extended: false, format: "classical", direction: "rx",
            frames: 4, intervals: 3, expected_ms: 10, last_us: 8000, mean_us: 10000, jitter_us: 1632.993, hz: 100,
            min: { us: 8000, sequences: [end - 1, end] }, max: { us: 12000, sequences: [end - 2, end - 1] },
            histogram: { start_us: 7680, width_us: 512, counts: [1, 0, 0, 0, 1, 0, 0, 0, 1] },
        };
        window.timingRows = [sample, { ...sample, can_id: 289, frames: 1, intervals: 0, expected_ms: null,
            min: null, max: null, last_us: null, mean_us: 0, jitter_us: null, hz: null,
            histogram: { start_us: 0, width_us: 0, counts: [0] } }];
        return end;
    });
    const statistics = page.getByRole("tab", { name: "Statistics", exact: true });
    const timingRows = page.locator("#timing-scroll tbody tr");
    await statistics.click();
    await page.getByRole("region", { name: "Message Timing" }).waitFor();
    assert.equal(await page.locator("#tab-trace").isVisible(), false);
    await timingRows.nth(1).waitFor();
    const tableFontSize = table => table.evaluate(element => getComputedStyle(element).fontSize);
    const dockedSize = await tableFontSize(page.locator("#timing-scroll table"));
    assert.deepEqual(await timingRows.first().locator("td").allTextContents().then(cells => cells.slice(4)),
        ["4", "3", "10", "8", "8", "10", "12", "1.633", "100"]);
    assert.equal(await page.locator("#timing-histogram > div").evaluateAll(bins =>
        bins.reduce((total, bin) => total + Number(bin.firstChild.textContent), 0)), 3);
    await page.locator("#timing-scroll th").getByText("Frames", { exact: true }).click();
    assert.equal(await timingRows.first().locator("button").textContent(), "0x121");
    await timingRows.first().locator("button").click();
    assert.equal(await page.locator("#timing-max").isDisabled(), true);
    await timingRows.last().click();
    await page.evaluate(() => {
        // Capture has advanced since the last sample shown in Statistics.
        window.timingRows[0].frames = 5;
        document.querySelector("#btn-pause-view").click();
    });
    await page.locator("#view-trace").click();
    await statistics.click();
    assert.equal(await timingRows.last().locator("td").nth(4).textContent(), "4");
    await page.locator("#btn-pause-view").click();
    await timingRows.last().locator("td").nth(4).getByText("5", { exact: true }).waitFor();
    await timingRows.first().getByRole("button", { name: "0x121" }).focus();
    await page.evaluate(() => { window.timingRows[1].frames = 6; });
    await timingRows.last().getByRole("button", { name: "0x121" }).waitFor();
    assert.equal(await page.locator("#timing-scroll button:focus").textContent(), "0x121",
        "live sorting keeps keyboard focus on the same CAN ID");
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("#timing-scroll tr.selected button").textContent(), "0x121");
    await page.evaluate(() => { window.timingRows[1].frames = 1; });
    await timingRows.last().getByRole("button", { name: "0x120" }).click();
    // Sorting a multi-page capture must leave the histogram and gap actions
    // attached to a selected row on the displayed page.
    await page.evaluate(() => {
        const single = window.timingRows[1];
        for (let i = 1; i <= 49; i++) window.timingRows.push({ ...single, can_id: single.can_id + i });
    });
    await page.locator("#timing-next").waitFor();
    assert.equal(await page.locator("#timing-scroll tr.selected button").textContent(), "0x120");
    await page.locator("#timing-scroll th").getByText("CAN ID", { exact: true }).click();
    await page.locator("#timing-next").click();
    await page.locator("#timing-scroll th").getByText("Channel", { exact: true }).click();
    assert.equal(await page.locator("#timing-scroll tr.selected button").textContent(), "0x120");
    await page.locator("#timing-scroll th").getByText("Frames", { exact: true }).click();
    await page.evaluate(() => { window.timingRows.length = 2; });
    await page.locator("#timing-next").waitFor({ state: "hidden" });
    await timingRows.last().click();
    await page.locator("#timing-max").click();
    await page.locator("#trace-uds-status").getByText(/2 retained/).waitFor();
    assert.equal(await page.locator("#btn-trace-all").getAttribute("aria-pressed"), "true");
    assert.deepEqual(await page.locator("#trace-uds-rows tr").evaluateAll(rows => rows.map(row => Number(row.dataset.sequence))),
        [gapEnd - 2, gapEnd - 1]);
    await page.locator("#trace-uds-close").click();
    await statistics.click({ button: "right" });
    const statsOpened = page.waitForEvent("popup");
    await detachItem.click();
    const statsWindow = await statsOpened;
    statsWindow.on("pageerror", error => errors.push(error.message));
    await statsWindow.getByRole("main", { name: "Statistics" }).waitFor();
    await statsWindow.setViewportSize({ width: 900, height: 620 });
    assert.equal(await tableFontSize(statsWindow.locator("#timing-scroll table")), dockedSize);
    assert.equal(await statsWindow.locator("#timing-scroll tr.selected button").textContent(), "0x120");
    assert.equal(await page.locator("#tab-trace").isVisible(), true);
    const columnWidths = cells => cells.evaluateAll(items => items.map(el => el.offsetWidth));
    const timingHeaders = statsWindow.locator("#timing-scroll th");
    const initialWidths = await columnWidths(timingHeaders);
    await page.evaluate(() => { Object.assign(window.timingRows[0], { frames: 123456, hz: 1234.567, last_us: 1234567 }); });
    await statsWindow.locator("#timing-scroll tr.selected td").nth(4).getByText("123456", { exact: true }).waitFor();
    assert.deepEqual(await columnWidths(timingHeaders), initialWidths, "live readings keep timing columns aligned");
    await page.evaluate(() => {
        window.busRows = [{ channel_handle: 1, bus_load: null, rx_fps: 10, tx_fps: 3.5,
            rx_bytes_per_sec: 80, tx_bytes_per_sec: 224, error_frames: 0 }];
    });
    await statsWindow.getByRole("button", { name: "Bus Statistics" }).click();
    const busTable = statsWindow.getByRole("table", { name: "Bus statistics per CAN channel" });
    await busTable.getByText("—", { exact: true }).waitFor();
    assert.match(await statsWindow.locator("#bus-statistics-status").textContent(), /known bitrate/);
    await page.evaluate(() => { window.busRows[0].bus_load = 12.5; });
    await busTable.getByText("12.5%", { exact: true }).waitFor();
    assert.equal(await statsWindow.locator("#trace-timing").isVisible(), false);
    assert.deepEqual(await busTable.locator("tbody td").allTextContents(), ["12.5%", "80", "224", "304", "10", "3.5", "13.5"]);
    assert.equal(await page.locator("#bus-stats .bus-load").textContent(), "12.5%");
    const busCells = busTable.locator("tbody tr > *");
    const chip = page.locator("#bus-stats .bus-chip");
    const baseWidths = await columnWidths(busCells);
    const chipWidths = await columnWidths(chip);
    await page.evaluate(() => { Object.assign(window.busRows[0], { bus_load: 100, rx_fps: 9876, rx_bytes_per_sec: 123456.7 }); });
    await busTable.getByText("100.0%", { exact: true }).waitFor();
    assert.deepEqual(await columnWidths(busCells), baseWidths, "changing digits and separators keep bus columns aligned");
    assert.deepEqual(await columnWidths(chip), chipWidths, "the live footer stays put");
    await page.evaluate(() => { Object.assign(window.busRows[0], { rx_fps: 125000, rx_bytes_per_sec: 1234567890.5 }); });
    await busTable.getByText("1,234,567,890.5", { exact: true }).waitFor();
    const expandedWidths = await columnWidths(busCells);
    const expandedChip = await columnWidths(chip);
    assert.ok(expandedWidths[2] > baseWidths[2], "a wider value can expand its column");
    await page.evaluate(() => { Object.assign(window.busRows[0], { bus_load: 12.5, rx_fps: 10, rx_bytes_per_sec: 80 }); });
    await busTable.getByText("12.5%", { exact: true }).waitFor();
    assert.deepEqual(await columnWidths(busCells), expandedWidths, "a smaller sample does not immediately shrink the columns");
    assert.deepEqual(await columnWidths(chip), expandedChip, "the footer retains space for high frame rates");
    await statsWindow.setViewportSize({ width: 1200, height: 620 });
    assert.ok((await columnWidths(busCells))[2] > expandedWidths[2], "the table still adapts to a wider window");
    await page.locator("#btn-pause-view").click();
    await page.evaluate(() => { window.busRows[0].bus_load = 25; });
    await page.locator("#bus-stats .bus-load").getByText("25.0%", { exact: true }).waitFor();
    assert.equal(await busTable.locator("tbody td").first().textContent(), "12.5%", "pause freezes Statistics while the footer stays live");
    await page.locator("#btn-pause-view").click();
    await busTable.getByText("25.0%", { exact: true }).waitFor();
    const showErrors = statsWindow.getByRole("button", { name: "Error Statistics" });
    await showErrors.click();
    const errorTable = statsWindow.getByRole("table", { name: "Error statistics per CAN channel" });
    const errorCells = errorTable.locator("tbody td");
    assert.equal(await showErrors.getAttribute("aria-pressed"), "true");
    assert.equal(await busTable.isVisible(), false);
    assert.deepEqual(await errorCells.allTextContents(), ["—", "0", "—", "—", "—"]);
    const errorWidths = await columnWidths(errorCells);
    await page.evaluate(() => {
        Object.assign(window.busRows[0], { error_frames: 12345,
            status: { bus_state: "passive", rx_err: 130, tx_err: 8, overrun: 3 } });
    });
    await errorTable.getByText("Error passive").waitFor();
    assert.deepEqual(await errorCells.allTextContents(), ["Error passive", "12,345", "130", "8", "3"]);
    assert.deepEqual(await columnWidths(errorCells), errorWidths, "state and counter updates keep error columns aligned");
    await page.locator("#btn-pause-view").click();
    await page.evaluate(() => {
        window.busRows[0].status = { bus_state: "busoff", rx_err: 0, tx_err: null, overrun: 4 };
    });
    await chip.locator(".bus-state.busoff").waitFor();
    assert.equal(await errorCells.first().textContent(), "Error passive", "paused errors retain the previous sample");
    await page.locator("#btn-pause-view").click();
    await errorTable.getByText("Bus off").waitFor();
    assert.deepEqual(await errorCells.allTextContents(), ["Bus off", "12,345", "0", "—", "4"]);
    await statsWindow.getByRole("button", { name: "Message Timing" }).click();
    assert.equal(await statsWindow.locator("#timing-scroll tr.selected button").textContent(), "0x120");
    const secondTraceOpened = page.waitForEvent("popup");
    await page.locator("#view-trace").click({ button: "right" });
    await detachItem.click();
    const traceWindow = await secondTraceOpened;
    await traceWindow.getByRole("main", { name: "Trace" }).waitFor();
    await statsWindow.locator("#timing-min").click();
    await traceWindow.locator("#trace-uds-status").getByText(/2 retained/).waitFor();
    assert.deepEqual(await traceWindow.locator("#trace-uds-rows tr").evaluateAll(rows => rows.map(row => Number(row.dataset.sequence))),
        [gapEnd - 1, gapEnd]);
    await traceWindow.close();
    await page.locator("#trace-uds-close").click();
    // The time window can expire while All frames still holds both rows by count.
    await waitForFrame(gapEnd - 2);
    await page.locator("#btn-pause-view").click();
    await page.evaluate(end => window.expireThrough(end - 2), gapEnd);
    await statsWindow.locator("#timing-max").click();
    assert.deepEqual(await page.locator("#trace-uds-rows tr").evaluateAll(rows => rows.map(row => Number(row.dataset.sequence))),
        [gapEnd - 2, gapEnd - 1], "the paused All frames view retains both sources in capture order");
    await page.locator("#btn-pause-view").click();
    // Switching to Latest releases the local All frames buffer.
    await page.locator("#btn-trace-latest").click();
    await statsWindow.locator("#timing-max").click();
    await page.locator("#trace-uds-status").getByText(/1 retained · 1 expired from Trace/).waitFor();
    await page.locator("#btn-trace-latest").click();
    await page.evaluate(end => window.expireThrough(end - 1), gapEnd);
    await statsWindow.locator("#timing-max").click();
    await page.locator("#trace-uds-status").getByText(/2 expired from Trace/).waitFor();
    await statsWindow.locator("#timing-min").click();
    await page.locator("#trace-uds-status").getByText(/1 retained · 1 expired from Trace/).waitFor();
    await page.locator("#btn-trace-latest").click();
    const latestEnd = await page.evaluate(() => {
        const end = window.addFrames(2, { id: 288, timestampOffset: 30, subMsUs: 789, cycleMs: 1 });
        Object.assign(window.timingRows[0], { frames: 123458, min: { us: 1000, sequences: [end - 1, end] } });
        window.expireThrough(end);
        return end;
    });
    await waitForFrame(latestEnd);
    await statsWindow.locator("#timing-scroll tr.selected td").nth(4).getByText("123458", { exact: true }).waitFor();
    await statsWindow.locator("#timing-min").click();
    const latestSource = page.locator("#trace-uds-rows tr");
    assert.equal(await latestSource.getAttribute("data-sequence"), String(latestEnd), "capture the Latest row before switching modes");
    assert.match(await latestSource.locator("td").nth(1).textContent(), /789$/);
    await page.evaluate(() => { window.holdTraceClear = true; });
    await page.locator("#btn-clear-trace").click();
    await page.waitForFunction(() => window.releaseTraceClear !== undefined);
    const betweenClears = await page.evaluate(() => {
        window.timingRows = [{ channel: 1, can_id: 288, is_extended: false, format: "classical", direction: "rx",
            frames: 1, intervals: 0, histogram: { start_us: 0, width_us: 0, counts: [0] } }];
        return window.addFrames(1, { id: 288 });
    });
    await page.locator("#btn-clear-trace").click();
    await page.evaluate(() => window.releaseTraceClear());
    await page.waitForFunction(() => window.timingRows.length === 0, undefined, { timeout: 5000 });
    const afterClears = await page.evaluate(() => window.addFrames(1, { id: 288 }));
    await waitForFrame(afterClears);
    assert.equal(await frame(betweenClears).count(), 0, "the second Clear removes frames captured after the first boundary");
    await statsWindow.getByText("No data frames", { exact: true }).waitFor();
    assert.equal(await page.locator("#trace-uds-source").isVisible(), false, "Clear dismisses the old gap");
    assert.equal(await page.locator("#trace-uds-rows tr").count(), 0);
    await statsWindow.close();
    await statistics.waitFor();
    assert.equal(await statistics.getAttribute("aria-selected"), "true");
    assert.equal(await timingRows.count(), 0);
    await page.locator("#statistics-show-bus").click();
    await run.click();
    await run.getByText("Start", { exact: true }).waitFor();
    assert.equal(await page.locator("#statistics-scope").textContent(), "Stopped · Last sample");
    assert.equal(await page.locator("#bus-statistics-rows td").first().textContent(), "25.0%");
    await page.locator("#statistics-show-errors").click();
    assert.deepEqual(await page.locator("#error-statistics-rows td").allTextContents(), ["Bus off", "12,345", "0", "—", "4"]);
    await page.evaluate(() => { window.busRows = []; });
    await run.click();
    await run.getByText("Stop", { exact: true }).waitFor();
    assert.equal(await page.locator("#error-statistics-rows tr").count(), 0, "restart drops the stopped errors");
    await page.locator("#statistics-show-bus").click();
    assert.equal(await page.locator("#bus-statistics-rows tr").count(), 0, "restart drops the stopped sample");
    await page.locator("#view-trace").click();

    const captureControls = "#btn-app-run, #btn-pause-view, #btn-add-channel, #btn-reload-backends, #btn-remove-channel, .btn-edit-ch, .btn-toggle-ch";
    const controlStyles = () => page.locator(captureControls + ", #view-statistics").evaluateAll(controls => controls.map(button => {
        const style = getComputedStyle(button);
        return [style.opacity, style.cursor, style.color, style.backgroundColor, style.borderColor];
    }));
    await page.locator("#btn-pause-view").click();
    await page.mouse.move(0, 0);
    const liveControlStyles = await controlStyles();
    assert.equal(await page.locator("#capture-status").textContent(), "Capturing");
    assert.equal(await page.locator("#pause-status").textContent(), "View paused");
    assert.equal(await page.locator("#pause-status").isVisible(), true);
    await page.goto(`http://127.0.0.1:${server.address().port}/?demo`);
    await page.waitForFunction(() => window.demoReady, null, { timeout: 5000 }).catch(error => {
        assert.deepEqual(errors, [], "the demo scene should initialize");
        throw error;
    });
    assert.equal(await page.locator("#capture-status").textContent(), "Capturing");
    assert.equal(await page.locator("#pause-status").textContent(), "View paused");
    assert.equal(await page.locator("#pause-status").isVisible(), true);
    await page.locator(".ch-name").click();
    await page.locator(".btn-toggle-ch").evaluate(button => button.click());
    assert.equal(await page.locator(".btn-toggle-ch").getAttribute("aria-checked"), "true",
        "reselecting the demo channel keeps the fixed capture intact");
    await page.locator(captureControls).evaluateAll(controls => controls.forEach(button => button.click()));
    assert.equal(await page.locator("#dialog-confirm").isVisible(), false);
    assert.equal(await page.locator("#capture-status").textContent(), "Capturing");
    assert.equal(await page.locator("#pause-status").isVisible(), true);
    await page.mouse.move(0, 0);
    assert.deepEqual(await controlStyles(), liveControlStyles);
    const rpmToggle = page.locator('[data-sig="EngineRPM"] .trace-chart');
    await rpmToggle.click();
    await rpmToggle.click();
    const reopenedRpmPlot = page.locator('[data-sig="EngineRPM"] + tr .te-plot canvas');
    assert.ok(await reopenedRpmPlot.evaluate(canvas => canvas.drawnLabels?.includes("30s")),
        "reopening a demo trace plot keeps the same 30-second pause window");

    await page.evaluate(() => sessionStorage.clear());
    await page.goto(`http://127.0.0.1:${server.address().port}/?virtual`);
    const iface = page.locator("#select-iface");
    for (const name of ["Virtual CAN 1A", "Virtual CAN 1B"]) {
        await page.locator("#btn-add-channel").click();
        await iface.selectOption({ label: name });
        if (name.endsWith("B")) {
            assert.equal(await iface.locator("option", { hasText: "Virtual CAN 1A" }).count(), 0);
            await page.locator("#input-listen-only").check();
        }
        assert.equal(await page.locator("#row-bitrate").isVisible(), true);
        assert.equal(await page.locator("#select-bitrate").inputValue(), "500000");
        assert.equal(await page.locator("#row-data-bitrate").isVisible(), false);
        await page.locator("#select-can-mode").selectOption("fd");
        assert.match(await page.locator("#hint-can-mode").textContent(), /same bus number.*bus load/);
        assert.equal(await page.locator("#row-data-bitrate").isVisible(), true);
        assert.equal(await page.locator("#select-data-bitrate").inputValue(), "2000000");
        assert.equal(await page.locator("#row-advanced-timing").isVisible(), false);
        if (name.endsWith("B")) {
            await page.locator("#select-bitrate").selectOption("250000");
            await page.locator("#select-data-bitrate").selectOption("1000000");
        }
        await page.locator("#btn-channel-apply").click();
        await page.locator(".ch-name", { hasText: name }).waitFor();
    }
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem("/mock/last-session.canvaz"))?.channels.length === 2);
    await page.reload();
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.virtualOpens.map(o => [o.channelHandle, o.mode, o.listenOnly, o.bitrate, o.dataBitrate])),
        [[1, "fd", false, 500000, 2000000], [2, "fd", true, 250000, 1000000]]);
    await page.evaluate(() => {
        window.busRows = [1, 2].map(channel_handle => ({ channel_handle, bus_load: channel_handle * 0.2, error_frames: 0,
            rx_fps: 10, tx_fps: 0, rx_bytes_per_sec: 160, tx_bytes_per_sec: 0, status: { overrun: channel_handle - 1 } }));
    });
    await statistics.click();
    await page.locator("#statistics-show-bus").click();
    const busRows = page.locator("#bus-statistics-rows tr");
    await busRows.nth(1).waitFor();
    assert.deepEqual(await busRows.locator("th").allTextContents(), ["Virtual CAN 1A", "Virtual CAN 1B"]);
    assert.deepEqual(await busRows.last().locator("td").allTextContents(), ["0.4%", "160", "0", "160", "10", "0", "10"]);
    assert.deepEqual(await page.locator("#bus-stats .bus-load").allTextContents(), ["0.2%", "0.4%"]);
    assert.match(await page.locator("#bus-stats .bus-chip").first().getAttribute("data-tip"), /BRS use the data bitrate/);
    assert.equal(await page.locator("#bus-statistics-status").textContent(), "");
    await page.locator("#statistics-show-errors").click();
    const errorRows = page.locator("#error-statistics-rows tr");
    assert.deepEqual(await errorRows.locator("th").allTextContents(), ["Virtual CAN 1A", "Virtual CAN 1B"]);
    assert.deepEqual(await errorRows.first().locator("td").allTextContents(), ["—", "0", "—", "—", "0"]);
    assert.deepEqual(await errorRows.last().locator("td").allTextContents(), ["—", "0", "—", "—", "1"]);
    assert.equal(await page.locator("#bus-stats .bus-state.unknown").count(), 2);

    // Build a response in the ordinary frame menu. The source can be listen-only.
    await page.locator("#view-simulate").click();
    const editor = page.locator("#response-editor");
    const showFrames = page.locator("#show-frames");
    const showResponses = page.locator("#show-responses");
    await showFrames.focus();
    await page.keyboard.press("Tab");
    assert.equal(await showResponses.evaluate(button => button.matches(":focus")), true);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    assert.equal(await page.locator("#add-response").evaluate(button => button.matches(":focus")), true);
    await page.keyboard.press("Enter");
    assert.equal(await editor.evaluate(dialog => dialog.matches(":modal")), true);
    await page.getByRole("dialog", { name: "New response rule" }).waitFor();
    assert.equal(await editor.getByRole("button", { name: /Raw Frame|Edit frame/i }).count(), 0);
    assert.equal(await editor.getByRole("button", { name: "Save rule" }).isDisabled(), true);
    await editor.getByText(/in Frames/).waitFor();
    await page.keyboard.press("Escape");
    await editor.waitFor({ state: "hidden" });
    await page.locator("#show-frames").click();
    await page.locator("#btn-add-raw-frame").click();
    const responseFrame = page.locator("#sim-entries .sim-group").first();
    await responseFrame.locator(".sim-name").fill("Drive status");
    await responseFrame.locator(".sim-canid-input").fill("200");
    await responseFrame.locator(".sim-byte").first().fill("81");
    await responseFrame.press("Shift+F10");
    await page.getByRole("menuitem", { name: "Create response rule…" }).click();
    await page.getByRole("dialog", { name: "New response rule" }).waitFor();
    assert.equal(await editor.locator("[name=name]").evaluate(input => input.matches(":focus")), true);
    await page.keyboard.press("Tab");
    assert.equal(await editor.locator("[name=channel]").evaluate(input => input.matches(":focus")), true);
    await editor.locator('[name="name"]').fill("Status reply");
    await editor.locator('[name="channel"]').selectOption("virtual:Virtual CAN 1B");
    await editor.locator('[name="value"]').fill("01 ?? 12");
    await editor.locator("summary").click();
    assert.equal(await editor.getByLabel("Match byte 2 in hexadecimal").inputValue(), "12");
    await editor.getByLabel("Match byte 2 in hexadecimal").fill("13");
    assert.equal(await editor.locator('[name="value"]').inputValue(), "01 ?? 13");
    await editor.locator('[name="mask"]').fill("FF 00 F0");
    await editor.locator('[name="delay"]').fill("250");
    await editor.getByText(/81 00 00/).waitFor();
    await editor.getByRole("button", { name: "Save rule" }).click();
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem("/mock/last-session.canvaz"))?.response_rules?.length);
    const savedRules = await page.evaluate(() => JSON.parse(sessionStorage.getItem("/mock/last-session.canvaz")));
    assert.equal(savedRules.response_rules[0].entry_id, savedRules.simulate_raw_frames[0].entry_id);
    assert.deepEqual(savedRules.response_rules[0].mask, [255, 0, 240]);
    assert.equal("armed" in savedRules.response_rules[0], false);
    assert.deepEqual(await page.evaluate(() => [window.responseArms, window.transmissions]), [[], []]);

    // Rust can accept requests before the webview receives the arm acknowledgement.
    await page.evaluate(() => { window.deferArmReply = true; });
    await page.getByRole("button", { name: "Arm rule", exact: true }).click();
    await page.waitForFunction(() => !!window.finishArm);
    assert.equal(await page.locator("#response-stop").isVisible(), true, "Disarm all is available during registration");
    await page.locator("#response-stop").click();
    await page.waitForFunction(() => !window.responses[0].armed);
    await page.evaluate(() => { window.deferArmReply = false; window.finishArm(); });
    await page.locator(".response-toggle:enabled", { hasText: "Arm rule" }).waitFor();
    assert.equal(await page.locator("#response-stop").isVisible(), false);
    const captureButton = page.locator("#btn-app-run");
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Start')").waitFor();
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Stop')").waitFor();
    assert.equal(await page.evaluate(() => window.responseArms.length), 1, "The cancelled rule stays off after restart");

    // Stop can cancel an active Rust run before its arm acknowledgement arrives.
    // The returned armed selection must still be restored in the next capture.
    await page.evaluate(() => { window.deferArmReply = true; delete window.finishArm; });
    await page.getByRole("button", { name: "Arm rule", exact: true }).click();
    await page.waitForFunction(() => !!window.finishArm);
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Start')").waitFor();
    await page.evaluate(() => { window.deferArmReply = false; });
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Stop')").waitFor();
    const restartedArms = await page.evaluate(() => window.responseArms.slice(1));
    assert.equal(restartedArms.length, 2, "Restart registers the rule while the old acknowledgement is pending");
    assert.equal(restartedArms[1].capture_id, restartedArms[0].capture_id + 1);
    await page.getByRole("button", { name: "Disarm", exact: true }).click();
    await page.evaluate(() => window.finishArm());
    await page.locator(".response-toggle:enabled", { hasText: "Arm rule" }).waitFor();
    assert.equal(await page.locator("#response-stop").isVisible(), false);
    await page.evaluate(() => { window.responseArms = []; });

    await page.locator("#btn-pause-view").click();
    const ruleWindow = page.waitForEvent("popup");
    await page.locator("#view-simulate").press("Shift+F10");
    await detachItem.click();
    const rules = await ruleWindow;
    await rules.locator(".response-edit").focus();
    await rules.keyboard.press("Tab");
    assert.equal(await rules.locator(".response-toggle").evaluate(button => button.matches(":focus")), true);
    await rules.keyboard.press("Enter");
    await page.locator("#response-stop").waitFor();
    const waitForSavedArm = armed => page.waitForFunction(expected => {
        const rule = JSON.parse(sessionStorage.getItem("/mock/last-session.canvaz"))?.response_rules?.[0];
        return rule && (rule.armed ?? false) === expected;
    }, armed, {timeout: 5000});
    await waitForSavedArm(true);
    const cmd = await page.evaluate(() => window.responseArms[0]);
    assert.deepEqual([cmd.source, cmd.output, cmd.target.can_id, cmd.target.data[0], cmd.rule.delay_ms], [2,1,512,129,250]);
    await page.evaluate(() => Object.assign(window.responses[0], { matched: 1, accepted: 1,
        events: [{sequence: 71, source: 2, can_id: 256, data: [1, 0, 18], result: "TX accepted"}] }));
    await rules.locator(".response-counts").filter({ hasText: /Matched 1.*TX accepted 1.*Throttled 0.*Failed 0.*Pending 0/ }).waitFor();
    assert.doesNotMatch(await rules.locator(".response-rule").innerText(), /RX #71|01 00 12/);
    assert.equal(await page.locator("#pause-status").textContent(), "View paused");
    await page.evaluate(() => {
        window.responses[0].pending = 1;
        window.responses[0].events[0].result = "Pending";
    });
    await rules.getByText(/Pending 1/).waitFor();
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Start')").waitFor();
    assert.equal(await rules.locator(".response-toggle").textContent(), "Disarm");
    assert.match(await rules.locator(".response-reason").textContent(), /Waiting for capture/);
    assert.match(await rules.locator(".response-counts").innerText(), /Pending 0/);
    assert.doesNotMatch(await rules.locator(".response-rule").innerText(), /RX #71|Cancelled/);
    assert.equal(await page.locator("#response-stop").isVisible(), true);
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Stop')").waitFor();
    assert.deepEqual(await page.evaluate(() => window.responseArms), [cmd, {...cmd, capture_id:cmd.capture_id + 1}]);
    assert.match(await rules.locator(".response-counts").innerText(), /Matched 0.*Pending 0/);
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Start')").waitFor();
    await rules.locator("#add-response").click();
    const newRule = rules.getByRole("dialog", { name: "New response rule" });
    await newRule.getByRole("button", { name: "Disarm all rules" }).click();
    await page.locator("#response-stop").waitFor({ state: "hidden" });
    await waitForSavedArm(false);
    await newRule.getByRole("button", { name: "Cancel" }).click();
    assert.equal(await rules.locator(".response-rule").count(), 1);
    const armStopped = rules.getByRole("button", { name: "Arm rule" });
    await armStopped.click();
    const disarmAll = page.locator("#response-stop");
    assert.equal(await disarmAll.evaluate(button => button.tabIndex), 0);
    await disarmAll.press("Enter");
    await armStopped.waitFor();
    assert.equal(await armStopped.isEnabled(), true, "A stopped capture can be armed");
    await armStopped.click();
    await rules.getByText("Waiting for capture to start", {exact:true}).waitFor();
    assert.equal(await page.evaluate(() => window.responseArms.length), 2);
    await rules.getByRole("button", { name: "Disarm", exact: true }).click();
    await page.locator("#response-stop").waitFor({state:"hidden"});
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Stop')").waitFor();
    assert.equal(await page.evaluate(() => window.responseArms.length), 2);
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Start')").waitFor();
    await armStopped.click();
    await page.locator("#response-stop").waitFor();
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Stop')").waitFor();
    assert.deepEqual(await page.evaluate(() => window.responseArms.slice(2)), [{...cmd, capture_id:cmd.capture_id + 3}]);
    await rules.getByRole("button", { name: "Disarm", exact: true }).click();
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Start')").waitFor();
    await armStopped.click();
    await page.evaluate(() => window.rejectResponse = true);
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Stop')").waitFor();
    await rules.getByText("This reply matches its own request.").waitFor();
    assert.equal(await page.locator("#response-stop").isVisible(), false);
    await waitForSavedArm(false);
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Start')").waitFor();
    await page.evaluate(() => window.rejectResponse = false);
    await armStopped.click();
    await page.locator("#response-stop").waitFor();
    await rules.locator("#add-response").click();
    await newRule.getByLabel("Rule name").fill("Unsaved draft");
    await rules.close();
    await page.locator("#view-simulate").waitFor();
    assert.equal(await editor.evaluate(dialog => dialog.matches(":modal")), true);
    assert.equal(await editor.getByLabel("Rule name").inputValue(), "Unsaved draft");
    await editor.getByRole("button", { name: "Cancel" }).click();
    await waitForSavedArm(true);
    await page.reload();
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    await page.locator("#view-simulate").click();
    await page.locator("#show-responses").click();
    await page.getByRole("button", { name: "Disarm", exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => [window.responseArms.length, window.transmissions]), [1, []]);
    assert.match(await page.locator(".response-counts").innerText(), /Matched 0.*Pending 0/);
    // A legacy project must not inherit arming from a session with identical rule and frame IDs.
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Start')").waitFor();
    await page.getByText("Waiting for capture to start", {exact:true}).waitFor();
    await page.evaluate(project => sessionStorage.setItem("/mock/bench.canvaz", JSON.stringify(project)), savedRules);
    await page.keyboard.press("Control+o");
    await page.locator("#response-stop").waitFor({state:"hidden"});
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Stop')").waitFor();
    await page.locator("#show-responses").click();
    await page.getByText("Disarmed", {exact:true}).waitFor();
    assert.deepEqual(await page.evaluate(() => [window.responseArms.length, window.transmissions]), [1, []]);
    await page.locator(".response-toggle").click();
    await page.locator("#response-stop").waitFor();
    await waitForSavedArm(true);
    await page.keyboard.press("Control+s");
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem("/mock/bench.canvaz")).response_rules[0].armed);
    await page.keyboard.press("Control+o");
    await page.locator("#btn-app-run:text-is('Start')").waitFor();
    await page.locator("#show-responses").click();
    await page.getByText("Waiting for capture to start", {exact:true}).waitFor();
    assert.equal(await page.evaluate(() => window.responseArms.length), 2);
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Stop')").waitFor();
    assert.deepEqual(await page.evaluate(() => [window.responseArms.length, window.transmissions]), [3, []]);
    await page.getByRole("button", {name:"Disarm & edit"}).click();
    await page.locator("#response-stop").waitFor({state:"hidden"});
    await page.getByRole("dialog", { name: "Edit response rule" }).waitFor();
    await editor.locator('[name="name"]').fill("Discard this change");
    await page.keyboard.press("Escape");
    await editor.waitFor({ state: "hidden" });
    assert.equal(await page.locator(".response-toggle").textContent(), "Arm rule");
    await waitForSavedArm(false);
    await page.locator(".response-edit").click();
    assert.equal(await editor.locator('[name="name"]').inputValue(), "Status reply");
    await editor.getByRole("button", {name:"Save rule"}).click();
    await page.locator(".response-toggle").click();
    await page.locator("#response-stop").waitFor();
    await page.locator("#show-frames").click();
    assert.equal(await responseFrame.locator(".sim-group-body").evaluate(node => node.inert), true);
    await responseFrame.locator(".sim-remove").click();
    await page.locator("#response-stop").waitFor({state:"hidden"});
    await page.locator("#show-responses").click();
    await page.getByText(/Response frame missing/).waitFor();
    assert.equal(await page.locator(".response-toggle").isDisabled(), true);
    // Restore an armed DBC reply from a project. A remote source
    // connects after local capture starts, so registration must wait for it.
    await page.evaluate(() => sessionStorage.clear());
    await page.reload();
    await page.locator("#btn-add-channel:enabled").waitFor();
    await page.evaluate(project => {
        const remote = {backend: "socketcand", name: "can://localhost/vcan0"};
        Object.assign(window.testNodes[1], remote);
        Object.assign(project.channels[1], remote);
        project.channels[0].dbc_path = "mock.dbc";
        const rule = project.response_rules[0];
        rule.armed = true;
        rule.channel = remote.backend + ":" + remote.name;
        project.response_rules.push({...rule, id:"missing", name:"Missing reply", entry_id:"deleted"});
        project.response_rules.push({...rule, id:"changed", name:"Changed format", entry_id:"old-fd"});
        project.simulate_raw_frames = [];
        project.simulate_messages = [{entry_id: rule.entry_id, channel: "virtual:Virtual CAN 1A",
            message_id: 288, format: "classical", period_ms: 100, signals: [{name:"Speed", value:42}]}];
        project.simulate_messages.push({...project.simulate_messages[0], entry_id:"old-fd", format:"fd"});
        window.dbcFormat = "classical";
        sessionStorage.setItem("/mock/bench.canvaz", JSON.stringify(project));
        window.deferRemote = true;
    }, savedRules);
    await page.keyboard.press("Control+o");
    await page.locator(".ch-name").nth(1).waitFor();
    await page.locator("#view-simulate").click();
    await page.locator("#show-responses").click();
    await page.getByText("Waiting for capture to start", {exact:true}).waitFor();
    await page.getByText(/Response frame missing/).waitFor();
    await page.getByText("DBC frame changed. Review the response.").waitFor();
    await page.waitForFunction(() => {
        const rules = JSON.parse(sessionStorage.getItem("/mock/last-session.canvaz"))?.response_rules;
        return rules?.length === 3 && rules[0].armed && !rules[1].armed && !rules[2].armed;
    });
    assert.deepEqual(await page.evaluate(() => [window.responseArms, window.transmissions]), [[], []]);
    await captureButton.click();
    await page.waitForFunction(() => !!window.connectRemote);
    await page.getByText("Waiting for channel connection", {exact:true}).waitFor();
    assert.deepEqual(await page.evaluate(() => [window.responseArms, window.transmissions]), [[], []]);
    await page.evaluate(() => { window.deferRemote = false; window.connectRemote(); });
    await page.waitForFunction(() => window.responseArms.length === 1);
    const dbcArm = await page.evaluate(() => window.responseArms[0]);
    assert.deepEqual([dbcArm.source, dbcArm.output, dbcArm.target.kind, dbcArm.target.revision], [2, 1, "message", 1]);
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Start')").waitFor();
    await page.evaluate(() => window.openRevision = 2);
    await captureButton.click();
    await page.getByText("Channel or DBC changed. Review the response.").waitFor();
    assert.equal(await page.locator("#response-stop").isVisible(), false);
    await waitForSavedArm(false);
    assert.equal(await page.evaluate(() => window.responseArms.length), 1);

    // Replacing a DBC while stopped must clear saved intent before a restart
    // can bind the same message ID to the new file.
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Start')").waitFor();
    const firstRule = page.locator(".response-rule").first();
    await firstRule.locator(".response-toggle").click();
    await waitForSavedArm(true);
    await page.evaluate(() => { window.browsePath = "/mock/replacement.dbc"; window.openRevision = 3; });
    await page.locator(".btn-edit-ch").first().click();
    await page.locator("#btn-browse-dbc").click();
    await page.locator("#btn-channel-apply").click();
    await page.locator("#dialog-channel").waitFor({state:"hidden"});
    assert.equal(await page.locator(".ch-dbc").first().textContent(), "replacement.dbc");
    assert.equal(await page.locator("#response-stop").isVisible(), false, "Replacement must disarm while stopped");
    assert.match(await firstRule.locator(".response-reason").textContent(), /DBC changed/);
    await waitForSavedArm(false);

    // A local channel can disconnect while its rule is waiting on Socketcand.
    // Recovery must not be able to activate the old binding.
    await firstRule.locator(".response-toggle").click();
    await waitForSavedArm(true);
    await page.evaluate(() => { window.deferRemote = true; delete window.connectRemote; });
    await captureButton.click();
    await page.waitForFunction(() => !!window.connectRemote);
    await firstRule.getByText("Waiting for channel connection", {exact:true}).waitFor();
    await page.evaluate(() => window.disconnect(1));
    assert.equal(await page.locator("#response-stop").isVisible(), false, "Disconnect must disarm waiting rules");
    await page.evaluate(() => window.connectRemote());
    await waitForSavedArm(false);
    assert.equal(await page.evaluate(() => window.responseArms.length), 1);

    // A failed local open must disarm even if the user stops before the
    // remote connection finishes.
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Start')").waitFor();
    await firstRule.locator(".response-toggle").click();
    await waitForSavedArm(true);
    await page.evaluate(() => { window.failLocal = true; delete window.connectRemote; });
    await captureButton.click();
    await page.waitForFunction(() => !!window.connectRemote);
    assert.equal(await page.locator("#response-stop").isVisible(), false);
    assert.match(await firstRule.locator(".response-reason").textContent(), /disconnected/);
    await captureButton.click();
    await page.locator("#btn-app-run:text-is('Start')").waitFor();
    await page.evaluate(() => window.connectRemote());
    await waitForSavedArm(false);
    console.log("Response rules, detached controls, offline arming, startup checks, stop/restart, restore and deletion passed.");

    assert.deepEqual(errors, []);
    console.log("Quick Send, drag feedback, split resizing, context-menu detach, detached view state, and layout reset passed.");
} finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
}

async function checkRecentProjects(page) {
    const project = page.locator("#menu-project .menu-trigger");
    const opener = page.locator("#open-recent");
    const entries = page.locator("#recent-project-list button");
    const history = () => entries.evaluateAll(buttons => buttons.map(button => button.title));
    const current = () => page.evaluate(() => sessionStorage.getItem("/mock/last-project.txt"));
    const ready = () => page.waitForSelector('[data-action="open-project"]:enabled', { state: "attached" });
    await ready();
    assert.equal(await opener.isDisabled(), true);
    const first = "/projects/shop\\bench.canvaz";
    const second = "C:\\Lab\\bench.canvaz";
    await page.evaluate(path => {
        sessionStorage.setItem(path, JSON.stringify({ channels: [], plot_panes: [] }));
        window.browsePath = path;
    }, first);
    await page.keyboard.press("Control+o");
    await entries.first().waitFor({ state: "attached" });
    await page.evaluate(path => { window.savePath = path; }, second);
    await project.click();
    await page.locator('[data-action="save-as-project"]').click();
    assert.deepEqual(await history(), [second, first]);
    await page.reload();
    await ready();
    await project.click();
    await opener.hover();
    assert.deepEqual(await entries.locator(".recent-directory").allInnerTexts(), ["C:\\Lab\\", "/projects/"]);
    assert.deepEqual(await entries.locator("span:first-child").allTextContents(), ["bench.canvaz", "shop\\bench.canvaz"]);
    await opener.press("ArrowRight");
    assert.equal(await entries.first().evaluate(button => button.matches(":focus")), true);
    await page.keyboard.press("ArrowLeft");
    assert.equal(await opener.getAttribute("aria-expanded"), "false");
    await page.keyboard.press("Enter");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    assert.equal(await current(), first);
    assert.deepEqual(await history(), [first, second]);
    await page.evaluate(path => { window.delayProjectLoad = path; }, second);
    await project.click();
    await opener.hover();
    await entries.last().click();
    await page.waitForFunction(() => typeof window.finishProjectLoad === "function");
    const backendResets = await page.evaluate(() => window.backendResets);
    await project.click();
    await opener.hover();
    const clearRecent = page.locator('[data-action="clear-recent"]');
    assert.equal(await clearRecent.isDisabled(), true, "a pending open could repopulate cleared history");
    const competingActions = page.locator("#menu-project .menu-action:not(#open-recent)");
    assert.equal(await competingActions.evaluateAll(buttons => buttons.every(button => button.disabled)), true,
        "project commands must not appear available during a pending load");
    const original = await page.evaluate(path => sessionStorage.getItem(path), first);
    await page.keyboard.press("Control+s");
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(path => sessionStorage.getItem(path), first), original);
    assert.equal(await page.evaluate(() => window.backendResets), backendResets);
    assert.equal(await current(), first);
    await page.evaluate(() => {
        window.delayProjectLoad = undefined;
        window.finishProjectLoad();
    });
    await page.waitForFunction(path => sessionStorage.getItem("/mock/last-project.txt") === path, second);
    assert.equal(await clearRecent.isEnabled(), true);
    assert.equal(await competingActions.evaluateAll(buttons => buttons.every(button => !button.disabled)), true);
    await project.click();
    await opener.hover();
    await entries.last().click();
    await page.waitForFunction(path => sessionStorage.getItem("/mock/last-project.txt") === path, first);
    await project.click();
    await opener.hover();
    await page.keyboard.press("Escape");
    assert.equal(await project.getAttribute("aria-expanded"), "false");
    await page.evaluate(path => sessionStorage.removeItem(path), second);
    await project.click();
    await opener.hover();
    await entries.last().click();
    const warning = page.getByRole("dialog", { name: "Project file not found" });
    const keep = warning.getByRole("button", { name: "Keep in list" });
    await warning.waitFor();
    assert.equal(await warning.locator("p").innerText(), `Remove “${second}” from Open Recent?`);
    assert.equal(await keep.evaluate(button => button.matches(":focus")), true);
    await keep.click();
    assert.deepEqual(await history(), [first, second]);
    assert.equal(await current(), first);
    await project.click();
    await opener.hover();
    await entries.last().click();
    await warning.getByRole("button", { name: "Remove from Open Recent" }).click();
    await entries.nth(1).waitFor({ state: "detached" });
    assert.deepEqual(await history(), [first]);
    assert.equal(await current(), first);
    assert.equal(await page.locator("#log-entries .log-error").filter({ hasText: /Project not found|Load error/ }).count(), 0);
    await page.evaluate(() => { window.readOnlyPreferences = true; });
    await project.click();
    await opener.hover();
    await clearRecent.click();
    assert.equal(await opener.isDisabled(), true);
    assert.equal(await page.locator("#log-entries .log-warn").filter({ hasText: /could not save recent projects/i }).count(), 1,
        "clearing history must warn if old paths can return on restart");
    await page.reload();
    await ready();
    assert.deepEqual(await history(), [first]);
    await project.click();
    await opener.hover();
    await clearRecent.click();
    await page.reload();
    await ready();
    assert.equal(await opener.isDisabled(), true);
    assert.equal(await current(), first);
    await page.keyboard.press("Control+s");
    await entries.first().waitFor({ state: "attached" });
    assert.deepEqual(await history(), [first]);
    // At 200% zoom in the minimum window, long paths and a full list must fit.
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 450, height: 300 });
    await page.evaluate(() => {
        const paths = Array.from({ length: 11 }, (_, i) => "/long-folder/".repeat(10) + i + ".canvaz");
        sessionStorage.setItem("/mock/preferences.json", JSON.stringify({ recentProjects: [null, paths[0], ...paths] }));
    });
    await page.reload();
    await ready();
    await project.click();
    await opener.hover();
    assert.equal(await entries.count(), 10);
    assert.equal(await page.locator("#recent-projects").evaluate(menu => {
        const bounds = menu.getBoundingClientRect();
        return bounds.right <= innerWidth && bounds.bottom <= innerHeight && menu.scrollWidth === menu.clientWidth;
    }), true);
    // Clicking the scrollable panel outside a button must keep the flyout open.
    await page.locator("#recent-projects").click({ position: { x: 2, y: 2 } });
    assert.equal(await opener.getAttribute("aria-expanded"), "true");
    await opener.press("ArrowRight");
    await page.keyboard.press("End");
    assert.equal(await page.locator('[data-action="clear-recent"]').evaluate(button => button.matches(":focus")), true);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await project.click();
    await opener.hover();
    assert.equal(await page.locator("#recent-projects").evaluate(menu => menu.scrollTop), 0,
        "reopening the list should show the newest project");
    await page.setViewportSize(viewport);
    console.log("Recent projects, keyboard navigation, missing files and clearing history passed.");
}
