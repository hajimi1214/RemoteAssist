import assert from "node:assert/strict";
import test from "node:test";
import {
  RetryableSignalingResumeError,
  retrySignalingResume,
  waitForDirectHostResume,
} from "./directHostWebSocketRecovery.ts";

class FakeSocket {
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  readyState = 0;
  sent: string[] = [];
  send(value: string) { this.sent.push(value); }
  open() { this.readyState = 1; this.onopen?.(new Event("open")); }
  message(value: unknown) { this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(value) })); }
  close(code = 1006) { this.readyState = 3; this.onclose?.(new CloseEvent("close", { code })); }
}

test("resume sends the role token only in the first frame and requires a resumed ready", async () => {
  const socket = new FakeSocket();
  const waiting = waitForDirectHostResume(socket as unknown as WebSocket, "session", "host-token", 1000);
  socket.open();
  socket.onopen?.(new Event("duplicate-open"));
  assert.deepEqual(JSON.parse(socket.sent[0]), { type: "resume", token: "host-token" });
  assert.equal(socket.sent.length, 1, "duplicate open events do not resend the host token");
  socket.message({ type: "ready", sessionId: "another-session", resumed: true });
  socket.message({ type: "ready", sessionId: "session" });
  socket.message({ type: "ready", sessionId: "session", resumed: true });
  await waiting;
  assert.equal(socket.onmessage, null);
});

test("resume rejects an initial-auth ready, authorization failure, socket close, and deadline", async () => {
  const initialReady = new FakeSocket();
  const waitingInitialReady = waitForDirectHostResume(initialReady as unknown as WebSocket, "session", "host-token", 1000);
  initialReady.open();
  initialReady.message({ type: "ready", sessionId: "session" });
  initialReady.message({ type: "error", sessionId: "session" });
  await assert.rejects(waitingInitialReady, { message: "direct_host_resume_rejected" });

  const rejected = new FakeSocket();
  const waitingRejected = waitForDirectHostResume(rejected as unknown as WebSocket, "session", "host-token", 1000);
  rejected.open();
  rejected.message({ type: "expired", sessionId: "session" });
  await assert.rejects(waitingRejected, { message: "direct_host_resume_rejected" });

  const closed = new FakeSocket();
  const waitingClosed = waitForDirectHostResume(closed as unknown as WebSocket, "session", "host-token", 1000);
  closed.open();
  closed.close();
  await assert.rejects(waitingClosed, { message: "direct_host_resume_retryable" });

  const timedOut = new FakeSocket();
  await assert.rejects(waitForDirectHostResume(timedOut as unknown as WebSocket, "session", "host-token", 1), { message: "direct_host_resume_attempt_timeout" });
});

test("transient resume failures retry within one deadline and can succeed", async () => {
  const timeouts: number[] = [];
  let attempts = 0;
  const result = await retrySignalingResume(Date.now() + 1_000, async timeoutMs => {
    timeouts.push(timeoutMs);
    attempts++;
    if (attempts < 3) throw new RetryableSignalingResumeError();
    return "resumed";
  }, 1, 200);

  assert.equal(result, "resumed");
  assert.equal(attempts, 3);
  assert.ok(timeouts.every(timeoutMs => timeoutMs > 0 && timeoutMs <= 200));
});

test("resume retry stops before another dial when its session is no longer active", async () => {
  let active = true;
  let attempts = 0;
  await assert.rejects(retrySignalingResume(Date.now() + 1_000, async () => {
    attempts++;
    active = false;
    throw new RetryableSignalingResumeError();
  }, 1, 200, () => active), { message: "direct_host_resume_stale" });
  assert.equal(attempts, 1);
});

test("a late successful resume is rejected after abort or session invalidation", async () => {
  for (const invalidate of ["abort", "session"] as const) {
    const abort = new AbortController();
    let active = true;
    let resolveAttempt!: (value: string) => void;
    const waiting = retrySignalingResume(Date.now() + 1_000, () => new Promise(resolve => { resolveAttempt = resolve; }), 0, 200, () => active, abort.signal);
    if (invalidate === "abort") abort.abort();
    else active = false;
    resolveAttempt("stale-resume");
    await assert.rejects(waiting, { message: "direct_host_resume_stale" });
  }
});

test("aborting the retry backoff stops immediately without another dial", async () => {
  const abort = new AbortController();
  let attempts = 0;
  const waiting = retrySignalingResume(Date.now() + 5_000, async () => {
    attempts++;
    throw new RetryableSignalingResumeError();
  }, 1_000, 200, () => true, abort.signal);
  await new Promise(resolve => setTimeout(resolve, 0));
  abort.abort();
  await assert.rejects(waiting, { message: "direct_host_resume_stale" });
  assert.equal(attempts, 1);
});

test("aborting a pending resume closes the replacement socket and removes handlers", async () => {
  const socket = new FakeSocket();
  const abort = new AbortController();
  const waiting = waitForDirectHostResume(socket as unknown as WebSocket, "session", "host-token", 10_000, undefined, abort.signal);
  abort.abort();
  await assert.rejects(waiting, { message: "direct_host_resume_stale" });
  assert.equal(socket.readyState, 3);
  assert.equal(socket.onopen, null);
  assert.equal(socket.onmessage, null);
  assert.equal(socket.onclose, null);
});

test("resume authorization rejection is terminal and does not dial again", async () => {
  let attempts = 0;
  await assert.rejects(retrySignalingResume(Date.now() + 1_000, async () => {
    attempts++;
    throw new Error("direct_host_resume_rejected");
  }), { message: "direct_host_resume_rejected" });

  assert.equal(attempts, 1);
});

test("a resumed callback exception fails closed instead of waiting for the attempt timeout", async () => {
  const socket = new FakeSocket();
  const waiting = waitForDirectHostResume(socket as unknown as WebSocket, "session", "host-token", 10_000, () => {
    throw new Error("stale resume callback");
  });
  socket.open();
  socket.message({ type: "ready", sessionId: "session", resumed: true, peerConnected: true });
  await assert.rejects(waiting, { message: "direct_host_resume_stale" });
  assert.equal(socket.onmessage, null);
});

test("resume authentication close is terminal while an HTTP upgrade failure remains retryable", async () => {
  const rejected = new FakeSocket();
  const waitingRejected = waitForDirectHostResume(rejected as unknown as WebSocket, "session", "host-token", 1000);
  rejected.open();
  rejected.close(1008);
  await assert.rejects(waitingRejected, { message: "direct_host_resume_rejected" });

  const transient = new FakeSocket();
  const waitingTransient = waitForDirectHostResume(transient as unknown as WebSocket, "session", "host-token", 1000);
  transient.open();
  transient.onerror?.(new Event("error"));
  const expectedRetry = assert.rejects(waitingTransient, { message: "direct_host_resume_retryable" });
  transient.close(1006);
  await expectedRetry;
});

test("a signaling error without a close ends the resume attempt immediately", async () => {
  const socket = new FakeSocket();
  const waiting = waitForDirectHostResume(socket as unknown as WebSocket, "session", "host-token", 10_000);
  socket.open();
  socket.onerror?.(new Event("error"));
  await assert.rejects(waiting, { message: "direct_host_resume_retryable" });
  assert.equal(socket.onmessage, null);
  assert.equal(socket.onclose, null);
});

test("resume deadline prevents another attempt after a transient attempt overruns it", async () => {
  let attempts = 0;
  await assert.rejects(retrySignalingResume(Date.now() + 10, async () => {
    attempts++;
    await new Promise(resolve => setTimeout(resolve, 20));
    throw new RetryableSignalingResumeError();
  }, 1), { message: "direct_host_resume_timeout" });

  assert.equal(attempts, 1);
});

test("invalid resume timeout fails closed immediately", async () => {
  const socket = new FakeSocket();
  await assert.rejects(
    waitForDirectHostResume(socket as unknown as WebSocket, "session", "host-token", Number.NaN),
    { message: "direct_host_resume_attempt_timeout" },
  );
  assert.equal(socket.onmessage, null);
});

test("invalid retry timing inputs are normalized before an attempt", async () => {
  let timeoutMs = -1;
  const result = await retrySignalingResume(Date.now() + 1_000, async value => {
    timeoutMs = value;
    return "resumed";
  }, Number.NaN, Number.NaN);
  assert.equal(result, "resumed");
  assert.equal(timeoutMs, 1);
});

test("invalid resume deadline fails before dialing", async () => {
  let attempts = 0;
  await assert.rejects(
    retrySignalingResume(Number.NaN, async () => {
      attempts++;
      return "resumed";
    }),
    { message: "direct_host_resume_timeout" },
  );
  assert.equal(attempts, 0);
});

test("a resume result that arrives after the deadline is rejected", async () => {
  await assert.rejects(retrySignalingResume(Date.now() + 10, async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
    return "late-resume";
  }), { message: "direct_host_resume_timeout" });
});
