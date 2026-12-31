import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { RefObject, ReactNode, KeyboardEvent, PointerEvent } from "react";
import { MobileControls } from "./MobileControls";
import { filledVideoLayout } from "./mobileInput";
import type { MobileAction, TouchMode } from "./mobileInput";
import { remoteLayout, remoteScreenDisplayMode, type RemoteScreenDisplayMode } from "./ux";
import type { VideoTelemetry } from "./videoTelemetry";
import { isIceCandidateType } from "./connectionQuality";
import type { VideoPreference } from "./connectionQuality";
import { appendTrend, connectionHealth, trendSegments } from "./connectionHealth";
import type { TrendPoint } from "./connectionHealth";
import { RelativeMouseAccumulator, shouldForwardRemoteKey } from "./gameInput";
import { LatestFrame } from "./pointerMoveFrame.ts";
import type { QualityMode } from "./qualityMode";
import { readPreference, writePreference } from "./preferenceStore";
import { createDiagnosticReport } from "./diagnosticReport.ts";
import { adaptiveBitratePressureLabel } from "./adaptiveBitratePressure.ts";
import { disconnectAfterReleasingInput, FirstFramePlaybackRetryGate, firstFrameRecoveryActions } from "./firstFrameTimeoutRecovery.ts";
import type { ServiceProfile } from "./serviceProfile.ts";
import { createVideoReadiness, FIRST_FRAME_TIMEOUT_MESSAGE, requestVideoPlayback, requestVideoPlaybackWhenMetadata, watchForFirstVideoFrame } from "./videoReadiness.ts";
import type { VideoReadiness } from "./videoReadiness.ts";
import type { SharedDisplaySummary } from "./sharedDisplaySummary.ts";

export function QualityPreference({value,onChange}: {value:VideoPreference;onChange:(value:VideoPreference)=>void}) {
  const options=[{id:"auto",title:"自动平衡",detail:"随网络调整清晰度与帧率",icon:"grid"},{id:"text",title:"文字优先",detail:"适合代码、文档与表格",icon:"monitor"},{id:"motion",title:"流畅优先",detail:"适合滚动、演示与动态画面",icon:"arrow"}] as const;
  return <fieldset className="quality-options"><legend>画质偏好</legend><div>{options.map(option=><label key={option.id} className={value===option.id?"selected":""}><input type="radio" name="quality-preference" value={option.id} checked={value===option.id} onChange={()=>onChange(option.id)}/><span className="quality-symbol"><Icon name={option.icon}/></span><span><strong>{option.title}</strong><small>{option.detail}</small></span><span className="quality-check" aria-hidden="true">{value===option.id&&<Icon name="check"/>}</span></label>)}</div><p>网络不足时仍会自动降级。偏好不会改变共享与控制权限。</p></fieldset>;
}

function routeDescription(sample: VideoTelemetry): string {
  const protocolLabel = (value: string) => value.toUpperCase();
  const mediaProtocols = [...new Set([sample.localProtocol, sample.remoteProtocol].filter((value): value is "udp" | "tcp" => !!value))];
  const media = mediaProtocols.length ? `媒体 ${mediaProtocols.map(protocolLabel).join("/")}` : "媒体协议未知";
  if (sample.route === "TURN Relay") return `中继连接 · TURN ${sample.relayProtocol ? protocolLabel(sample.relayProtocol) : "传输未知"} · ${media}`;
  if (sample.route === "P2P") return `设备直连 · ${mediaProtocols.length ? mediaProtocols.map(protocolLabel).join("/") : "协议未知"}`;
  return "检测路径";
}

function captureTimingValue(p50?: number, p95?: number, p99?: number, max?: number): string {
  const values = [p50, p95, p99, max].map(value => value == null ? "—" : value.toFixed(1));
  return `${values.join(" / ")} ms`;
}

export function ConnectionDiagnostics({sample,version="未知",serviceProfile,serviceVersion,failureNotice,onManualPlaybackRetry,manualPlaybackRetryAvailable=false,manualPlaybackRetryPending=false}: {sample:VideoTelemetry|null;version?:string;serviceProfile?:ServiceProfile;serviceVersion?:string|null;failureNotice?:string;onManualPlaybackRetry?:()=>void;manualPlaybackRetryAvailable?:boolean;manualPlaybackRetryPending?:boolean}) {
  const [history,setHistory]=useState<TrendPoint[]>([]);
  const [updated,setUpdated]=useState(0);
  const [copyState,setCopyState]=useState<"idle"|"copied"|"unavailable">("idle");
  const [fallbackReport,setFallbackReport]=useState<string|null>(null);
  const copyFeedbackTimer=useRef<ReturnType<typeof window.setTimeout>|undefined>(undefined);
  const copyAttempt=useRef(0);
  const fallbackReportId=useId();
  useEffect(()=>{if(!sample){setHistory([]);setUpdated(0);return;}const at=Date.now();setHistory(previous=>appendTrend(previous,sample,at));setUpdated(at);},[sample]);
  useEffect(()=>()=>{window.clearTimeout(copyFeedbackTimer.current);copyAttempt.current++;},[]);
  if(!sample)return null;
  const localCandidateType = isIceCandidateType(sample.localCandidateType) ? sample.localCandidateType : "不可用";
  const remoteCandidateType = isIceCandidateType(sample.remoteCandidateType) ? sample.remoteCandidateType : "不可用";
  const copyReport=async()=>{
    const attempt=++copyAttempt.current;
    window.clearTimeout(copyFeedbackTimer.current);
    copyFeedbackTimer.current=undefined;
    let report:string|null=null;
    try{report=createDiagnosticReport(sample,version,undefined,serviceProfile,serviceVersion,failureNotice);await navigator.clipboard.writeText(report);if(copyAttempt.current!==attempt)return;setFallbackReport(null);setCopyState("copied");}
    catch{if(copyAttempt.current!==attempt)return;if(report!==null)setFallbackReport(report);setCopyState("unavailable");}
    copyFeedbackTimer.current=window.setTimeout(()=>{copyFeedbackTimer.current=undefined;setCopyState("idle");},1800);
  };
  const advice=connectionHealth(sample);
  const metric=(value:number|undefined,unit:string,decimals=0)=>value==null?"暂不可用":`${Number(value.toFixed(decimals))} ${unit}`;
  const limits:Record<string,string>={none:"未报告限制",cpu:"编码处理压力",bandwidth:"带宽压力",other:"其他限制"};
  return <section className="diagnostics-card"><div className={`health-summary ${advice.severity}`}><span className="health-icon"><Icon name="shield"/></span><div><strong>{advice.title}</strong><p>{advice.detail}</p></div><span className="health-route">{routeDescription(sample)}</span></div><div className="diagnostic-export"><button type="button" className="secondary-action" onClick={()=>void copyReport()}><Icon name="copy"/>{copyState==="copied"?"诊断已复制":copyState==="unavailable"?"剪贴板不可用":"复制诊断摘要"}</button>{sample.direction==="receive"&&onManualPlaybackRetry&&manualPlaybackRetryAvailable&&<button type="button" className="secondary-action" disabled={manualPlaybackRetryPending} onClick={onManualPlaybackRetry}><Icon name="play"/>{manualPlaybackRetryPending?"等待新画面…":"手动请求新画面"}</button>}<small>摘要包含客户端与信令服务版本及性能汇总，不含服务地址、账号、设备标识、Token、画面或输入内容。</small>{fallbackReport!==null&&<div className="diagnostic-copy-fallback"><p role="alert" aria-live="assertive">无法自动复制，请手动选择并复制以下诊断摘要。</p><label htmlFor={fallbackReportId}>诊断摘要（只读）</label><textarea id={fallbackReportId} readOnly rows={8} value={fallbackReport} onFocus={event=>event.currentTarget.select()}/><button type="button" className="secondary-action" onClick={()=>void copyReport()}>再次复制诊断摘要</button></div>}</div>
    <details className="connection-diagnostics"><summary><span>连接与画质详情</span><small>{sample.width&&sample.height?`${sample.width} × ${sample.height}`:"等待画面"}{updated?` · ${new Date(updated).toLocaleTimeString("zh-CN")} 采样`:""}</small></summary>
    <div className="trend-grid">{(["rttMs","bitrateKbps"] as const).map(field=><figure key={field}><figcaption><span>{field==="rttMs"?"网络往返趋势":"视频码率趋势"}</span><strong>{metric(field==="rttMs"?sample.rttMs==null?undefined:Math.round(sample.rttMs):sample.bitrateKbps,field==="rttMs"?"ms":"kbps")}</strong></figcaption><svg viewBox="0 0 100 40" preserveAspectRatio="none" role="img" aria-label={`${field==="rttMs"?"网络往返":"视频码率"}最近 ${history.length} 个采样，缺测不连线`}><path d="M0 36H100M0 20H100" className="trend-guide"/>{trendSegments(history,field).map((points,index)=><polyline key={index} points={points} className="trend-line"/>)}</svg><small>最近最多 30 个采样 · 自适应纵轴</small></figure>)}</div>
    <p>最近采样间隔的统计，仅保留在本机内存。编解码耗时为单帧平均值，不等于端到端操作延迟。</p><dl>
    <div><dt>编码格式</dt><dd>{sample.codec??"协商中"}</dd></div>
    {sample.codecProfileLevel&&<div><dt>浏览器报告 H.264 profile/level</dt><dd>{sample.codecProfileLevel}</dd></div>}
    {sample.direction==="send"&&<><div><dt>浏览器报告编码器</dt><dd>{sample.encoderImplementation??"暂不可用"}</dd></div><div><dt>浏览器报告编码器能效</dt><dd>{sample.encoderPowerEfficient==null?"暂不可用":sample.encoderPowerEfficient?"高能效报告（不等同硬件验收）":"未报告高能效（不等同软件编码结论）"}</dd></div></>}
    {sample.direction==="receive"&&<div><dt>浏览器报告解码器</dt><dd>{sample.decoderImplementation??"暂不可用"}</dd></div>}
    <div><dt>ICE 候选类型（本机 / 远端）</dt><dd>{localCandidateType} / {remoteCandidateType}</dd></div>
    <div><dt>实际分辨率</dt><dd>{sample.width&&sample.height?`${sample.width} × ${sample.height}`:"待测量"}</dd></div>
    <div><dt>{sample.direction==="send"?"编码帧率":"解码帧率"}</dt><dd>{metric(sample.fps,"fps")}</dd></div>
    <div><dt>{sample.direction==="send"?"视频发送码率":"视频接收码率"}</dt><dd>{metric(sample.bitrateKbps,"kbps")}</dd></div>
    {sample.direction==="send"&&<><div><dt>活动发送目标上限</dt><dd>{metric(sample.targetBitrateKbps,"kbps")}</dd></div><div><dt>浏览器编码器目标估计</dt><dd>{metric(sample.encoderTargetKbps,"kbps")}</dd></div><div><dt>编码器目标 / 活动上限</dt><dd>{metric(sample.encoderTargetRatioPercent,"%",1)}</dd></div><div><dt>自动码率压力</dt><dd>{adaptiveBitratePressureLabel(sample.adaptiveBitratePressure)}</dd></div></>}
    {sample.direction==="receive"&&(sample.remoteTargetFps!=null||sample.remoteAdaptiveBitratePressure!=null)&&<><div><dt>电脑端配置帧率目标</dt><dd>{metric(sample.remoteTargetFps,"fps")}</dd></div><div><dt>电脑端自动码率压力</dt><dd>{adaptiveBitratePressureLabel(sample.remoteAdaptiveBitratePressure)}</dd></div></>}
    {sample.direction==="receive"&&sample.remoteTargetBitrateKbps!=null&&<><div><dt>电脑端活动发送目标上限</dt><dd>{metric(sample.remoteTargetBitrateKbps,"kbps")}</dd></div><div><dt>电脑端浏览器编码器目标</dt><dd>{metric(sample.remoteEncoderTargetKbps,"kbps")}</dd></div><div><dt>电脑端编码目标 / 活动上限</dt><dd>{metric(sample.remoteEncoderTargetRatioPercent,"%",1)}</dd></div></>}
    <div><dt>网络往返时间</dt><dd>{metric(sample.rttMs==null?undefined:Math.round(sample.rttMs),"ms")}</dd></div>
    <div><dt>连接发起至首帧呈现</dt><dd>{sample.firstFrameTimingFallback ? "已呈现（回退检测，耗时未测量）" : metric(sample.connectToFirstPresentedFrameMs,"ms")}</dd></div>
    {sample.direction==="send"?<><div><dt>平均编码耗时</dt><dd>{metric(sample.encodeMs,"ms")}</dd></div><div><dt>平均发送排队</dt><dd>{metric(sample.sendQueueMs,"ms")}</dd></div><div><dt>编码器限制</dt><dd>{sample.qualityLimitation?limits[sample.qualityLimitation]??"未知":"暂不可用"}</dd></div></>:<>
      <div><dt>间隔丢包率</dt><dd>{metric(sample.packetLossPercent,"%")}</dd></div>
      <div><dt>网络抖动</dt><dd>{metric(sample.jitterMs==null?undefined:Math.round(sample.jitterMs*10)/10,"ms")}</dd></div>
      <div><dt>平均解码耗时</dt><dd>{metric(sample.decodeMs,"ms")}</dd></div>
      <div><dt>平均缓冲停留</dt><dd>{metric(sample.jitterBufferMs,"ms")}</dd></div>
      {sample.remoteReceiveJitterBufferMs!=null&&<div><dt>主机回显的接收缓冲压力</dt><dd>{metric(sample.remoteReceiveJitterBufferMs,"ms")}</dd></div>}
      {sample.remoteReceiveFreezeDelta!=null&&<div><dt>主机回显的冻结增量</dt><dd>{metric(sample.remoteReceiveFreezeDelta,"次")}</dd></div>}
      {sample.remoteReceiveDroppedFramePercent!=null&&<div><dt>主机回显的丢帧比例</dt><dd>{metric(sample.remoteReceiveDroppedFramePercent,"%",1)}</dd></div>}
      <div><dt>间隔丢弃帧数</dt><dd>{metric(sample.framesDropped,"帧")}</dd></div>
      <div><dt>累计画面冻结</dt><dd>{metric(sample.freezes,"次")}</dd></div>
    </>}
    {sample.direction==="receive"&&sample.presentation&&<><div><dt>视频帧呈现回调帧率</dt><dd>{metric(sample.presentation.fps,"fps",1)}</dd></div><div><dt>呈现回调间隔 P50/P95/P99/最大</dt><dd>{`${sample.presentation.intervalP50Ms.toFixed(1)} / ${sample.presentation.intervalP95Ms.toFixed(1)} / ${sample.presentation.intervalP99Ms?.toFixed(1)??"—"} / ${sample.presentation.intervalMaxMs?.toFixed(1)??"—"} ms`}</dd></div><div><dt>窗口内呈现帧</dt><dd>{metric(sample.presentation.presentedFrames,"帧")}</dd></div></>}
    {sample.captureTiming&&<><div><dt>电脑取帧响应 P50/P95/P99/最大</dt><dd>{captureTimingValue(sample.captureTiming.replyP50Ms,sample.captureTiming.replyP95Ms,sample.captureTiming.replyP99Ms,sample.captureTiming.replyMaxMs)}</dd></div><div><dt>绘制命令提交 P50/P95/P99/最大</dt><dd>{captureTimingValue(sample.captureTiming.renderSubmitP50Ms,sample.captureTiming.renderSubmitP95Ms,sample.captureTiming.renderSubmitP99Ms,sample.captureTiming.renderSubmitMaxMs)}</dd></div><div><dt>GPU 图像更新 P50/P95/P99/最大</dt><dd>{captureTimingValue(sample.captureTiming.gpuImageTiming?.p50Ms,sample.captureTiming.gpuImageTiming?.p95Ms,sample.captureTiming.gpuImageTiming?.p99Ms,sample.captureTiming.gpuImageTiming?.maxMs)}</dd></div></>}
    {sample.captureTiming?.capture&&<><div><dt>窗口实际取帧 FPS</dt><dd>{metric(sample.captureTiming.capture.pixelFps,"fps",1)}</dd></div><div><dt>全帧 / 增量 / 光标 / 空响应</dt><dd>{`${sample.captureTiming.capture.fullFrames} / ${sample.captureTiming.capture.deltaFrames} / ${sample.captureTiming.capture.cursorPackets} / ${sample.captureTiming.capture.emptyResponses}`}</dd></div><div><dt>增量区域 / 失败请求</dt><dd>{`${sample.captureTiming.capture.deltaRectangles} / ${sample.captureTiming.capture.failedRequests}`}</dd></div></>}
  </dl><p>静止桌面可能几乎不产生新帧，低 fps 或低码率不一定代表连接故障。首帧呈现耗时不要求画面内容发生变化，也不等于输入到屏幕的端到端延迟。取帧响应包含电脑端等待、复制与 IPC；绘制提交包含解析和 GPU 命令提交，均不等于实际显示或操作延迟。</p></details></section>;
}

export type IconName = "monitor" | "devices" | "shield" | "history" | "arrow" | "settings" | "grid" | "copy" | "expand" | "shrink" | "pause" | "play" | "stop" | "check" | "sun" | "moon" | "info" | "alert" | "search";
export function Icon({ name }: { name: IconName }) {
  const paths: Record<IconName, ReactNode> = {
    monitor: <><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8M12 17v4" /></>,
    devices: <><rect x="3" y="3" width="13" height="15" rx="2" /><path d="M8 21h11a2 2 0 0 0 2-2V8M7 15h5" /></>,
    shield: <><path d="m12 3 8 3v5c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6Z" /><path d="m8.5 12 2.2 2.2 4.8-5" /></>,
    history: <><path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v5h5M12 7v5l3 2" /></>,
    arrow: <path d="M5 12h14m-6-6 6 6-6 6" />,
    settings: <><path d="m12 3 2 3 4-.2.5 4L21 12l-2.5 2.2-.5 4-4-.2-2 3-2-3-4 .2-.5-4L3 12l2.5-2.2.5-4 4 .2Z" /><circle cx="12" cy="12" r="3" /></>,
    grid: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>,
    copy: <><rect x="8" y="8" width="12" height="13" rx="2" /><path d="M16 8V4a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h4" /></>,
    expand: <path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5" />,
    shrink: <path d="M3 8h5V3m13 5h-5V3M3 16h5v5m13-5h-5v5" />,
    pause: <><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></>,
    play: <path d="m8 5 12 7-12 7Z" />,
    stop: <rect x="5" y="5" width="14" height="14" rx="2" />,
    check: <path d="m5 12 4 4L19 6" />,
    sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1" /></>,
    moon: <path d="M20 15a9 9 0 0 1-11-11 9 9 0 1 0 11 11Z" />,
    info: <><circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v1"/></>,
    alert: <><path d="M10.3 4.4 2.8 17.5A2 2 0 0 0 4.5 20h15a2 2 0 0 0 1.7-2.5L13.7 4.4a2 2 0 0 0-3.4 0Z"/><path d="M12 9v5m0 3v.1"/></>,
    search: <><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></>
  };
  return <svg className="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

export function BrandMark() {
  return <svg className="brand-mark" viewBox="0 0 40 40" fill="none" aria-hidden="true"><rect x="3.5" y="5.5" width="25" height="20" rx="5" fill="currentColor" fillOpacity=".08" stroke="currentColor" strokeWidth="2.5" /><path d="M10 32.5h12M16 25.5v7" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" /><circle cx="30.5" cy="29.5" r="6" fill="#7566e8" stroke="white" strokeWidth="2" /><path d="M27 9.5h3.5a5 5 0 0 1 5 5v6" stroke="#7566e8" strokeWidth="2.5" strokeLinecap="round" /></svg>;
}

export function ConnectionIllustration() {
  return <div className="connection-art" aria-hidden="true">
    <div className="connection-art-orbit"/>
    <div className="illustrated-desktop"><div className="illustrated-toolbar"><span className="illustrated-dots"><i/><i/><i/></span><span>你的工作空间</span><Icon name="shield"/></div><div className="illustrated-content"><div className="illustrated-sidebar"><i/><i/><i/><i/></div><div className="illustrated-workspace"><div className="illustrated-heading"/><div className="illustrated-cards"><span><Icon name="monitor"/></span><span><Icon name="devices"/></span></div><div className="illustrated-lines"><i/><i/><i/></div></div></div></div>
    <span className="illustrated-connector"><Icon name="arrow"/></span>
    <div className="illustrated-endpoint"><span><Icon name="devices"/></span><div><strong>远方的设备</strong><small>一次邀请，让距离更近</small></div><Icon name="shield"/></div>
  </div>;
}

export function ButtonSpinner() { return <span className="button-spinner" aria-hidden="true"/>; }

export function ConfirmDialog({ title, description, confirmLabel, onConfirm, onCancel }: { title: string; description: string; confirmLabel: string; onConfirm: () => void; onCancel: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const dialog=ref.current;
    const trigger=document.activeElement instanceof HTMLElement?document.activeElement:null;
    dialog?.showModal();
    return () => { dialog?.close(); queueMicrotask(()=>{if(trigger?.isConnected&&(!document.activeElement||document.activeElement===document.body||dialog?.contains(document.activeElement)))trigger.focus();}); };
  }, []);
  return <dialog ref={ref} className="confirm-dialog" aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`} onCancel={onCancel}>
    <span className="dialog-symbol"><Icon name="shield" /></span><h2 id={`${id}-title`}>{title}</h2><p id={`${id}-description`}>{description}</p>
    <div className="dialog-actions"><button autoFocus className="secondary-action" onClick={onCancel}>取消</button><button className="danger-action" onClick={onConfirm}>{confirmLabel}</button></div>
  </dialog>;
}

export function StatusMessage({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return <div className={`${error ? "error-box" : "info-box"} status-message`} role={error ? "alert" : "status"}><Icon name={error ? "alert" : "info"}/><div>{children}</div></div>;
}

const screenTools = [
  {id:"picture",label:"画面",icon:"monitor"},
  {id:"input",label:"操控",icon:"devices"},
  {id:"link",label:"连接",icon:"history"},
] as const;
type ScreenTool = (typeof screenTools)[number]["id"];

export function RemoteScreen({ videoRef, connected, sessionKey, status, onFrameReady, onRetryPlayback, onPointer, onKey, onWheel, onRelease, onDisconnect, onExitFullscreen, onMobileAction, textSupported, gameInputSupported = false, onGameMouse = () => false, autoFullscreen = true, deviceName = "远程电脑", telemetry = null, latency = null, qualityMode = "auto", onQualityModeChange, displaySwitching = false, sharedDisplay = null }: {
  onMobileAction: (action: MobileAction) => boolean; textSupported: boolean; autoFullscreen?: boolean; deviceName?: string;
  onExitFullscreen?: () => void;
  gameInputSupported?: boolean; onGameMouse?: (action:{type:"mouse_relative"|"mouse_down"|"mouse_up";payload:Record<string,unknown>})=>boolean;
  videoRef: RefObject<HTMLVideoElement | null>; connected: boolean; sessionKey?: string; status: string; onFrameReady?: (sessionKey: string) => void; onRetryPlayback?: () => void; telemetry?: VideoTelemetry | null; latency?: number | null;
  qualityMode?: QualityMode; onQualityModeChange?: (mode:QualityMode)=>void; displaySwitching?: boolean; sharedDisplay?: SharedDisplaySummary|null;
  onPointer: (type: "mouse_move" | "mouse_down" | "mouse_up", ev: PointerEvent<HTMLVideoElement>) => void;
  onKey: (type: "key_down" | "key_up", ev: KeyboardEvent<HTMLVideoElement>) => void;
  onWheel: (ev: WheelEvent) => void; onRelease: () => void; onDisconnect: () => void;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const toolToggle = useRef<HTMLButtonElement>(null);
  const toolContent = useRef<HTMLDivElement>(null);
  const nativeFullscreen = useRef(false);
  const explicitFullscreenExit = useRef(false);
  const autoOpened = useRef(false);
  const compactTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [source, setSource] = useState({ width: 0, height: 0 });
  const [frameReadiness,setFrameReadiness]=useState<{sessionKey?:string;connected:boolean;state:VideoReadiness}>({connected:false,state:"idle"});
  const [playbackRetryError,setPlaybackRetryError]=useState(false);
  const [playbackRetryPending,setPlaybackRetryPending]=useState(false);
  const [mode, setMode] = useState<RemoteScreenDisplayMode>(() => remoteScreenDisplayMode(readPreference("remoteassist.screenDisplayMode")));
  const [fullscreen, setFullscreen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [tool, setTool] = useState<ScreenTool>("picture");
  const [gamePointerLocked,setGamePointerLocked]=useState(false);
  const [gameMouseNotice,setGameMouseNotice]=useState("");
  const [gameSensitivity,setGameSensitivity]=useState(()=>{const v=Number(readPreference("remoteassist.gameSensitivity"));return Number.isFinite(v)&&v>=.25&&v<=4?v:1;});
  const gameMouse = useRef(new RelativeMouseAccumulator());
  const pointerMoves=useRef<LatestFrame<{clientX:number;clientY:number;button:number;sessionKey?:string}>|null>(null);
  const readinessRef=useRef<ReturnType<typeof createVideoReadiness>|null>(null);
  const stopFrameWatcherRef=useRef<(() => void)|undefined>(undefined);
  const initialPlaybackProbeRef=useRef<(() => void)|undefined>(undefined);
  const playbackRetryGateRef=useRef<FirstFramePlaybackRetryGate|null>(null);
  if(!playbackRetryGateRef.current)playbackRetryGateRef.current=new FirstFramePlaybackRetryGate();
  const [touchMode,setTouchMode]=useState<TouchMode>("direct");
  const [compact,setCompact]=useState(false),[autoCompact,setAutoCompact]=useState(true);
  const [inputEnabled, setInputEnabled] = useState(false);
  const [manualPaused, setManualPaused] = useState(false);
  const [backgroundPaused, setBackgroundPaused] = useState(false);
  const helpId = useId();
  const onFrameReadyRef=useRef(onFrameReady);onFrameReadyRef.current=onFrameReady;
  const releaseRef = useRef(onRelease); releaseRef.current = ()=>{pointerMoves.current?.discard();gameMouse.current.reset();onRelease();};
  const wheelRef = useRef(onWheel); wheelRef.current = onWheel;
  const currentReadiness=frameReadiness.connected&&frameReadiness.sessionKey===sessionKey;
  const frameReady=currentReadiness&&frameReadiness.state==="ready";
  const firstFrameTimedOut=currentReadiness&&frameReadiness.state==="timed-out";
  const hasVideo = connected && frameReady && source.width > 0 && source.height > 0;
  const firstFrameActions=firstFrameRecoveryActions(connected,hasVideo,firstFrameTimedOut,playbackRetryError);
  const controlEnabled=inputEnabled&&hasVideo;
  const inputActive=controlEnabled&&!toolsOpen&&!displaySwitching;
  const inputRef = useRef(false); inputRef.current = inputActive;
  const pointerHandler=useRef(onPointer); pointerHandler.current=onPointer;
  const pointerSessionKey=useRef(sessionKey); pointerSessionKey.current=sessionKey;
  if(!pointerMoves.current)pointerMoves.current=new LatestFrame(({clientX,clientY,button,sessionKey:queuedSessionKey})=>{
    if(inputRef.current&&pointerSessionKey.current===queuedSessionKey)pointerHandler.current("mouse_move",{clientX,clientY,button,preventDefault() {}} as PointerEvent<HTMLVideoElement>);
  });
  useLayoutEffect(()=>{pointerMoves.current?.discard();},[sessionKey,inputActive]);
  useEffect(()=>()=>pointerMoves.current?.discard(),[]);
  const live = useRef({connected,manualPaused,source,frameReady}); live.current={connected,manualPaused,source,frameReady};
  const immersive = fullscreen || expanded;
  useEffect(()=>{gameMouse.current.reset();},[gameSensitivity,inputEnabled,gamePointerLocked,connected,toolsOpen]);
  useEffect(()=>{
    clearTimeout(compactTimer.current);setCompact(false);
    if(autoCompact&&immersive&&connected&&!toolsOpen)compactTimer.current=setTimeout(()=>{
      const bar=surface.current?.querySelector<HTMLElement>(".screen-floating-bar");
      if(!bar?.matches(":hover")&&!bar?.contains(document.activeElement))setCompact(true);
    },1400);
    return()=>clearTimeout(compactTimer.current);
  },[autoCompact,immersive,connected,toolsOpen]);
  function scheduleCompact(){
    clearTimeout(compactTimer.current);
    if(autoCompact&&immersive&&connected&&!toolsOpen)compactTimer.current=setTimeout(()=>{
      const bar=surface.current?.querySelector<HTMLElement>(".screen-floating-bar");
      if(!bar?.matches(":hover")&&!bar?.contains(document.activeElement))setCompact(true);
    },1400);
  }
  function revealBar(){setCompact(false);scheduleCompact();}

  useLayoutEffect(()=>{
    setPlaybackRetryError(false);
    setPlaybackRetryPending(false);
    playbackRetryGateRef.current?.cancel();
    if(!connected){
      readinessRef.current=null;
      stopFrameWatcherRef.current?.();
      stopFrameWatcherRef.current=undefined;
      setFrameReadiness({sessionKey,connected:false,state:"idle"});
      return;
    }
    let active=true;
    const readiness=createVideoReadiness(state=>{
      if(!active)return;
      setFrameReadiness({sessionKey,connected:true,state});
      if(state==="ready"||state==="timed-out"){
        playbackRetryGateRef.current?.cancel();
        setPlaybackRetryPending(false);
      }
      if(state==="ready"&&sessionKey){
        setPlaybackRetryError(false);
        onFrameReadyRef.current?.(sessionKey);
      }
    });
    readinessRef.current=readiness;
    const current=readiness.start();
    const video=videoRef.current;
    stopFrameWatcherRef.current=video?watchForFirstVideoFrame(video,()=>readiness.markReady(current)):undefined;
    const requestedSessionKey=sessionKey;
    const stopPlaybackRequest=video?requestVideoPlaybackWhenMetadata(video,played=>{
      if(!played&&active&&readinessRef.current===readiness&&readiness.getState()!=="ready"&&
        connected&&sessionKey===requestedSessionKey){
        setPlaybackRetryError(true);
      }
    }):undefined;
    initialPlaybackProbeRef.current=stopPlaybackRequest;
    return()=>{
      active=false;
      playbackRetryGateRef.current?.cancel();
      stopPlaybackRequest?.();
      if(initialPlaybackProbeRef.current===stopPlaybackRequest)initialPlaybackProbeRef.current=undefined;
      readiness.stop();
      if(readinessRef.current===readiness)readinessRef.current=null;
      stopFrameWatcherRef.current?.();
      stopFrameWatcherRef.current=undefined;
    };
  },[connected,sessionKey,videoRef]);

  function retryVideoPlayback(){
    const video=videoRef.current;
    const readiness=readinessRef.current;
    if(!connected||(!firstFrameTimedOut&&!playbackRetryError)||!video||!readiness)return;
    const gate=playbackRetryGateRef.current;
    const attempt=gate?.begin();
    if(!gate||attempt===undefined)return;
    setPlaybackRetryPending(true);
    onRetryPlayback?.();
    initialPlaybackProbeRef.current?.();
    initialPlaybackProbeRef.current=undefined;
    setPlaybackRetryError(false);
    stopFrameWatcherRef.current?.();
    const current=readiness.start();
    stopFrameWatcherRef.current=watchForFirstVideoFrame(video,()=>readiness.markReady(current));
    const requestedSessionKey=sessionKey;
    void requestVideoPlayback(video).then(played=>{
      if(!played&&readinessRef.current===readiness&&readiness.isCurrent(current)&&readiness.getState()!=="ready"&&
        connected&&sessionKey===requestedSessionKey){
        setPlaybackRetryError(true);
        if(gate.complete(attempt))setPlaybackRetryPending(false);
      }
    });
  }

  useEffect(()=>{if(toolContent.current)toolContent.current.scrollTop=0;},[tool,toolsOpen]);

  useEffect(() => {
    const video=videoRef.current;
    const wheel=(event:WheelEvent)=>{if(inputRef.current){event.preventDefault();pointerMoves.current?.flush();wheelRef.current(event);}};
    video?.addEventListener("wheel",wheel,{passive:false});
    return()=>video?.removeEventListener("wheel",wheel);
  },[videoRef]);
  useEffect(() => {
    const element=viewport.current;if(!element)return;
    const observer=new ResizeObserver(([entry])=>{
      releaseRef.current();
      setSize(previous=>previous.width===entry.contentRect.width&&previous.height===entry.contentRect.height?previous:{width:entry.contentRect.width,height:entry.contentRect.height});
    });
    observer.observe(element);return()=>observer.disconnect();
  },[]);
  useEffect(()=>{
    let wasLocked=false;
    const change=()=>{
      const locked=document.pointerLockElement===videoRef.current;
      gameMouse.current.reset();
      setGamePointerLocked(locked);
      if(wasLocked&&!locked)releaseRef.current();
      wasLocked=locked;
    };
    const blur=()=>{if(document.pointerLockElement===videoRef.current)document.exitPointerLock();};
    document.addEventListener("pointerlockchange",change);
    window.addEventListener("blur",blur);
    return()=>{document.removeEventListener("pointerlockchange",change);window.removeEventListener("blur",blur);if(document.pointerLockElement===videoRef.current)document.exitPointerLock();};
  },[videoRef]);
  useEffect(() => {
    const video=videoRef.current;if(!video)return;
    const update=()=>{const next={width:video.videoWidth,height:video.videoHeight};setSource(previous=>{
      if(previous.width===next.width&&previous.height===next.height)return previous;
      releaseRef.current();return next;
    });};
    video.addEventListener("resize",update);video.addEventListener("loadedmetadata",update);update();
    return()=>{video.removeEventListener("resize",update);video.removeEventListener("loadedmetadata",update);};
  },[videoRef]);
  useEffect(() => {
    const change=()=>{
      const next=document.fullscreenElement===surface.current;
      if(nativeFullscreen.current===next)return;
      nativeFullscreen.current=next;
      setFullscreen(next);
      releaseRef.current();
      if(!next){
        setExpanded(false);
        if(!explicitFullscreenExit.current&&live.current.connected){
          setInputEnabled(false);setManualPaused(true);setTool("input");setToolsOpen(true);
        }
        explicitFullscreenExit.current=false;
      }
    };
    document.addEventListener("fullscreenchange",change);return()=>document.removeEventListener("fullscreenchange",change);
  },[]);
  useEffect(() => {
    if(!connected){
      autoOpened.current=false;setSource({width:0,height:0});setInputEnabled(false);setManualPaused(false);setBackgroundPaused(false);setExpanded(false);setToolsOpen(false);
      if(document.pointerLockElement===videoRef.current)document.exitPointerLock();
      if(document.fullscreenElement===surface.current)void document.exitFullscreen().catch(()=>{});
      return;
    }
    if(hasVideo&&autoFullscreen&&!autoOpened.current){autoOpened.current=true;setExpanded(true);setToolsOpen(false);videoRef.current?.focus({preventScroll:true});}
    if(hasVideo&&!manualPaused&&!backgroundPaused&&!document.hidden)setInputEnabled(true);
    if(!hasVideo)setInputEnabled(false);
  },[connected,hasVideo,autoFullscreen,manualPaused,backgroundPaused]);
  useEffect(() => {
    const suspend=()=>{releaseRef.current();setInputEnabled(false);setBackgroundPaused(true);};
    const resume=()=>{
      if(document.hidden)return;
      setBackgroundPaused(false);
      const current=live.current;
      if(current.connected&&current.frameReady&&current.source.width>0&&current.source.height>0&&!current.manualPaused)setInputEnabled(true);
    };
    const visibility=()=>document.hidden?suspend():resume();
    const geometry=()=>releaseRef.current();
    window.addEventListener("blur",suspend);window.addEventListener("focus",resume);document.addEventListener("visibilitychange",visibility);window.addEventListener("orientationchange",geometry);
    return()=>{window.removeEventListener("blur",suspend);window.removeEventListener("focus",resume);document.removeEventListener("visibilitychange",visibility);window.removeEventListener("orientationchange",geometry);};
  },[]);
  function suspendInput(){releaseRef.current();if(document.pointerLockElement===videoRef.current)document.exitPointerLock();setManualPaused(true);setInputEnabled(false);}
  function toggleInput(){if(inputEnabled){suspendInput();return;}onRelease();setManualPaused(false);setBackgroundPaused(false);setInputEnabled(hasVideo);setToolsOpen(false);videoRef.current?.focus({preventScroll:true});}
  function toggleTools(){releaseRef.current();if(document.pointerLockElement===videoRef.current)document.exitPointerLock();setToolsOpen(open=>!open);}
  async function toggleGamePointer(){
    const video=videoRef.current as (HTMLVideoElement & {requestPointerLock: (options?:{unadjustedMovement?:boolean})=>Promise<void>|void}) | null;
    if(!video||!gameInputSupported||!hasVideo||!inputEnabled)return;
    if(document.pointerLockElement===video){document.exitPointerLock();return;}
    releaseRef.current();setToolsOpen(false);video.focus({preventScroll:true});setGameMouseNotice("");
    try { await video.requestPointerLock({unadjustedMovement:true}); }
    catch {
      try { await video.requestPointerLock();setGameMouseNotice("浏览器未提供未加速移动，已使用标准指针锁定模式。"); }
      catch { setGameMouseNotice("无法捕获游戏鼠标，请点“启动游戏鼠标”再试。"); }
    }
  }
  async function exitFullscreen(){
    onRelease();setExpanded(false);
    onExitFullscreen?.();
    if(document.pointerLockElement===videoRef.current)document.exitPointerLock();
    if(document.fullscreenElement===surface.current){
      explicitFullscreenExit.current=true;
      await document.exitFullscreen().catch(()=>{explicitFullscreenExit.current=false;});
    }
  }
  async function enterFullscreen(){onRelease();setExpanded(true);setToolsOpen(false);try{await surface.current?.requestFullscreen();}catch{/* The fixed application surface fills WebViews without native fullscreen. */}}
  useEffect(()=>{
    const escape=(event:globalThis.KeyboardEvent)=>{if(event.key!=="Escape"||!live.current.connected)return;if(document.pointerLockElement===videoRef.current){event.preventDefault();event.stopPropagation();document.exitPointerLock();return;}event.preventDefault();event.stopPropagation();releaseRef.current();setInputEnabled(false);setManualPaused(true);setExpanded(false);setTool("input");setToolsOpen(true);toolToggle.current?.focus({preventScroll:true});onExitFullscreen?.();if(document.fullscreenElement===surface.current)void document.exitFullscreen().catch(()=>{});};
    document.addEventListener("keydown",escape,true);return()=>document.removeEventListener("keydown",escape,true);
  },[]);
  function key(type:"key_down"|"key_up",event:KeyboardEvent<HTMLVideoElement>){if(event.key!=="Escape"&&inputActive){if(!shouldForwardRemoteKey(type,event.repeat,gamePointerLocked)){event.preventDefault();return;}pointerMoves.current?.flush();onKey(type,event);}}
  function gameButton(type:"mouse_down"|"mouse_up",event:PointerEvent<HTMLVideoElement>){gameMouse.current.reset();onGameMouse({type,payload:{button:event.button,relative:true}});}
  function selectToolWithKey(event:KeyboardEvent<HTMLButtonElement>,index:number){
    const count=screenTools.length;
    const next=event.key==="ArrowRight"?(index+1)%count:event.key==="ArrowLeft"?(index+count-1)%count:event.key==="Home"?0:event.key==="End"?count-1:-1;
    if(next<0)return;
    event.preventDefault();
    setTool(screenTools[next].id);
    event.currentTarget.parentElement?.querySelectorAll("button")[next]?.focus();
  }
  const layout=mode==="fill"?filledVideoLayout(size,source):remoteLayout(size,source,mode);
  const layoutReset=`${size.width}:${size.height}:${source.width}:${source.height}:${mode}:${immersive}:${toolsOpen}`;
  const measured=(value:number|null|undefined,unit:string,decimals=0)=>typeof value==="number"&&Number.isFinite(value)&&value>=0?`${Number(value.toFixed(decimals))} ${unit}`:"待测";
  const measuredRtt=telemetry?.rttMs??latency;
  const actualWidth=telemetry?.width??source.width,actualHeight=telemetry?.height??source.height;
  const actualResolution=actualWidth>0&&actualHeight>0?`${actualWidth} × ${actualHeight}`:"待测";
  const controlLabel=displaySwitching?"正在切换共享显示器":controlEnabled?"暂停操作":connected&&!frameReady?"等待画面":"恢复操作";
  const controlState=displaySwitching?"正在切换共享显示器":connected&&!frameReady?"等待画面":controlEnabled?"正在操作":manualPaused||backgroundPaused?"已暂停":"仅观看";
  const fullscreenLabel=immersive?"退出全屏":"全屏显示";
  const advice=telemetry?connectionHealth(telemetry):null;
  const route=telemetry?routeDescription(telemetry):"检测路径";
  return <div ref={surface} className={`remote-screen modern-screen touch-mode-${touchMode}${inputActive?" input-active":""}${connected?" session-present":""}${expanded?" expanded-screen":""}${toolsOpen?" tools-open":""}`}>
    {compact&&connected?<button type="button" className="screen-floating-ball" aria-label="显示远程控制工具" title={`${deviceName} · ${controlState}`} onClick={revealBar}><Icon name="devices"/></button>:<div className="screen-floating-bar" role="group" aria-label="远程桌面快捷操作" onPointerEnter={revealBar} onPointerLeave={scheduleCompact} onFocusCapture={revealBar}>
      <span className="screen-floating-name" title={deviceName}><i className={controlEnabled?"control-ready":""}/><span>{deviceName}<small>{controlState} · 解码 {measured(telemetry?.fps,"fps",1)} · {measured(measuredRtt,"ms")}</small></span></span>
      <button ref={toolToggle} className="screen-menu-toggle" aria-label={toolsOpen?"收起工具":"工具"} title={toolsOpen?"收起工具":"工具"} aria-expanded={toolsOpen} aria-controls={`${helpId}-tools`} onClick={toggleTools}><Icon name="settings"/></button>
      {connected&&<button disabled={!hasVideo||displaySwitching} aria-label={controlLabel} title={controlLabel} onClick={toggleInput}><Icon name={controlEnabled?"pause":"play"}/></button>}
      <button className="screen-floating-exit" aria-label={fullscreenLabel} title={fullscreenLabel} onClick={()=>void (immersive?exitFullscreen():enterFullscreen())}><Icon name={immersive?"shrink":"expand"}/></button>
      {connected&&<button className="screen-floating-disconnect" aria-label="断开" title="断开连接" onClick={()=>{onRelease();onDisconnect();}}><Icon name="stop"/></button>}
    </div>}
    <div ref={viewport} className={`remote-viewport ${mode==="fit"?"fit":mode==="fill"?"fill":"zoomed"}`}>
      <div className="video-space" style={hasVideo?{width:mode==="fill"?size.width:Math.max(size.width,layout.width),height:mode==="fill"?size.height:Math.max(size.height,layout.height)}:undefined}>
        <video ref={videoRef} autoPlay playsInline tabIndex={hasVideo&&!toolsOpen?0:-1} aria-label="远程桌面画面" aria-describedby={helpId}
          style={hasVideo?{width:layout.width,height:layout.height}:{width:"100%",height:"100%"}}
          onPointerMove={event=>{if(inputActive&&gamePointerLocked){pointerMoves.current?.discard();const sample=gameMouse.current.sample(event.movementX,event.movementY,gameSensitivity);if(sample)onGameMouse(sample);}else if(inputActive&&event.pointerType!=="touch"&&event.pointerType!=="pen"){pointerMoves.current?.push({clientX:event.clientX,clientY:event.clientY,button:event.button,sessionKey});}}}
          onPointerDown={event=>{pointerMoves.current?.discard();if(inputActive&&gamePointerLocked){event.preventDefault();gameButton("mouse_down",event);}else if(inputActive&&event.pointerType!=="touch"&&event.pointerType!=="pen")onPointer("mouse_down",event);}}
          onPointerUp={event=>{pointerMoves.current?.discard();if(inputActive&&gamePointerLocked){event.preventDefault();gameButton("mouse_up",event);}else if(inputActive&&event.pointerType!=="touch"&&event.pointerType!=="pen")onPointer("mouse_up",event);}}
          onPointerCancel={()=>releaseRef.current()} onBlur={()=>releaseRef.current()} onContextMenu={event=>{if(inputActive)event.preventDefault();}} onKeyDown={event=>key("key_down",event)} onKeyUp={event=>key("key_up",event)}/>
      </div>
      {!hasVideo&&<div className="screen-empty"><span className="screen-empty-icon"><Icon name="monitor"/></span><strong>{connected?firstFrameTimedOut?"尚未收到电脑画面":"连接已建立，正在等待画面":"远程画面将在这里显示"}</strong><p>{playbackRetryPending?"正在请求播放；等待首帧或超时后可再次手动重试。":playbackRetryError?"播放请求未能启动，请检查连接后重试。":connected&&firstFrameTimedOut?FIRST_FRAME_TIMEOUT_MESSAGE:status}</p>{firstFrameActions.retryPlayback&&<div className="screen-actions" style={{pointerEvents:"auto"}}><button type="button" className="secondary-action" disabled={playbackRetryPending} onClick={retryVideoPlayback}>{playbackRetryPending?"正在请求播放…":"重试播放"}</button>{firstFrameActions.disconnect&&<button type="button" className="secondary-action" onClick={()=>disconnectAfterReleasingInput(onRelease,onDisconnect)}>断开并返回</button>}</div>}</div>}
      {hasVideo&&inputEnabled&&touchMode==="touchpad"&&<span className="touchpad-mode-badge">触控板 · 单指移动 / 双指滚动</span>}
    </div>
    {toolsOpen&&<div className="screen-tools-backdrop" aria-hidden="true" onContextMenu={event=>event.preventDefault()} onClick={()=>{setToolsOpen(false);toolToggle.current?.focus({preventScroll:true});}}/>}
    <aside id={`${helpId}-tools`} className="screen-tools-panel" aria-label="远程桌面工具" hidden={!toolsOpen}>
      <header className="screen-tools-header">
        <div className="screen-title"><span title={deviceName}>{deviceName}</span><span className={`screen-control-chip${controlEnabled?" control-ready":""}`}>{controlState}</span></div>
        <div role="tablist" className="screen-tool-tabs" aria-label="工具分类">
          {screenTools.map(({id,label,icon},index)=><button key={id} type="button" role="tab" id={`${helpId}-tab-${id}`} aria-selected={tool===id} aria-controls={`${helpId}-pane-${id}`} tabIndex={tool===id?0:-1} onClick={()=>setTool(id)} onKeyDown={event=>selectToolWithKey(event,index)}><Icon name={icon}/>{label}</button>)}
        </div>
      </header>
      <div ref={toolContent} className="screen-tools-content">
      <section id={`${helpId}-pane-picture`} role="tabpanel" aria-labelledby={`${helpId}-tab-picture`} tabIndex={0} className="screen-tool-pane" hidden={tool!=="picture"}>
        {onQualityModeChange&&<fieldset className="screen-quality-options"><legend>画质与流畅度</legend>{([{value:"auto",label:"自动",detail:"智能调节"},{value:"sharp",label:"清晰",detail:"最高 4K / 60 fps 目标"},{value:"smooth",label:"流畅",detail:"动态优先"},{value:"economy",label:"省带宽",detail:"降低传输负载"},...(gameInputSupported?[{value:"game" as const,label:"游戏",detail:"最高 1440p / 90 fps 发送目标；实际帧率取决于屏幕、GPU 与网络"}]:[])]as const).map(option=><label key={option.value} className={qualityMode===option.value?"selected":""}><input type="radio" name={`${helpId}-quality`} checked={qualityMode===option.value} onChange={()=>onQualityModeChange(option.value)}/><span><strong>{option.label}</strong><small>{option.detail}</small></span></label>)}</fieldset>}
        <fieldset className="zoom-options"><legend>画面显示</legend>{([{value:"fit",label:"完整画面"},{value:"fill",label:"铺满裁边"},{value:"100",label:"100%"},{value:"150",label:"150%"}]as const).map(option=><label key={option.value} className={mode===option.value?"selected":""}><input type="radio" name={`${helpId}-zoom`} value={option.value} checked={mode===option.value} onChange={()=>{onRelease();setMode(option.value);writePreference("remoteassist.screenDisplayMode",option.value);}}/><span>{option.label}</span></label>)}</fieldset>
        <label className="screen-compact-setting"><input type="checkbox" checked={autoCompact} onChange={event=>setAutoCompact(event.target.checked)}/><span>全屏时淡化悬浮栏</span></label>
      </section>
      <section id={`${helpId}-pane-input`} role="tabpanel" aria-labelledby={`${helpId}-tab-input`} tabIndex={0} className="screen-tool-pane" hidden={tool!=="input"}>
        <button className="secondary-action screen-input-toggle" disabled={!hasVideo||displaySwitching} onClick={toggleInput}><Icon name={controlEnabled?"pause":"play"}/>{controlLabel}</button>
        <MobileControls videoRef={videoRef} enabled={controlEnabled} available={hasVideo} textSupported={textSupported} open={toolsOpen&&tool==="input"} resetKey={layoutReset} onModeChange={setTouchMode} onAction={action=>controlEnabled?onMobileAction(action):false} onRelease={onRelease} onSuspend={suspendInput}/>
        {gameInputSupported&&<section className="game-pointer-control" aria-label="游戏鼠标相对控制"><div><strong>游戏视角控制</strong><small>手动捕获鼠标以控制视角。按 Esc 退出；失焦、暂停或断开会释放。兼容模式使用 Windows 标准输入模拟，不等同物理鼠标 Raw Input，部分游戏可能不接受。</small></div><button type="button" disabled={!controlEnabled} aria-pressed={gamePointerLocked} onClick={()=>void toggleGamePointer()}>{gamePointerLocked?"退出游戏鼠标":"启动游戏鼠标"}</button><label><span>灵敏度 {gameSensitivity.toFixed(2)}×</span><input aria-label="游戏鼠标灵敏度" type="range" min="0.25" max="4" step="0.05" value={gameSensitivity} onChange={event=>{const value=Number(event.target.value);setGameSensitivity(value);writePreference("remoteassist.gameSensitivity",String(value));}}/></label>{gameMouseNotice&&<small role="status">{gameMouseNotice}</small>}</section>}{backgroundPaused&&<div className="screen-help"><Icon name="shield"/><span>应用已离开前台，输入已释放。</span></div>}
      </section>
      <section id={`${helpId}-pane-link`} role="tabpanel" aria-labelledby={`${helpId}-tab-link`} tabIndex={0} className="screen-tool-pane" hidden={tool!=="link"}>
        <div className="screen-stream-summary"><Icon name="monitor"/><span><strong>{actualResolution}</strong><small>{route} · {telemetry?.codec??"编码协商中"}{telemetry?.codecProfileLevel?" · "+telemetry.codecProfileLevel:""}</small></span></div>
        <dl className="screen-live-metrics" aria-label="连接与画面统计">
          {sharedDisplay&&<div><dt>主机确认共享屏幕</dt><dd>{sharedDisplay.name||"未命名显示器"} · {sharedDisplay.width} × {sharedDisplay.height}{sharedDisplay.isPrimary?" · 主显示器":""}</dd></div>}
          <div><dt>解码帧率</dt><dd>{measured(telemetry?.fps,"fps",1)}</dd></div>
          <div><dt>实际码率</dt><dd>{measured(telemetry?.bitrateKbps,"kbps")}</dd></div><div><dt>网络往返</dt><dd>{measured(measuredRtt,"ms")}</dd></div>
          <div><dt>间隔丢弃帧</dt><dd>{measured(telemetry?.framesDropped,"帧")}</dd></div><div><dt>间隔丢包率</dt><dd>{measured(telemetry?.packetLossPercent,"%",1)}</dd></div>
          {telemetry?.remoteTargetFps!=null&&<div><dt>电脑端配置帧率目标</dt><dd>{measured(telemetry.remoteTargetFps,"fps")}</dd></div>}{telemetry?.remoteTargetBitrateKbps!=null&&<><div><dt>电脑端目标上限</dt><dd>{measured(telemetry.remoteTargetBitrateKbps,"kbps")}</dd></div><div><dt>电脑端编码目标 / 上限</dt><dd>{measured(telemetry.remoteEncoderTargetRatioPercent,"%",1)}</dd></div></>}
          <div><dt>平均解码</dt><dd>{measured(telemetry?.decodeMs,"ms",1)}</dd></div><div><dt>平均接收缓冲</dt><dd>{measured(telemetry?.jitterBufferMs,"ms",1)}</dd></div>
          {telemetry?.captureTiming&&<><div><dt>取帧 P50/P95/P99/最大</dt><dd>{captureTimingValue(telemetry.captureTiming.replyP50Ms,telemetry.captureTiming.replyP95Ms,telemetry.captureTiming.replyP99Ms,telemetry.captureTiming.replyMaxMs)}</dd></div><div><dt>绘制提交 P50/P95/P99/最大</dt><dd>{captureTimingValue(telemetry.captureTiming.renderSubmitP50Ms,telemetry.captureTiming.renderSubmitP95Ms,telemetry.captureTiming.renderSubmitP99Ms,telemetry.captureTiming.renderSubmitMaxMs)}</dd></div><div><dt>GPU 图像更新 P50/P95/P99/最大</dt><dd>{captureTimingValue(telemetry.captureTiming.gpuImageTiming?.p50Ms,telemetry.captureTiming.gpuImageTiming?.p95Ms,telemetry.captureTiming.gpuImageTiming?.p99Ms,telemetry.captureTiming.gpuImageTiming?.maxMs)}</dd></div></>}
          {telemetry?.presentation&&<><div><dt>帧呈现回调 FPS</dt><dd>{measured(telemetry.presentation.fps,"fps",1)}</dd></div><div><dt>回调间隔 P95</dt><dd>{measured(telemetry.presentation.intervalP95Ms,"ms",1)}</dd></div></>}
          {telemetry?.captureTiming?.capture&&<><div><dt>窗口捕获 FPS</dt><dd>{measured(telemetry.captureTiming.capture.pixelFps,"fps",1)}</dd></div><div><dt>全帧 / 增量</dt><dd>{`${telemetry.captureTiming.capture.fullFrames} / ${telemetry.captureTiming.capture.deltaFrames}`}</dd></div><div><dt>空响应 / 失败</dt><dd>{`${telemetry.captureTiming.capture.emptyResponses} / ${telemetry.captureTiming.capture.failedRequests}`}</dd></div></>}
        </dl>
        {advice&&<section className={`screen-health-summary ${advice.severity}`} aria-label="连接健康提示"><span className="screen-health-mark"><Icon name={advice.severity==="warning"?"alert":advice.severity==="pending"?"info":"check"}/></span><span className="screen-health-copy"><strong>{advice.title}</strong><small>{advice.detail}</small></span></section>}
        <p className="screen-stat-note">帧呈现值来自 WebView 视频帧回调，不代表面板扫描结果；RTT 不包含采集、编码或输入到显示时延。WebView 不支持帧回调时显示待测。</p>
      </section>
      </div>
    </aside>
    <p id={helpId} className="sr-only">{toolsOpen?"工具面板已打开，画面不会接收操作。":inputEnabled?"远程输入已开启。":"远程输入未开启。"}</p>
  </div>;
}
