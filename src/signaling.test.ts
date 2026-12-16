import assert from "node:assert/strict";
import test from "node:test";
import { SignalingClient, SignalingHttpError } from "./signaling.ts";

test("one-time assistance creates a host code and joins it with the entered code", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    const payload = url.endsWith("/api/v1/share-sessions")
      ? { id: "session-1", code: "12345678", hostToken: "host-capability-token", expiresAt: "2026-11-24T12:00:00Z" }
      : { id: "session-1", controllerToken: "controller-capability-token", expiresAt: "2026-11-24T12:00:00Z" };
    return new Response(JSON.stringify(payload), { status: url.endsWith("/api/v1/share-sessions") ? 201 : 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const signaling = new SignalingClient("https://assist.example.test");
    const host = await signaling.createCodeSession("host-access-token");
    const controller = await signaling.joinCodeSession("controller-access-token", host.code);
    assert.equal(host.code, "12345678");
    assert.equal(controller.controllerToken, "controller-capability-token");
    assert.deepEqual(calls.map(call => call.url), [
      "https://assist.example.test/api/v1/share-sessions",
      "https://assist.example.test/api/v1/control-sessions/join"
    ]);
    assert.deepEqual(calls.map(call => JSON.parse(String(call.init?.body))), [{}, { code: "12345678" }]);
    assert.deepEqual(calls.map(call => new Headers(call.init?.headers).get("Authorization")), [
      "Bearer host-access-token", "Bearer controller-access-token"
    ]);
    assert.deepEqual(calls.map(call => call.init?.credentials), ["omit", "omit"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("updateDevice sends the authenticated patch contract and returns its device", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const device = {
    id: "device/42 #1",
    userId: "user-1",
    deviceName: "Workstation",
    deviceFingerprint: "fingerprint-1",
    osName: "Windows",
    appVersion: "1.0.0",
    note: "Updated note",
    lastSeenAt: "2026-12-09T00:00:00Z",
    online: true,
    current: false,
  };

  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify({ device }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    const signaling = new SignalingClient("https://assist.example.test");
    const updated = await signaling.updateDevice("device-access-token", "device/42 #1", "Updated note");

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://assist.example.test/api/v1/devices/device%2F42%20%231");
    assert.equal(calls[0].init?.method, "PATCH");
    assert.equal(calls[0].init?.body, JSON.stringify({ note: "Updated note" }));
    assert.equal(new Headers(calls[0].init?.headers).get("Authorization"), "Bearer device-access-token");
    assert.equal(calls[0].init?.credentials, "omit");
    assert.equal(calls[0].init?.redirect, "error");
    assert.deepEqual(updated, device);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("registerDevice binds the current refresh token without placing it in the URL or authorization header", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const device = {
    id: "device-1",
    userId: "user-1",
    deviceName: "Workstation",
    deviceFingerprint: "fingerprint-1",
    osName: "Windows",
    appVersion: "1.0.0",
    note: "",
    lastSeenAt: "2026-12-09T00:00:00Z",
    online: true,
    current: true,
  };
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify({ device }), {
      status: 201,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    const signaling = new SignalingClient("https://assist.example.test");
    await signaling.registerDevice("device-access-token", "current-refresh-token", {
      deviceName: "Workstation",
      deviceFingerprint: "fingerprint-1",
      osName: "Windows",
      appVersion: "1.0.0",
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://assist.example.test/api/v1/devices/register");
    assert.equal(calls[0].url.includes("current-refresh-token"), false);
    assert.equal(calls[0].init?.method, "POST");
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
      deviceName: "Workstation",
      deviceFingerprint: "fingerprint-1",
      osName: "Windows",
      appVersion: "1.0.0",
      refreshToken: "current-refresh-token",
    });
    assert.equal(new Headers(calls[0].init?.headers).get("Authorization"), "Bearer device-access-token");
    assert.equal(new Headers(calls[0].init?.headers).has("Cookie"), false);
    assert.equal(calls[0].init?.credentials, "omit");
    assert.equal(calls[0].init?.redirect, "error");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("revokeDevice sends an authenticated DELETE with an encoded device ID", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify({ status: "revoked" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    const signaling = new SignalingClient("https://assist.example.test");
    await signaling.revokeDevice("owner-access-token", "device/42 #1");

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://assist.example.test/api/v1/devices/device%2F42%20%231");
    assert.equal(calls[0].init?.method, "DELETE");
    assert.equal(calls[0].init?.body, undefined);
    assert.equal(new Headers(calls[0].init?.headers).get("Authorization"), "Bearer owner-access-token");
    assert.equal(new Headers(calls[0].init?.headers).has("Cookie"), false);
    assert.equal(calls[0].url.includes("owner-access-token"), false);
    assert.equal(calls[0].init?.credentials, "omit");
    assert.equal(calls[0].init?.redirect, "error");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("revokeDevice rejects when the server does not revoke the device", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("unavailable", { status: 503 });

  try {
    const signaling = new SignalingClient("https://assist.example.test");
    await assert.rejects(
      signaling.revokeDevice("owner-access-token", "device-to-revoke"),
      error => error instanceof SignalingHttpError && error.status === 503,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a protected 401 invokes recovery once and retries with the replacement access token", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; token: string | null }> = [];
  globalThis.fetch = async (input, init) => {
    requests.push({ url: String(input), token: new Headers(init?.headers).get("Authorization") });
    if (requests.length === 1) return new Response("expired", { status: 401 });
    return new Response(JSON.stringify({ id: "session-1", code: "12345678", hostToken: "host-capability", expiresAt: "2026-12-10T12:00:00Z" }), {
      status: 201,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    const signaling = new SignalingClient("https://assist.example.test");
    const recovered: string[] = [];
    signaling.setUnauthorizedAccessRecovery(async failedToken => {
      recovered.push(failedToken);
      return "fresh-access-token";
    });

    const result = await signaling.createCodeSession("stale-access-token");
    assert.equal(result.id, "session-1");
    assert.deepEqual(recovered, ["stale-access-token"]);
    assert.deepEqual(requests.map(request => request.token), [
      "Bearer stale-access-token",
      "Bearer fresh-access-token",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a retrying 401 is returned without invoking recovery a second time", async () => {
  const originalFetch = globalThis.fetch;
  let requestCount = 0;
  let recoveryCount = 0;
  globalThis.fetch = async () => {
    requestCount += 1;
    return new Response("still unauthorized", { status: 401 });
  };

  try {
    const signaling = new SignalingClient("https://assist.example.test");
    signaling.setUnauthorizedAccessRecovery(async () => {
      recoveryCount += 1;
      return "fresh-access-token";
    });

    await assert.rejects(
      signaling.createCodeSession("stale-access-token"),
      error => error instanceof SignalingHttpError && error.status === 401 && error.message.includes("still unauthorized"),
    );
    assert.equal(requestCount, 2);
    assert.equal(recoveryCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a declined recovery after an identity or service switch leaves the original 401", async () => {
  const originalFetch = globalThis.fetch;
  let requestCount = 0;
  let recoveryCount = 0;
  globalThis.fetch = async () => {
    requestCount += 1;
    return new Response("initial unauthorized", { status: 401 });
  };

  try {
    const signaling = new SignalingClient("https://assist.example.test");
    signaling.setUnauthorizedAccessRecovery(async failedToken => {
      recoveryCount += 1;
      assert.equal(failedToken, "stale-access-token");
      return null;
    });

    await assert.rejects(
      signaling.createCodeSession("stale-access-token"),
      error => error instanceof SignalingHttpError && error.status === 401 && error.message.includes("initial unauthorized"),
    );
    assert.equal(requestCount, 1);
    assert.equal(recoveryCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a failed recovery keeps the original protected 401 and does not retry", async () => {
  const originalFetch = globalThis.fetch;
  let requestCount = 0;
  let recoveryCount = 0;
  globalThis.fetch = async () => {
    requestCount += 1;
    return new Response("initial unauthorized", { status: 401 });
  };

  try {
    const signaling = new SignalingClient("https://assist.example.test");
    signaling.setUnauthorizedAccessRecovery(async () => {
      recoveryCount += 1;
      throw new Error("refresh unavailable");
    });

    await assert.rejects(
      signaling.createCodeSession("stale-access-token"),
      error => error instanceof SignalingHttpError && error.status === 401 && error.message.includes("initial unauthorized"),
    );
    assert.equal(requestCount, 1);
    assert.equal(recoveryCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("anonymous login and me validation 401s do not trigger recovery", async () => {
  const originalFetch = globalThis.fetch;
  let requestCount = 0;
  let recoveryCount = 0;
  globalThis.fetch = async () => {
    requestCount += 1;
    return new Response("unauthorized", { status: 401 });
  };

  try {
    const signaling = new SignalingClient("https://assist.example.test");
    signaling.setUnauthorizedAccessRecovery(async () => {
      recoveryCount += 1;
      return "replacement-access-token";
    });

    await assert.rejects(signaling.login("alice", "test-only-password"), error => error instanceof SignalingHttpError && error.status === 401);
    await assert.rejects(signaling.me("stale-access-token"), error => error instanceof SignalingHttpError && error.status === 401);
    assert.equal(requestCount, 2);
    assert.equal(recoveryCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("signaling WebSocket retains the configured HTTPS origin and upgrades to WSS", () => {
  const signaling = new SignalingClient("https://assist.example.test:8443");

  assert.equal(
    signaling.wsURL("session-1", "host"),
    "wss://assist.example.test:8443/api/v1/ws?sessionId=session-1&role=host",
  );
});

test("signaling requests reject insecure non-LAN endpoints before sending credentials", async () => {
  const originalFetch = globalThis.fetch;
  const requestedURLs: string[] = [];
  globalThis.fetch = async (input) => {
    requestedURLs.push(String(input));
    return new Response("{}", { status: 200 });
  };

  try {
    const signaling = new SignalingClient("http://assist.example.test");

    await assert.rejects(signaling.createCodeSession("access-token"), /signaling_service_requires_tls/);
    assert.deepEqual(requestedURLs, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("candidate health check sends an anonymous GET to /healthz without mutating the current service", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify({ status: "ok" }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  try {
    const signaling = new SignalingClient("https://current.example.test");
    await signaling.testServerHealth("https://candidate.example.test:8443/");

    assert.equal(signaling.serviceURL(), "https://current.example.test");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://candidate.example.test:8443/healthz");
    assert.equal(calls[0].init?.method, "GET");
    assert.equal(calls[0].init?.credentials, "omit");
    assert.equal(calls[0].init?.redirect, "error");
    assert.equal(new Headers(calls[0].init?.headers).has("Authorization"), false);
    assert.equal(new Headers(calls[0].init?.headers).has("Cookie"), false);
    assert.ok(calls[0].init?.signal instanceof AbortSignal);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("candidate health check returns its measured elapsed milliseconds only after success", async () => {
  const originalFetch = globalThis.fetch;
  const originalPerformanceNow = performance.now;
  const times = [120, 137.5];
  performance.now = () => times.shift() ?? 137.5;
  globalThis.fetch = async () => new Response(JSON.stringify({ status: "ok" }), { status: 200 });

  try {
    const signaling = new SignalingClient("https://current.example.test");
    assert.equal(await signaling.testServerHealth("https://candidate.example.test"), 17.5);
  } finally {
    globalThis.fetch = originalFetch;
    performance.now = originalPerformanceNow;
  }
});

test("candidate health check cancellation aborts the pending anonymous request", async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  const cancellation = new DOMException("Synthetic candidate check cancellation", "AbortError");
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    const signal = init?.signal;
    assert.ok(signal instanceof AbortSignal);
    return new Promise<Response>((_resolve, reject) => {
      if (signal.aborted) { reject(signal.reason); return; }
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };

  try {
    const signaling = new SignalingClient("https://current.example.test");
    const result = signaling.testServerHealth("https://candidate.example.test:8443/", controller.signal);
    void result.catch(() => undefined);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://candidate.example.test:8443/healthz");
    assert.equal(calls[0].init?.method, "GET");
    assert.equal(calls[0].init?.cache, "no-store");
    assert.equal(calls[0].init?.credentials, "omit");
    assert.equal(calls[0].init?.redirect, "error");
    assert.equal(new Headers(calls[0].init?.headers).has("Authorization"), false);
    assert.equal(new Headers(calls[0].init?.headers).has("Cookie"), false);

    controller.abort(cancellation);
    assert.equal(calls[0].init?.signal?.aborted, true);
    await assert.rejects(result, error => error === cancellation);
    assert.equal(signaling.serviceURL(), "https://current.example.test");
  } finally {
    controller.abort(cancellation);
    globalThis.fetch = originalFetch;
  }
});

test("candidate health check cancellation respects an already-aborted caller signal", async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  const cancellation = new DOMException("Synthetic early cancellation", "AbortError");
  controller.abort(cancellation);
  globalThis.fetch = async (_input, init) => {
    assert.ok(init?.signal instanceof AbortSignal);
    assert.equal(init.signal.aborted, true);
    throw init.signal.reason;
  };

  try {
    const signaling = new SignalingClient("https://current.example.test");
    await assert.rejects(
      signaling.testServerHealth("https://candidate.example.test", controller.signal),
      error => error === cancellation,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("candidate health check cancellation rejects a healthy response that arrives after abort", async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  const cancellation = new DOMException("Synthetic late-response cancellation", "AbortError");
  let deliverResponse!: (response: Response) => void;
  globalThis.fetch = () => new Promise<Response>(resolve => { deliverResponse = resolve; });

  try {
    const signaling = new SignalingClient("https://current.example.test");
    const result = signaling.testServerHealth("https://candidate.example.test", controller.signal);
    void result.catch(() => undefined);
    controller.abort(cancellation);
    deliverResponse(new Response(JSON.stringify({ status: "ok" }), { status: 200 }));
    await assert.rejects(result, error => error === cancellation);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("candidate health check cancellation rejects a healthy body that arrives after abort", async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  const cancellation = new DOMException("Synthetic late-body cancellation", "AbortError");
  let deliverBody!: (body: unknown) => void;
  let startBody!: () => void;
  const bodyStarted = new Promise<void>(resolve => { startBody = resolve; });
  const delayedBody = new Promise<unknown>(resolve => { deliverBody = resolve; });
  globalThis.fetch = async () => ({
    status: 200,
    json: async () => {
      startBody();
      return delayedBody;
    },
  } as Response);

  try {
    const signaling = new SignalingClient("https://current.example.test");
    const result = signaling.testServerHealth("https://candidate.example.test", controller.signal);
    void result.catch(() => undefined);
    await bodyStarted;
    controller.abort(cancellation);
    deliverBody({ status: "ok" });
    await assert.rejects(result, error => error === cancellation);
  } finally {
    controller.abort(cancellation);
    globalThis.fetch = originalFetch;
  }
});

test("candidate health check cancellation keeps the 15-second deadline with or without a caller signal", async () => {
  const originalFetch = globalThis.fetch;
  const originalTimeout = AbortSignal.timeout;
  const timeoutDurations: number[] = [];

  try {
    for (const suppliedCallerSignal of [false, true]) {
      const deadline = new AbortController();
      const caller = new AbortController();
      const timeout = new DOMException("Synthetic health deadline", "TimeoutError");
      AbortSignal.timeout = milliseconds => {
        timeoutDurations.push(milliseconds);
        return deadline.signal;
      };
      globalThis.fetch = async (_input, init) => {
        const signal = init?.signal;
        assert.ok(signal instanceof AbortSignal);
        return new Promise<Response>((_resolve, reject) => {
          if (signal.aborted) { reject(signal.reason); return; }
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      };

      const signaling = new SignalingClient("https://current.example.test");
      const result = signaling.testServerHealth("https://candidate.example.test", suppliedCallerSignal ? caller.signal : undefined);
      void result.catch(() => undefined);
      deadline.abort(timeout);
      await assert.rejects(result, error => error === timeout);
      assert.equal(caller.signal.aborted, false);
    }
    assert.deepEqual(timeoutDurations, [15_000, 15_000]);
  } finally {
    AbortSignal.timeout = originalTimeout;
    globalThis.fetch = originalFetch;
  }
});

test("candidate health check rejects instead of returning elapsed milliseconds on failure", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ status: "unavailable" }), { status: 200 });

  try {
    const signaling = new SignalingClient("https://current.example.test");
    await assert.rejects(signaling.testServerHealth("https://candidate.example.test"), /signaling_health_unhealthy/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("current service health check remains anonymous and leaves the configured address unchanged", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify({ status: "ok" }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  try {
    const signaling = new SignalingClient("https://current.example.test");
    await signaling.testServerHealth(signaling.serviceURL());

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://current.example.test/healthz");
    assert.equal(calls[0].init?.method, "GET");
    assert.equal(calls[0].init?.credentials, "omit");
    assert.equal(new Headers(calls[0].init?.headers).has("Authorization"), false);
    assert.equal(signaling.serviceURL(), "https://current.example.test");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("candidate health check rejects unhealthy, non-200, and malformed responses", async () => {
  const originalFetch = globalThis.fetch;
  let response: Response;
  globalThis.fetch = async () => response;
  const signaling = new SignalingClient("https://current.example.test");

  try {
    response = new Response(JSON.stringify({ status: "unavailable" }), { status: 200 });
    await assert.rejects(signaling.testServerHealth("https://candidate.example.test"), /signaling_health_unhealthy/);

    response = new Response(JSON.stringify({ status: "ok" }), { status: 503 });
    await assert.rejects(signaling.testServerHealth("https://candidate.example.test"), SignalingHttpError);

    response = new Response("not json", { status: 200 });
    await assert.rejects(signaling.testServerHealth("https://candidate.example.test"), /signaling_health_invalid_response/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("candidate health check rejects invalid endpoints before making a request", async () => {
  const originalFetch = globalThis.fetch;
  const requestedURLs: string[] = [];
  globalThis.fetch = async input => {
    requestedURLs.push(String(input));
    return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
  };

  try {
    const signaling = new SignalingClient("https://current.example.test");
    for (const address of [
      "",
      "http://candidate.example.test",
      "https://user:password@candidate.example.test",
      "https://candidate.example.test/api",
      "https://candidate.example.test/?token=value",
    ]) {
      await assert.rejects(signaling.testServerHealth(address));
    }
    assert.deepEqual(requestedURLs, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("candidate health check rejects redirects instead of following them", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; redirect?: RequestRedirect }> = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), redirect: init?.redirect });
    if (init?.redirect === "error") throw new TypeError("Redirect rejected");
    return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
  };

  try {
    const signaling = new SignalingClient("https://current.example.test");
    await assert.rejects(signaling.testServerHealth("https://candidate.example.test"), TypeError);
    assert.deepEqual(calls, [{ url: "https://candidate.example.test/healthz", redirect: "error" }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("service version uses the authenticated, current-service endpoint", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify({ version: "0.15.1-alpha" }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  try {
    const signaling = new SignalingClient("https://assist.example.test");
    assert.equal(await signaling.serviceVersion("current-access-token"), "0.15.1-alpha");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://assist.example.test/api/v1/service/version");
    assert.equal(calls[0].init?.method, undefined);
    assert.equal(new Headers(calls[0].init?.headers).get("Authorization"), "Bearer current-access-token");
    assert.equal(new Headers(calls[0].init?.headers).has("Cookie"), false);
    assert.equal(calls[0].init?.credentials, "omit");
    assert.equal(calls[0].init?.redirect, "error");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("service version treats old, missing, invalid, and overlong values as unknown", async () => {
  const originalFetch = globalThis.fetch;
  const payloads: unknown[] = [
    { status: "ok" },
    {},
    { version: null },
    { version: 15 },
    { version: "" },
    { version: "   " },
    { version: "<script>alert(1)</script>" },
    { version: "bad\nversion" },
    { version: "v".repeat(129) },
  ];
  let index = 0;
  globalThis.fetch = async () => new Response(JSON.stringify(payloads[index++]), { status: 200 });

  try {
    const signaling = new SignalingClient("https://assist.example.test");
    for (let i = 0; i < payloads.length; i++) {
      assert.equal(await signaling.serviceVersion("access-token"), null, `payload ${i} should be unknown`);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("service version request failure is non-fatal and reported as unknown", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("unavailable", { status: 503 });

  try {
    const signaling = new SignalingClient("https://assist.example.test");
    assert.equal(await signaling.serviceVersion("access-token"), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

for (const status of [307, 308]) {
  test(`signaling login rejects cross-origin ${status} redirects without forwarding credentials`, async () => {
    const originalFetch = globalThis.fetch;
    const origin = "https://assist.example.test";
    const redirectTarget = "https://collector.example.test/credentials";
    const requests: Array<{ url: string; body?: BodyInit | null; redirect?: RequestRedirect }> = [];

    globalThis.fetch = async (input, init) => {
      const url = String(input);
      requests.push({ url, body: init?.body, redirect: init?.redirect });

      if (url === `${origin}/api/v1/auth/login`) {
        const redirectResponse = new Response(null, { status, headers: { Location: redirectTarget } });
        // Model Fetch's redirect:error behavior. With the default "follow" mode,
        // a 307/308 preserves the POST body and would send it to the target.
        if (init?.redirect === "error") {
          throw new TypeError(`Fetch rejected ${status} redirect`);
        }
        requests.push({ url: new URL(redirectResponse.headers.get("Location")!, url).toString(), body: init?.body });
        return new Response(JSON.stringify({ accessToken: "unexpected-token" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      return new Response("unexpected redirect target request", { status: 500 });
    };

    try {
      const signaling = new SignalingClient(origin);
      await assert.rejects(signaling.login("alice", "test-only-value-42"), TypeError);

      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, `${origin}/api/v1/auth/login`);
      assert.equal(requests[0].redirect, "error");
      assert.match(String(requests[0].body), /test-only-value-42/);
      assert.equal(requests.some(request => request.url === redirectTarget), false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}

test("signaling requests reject embedded credentials, paths, and URL parameters", async () => {
  const originalFetch = globalThis.fetch;
  const requestedURLs: string[] = [];
  globalThis.fetch = async (input) => {
    requestedURLs.push(String(input));
    return new Response("{}", { status: 200 });
  };

  try {
    for (const address of [
      "https://user:pass@assist.example.test",
      "https://assist.example.test/api",
      "https://assist.example.test/?token=value",
      "https://assist.example.test/#fragment",
    ]) {
      const signaling = new SignalingClient(address);
      await assert.rejects(signaling.createCodeSession("access-token"), /invalid_signaling_service_url/);
    }
    assert.deepEqual(requestedURLs, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("adminStatus forwards caller cancellation to fetch and rejects a stale body after abort", async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  const cancellation = new DOMException("Synthetic administrator status cancellation", "AbortError");
  const staleBody = { status: "stale-status", identityStorage: "stale-storage", requiresHostConsent: false };
  let fetchSignal: AbortSignal | null | undefined;
  let deliverBody!: (body: unknown) => void;
  let startBody!: () => void;
  const bodyStarted = new Promise<void>(resolve => { startBody = resolve; });
  const delayedBody = new Promise<unknown>(resolve => { deliverBody = resolve; });
  globalThis.fetch = async (_input, init) => {
    fetchSignal = init?.signal;
    return {
      ok: true,
      json: async () => {
        startBody();
        return delayedBody;
      },
    } as Response;
  };

  try {
    const signaling = new SignalingClient("https://assist.example.test");
    const result = signaling.adminStatus("invalid-test-access", controller.signal);
    void result.catch(() => undefined);
    await bodyStarted;
    controller.abort(cancellation);
    deliverBody(staleBody);

    await assert.rejects(result, error => error === cancellation);
    assert.ok(fetchSignal instanceof AbortSignal);
    assert.equal(fetchSignal.aborted, true);
    assert.equal(fetchSignal.reason, cancellation);
  } finally {
    controller.abort(cancellation);
    deliverBody(staleBody);
    globalThis.fetch = originalFetch;
  }
});

test("ICE configuration exposes credential lifetime while the legacy server list stays available", async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  const configuration = {
    iceServers: [{ urls: ["turn:relay.example.test"], username: "expiry:opaque", credential: "credential" }],
    credentialLifetimeSeconds: 60,
  };
  const signals: AbortSignal[] = [];
  globalThis.fetch = async (_input, init) => {
    signals.push(init?.signal as AbortSignal);
    return new Response(JSON.stringify(configuration), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  try {
    const signaling = new SignalingClient("https://assist.example.test");
    assert.deepEqual(await signaling.iceConfiguration("access-token", controller.signal), configuration);
    assert.deepEqual(await signaling.iceServers("access-token"), configuration.iceServers);
    assert.equal(signals.length, 2);
    assert.equal(signals[0].aborted, false);
    assert.equal(signals[1].aborted, false);
  } finally {
    controller.abort();
    globalThis.fetch = originalFetch;
  }
});
