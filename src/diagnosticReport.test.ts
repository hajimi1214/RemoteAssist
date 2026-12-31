import assert from "node:assert/strict";
import test from "node:test";
import { createDiagnosticReport } from "./diagnosticReport.ts";
import { loadBoundServiceVersion, selectBoundServiceVersion } from "./serviceVersionBinding.ts";
import type { VideoTelemetry } from "./videoTelemetry.ts";
import type { ServiceProfile } from "./serviceProfile.ts";

test("diagnostic export includes measured media, capture and presentation fields without identifiers", () => {
  const sample: VideoTelemetry = {
    direction: "receive", route: "TURN Relay", relayProtocol: "udp", localProtocol: "udp", remoteProtocol: "udp",
    localCandidateType: "relay", remoteCandidateType: "srflx",
    codec: "H264", decoderImplementation: "D3D11VideoDecoder", decoderPowerEfficient: true, width: 1920, height: 1080, fps: 59.8,
    bitrateKbps: 8000, appliedBitrateKbps: 7_500, encoderTargetKbps: 6500, encoderTargetRatioPercent: 86.7, remoteTargetFps: 90, remoteTargetBitrateKbps: 320, remoteAppliedBitrateKbps: 240, remoteEncoderTargetKbps: 200, remoteEncoderTargetRatioPercent: 83.3, remoteJitterMs: 37, remoteSendQueueMs: 21, rttMs: 24, connectToFirstPresentedFrameMs: 742, packetLossPercent: 0.2, jitterMs: 4, decodeMs: 2.5,
    jitterBufferMs: 10, framesDropped: 1, freezes: 0, qualityMode: "sharp",
    captureTiming: { samples: 100, replyP50Ms: 4, replyP95Ms: 8, replyP99Ms: 9, replyMaxMs: 10,
      renderSubmitP50Ms: 1, renderSubmitP95Ms: 3, renderSubmitP99Ms: 4, renderSubmitMaxMs: 5,
      gpuImageTiming: { samples: 100, p50Ms: 0.8, p95Ms: 1.2, p99Ms: 1.8, maxMs: 2.4 },
      capture: { windowMs: 2000, requests: 120, pixelFrames: 110, fullFrames: 2, deltaFrames: 108,
        cursorPackets: 5, emptyResponses: 5, failedRequests: 0, deltaRectangles: 120, frameResponseBytes: 20_971_520, fullFrameEquivalentBytes: 41_943_040, textureUploadCalls: 220, textureUploadBytes: 18_874_368, pixelFps: 55, fullFramePercent: 1.82, textureUploadPath: "bgra-direct" } },
    presentation: { samples: 99, presentedFrames: 100, fps: 59.9, intervalP50Ms: 16.7, intervalP95Ms: 18,
      intervalP99Ms: 20, intervalMaxMs: 22 }
  };
  const report = createDiagnosticReport(Object.assign(sample, {
    localCandidateAddress: "192.0.2.88",
    remoteCandidateAddress: "198.51.100.99",
    localCandidatePort: 54789,
    remoteCandidatePort: 54790,
    candidateSdp: "v=0\\r\\no=private-peer",
  }), "0.16.0-alpha", new Date("2026-11-25T00:00:00Z"), undefined, "server-build_0.15.1-alpha");
  assert.match(report, /中继 UDP/);
  assert.match(report, /信令服务版本：server-build_0\.15\.1-alpha/);
  assert.match(report, /ICE 候选类型（本机 \/ 远端）：relay \/ srflx/);
  assert.match(report, /RTT：24 ms/);
  assert.match(report, /对端报告视频抖动：37 ms/);
  assert.match(report, /对端视频 RTP 平均发送排队：21 ms/);
  assert.match(report, /浏览器编码器目标估计：6500 kbps/);
  assert.ok(report.includes("浏览器编码器目标 / 活动上限：86.7 %"));
  assert.ok(report.includes("对端电脑发送目标上限：320 kbps"));
  assert.ok(report.includes("对端电脑已应用发送上限：240 kbps"));
  assert.ok(report.includes("浏览器已应用发送上限：7500 kbps"));
  assert.ok(report.includes("对端电脑配置帧率目标：90 fps"));
  assert.ok(report.includes("对端电脑编码器目标：200 kbps"));
  assert.ok(report.includes("对端电脑编码器目标 / 活动上限：83.3 %"));
  assert.match(report, /连接发起至首帧呈现：742 ms/);
  assert.match(report, /首帧检测方式：WebView 首帧回调/);
  assert.match(report, /D3D11VideoDecoder/);
  assert.match(report, /浏览器报告解码器能效：是（不是硬件解码保证）/);
  assert.match(report, /全帧 2 · 增量 108/);
  assert.ok(report.includes("主机帧响应体（不含 IPC 开销）：20 MiB / 10 MiB/s"));
  assert.ok(report.includes("采集响应数据 / 全帧等价基准：50 %"));
  assert.ok(report.includes("GPU 纹理上传路径：BGRA 直接上传"));
  assert.ok(report.includes("WebGL 纹理子上传：220 次 / 18 MiB"));
  assert.match(report, /GPU 图像更新 P50\/P95\/P99\/最大：0\.8 ms \/ 1\.2 ms \/ 1\.8 ms \/ 2\.4 ms/);
  assert.match(report, /WebView 呈现回调 FPS：59\.9 fps/);
  assert.match(report, /WebView 呈现 FPS \/ 电脑发送目标：59\.9 fps \/ 90 fps/);
  assert.match(report, /端到端延迟/);
  for (const sensitiveValue of ["sessionToken", "Authorization", "candidateAddress", "192.0.2.88", "198.51.100.99", "54789", "54790", "v=0", "private-peer", "https://service.example.invalid", "account-id-secret", "device-id-secret", "access-token-secret", "画面像素", "键盘内容"]) assert.equal(report.includes(sensitiveValue), false);
});

test("diagnostic export labels missing or unsafe service versions as unknown", () => {
  const unknown = createDiagnosticReport({ direction: "send", route: "Unknown" }, "0.16.0-alpha", undefined, undefined, null);
  assert.match(unknown, /信令服务版本：未知/);

  const unsafe = createDiagnosticReport({ direction: "send", route: "Unknown" }, "0.16.0-alpha", undefined, undefined, "build https://private.example.invalid?token=secret");
  assert.match(unsafe, /信令服务版本：未知/);
  assert.equal(unsafe.includes("private.example.invalid"), false);
  assert.equal(unsafe.includes("token=secret"), false);
});

test("diagnostic export surfaces sender jitter pressure without claiming a one-sample bitrate change",()=>{
  const warning=createDiagnosticReport({direction:"send",route:"P2P",remoteJitterMs:50},"0.16.0-alpha");
  assert.match(warning,/连接健康级别：warning/);
  assert.match(warning,/远端反馈视频抖动偏高/);
  assert.match(warning,/连续高抖动反馈时发送端会收紧码率/);
  const belowThreshold=createDiagnosticReport({direction:"send",route:"P2P",remoteJitterMs:34},"0.16.0-alpha");
  assert.doesNotMatch(belowThreshold,/连接健康提示：/);
});

test("diagnostic export includes bounded receiver pressure feedback from the peer",()=>{
  const report=createDiagnosticReport({direction:"receive",route:"P2P",remoteReceiveJitterBufferMs:160,remoteReceiveFreezeDelta:1,remoteReceiveDroppedFramePercent:12},"0.16.0-alpha");
  assert.match(report,/对端收到的视频接收缓冲：160 ms/);
  assert.match(report,/对端收到的视频冻结增量：1 次/);
  assert.match(report,/对端收到的视频丢帧比例：12 %/);
});

test("diagnostic export labels the RGBA shader fallback upload path", () => {
  const report = createDiagnosticReport({
    direction: "send",
    route: "Unknown",
    captureTiming: {
      samples: 0,
      capture: {
        windowMs: 1,
        requests: 0,
        pixelFrames: 0,
        fullFrames: 0,
        deltaFrames: 0,
        cursorPackets: 0,
        emptyResponses: 0,
        failedRequests: 0,
        deltaRectangles: 0,
        textureUploadPath: "rgba-swizzle",
      },
    },
  }, "0.16.0-alpha");
  assert.ok(report.includes("GPU 纹理上传路径：RGBA 上传 + Shader 通道转换"));
});

test("diagnostic export preserves optional encoder efficiency without inferring hardware acceleration",()=>{
  const efficient=createDiagnosticReport({direction:"send",route:"Unknown",encoderPowerEfficient:true},"0.16.0-alpha");
  const unknown=createDiagnosticReport({direction:"send",route:"Unknown"},"0.16.0-alpha");
  const changed=createDiagnosticReport({direction:"send",route:"Unknown",encoderObservationChanged:true,encoderObservationChanges:2},"0.16.0-alpha");
  assert.match(efficient,/浏览器报告编码器能效：是/);
  assert.match(unknown,/浏览器报告编码器能效：不可用/);
  assert.match(changed,/浏览器编码器观测变化：是/);
  assert.match(changed,/本会话编码器观测变化累计：2 次/);
  assert.doesNotMatch(efficient,/硬件编码/);
  assert.match(efficient,/不是硬件解码保证/);
});

test("diagnostic export keeps only a consistent H.264 profile-level summary",()=>{
  const valid=createDiagnosticReport({direction:"send",route:"Unknown",codecProfileLevel:"42e01f · level_idc 31"},"0.16.0-alpha");
  const malformed=createDiagnosticReport({direction:"send",route:"Unknown",codecProfileLevel:"42e01f · level_idc 30\nsecret"},"0.16.0-alpha");
  const inconsistent=createDiagnosticReport({direction:"send",route:"Unknown",codecProfileLevel:"42e01f · level_idc 30"},"0.16.0-alpha");
  assert.match(valid,/浏览器报告 H\.264 profile\/level：42e01f · level_idc 31/);
  assert.match(malformed,/浏览器报告 H\.264 profile\/level：不可用/);
  assert.match(inconsistent,/浏览器报告 H\.264 profile\/level：不可用/);
  assert.doesNotMatch(malformed,/secret/);
});

test("bound service version results are omitted after identity or service changes", async () => {
  let resolveVersion!: (value: string | null) => void;
  let current = true;
  const signaling = { serviceVersion: () => new Promise<string | null>(resolve => { resolveVersion = resolve; }) };
  const pending = loadBoundServiceVersion(signaling as never, "access-token-secret", "https://service-a.example.invalid", "user-a", () => current);
  current = false;
  resolveVersion("service-a-build");
  assert.equal(await pending, null);

  const result = { serviceAddress: "https://service-a.example.invalid", userId: "user-a", version: "service-a-build" };
  assert.equal(selectBoundServiceVersion(result, "https://service-b.example.invalid", "user-a"), null);
  assert.equal(selectBoundServiceVersion(result, "https://service-a.example.invalid", "user-b"), null);
  assert.equal(selectBoundServiceVersion(result, "https://service-a.example.invalid", null), null);
  assert.equal(selectBoundServiceVersion(result, "https://service-a.example.invalid", "user-a"), "service-a-build");
});

test("diagnostic export labels unavailable samples instead of inventing zero", () => {
  const report = createDiagnosticReport({ direction: "send", route: "Unknown" }, "0.16.0-alpha");
  assert.match(report, /ICE 候选类型（本机 \/ 远端）：不可用 \/ 不可用/);
  assert.match(report, /RTT：不可用/);
  assert.match(report, /连接发起至首帧呈现：不可用/);
  assert.match(report, /首帧呈现耗时从发起连接计至 WebView 首帧呈现回调/);
  assert.match(report, /当前码率：不可用/);
  assert.match(report, /编码实现：不可用/);
  assert.match(report, /首选接收缓冲目标（浏览器提示）：不可用/);
  assert.match(report, /远端反馈丢包：不可用/);
});

test("diagnostic export includes a bounded sanitized connection-end notice", () => {
  const report = createDiagnosticReport({ direction: "receive", route: "P2P" }, "0.16.0-alpha", undefined, undefined, null, `  网络中断\r\n请手动重连\t${"x".repeat(300)}`);
  const line = report.split("\n").find(value => value.startsWith("本次连接结束提示："));
  assert.equal(line, `本次连接结束提示：网络中断  请手动重连 ${"x".repeat(244)}`);
  assert.doesNotMatch(line ?? "", /[\r\n\t]/);
});

test("diagnostic export omits an empty connection-end notice", () => {
  const report = createDiagnosticReport({ direction: "receive", route: "P2P" }, "0.16.0-alpha", undefined, undefined, null, " \u0000\n");
  assert.doesNotMatch(report, /本次连接结束提示：/);
});

test("diagnostic export distinguishes preferred jitter-buffer target from measured residence",()=>{
  const report=createDiagnosticReport({direction:"receive",route:"P2P",jitterBufferMs:22,jitterBufferTargetMs:30},"0.16.0-alpha");
  assert.match(report,/接收缓冲停留：22 ms/);
  assert.match(report,/首选接收缓冲目标（浏览器提示）：30 ms/);
});

test("diagnostic export labels remote RTCP packet loss separately",()=>{
  const report=createDiagnosticReport({direction:"send",route:"P2P",packetLossPercent:1,remotePacketLossPercent:8.4},"0.16.0-alpha");
  assert.match(report,/丢包：1 %/);
  assert.match(report,/远端反馈丢包：8.4 %/);
});

test("diagnostic export distinguishes active automatic bitrate pressure from browser encoder estimates",()=>{
  const report=createDiagnosticReport({direction:"receive",route:"P2P",remoteTargetBitrateKbps:6_000,remoteAppliedBitrateKbps:6_000,remoteAdaptiveBitratePressure:"remote-jitter"},"0.16.0-alpha");
  assert.match(report,/对端自动码率压力：远端抖动压力/);
  assert.match(report,/对端电脑已应用发送上限：6000 kbps/);
});
test("diagnostic export includes the same safe health advice shown in the connection panel",()=>{
  const report=createDiagnosticReport({direction:"receive",route:"P2P",remoteTargetFps:60,presentation:{samples:20,presentedFrames:20,fps:30,intervalP50Ms:33.3,intervalP95Ms:35}},"0.16.0-alpha");
  assert.match(report,/连接健康级别：warning/);
  assert.match(report,/连接健康提示：接收呈现帧率低于发送目标/);
  assert.match(report,/解码或 GPU 压力/);
});

test("diagnostic export marks unsupported candidate types unavailable and keeps valid peer type", () => {
  const report = createDiagnosticReport({
    direction: "send", route: "Unknown",
    localCandidateType: "hostile-candidate-detail",
    remoteCandidateType: "relay",
  } as unknown as VideoTelemetry, "0.16.0-alpha");
  assert.match(report, /ICE 候选类型（本机 \/ 远端）：不可用 \/ relay/);
  assert.equal(report.includes("hostile-candidate-detail"), false);
});

for (const { profile, label } of [
  { profile: "local", label: "本机服务" },
  { profile: "lan", label: "局域网服务" },
  { profile: "self-hosted", label: "公网 HTTPS 服务" },
] satisfies Array<{ profile: ServiceProfile; label: string }>) {
  test(`diagnostic export labels ${profile} service without including its address`, () => {
    const report = createDiagnosticReport(
      { direction: "send", route: "Unknown" },
      "0.16.0-alpha",
      new Date("2026-11-25T00:00:00Z"),
      profile
    );

    assert.ok(report.split("\n").includes(`服务类别：${label}`));
    assert.ok(report.split("\n").includes("服务类别按配置地址推断，不代表已验证服务的部署位置或可达性。"));
    for (const addressPart of ["assist.example.invalid", "192.168.1.44", "10.0.0.5", "https://", ":8443"]) {
      assert.equal(report.includes(addressPart), false, `service category report leaked ${addressPart}`);
    }
  });
}
