import assert from "node:assert/strict";
import test from "node:test";
import { readStatsWithTimeout } from "./statsReadGate.ts";

test("a timed-out stats read stays single-flight until the underlying read settles", async () => {
  const owner = {};
  let resolveRead: ((value: string) => void) | undefined;
  let reads = 0;
  const first = readStatsWithTimeout(owner, () => {
    reads++;
    return new Promise<string>(resolve => { resolveRead = resolve; });
  }, 5);

  await assert.rejects(readStatsWithTimeout(owner, async () => {
    reads++;
    return "duplicate";
  }, 50), /stats_read_pending/);
  assert.equal(reads, 1, "a live read blocks a duplicate before the timeout");

  await assert.rejects(first, /stats_timeout/);
  await assert.rejects(readStatsWithTimeout(owner, async () => {
    reads++;
    return "overlap";
  }, 5), /stats_read_pending/);
  assert.equal(reads, 1);

  resolveRead?.("late");
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(await readStatsWithTimeout(owner, async () => "fresh", 50), "fresh");
  assert.equal(reads, 1);
});

test("a late rejection releases a timed-out stats read gate", async () => {
  const owner = {};
  let rejectRead: ((error: Error) => void) | undefined;
  const first = readStatsWithTimeout(owner, () => new Promise<string>((_resolve, reject) => { rejectRead = reject; }), 5);

  await assert.rejects(first, /stats_timeout/);
  await assert.rejects(readStatsWithTimeout(owner, async () => "overlap", 50), /stats_read_pending/);
  rejectRead?.(new Error("late_stats_failed"));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(await readStatsWithTimeout(owner, async () => "fresh", 50), "fresh");
});

test("independent peers can read stats concurrently and rejected reads release their gate", async () => {
  const firstOwner = {};
  const secondOwner = {};
  const [first, second] = await Promise.all([
    readStatsWithTimeout(firstOwner, async () => "first", 50),
    readStatsWithTimeout(secondOwner, async () => "second", 50),
  ]);
  assert.deepEqual([first, second], ["first", "second"]);

  await assert.rejects(readStatsWithTimeout(firstOwner, async () => { throw new Error("stats_failed"); }, 50), /stats_failed/);
  assert.equal(await readStatsWithTimeout(firstOwner, async () => "recovered", 50), "recovered");
});
