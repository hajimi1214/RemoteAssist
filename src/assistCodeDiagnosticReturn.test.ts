import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");

function balanced(text: string, open: number): string {
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    if (text[index] === "{") depth++;
    if (text[index] === "}" && --depth === 0) return text.slice(open, index + 1);
  }
  throw new Error("Could not find the end of the App expression");
}

function route(sourceText: string, marker: string): string {
  const start = sourceText.indexOf(marker);
  assert.ok(start >= 0, `find App route: ${marker}`);
  const end = sourceText.indexOf("/>}", start);
  assert.ok(end > start, `find end of App route: ${marker}`);
  return sourceText.slice(start, end + 3);
}

function blockHandler(sourceText: string, marker: string): string {
  const start = sourceText.indexOf(marker);
  assert.ok(start >= 0, `find handler: ${marker}`);
  const open = sourceText.indexOf("{", start);
  assert.ok(open >= start, `find handler body: ${marker}`);
  return balanced(sourceText, open).slice(1, -1);
}

function settingsRoute(): string {
  const marker = '{view === "Settings" && <>';
  const start = source.indexOf(marker);
  assert.ok(start >= 0, "find the Settings route");
  const end = source.indexOf("\n        {signedIn && device", start);
  assert.ok(end > start, "find the end of the Settings route");
  return source.slice(start, end);
}

const oneTimeCodeRoute = route(
  source,
  '{view === "Remote Assist" && signedIn && auth && device && assistCode && <ControlComputer',
);
const directDeviceRoute = route(
  source,
  '{view === "Remote Assist" && auth && device && targetDevice && <ControlComputer',
);

test("only one-time-code diagnostics create the Remote Assist return intent", () => {
  const codeDiagnostics = blockHandler(oneTimeCodeRoute, "onOpenConnectionDiagnostics=");
  const deviceDiagnostics = blockHandler(directDeviceRoute, "onOpenConnectionDiagnostics=");

  assert.match(codeDiagnostics, /setAssistCodeDiagnosticReturn\(/);
  assert.match(codeDiagnostics, /setAssistCode\(null\)/, "discard the consumed code as soon as diagnostics opens");
  assert.match(codeDiagnostics, /setPromptForNewAssistCode\(true\)/, "returning requires a fresh code");
  assert.ok(codeDiagnostics.indexOf("setAssistCode(null)") < codeDiagnostics.indexOf('navigate("Settings"'), "clear the code before leaving the join screen");
  assert.match(codeDiagnostics, /navigate\("Settings",\s*"connection"\)/);
  assert.doesNotMatch(deviceDiagnostics, /setAssistCodeDiagnosticReturn\(/);
  assert.match(deviceDiagnostics, /setDeviceDiagnosticReturn\(/);
});

test("both control diagnostic routes leave app-entered fullscreen before navigating and preserve manual return intent", () => {
  const codeDiagnostics = blockHandler(oneTimeCodeRoute, "onOpenConnectionDiagnostics=");
  const deviceDiagnostics = blockHandler(directDeviceRoute, "onOpenConnectionDiagnostics=");

  for (const [name, handler] of [["one-time assist", codeDiagnostics], ["direct device", deviceDiagnostics]] as const) {
    const leaveFullscreenAt = handler.indexOf("leaveControlFullscreen()");
    const navigateAt = handler.indexOf('navigate("Settings", "connection")');
    assert.ok(leaveFullscreenAt >= 0, `${name} diagnostics restore the prior window mode`);
    assert.ok(navigateAt > leaveFullscreenAt, `${name} diagnostics navigate after the window mode is restored`);
    assert.doesNotMatch(handler, /connectDevice|onJoin|connect\s*\(/i, `${name} diagnostics do not reconnect automatically`);
  }

  assert.match(codeDiagnostics, /setAssistCodeDiagnosticReturn\(/, "the one-time-code manual return intent remains intact");
  assert.match(deviceDiagnostics, /setDeviceDiagnosticReturn\(/, "the direct-device search return intent remains intact");
});

test("Settings exposes the one-time-code return action only for its diagnostic intent", () => {
  const route = settingsRoute();
  const returnLabel = "返回远程协助";
  const labelAt = route.indexOf(returnLabel);
  assert.ok(labelAt >= 0, "Settings has a return-to-Remote-Assist action");
  assert.match(route, /showAssistCodeDiagnosticReturn/);
  assert.match(route, /showDeviceDiagnosticReturn/);
  assert.match(route, /返回设备列表查找这台电脑/);
});

test("returning clears the old code, requests a fresh one, and does not connect", () => {
  const route = settingsRoute();
  const returnLabel = "返回远程协助";
  const labelAt = route.indexOf(returnLabel);
  assert.ok(labelAt >= 0, "find the Remote Assist return button");
  const buttonStart = route.lastIndexOf("<button", labelAt);
  const buttonEnd = route.indexOf("</button>", labelAt);
  assert.ok(buttonStart >= 0 && buttonEnd > labelAt, "the return action is a button");
  const button = route.slice(buttonStart, buttonEnd);
  const handler = blockHandler(button, "onClick=");

  assert.match(handler, /setAssistCode\(null\)/);
  assert.match(handler, /setPromptForNewAssistCode\(true\)/);
  assert.match(handler, /startManualRecoveryReturn\("assist-code"\)/);
  assert.match(handler, /setAssistCodeDiagnosticReturn\(null\)/);
  assert.doesNotMatch(handler, /onJoin|connectDevice|connect\s*\(|submit/i);
});

test("the existing device-diagnostic return remains a separate search-only action", () => {
  assert.match(source, /showDeviceDiagnosticReturn/);
  assert.match(source, /返回设备列表查找这台电脑/);
  const route = settingsRoute();
  const deviceButtonAt = route.indexOf("onClick={()=>{if(!claimDiagnosticReturnAction(sessionRecoveryEpoch))return;const query=deviceDiagnosticReturn.query;");
  assert.ok(deviceButtonAt >= 0, "the existing device diagnostic return handler remains present");
  const handler = blockHandler(route, "onClick={()=>{if(!claimDiagnosticReturnAction(sessionRecoveryEpoch))return;const query=deviceDiagnosticReturn.query;");
  assert.match(handler, /setPendingDeviceSearch\(query\)/);
  assert.match(handler, /startManualRecoveryReturn\("device-list"\)/);
  assert.doesNotMatch(handler, /setAssistCodeDiagnosticReturn|setAssistCode\(/);
});

test("one-time-code service checks return a fresh result with only manual recovery actions", () => {
  assert.match(source, /onHealthCheckResult=\{recordAssistCodeServiceHealthResult\}/);
  assert.match(source, /pendingReason === \"one_time_code_service_check\"/);
  assert.match(source, /isServiceHealthCheckFresh\(assistCodeServiceHealthResult, currentServiceAddress\)/);

  const returnedCodeAction = blockHandler(source, "onClick={()=>{setAssistCodeServiceHealthResult(null);setAssistCode(null);setPromptForNewAssistCode(true);}}");
  assert.match(returnedCodeAction, /setAssistCode\(null\)/);
  assert.match(returnedCodeAction, /setPromptForNewAssistCode\(true\)/);
  assert.doesNotMatch(returnedCodeAction, /connect|onJoin|submit/i);

  const failedCheckRetry = blockHandler(source, "onClick={()=>{setAssistCodeServiceHealthResult(null);pendingGuestServiceContinuationReason.current=\"one_time_code_service_check\";setServerOpen(true);}}");
  assert.match(failedCheckRetry, /setServerOpen\(true\)/);
  assert.doesNotMatch(failedCheckRetry, /changeServer|connect|onJoin|submit/i);
});

test("ending a control session for Settings preserves only its scoped media diagnostics snapshot", () => {
  assert.match(source, /captureSessionDiagnosticSnapshot\(sample,connectionStatus,frameReady,failureNotice,\{kind:\"assist-code\"\}\)/);
  assert.match(source, /showSessionDiagnosticSnapshot && sessionDiagnosticSnapshot/);
  assert.match(source, /ConnectionDiagnostics sample=\{sessionDiagnosticSnapshot\.sample\}/);
  assert.match(source, /failureNotice: string/);
  assert.match(source, /结束前提示：\{sessionDiagnosticSnapshot\.failureNotice\}/);
  assert.match(source, /snapshot\.failureNotice \|\| \"本次连接未能继续。\"/);
  assert.match(source, /snapshot\.failureNotice \|\| \"本次设备连接已结束。\"/);
  assert.match(source, /sessionRecoveryNotice\.message/);
  assert.match(source, /setSessionRecoveryNotice\(\{ userId: snapshot\.userId, serviceAddress: snapshot\.serviceAddress, message: recoveryMessage }\)/);
  assert.match(source, /clearSessionRecoveryNotice/);
  assert.match(source, /auth\.user\.id === sessionDiagnosticSnapshot\.userId && currentServiceAddress === sessionDiagnosticSnapshot\.serviceAddress/);
  assert.match(source, /if \(next !== \"Settings\"\) setSessionDiagnosticSnapshot\(null\)/);
  assert.match(source, /setSessionDiagnosticSnapshot\(\{[\s\S]*?sample: sample \? \{ \.\.\.sample \} : null/);
});

test("the diagnostic snapshot offers only explicit fresh-code or manual device-list recovery", () => {
  const snapshotStart = source.indexOf("{showSessionDiagnosticSnapshot && sessionDiagnosticSnapshot && <section");
  const snapshotEnd = source.indexOf("</section>}", snapshotStart);
  assert.ok(snapshotStart >= 0 && snapshotEnd > snapshotStart, "find the scoped session-diagnostics card");
  const snapshot = source.slice(snapshotStart, snapshotEnd);
  assert.match(snapshot, /returnFromSessionDiagnosticSnapshot/);
  assert.match(snapshot, /recovery\.kind === \"assist-code\"/);
  const freshCodeAction = blockHandler(source, "function returnFromSessionDiagnosticSnapshot(");
  assert.match(freshCodeAction, /setPromptForNewAssistCode\(true\)/);
  assert.match(freshCodeAction, /startManualRecoveryReturn\(\"assist-code\"\)/);
  assert.match(freshCodeAction, /snapshot\.recovery\.kind === \"assist-code\"/);
  assert.match(freshCodeAction, /setPendingDeviceSearch\(snapshot\.recovery\.searchQuery \|\| undefined\)/);
  assert.match(freshCodeAction, /startManualRecoveryReturn\(\"device-list\"\)/);
  assert.doesNotMatch(freshCodeAction, /onJoin|connectDevice|connect\s*\(|submit/i);
  assert.match(source, /onJoin=\{code=>\{resetDiagnosticReturnAction\(\);clearSessionRecoveryNotice\(\);/);
  assert.match(source, /function connectDevice\(item:Device\)[\s\S]*?clearSessionRecoveryNotice\(\);/);
});

test("manually leaving a failed connection preserves its safe failure summary for the retry destination", () => {
  assert.match(source, /manualExitRecoveryNotice\(controlFailureNotice\)/);
  assert.match(source, /onBack=\{failureNotice=>\{preserveSessionFailure\(failureNotice\s*\?\?/);
  assert.match(source, /onBack=\{failureNotice=>returnToDevices\(targetDevice\.note\.trim\(\)\|\|targetDevice\.deviceName\.trim\(\),failureNotice\)\}/);
  assert.match(source, /disconnect\("Stopped by controller",generationRef\.current,true\);onBack\(notice\)/);
  assert.doesNotMatch(source, /failureNotice \|\| \(serviceStatus === \"Connected\" \? \"连接已建立，但尚未收到远程画面首帧。\"/);
  assert.match(source, /function sessionRecoveryMessage\(failureNotice: string,[\s\S]*?failureNotice \|\| "本次连接未能继续。"/);
  assert.match(source, /clearSessionRecoveryNotice\(\);setPromptForNewAssistCode\(false\)/);
});
