import assert from "node:assert/strict";
import test from "node:test";
import { PeerRecoveryWindow, PEER_RECOVERY_WINDOW_MS } from "./peerRecovery.ts";

function fakeClock() {
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  return {
    schedule(callback: () => void, delay: number) {
      const id = ++nextId;
      timers.set(id, { at: now + delay, callback });
      return id;
    },
    cancel(id: number) { timers.delete(id); },
    pending() { return [...timers.values()].length; },
    advance(delay: number) {
      const target = now + delay;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = due[1].at;
        timers.delete(due[0]);
        due[1].callback();
      }
      now = target;
    }
  };
}

test("first disconnect starts one fixed five-second recovery window", () => {
  const clock = fakeClock();
  const recovery = new PeerRecoveryWindow(() => {}, clock.schedule, clock.cancel);

  assert.equal(PEER_RECOVERY_WINDOW_MS, 5_000);
  assert.equal(recovery.recovering, false);
  recovery.disconnected();
  assert.equal(recovery.recovering, true);
  assert.equal(clock.pending(), 1);
  clock.advance(PEER_RECOVERY_WINDOW_MS - 1);
  assert.equal(recovery.recovering, true);
});

test("repeated disconnect does not extend the original recovery deadline", () => {
  const clock = fakeClock();
  let expired = 0;
  const recovery = new PeerRecoveryWindow(() => expired++, clock.schedule, clock.cancel);

  recovery.disconnected();
  clock.advance(PEER_RECOVERY_WINDOW_MS - 1_000);
  recovery.disconnected();
  assert.equal(clock.pending(), 1);
  clock.advance(999);
  assert.equal(expired, 0);
  clock.advance(1);
  assert.equal(expired, 1);
});

test("connected within the window cancels expiry and allows another recovery window", () => {
  const clock = fakeClock();
  let expired = 0;
  const recovery = new PeerRecoveryWindow(() => expired++, clock.schedule, clock.cancel);

  recovery.disconnected();
  clock.advance(PEER_RECOVERY_WINDOW_MS - 1);
  recovery.connected();
  assert.equal(recovery.recovering, false);
  assert.equal(clock.pending(), 0);
  clock.advance(1);
  assert.equal(expired, 0);

  recovery.disconnected();
  assert.equal(recovery.recovering, true);
  clock.advance(PEER_RECOVERY_WINDOW_MS);
  assert.equal(expired, 1);
});

test("expiry fires exactly at five seconds and only once", () => {
  const clock = fakeClock();
  let expired = 0;
  const recovery = new PeerRecoveryWindow(() => expired++, clock.schedule, clock.cancel);

  recovery.disconnected();
  clock.advance(PEER_RECOVERY_WINDOW_MS - 1);
  assert.equal(expired, 0);
  clock.advance(1);
  assert.equal(expired, 1);
  assert.equal(recovery.recovering, false);
  clock.advance(PEER_RECOVERY_WINDOW_MS * 2);
  assert.equal(expired, 1);
});

test("close cancels a pending recovery timeout", () => {
  const clock = fakeClock();
  let expired = 0;
  const recovery = new PeerRecoveryWindow(() => expired++, clock.schedule, clock.cancel);

  recovery.disconnected();
  recovery.close();
  assert.equal(recovery.recovering, false);
  assert.equal(clock.pending(), 0);
  clock.advance(PEER_RECOVERY_WINDOW_MS);
  assert.equal(expired, 0);
});

test("a stale recovery timeout cannot expire a newer recovery window", () => {
  const callbacks: (() => void)[] = [];
  let expired = 0;
  const recovery = new PeerRecoveryWindow(() => expired++, callback => { callbacks.push(callback); return callbacks.length; }, () => {});

  recovery.disconnected();
  recovery.connected();
  recovery.disconnected();
  callbacks[0]?.();
  assert.equal(expired, 0);
  assert.equal(recovery.recovering, true);
  callbacks[1]?.();
  assert.equal(expired, 1);
  assert.equal(recovery.recovering, false);
});
