import assert from "node:assert/strict";
import test from "node:test";
import { createAuthDialogDraft, restoreAuthDialogDraft } from "./authDialogDraft.ts";

test("login draft preserves the identifier and always restores with an empty password", () => {
  const draft = createAuthDialogDraft({
    login: "person@example.test",
    username: "",
    email: "",
    password: "synthetic-password",
    confirm: "synthetic-password",
  }, 0);

  assert.deepEqual(draft, {
    login: "person@example.test",
    username: "",
    email: "",
    registerStep: 0,
  });
  assert.deepEqual(restoreAuthDialogDraft(draft), {
    form: {
      login: "person@example.test",
      username: "",
      email: "",
      password: "",
      confirm: "",
    },
    registerStep: 0,
  });
});

test("registration draft preserves account fields and step but excludes password and remember state", () => {
  const form = {
    login: "",
    username: "sample-helper",
    email: "helper@example.test",
    password: "synthetic-password",
    confirm: "synthetic-password",
    remember: true,
  };
  const draft = createAuthDialogDraft(form, 1);

  assert.deepEqual(draft, {
    login: "",
    username: "sample-helper",
    email: "helper@example.test",
    registerStep: 1,
  });
  assert.deepEqual(restoreAuthDialogDraft(draft), {
    form: {
      login: "",
      username: "sample-helper",
      email: "helper@example.test",
      password: "",
      confirm: "",
    },
    registerStep: 1,
  });
  assert.equal("password" in draft, false);
  assert.equal("confirm" in draft, false);
  assert.equal("remember" in draft, false);
});

test("missing draft restores blank fields at the first registration step", () => {
  assert.deepEqual(restoreAuthDialogDraft(null), {
    form: { login: "", username: "", email: "", password: "", confirm: "" },
    registerStep: 0,
  });
});

test("an unsupported registration step falls back to the first step", () => {
  assert.equal(restoreAuthDialogDraft({
    login: "",
    username: "sample-helper",
    email: "helper@example.test",
    registerStep: 3 as 0,
  }).registerStep, 0);
});
