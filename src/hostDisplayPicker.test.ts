import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { hostDisplaySelectionFailureMessage, normalizeHostDisplayPickerList, normalizeHostDisplayPickerSelection } from "./hostDisplayPickerModel.ts";
const pickerSource = readFileSync(new URL("./HostDisplayPicker.tsx", import.meta.url), "utf8");
const hostHookSource = readFileSync(new URL("./useDirectHost.ts", import.meta.url), "utf8");
const appSource = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");

const display = (overrides: Record<string, unknown> = {}) => ({
  id: "\\.\DISPLAY1",
  name: "DISPLAY1",
  width: 2560,
  height: 1440,
  isPrimary: true,
  ...overrides,
});

test("normalizes a bounded display list without changing the selected native id", () => {
  assert.deepEqual(normalizeHostDisplayPickerList({displays:[display()],selectedId:"\\.\DISPLAY1"}), {
    displays:[display()],
    selectedId:"\\.\DISPLAY1",
  });
});

test("rejects duplicate, malformed, oversized, and unselected display responses", () => {
  const cases = [
    {displays:[display(),display()],selectedId:"\\.\DISPLAY1"},
    {displays:[display({width:0})],selectedId:"\\.\DISPLAY1"},
    {displays:[display({height:65_536})],selectedId:"\\.\DISPLAY1"},
    {displays:[display({id:" DISPLAY1"})],selectedId:"\\.\DISPLAY1"},
    {displays:[display()],selectedId:"\\.\DISPLAY2"},
  ];
  for (const value of cases) assert.equal(normalizeHostDisplayPickerList(value),undefined);
});

test("allows an empty display response but rejects more than the bounded display count", () => {
  assert.deepEqual(normalizeHostDisplayPickerList({displays:[],selectedId:""}),{displays:[],selectedId:""});
  const displays = Array.from({length:17},(_,index) => display({id:`DISPLAY${index}`}));
  assert.equal(normalizeHostDisplayPickerList({displays,selectedId:"DISPLAY0"}),undefined);
});

test("normalizes a selected display and bounds its input epoch", () => {
  assert.deepEqual(normalizeHostDisplayPickerSelection({ ...display(), inputEpoch: 7 }), {
    ...display(), inputEpoch: 7,
  });
  for (const inputEpoch of [0, -1, 1.5, Number.NaN, 0x1_0000_0000]) {
    assert.equal(normalizeHostDisplayPickerSelection({ ...display(), inputEpoch }), undefined);
  }
  assert.equal(normalizeHostDisplayPickerSelection({ ...display({ id: " DISPLAY1" }), inputEpoch: 7 }), undefined);
  assert.equal(normalizeHostDisplayPickerSelection({ ...display({ id: "DISPLAY2" }), inputEpoch: 7 }, "DISPLAY1"), undefined);
});

test("display switch limit keeps the current shared screen usable and asks for a manual reconnect",()=>{
  const message=hostDisplaySelectionFailureMessage(new Error("display_switch_limit"));
  assert.match(message,/当前共享画面和控制保持不变/);
  assert.match(message,/手动重新连接/);
  assert.doesNotMatch(message,/控制已停止/);
  assert.match(hostDisplaySelectionFailureMessage(new Error("display_switch_failed")),/控制已停止/);
});

test("last display choice is a visible suggestion and only changes after a click", () => {
  assert.match(pickerSource, /刷新本机显示器列表/);
  assert.ok(pickerSource.includes('disabled={!supported || loading || selectionPending || sharingId !== null} onClick={() => void loadDisplays()}'));
  assert.match(pickerSource, /const isRefresh = displays !== null/);
  assert.ok(pickerSource.includes('显示器列表已更新：发现 ${result.displays.length} 台；本次未执行切屏。'));
  assert.ok(pickerSource.includes('role="status" aria-live="polite">{listRefreshNotice}</p>'));
  assert.match(pickerSource, /async function selectDisplayFromClick[\s\S]*?setListRefreshNotice\(""\)/);
  assert.match(pickerSource, /async function shareAdditionalDisplayFromClick[\s\S]*?setListRefreshNotice\(""\)/);
  assert.match(pickerSource, /async function stopAdditionalDisplayFromClick[\s\S]*?setListRefreshNotice\(""\)/);
  assert.ok(pickerSource.includes('setListRefreshNotice("")'));
  assert.match(pickerSource, /上次手动选择；需手动点击切换/);
  assert.match(pickerSource, /aria-label=\{label \+ \(selected \? "，当前共享显示器" : wasLastSelected \?/);
  assert.match(pickerSource, /id="host-display-picker-open"/);
  assert.match(pickerSource, /onClick=\{\(\) => void selectDisplayFromClick\(display\)\}/);
  assert.match(pickerSource, /if \(currentDisplay\?\.id === display\.id\) \{\s*setSelectionError\(""\);\s*return;\s*\}/);
  assert.match(pickerSource, /if \(currentDisplay\?\.id === display\.id\)[\s\S]*?setSelectionError\(""\)[\s\S]*?const request = \+\+requestEpoch\.current;/);
  assert.match(pickerSource, /writeLastHostDisplayId\(browserHostDisplayPreferenceStorage\(\), selected\.id\)/);
  assert.match(pickerSource, /清除上次显示器偏好/);
  assert.match(pickerSource, /clearLastDisplayPreference\(\)[\s\S]*?clearLastHostDisplayId/);
  assert.match(pickerSource, /disabled=\{selectionPending\} onClick=\{clearLastDisplayPreference\}/);
  assert.match(pickerSource, /listDisplaysRef\.current === requestListDisplays/);
  assert.match(pickerSource, /selectDisplayRef\.current === requestSelectDisplay/);
  assert.match(pickerSource, /\[listDisplays, selectDisplay\]/);
  assert.match(pickerSource, /preferenceStateChangeRef\.current\?\.\(displayPreferencePending\)/);
  assert.match(pickerSource, /const displayPreferencePending = displays !== null && lastSelectedId\.length > 0 && currentDisplay\?\.id !== lastSelectedId/);
  assert.doesNotMatch(pickerSource, /displays\.some\(display => display\.id === lastSelectedId\)/);
  assert.match(pickerSource, /clearPreferenceEpochRef\.current === clearPreferenceEpoch/);
  const clearEpochStart = pickerSource.indexOf("if (clearPreferenceEpochRef.current === clearPreferenceEpoch) return;");
  const clearEpochEnd = pickerSource.indexOf("}, [clearPreferenceEpoch]);", clearEpochStart);
  assert.ok(clearEpochStart >= 0 && clearEpochEnd > clearEpochStart);
  assert.match(pickerSource.slice(clearEpochStart, clearEpochEnd), /requestEpoch\.current\+\+/);
  assert.match(pickerSource.slice(clearEpochStart, clearEpochEnd), /setLoading\(false\)/);
  assert.match(pickerSource.slice(clearEpochStart, clearEpochEnd), /setSelectionError\(""\)/);
  assert.match(pickerSource.slice(clearEpochStart, clearEpochEnd), /displaySwitchFailureChangeRef\.current\?\.\(false\)/);
  assert.match(pickerSource.slice(clearEpochStart, clearEpochEnd), /displaySwitchPendingChangeRef\.current\?\.\(false\)/);
  assert.match(pickerSource, /setLastSelectedId\(""\)/);
  assert.match(pickerSource, /displaySwitchFailureChangeRef\.current\?\.\(displaySwitchFailurePending\)/);
  assert.match(pickerSource, /displaySwitchPendingChangeRef\.current\?\.\(selectionPending\)/);
  assert.match(pickerSource, /setLoading\(true\);[\s\S]*?displaySwitchFailureChangeRef\.current\?\.\(false\)/);
  assert.match(pickerSource, /setSelectingId\(display\.id\);[\s\S]*?displaySwitchFailureChangeRef\.current\?\.\(false\);[\s\S]*?displaySwitchPendingChangeRef\.current\?\.\(true\)/);
  assert.match(pickerSource, /useEffect\(\(\) => \(\) => displaySwitchPendingChangeRef\.current\?\.\(false\), \[\]\)/);
  assert.match(pickerSource, /const displaySwitchFailurePending = selectionError\.length > 0/);
  assert.equal((pickerSource.match(/requestSelectDisplay\(display\.id\)/g) ?? []).length, 1);
  assert.match(hostHookSource, /displaySessionGenerationRef\.current\+\+/);
  assert.match(hostHookSource, /displaySessionGenerationRef\.current === generation/);
  assert.match(appSource, /onDisplayPreferenceStateChange=\{setDirectHostDisplayPreferencePending\}/);
  assert.match(appSource, /displayPreferencePending=\{directHost\.active && directHostDisplayPreferencePending\}/);
  assert.match(appSource, /clearPreferenceEpoch=\{directHostDisplayPreferenceClearEpoch\}/);
  assert.match(appSource, /onClearDisplayPreference=\{clearDirectHostDisplayPreference\}/);
  assert.ok(appSource.includes('requestAnimationFrame(()=>document.getElementById("host-display-picker-open")?.focus())'));
  assert.match(appSource, /onDisplaySwitchFailureChange=\{setDirectHostDisplaySwitchFailurePending\}/);
  assert.match(appSource, /onDisplaySwitchPendingChange=\{setDirectHostDisplaySwitchPending\}/);
  assert.match(appSource, /displaySwitchFailurePending=\{directHost\.active && directHostDisplaySwitchFailurePending\}/);
  assert.match(appSource, /displaySwitchPending=\{directHost\.active && directHostDisplaySwitchPending\}/);
  const pageHideStart = pickerSource.indexOf("const onPageHide = () => {");
  const pageHideEnd = pickerSource.indexOf("window.addEventListener(\"pagehide\", onPageHide)", pageHideStart);
  assert.ok(pageHideStart >= 0 && pageHideEnd > pageHideStart);
  assert.match(pickerSource.slice(pageHideStart, pageHideEnd), /requestEpoch\.current\+\+/);
  assert.match(pickerSource.slice(pageHideStart, pageHideEnd), /preferenceStateChangeRef\.current\?\.\(false\)/);
  assert.match(pickerSource.slice(pageHideStart, pageHideEnd), /displaySwitchFailureChangeRef\.current\?\.\(false\)/);
  assert.match(pickerSource.slice(pageHideStart, pageHideEnd), /displaySwitchPendingChangeRef\.current\?\.\(false\)/);
  assert.doesNotMatch(pickerSource.slice(pageHideStart, pageHideEnd), /setLastSelectedId|clearLastHostDisplayId/);
});

test("direct host end notice is cleared by a new session and has an explicit clear action", () => {
  assert.match(appSource, /const directHostWasActiveRef=useRef\(directHost\.active\)/);
  assert.match(appSource, /if\(wasActive\)\{[\s\S]*?setDirectHostEndedNotice\(true\)/);
  assert.match(appSource, /else if\(!wasActive\)\{[\s\S]*?setDirectHostEndedNotice\(false\)/);
  assert.match(appSource, /connectionEnded=\{directHostEndedNotice\}/);
  assert.match(appSource, /onClearConnectionEndNotice=\{clearDirectHostEndedNotice\}/);
  assert.ok(appSource.includes('requestAnimationFrame(()=>document.querySelector<HTMLButtonElement>(".direct-host-indicator button")?.focus())'));
  assert.ok(appSource.includes("if(!directHost.receivedFile)setDirectHostFileRecoverySummary(null)"), "received-file recovery remains available after session end");
});
