import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

// Run after npm run build. Install Playwright without changing the lockfile:
// npm install --no-save --package-lock=false playwright
// npx playwright install chromium
// node tests/accessibility.browser.mjs
// Tauri IPC is mocked.
const server = createServer(async (req, res) => {
    try {
        const path = req.url === "/" ? "index.html" : req.url.slice(1);
        const body = await readFile(new URL(`../dist/${path}`, import.meta.url));
        res.setHeader("Content-Type", path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "text/html");
        res.end(body);
    } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
let browser;
try {
    const windowCapability = JSON.parse(await readFile(new URL("../src-tauri/capabilities/desktop.json", import.meta.url), "utf8"));
    // Measure real scrollbars, which Playwright hides in headless mode by default.
    browser = await chromium.launch({ headless: true, ignoreDefaultArgs: ["--hide-scrollbars"] });
    const page = await browser.newPage({ reducedMotion: "reduce", colorScheme: "light" });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(({ platforms, permissions }) => {
        const signal = { name: "Speed", message_id: 123, message_name: "Engine", start_bit: 0, length: 8,
            little_endian: true, signed: false, factor: 1, offset: 0, min: 0, max: 255, unit: "km/h", enum_values: [] };
        const dbc = { nodes: ["ECU"], messages: { 123: { id: 123, key: 123, name: "Engine", transmitter: "ECU", length: 8, signals: [signal] } } };
        const callbacks = new Map();
        const customWindow = sessionStorage.getItem("customWindow") === "true";
        const platform = sessionStorage.getItem("windowPlatform") ?? "linux";
        window.__CANVAZ_THEME__ = sessionStorage.getItem("startupTheme") ?? "dark";
        window.backgrounds = {};
        const nativeResize = sessionStorage.getItem("nativeResize") === "true";
        const windowControls = new Set(["close", "minimize", "start_dragging", "start_resize_dragging", "toggle_maximize"]);
        let fdTimingRequests = 0;
        let windowMaximized = false;
        window.zoomFactors = [];
        window.windowActions = [];
        window.preferenceWrites = [];
        window.projectPickerCalls = 0;
        window.__TAURI_INTERNALS__ = {
            metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
            transformCallback: handler => {
                const id = callbacks.size + 1;
                callbacks.set(id, handler);
                return id;
            },
            invoke: async (command, args) => {
                const operation = command.replace("plugin:window|", "");
                if (windowControls.has(operation) && (!platforms.includes(platform)
                    || !permissions.includes(`core:window:allow-${operation.replaceAll("_", "-")}`))) {
                    throw new Error(`Window control ${operation} is not permitted on ${platform}`);
                }
                if (command === "plugin:window|is_decorated") return !customWindow;
                if (command === "plugin:window|set_background_color" || command === "plugin:webview|set_webview_background_color") {
                    const [layer, operation] = command.slice(7).split("|");
                    if (!permissions.includes(`core:${layer}:allow-${operation.replaceAll("_", "-")}`)) {
                        throw new Error(`Missing permission for ${command}`);
                    }
                    window.backgrounds[layer] = args.color;
                    return null;
                }
                if (command === "has_native_window_resize") return nativeResize;
                if (command === "plugin:window|is_maximized") return windowMaximized;
                if (command === "plugin:window|start_resize_dragging") { window.windowActions.push(args.value); return null; }
                if (command === "plugin:window|minimize") { window.windowActions.push("minimize"); return null; }
                if (command === "plugin:window|toggle_maximize") {
                    window.windowActions.push("toggle_maximize");
                    windowMaximized = !windowMaximized;
                    return null;
                }
                if (command === "plugin:window|close") {
                    window.windowActions.push("close");
                    return window.requestNativeClose();
                }
                if (command === "plugin:event|listen" && args.event === "tauri://close-requested") {
                    window.requestNativeClose = () => callbacks.get(args.handler)({ id: 1, event: args.event });
                    return 1;
                }
                if (command === "plugin:event|listen" && args.event === "can-frame-batch") {
                    window.emitFrames = payload => callbacks.get(args.handler)({ id: 2, event: args.event, payload });
                    return 2;
                }
                if (command === "plugin:window|destroy") {
                    window.destroyedWith = window.preferenceWrites.at(-1);
                    return null;
                }
                if (command === "plugin:webview|set_webview_zoom") {
                    window.zoomFactors.push(args.value);
                    return null;
                }
                if (command === "write_text_file" && args.path.endsWith("/preferences.json")) {
                    const prefs = JSON.parse(args.content);
                    if (window.holdZoomWrite && prefs.interfaceZoomPercent === 110) {
                        await new Promise(resolve => { window.finishZoomWrite = resolve; });
                    }
                    window.preferenceWrites.push(prefs);
                    sessionStorage.setItem("preferences", args.content);
                    return null;
                }
                if (command === "list_can_interfaces") return [
                    { name: "vcan0", backend: "socketcan" },
                    { name: "Kvaser test channel", backend: "kvaser", capabilities: { fd: true, external_timing: false } },
                ];
                if (command === "timing_options") {
                    if (args.name !== "Kvaser test channel" || args.backend !== "kvaser" || args.bitrate !== 500000) {
                        throw new Error("Timing options used the wrong channel or nominal bitrate");
                    }
                    if (args.mode === "classical") {
                        return [{ clock_hz: 8000000, nominal: { bitrate: 500000, brp: 1, tseg1: 13, tseg2: 2, sjw: 1 }, data: null }];
                    }
                    if (args.mode !== "fd" || args.dataBitrate !== 3000000) {
                        throw new Error("Timing options used the wrong channel or bitrates");
                    }
                    if (args.timing.nominal?.sample_point === 875) {
                        throw "CANlib did not report the controller clock for this channel";
                    }
                    if (args.timing.nominal?.sjw === 99) return [];
                    const options = [
                        { clock_hz: 60000000, nominal: { bitrate: 500000, brp: 2, tseg1: 47, tseg2: 12, sjw: 4 },
                            data: { bitrate: 3000000, brp: 1, tseg1: 15, tseg2: 4, sjw: 2 } },
                        { clock_hz: 60000000, nominal: { bitrate: 500000, brp: 4, tseg1: 23, tseg2: 6, sjw: 4 },
                            data: { bitrate: 3000000, brp: 2, tseg1: 7, tseg2: 2, sjw: 2 } },
                    ];
                    if (window.holdTimingOptions) {
                        window.holdTimingOptions = false;
                        return new Promise(resolve => { window.finishTimingOptions = () => resolve(options); });
                    }
                    if (window.hideSelectedTimingOption) return options.slice(0, 1);
                    // Field order can differ between a saved project and a freshly calculated option.
                    return fdTimingRequests++ === 0 ? options : options.map(({ clock_hz, nominal, data }) => ({ data, nominal, clock_hz }));
                }
                if (command === "create_channel") {
                    if (window.holdChannelRegistration) {
                        await new Promise(resolve => { window.finishChannelRegistration = resolve; });
                    }
                    return { handle: 1, backend: "socketcan", available: true };
                }
                if (command === "plugin:dialog|open") {
                    if (args.options.filters[0].extensions.includes("canvaz")) {
                        window.projectPickerCalls++;
                        return null;
                    }
                    return "keyboard.dbc";
                }
                if (command === "plugin:dialog|save") return "/mock/plot.png";
                if (command === "write_binary_file") { window.exportedPlot = args.data; return null; }
                if (command === "parse_dbc" || command === "open_channel") return dbc;
                if (command === "reload_backends") {
                    return { remapped: [{ old_handle: 1, new_handle: 1, backend: "socketcan", available: true }], first_frame_sequence: 1 };
                }
                if (command === "finish_capture_start") return { started_ms: window.captureStart = Date.now() - 25_000, capture_id: 1 };
                if (command === "get_signal_history") return window.capturedSamples ?? [];
                if (command === "uds_snapshot") return { targets: [], history: [], history_pairings: [], reads: [], settled_read_ids: [] };
                if (["get_logs", "get_frames", "get_bus_stats"].includes(command)) return [];
                if (command === "get_version") return "dev";
                if (command === "update_channel") return "github";
                if (command === "get_app_data_dir") return "/mock";
                if (command === "read_text_file" && args.path.endsWith("/preferences.json")) {
                    return new Promise(resolve => {
                        window.finishPreferenceLoad = () => resolve(sessionStorage.getItem("preferences") ?? '{"interfaceZoomPercent":150,"sidebarWidth":340}');
                    });
                }
                if (command === "load_project") {
                    return new Promise((_, reject) => {
                        window.finishSessionLoad = () => reject(new Error("No saved session"));
                    });
                }
                if (command === "read_text_file") throw new Error("No saved data");
                if (command === "trace_timing") return { rows: [], limited: false };
                return null;
            },
        };
    }, windowCapability);
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => window.finishPreferenceLoad);
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), "dark");
    const openProjectAction = page.locator('[data-action="open-project"]');
    assert.equal(await openProjectAction.isDisabled(), true, "projects cannot be opened before startup restores the session");
    for (const id of ["btn-add-channel", "btn-reload-backends", "btn-app-run"]) {
        assert.equal(await page.locator(`#${id}`).isDisabled(), true, `${id} waits for session restore`);
    }
    await page.keyboard.press("Control+o");
    assert.equal(await page.evaluate(() => window.projectPickerCalls), 0);
    await page.locator("#menu-view .menu-trigger").click();
    await page.locator('[data-action="zoom-in"]').click();
    await page.keyboard.press("ControlOrMeta+=");
    await page.evaluate(() => window.finishPreferenceLoad());
    await page.waitForFunction(() => window.preferenceWrites.at(-1)?.interfaceZoomPercent === 170);
    assert.deepEqual(await page.evaluate(() => window.zoomFactors), [1.5, 1.6, 1.7]);
    assert.deepEqual(await page.evaluate(() => window.preferenceWrites.at(-1)), { interfaceZoomPercent: 170, sidebarWidth: 340 });
    await page.keyboard.press("ControlOrMeta+0");
    await page.waitForFunction(() => window.finishSessionLoad);
    const addChannel = page.locator("#btn-add-channel");
    assert.equal(await addChannel.isDisabled(), true, "loading preferences does not enable channel actions early");
    await page.evaluate(() => window.finishSessionLoad());
    await page.waitForSelector(".plot-pane", { state: "attached" });
    assert.equal(await openProjectAction.isEnabled(), true);
    assert.equal(await addChannel.isEnabled(), true);
    assert.equal(await page.locator("#window-titlebar").isVisible(), false, "decorated windows use their native title bar");
    assert.equal(await page.locator("#window-resize-handles").isVisible(), false, "decorated windows use their native resize borders");
    const zoomOverlay = page.locator("#interface-zoom-overlay");
    await page.locator("#view-plot").click();
    const plotCanvas = page.locator(".plot-pane canvas").first();
    await plotCanvas.hover();
    await plotCanvas.click({ button: "middle" });
    assert.equal(await page.locator(".btn-reset-zoom").isVisible(), false, "a middle click alone does not pan");
    const plotHelp = page.getByRole("button", { name: "Plot controls" });
    assert.match(await plotHelp.getAttribute("title"), /Shift/);
    await plotHelp.click();
    await page.locator(".plot-help").waitFor();
    await plotHelp.click();
    await plotCanvas.hover();
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -120);
    await page.waitForFunction(() => window.zoomFactors.at(-1) === 1.1);
    assert.equal(await zoomOverlay.textContent(), "110%");
    assert.equal(await zoomOverlay.evaluate(element => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return Math.abs(x + width / 2 - innerWidth / 2) < 1 && Math.abs(y + height / 2 - innerHeight / 2) < 1;
    }), true);
    assert.equal(await page.locator(".btn-ylock.active").count(), 0, "Ctrl+wheel leaves the plot's Y axis alone");
    await page.mouse.wheel(0, 120);
    await page.keyboard.up("Control");
    await page.waitForFunction(() => window.zoomFactors.at(-1) === 1);
    assert.equal(await zoomOverlay.textContent(), "100%");
    await page.mouse.wheel(0, -120);
    await page.locator(".btn-ylock.active").waitFor();
    const ySpan = () => page.locator(".ylock-inputs").evaluate(el =>
        el.querySelector(".ylock-max").valueAsNumber - el.querySelector(".ylock-min").valueAsNumber);
    const notchSpan = await ySpan();
    await plotCanvas.dblclick();
    assert.equal(await page.locator(".btn-ylock.active").count(), 0, "double-tap restores auto-scale");
    await plotCanvas.dispatchEvent("wheel", { deltaX: 20, deltaY: 0 });
    assert.equal(await page.locator(".btn-ylock.active").count(), 0, "horizontal scrolling leaves the Y axis alone");
    await plotCanvas.evaluate(canvas => {
        const { x, y } = canvas.getBoundingClientRect();
        const scroll = deltaY => canvas.dispatchEvent(new WheelEvent("wheel", { deltaY, clientX: x + 70, clientY: y + 60 }));
        for (let i = 0; i < 12; i++) scroll(-10);
    });
    assert.ok(Math.abs((await ySpan()) - notchSpan) < 0.00001, "small trackpad deltas accumulate like one wheel notch");
    await page.locator(".ylock-min").fill("-20");
    await page.locator(".ylock-max").fill("80");
    await page.locator(".ylock-max").blur();
    await plotCanvas.dispatchEvent("wheel", { deltaMode: 1, deltaY: -3 });
    assert.ok(Math.abs((await ySpan()) - 85) < 0.00001);
    await plotCanvas.dblclick();
    assert.equal(await ySpan(), 100, "reset preserves manually entered Y limits");
    await page.locator(".btn-ylock.active").click();
    await zoomOverlay.waitFor({ state: "hidden" });
    await page.locator("#view-trace").click();
    async function focusControl(selector) {
        await page.locator(selector).first().focus();
        await focused(selector);
    }
    async function focused(selector) {
        try { await page.waitForFunction(s => document.activeElement?.matches(s), selector, { timeout: 3000 }); }
        catch (error) { console.error(await page.evaluate(() => ({ active: document.activeElement?.outerHTML, tree: document.getElementById("dbc-tree")?.innerHTML }))); throw error; }
    }
    // At the minimum supported size, the form body scrolls and its actions stay visible.
    await page.setViewportSize({ width: 900, height: 600 });
    await focusControl("#btn-add-channel");
    await page.keyboard.press("Tab");
    await focused("#signal-search");
    await focusControl("#btn-add-channel");
    await page.keyboard.press("Enter");
    await focused("#select-iface");
    await page.locator(".channel-dialog-header").hover();
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -120);
    await page.keyboard.up("Control");
    await page.waitForFunction(() => document.getElementById("interface-zoom-overlay").textContent === "110%");
    assert.equal(await zoomOverlay.evaluate(element => element.matches(":popover-open")), true);
    assert.equal(await zoomOverlay.evaluate(element => element.closest("dialog")?.id), "dialog-channel");
    await focused("#select-iface");
    await zoomOverlay.evaluate(element => element.hidePopover());
    await page.keyboard.press("Control+0");
    await page.waitForFunction(() => window.zoomFactors.at(-1) === 1);
    assert.equal(await zoomOverlay.evaluate(element => element.matches(":popover-open")), true,
        "zoom feedback reopens if the browser closed the popover");
    await page.keyboard.press("ArrowDown");
    await focusControl("#advanced-timing > summary");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#timing-options-rows tr");
    assert.equal(await page.locator("#timing-options-rows td").nth(1).textContent(), "8 (reference)");
    await focusControl("#advanced-timing > summary");
    await page.keyboard.press("Enter");

    await focusControl("#select-can-mode");
    await page.keyboard.press("End");
    await focusControl("#select-data-bitrate");
    const dataRate = page.locator("#select-data-bitrate");
    assert.equal(await dataRate.inputValue(), "2000000");
    assert.equal(await dataRate.locator('option[value="auto"]').count(), 0);
    await page.keyboard.press("End");
    assert.equal(await dataRate.inputValue(), "custom");
    await focusControl("#input-data-bitrate-custom");
    await page.keyboard.type("3000000");
    await dataRate.focus();
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    assert.equal(await dataRate.inputValue(), "2000000");
    assert.equal(await page.locator("#input-data-bitrate-custom").isVisible(), false);
    await focusControl("#select-bitrate");
    await page.keyboard.press("End");
    await focusControl("#input-bitrate-custom");
    await page.keyboard.type("500000");
    await focusControl("#select-data-bitrate");
    await page.keyboard.press("End");
    assert.equal(await page.locator("#input-data-bitrate-custom").inputValue(), "3000000");

    await focusControl("#advanced-timing > summary");
    const channelDialog = page.locator("#dialog-channel");
    const actions = page.locator(".channel-dialog-footer");
    const collapsedBounds = await channelDialog.boundingBox();
    await page.keyboard.press("Enter");
    await page.waitForSelector("#advanced-timing[open] #input-data-sample-point");
    await page.waitForSelector("#timing-options-rows tr");
    const expandedBounds = await channelDialog.boundingBox();
    const actionsBounds = await actions.boundingBox();
    assert.equal(expandedBounds.width, collapsedBounds.width);
    assert.ok(expandedBounds.height > collapsedBounds.height);
    assert.ok(actionsBounds.y + actionsBounds.height <= expandedBounds.y + expandedBounds.height);
    assert.equal(await page.locator(".channel-dialog-body").evaluate(body => body.scrollWidth <= body.clientWidth), true,
        "the table stays inside the scrollable body without overflowing the dialog");
    const timingRows = page.locator("#timing-options-rows tr");
    assert.equal(await timingRows.count(), 2);
    await page.setViewportSize({ width: 450, height: 300 });
    const timingScroll = page.locator(".timing-table-scroll");
    assert.ok(await timingScroll.evaluate(el => el.scrollWidth > el.clientWidth));
    await timingScroll.focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await timingScroll.evaluate(el => new Promise(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(el.scrollLeft)));
    })), 0, "ArrowRight does not scroll a focused container");
    await page.setViewportSize({ width: 900, height: 600 });
    assert.equal(await timingRows.first().locator("td").nth(3).textContent(), "80.00%");
    await focusControl("#select-timing-options-phase");
    await page.keyboard.press("End");
    assert.match(await timingRows.first().locator("td").nth(2).textContent(), /3.000.000/);
    assert.equal(await timingRows.locator("input:checked").count(), 0, "viewing options keeps automatic timing");
    await focusControl('#timing-options-rows input');
    await page.keyboard.press("Space");
    await timingRows.nth(1).locator("td").nth(2).click();
    await focused("#timing-options-rows tr:nth-child(2) input");
    assert.equal(await timingRows.nth(1).locator("input").isChecked(), true);
    await page.keyboard.press("ArrowUp");
    assert.equal(await timingRows.first().locator("input").isChecked(), true);
    await page.keyboard.press("ArrowDown");
    assert.equal(await timingRows.nth(1).locator("input").isChecked(), true);
    assert.equal(await page.locator("#advanced-timing-status").textContent(), "Calculated option selected");
    await focusControl("#advanced-timing > summary");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#advanced-timing:not([open])");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#timing-options-results:not([hidden])");
    assert.equal(await timingRows.nth(1).locator("input").isChecked(), true);
    await page.evaluate(() => { window.holdTimingOptions = true; });
    await page.locator("#advanced-timing > summary").click();
    await page.waitForSelector("#advanced-timing:not([open])");
    await page.locator("#advanced-timing > summary").click();
    await page.waitForFunction(() => window.finishTimingOptions);
    await page.evaluate(() => { window.hideSelectedTimingOption = true; });
    await page.locator("#btn-channel-apply").click();
    await page.waitForFunction(() => document.getElementById("advanced-timing-status").textContent === "Selected option unavailable", null, { timeout: 1500 });
    assert.equal(await channelDialog.isVisible(), true);
    assert.match(await page.locator("#error-can-timing").textContent(), /choose another option or clear/i);
    await page.evaluate(() => window.finishTimingOptions());
    await page.waitForSelector("#timing-options-results:not([hidden])");
    assert.equal(await page.locator("#advanced-timing-status").textContent(), "Selected option unavailable");
    assert.equal(await timingRows.count(), 1);
    await focusControl("#btn-clear-timing-option");
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("#advanced-timing-status").textContent(), "Automatic");
    await page.evaluate(() => { window.hideSelectedTimingOption = false; });
    await focusControl("#select-timing-options-phase");
    await page.keyboard.press("Home");
    assert.equal(await timingRows.locator("input:checked").count(), 0, "phase changes preserve a cleared selection");
    await focusControl("#input-nominal-sjw");
    await page.keyboard.type("99");
    await page.waitForFunction(() => document.getElementById("timing-options-status").textContent.includes("No options match"));
    assert.equal(await page.locator("#timing-options-results").isVisible(), false);
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.press("Backspace");
    await page.waitForSelector("#timing-options-rows tr");
    await focusControl("#input-nominal-sample-point");
    await page.keyboard.type("87.5");
    await page.waitForSelector("#timing-options-status strong");
    const timingStatus = await page.locator("#timing-options-status").innerText();
    assert.match(timingStatus, /The timing table can’t be shown for this interface/);
    assert.match(timingStatus, /CANlib did not report the controller clock/);
    assert.match(timingStatus, /enter a sample point or SJW above.*blank for automatic timing/);
    assert.equal(await page.locator("#timing-options-results").isVisible(), false);
    await focused("#input-nominal-sample-point");
    await focusControl("#advanced-timing > summary");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#advanced-timing:not([open])");
    assert.deepEqual(await channelDialog.boundingBox(), collapsedBounds);
    await page.keyboard.press("Escape");
    await focused("#btn-add-channel");
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.keyboard.press("Enter");
    await focused("#select-iface");

    await focusControl("#input-channel-name");
    await page.keyboard.type("Keyboard CAN");
    await focusControl("#btn-browse-dbc");
    await page.keyboard.press("Enter");
    await focusControl("#btn-channel-apply");
    await page.evaluate(() => { window.holdChannelRegistration = true; });
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.finishChannelRegistration);
    await page.keyboard.press("Escape");
    assert.equal(await channelDialog.isVisible(), true, "an in-flight channel save keeps the project behind the dialog");
    assert.equal(await page.locator("#btn-channel-cancel").isDisabled(), true);
    await page.keyboard.press("Control+o");
    assert.equal(await page.evaluate(() => window.projectPickerCalls), 0);
    await page.evaluate(() => { window.holdChannelRegistration = false; window.finishChannelRegistration(); });
    await focused("#btn-add-channel");
    await page.waitForSelector(".msg-group");
    assert.match(await page.locator(".ch-name").textContent(), /Keyboard CAN/);
    await focusControl(".btn-edit-ch");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#dialog-channel[open]");
    await page.keyboard.press("Escape");
    await focused(".btn-edit-ch");
    await focusControl(".ecu-summary");
    await page.keyboard.press("ArrowLeft");
    assert.equal(await page.locator(".ecu-group").evaluate(el => el.open), false);
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowDown");
    await focused(".msg-group > summary");
    await page.keyboard.press("ArrowRight");
    await page.waitForSelector(".signal-row");
    await page.keyboard.press("ArrowDown");
    await focused(".signal-row");
    await page.keyboard.press("p");
    await page.keyboard.press("s");
    assert.equal(await page.locator("#view-trace").getAttribute("aria-selected"), "true");
    await focusControl("#view-trace");
    await page.keyboard.press("ArrowRight");
    await focused("#view-statistics");
    await page.getByRole("region", { name: "Message Timing" }).waitFor();
    assert.equal(await page.locator("#timing-status").textContent(), "No data frames");
    await page.keyboard.press("ArrowRight");
    await focused("#view-diagnostics");
    assert.equal(await page.locator("#view-diagnostics").getAttribute("aria-selected"), "true");
    await page.keyboard.press("ArrowRight");
    const plotArea = page.locator("#plot-panes-container");
    const firstPlot = plotArea.locator(".plot-pane").first();
    const cursorButton = firstPlot.locator(".btn-cursors");
    await cursorButton.click();
    await focusControl(".signal-row");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".signal-row.in-plot");
    assert.equal(await page.locator("#view-plot").getAttribute("aria-selected"), "true");
    await focused(".signal-row");
    assert.match(await firstPlot.locator(".cursor-readout").innerText(), /Speed/, "adding a signal refreshes the active readout");
    assert.equal(await firstPlot.locator(".pane-header .legend-item").innerText(), "Speed");
    await cursorButton.click();
    const chart = await firstPlot.locator("canvas").boundingBox();
    const chartY = chart.y + chart.height / 2;
    await page.mouse.move(chart.x + chart.width * 0.2, chartY);
    await page.mouse.down();
    await page.mouse.move(chart.x + chart.width * 0.7, chartY, { steps: 5 });
    await page.mouse.up();
    await firstPlot.locator(".btn-reset-zoom").waitFor();
    await page.locator(".signal-row").dragTo(page.locator("#drop-zone-new"));
    const secondPlot = plotArea.locator(".plot-pane").nth(1);
    assert.equal(await secondPlot.locator(".btn-reset-zoom").isVisible(), true);
    // With no samples, the initial cursor separation is 40% of the visible time range.
    await secondPlot.locator(".btn-cursors").click();
    const zoomedDelta = await secondPlot.locator(".cr-head").innerText();
    assert.match(zoomedDelta, /Δt 1[12]\.\d+ s/, "the new plot inherits the zoomed window");
    assert.equal(await firstPlot.locator(".cr-head").innerText(), zoomedDelta);
    await secondPlot.locator(".btn-reset-zoom").click();
    assert.equal(await plotArea.locator(".btn-reset-zoom:visible").count(), 0);
    await cursorButton.click();
    await cursorButton.click();
    assert.match(await secondPlot.locator(".cr-head").innerText(), /Δt 24\.000 s/, "reset restores the full minute");
    // Locate the painted handle on a chart, including where to grab it.
    const cursorPosition = async (index, maxX, color = [250, 204, 21]) => (await page.waitForFunction(({ index, maxX, color }) => {
        const canvas = document.querySelectorAll(".plot-pane canvas")[index];
        const bounds = canvas.getBoundingClientRect();
        if (Math.abs(canvas.height - bounds.height) > 1) return;
        const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
        const matches = offset => data[offset] === color[0] && data[offset + 1] === color[1]
            && data[offset + 2] === color[2] && data[offset + 3] === 255;
        for (let i = 0; i < data.length; i += 4) {
            const column = (i / 4) % canvas.width;
            if (column + 11 >= canvas.width) continue;
            if (!matches(i) || !matches(i + 11 * 4)) continue;
            const x = bounds.left + column + 6;
            if (maxX === undefined || x < maxX) return {
                x, y: bounds.top + bounds.height / 2, handleY: bounds.top + Math.floor(i / 4 / canvas.width) + 4,
            };
        }
    }, { index, maxX, color })).jsonValue();
    const cursor = await cursorPosition(1);
    const upperCursor = await cursorPosition(0);
    await page.keyboard.down("Shift");
    await page.mouse.move(cursor.x, cursor.y);
    await page.mouse.down();
    await page.mouse.move(cursor.x + 60, cursor.y, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.up("Shift");
    assert.ok(Math.abs((await cursorPosition(1)).x - cursor.x - 60) <= 1, "Shift pans even on top of a cursor");
    assert.ok(Math.abs((await cursorPosition(0)).x - upperCursor.x - 60) <= 1, "both time axes pan together");
    assert.match(await secondPlot.locator(".cr-head").innerText(), /Δt 24\.000 s/);
    await plotCanvas.dblclick();
    assert.equal((await cursorPosition(1)).x, cursor.x, "reset restores both axes");
    await page.mouse.move(cursor.x, cursor.y);
    await page.mouse.down();
    await page.mouse.move(cursor.x + 90, cursor.y, { steps: 4 });
    await page.mouse.up();
    await page.waitForFunction(() => Array.from(document.querySelectorAll(".cr-head"))
        .every(head => !head.textContent.includes("24.000 s")));
    assert.equal(await firstPlot.locator(".cr-head").innerText(), await secondPlot.locator(".cr-head").innerText());
    assert.equal(await plotArea.locator(".btn-reset-zoom:visible").count(), 0, "dragging a cursor does not zoom");
    await cursorButton.click();
    assert.equal(await plotArea.locator(".cursor-readout:visible").count(), 0);
    async function checkPlotLayout(count) {
        const heights = await plotArea.locator(".plot-pane").evaluateAll(panes => panes.map(pane => pane.clientHeight));
        assert.equal(heights.length, count);
        assert.ok(await plotArea.evaluate(area => area.scrollHeight === area.clientHeight),
            `${count} plots and the drop zone fit without scrolling`);
        assert.ok(Math.max(...heights) - Math.min(...heights) <= 1, "plots share the available height evenly");
        return heights[0];
    }
    const heightWithTwo = await checkPlotLayout(2);
    await page.locator(".signal-row").dragTo(page.locator("#drop-zone-new"));
    const heightWithThree = await checkPlotLayout(3);
    assert.ok(heightWithThree < heightWithTwo, "adding a third plot shrinks existing plots");
    const divider = plotArea.getByRole("separator").first();
    const grip = await divider.boundingBox();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2 + 32, { steps: 4 });
    await page.mouse.up();
    const heights = () => plotArea.locator(".plot-pane").evaluateAll(panes => panes.map(pane => pane.clientHeight));
    const resized = await heights();
    assert.ok(resized[0] > heightWithThree + 25 && resized[1] < heightWithThree - 25);
    assert.ok(Math.abs(resized[2] - heightWithThree) <= 1, "only neighboring plots resize");
    await divider.dblclick();
    await checkPlotLayout(3);
    await divider.press("ArrowUp");
    assert.ok((await heights())[0] < heightWithThree);
    await divider.press("Enter");
    await checkPlotLayout(3);
    await plotArea.locator(".btn-close-pane").last().click();
    assert.equal(await checkPlotLayout(2), heightWithTwo, "closing a plot gives its space back to the remaining plots");
    // Wrapped toolbars and legends must leave room for every chart. These
    // viewports correspond to 100%, 150% and 200% zoom in a 900 x 600 window.
    for (const [width, height] of [[900, 600], [600, 400], [450, 300]]) {
        await page.setViewportSize({ width, height });
        const plotsFit = await page.locator(".plot-pane").evaluateAll(panes => panes.every(pane => {
            const chart = pane.querySelector("canvas").getBoundingClientRect();
            return chart.height >= 80 && chart.bottom <= pane.getBoundingClientRect().bottom;
        }));
        assert.ok(plotsFit, `multiple plots retain usable chart space at ${width}px`);
        await page.locator("#drop-zone-new").scrollIntoViewIfNeeded();
        assert.ok(await page.locator("#drop-zone-new").evaluate(zone => {
            const bounds = zone.getBoundingClientRect();
            const container = zone.parentElement.getBoundingClientRect();
            return bounds.top >= container.top && bounds.bottom <= container.bottom;
        }), "the new-plot drop zone remains reachable below the plots");
    }
    await page.locator(".plot-pane .btn-close-pane").last().click();
    assert.equal(await page.locator(".plot-pane").count(), 1);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.locator(".signal-row").focus();
    await focusControl("#view-plot");
    await page.keyboard.press("ArrowRight");
    await focusControl(".signal-row");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".sim-msg-name");
    assert.equal(await page.locator(".sim-msg-name").textContent(), "Engine");
    assert.equal(await page.locator("#view-simulate").getAttribute("aria-selected"), "true");
    await focusControl("#view-simulate");
    await page.keyboard.press("Home");
    await focused("#view-trace");
    assert.equal(await page.locator("#view-trace").getAttribute("aria-selected"), "true");
    await focusControl(".trace-filter-button");
    await page.keyboard.press("Enter");
    await page.waitForSelector('.ctx-menu[role="dialog"]');
    await page.keyboard.press("Escape");
    await focused(".trace-filter-button");
    await focusControl('th[data-col="format"] .trace-filter-button');
    await page.keyboard.press("Enter");
    await page.waitForSelector('.ctx-menu[aria-label="Format filter"]');
    assert.equal(await page.locator('.ctx-menu input[type="checkbox"]').count(), 8);
    assert.equal(await page.getByRole("checkbox", { name: "ISO-TP", exact: true }).isChecked(), true);
    await page.getByRole("button", { name: "None", exact: true }).focus();
    await page.keyboard.press("Enter");
    const formatChip = page.locator('[data-criterion="format"]');
    assert.equal(await formatChip.getByRole("button", { name: "Format: None", exact: true }).getAttribute("aria-pressed"), "true");
    await page.getByRole("checkbox", { name: "CAN", exact: true }).focus();
    await page.keyboard.press("Space");
    const formatFilter = formatChip.getByRole("button", { name: "Format: CAN", exact: true });
    assert.equal(await formatFilter.getAttribute("aria-pressed"), "true");
    await page.keyboard.press("Escape");
    await focused('th[data-col="format"] .trace-filter-button');
    assert.equal(await page.locator('th[data-col="format"] .trace-filter-button').getAttribute("aria-label"), "Filter Format: active");
    await focusControl('[data-criterion="format"] .trace-filter-chip-toggle');
    await page.keyboard.press("Space");
    assert.equal(await formatFilter.getAttribute("aria-pressed"), "false");
    await focused('[data-criterion="format"] .trace-filter-chip-toggle');
    assert.equal(await page.locator('th[data-col="format"] .trace-filter-button').getAttribute("aria-label"), "Filter Format: off");
    await page.keyboard.press("Space");
    assert.equal(await formatFilter.getAttribute("aria-pressed"), "true");
    await page.keyboard.press("Tab");
    await focused('[data-criterion="format"] .trace-filter-chip-remove');
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("#trace-filter-summary").isVisible(), false);
    assert.equal(await page.locator('th[data-col="format"] .trace-filter-button').getAttribute("aria-label"), "Filter Format: not filtered");
    await page.locator(".btn-edit-ch").click();
    await page.locator("#select-can-mode").selectOption("fd");
    await page.locator("#select-protocol").selectOption("j1939");
    await page.locator("#input-listen-only").check();
    await page.locator("#btn-channel-apply").click();
    await page.waitForSelector("#dialog-channel:not([open])", { state: "attached" });
    assert.equal(await page.locator(".channel-item .ch-status").textContent(), "Listen-only");
    assert.doesNotMatch(await page.locator(".channel-item").innerText(), /\bFD\b|J1939|\d+k\b/);
    // At 100%, 150% and 200% zoom a 900 × 600 window has these CSS viewport sizes.
    for (const [width, height] of [[900, 600], [600, 400], [450, 300]]) {
        await page.setViewportSize({ width, height });
        const channelActionsFit = await page.locator(".channel-item").evaluate(row => {
            const bounds = row.getBoundingClientRect();
            return [".ch-name", ".ch-details", ".btn-edit-ch", ".btn-toggle-ch"].every(selector => {
                const rect = row.querySelector(selector).getBoundingClientRect();
                if (!rect.width || rect.right > bounds.right) return false;
                if (!selector.startsWith(".btn-")) return true;
                return Math.abs(rect.top + rect.height / 2 - (bounds.top + bounds.height / 2)) <= 1;
            });
        });
        assert.ok(channelActionsFit, `channel controls fit and are vertically centered at ${width}px`);
    }
    await page.evaluate(() => {
        const stats = document.getElementById("bus-stats");
        for (let i = 0; i < 4; i++) {
            const chip = document.createElement("span");
            chip.className = "bus-chip";
            const name = document.createElement("span");
            name.className = "bus-chip-name";
            name.textContent = `KVASER VIRTUALcan channel ${i}`;
            chip.append(name, "12.5% 1234/s");
            stats.append(chip);
        }
        const tx = document.getElementById("sim-tx-status");
        tx.style.display = "inline-flex";
        document.getElementById("sim-tx-text").textContent = "3 periodic TX";
    });
    await page.setViewportSize({ width: 1280, height: 720 });
    assert.ok(await page.locator("#bus-stats").evaluate(stats =>
        stats.scrollWidth <= stats.clientWidth && [...stats.querySelectorAll(".bus-chip-name")].every(name =>
            name.scrollWidth <= name.clientWidth)), "the footer shows full channel names when there is room");
    await page.setViewportSize({ width: 450, height: 300 });
    const footer = await page.evaluate(() => {
        const stats = document.getElementById("bus-stats");
        const tx = document.getElementById("sim-tx-status");
        stats.scrollLeft = stats.scrollWidth;
        const result = {
            scrolled: stats.scrollLeft > 0,
            lastChipRight: stats.lastElementChild.getBoundingClientRect().right,
            statsRight: stats.getBoundingClientRect().right,
            txRight: tx.getBoundingClientRect().right,
        };
        stats.replaceChildren();
        tx.style.display = "none";
        return result;
    });
    assert.ok(footer.scrolled && footer.lastChipRight <= footer.statsRight + 1 && footer.txRight <= 450,
        `every bus chip is reachable and the simulator status stays visible at high zoom (${JSON.stringify(footer)})`);
    await page.locator("#select-window").selectOption("custom");
    await page.evaluate(() => {
        const recording = document.getElementById("recording-status");
        recording.hidden = false;
        recording.textContent = "● Recording · 123,456 frames · 345.00 MB · Stop";
    });
    for (const id of ["input-window-custom", "recording-status", "btn-show-log"]) {
        const bounds = await page.locator(`#${id}`).boundingBox();
        assert.ok(bounds.width > 0 && bounds.x + bounds.width <= 450, `${id} fits at high zoom`);
    }
    await page.evaluate(() => { document.getElementById("recording-status").hidden = true; });
    await page.locator('#btn-show-log').click();
    await page.locator('#btn-pin-log').click();
    const narrowLayout = await page.evaluate(() => {
        const bounds = id => document.getElementById(id).getBoundingClientRect();
        return { viewRight: bounds('view-simulate').right, contentRight: bounds('content').right,
            contentBottom: bounds('content').bottom, logTop: bounds('log-panel').top,
            logRight: bounds('btn-close-log').right };
    });
    assert.ok(narrowLayout.viewRight <= narrowLayout.contentRight && narrowLayout.contentRight <= 450,
        "all view tabs fit when the saved sidebar and pinned log are visible");
    assert.ok(narrowLayout.logTop >= narrowLayout.contentBottom && narrowLayout.logRight <= 450,
        "the pinned log docks below the workspace with its controls visible");
    await page.locator('#btn-close-log').click();
    const sidebar = page.locator('#sidebar');
    const resizer = await page.locator('#sidebar-resizer').boundingBox();
    const startX = resizer.x + resizer.width / 2;
    const resizeY = resizer.y + resizer.height / 2;
    await page.mouse.click(startX, resizeY);
    assert.equal(await page.evaluate(() => window.preferenceWrites.at(-1)?.sidebarWidth), 340,
        "clicking the resizer at high zoom preserves the saved sidebar width");
    await page.mouse.move(startX, resizeY);
    await page.mouse.down();
    await page.mouse.move(startX - 40, resizeY, { steps: 4 });
    await page.mouse.up();
    assert.ok((await sidebar.boundingBox()).width <= 150, "the sidebar remains resizable at high zoom");
    await page.locator('#btn-trace-cols').click();
    const columns = page.locator('.ctx-menu').filter({ hasText: 'Reset columns' });
    const columnsBounds = await columns.boundingBox();
    assert.ok(columnsBounds.x >= 0 && columnsBounds.x + columnsBounds.width <= 450
        && columnsBounds.y >= 0 && columnsBounds.y + columnsBounds.height <= 300,
    "the Columns menu and its reset action fit at high zoom");
    await columns.getByRole('button', { name: 'Reset columns' }).click();
    await page.locator('th[data-col="format"] .trace-filter-button').focus();
    await page.keyboard.press("Enter");
    const formatBounds = await page.locator('.ctx-menu[aria-label="Format filter"]').boundingBox();
    assert.ok(formatBounds.y >= 0 && formatBounds.y + formatBounds.height <= 300,
        "the whole Format filter stays inside the viewport");
    await page.keyboard.press("Escape");
    await page.locator('th[data-col="data"] .trace-filter-button').focus();
    await page.keyboard.press("Enter");
    const dataFilter = page.locator('.ctx-menu[aria-label="Data filter"]');
    const byteCount = dataFilter.getByRole("spinbutton", { name: "Bytes to check" });
    await byteCount.fill("64");
    await byteCount.blur();
    const dataFilterBounds = await dataFilter.boundingBox();
    assert.ok(dataFilterBounds.y >= 0 && dataFilterBounds.y + dataFilterBounds.height <= 300,
        "the Data filter stays inside the viewport when the byte grid grows");
    await page.setViewportSize({ width: 900, height: 600 });
    await page.keyboard.press("Escape");
    await page.locator('th[data-col="data"] .trace-filter-button').focus();
    await page.keyboard.press("Enter");
    await page.setViewportSize({ width: 450, height: 300 });
    await page.waitForFunction(() => {
        const { left, right, top, bottom } = document.querySelector('.ctx-menu[aria-label="Data filter"]').getBoundingClientRect();
        return left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight;
    }, null, { timeout: 1500 });
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 900, height: 600 });
    await focusControl("#menu-about .menu-trigger");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.waitForSelector("#dialog-about[open]");
    await page.keyboard.press("Escape");
    await focused("#menu-about .menu-trigger");
    assert.equal(await page.locator("#menu-about .menu-trigger").getAttribute("aria-expanded"), "false");

    // Both plot types should recolor in place, including when capture is paused.
    const theme = () => page.locator("html").evaluate(el => getComputedStyle(el).colorScheme);
    const viewMenu = page.locator("#menu-view .menu-trigger");
    async function chooseTheme(mode) {
        await viewMenu.click();
        await page.locator(`[data-action="theme-${mode}"]`).click();
        assert.equal(await page.locator(`[data-action="theme-${mode}"]`).getAttribute("aria-pressed"), "true");
    }
    assert.equal(await theme(), "dark", "an older preference file keeps the dark default");
    await page.locator("#select-window").selectOption("30");
    await page.locator("#btn-app-run").click();
    await page.waitForSelector("#btn-app-run.running");
    await page.evaluate(() => {
        window.capturedSamples = [8, 22].map((seconds, i) => ({ sequence: i + 1, timestamp_ms: window.captureStart + seconds * 1000, value: seconds }));
        window.emitFrames(window.capturedSamples.map(({ sequence, timestamp_ms, value }) => ({
            sequence, timestamp_ms, channel_handle: 1, can_id: 123, dbc_message_id: 123,
            is_extended: false, dlc: 8, data: [value, 0, 0, 0, 0, 0, 0, 0], direction: "rx", signals: [value, value],
        })));
    });
    await page.locator("#trace-tbody .dbc-match").click();
    await page.locator('.trace-expand-table [data-sig="Speed"]').click();
    const inlinePlot = ".te-plot canvas";
    const mainPlot = ".plot-pane:has(.legend-item) canvas";
    async function waitForCanvasColor(selector, expected, previous = []) {
        await page.waitForFunction(({ selector, expected: [r, g, b], previous: [oldR, oldG, oldB] }) => {
            const canvas = document.querySelector(selector);
            if (!canvas?.width || !canvas?.height) return false;
            const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
            let hasExpectedColor = false;
            for (let i = 0; i < data.length; i += 4) {
                if (data[i + 3] !== 255) continue;
                if (data[i] === oldR && data[i + 1] === oldG && data[i + 2] === oldB) return false;
                if (data[i] === r && data[i + 1] === g && data[i + 2] === b) hasExpectedColor = true;
            }
            return hasExpectedColor;
        }, { selector, expected, previous }, { timeout: 5000 });
    }
    await waitForCanvasColor(inlinePlot, [59, 130, 246]);
    await page.locator("#view-plot").click();
    // Let the rolling window advance between pressing and releasing the drag.
    const captureStart = await page.evaluate(() => window.captureStart);
    await page.clock.setFixedTime(captureStart + 29_000);
    await cursorButton.click();
    const beforeZoom = await cursorPosition(0);
    const liveBounds = await plotCanvas.boundingBox();
    const liveY = beforeZoom.y;
    await page.mouse.move(liveBounds.x + liveBounds.width * 0.4, liveY);
    await page.mouse.down();
    await page.clock.setFixedTime(captureStart + 34_000);
    const beforeRelease = await cursorPosition(0, beforeZoom.x - 20);
    await page.mouse.move(liveBounds.x + liveBounds.width * 0.6, liveY, { steps: 4 });
    await page.mouse.up();
    await firstPlot.locator(".btn-reset-zoom").click();
    assert.ok(Math.abs((await cursorPosition(0)).x - beforeRelease.x) <= 1,
        "reset restores the live range at the time the drag completed");
    await cursorButton.click();
    await page.locator("#btn-pause-view").click();
    for (const button of ["right", "middle", "left"]) {
        if (button === "left") await page.keyboard.down("Shift");
        await plotCanvas.hover();
        await page.mouse.down({ button });
        assert.equal(await page.locator("#pause-status").isVisible(), false, "pressing alone leaves capture live");
        const box = await plotCanvas.boundingBox();
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        await page.mouse.move(x + 2, y);
        assert.equal(await page.locator("#pause-status").isVisible(), false, "ignore slight pointer jitter");
        await page.mouse.move(x + 60, y + (button === "right" ? 20 : 0));
        assert.equal(await plotCanvas.evaluate(c => getComputedStyle(c).cursor), "grabbing");
        await page.mouse.up({ button });
        if (button === "left") await page.keyboard.up("Shift");
        assert.equal(await page.locator("#pause-status").isVisible(), true);
        assert.equal(await firstPlot.locator(".btn-reset-zoom").isVisible(), true);
        assert.equal(await firstPlot.locator(".btn-ylock.active").count(), button === "right" ? 1 : 0);
        await plotCanvas.dblclick();
        assert.equal(await firstPlot.locator(".btn-reset-zoom").isVisible(), false);
        assert.equal(await firstPlot.locator(".btn-ylock.active").count(), 0);
        if (button !== "left") await page.locator("#btn-pause-view").click();
    }
    await page.locator(".plot-pane:has(.legend-item) .btn-show-points").click();
    await page.locator(".plot-pane:has(.legend-item) .btn-cursors").click();
    await waitForCanvasColor(mainPlot, [59, 130, 246]);
    await waitForCanvasColor(mainPlot, [250, 204, 21]);
    // Zoom between the two paused samples. Both cursor lines move offscreen,
    // but their readings still belong to the frozen capture.
    const pausedBounds = await plotCanvas.boundingBox();
    const pausedY = pausedBounds.y + pausedBounds.height / 2;
    await page.mouse.move(pausedBounds.x + pausedBounds.width * 0.4, pausedY);
    await page.mouse.down();
    await page.mouse.move(pausedBounds.x + pausedBounds.width * 0.6, pausedY, { steps: 4 });
    await page.mouse.up();
    await firstPlot.locator(".btn-reset-zoom").waitFor();
    assert.match(await firstPlot.locator(".cursor-readout").innerText(), /\+14\.00 km\/h/);
    await firstPlot.locator(".btn-reset-zoom").click();
    const a = await cursorPosition(0);
    const b = await cursorPosition(0, undefined, [56, 189, 248]);
    await page.mouse.move(b.x, b.handleY);
    await page.mouse.down();
    await page.mouse.move(a.x, b.handleY, { steps: 4 });
    await page.mouse.up();
    await page.waitForFunction(() => document.querySelector(".cr-head").textContent === "Δt 0.0 ms");
    await page.mouse.move(a.x, b.handleY);
    await page.mouse.down();
    await page.mouse.move(b.x, b.handleY, { steps: 4 });
    await page.mouse.up();
    await page.waitForFunction(() => document.querySelector(".cr-head").textContent.includes("14.000 s"));
    assert.match(await firstPlot.locator(".cursor-readout").innerText(), /\+14\.00 km\/h/,
        "the B handle can be dragged away from A after both snap to the same sample");
    await page.locator("#view-trace").click();
    await page.locator('.trace-expand-table [data-sig="Speed"]').click({ button: "right" });
    await page.getByText("Add to Plot", { exact: true }).click();
    await page.locator("#view-plot").click();
    await secondPlot.locator(".legend-item").waitFor();
    assert.equal(await secondPlot.locator(".btn-cursors").getAttribute("aria-pressed"), "true");
    assert.match(await secondPlot.locator(".cursor-readout").innerText(), /\+14\.00 km\/h/);
    assert.equal(await firstPlot.locator(".cursor-readout").innerText(), await secondPlot.locator(".cursor-readout").innerText(),
        "a plot added from Trace inherits both measurements and loads the paused samples");
    await secondPlot.locator(".btn-close-pane").click();
    await viewMenu.focus();
    await page.keyboard.press("End");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    await focused("#menu-view .menu-trigger");
    assert.equal(await theme(), "light");
    assert.equal(await page.locator('[data-action="theme-light"]').getAttribute("aria-pressed"), "true");
    await waitForCanvasColor(mainPlot, [29, 91, 198], [59, 130, 246]);
    await waitForCanvasColor(mainPlot, [136, 85, 0]);
    assert.equal(await page.locator(".legend-swatch").first().evaluate(el => getComputedStyle(el).backgroundColor), "rgb(29, 91, 198)");
    await page.locator(".plot-pane:has(.legend-item) .btn-export-png").click();
    await page.waitForFunction(() => window.exportedPlot);
    assert.deepEqual(await page.evaluate(async () => {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(window.exportedPlot)], { type: "image/png" }));
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext("2d");
        context.drawImage(bitmap, 0, 0);
        return Array.from(context.getImageData(0, 0, 1, 1).data);
    }), [255, 255, 255, 255]);
    await page.locator("#view-trace").click();
    await waitForCanvasColor(inlinePlot, [29, 91, 198], [59, 130, 246]);
    const inlinePlotImage = () => page.locator(inlinePlot).evaluate(canvas => canvas.toDataURL());
    const pausedPlotImage = await inlinePlotImage();
    await page.evaluate(() => {
        window.emitFrames([{
            sequence: 3, timestamp_ms: window.captureStart + 26_000, channel_handle: 1, can_id: 123,
            dbc_message_id: 123, is_extended: false, dlc: 8, data: [240, 0, 0, 0, 0, 0, 0, 0],
            direction: "rx", signals: [240, 240],
        }]);
    });
    await chooseTheme("system");
    await page.waitForFunction(() => window.preferenceWrites.at(-1)?.theme === "system");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    assert.deepEqual(await page.evaluate(() => window.backgrounds), { window: "#1a1b1e", webview: "#1a1b1e" });
    await waitForCanvasColor(inlinePlot, [59, 130, 246]);
    assert.equal(await page.evaluate(() => window.preferenceWrites.at(-1)?.theme), "system");
    await chooseTheme("light");
    assert.deepEqual(await page.evaluate(() => window.backgrounds), { window: "#fff", webview: "#fff" });
    await waitForCanvasColor(inlinePlot, [29, 91, 198], [59, 130, 246]);
    assert.ok((await inlinePlotImage()) === pausedPlotImage, "retheming keeps the paused Trace sample data");
    await page.locator("#btn-pause-view").click();
    await page.waitForFunction(({ selector, paused }) => {
        const canvas = document.querySelector(selector);
        return canvas && canvas.toDataURL() !== paused;
    }, {
        selector: inlinePlot, paused: pausedPlotImage,
    });

    await page.evaluate(() => { window.holdZoomWrite = true; });
    await page.keyboard.press("ControlOrMeta+=");
    await page.waitForFunction(() => window.finishZoomWrite);
    await page.evaluate(() => { window.pendingClose = window.requestNativeClose(); });
    await page.evaluate(() => window.requestNativeClose());
    assert.equal(await page.evaluate(() => window.destroyedWith), undefined);
    await page.evaluate(async () => { window.finishZoomWrite(); await window.pendingClose; });
    assert.equal(await page.evaluate(() => window.destroyedWith.interfaceZoomPercent), 110);
    assert.equal(await page.evaluate(() => window.destroyedWith.theme), "light");
    // Both supported desktop platforms use the shared custom title bar.
    for (const [platform, nativeResize, startupTheme] of [
        ["linux", false, null],
        ["windows", false, "light"],
        ["windows", true, "system"],
    ]) {
        await page.evaluate(([platform, nativeResize, startupTheme]) => {
            if (startupTheme) {
                // Simulate a fresh launch rather than a reload after switching themes.
                sessionStorage.removeItem("canvaz-theme");
                sessionStorage.setItem("startupTheme", startupTheme);
            }
            sessionStorage.setItem("customWindow", "true");
            sessionStorage.setItem("windowPlatform", platform);
            sessionStorage.setItem("nativeResize", String(nativeResize));
        }, [platform, nativeResize, startupTheme]);
        if (startupTheme === "system") await page.emulateMedia({ colorScheme: "light" });
        await page.reload();
        await page.waitForFunction(() => window.finishPreferenceLoad);
        assert.equal(await theme(), "light", "the first render matches the native background before preferences load");
        await page.evaluate(() => window.finishPreferenceLoad());
        await page.waitForFunction(() => window.finishSessionLoad);
        assert.equal(await theme(), "light", "an explicit theme is restored regardless of system appearance");
        const titlebar = page.locator("#window-titlebar");
        await titlebar.waitFor();
        await page.locator("#view-trace").click();
        assert.equal(await titlebar.locator(".window-title-area").getAttribute("data-tauri-drag-region"), "deep");
        const resizeHandles = page.locator("#window-resize-handles");
        const layout = page.locator("#layout");
        const layoutRight = () => layout.evaluate(element => element.getBoundingClientRect().right);
        for (const percent of [50, 100, 150, 200]) {
            await page.keyboard.press("Control+0");
            const shortcut = percent < 100 ? "Control+-" : "Control+=";
            for (let step = 0; step < Math.abs(percent - 100) / 10; step++) {
                await page.keyboard.press(shortcut);
            }
            await page.waitForFunction(percent => window.zoomFactors.at(-1) === percent / 100, percent);
            const resizeLayoutFits = await page.evaluate(([percent, nativeResize]) => {
                const workspace = document.getElementById("layout").getBoundingClientRect();
                const footer = document.getElementById("footer").getBoundingClientRect();
                const titlebar = document.getElementById("window-titlebar").getBoundingClientRect();
                const trace = document.getElementById("trace-container");
                const gutter = 5 * 100 / percent;
                const edgesMatch = [titlebar, workspace, footer].every(rect => rect.left === 0 && rect.right === innerWidth);
                const overflow = trace.style.overflowY;
                trace.style.overflowY = "scroll";
                const scrollbarWidth = trace.offsetWidth - trace.clientWidth;
                const scrollbarsFit = Math.abs(scrollbarWidth - (6 + gutter)) < 1;
                trace.style.overflowY = overflow;
                const edge = document.querySelector('[data-resize-edge="East"]').getBoundingClientRect();
                const bottom = document.querySelector('[data-resize-edge="South"]').getBoundingClientRect();
                const resizeTargetsFit = nativeResize || (Math.abs(edge.width - gutter) < 0.05
                    && Math.abs(bottom.height - gutter) < 0.05 && footer.bottom <= bottom.top + 0.05);
                return { edgesMatch, scrollbarsFit, resizeTargetsFit, gutter, titlebarTop: titlebar.top,
                    footerGap: innerHeight - footer.bottom, scrollbarWidth };
            }, [percent, nativeResize]);
            assert.ok(resizeLayoutFits.edgesMatch && resizeLayoutFits.scrollbarsFit && resizeLayoutFits.resizeTargetsFit
                && Math.abs(resizeLayoutFits.titlebarTop - resizeLayoutFits.gutter) < 0.05
                && Math.abs(resizeLayoutFits.footerGap - resizeLayoutFits.gutter) < 0.05,
                `${platform} paints to the window edge and leaves room for resizing at ${percent}% zoom: ${JSON.stringify(resizeLayoutFits)}`);
        }
        await page.keyboard.press("Control+0");
        await page.waitForFunction(() => window.zoomFactors.at(-1) === 1);
        // The restored pinned log reaches the right window edge. Resize handles
        // must still receive pointer events above it.
        await page.locator("#log-panel.pinned").waitFor({ state: "visible" });
        const directions = nativeResize ? [] : ["NorthWest", "North", "NorthEast", "West", "East", "SouthWest", "South", "SouthEast"];
        if (nativeResize) {
            await resizeHandles.waitFor({ state: "hidden" });
        } else {
            for (const direction of directions) {
                const handle = resizeHandles.locator(`[data-resize-edge="${direction}"]`);
                await handle.hover();
                await page.mouse.down();
                await page.mouse.up();
            }
            await resizeHandles.locator('[data-resize-edge="West"]').dispatchEvent("mousedown", { button: 2 });
        }
        assert.deepEqual(await page.evaluate(() => window.windowActions), directions, `${platform} uses the expected resize controls`);
        // Native title bars remain usable during modal dialogs. The custom
        // chrome must do the same, including when dialogs open out of DOM order.
        for (const id of ["dialog-about", "dialog-channel"]) {
            await page.evaluate(id => document.getElementById(id).showModal(), id);
            await page.waitForFunction(id => document.getElementById("window-titlebar").parentElement.id === id, id);
            assert.ok(await titlebar.evaluate(element => {
                const bounds = element.getBoundingClientRect();
                const close = element.querySelector("#btn-window-close");
                const button = close.getBoundingClientRect();
                return bounds.left === 0 && bounds.right === innerWidth && bounds.top === 5
                    && document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2) === close;
            }), `${platform} keeps window controls at the viewport edge above ${id}`);
        }
        // Check the actual CSS viewport sizes of a minimum-size window at high
        // zoom. The window chrome must not cover the dialog heading or actions.
        for (const [percent, width, height] of [[100, 900, 600], [150, 600, 400], [200, 450, 300]]) {
            await page.setViewportSize({ width, height });
            await page.keyboard.press("Control+0");
            for (let step = 100; step < percent; step += 10) await page.keyboard.press("Control+=");
            await page.waitForFunction(percent => window.zoomFactors.at(-1) === percent / 100, percent);
            const modalFits = await page.evaluate(() => {
                const bounds = id => document.getElementById(id).getBoundingClientRect();
                const dialog = bounds("dialog-channel");
                const heading = bounds("dialog-channel-title");
                const actions = document.querySelector(".channel-dialog-footer").getBoundingClientRect();
                const titlebar = bounds("window-titlebar");
                return dialog.top >= titlebar.bottom && heading.top >= titlebar.bottom
                    && actions.bottom <= dialog.bottom && dialog.bottom <= innerHeight;
            });
            assert.ok(modalFits, `${platform} keeps the dialog below the title bar at ${percent}% zoom`);
        }
        await page.keyboard.press("Control+0");
        await page.waitForFunction(() => window.zoomFactors.at(-1) === 1);
        await page.setViewportSize({ width: 1280, height: 720 });
        for (const direction of directions) {
            await resizeHandles.locator(`[data-resize-edge="${direction}"]`).hover();
            await page.mouse.down();
            await page.mouse.up();
        }
        await titlebar.getByRole("button", { name: "Minimize window" }).click();
        await titlebar.getByRole("button", { name: "Maximize window" }).click();
        await resizeHandles.waitFor({ state: "hidden" });
        assert.equal(await layoutRight(), page.viewportSize().width, "maximized windows use the full width");
        await titlebar.getByRole("button", { name: "Restore window" }).click();
        await resizeHandles.waitFor({ state: nativeResize ? "hidden" : "visible" });
        await page.evaluate(() => document.getElementById("dialog-channel").close());
        await page.waitForFunction(() => document.getElementById("window-titlebar").parentElement.id === "dialog-about");
        await page.evaluate(() => document.getElementById("dialog-about").close());
        await page.waitForFunction(() => document.getElementById("window-titlebar").parentElement === document.body);
        assert.ok(await titlebar.evaluate(element => element.getBoundingClientRect().top === 5), "closing dialogs restores the title bar without shifting the layout");
        await page.evaluate(() => document.getElementById("dialog-about").showModal());
        await titlebar.getByRole("button", { name: "Close window" }).click();
        assert.deepEqual(await page.evaluate(() => window.windowActions), [...directions, ...directions, "minimize", "toggle_maximize", "toggle_maximize", "close"]);
    }
    assert.deepEqual(errors, []);
    console.log("PASS: window controls, zoom and theme preferences, plot theming, keyboard channel editing, live timing selection, DBC navigation, plot signal, simulation, tabs, trace filters, menus and focus restoration");
} finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
}
