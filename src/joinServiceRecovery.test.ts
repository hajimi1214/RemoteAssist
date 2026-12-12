import assert from "node:assert/strict";
import test from "node:test";
import { shouldSuggestServiceSettingsAfterClose } from "./joinServiceRecovery.ts";

test("suggests service settings when signaling closes with code 1001", () => {
  assert.equal(shouldSuggestServiceSettingsAfterClose({ closeCode: 1001 }), true);
});

test("does not suggest service settings when authentication is rejected", () => {
  assert.equal(shouldSuggestServiceSettingsAfterClose({ closeCode: 1008 }), false);
});

test("does not suggest service settings for a normal close", () => {
  assert.equal(shouldSuggestServiceSettingsAfterClose({ closeCode: 1000 }), false);
});
