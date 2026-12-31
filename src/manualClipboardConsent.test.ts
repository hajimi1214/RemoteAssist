import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const component=readFileSync(new URL("./ManualClipboardText.tsx",import.meta.url),"utf8");
const app=readFileSync(new URL("./App.tsx",import.meta.url),"utf8");
const workflow=readFileSync(new URL("./WorkflowPages.tsx",import.meta.url),"utf8");

test("clipboard consent reset stops polling and clears both automatic consent modes on session change",()=>{
  const resetStart=component.indexOf("if (!shouldResetClipboardConsent(consentSessionKey, props.sessionKey)) return;");
  const resetEnd=component.indexOf("setConsentSessionKey(props.sessionKey)",resetStart);
  assert.ok(resetStart>=0&&resetEnd>resetStart);
  const reset=component.slice(resetStart,resetEnd);
  assert.ok(reset.includes("syncRef.current?.stop()"));
  assert.ok(reset.includes("setSyncEnabled(false)"));
  assert.ok(reset.includes("setAutoApplyEnabled(false)"));
  assert.ok(reset.includes("lastObservedSyncTextRef.current = undefined"));
  assert.ok(reset.includes("setSessionResetNotice(\"会话已更换"));
});

test("clipboard sync and proposal auto-apply are gated while consent belongs to another session",()=>{
  assert.ok(component.includes("if (!consentSessionCurrent || !syncEnabled || !props.supported)"));
  assert.ok(component.includes("syncEnabled={consentSessionCurrent && syncEnabled}"));
  assert.ok(component.includes("autoCopy={consentSessionCurrent && autoApplyEnabled}"));
  assert.ok(component.includes("checked={consentSessionCurrent && autoApplyEnabled}"));
  assert.ok(component.includes("{sessionResetNotice && <p"));
});

test("manual clipboard drafts and in-flight reads are reset with the composer session identity",()=>{
  assert.ok(component.includes("<ClipboardTextComposer key={props.sessionKey}"));
  assert.ok(component.includes("clipboardReadGeneration.current++"));
  assert.ok(component.includes("function readLocalClipboard()"));
  assert.ok(component.includes("if (operation !== clipboardReadGeneration.current) return;"));
});

test("account, direct-host, and controller clipboard components receive session identities",()=>{
  assert.ok(workflow.includes('ManualClipboardText mode="host" sessionKey={host.code.id}'));
  assert.ok(app.includes('ManualClipboardText mode="host" sessionKey={String(directHost.displaySessionGeneration)}'));
  assert.ok(app.includes('ClipboardTextPanel mode="controller" sessionKey={session.id}'));
});
