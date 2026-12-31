import assert from "node:assert/strict";
import test from "node:test";
import { RemoteDisplayLabelRegistry } from "./remoteDisplayLabels.ts";

test("keeps a shared display label stable when another slot disappears", () => {
  const registry = new RemoteDisplayLabelRegistry();
  assert.equal(registry.labelFor("slot-a"), "副屏 1");
  assert.equal(registry.labelFor("slot-b"), "副屏 2");
  assert.equal(registry.labelFor("slot-b"), "副屏 2");
  assert.equal(registry.labelFor("slot-c"), "副屏 3");
});

test("starts a fresh label sequence for a new registry", () => {
  const registry = new RemoteDisplayLabelRegistry();
  assert.equal(registry.labelFor("new-session-slot"), "副屏 1");
});
