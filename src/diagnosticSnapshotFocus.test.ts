import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");

test("opening a connection diagnostic snapshot focuses its status panel", () => {
  assert.match(source, /sessionDiagnosticSnapshotRef\s*=\s*useRef<HTMLElement\s*\|\s*null>\(null\)/);
  assert.match(source, /sessionDiagnosticSnapshotRef\.current\?\.focus\(\)/);
  assert.match(source, /\[showSessionDiagnosticSnapshot\]/);
  assert.match(source, /<section ref=\{sessionDiagnosticSnapshotRef\} tabIndex=\{-1\} className="panel session-diagnostic-snapshot" aria-label="最近一次远程连接诊断">/);
});

test("snapshot closure still uses the explicit manual return action", () => {
  const start = source.indexOf("showSessionDiagnosticSnapshot && sessionDiagnosticSnapshot");
  const end = source.indexOf("</section>}", start);
  assert.ok(start >= 0 && end > start, "find the diagnostic snapshot panel");
  const panel = source.slice(start, end);
  assert.match(panel, /onClick=\{\(\)=>returnFromSessionDiagnosticSnapshot\(sessionRecoveryEpoch\)\}/);
  assert.match(panel, /disabled=\{diagnosticReturnPending\} aria-busy=\{diagnosticReturnPending\}/);
  assert.match(panel, /返回并输入新操控码|返回设备列表并手动重试/);
  assert.doesNotMatch(panel, /connectDevice|onJoin|自动连接|自动播放/);
});
