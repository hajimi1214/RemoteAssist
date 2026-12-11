import assert from "node:assert/strict";
import test from "node:test";
import { SignalingHttpError } from "./signaling.ts";
import { serviceHealthCheckMessage, serviceHealthCheckSuccessMessage } from "./serviceHealthCheckMessage.ts";
import { serviceHealthCheckStatus } from "./serviceHealthCheckStatus.ts";

test("guest service card reports an online current service after a successful anonymous check", () => {
  const result = { address: "https://lan.example.test:8443", ok: true, message: "health check passed", checkedAt: 1_000 };
  assert.deepEqual(serviceHealthCheckStatus({
    userPresent: false,
    serviceStatus: "Disconnected",
    currentAddress: result.address,
    healthResult: result,
    now: result.checkedAt,
  }), {
    label: "信令服务在线",
    online: true,
    healthResult: result,
  });
});

test("guest service health result remains current at the 30-second expiry boundary", () => {
  const result = { address: "https://lan.example.test:8443", ok: true, message: "health check passed", checkedAt: 10_000 };
  const status = serviceHealthCheckStatus({
    userPresent: false,
    serviceStatus: "Disconnected",
    currentAddress: result.address,
    healthResult: result,
    now: result.checkedAt + 30_000,
  });

  assert.equal(status.label, "信令服务在线");
  assert.equal(status.online, true);
  assert.equal(status.healthResult, result);
});

test("guest service health result expires after 30 seconds and no longer reports online", () => {
  const result = { address: "https://lan.example.test:8443", ok: true, message: "health check passed", checkedAt: 10_000 };
  const status = serviceHealthCheckStatus({
    userPresent: false,
    serviceStatus: "Disconnected",
    currentAddress: result.address,
    healthResult: result,
    now: result.checkedAt + 30_001,
  });

  assert.match(status.label, /过期/);
  assert.equal(status.online, false);
  assert.equal(status.healthResult, null);
});

test("guest service health result from the future is ignored instead of reporting online", () => {
  const result = { address: "https://lan.example.test:8443", ok: true, message: "health check passed", checkedAt: 10_001 };
  const status = serviceHealthCheckStatus({
    userPresent: false,
    serviceStatus: "Disconnected",
    currentAddress: result.address,
    healthResult: result,
    now: 10_000,
  });

  assert.match(status.label, /时间异常/);
  assert.equal(status.online, false);
  assert.equal(status.healthResult, null);
});

test("expired guest failure result stops being presented as the current health result", () => {
  const result = { address: "https://lan.example.test:8443", ok: false, message: "service unavailable", checkedAt: 10_000 };
  const status = serviceHealthCheckStatus({
    userPresent: false,
    serviceStatus: "Disconnected",
    currentAddress: result.address,
    healthResult: result,
    now: result.checkedAt + 30_001,
  });

  assert.match(status.label, /过期/);
  assert.equal(status.healthResult, null);
});

test("guest service card reports an offline current service and keeps the health failure", () => {
  const result = { address: "https://lan.example.test:8443", ok: false, message: "service unavailable", checkedAt: 1_000 };
  assert.deepEqual(serviceHealthCheckStatus({
    userPresent: false,
    serviceStatus: "Connected",
    currentAddress: result.address,
    healthResult: result,
    now: result.checkedAt,
  }), {
    label: "服务健康检查未通过",
    online: false,
    healthResult: result,
  });
});

test("guest service card ignores a health result from a different service address", () => {
  const status = serviceHealthCheckStatus({
    userPresent: false,
    serviceStatus: "Disconnected",
    currentAddress: "https://new.example.test:8443",
    healthResult: { address: "https://old.example.test:8443", ok: true, message: "stale result", checkedAt: 1_000 },
    now: 1_000,
  });
  assert.deepEqual(status, {
    label: "登录后检查连接状态",
    online: false,
    healthResult: null,
  });
});

test("signed-in service card follows live status and ignores the anonymous health result", () => {
  const healthResult = { address: "https://lan.example.test:8443", ok: true, message: "anonymous success", checkedAt: 1_000 };
  const status = serviceHealthCheckStatus({
    userPresent: true,
    serviceStatus: "Connecting",
    currentAddress: healthResult.address,
    healthResult,
    now: healthResult.checkedAt + 30_001,
  });
  assert.equal(status.label, "正在连接信令服务…");
  assert.equal(status.online, false);
});

test("expired signed-in health result is hidden without changing the live connection status", () => {
  const healthResult = { address: "https://lan.example.test:8443", ok: true, message: "stale anonymous success", checkedAt: 1_000 };
  const status = serviceHealthCheckStatus({
    userPresent: true,
    serviceStatus: "Connected",
    currentAddress: healthResult.address,
    healthResult,
    now: healthResult.checkedAt + 30_001,
  });

  assert.equal(status.label, "信令服务在线");
  assert.equal(status.online, true);
  assert.equal(status.healthResult, null);
});

test("signed-in health result remains visible at the 30-second expiry boundary", () => {
  const healthResult = { address: "https://lan.example.test:8443", ok: false, message: "health check failed", checkedAt: 1_000 };
  const status = serviceHealthCheckStatus({
    userPresent: true,
    serviceStatus: "Disconnected",
    currentAddress: healthResult.address,
    healthResult,
    now: healthResult.checkedAt + 30_000,
  });

  assert.equal(status.label, "信令服务暂时无法连接");
  assert.equal(status.online, false);
  assert.equal(status.healthResult, healthResult);
});

test("successful health check message reports elapsed check time without calling it network latency", () => {
  const message = serviceHealthCheckSuccessMessage(17.5);
  assert.match(message, /健康检查通过/);
  assert.match(message, /本次耗时 17\.5 ms/);
  assert.doesNotMatch(message, /RTT|往返|网络延迟/i);
});

test("health check 503 produces the not-ready message", () => {
  assert.equal(
    serviceHealthCheckMessage(new SignalingHttpError(503, "synthetic response body")),
    "服务已响应，但暂未就绪（HTTP 503）。请稍后重试，并检查服务和数据库状态。",
  );
});

test("other HTTP status produces a status-specific failure message", () => {
  assert.equal(
    serviceHealthCheckMessage(new SignalingHttpError(404, "synthetic response body")),
    "服务已响应，但健康检查未通过（HTTP 404）。请检查服务地址和部署配置。",
  );
});

test("HTTP status boundaries remain in the status-specific message", () => {
  assert.equal(
    serviceHealthCheckMessage(new SignalingHttpError(599, "synthetic response body")),
    "服务已响应，但健康检查未通过（HTTP 599）。请检查服务地址和部署配置。",
  );
});

test("invalid health response produces the format message", () => {
  assert.equal(
    serviceHealthCheckMessage(new Error("signaling_health_invalid_response")),
    "服务已响应，但响应格式不符合健康检查要求。请确认地址指向 RemoteAssist 服务。",
  );
});

test("unhealthy health response produces the readiness message", () => {
  assert.equal(
    serviceHealthCheckMessage(new Error("signaling_health_unhealthy")),
    "服务已响应，但健康检查报告未就绪。请检查服务和数据库状态后重试。",
  );
});

test("HTTP feedback never exposes remote response text", () => {
  const remoteBody = "synthetic-sensitive-response-7a981f";
  assert.equal(
    serviceHealthCheckMessage(new SignalingHttpError(502, remoteBody)),
    "服务已响应，但健康检查未通过（HTTP 502）。请检查服务地址和部署配置。",
  );
});

test("timeout errors explain the bounded wait and suggest actionable checks", () => {
  assert.equal(
    serviceHealthCheckMessage(new DOMException("synthetic timeout detail", "TimeoutError")),
    "健康检查等待超时。服务可能响应较慢；请检查服务状态、网络和防火墙后重试。",
  );
});

test("fetch network or TLS errors suggest connection checks without guessing the cause", () => {
  assert.equal(
    serviceHealthCheckMessage(new TypeError("synthetic fetch failure detail")),
    "无法连接或服务未就绪。请检查 HTTPS 地址、证书信任、网络和防火墙设置。",
  );
});

test("non-Error and absent error values use the generic connection message", () => {
  for (const error of ["synthetic network failure", null, undefined]) {
    assert.equal(
      serviceHealthCheckMessage(error),
      "无法连接或服务未就绪。请检查 HTTPS 地址、证书信任、网络和防火墙设置。",
    );
  }
});
