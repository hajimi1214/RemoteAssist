import assert from "node:assert/strict";
import test from "node:test";
import { authDialogErrorMessage, authErrorSuggestsServiceSettings, authSuccessNotice } from "./authErrorMessage.ts";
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

test("registration conflict gives a fixed recovery hint without the raw server message", () => {
  const error = new SignalingHttpError(409, "synthetic private server response");
  assert.equal(authDialogErrorMessage("register", error), "用户名或邮箱已被使用，请修改后重试，或返回登录。");
  assert.equal(authDialogErrorMessage("signin", error), friendlyError(error));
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

test("sign-in network errors suggest checking the service address", () => {
  assert.equal(authErrorSuggestsServiceSettings("signin", new TypeError("synthetic network failure")), true);
});

test("sign-in timeout errors suggest checking the service address", () => {
  const error = new Error("synthetic timeout");
  error.name = "TimeoutError";
  assert.equal(authErrorSuggestsServiceSettings("signin", error), true);
  assert.equal(authErrorSuggestsServiceSettings("signin", new SignalingHttpError(408, "synthetic request timeout")), true);
});

test("sign-in server failures suggest checking the service address", () => {
  for (const status of [500, 503, 599]) {
    assert.equal(authErrorSuggestsServiceSettings("signin", new SignalingHttpError(status, "synthetic server failure")), true, `status ${status}`);
  }
});

test("authentication, permission, rate-limit, and conflict responses do not suggest changing the service", () => {
  for (const status of [401, 403, 409, 429, 499]) {
    assert.equal(authErrorSuggestsServiceSettings("signin", new SignalingHttpError(status, "synthetic response")), false, `status ${status}`);
  }
});

test("registration errors never suggest changing the service address", () => {
  const timeout = new Error("synthetic timeout");
  timeout.name = "TimeoutError";
  for (const error of [
    new TypeError("synthetic network failure"),
    timeout,
    new SignalingHttpError(408, "synthetic request timeout"),
    new SignalingHttpError(503, "synthetic server failure"),
  ]) {
    assert.equal(authErrorSuggestsServiceSettings("register", error), false);
  }
});

test("generic errors do not suggest changing the service address", () => {
  assert.equal(authErrorSuggestsServiceSettings("signin", new Error("synthetic failure")), false);
  assert.equal(authErrorSuggestsServiceSettings("signin", "synthetic failure"), false);
});

test("successful Remote Assist sign-in guides both sides to generate or enter a code", () => {
  const notice = authSuccessNotice("Remote Assist");
  assert.match(notice, /需要别人协助时生成操控码/);
  assert.match(notice, /协助别人时输入对方提供的操控码/);
  assert.doesNotMatch(notice, /需要别人协助时输入|协助别人时生成/);
});

test("successful Remote Assist sign-in does not claim an online device is available", () => {
  assert.doesNotMatch(authSuccessNotice("Remote Assist"), /在线电脑|在线设备/);
});

test("successful My Devices sign-in retains online-computer guidance", () => {
  assert.match(authSuccessNotice("My Devices"), /在线电脑/);
});

test("other destinations and the default success notice avoid unsupported next-step claims", () => {
  for (const view of ["Dashboard", "Sessions", "Settings", null] as const) {
    const notice = authSuccessNotice(view);
    assert.match(notice, /登录成功/);
    assert.doesNotMatch(notice, /在线电脑|在线设备|操控码/);
  }
});
