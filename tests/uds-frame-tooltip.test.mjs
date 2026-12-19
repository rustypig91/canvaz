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

test("single frames separate padding from the service and handle CAN FD lengths", () => {
    const request = tip("classical", [3, 0x22, 0xf1, 0x90, 0, 0, 0, 0]);
    assert.match(request, /entire 3-byte message/);
    assert.match(request, /Header 1 byte · Padding 4 bytes/);
    assert.match(request, /Request 0x22 · Read data by identifier/);
    assert.match(tip("fd", [0, 9, 0x62, ...Array(9).fill(0)]), /Header 2 bytes · Padding 1 byte/);
    assert.match(tip("classical", [3, 0x7f, 0x22, 0x78]), /Response pending · Code 0x78\nService 0x22/);
    assert.match(tip("classical", [1, 0x7f, 0, 0x78]), /Incomplete negative response/);
});

test("first frames distinguish total message size from the bytes present, including 32-bit lengths", () => {
    const first = tip("classical", [0x10, 20, 0x62, 0xf1, 0x90, 1, 2, 3]);
    assert.match(first, /20-byte message.*14 bytes remain/);
    assert.match(first, /Header 2 bytes · Message data 6 bytes/);
    assert.match(first, /Positive response 0x62/);
    const extended = tip("fd", [0x10, 0, 0, 1, 0, 0, 0x36, 1, 2, 3, 4, 5]);
    assert.match(extended, /65536-byte message.*65530 bytes remain/);
    assert.match(extended, /Header 6 bytes/);
    assert.match(extended, /Request 0x36/);
});

test("consecutive frames show the rolling counter without treating padding as known payload", () => {
    const cf = tip("classical", [0x2f, 0x62, 0, 0]);
    assert.match(cf, /Sequence number 15 · Next if needed 0/);
    assert.match(cf, /3 bytes after the header, including any padding/);
    assert.doesNotMatch(cf, /Positive response/);
});

test("flow control distinguishes continue, wait and overflow and decodes separation times", () => {
    assert.match(tip("classical", [0x30, 0, 0]), /Send all remaining frames/);
    assert.match(tip("classical", [0x30, 8, 10]), /Block size 8.*\n.*10 ms/);
    assert.match(tip("classical", [0x30, 4, 0xf3]), /300 µs/);
    assert.match(tip("classical", [0x30, 4, 0x80]), /reserved value 0x80/);
    assert.match(tip("classical", [0x31, 0, 0]), /Wait\./);
    assert.match(tip("classical", [0x32, 0, 0]), /Overflow\./);
    assert.match(tip("classical", [0x33, 0, 0]), /Reserved flow status/);
});

test("unknown types and malformed headers never invent a transfer", () => {
    for (const data of [[], [0x40], [0xff]]) assert.equal(tip("classical", data), "");
    for (const data of [[0], [3, 0x22], [0x10], [0x10, 0, 1], [0x21], [0x30, 0]]) {
        assert.match(tip("classical", data), /Invalid|Missing|Incomplete/);
    }
});
