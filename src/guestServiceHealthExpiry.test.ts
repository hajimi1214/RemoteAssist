import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { GuestServiceHealthDisplayResult } from "./MobileHome.tsx";

const address = "https://assist.example.test";
const checkedAt = 100_000;
const healthyResult: GuestServiceHealthDisplayResult = {
  address,
  value: { kind: "healthy", address, elapsedMs: 12.3 },
  checkedAt,
};
const failedResult: GuestServiceHealthDisplayResult = {
  address,
  value: { kind: "error", address, message: "合成服务暂未就绪" },
  checkedAt,
};

let server: ViteDevServer;
let renderStatus: (result: GuestServiceHealthDisplayResult, now: number, currentAddress?: string) => string;

before(async () => {
  server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  const { GuestServiceHealthResultStatus } = await server.ssrLoadModule("/src/MobileHome.tsx");
  renderStatus = (result, now, currentAddress = address) => renderToStaticMarkup(createElement(GuestServiceHealthResultStatus, {
    result,
    address: currentAddress,
    now,
  }));
});

after(async () => {
  await server?.close();
});

test("a newly completed guest health check displays its current result", () => {
  assert.match(renderStatus(healthyResult, checkedAt), /健康检查通过。本次耗时 12\.3 ms/);
});

test("guest health success remains current at exactly 30 seconds", () => {
  assert.match(renderStatus(healthyResult, checkedAt + 30_000), /健康检查通过/);
});

test("guest health success expires immediately after 30 seconds", () => {
  const html = renderStatus(healthyResult, checkedAt + 30_001);

  assert.match(html, /上次检查已过期，请重新检查当前服务。/);
  assert.doesNotMatch(html, /健康检查通过|12\.3 ms/);
});

test("guest health failure remains current within 30 seconds", () => {
  const html = renderStatus(failedResult, checkedAt + 29_999);

  assert.match(html, /role="alert"/);
  assert.match(html, /合成服务暂未就绪/);
});

test("an expired guest health failure requests a new check instead of showing the old error", () => {
  const html = renderStatus(failedResult, checkedAt + 30_001);

  assert.match(html, /上次检查已过期，请重新检查当前服务。/);
  assert.doesNotMatch(html, /合成服务暂未就绪|role="alert"/);
});

test("changing the selected service hides the previous guest health result", () => {
  assert.equal(renderStatus(healthyResult, checkedAt + 1, "https://other.example.test"), "");
});

test("a guest with no previous health check sees no stale-result hint", () => {
  assert.equal(renderStatus(null, checkedAt), "");
});

test("an in-flight guest health check keeps its checking status rather than expiring", () => {
  const html = renderStatus({ address, value: { kind: "checking" }, checkedAt: null }, checkedAt + 30_001);

  assert.match(html, /正在匿名检查服务健康状态…/);
  assert.doesNotMatch(html, /已过期/);
});
