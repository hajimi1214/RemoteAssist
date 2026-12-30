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

test("audio recovery is a status-only pointer to the single manual audio action", () => {
  const html = renderToStaticMarkup(createElement(RecoveryCenter, { ...baseProps, audioRecoveryPending: true }));
  assert.match(html, /role="status" aria-live="polite" aria-atomic="true"/);
  assert.match(html, /声音已安全暂停/);
  assert.match(html, /音频面板使用唯一的“手动恢复对端声音”入口/);
  assert.equal((html.match(/<button\b/g) ?? []).length, 0, "RecoveryCenter does not duplicate the audio playback button");
});

test("display preference recovery is redacted and disappears without a second switch action", () => {
  const html = renderToStaticMarkup(createElement(RecoveryCenter, { ...baseProps, displayPreferencePending: true, onClearDisplayPreference: () => {} }));
  assert.match(html, /发现上次手动选择的显示器偏好/);
  assert.match(html, /该显示器当前可能不可用/);
  assert.match(html, /不会自动切换或改变当前共享画面/);
  assert.doesNotMatch(html, /DISPLAY|\\./);
  assert.match(html, /清除本地显示器偏好/);
  assert.equal((html.match(/<button\b/g) ?? []).length, 1);
});

test("display switch failure is a fixed retryable status without a duplicate action", () => {
  const html = renderToStaticMarkup(createElement(RecoveryCenter, { ...baseProps, displaySwitchFailurePending: true }));
  assert.match(html, /显示器切换未完成/);
  assert.match(html, /不会自动切换/);
  assert.match(html, /role="alert" aria-live="assertive" aria-atomic="true"/);
  assert.equal((html.match(/<button\b/g) ?? []).length, 0);
});

test("display switch pending is a polite status that never initiates another switch", () => {
  const html = renderToStaticMarkup(createElement(RecoveryCenter, { ...baseProps, displaySwitchPending: true }));
  assert.match(html, /正在切换到你选择的显示器/);
  assert.match(html, /role="status" aria-live="polite" aria-atomic="true"/);
  assert.equal((html.match(/<button\b/g) ?? []).length, 0);
});

test("connection end suppresses stale audio and display recovery notices", () => {
  const html = renderToStaticMarkup(createElement(RecoveryCenter, {
    ...baseProps,
    connectionEnded: true,
    audioRecoveryPending: true,
    displayPreferencePending: true,
    displaySwitchFailurePending: true,
    onClearConnectionEndNotice: () => {},
  }));
  assert.match(html, /远程输入已释放/);
  assert.doesNotMatch(html, /对端音频|显示器偏好|显示器切换/);
});
