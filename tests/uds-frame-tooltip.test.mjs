import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

function loadModule(name, dependencies = {}) {
    const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8");
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    });
    const exports = {};
    vm.runInNewContext(outputText, { exports, require: path => dependencies[path] });
    return exports;
}
const { udsFrameTooltip: tip } = loadModule("uds-format", { "./can-hex": loadModule("can-hex") });

test("single frames show one ISO-TP field per line independent of the UDS payload", () => {
    for (const payload of [[0x22, 0xf1, 0x90], [0x62, 1, 2], [0x7f, 0x22, 0x13], [0x7f, 0x22, 0x78]]) {
        assert.deepEqual(tip("classical", [3, ...payload, 0, 0, 0, 0]).split("\n"), [
            "SingleFrame (SF)",
            "CAN_DL (CAN data length) = 8 B",
            "N_PCI (header) = 1 B",
            "SF_DL (message length) = 3 B",
            "Padding = 4 B",
        ]);
    }
    assert.deepEqual(tip("fd", [0, 9, 0x62, ...Array(9).fill(0)]).split("\n"), [
        "SingleFrame (SF)",
        "CAN_DL (CAN data length) = 12 B",
        "N_PCI (header) = 2 B",
        "SF_DL (message length) = 9 B",
        "Padding = 1 B",
    ]);
});

test("first frames distinguish FF_DL from N_Data, including 32-bit lengths", () => {
    assert.deepEqual(tip("classical", [0x10, 20, 0x62, 0xf1, 0x90, 1, 2, 3]).split("\n"), [
        "FirstFrame (FF)",
        "CAN_DL (CAN data length) = 8 B",
        "N_PCI (header) = 2 B",
        "FF_DL (message length) = 20 B",
        "N_Data (this frame) = 6 B",
    ]);
    assert.deepEqual(tip("fd", [0x10, 0, 0, 1, 0, 0, 0x36, 1, 2, 3, 4, 5]).split("\n"), [
        "FirstFrame (FF)",
        "CAN_DL (CAN data length) = 12 B",
        "N_PCI (header) = 6 B",
        "FF_DL (message length) = 65536 B",
        "N_Data (this frame) = 6 B",
    ]);
});

test("escaped CAN FD single frames require the smallest link length that fits", () => {
    for (const [size, minimum] of [[12, 8], [16, 11], [20, 15], [24, 19], [32, 23], [48, 31], [64, 47]]) {
        const frame = length => [0, length, ...Array(size - 2).fill(0)];
        assert.match(tip("fd", frame(minimum)), new RegExp(`SF_DL \\(message length\\) = ${minimum} B`));
        assert.match(tip("fd", frame(minimum - 1)), /Invalid SF_DL/);
    }
});

test("malformed link lengths and unsupported first-frame lengths are identified", () => {
    assert.match(tip("fd", [0x21, ...Array(8).fill(0)]), /Invalid ISO-TP link-layer length/);
    assert.match(tip("classical", [0x21, ...Array(11).fill(0)]), /Invalid ISO-TP link-layer length/);
    const oversized = tip("fd", [0x10, 0, 0, 1, 0, 1, ...Array(6).fill(0)]);
    assert.match(oversized, /FF_DL \(message length\) = 65537 B/);
    assert.match(oversized, /exceeds the .* limit/);
    assert.doesNotMatch(oversized, /N_Data/);
});

test("consecutive frames show SN and leave padding unspecified", () => {
    assert.deepEqual(tip("classical", [0x2f, 0x62, 0, 0]).split("\n"), [
        "ConsecutiveFrame (CF)",
        "CAN_DL (CAN data length) = 4 B",
        "N_PCI (header) = 1 B",
        "SN (sequence number) = 15",
        "N_Data + padding = 3 B",
    ]);
});

test("flow control shows BS and STmin only for ContinueToSend", () => {
    assert.deepEqual(tip("classical", [0x30, 0, 0]).split("\n"), [
        "FlowControl (FC)",
        "CAN_DL (CAN data length) = 3 B",
        "N_PCI (header) = 3 B",
        "FS (flow status) = ContinueToSend (CTS)",
        "BS (block size) = 0",
        "STmin (minimum separation time) = 0 ms",
    ]);
    assert.match(tip("classical", [0x30, 8, 10]), /BS .* = 8\nSTmin .* = 10 ms/);
    assert.match(tip("classical", [0x30, 4, 0xf3]), /300 µs/);
    assert.match(tip("classical", [0x30, 4, 0x80]), /reserved 0x80/);
    assert.match(tip("classical", [0x31, 0, 0, 0]), /FS .* = Wait \(WAIT\)\nPadding = 1 B$/);
    assert.match(tip("classical", [0x32, 0, 0]), /FS .* = Overflow \(OVFLW\)$/);
    assert.match(tip("classical", [0x33, 0, 0]), /FS .* = reserved 0x3$/);
});

test("unknown types and malformed headers never invent a transfer", () => {
    for (const data of [[], [0x40], [0xff]]) assert.equal(tip("classical", data), "");
    for (const data of [[0], [3, 0x22], [0x10], [0x10, 0, 1], [0x21], [0x30, 0]]) {
        assert.match(tip("classical", data), /Invalid|Missing|Incomplete/);
    }
    assert.match(tip("classical", [3, 0x22]), /Invalid SF_DL = 3 B\nAvailable after N_PCI = 1 B/);
});
