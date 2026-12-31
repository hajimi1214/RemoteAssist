import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
const deviceWorkspaceSource = readFileSync(new URL("./DeviceWorkspace.tsx", import.meta.url), "utf8");

function balanced(sourceText: string, open: number): string {
  let depth = 0;
  for (let index = open; index < sourceText.length; index++) {
    if (sourceText[index] === "{") depth++;
    if (sourceText[index] === "}" && --depth === 0) return sourceText.slice(open, index + 1);
  }
  throw new Error("Could not find the end of the App callback");
}

function routeCallback(routeNeedle: string, prop: string): string {
  const route = source.indexOf(routeNeedle);
  assert.ok(route >= 0, `find the App route: ${routeNeedle}`);
  const propStart = source.indexOf(`${prop}=`, route);
  assert.ok(propStart > route, `find ${prop} in its App route`);
  const open = source.indexOf("{", propStart);
  return balanced(source, open).slice(1, -1);
}

const returnFunctionStart = source.indexOf("function returnToDevices(");
const returnFunctionEnd = source.indexOf("\n  function connectDevice(", returnFunctionStart);
assert.ok(returnFunctionStart >= 0 && returnFunctionEnd > returnFunctionStart, "find the actual returnToDevices handler");
const returnFunctionSource = source.slice(returnFunctionStart, returnFunctionEnd).replace("searchTerm?: string", "searchTerm");
const directOnBack = routeCallback(
  '{view === "Remote Assist" && auth && device && targetDevice && <ControlComputer',
  "onBack",
);
const codeOnBack = routeCallback(
  '{view === "Remote Assist" && signedIn && auth && device && assistCode && <ControlComputer',
  "onBack",
);

function makeReturnToDevices(calls: unknown[][]) {
  return new Function(
    "resetDiagnosticReturnAction", "leaveControlFullscreen", "setAssistCode", "setTargetDevice", "setPendingDeviceSearch", "setView", "preserveSessionFailure",
    returnFunctionSource + "; return returnToDevices;",
  )(
    () => calls.push(["resetDiagnosticReturnAction"]),
    () => calls.push(["leaveFullscreen"]),
    (value: unknown) => calls.push(["assistCode", value]),
    (value: unknown) => calls.push(["targetDevice", value]),
    (value: unknown) => calls.push(["pendingDeviceSearch", value]),
    (value: unknown) => calls.push(["view", value]),
    () => undefined,
  ) as (searchTerm?: string) => void;
}

function directCallback(targetDevice: { note: string; deviceName: string }, calls: unknown[][]): () => void {
  const returnToDevices = makeReturnToDevices(calls);
  return new Function("targetDevice", "returnToDevices", "preserveSessionFailure", "return (" + directOnBack + ");")(targetDevice, returnToDevices, () => undefined) as () => void;
}

test("returning from a failed direct device keeps only a trimmed search and never connects", () => {
  for (const [target, expected] of [
    [{ note: "  Office PC note  ", deviceName: "Fallback PC" }, "Office PC note"],
    [{ note: "   ", deviceName: "  Fallback PC  " }, "Fallback PC"],
  ] as const) {
    const calls: unknown[][] = [];
    directCallback(target, calls)();
    assert.deepEqual(calls, [
      ["resetDiagnosticReturnAction"],
      ["leaveFullscreen"],
      ["assistCode", null],
      ["targetDevice", null],
      ["pendingDeviceSearch", expected],
      ["view", "My Devices"],
    ]);
    assert.equal(calls.some(([name]) => name === "connectDevice"), false);
    assert.equal(source.includes("initialSearchQuery={pendingDeviceSearch}"), true, "the My Devices route receives the query for filtering only");
    assert.match(source, /setPendingDeviceSearch\(undefined\);[\s\S]*?setView\("My Devices"\)/);
    assert.doesNotMatch(returnFunctionSource, /localStorage|sessionStorage/);
  }
});

test("returning from a one-time-code session stays on Remote Assist and requests a fresh code", () => {
  const calls: unknown[][] = [];
  const callback = new Function(
    "leaveControlFullscreen", "setAssistCode", "setPromptForNewAssistCode", "setView", "preserveSessionFailure",
    "return (" + codeOnBack + ");",
  )(
    () => calls.push(["leaveFullscreen"]),
    (value: unknown) => calls.push(["assistCode", value]),
    (value: unknown) => calls.push(["newCodePrompt", value]),
    (value: unknown) => calls.push(["view", value]),
    () => undefined,
  ) as () => void;
  callback();
  assert.deepEqual(calls, [
    ["leaveFullscreen"],
    ["assistCode", null],
    ["newCodePrompt", true],
    ["view", "Remote Assist"],
  ]);
  assert.doesNotMatch(codeOnBack, /returnToDevices|pendingDeviceSearch|connectDevice/);
});

test("device recovery search receives focus but never connects on its own", () => {
  assert.ok(deviceWorkspaceSource.includes('autoFocus={Boolean(initialSearchQuery)}'));
  assert.ok(deviceWorkspaceSource.includes('aria-label="搜索设备"'));
  const searchControl = deviceWorkspaceSource.slice(deviceWorkspaceSource.indexOf('aria-label="搜索设备"') - 200, deviceWorkspaceSource.indexOf('aria-label="搜索设备"') + 100);
  assert.doesNotMatch(searchControl, /onConnect|onClick|submit/i);
  assert.match(deviceWorkspaceSource, /onInitialSearchConsumed\?\.\(\)/);
});
