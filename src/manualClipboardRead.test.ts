import assert from "node:assert/strict";
import test from "node:test";
import { readManualClipboardText } from "./manualClipboardRead.ts";

test("returns explicit clipboard text for preview without sending it", async () => {
  const result = await readManualClipboardText(async () => "preview only");

  assert.deepEqual(result, { status: "read", text: "preview only" });
});

test("reports an empty local clipboard without inventing content", async () => {
  const result = await readManualClipboardText(async () => "");

  assert.deepEqual(result, { status: "empty", text: "" });
});

test("reports missing clipboard API without attempting access", async () => {
  const result = await readManualClipboardText();

  assert.deepEqual(result, { status: "unavailable", text: "" });
});

test("contains clipboard permission and implementation failures", async () => {
  const rejected = await readManualClipboardText(async () => { throw new Error("denied"); });

  assert.deepEqual(rejected, { status: "failed", text: "" });
});

test("rejects over-limit clipboard text before placing it in the draft", async () => {
  const oversized = await readManualClipboardText(async () => "a".repeat(4_097));
  const multibyte = await readManualClipboardText(async () => "你".repeat(1_366));

  assert.deepEqual(oversized, { status: "too_large", text: "" });
  assert.deepEqual(multibyte, { status: "too_large", text: "" });
});
