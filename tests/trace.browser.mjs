import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

// Run with node tests/trace.browser.mjs after npm run build and Playwright's Chromium install.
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
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
        const callbacks = new Map(), listeners = new Map();
        const canId = sequence => 0x120 + sequence % 2;
        const signal = { name: "Speed", start_bit: 0, length: 16, little_endian: true, signed: false,
            factor: 1, offset: 0, min: 0, max: 65535, unit: "km/h", enum_values: [] };
        const dbc = { nodes: ["ECU"], messages: {
            288: { id: 288, key: 288, name: "Status", transmitter: "ECU", length: 8, signals: [signal] },
        } };
        let sequence = 0;
        let history = [];
        const start = Date.now() - 15000;
        window.addFrames = (count, { id: forcedCanId, value: forcedValue } = {}) => {
            const batch = Array.from({ length: count }, () => {
                sequence++;
                const id = forcedCanId ?? canId(sequence);
                const value = forcedValue ?? sequence % 256;
                return { sequence, channel_handle: 1, can_id: id, dbc_message_id: id === 288 ? id : null,
                    message_name: id === 288 ? "Status" : null, is_extended: false, format: "classical", dlc: 8,
                    timestamp_ms: start + sequence, data: [value & 0xff, value >> 8, 2, 3, 4, 5, 6, 7],
                    cycle_time_ms: 2, direction: "rx", signals: id === 288 ? [value, value] : [] };
            });
            history = history.concat(batch).slice(-10000);
            callbacks.get(listeners.get("can-frame-batch"))?.({ event: "can-frame-batch", payload: batch });
        };
        window.__TAURI_INTERNALS__ = {
            metadata: { currentWindow: { label: "main" } },
            transformCallback(callback) { const id = callbacks.size + 1; callbacks.set(id, callback); return id; },
            async invoke(command, args) {
                switch (command) {
                    case "plugin:event|listen": listeners.set(args.event, args.handler); return args.handler;
                    case "get_version": return "dev";
                    case "update_channel": return "github";
                    case "get_app_data_dir": return "/mock";
                    case "read_text_file": throw new Error("No saved data");
                    case "load_project": return { channels: [{ name: "vcan0", backend: "socketcan", dbc_path: "mock.dbc" }],
                        plot_panes: [], trace_filters: { max_rows: 10000 } };
                    case "create_channel": return { handle: 1, backend: "socketcan", available: true };
                    case "reload_backends": return { remapped: [{ old_handle: 1, new_handle: 1, backend: "socketcan", available: true }],
                        first_frame_sequence: args.startCapture ? sequence + 1 : null };
                    case "finish_capture_start": return start;
                    case "parse_dbc": case "open_channel": return dbc;
                    case "get_last_frame_sequence": return sequence;
                    case "get_frames": return history.slice(-args.limit).map(frame => ({
                        ...frame, signals: frame.signals.length ? [{ name: "Speed", value: frame.signals[0], raw: frame.signals[1] }] : [],
                    }));
                    case "get_logs": case "get_signal_history": case "get_bus_stats": return [];
                    case "uds_snapshot": return { targets: [], history: [], reads: [] };
                    default: return null;
                }
            },
        };
    });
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
    await page.evaluate(() => window.addFrames(9998));
    await waitForFrame(9998);
    const latestPointer = await pointerOnFormat(9998);
    const latestHover = await rowAtPointer(latestPointer);
    assert.equal(latestHover.sequence, 9998);
    await page.locator(".app-tooltip").waitFor();
    await page.evaluate(() => window.addFrames(2));
    await waitForFrame(10000);
    assert.deepEqual(await rowAtPointer(latestPointer), { sequence: 10000, color: latestHover.color });
    assert.equal(await page.locator(".app-tooltip").isVisible(), true);
    await run.click();
    await page.locator("#btn-trace-all").click();
    await waitForFrame(10000);
    const initialMount = await frames.count();
    assert.ok(initialMount < 100, `mounted ${initialMount} rows for a 10,000-frame capture`);
    await viewport.press("End");
    await waitForFrame(1);
    assert.equal(await frames.last().getAttribute("data-sequence"), "1");
    assert.ok(await frames.count() < 100);

    await scrollTo(0);
    await waitForFrame(10000);
    const collapsedHeight = await viewport.evaluate(el => el.scrollHeight);
    await frame(10000).click();
    const details = page.locator('tr[data-sequence="10000"] + tr[data-expand]');
    assert.equal(Number(await details.locator(".te-val").textContent()), 16);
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
    await page.locator("#btn-clear-filters").click();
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
    await maxRows.press("Tab");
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
    assert.deepEqual(errors, []);
    console.log(`All frames mounts ${initialMount} rows for 10,000 captured frames. Trace hover stays stable through live updates.`);
} finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
}
