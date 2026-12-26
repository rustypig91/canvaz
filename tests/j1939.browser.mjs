import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

const server = createServer(async (req, res) => {
    try {
        const path = req.url.slice(1).split("?")[0] || "index.html";
        const data = await readFile(new URL(`../dist/${path}`, import.meta.url));
        res.setHeader("Content-Type", path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "text/html");
        res.end(data);
    } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
let browser;
try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
        const callbacks = new Map();
        const channels = ["vcan0", "vcan1"].map((name, index) => ({
            name, display_name: index ? "Chassis" : "Powertrain", backend: "socketcan",
            bitrate: 250000, dbc_path: null, protocol: location.search === "?empty" ? null : "j1939", listen_only: !!index,
        }));
        const network = window.j1939Test = {
            reports: [], calls: [], retained: true, live: false,
        };
        window.__TAURI_INTERNALS__ = {
            metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
            transformCallback(callback) { const id = callbacks.size + 1; callbacks.set(id, callback); return id; },
            async invoke(command, args) {
                if (command === "plugin:event|listen") return args.handler;
                switch (command) {
                    case "get_version": return "dev";
                    case "update_channel": return "github";
                    case "read_text_file": throw new Error("No saved data");
                    case "get_app_data_dir": return "/mock";
                    case "load_project": return { channels, plot_panes: [] };
                    case "list_can_interfaces": return channels;
                    case "create_channel": return { handle: channels.findIndex(channel => channel.name === args.channelName) + 1,
                        backend: "socketcan", available: true };
                    case "reload_backends":
                        network.reports = [];
                        return { first_frame_sequence: 1, remapped: channels.map((_, index) => ({
                            old_handle: index + 1, new_handle: index + 1, backend: "socketcan", available: true,
                        })) };
                    case "open_channel": network.live = true; break;
                    case "stop_capture_protocols": network.live = false; break;
                    case "finish_capture_start": return { started_ms: Date.now() - 1000, capture_id: 1 };
                    case "get_logs": case "get_signal_history": case "get_frames": case "get_bus_stats": return [];
                    case "uds_snapshot": return { targets: [], history: [], reads: [], history_pairings: [], settled_read_ids: [] };
                    case "j1939_snapshot": return channels.map((channel, index) => ({
                        handle: index + 1, live: network.live, can_request: !channel.listen_only,
                        ecus: network.reports[index] ?? [], request: network.result?.channel === index + 1 ? network.result : null,
                    }));
                    case "j1939_request":
                        network.calls.push(args.request);
                        network.result = { ...args.request, pending: false, message: `${args.request.kind.toUpperCase()} received`, error: null };
                        break;
                    case "j1939_trace_frame":
                        network.trace = args;
                        if (network.retained) return { sequence: args.sequence, timestamp_ms: 999, timestamp_sub_ms_us: 790, direction: "rx",
                            can_id: 0x1CFECA00, is_extended: true, format: "classical", data: [4, 255, 110, 0, 3, 92, 3, 0, 5, 1] };
                        break;
                }
                return null;
            },
        };
        network.setReport = ({ stale = false, fault = true, multiple = false, sequence = 7 } = {}) => {
            const dtc = { spn: 110, fmi: 3, occurrence_count: 92, raw: [110, 0, 3, 92] };
            const report = { sequence, timestamp_ms: Date.now(), lamps: 4, flash: 255, dtcs: fault ? [dtc] : [] };
            network.reports = [
                [{ source: 0, dm1: report, dm2: { ...report, sequence: 10, dtcs: [{ ...dtc, spn: 190 }] }, stale }],
                multiple ? [{ source: 0, dm1: report, dm2: null, stale: false }] : [],
            ];
        };
    });
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    const footer = page.locator("#j1939-footer-action");
    const tooltip = page.getByRole("tooltip");
    await footer.getByText("J1939 · 2 waiting", { exact: true }).waitFor();
    await page.evaluate(() => window.j1939Test.setReport());
    await footer.getByText("1 active J1939 fault · 1 waiting", { exact: true }).waitFor();
    const first = page.locator(".j1939-detail").first();
    const rows = page.locator(".j1939-row");
    const filters = page.locator("#j1939-active-filters");
    const filter = async (column, value) => {
        await page.locator(`#j1939-table th[data-filter="${column}"] button`).click();
        await page.locator(`#j1939-filter-${column}`).selectOption(value);
        await page.locator("#j1939-filter-menu").waitFor({ state: "hidden" });
    };
    for (const tab of ["Trace", "Plot", "Transmit"]) {
        await page.getByRole("tab", { name: tab }).click();
        await footer.hover();
        await tooltip.getByText(/Powertrain.*ECU 0x00.*1 fault/).waitFor();
        await page.mouse.move(350, 50);
        await footer.focus();
        await tooltip.waitFor();
        await footer.press("Enter");
        assert.equal(await page.locator("#j1939-dm1").getAttribute("aria-pressed"), "true");
        assert.equal(await rows.first().locator("button").getAttribute("aria-expanded"), "true");
        assert.equal(await page.evaluate(() => window.j1939Test.calls.length), 0);
    }

    await first.getByRole("cell", { name: "110", exact: true }).waitFor();
    await first.getByRole("cell", { name: "92", exact: true }).waitFor();
    await first.getByRole("cell", { name: "6E 00 03 5C", exact: true }).waitFor();
    await rows.last().getByText("Waiting for DM1").waitFor();
    assert.equal(await rows.last().getByRole("button").isDisabled(), true);
    await page.locator("#j1939-collapse").click();
    assert.equal(await first.count(), 0);
    await rows.first().getByRole("button").press("Enter");
    await first.waitFor();
    assert.match(await first.getByRole("columnheader", { name: "SPN" }).getAttribute("title") ?? "", /Suspect Parameter Number/);
    assert.match(await page.getByLabel("ECU address (hex)").locator("..").getAttribute("title") ?? "", /source address/);
    assert.equal(await page.locator("#diagnostics-j1939 [data-tip]").count(), 0, "Routine help uses the same native tooltips as UDS");
    await page.evaluate(() => window.j1939Test.setReport({ sequence: 8 }));
    await footer.getByText("1 active J1939 fault · 1 waiting", { exact: true }).waitFor();
    if (process.env.CANVAZ_J1939_SCREENSHOT) await page.screenshot({ path: process.env.CANVAZ_J1939_SCREENSHOT });
    await first.getByRole("button", { name: "Show in Trace" }).click();
    await page.getByText("DM1 source frame", { exact: true }).waitFor();
    await page.getByRole("cell", { name: "J1939 TP", exact: true }).waitFor();
    assert.match(await page.locator("#trace-uds-rows td").nth(1).innerText(), /\.999790$/);
    assert.equal((await page.evaluate(() => window.j1939Test.trace)).channel, 1);
    await page.evaluate(() => { window.j1939Test.retained = false; });
    await footer.click();
    await first.getByRole("button", { name: "Show in Trace" }).click();
    await page.getByText(/1 expired from Trace/).waitFor();

    await page.evaluate(() => {
        const bus = window.j1939Test;
        bus.setReport({ multiple: true });
        bus.reports[0] = [];
        bus.retained = true;
    });
    await page.locator("#view-diagnostics").click();
    await rows.first().getByText("Waiting for DM1").waitFor();
    await rows.last().getByText("Chassis").waitFor();
    await rows.last().getByRole("button").click();
    const chassisTrace = first.getByRole("button", { name: "Show in Trace" });
    await chassisTrace.focus();
    await page.evaluate(() => window.j1939Test.setReport({ multiple: true }));
    await rows.first().getByText("Active", { exact: true }).waitFor();
    assert.equal(await chassisTrace.evaluate(button => button === document.activeElement), true,
        "A channel's first report does not move focus from another channel's expanded report");
    await page.keyboard.press("Enter");
    await page.locator("#trace-uds-rows tr").first().waitFor();
    assert.deepEqual(await page.evaluate(() => window.j1939Test.trace), { channel: 2, sequence: 7 });
    await page.locator("#trace-uds-close").click();

    await page.evaluate(() => window.j1939Test.setReport({ stale: true, multiple: true }));
    await footer.getByText("1 active J1939 fault · 1 stale", { exact: true }).waitFor();
    await footer.click();
    await rows.first().getByText("Stale", { exact: true }).waitFor();
    await rows.first().getByText("1 last reported").waitFor();
    assert.equal(await page.locator("#j1939-count").textContent(), "2 ECUs · 1 active fault · 1 stale report");
    await filter("channel", "2");
    assert.equal(await rows.count(), 1);
    await rows.first().getByText("Chassis").waitFor();
    await filter("status", "Stale");
    await page.locator("#j1939-no-match").waitFor();
    assert.equal(await page.locator("#j1939-collapse").isDisabled(), true);
    await filters.getByRole("button", { name: /Channel/ }).click();
    await rows.first().getByText("Powertrain").waitFor();
    await filter("ecu", "00");
    await filter("lamps", "Amber warning");
    assert.equal(await rows.count(), 1);
    await footer.click();
    assert.equal(await rows.count(), 2);
    assert.equal(await filters.getByRole("button").count(), 0);
    await page.locator("#j1939-collapse").click();
    await rows.first().click();
    assert.equal(await page.locator(".j1939-detail").count(), 1, "The same address on a second bus stays collapsed");
    await page.evaluate(() => window.j1939Test.setReport({ fault: false, multiple: true }));
    await footer.getByText("0 active J1939 faults", { exact: true }).waitFor();
    await page.locator("#j1939-dm2").click();
    await first.getByRole("cell", { name: "190", exact: true }).waitFor();
    await rows.last().getByText("No DM2 received").waitFor();
    assert.equal(await page.evaluate(() => window.j1939Test.calls.length), 0);
    assert.equal(await page.getByRole("button", { name: "Request DM1" }).count(), 0);
    await page.evaluate(() => { window.j1939Test.retained = true; });
    await first.getByRole("button", { name: "Show in Trace" }).click();
    await page.getByText("DM2 source frame", { exact: true }).waitFor();
    await page.locator("#trace-uds-rows tr").first().waitFor();
    assert.deepEqual(await page.evaluate(() => window.j1939Test.trace), { channel: 1, sequence: 10 });
    await page.locator("#trace-uds-close").click();
    await page.locator("#view-diagnostics").click();

    await page.locator("#j1939-channel").selectOption("2");
    assert.equal(await page.getByRole("button", { name: "Request DM2" }).isDisabled(), true);
    assert.equal(await page.locator("#j1939-request-action").getAttribute("title"), "This channel is listen-only.");
    await page.locator("#j1939-eligibility").getByText(/listen-only/).waitFor();
    await page.locator("#j1939-channel").selectOption("1");
    await page.getByLabel("ECU address (hex)").fill("25");
    await page.getByRole("button", { name: "Request DM2" }).click();
    await page.getByText(/ECU 0x25.*DM2 received/).waitFor();
    const [automatic] = await page.evaluate(() => window.j1939Test.calls);
    assert.deepEqual(automatic, { channel: 1, kind: "dm2", source: 249, target: 37, name: "" });
    await page.locator("#j1939-dm1").click();
    await page.getByRole("button", { name: "Request DM1" }).click();
    await page.getByText(/ECU 0x25.*DM1 received/).waitFor();
    assert.deepEqual(await page.evaluate(() => window.j1939Test.calls),
        [automatic, { ...automatic, kind: "dm1" }]);
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await footer.waitFor({ state: "hidden" });
    await page.getByText("Capture stopped · last reports").first().waitFor();
    assert.equal(await page.locator("#j1939-request").isDisabled(), true);
    await rows.first().getByText("Stopped").waitFor();

    await page.getByRole("button", { name: "Start", exact: true }).click();
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    await page.locator("#j1939-dm2").click();
    await page.getByLabel("ECU address (hex)").fill("25");
    await page.getByText("Tester settings", { exact: true }).click();
    const tester = page.getByLabel("Tester NAME (hex, optional)");
    assert.equal(await tester.inputValue(), "", "Direct requests leave the optional NAME blank");
    await tester.fill("invalid");
    await page.getByRole("button", { name: "Request DM2" }).click();
    await page.getByText("Enter a 16-digit hexadecimal tester NAME or leave the field blank.").waitFor();
    assert.equal(await page.evaluate(() => window.j1939Test.calls.length), 2);
    await tester.fill("0000000000001005");
    await page.getByRole("button", { name: "Request DM2" }).click();
    await page.getByText(/ECU 0x25.*DM2 received/).waitFor();
    assert.deepEqual(await page.evaluate(() => window.j1939Test.calls.at(-1)),
        { channel: 1, kind: "dm2", source: 249, target: 37, name: "0000000000001005" });
    await page.goto(`http://127.0.0.1:${server.address().port}/index.html?empty`);
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
    await page.locator("#view-diagnostics").click();
    await page.locator("#diagnostics-show-j1939").click();
    await page.getByText("Set up J1939 monitoring").waitFor();
    assert.equal(await page.locator("#j1939-request").isVisible(), false);
    if (process.env.CANVAZ_J1939_EMPTY_SCREENSHOT) await page.screenshot({ path: process.env.CANVAZ_J1939_EMPTY_SCREENSHOT });
    await page.locator("#j1939-edit-channel").click();
    await page.locator("#btn-confirm-ok").click();
    await page.locator("#dialog-channel").waitFor();
    await page.locator("#dialog-channel").press("Escape");
    await page.locator("#j1939-add-channel").click();
    await page.locator("#dialog-channel-title").getByText("Add CAN channel").waitFor();
    assert.deepEqual(errors, []);
    console.log("J1939 reports, trace lookup, request controls and global footer passed with mocked Tauri IPC");
} finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
}
