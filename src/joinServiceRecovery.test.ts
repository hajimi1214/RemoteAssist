import assert from "node:assert/strict";
import test from "node:test";
import { shouldSuggestJoinServiceSettings } from "./joinServiceRecovery.ts";

test("suggests service settings for a join-code tab closed with code 1001 before a session exists", () => {
  assert.equal(shouldSuggestJoinServiceSettings({
    joinCode: "123456",
    hasSession: false,
    closeCode: 1001
  }), true);
});

test("does not suggest service settings for a different close code", () => {
  assert.equal(shouldSuggestJoinServiceSettings({
    joinCode: "123456",
    hasSession: false,
    closeCode: 1000
  }), false);
});

test("does not suggest service settings without a join code", () => {
  assert.equal(shouldSuggestJoinServiceSettings({
    joinCode: "",
    hasSession: false,
    closeCode: 1001
  }), false);
});

test("does not suggest service settings after a session exists", () => {
  assert.equal(shouldSuggestJoinServiceSettings({
    joinCode: "123456",
    hasSession: true,
    closeCode: 1001
  }), false);
});
