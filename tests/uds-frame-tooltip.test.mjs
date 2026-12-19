import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../src/uds-format.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
});
const context = { exports: {} };
vm.runInNewContext(outputText, context);
const { udsFrameTooltip: tip } = context.exports;

test("single frames show byte counts independent of the UDS payload", () => {
    for (const payload of [[0x22, 0xf1, 0x90], [0x62, 1, 2], [0x7f, 0x22, 0x13], [0x7f, 0x22, 0x78]]) {
        assert.equal(tip("classical", [3, ...payload, 0, 0, 0, 0]),
            "Single frame · 8 bytes\nPayload 3 B · Header 1 B · Padding 4 B");
    }
    assert.equal(tip("fd", [0, 9, 0x62, ...Array(9).fill(0)]),
        "Single frame · 12 bytes\nPayload 9 B · Header 2 B · Padding 1 B");
});

test("first frames distinguish total message size from the bytes present, including 32-bit lengths", () => {
    assert.equal(tip("classical", [0x10, 20, 0x62, 0xf1, 0x90, 1, 2, 3]),
        "First frame · 8 bytes\nMessage 20 B · Payload here 6 B · Header 2 B");
    assert.equal(tip("fd", [0x10, 0, 0, 1, 0, 0, 0x36, 1, 2, 3, 4, 5]),
        "First frame · 12 bytes\nMessage 65536 B · Payload here 6 B · Header 6 B");
});

test("consecutive frames show the current counter and leave padding unspecified", () => {
    assert.equal(tip("classical", [0x2f, 0x62, 0, 0]),
        "Consecutive frame · 4 bytes\nSequence number 15 · 3 B after header");
});

test("flow control distinguishes continue, wait and overflow and decodes separation times", () => {
    assert.equal(tip("classical", [0x30, 0, 0]),
        "Flow control · 3 bytes\nContinue to send · Block size 0 · STmin 0 ms");
    assert.match(tip("classical", [0x30, 8, 10]), /Block size 8 · STmin 10 ms/);
    assert.match(tip("classical", [0x30, 4, 0xf3]), /300 µs/);
    assert.match(tip("classical", [0x30, 4, 0x80]), /reserved 0x80/);
    assert.match(tip("classical", [0x31, 0, 0, 0]), /Wait · Padding 1 B/);
    assert.match(tip("classical", [0x32, 0, 0]), /Overflow/);
    assert.match(tip("classical", [0x33, 0, 0]), /Reserved flow status/);
});

test("unknown types and malformed headers never invent a transfer", () => {
    for (const data of [[], [0x40], [0xff]]) assert.equal(tip("classical", data), "");
    for (const data of [[0], [3, 0x22], [0x10], [0x10, 0, 1], [0x21], [0x30, 0]]) {
        assert.match(tip("classical", data), /Invalid|Missing|Incomplete/);
    }
});
