import assert from "node:assert/strict";
import test from "node:test";
import { shouldSuggestServiceSettingsAfterClose, shouldSuggestServiceSettingsAfterResumeFailure } from "./joinServiceRecovery.ts";

test("suggests service settings when signaling closes with code 1001", () => {
  assert.equal(shouldSuggestServiceSettingsAfterClose({ closeCode: 1001 }), true);
});

test("does not suggest service settings when authentication is rejected", () => {
  assert.equal(shouldSuggestServiceSettingsAfterClose({ closeCode: 1008 }), false);
});

test("does not suggest service settings for a normal close", () => {
  assert.equal(shouldSuggestServiceSettingsAfterClose({ closeCode: 1000 }), false);
});

test("suggests service settings when signaling cannot resume before its deadline", () => {
  assert.equal(shouldSuggestServiceSettingsAfterResumeFailure(new Error("direct_host_resume_timeout")), true);
  assert.equal(shouldSuggestServiceSettingsAfterResumeFailure(new Error("direct_host_resume_attempt_timeout")), true);
});

test("does not suggest service settings for authorization or protocol failures", () => {
  assert.equal(shouldSuggestServiceSettingsAfterResumeFailure(new Error("direct_host_resume_rejected")), false);
  assert.equal(shouldSuggestServiceSettingsAfterResumeFailure(new Error("invalid_direct_host_resume_message")), false);
  assert.equal(shouldSuggestServiceSettingsAfterResumeFailure("direct_host_resume_timeout"), false);
});
