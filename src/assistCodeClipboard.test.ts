import assert from "node:assert/strict";
import test from "node:test";
import { copyAssistCode } from "./assistCodeClipboard.ts";

const code = "12345678";
const now = Date.parse("2026-12-12T00:00:00.000Z");
const expiresAt = "2026-12-12T00:01:00.000Z";

test("copies an unconsumed assist code that has not expired", async () => {
  const copied: string[] = [];
  const result = await copyAssistCode(code, expiresAt, false, async value => { copied.push(value); }, now);

  assert.equal(result, "copied");
  assert.deepEqual(copied, [code]);
});

test("does not report success when a pending clipboard write completes at expiry", async t => {
  let clock = now;
  t.mock.method(Date, "now", () => clock);
  const writes: string[] = [];
  let completeWrite!: () => void;
  const result = copyAssistCode(code, expiresAt, false, value => {
    writes.push(value);
    return new Promise<void>(resolve => { completeWrite = resolve; });
  });

  assert.deepEqual(writes, [code], "a still-valid code starts one clipboard write");
  clock = now + 60_000;
  completeWrite();

  assert.equal(await result, "unavailable");
  assert.deepEqual(writes, [code], "expiry does not trigger a second write or clear the clipboard");
});

test("reports success when a pending clipboard write completes before expiry", async t => {
  let clock = now;
  t.mock.method(Date, "now", () => clock);
  let completeWrite!: () => void;
  const result = copyAssistCode(code, expiresAt, false, () => new Promise<void>(resolve => {
    completeWrite = resolve;
  }));

  clock = now + 59_999;
  completeWrite();

  assert.equal(await result, "copied");
});

test("classifies a rejected clipboard write without returning its error text", async () => {
  const result = await copyAssistCode(code, expiresAt, false, async () => {
    throw new Error("synthetic clipboard permission and private code error");
  }, now);

  assert.equal(result, "failed");
  assert.doesNotMatch(JSON.stringify(result), /synthetic clipboard permission|private code/);
});

test("classifies a synchronous clipboard failure without leaking its message", async () => {
  const result = await copyAssistCode(code, expiresAt, false, (() => {
    throw new Error("synthetic clipboard exception");
  }) as (value: string) => Promise<void>, now);

  assert.equal(result, "failed");
  assert.doesNotMatch(JSON.stringify(result), /synthetic clipboard exception/);
});

test("reports an unavailable clipboard writer as a fixed failure", async () => {
  assert.equal(await copyAssistCode(code, expiresAt, false, undefined, now), "failed");
});

test("does not copy an assist code that is already consumed", async () => {
  let calls = 0;
  const result = await copyAssistCode(code, expiresAt, true, async () => { calls++; }, now);

  assert.equal(result, "unavailable");
  assert.equal(calls, 0);
});

test("does not copy an assist code at or after expiry", async () => {
  for (const copyAt of [now + 60_000, now + 120_000]) {
    let calls = 0;
    const result = await copyAssistCode(code, expiresAt, false, async () => { calls++; }, copyAt);

    assert.equal(result, "unavailable");
    assert.equal(calls, 0);
  }
});

test("does not copy an assist code when its expiry timestamp is invalid", async () => {
  let calls = 0;
  const result = await copyAssistCode(code, "not a timestamp", false, async () => { calls++; }, now);

  assert.equal(result, "unavailable");
  assert.equal(calls, 0);
});
