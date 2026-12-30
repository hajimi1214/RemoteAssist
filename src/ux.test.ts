import assert from "node:assert/strict";
import test from "node:test";
import { remainingTime, remoteLayout, remoteScreenDisplayMode, friendlyError, connectionRouteLabel, connectionCloseNotice, connectionResumeFailureNotice, connectionLabel, isRemoteFrameReady, remoteConnectionLabel, transportFailure, SERVICE_DISCONNECTED_BANNER_MESSAGE } from "./ux.ts";
test("countdown clamps expired/invalid sessions and rounds seconds safely", () => {
  assert.equal(remainingTime(60_001, 1), "01:00");
  assert.equal(remainingTime(1, 2), "00:00");
  assert.equal(remainingTime(NaN, 0), "00:00");
});
test("fits portrait and ultrawide remote desktops without changing aspect ratio", () => {
  assert.deepEqual(remoteLayout({width:800,height:500},{width:1080,height:1920},"fit"), {width:281.25,height:500,scale:500/1920});
  assert.deepEqual(remoteLayout({width:800,height:500},{width:3840,height:1080},"fit"), {width:800,height:225,scale:800/3840});
  assert.deepEqual(remoteLayout({width:320,height:400},{width:1920,height:1080},"100"), {width:1920,height:1080,scale:1});
});

test("remote display mode restores only supported local choices and defaults safely", () => {
  assert.equal(remoteScreenDisplayMode("fit"), "fit");
  assert.equal(remoteScreenDisplayMode("fill"), "fill");
  assert.equal(remoteScreenDisplayMode("100"), "100");
  assert.equal(remoteScreenDisplayMode("150"), "150");
  for (const invalid of [null, undefined, "200", "auto", 100]) assert.equal(remoteScreenDisplayMode(invalid), "fit");
});
test("error text never reflects server payloads or credentials", () => {
  assert.equal(friendlyError({status:429,message:"secret-value"}), "操作有些频繁，请稍候再试。");
  assert.equal(friendlyError(new Error("private-diagnostic")), "操作未完成，请检查连接后重试。");
});

test("unconfigured signaling service directs users to trusted service settings", () => {
  assert.equal(friendlyError(new Error("signaling_service_not_configured")), "尚未配置服务地址，请前往连接服务设置配置可信地址。");
});

test("ICE configuration failures give self-hosted operators an actionable safe message", () => {
  assert.equal(friendlyError(new Error("ice_configuration_invalid")), "自建服务返回的 ICE 配置格式无效，请检查 STUN/TURN 配置后重试。");
  assert.equal(friendlyError(new Error("ice_credentials_expiring")), "STUN/TURN 凭据在连接协商期间已失效，请检查自建服务的 ICE 凭据配置后重试。");
});

test("display capture guidance matches the manual single-display picker", () => {
  assert.equal(
    friendlyError(new Error("primary full display")),
    "请选择整个显示器，窗口和标签页暂不支持；连接后可在会话内手动选择其他已连接显示器。",
  );
});

test("403 shows fixed permission guidance without reflecting the server response body", () => {
  const error = Object.assign(new Error("internal policy detail and secret-value"), { status: 403 });
  const message = friendlyError(error);

  assert.equal(message, "服务器拒绝此操作，请确认账号或设备权限；如果问题持续，请联系服务管理员。");
  assert.doesNotMatch(message, /internal policy detail|secret-value/);
});

test("existing authentication and resource status guidance remains unchanged", () => {
  const expectedByStatus: Record<number, string> = {
    401: "登录已过期或账号密码不正确，请重新登录。",
    404: "未找到该设备或会话，请检查设备状态后重试。",
    409: "当前状态已改变，或账号已存在。请刷新后重试。",
    410: "远程会话已过期，请重新进入设备。",
    429: "操作有些频繁，请稍候再试。",
  };

  for (const [status, expected] of Object.entries(expectedByStatus)) {
    assert.equal(friendlyError({ status: Number(status), message: "private-server-response" }), expected, `status ${status}`);
  }
});

test("connection route text distinguishes connection progress from an unavailable path", () => {
  assert.equal(connectionRouteLabel("connecting", "Unknown"), "等待路径检测");
  assert.equal(connectionRouteLabel("new", "Unknown"), "等待路径检测");
  assert.equal(connectionRouteLabel("connected", "Unknown"), "路径信息待获取");
  assert.equal(connectionRouteLabel("recovering", "Unknown"), "正在恢复，路径待重新检测");
  assert.equal(connectionRouteLabel("disconnected", "Unknown"), "无活动路径");
  assert.equal(connectionRouteLabel("Session ended", "Unknown"), "无活动路径");
  assert.equal(connectionRouteLabel("connected", "P2P"), "设备直连");
  assert.equal(connectionRouteLabel("connected", "P2P", "udp"), "设备直连");
  assert.equal(connectionRouteLabel("connected", "TURN Relay", "udp"), "中继连接 · TURN UDP");
  assert.equal(connectionRouteLabel("connected", "TURN Relay", "tcp"), "中继连接 · TURN TCP");
  assert.equal(connectionRouteLabel("connected", "TURN Relay", "tls"), "中继连接 · TURN TLS");
  assert.equal(connectionRouteLabel("connected", "TURN Relay"), "中继连接 · TURN 传输未知");
});

test("service going away gives a safe recovery prompt for each controller flow", () => {
  assert.equal(connectionLabel("Service unavailable"), "信令服务已关闭");
  assert.equal(connectionCloseNotice(1001, false), "信令服务已关闭或正在重启，协助已停止。请确认服务恢复后重新连接设备。");
  assert.equal(connectionCloseNotice(1001, true), "信令服务已关闭或正在重启，协助已停止。请让主机重新生成操控码，再返回输入新码。");
});

test("authentication-policy close gives fixed re-login or one-time-code guidance", () => {
  const deviceNotice = connectionCloseNotice(1008, false);
  const oneTimeNotice = connectionCloseNotice(1008, true);

  assert.equal(deviceNotice, "设备连接授权已失效，远程输入已停止。请使用原账号重新登录后重新连接设备。");
  assert.equal(oneTimeNotice, "本次远程协助授权已失效，远程输入已停止。请让主机重新生成操控码后再试。");
});

test("service disconnect banner explains bounded recovery and paused input without promising success", () => {
  assert.equal(SERVICE_DISCONNECTED_BANNER_MESSAGE, "暂时无法连接信令服务。已有会话会在短暂中断时尝试恢复，恢复期间远程输入会暂停；如果会话已结束，请重新连接。");
  assert.doesNotMatch(SERVICE_DISCONNECTED_BANNER_MESSAGE, /不会自动重连|一定恢复|保证恢复/);
});

test("remote connection status distinguishes transport connection from the current frame readiness", () => {
  assert.equal(remoteConnectionLabel("connected", false), "已连接，等待首帧");
  assert.equal(remoteConnectionLabel("connected", true), "画面已就绪");
});

test("terminal connection statuses remain terminal regardless of frame readiness or unknown route", () => {
  const terminalStatuses = [
    ["Rejected", "连接已被拒绝"],
    ["Invalid signaling message", "信令消息无效，连接已停止"],
    ["Service unavailable", "信令服务已关闭"],
  ] as const;

  for (const [status, label] of terminalStatuses) {
    for (const frameReady of [false, true]) {
      assert.equal(remoteConnectionLabel(status, frameReady), label, `${status}, frameReady=${frameReady}`);
    }
    assert.equal(connectionRouteLabel(status, "Unknown"), "无活动路径", status);
  }
});

test("only readiness reported for the current connected session is accepted", () => {
  assert.equal(isRemoteFrameReady("connected", "session-a", "session-a"), true);
  assert.equal(isRemoteFrameReady("connected", "session-b", "session-a"), false);
  assert.equal(isRemoteFrameReady("connected", "session-a", null), false);
  assert.equal(isRemoteFrameReady("connected", null, "session-a"), false);
});

test("disconnected and recovering sessions never reuse stale frame readiness", () => {
  assert.equal(isRemoteFrameReady("disconnected", "session-a", "session-a"), false);
  assert.equal(isRemoteFrameReady("recovering", "session-a", "session-a"), false);
  assert.equal(remoteConnectionLabel("disconnected", false), "连接已中断");
  assert.equal(remoteConnectionLabel("recovering", false), "网络暂时中断，正在恢复…");
});

test("ordinary websocket closure reports interruption without exposing a close reason", () => {
  assert.equal(connectionCloseNotice(1006, false), "连接已中断，远程输入已停止。请检查网络后重试。");
  assert.equal(connectionCloseNotice(1000, true), "连接已中断，远程输入已停止。请检查网络后重试。");
});

test("failed one-time-code recovery asks for a newly generated code", () => {
  const notice = connectionResumeFailureNotice(true);

  assert.equal(notice, "连接恢复失败，远程输入已停止。请让主机重新生成操控码，再返回输入新码。");
  assert.doesNotMatch(notice, /正在尝试恢复|direct_host_resume|private|secret/i);
});

test("failed same-account device recovery keeps device reconnect guidance", () => {
  const notice = connectionResumeFailureNotice(false);

  assert.equal(notice, "连接恢复失败，远程输入已停止。请检查网络后重新连接设备。");
  assert.doesNotMatch(notice, /操控码|让主机|direct_host_resume/i);
});

test("failed media negotiation suggests checking both networks and self-hosted STUN/TURN without blaming a specific cause", () => {
  const message = transportFailure("media_network_failed");

  assert.match(message, /双方.*网络|网络.*双方/);
  assert.match(message, /自建服务.*STUN\/TURN|STUN\/TURN.*自建服务/);
  assert.doesNotMatch(message, /media_network_failed/);
});

test("display cutover failure explains the safe stop and requires manual reconnection", () => {
  assert.equal(transportFailure("display_switch_failed"), "共享显示器切换未完成，已安全停止控制。请检查主机显示器和网络后手动重新连接；不会自动切换或重连。");
});

test("heartbeat timeout stops remote input and offers diagnostics before manual reconnect", () => {
  const message = transportFailure("heartbeat_timeout");

  assert.equal(message, "心跳已超时，远程输入已停止。可查看诊断信息，再手动重新连接；不会自动重连。");
  assert.doesNotMatch(message, /自动恢复|保证恢复|正在恢复/);
});

test("signaling overload offers a diagnostic path without promising automatic recovery", () => {
  const message = transportFailure("signaling_overload");

  assert.equal(message, "信令消息积压过多，协商已安全停止。可查看诊断信息，再手动重新连接；不会自动重连。");
  assert.doesNotMatch(message, /自动恢复|保证恢复|正在恢复/);
});

test("signaling send congestion offers a diagnostic path without auto-reconnect", () => {
  const message = transportFailure("signaling_congested");

  assert.equal(message, "信令发送队列过大，协商已安全停止。可查看诊断信息并检查网络后手动重新连接；不会自动重连。");
  assert.doesNotMatch(message, /自动恢复|保证恢复|正在恢复/);
});

test("ordinary connection loss keeps its existing interruption message", () => {
  assert.equal(transportFailure("connection_lost"), "网络连接已中断，远程输入已停止。");
});

test("input channel failures explain safe stop and manual recovery", () => {
  assert.match(transportFailure("input_channel_closed"), /控制输入通道意外关闭.*安全停止.*重新连接/);
  assert.match(transportFailure("input_channel_failed"), /控制输入通道发生错误.*安全停止.*重试/);
});

test("input delivery failure offers diagnostics without replaying the input", () => {
  const message = transportFailure("input_delivery_failed");

  assert.equal(message, "远程输入未能送达，已安全停止操作。请检查连接后手动重试；不会自动重连。");
  assert.doesNotMatch(message, /自动恢复|自动重发|保证恢复|正在恢复/);
});
