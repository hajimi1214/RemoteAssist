import assert from "node:assert/strict";
import test from "node:test";
import { SignalingHttpError } from "./signaling.ts";
import { serviceHealthCheckMessage, serviceHealthCheckSuccessMessage } from "./serviceHealthCheckMessage.ts";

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

test("network, timeout, and certificate errors use the generic connection message", () => {
  assert.equal(
    serviceHealthCheckMessage(new TypeError("synthetic certificate or timeout details")),
    "无法连接或服务未就绪。请检查地址、网络和 HTTPS 证书。",
  );
});

test("non-Error and absent error values use the generic connection message", () => {
  for (const error of ["synthetic network failure", null, undefined]) {
    assert.equal(
      serviceHealthCheckMessage(error),
      "无法连接或服务未就绪。请检查地址、网络和 HTTPS 证书。",
    );
  }
});
