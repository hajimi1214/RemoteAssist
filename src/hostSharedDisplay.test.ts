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
  assert.match(pickerSource, /onClick=\{\(\) => void stopAdditionalDisplayFromClick\(sharedSlot\)\}/);
  assert.match(pickerSource, /setSharingLimitReached\(true\)/);
  assert.match(pickerSource, /sharingLimitReached/);
  assert.doesNotMatch(lifecycleSource, /shareAdditionalDisplayFromClick|stopAdditionalDisplayFromClick/);
  assert.match(pickerSource, /const \[sharedSlots, setSharedSlots\] = useState<HostSharedDisplaySlot\[\]>\(\[\]\)/);
  assert.match(pickerSource, /sharedSlots.length >= MAX_SHARED_DISPLAY_STREAMS/);
  assert.match(pickerSource, /sharedSlots.map\(sharedSlot =>/);
});

test("passes only selected display dimensions to each authenticated secondary sender", () => {
  const directHostSource = readFileSync(new URL("./useDirectHost.ts", import.meta.url), "utf8");
  const codeAssistHostSource = readFileSync(new URL("./useCodeAssistHost.ts", import.meta.url), "utf8");
  const dimensionsArgument = "peer.addSharedDisplay(slot.slotId, slot.displayEpoch, capture.stream, { width: slot.display.width, height: slot.display.height });";
  assert.ok(directHostSource.includes(dimensionsArgument));
  assert.ok(codeAssistHostSource.includes(dimensionsArgument));
});

test("keeps the concurrent secondary display cap aligned across host, receiver, and native capture", () => {
  const pickerSource = readFileSync(new URL("./HostDisplayPicker.tsx", import.meta.url), "utf8");
  const peerSource = readFileSync(new URL("./webrtc.ts", import.meta.url), "utf8");
  const rustSource = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
  const limitsSource = readFileSync(new URL("./sharedDisplayLimits.ts", import.meta.url), "utf8");

  assert.match(limitsSource, /MAX_SHARED_DISPLAY_STREAMS = 2/);
  assert.match(pickerSource, /sharedSlots.length >= MAX_SHARED_DISPLAY_STREAMS/);
  assert.match(peerSource, /sharedDisplaySenders.size>=MAX_SHARED_DISPLAY_STREAMS/);
  assert.match(peerSource, /remoteDisplaySlots.size >= MAX_SHARED_DISPLAY_STREAMS/);
  assert.ok(peerSource.includes("this.applyProjectedSharedDisplayBudget(nextSharedDisplayCount)"));
  assert.ok(peerSource.includes("const boundedInitialEncoding=sharedDisplayEncoding(initialEncoding,this.appliedMaxBitrate??initialEncoding.maxBitrate,settings,nextSharedDisplayCount);"));
  assert.match(rustSource, /const MAX_SHARED_DISPLAY_SLOTS: usize = 2/);
  assert.equal((rustSource.match(/shared_displays\.len\(\) >= MAX_SHARED_DISPLAY_SLOTS/g) ?? []).length, 2);
});

test("session-key changes invalidate requests and clear session-scoped display state", () => {
  const pickerSource = readFileSync(new URL("./HostDisplayPicker.tsx", import.meta.url), "utf8");
  const sessionLifecycle = pickerSource.match(
    /  useLayoutEffect\(\(\) => \{\s*if \(sessionKeyRef\.current === sessionKey\) return;[\s\S]*?\n  \}, \[sessionKey\]\);/,
  )?.[0];

  assert.match(pickerSource, /const sessionKeyRef = useRef\(sessionKey\);/, "the initial key is the lifecycle baseline");
  assert.ok(sessionLifecycle, "session lifecycle must return before clearing unchanged initial state");
  assert.match(sessionLifecycle, /sessionKeyRef\.current = sessionKey;\s*requestEpoch\.current\+\+;/);

  for (const stateReset of [
    /setLoading\(false\)/,
    /setSelectingId\(null\)/,
    /setListError\(""\)/,
    /setSelectionError\(""\)/,
    /setSharedSlots\(\[\]\)/,
    /setSharingId\(null\)/,
    /setSharingError\(""\)/,
    /setSharingLimitReached\(false\)/,
  ]) {
    assert.match(sessionLifecycle, stateReset, `session change must clear ${stateReset}`);
  }
});

test("late shared-display results stop their old slot without updating the new session UI", () => {
  const pickerSource = readFileSync(new URL("./HostDisplayPicker.tsx", import.meta.url), "utf8");
  const shareStart = pickerSource.indexOf("  async function shareAdditionalDisplayFromClick(");
  const shareEnd = pickerSource.indexOf("\n  async function stopAdditionalDisplayFromClick(", shareStart);
  assert.ok(shareStart >= 0 && shareEnd > shareStart, "share request lifecycle must be present");
  const shareLifecycle = pickerSource.slice(shareStart, shareEnd);

  assert.match(shareLifecycle, /shareAdditionalDisplayRef\.current === share && stopAdditionalDisplayRef\.current === stopAdditionalDisplay/);
  assert.match(
    shareLifecycle,
    /if \(!isCurrentRequest\(\)\) \{\s*await stopAdditionalDisplay\(result\.slotId, result\.displayEpoch\);\s*return;\s*\}\s*setSharedSlots\(current => current\.some\(slot => slot\.slotId === result\.slotId\) \? current : \[\.\.\.current, result\]\);/,
    "a stale result is cleaned by the stop callback captured for its request before any slot is written",
  );
  assert.match(
    shareLifecycle,
    /if \(isCurrentRequest\(\)\) \{[\s\S]*?setSharingError\([\s\S]*?if \(negotiationLimitReached\) setSharingLimitReached\(true\);[\s\S]*?\}\s*\}\s*finally \{\s*if \(isCurrentRequest\(\)\) setSharingId\(null\);/,
    "stale rejection and completion callbacks cannot write errors or busy state into a replacement session",
  );
});
