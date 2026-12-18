import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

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
try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
        const callbacks = new Map();
        const channels = ["vcan0", "vcan1"].map((name, index) => ({
            name, display_name: index ? "Chassis" : "Powertrain", backend: "socketcan",
            bitrate: 250000, dbc_path: null, protocol: "j1939", listen_only: !!index,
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
                    case "finish_capture_start": return Date.now() - 1000;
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
    const first = page.locator(".j1939-card").first();
    for (const tab of ["Trace", "Plot", "Transmit"]) {
        await page.getByRole("tab", { name: tab }).click();
        await footer.hover();
        await tooltip.getByText(/Powertrain.*ECU 0x00.*1 fault/).waitFor();
        await page.mouse.move(350, 50);
        await footer.focus();
        await tooltip.waitFor();
        await footer.press("Enter");
        assert.equal(await page.locator("#j1939-dm1").getAttribute("aria-pressed"), "true");
        assert.equal(await first.getAttribute("open"), "");
        assert.equal(await page.evaluate(() => window.j1939Test.calls.length), 0);
    }

    await first.getByRole("cell", { name: "110", exact: true }).waitFor();
    await first.getByRole("cell", { name: "92", exact: true }).waitFor();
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

    await page.evaluate(() => window.j1939Test.setReport({ stale: true, multiple: true }));
    await footer.getByText("1 active J1939 fault · 1 stale", { exact: true }).waitFor();
    await footer.click();
    await first.getByText("DM1 stale · 1 fault last reported").waitFor();
    assert.equal(await page.locator(".j1939-group[data-highlight=true] h3").textContent(), "Powertrain");
    await page.evaluate(() => window.j1939Test.setReport({ fault: false, multiple: true }));
    await footer.getByText("0 active J1939 faults", { exact: true }).waitFor();
    await page.locator("#j1939-dm2").click();
    assert.equal(await first.getByText("1 fault", { exact: true }).count(), 1);

    await page.locator("#j1939-channel").selectOption("2");
    assert.equal(await page.getByRole("button", { name: "Request DM2" }).isDisabled(), true);
    assert.equal(await page.locator("#j1939-dm2-action").getAttribute("title"), "This channel is listen-only.");
    await page.locator("#j1939-channel").selectOption("1");
    await page.getByLabel("ECU address (hex)").fill("25");
    await page.getByRole("button", { name: "Request DM2" }).click();
    await page.getByText(/ECU 0x25.*DM2 received/).waitFor();
    const [automatic] = await page.evaluate(() => window.j1939Test.calls);
    assert.deepEqual(automatic, { channel: 1, kind: "dm2", source: 249, target: 37, name: "" });
    await page.getByRole("button", { name: "Request DM1" }).click();
    await page.getByText(/ECU 0x25.*DM1 received/).waitFor();
    assert.deepEqual(await page.evaluate(() => window.j1939Test.calls),
        [automatic, { ...automatic, kind: "dm1" }]);
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await footer.waitFor({ state: "hidden" });
    await page.getByText("Capture stopped · last reports").first().waitFor();

    await page.getByRole("button", { name: "Start", exact: true }).click();
    await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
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
    assert.deepEqual(errors, []);
    console.log("J1939 reports, trace lookup, request controls and global footer passed with mocked Tauri IPC");
} finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
}
