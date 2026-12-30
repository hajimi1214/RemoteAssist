import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
const recoveryCenter = readFileSync(new URL("./RecoveryCenter.tsx", import.meta.url), "utf8");

test("returning from diagnostics focuses the page-level recovery status", () => {
  assert.match(app, /sessionRecoveryNoticeRef\s*=\s*useRef<HTMLDivElement \| null>\(null\)/);
  assert.match(app, /sessionRecoveryNoticeRef\.current\?\.focus\(\)/);
  assert.match(app, /\[showSessionRecoveryNotice, sessionRecoveryNotice\]/);
  assert.ok(app.includes('ref={sessionRecoveryNoticeRef} className="notice-banner session-recovery-notice" {...recoveryOperationLiveRegion("retryable")}'));
});

test("closing a page recovery notice returns focus to the page heading without reconnecting", () => {
  const start = app.indexOf("function dismissSessionRecoveryNotice");
  const end = app.indexOf("function clearAccountData", start);
  assert.ok(start >= 0 && end > start, "find the dismiss handler");
  const handler = app.slice(start, end);
  assert.match(handler, /clearSessionRecoveryNotice\(\)/);
  assert.match(handler, /headingRef\.current\?\.focus/);
  assert.doesNotMatch(handler, /connect|onJoin|serviceAddress/);
});

test("clearing the connection-end status focuses the explicit manual recovery action", () => {
  assert.match(app, /manualRecoveryActionRef\s*=\s*useRef<HTMLButtonElement\s*\|\s*null>\(null\)/);
  assert.match(app, /onClearConnectionEndNotice=\{\(\)=>\{setInputReleaseNotice\(false\);[^}]*manualRecoveryActionRef\.current\?\.focus\(\)/);
  assert.equal((app.match(/ref=\{manualRecoveryActionRef\} type="button" aria-disabled=\{busy\} aria-busy=\{busy\} className="primary-action"/g) ?? []).length, 2);
  assert.match(app, /busy\?"正在连接…":"重新连接"/);
  assert.match(recoveryCenter, /role="status" aria-live="polite" aria-atomic="true"/);
});
