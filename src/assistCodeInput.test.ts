import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAssistCodePaste } from "./assistCodeInput.ts";

test("accepts exactly eight ASCII digits and preserves leading zeroes", () => {
  assert.equal(normalizeAssistCodePaste("01234567"), "01234567");
});

test("removes spaces from a complete pasted assist code", () => {
  assert.equal(normalizeAssistCodePaste("0123 4567"), "01234567");
});

test("removes hyphen separators from a complete pasted assist code", () => {
  assert.equal(normalizeAssistCodePaste("0123-4567"), "01234567");
});

test("rejects a short code instead of treating it as complete", () => {
  assert.equal(normalizeAssistCodePaste("1234567"), null);
});

test("rejects an overlong code without truncating it to eight digits", () => {
  assert.equal(normalizeAssistCodePaste("012345678"), null);
});

test("rejects a code containing letters", () => {
  assert.equal(normalizeAssistCodePaste("1234x678"), null);
});

test("rejects punctuation other than the supported hyphen separator", () => {
  assert.equal(normalizeAssistCodePaste("1234.5678"), null);
});

test("rejects an empty paste", () => {
  assert.equal(normalizeAssistCodePaste(""), null);
});
