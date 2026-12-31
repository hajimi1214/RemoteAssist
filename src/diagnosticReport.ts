import type { VideoTelemetry } from "./videoTelemetry.ts";
import { connectionHealth } from "./connectionHealth.ts";
import { isIceCandidateType } from "./connectionQuality.ts";
import { serviceProfileLabel } from "./serviceProfile.ts";
import type { ServiceProfile } from "./serviceProfile.ts";
import { adaptiveBitratePressureLabel } from "./adaptiveBitratePressure.ts";

function number(value: number | undefined, unit: string, digits = 1): string {
  return value == null || !Number.isFinite(value) ? "不可用" : `${Number(value.toFixed(digits))} ${unit}`;
}

function safeFailureNotice(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const notice = value.replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, 256);
  return notice || undefined;
}

function safeCodecProfileLevel(value: string | undefined): string {
  const match=typeof value==="string"?/^([0-9a-f]{6}) · level_idc ([0-9]{1,3})$/i.exec(value):null;
  if(!match)return "不可用";
  const level=Number.parseInt(match[1]!.slice(4),16);
  return Number(match[2])===level?match[1]!.toLowerCase()+" · level_idc "+level:"不可用";
}

export function createDiagnosticReport(
  sample: VideoTelemetry,
  version: string,
  generatedAt: Date = new Date(),
  serviceProfile?: ServiceProfile,
  serviceVersion?: string | null,
  failureNotice?: string
): string {
  const safeServiceVersion = serviceVersion && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(serviceVersion)
    ? serviceVersion
    : "未知";
  const sanitizedFailureNotice = safeFailureNotice(failureNotice);
  const remoteLoss = sample.remotePacketLossPercent;
  const remoteJitter = sample.remoteJitterMs;
  const hasSenderNetworkPressure = sample.direction === "send" &&
    ((typeof remoteLoss === "number" && Number.isFinite(remoteLoss) && remoteLoss >= 5) ||
      (typeof remoteJitter === "number" && Number.isFinite(remoteJitter) && remoteJitter >= 35));
  const healthAdvice = sample.direction === "receive" || hasSenderNetworkPressure ? connectionHealth(sample) : undefined;
  const protocol = [sample.localProtocol, sample.remoteProtocol].filter(Boolean).join("/") || "未知";
  const route = sample.route === "TURN Relay"
    ? `中继 ${sample.relayProtocol?.toUpperCase() ?? "传输未知"} · 媒体 ${protocol}`
    : sample.route === "P2P" ? `直连 · ${protocol}` : "未知";
  const candidateTypes = `${isIceCandidateType(sample.localCandidateType) ? sample.localCandidateType : "不可用"} / ${isIceCandidateType(sample.remoteCandidateType) ? sample.remoteCandidateType : "不可用"}`;
  const report = [
    `RemoteAssist ${version} 连接诊断`,
    `生成时间：${generatedAt.toISOString()}`,
    `信令服务版本：${safeServiceVersion}`,
    `服务类别：${serviceProfile === undefined ? "未知" : serviceProfileLabel(serviceProfile)}`,
    "服务类别按配置地址推断，不代表已验证服务的部署位置或可达性。",
    ...(sanitizedFailureNotice ? [`本次连接结束提示：${sanitizedFailureNotice}`] : []),
    `采样方向：${sample.direction === "send" ? "发送端" : "接收端"}`,
    `传输路径：${route}`,
    `ICE 候选类型（本机 / 远端）：${candidateTypes}`,
    `编码格式：${sample.codec ?? "不可用"}`,
    `编码实现：${sample.encoderImplementation ?? "不可用"}`,
    `浏览器报告编码器能效：${sample.encoderPowerEfficient == null ? "不可用" : sample.encoderPowerEfficient ? "是" : "否"}`,
    `浏览器编码器观测变化：${sample.encoderObservationChanged == null ? "基线未建立" : sample.encoderObservationChanged ? "是" : "否"}`,
    `本会话编码器观测变化累计：${number(sample.encoderObservationChanges, "次", 0)}`,
    `解码实现：${sample.decoderImplementation ?? "不可用"}`,
    `浏览器报告解码器能效：${sample.decoderPowerEfficient == null ? "不可用" : sample.decoderPowerEfficient ? "是" : "否"}（不是硬件解码保证）`,
    `画质模式：${sample.qualityMode ?? "不可用"}`,
    `编码器限制：${sample.qualityLimitation ?? "不可用"}`,
    `视频尺寸：${sample.width && sample.height ? `${sample.width}×${sample.height}` : "不可用"}`,
    `当前编码/解码帧率：${number(sample.fps, "fps")}`,
    `当前码率：${number(sample.bitrateKbps, "kbps")}`,
    `浏览器编码器目标估计：${number(sample.encoderTargetKbps, "kbps", 0)}`,
    `浏览器编码器目标 / 活动上限：${number(sample.encoderTargetRatioPercent, "%")}`,
    `对端电脑发送目标上限：${number(sample.remoteTargetBitrateKbps, "kbps", 0)}`,
    `对端电脑已应用发送上限：${number(sample.remoteAppliedBitrateKbps, "kbps", 0)}`,
    `对端电脑配置帧率目标：${number(sample.remoteTargetFps, "fps", 0)}`,
    `对端电脑编码器目标：${number(sample.remoteEncoderTargetKbps, "kbps", 0)}`,
    `对端电脑编码器目标 / 活动上限：${number(sample.remoteEncoderTargetRatioPercent, "%")}`,
    `RTT：${number(sample.rttMs, "ms")}`,
    `连接发起至首帧呈现：${number(sample.connectToFirstPresentedFrameMs, "ms", 0)}`,
    `首帧检测方式：${sample.firstFrameTimingFallback ? "播放进度回退检测（耗时未测量）" : "WebView 首帧回调"}`,
    `丢包：${number(sample.packetLossPercent, "%")}`,
    `远端反馈丢包：${number(sample.remotePacketLossPercent, "%")}`,
    `对端报告视频抖动：${number(sample.remoteJitterMs, "ms")}`,
    `对端视频 RTP 平均发送排队：${number(sample.remoteSendQueueMs, "ms")}`,
    `对端收到的视频接收缓冲：${number(sample.remoteReceiveJitterBufferMs, "ms")}`,
    `对端收到的视频冻结增量：${number(sample.remoteReceiveFreezeDelta, "次", 0)}`,
    `对端收到的视频丢帧比例：${number(sample.remoteReceiveDroppedFramePercent, "%")}`,
    `抖动：${number(sample.jitterMs, "ms")}`,
    `发送排队：${number(sample.sendQueueMs, "ms")}`,
    `编码耗时：${number(sample.encodeMs, "ms")}`,
    `解码耗时：${number(sample.decodeMs, "ms")}`,
    `接收缓冲停留：${number(sample.jitterBufferMs, "ms")}`,
    `首选接收缓冲目标（浏览器提示）：${number(sample.jitterBufferTargetMs, "ms")}`,
    `间隔丢弃帧：${number(sample.framesDropped, "帧", 0)}`,
    `累计冻结次数：${number(sample.freezes, "次", 0)}`,
    `编码目标上限：${number(sample.targetFps, "fps", 0)} / ${number(sample.targetBitrateKbps, "kbps", 0)}`,
    `浏览器已应用发送上限：${number(sample.appliedBitrateKbps, "kbps", 0)}`,
    `本机自动码率压力：${adaptiveBitratePressureLabel(sample.adaptiveBitratePressure)}`,
    `对端自动码率压力：${adaptiveBitratePressureLabel(sample.remoteAdaptiveBitratePressure)}`,
    ...(healthAdvice ? [`连接健康级别：${healthAdvice.severity}`, `连接健康提示：${healthAdvice.title} · ${healthAdvice.detail}`] : []),
  ];
  if (sample.captureTiming) {
    report.push(`采集窗口样本：${sample.captureTiming.samples}`);
    report.push(`取帧响应 P50/P95/P99/最大：${number(sample.captureTiming.replyP50Ms, "ms")} / ${number(sample.captureTiming.replyP95Ms, "ms")} / ${number(sample.captureTiming.replyP99Ms, "ms")} / ${number(sample.captureTiming.replyMaxMs, "ms")}`);
    report.push(`绘制提交 P50/P95/P99/最大：${number(sample.captureTiming.renderSubmitP50Ms, "ms")} / ${number(sample.captureTiming.renderSubmitP95Ms, "ms")} / ${number(sample.captureTiming.renderSubmitP99Ms, "ms")} / ${number(sample.captureTiming.renderSubmitMaxMs, "ms")}`);
    const gpu = sample.captureTiming.gpuImageTiming;
    report.push(`GPU 图像更新 P50/P95/P99/最大：${number(gpu?.p50Ms, "ms")} / ${number(gpu?.p95Ms, "ms")} / ${number(gpu?.p99Ms, "ms")} / ${number(gpu?.maxMs, "ms")}`);
    const capture = sample.captureTiming.capture;
    if (capture) {
      if (capture.textureUploadPath) report.push("GPU 纹理上传路径：" + (capture.textureUploadPath === "nv12-yuv420" ? "NV12 亮度/色度平面 + Shader 转换" : capture.textureUploadPath === "bgra-direct" ? "BGRA 直接上传" : "RGBA 上传 + Shader 通道转换"));
      if (capture.textureUploadCalls != null && capture.textureUploadBytes != null) {
        const uploadMebibytes = capture.textureUploadBytes / (1024 * 1024);
        report.push("WebGL 纹理子上传：" + capture.textureUploadCalls + " 次 / " + number(uploadMebibytes, "MiB", 2));
      }
      report.push(`主机采集窗口：${number(capture.windowMs, "ms")} · 请求 ${capture.requests} · 像素帧 ${capture.pixelFrames} · 全帧 ${capture.fullFrames} · 增量 ${capture.deltaFrames} · 区域 ${capture.deltaRectangles} · 光标包 ${capture.cursorPackets} · 空响应 ${capture.emptyResponses} · 失败 ${capture.failedRequests}`);
      if(capture.frameResponseBytes!=null){
        const mebibytes=capture.frameResponseBytes/(1024*1024);
        report.push(`主机帧响应体（不含 IPC 开销）：${number(mebibytes, "MiB", 2)} / ${number(mebibytes*1000/capture.windowMs, "MiB/s", 2)}`);
      }
      if(capture.frameResponseBytes!=null&&capture.fullFrameEquivalentBytes!=null&&capture.fullFrameEquivalentBytes>0){
        const ratio=capture.frameResponseBytes/capture.fullFrameEquivalentBytes*100;
        report.push(`采集响应数据 / 全帧等价基准：${number(ratio, "%", 2)}`);
      }
      report.push(`主机采集帧率 / 全帧比例：${number(capture.pixelFps, "fps")} / ${number(capture.fullFramePercent, "%")}`);
    }
  }
  if (sample.presentation) {
    report.push(`WebView 呈现回调 FPS：${number(sample.presentation.fps, "fps")}`);
    if (sample.direction === "receive" && sample.remoteTargetFps != null) report.push(`WebView 呈现 FPS / 电脑发送目标：${number(sample.presentation.fps, "fps")} / ${number(sample.remoteTargetFps, "fps", 0)}`);
    report.push(`回调间隔 P50/P95/P99/最大：${number(sample.presentation.intervalP50Ms, "ms")} / ${number(sample.presentation.intervalP95Ms, "ms")} / ${number(sample.presentation.intervalP99Ms, "ms")} / ${number(sample.presentation.intervalMaxMs, "ms")}`);
    report.push(`呈现回调窗口帧数：${sample.presentation.presentedFrames}`);
  }
  report.push("浏览器报告 H.264 profile/level："+safeCodecProfileLevel(sample.codecProfileLevel));
  report.push("首帧呈现耗时从发起连接计至 WebView 首帧呈现回调，不代表首个动态画面；RTT 和呈现回调也不代表鼠标输入到物理屏幕的端到端延迟。");
  return report.join("\n");
}
