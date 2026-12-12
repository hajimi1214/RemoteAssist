import assert from "node:assert/strict";
import test from "node:test";
import { checkGuestServiceHealth } from "./guestServiceHealth.ts";

const serviceAddress = "https://guest.example.test";

test("reports a successful anonymous health check for the current service", async () => {
  const controller = new AbortController();
  const checked: Array<{ url: string; signal: AbortSignal }> = [];
  const result = await checkGuestServiceHealth(
    serviceAddress,
    () => serviceAddress,
    async (url, signal) => { checked.push({ url, signal }); return 200; },
    controller.signal,
  );

  assert.equal(result.kind, "healthy");
  if (result.kind !== "healthy") return;
  assert.equal(result.address, serviceAddress);
  assert.equal(typeof result.elapsedMs, "number");
  assert.ok(result.elapsedMs >= 0);
  assert.deepEqual(checked, [{ url: serviceAddress, signal: controller.signal }]);
});

test("returns a fixed error message without exposing raw health failure details", async () => {
  const result = await checkGuestServiceHealth(
    serviceAddress,
    () => serviceAddress,
    async () => { throw new Error("synthetic raw response detail 7421"); },
    new AbortController().signal,
  );

  assert.equal(result.kind, "error");
  if (result.kind !== "error") return;
  assert.equal(result.address, serviceAddress);
  assert.doesNotMatch(result.message, /synthetic raw response detail 7421/);
});

test("turns a TimeoutError into safe timeout guidance", async () => {
  const timeout = new Error("synthetic private timeout detail 6382");
  timeout.name = "TimeoutError";
  const result = await checkGuestServiceHealth(
    serviceAddress,
    () => serviceAddress,
    async () => { throw timeout; },
    new AbortController().signal,
  );

  assert.equal(result.kind, "error");
  if (result.kind !== "error") return;
  assert.match(result.message, /超时/);
  assert.doesNotMatch(result.message, /synthetic private timeout detail 6382/);
});

test("does not send a request when no service address is configured", async () => {
  let requests = 0;
  const result = await checkGuestServiceHealth(
    null,
    () => null,
    async () => { requests++; return 200; },
    new AbortController().signal,
  );

  assert.equal(result.kind, "error");
  assert.equal(requests, 0);
});

test("does not send a request for the default placeholder service address", async () => {
  let requests = 0;
  const placeholderAddress = "https://configure-your-server.invalid";
  const result = await checkGuestServiceHealth(
    placeholderAddress,
    () => placeholderAddress,
    async () => { requests++; return 200; },
    new AbortController().signal,
  );

  assert.equal(result.kind, "error");
  assert.equal(requests, 0);
});

test("does not send a request for an invalid service address", async () => {
  let requests = 0;
  const invalidAddress = "not a valid service URL";
  const result = await checkGuestServiceHealth(
    invalidAddress,
    () => invalidAddress,
    async () => { requests++; return 200; },
    new AbortController().signal,
  );

  assert.equal(result.kind, "error");
  assert.equal(requests, 0);
});

test("discards a successful health result if the service changes while the request is pending", async () => {
  let currentAddress = serviceAddress;
  let finishCheck!: (status: number) => void;
  const pendingCheck = new Promise<number>(resolve => { finishCheck = resolve; });
  const pendingResult = checkGuestServiceHealth(
    serviceAddress,
    () => currentAddress,
    async () => pendingCheck,
    new AbortController().signal,
  );

  currentAddress = "https://replacement.example.test";
  finishCheck(200);

  assert.deepEqual(await pendingResult, { kind: "stale" });
});

test("discards a failed health result if the service changes while the request is pending", async () => {
  let currentAddress = serviceAddress;
  let failCheck!: (error: Error) => void;
  const pendingCheck = new Promise<number>((_resolve, reject) => { failCheck = reject; });
  const pendingResult = checkGuestServiceHealth(
    serviceAddress,
    () => currentAddress,
    async () => pendingCheck,
    new AbortController().signal,
  );

  currentAddress = "https://replacement.example.test";
  failCheck(new Error("synthetic stale failure detail 9254"));

  assert.deepEqual(await pendingResult, { kind: "stale" });
});
