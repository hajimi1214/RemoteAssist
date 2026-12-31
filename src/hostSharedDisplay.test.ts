import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { normalizeHostSharedDisplaySlot } from "./hostDisplayPickerModel.ts";

const display = (overrides: Record<string, unknown> = {}) => ({
  id: "synthetic-display-02",
  name: "Secondary display",
  width: 1920,
  height: 1080,
  isPrimary: false,
  ...overrides,
});

const slot = (overrides: Record<string, unknown> = {}) => ({
  slotId: "slot-secondary-01",
  displayEpoch: 7,
  display: display(),
  ...overrides,
});

test("normalizes a valid shared-display slot to its allowlisted fields", () => {
  const input = {
    ...slot({ unrecognized: "discarded" }),
    display: { ...display({ unrecognized: "discarded" }) },
  };

  assert.deepEqual(normalizeHostSharedDisplaySlot(input, "synthetic-display-02"), {
    slotId: "slot-secondary-01",
    displayEpoch: 7,
    display: display(),
  });
});

test("rejects malformed shared-display slot IDs", () => {
  for (const slotId of ["", "x".repeat(65), "slot\u0000secondary", "slot\nsecondary", "slot\u007fsecondary"]) {
    assert.equal(normalizeHostSharedDisplaySlot(slot({ slotId })), undefined, `slotId case ${JSON.stringify(slotId)}`);
  }
});

test("rejects invalid shared-display epochs", () => {
  for (const displayEpoch of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0x1_0000_0000, Number.MAX_SAFE_INTEGER + 1, "7"]) {
    assert.equal(normalizeHostSharedDisplaySlot(slot({ displayEpoch })), undefined, `displayEpoch case ${String(displayEpoch)}`);
  }
});

test("rejects invalid display identifiers in a shared slot", () => {
  for (const id of ["", " display-secondary-02", "display-secondary-02 ", "x".repeat(129)]) {
    assert.equal(normalizeHostSharedDisplaySlot(slot({ display: display({ id }) })), undefined, `display ID case ${JSON.stringify(id)}`);
  }
});

test("rejects malformed display objects in a shared slot", () => {
  const invalidDisplays = [
    null,
    [],
    {},
    display({ name: 2 }),
    display({ width: 0 }),
    display({ height: 65_536 }),
    display({ isPrimary: "false" }),
  ];

  for (const invalidDisplay of invalidDisplays) {
    assert.equal(normalizeHostSharedDisplaySlot(slot({ display: invalidDisplay })), undefined, "invalid display object must be rejected");
  }
});

test("rejects a valid shared slot when its display ID differs from expectedId", () => {
  assert.equal(normalizeHostSharedDisplaySlot(slot(), "synthetic-display-03"), undefined);
});

test("additional display sharing and stopping have explicit click entry points only", () => {
  const pickerSource = readFileSync(new URL("./HostDisplayPicker.tsx", import.meta.url), "utf8");
  const lifecycleSource = pickerSource.slice(0, pickerSource.indexOf("  async function loadDisplays()"));

  assert.match(pickerSource, /onClick=\{\(\) => void shareAdditionalDisplayFromClick\(display\)\}/);
  assert.match(pickerSource, /onClick=\{\(\) => void stopAdditionalDisplayFromClick\(\)\}/);
  assert.match(pickerSource, /setSharingLimitReached\(true\)/);
  assert.match(pickerSource, /sharingLimitReached/);
  assert.doesNotMatch(lifecycleSource, /shareAdditionalDisplayFromClick|stopAdditionalDisplayFromClick/);
  assert.match(pickerSource, /const \[sharedSlot, setSharedSlot\] = useState<HostSharedDisplaySlot \| null>\(null\)/);
});
