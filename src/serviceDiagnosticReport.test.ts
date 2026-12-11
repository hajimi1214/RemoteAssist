import assert from "node:assert/strict";
import test from "node:test";
import { createServiceDiagnosticReport } from "./serviceDiagnosticReport.ts";

const now = Date.parse("2026-12-12T04:00:00.000Z");
const currentAddress = "https://192.168.1.44:8443";
type Input = Parameters<typeof createServiceDiagnosticReport>[0];
const baseInput: Input = {
  clientVersion: "0.15.1-alpha",
  serviceProfile: "lan",
  signalingStatus: "Connected",
  serviceAddress: currentAddress,
  healthCheckPending: false,
  healthCheckResult: null,
  serverVersion: "server-build_0.15.1-alpha",
};

function report(overrides: Partial<Input> = {}) {
  return createServiceDiagnosticReport({ ...baseInput, ...overrides }, now);
}

test("service diagnostic maps signaling connection state to safe labels", () => {
  const cases = [
    { signalingStatus: "Connected", expected: "在线" },
    { signalingStatus: "Connecting", expected: "连接中" },
    { signalingStatus: "Disconnected", expected: "离线" },
    { signalingStatus: "unexpected private server state", expected: "未知" },
  ];

  for (const { signalingStatus, expected } of cases) {
    assert.match(report({ signalingStatus }), new RegExp(`信令连接：${expected}`));
  }
});

test("service diagnostic distinguishes unchecked, pending, expired, and current health results", () => {
  assert.match(report(), /最近健康检查：未检查/);
  assert.match(report({ healthCheckPending: true }), /最近健康检查：检查中/);

  const priorResult = { address: currentAddress, ok: true, checkedAt: now - 30_001, message: "private message" };
  assert.match(report({ healthCheckResult: priorResult }), /最近健康检查：已过期/);

  const otherServiceResult = { address: "https://10.0.0.9:8443", ok: true, checkedAt: now, message: "private message" };
  const unmatched = report({ healthCheckResult: otherServiceResult });
  assert.match(unmatched, /最近健康检查：未检查/);
  assert.doesNotMatch(unmatched, /通过|未通过|已过期/);

  const currentResult = { address: currentAddress, ok: true, checkedAt: now - 1_000, message: "private message" };
  const current = report({ healthCheckResult: currentResult });
  assert.match(current, /最近健康检查：通过/);
  assert.match(current, /2026-12-12T03:59:59\.000Z/);

  const failedResult = { address: currentAddress, ok: false, checkedAt: now - 1_000, message: "private failure detail" };
  assert.match(report({ healthCheckResult: failedResult }), /最近健康检查：未通过/);
});

test("service diagnostic includes only a validated service version", () => {
  assert.match(report(), /服务端版本：server-build_0\.15\.1-alpha/);
  assert.match(report({ serverVersion: null }), /服务端版本：未知/);
  const unsafe = report({ serverVersion: "https://private.example.invalid/?token=secret" });
  assert.match(unsafe, /服务端版本：未知/);
  assert.doesNotMatch(unsafe, /private\.example\.invalid|token=secret/);
});

test("service diagnostic excludes addresses, identities, credentials, transport details, and raw errors", () => {
  const reportText = createServiceDiagnosticReport({
    clientVersion: "0.15.1-alpha",
    serviceProfile: "lan",
    signalingStatus: "Connected",
    serviceAddress: currentAddress,
    healthCheckPending: false,
    healthCheckResult: {
      address: currentAddress,
      ok: false,
      checkedAt: now,
      message: "synthetic private response body",
      responseBody: "synthetic private response body",
      rawError: "synthetic raw exception",
      username: "alice-private-user",
      accessToken: "access-token-secret",
      refreshToken: "refresh-token-secret",
      turnCredential: "turn-credential-secret",
      iceCandidate: "candidate:192.0.2.10 54789 typ relay",
      sdp: "v=0\r\no=private-peer",
    } as never,
    serverVersion: "server-build_0.15.1-alpha",
  }, now);

  for (const sensitiveValue of [
    "https://192.168.1.44:8443",
    "192.168.1.44",
    "https://10.0.0.9:8443",
    "alice-private-user",
    "access-token-secret",
    "refresh-token-secret",
    "turn-credential-secret",
    "candidate:192.0.2.10",
    "54789",
    "v=0",
    "private-peer",
    "synthetic private response body",
    "synthetic raw exception",
  ]) {
    assert.equal(reportText.includes(sensitiveValue), false, `service diagnostic leaked ${sensitiveValue}`);
  }
  assert.match(reportText, /服务类型：局域网服务/);
});
