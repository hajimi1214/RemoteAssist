import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { SignalingClient } from "./signaling.ts";

test("guest health target shows normalized origin and profile", async () => {
  const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { GuestServiceHealthCheck } = await server.ssrLoadModule("/src/MobileHome.tsx");
    const address = "https://Assist.Example.test:8443/";
    const html = renderToStaticMarkup(createElement(GuestServiceHealthCheck, { address, signaling: new SignalingClient(address) }));
    assert.match(html, /https:\/\/assist\.example\.test:8443/);
    assert.match(html, /公网 HTTPS 服务/);
  } finally {
    await server.close();
  }
});

test("guest health target hides unsafe URL details", async () => {
  const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  try {
    const { GuestServiceHealthCheck } = await server.ssrLoadModule("/src/MobileHome.tsx");
    const unsafe = new URL("https://assist.example.test/");
    unsafe.username = "synthetic-user";
    unsafe.password = ["synthetic", "password", "12345"].join("-");
    unsafe.pathname = "/private-path";
    unsafe.search = "?private-query=sentinel";
    const address = unsafe.toString();
    const html = renderToStaticMarkup(createElement(GuestServiceHealthCheck, { address, signaling: new SignalingClient(address) }));
    assert.match(html, /地址无效或不安全/);
    for (const detail of [unsafe.username, unsafe.password, "private-path", "private-query", "sentinel"]) {
      assert.ok(!html.includes(detail), `invalid URL detail leaked: ${detail}`);
    }
  } finally {
    await server.close();
  }
});
