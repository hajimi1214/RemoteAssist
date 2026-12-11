import assert from "node:assert/strict";
import test from "node:test";
import { authDialogErrorMessage } from "./authErrorMessage.ts";
import { SignalingHttpError } from "./signaling.ts";
import { friendlyError } from "./ux.ts";

test("sign-in 401 explains that the username or password is incorrect", () => {
  assert.equal(
    authDialogErrorMessage("signin", new SignalingHttpError(401, "synthetic unauthorized")),
    "账号或密码不正确，请检查后重试。",
  );
});

test("registration 401 keeps the existing generic unauthorized message", () => {
  const error = new SignalingHttpError(401, "synthetic unauthorized");
  assert.equal(authDialogErrorMessage("register", error), friendlyError(error));
  assert.equal(authDialogErrorMessage("register", error), "登录已过期或账号密码不正确，请重新登录。");
});

test("non-401 sign-in errors keep their existing friendly message", () => {
  const error = new SignalingHttpError(429, "synthetic rate limit");
  assert.equal(authDialogErrorMessage("signin", error), friendlyError(error));
  assert.equal(authDialogErrorMessage("signin", error), "操作有些频繁，请稍候再试。");
});

test("protected API 401 keeps the shared session-expiry message", () => {
  assert.equal(
    friendlyError(new SignalingHttpError(401, "synthetic unauthorized")),
    "登录已过期或账号密码不正确，请重新登录。",
  );
});
