import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import { INPUT_RELEASED_AFTER_DISCONNECT_NOTICE } from "./inputNoticeLifetime.ts";
import { MANUAL_RECOVERY_SAFETY_COPY } from "./recoveryOperationStatus.ts";
import type { RecoveryCenter as RecoveryCenterComponent } from "./RecoveryCenter.tsx";

let server: ViteDevServer;
let RecoveryCenter: typeof RecoveryCenterComponent;

before(async () => {
  server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null } });
  ({ RecoveryCenter } = await server.ssrLoadModule("/src/RecoveryCenter.tsx"));
});

after(async () => { await server?.close(); });

const baseProps = {
  firstFrameWaiting: false,
  videoRecovery: null,
  videoRetryPending: false,
  fileRecovery: null,
  onRetryVideo: () => {},
  onClearVideo: () => {},
  onClearFile: () => {},
};

test("connection end notice precedes collapsible recovery items and is keyboard discoverable", () => {
  const html = renderToStaticMarkup(createElement(RecoveryCenter, {
    ...baseProps,
    videoRecovery: "frozen",
    connectionEnded: true,
    onClearConnectionEndNotice: () => {},
  }));

  const [notice, recoveryItems] = html.split("<details");
  assert.ok(recoveryItems);
  assert.match(notice, /<p[^>]*role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"[^>]*tabindex="0"/);
  assert.ok(notice.includes(INPUT_RELEASED_AFTER_DISCONNECT_NOTICE));
  assert.ok(notice.includes("清除结束提示"));
  assert.ok(!recoveryItems.includes(INPUT_RELEASED_AFTER_DISCONNECT_NOTICE));
  assert.ok(recoveryItems.includes(MANUAL_RECOVERY_SAFETY_COPY));
  assert.match(recoveryItems, /role="status" aria-live="polite" aria-atomic="true"/);
  assert.match(recoveryItems, /type="button"[^>]*>手动重试播放/);
});

test("clearing the connection end notice removes the recovery center when nothing else remains", () => {
  const html = renderToStaticMarkup(createElement(RecoveryCenter, { ...baseProps, connectionEnded: false }));
  assert.equal(html, "");
});

test("recovery center stays absent when no recovery state exists", () => {
  const html = renderToStaticMarkup(createElement(RecoveryCenter, baseProps));
  assert.equal(html, "");
});
