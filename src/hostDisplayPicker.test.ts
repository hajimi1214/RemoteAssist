import assert from "node:assert/strict";
import test from "node:test";
import { hostDisplaySelectionFailureMessage, normalizeHostDisplayPickerList, normalizeHostDisplayPickerSelection } from "./hostDisplayPickerModel.ts";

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
