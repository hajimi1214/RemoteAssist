import assert from "node:assert/strict";
import test from "node:test";
import { formatDeviceLastSeen } from "./deviceLastSeen.ts";

test("formats a valid ISO timestamp using the zh-CN locale", () => {
  const formatted = formatDeviceLastSeen("2026-08-15T12:34:56.000Z");

  assert.match(formatted, /2026/);
  assert.notEqual(formatted, "时间待更新");
});

test("uses the fallback for empty or whitespace timestamps", () => {
  assert.equal(formatDeviceLastSeen(""), "时间待更新");
  assert.equal(formatDeviceLastSeen("  \t\n"), "时间待更新");
});

test("uses the fallback for an invalid timestamp", () => {
  assert.equal(formatDeviceLastSeen("not-a-date"), "时间待更新");
});
