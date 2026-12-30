import type { VideoTelemetry } from "./videoTelemetry";
import type { QualityMode } from "./qualityMode.ts";

export interface HealthAdvice { severity:"pending"|"normal"|"warning"; title:string; detail:string }
const REMOTE_SEND_QUEUE_WARNING_THRESHOLD_MS=50;
const RECEIVE_JITTER_ECONOMY_THRESHOLD_MS=20;
const RECEIVE_BUFFER_ECONOMY_THRESHOLD_MS=120;
const CAPTURE_REPLY_WARNING_THRESHOLD_MS=25;
const RENDER_SUBMIT_WARNING_THRESHOLD_MS=16;
const GPU_IMAGE_WARNING_THRESHOLD_MS=8;
const DROPPED_FRAME_WARNING_THRESHOLD_PERCENT=10;
const CAPTURE_FAILURE_WARNING_COUNT=3;
const FIRST_FRAME_WARNING_THRESHOLD_MS=2_500;

export function shouldOfferQueueEconomyAction(sample:VideoTelemetry|null,connected:boolean,qualityControlSupported:boolean,currentMode:QualityMode):boolean {
  if(!sample||sample.direction!=="receive"||!connected||!qualityControlSupported||currentMode==="economy")return false;
  const remoteSendQueueMs=safe(sample.remoteSendQueueMs);
  const jitterMs=safe(sample.jitterMs);
  const jitterBufferMs=safe(sample.jitterBufferMs);
  return (remoteSendQueueMs!==undefined&&remoteSendQueueMs>REMOTE_SEND_QUEUE_WARNING_THRESHOLD_MS) ||
    (jitterMs!==undefined&&jitterMs>=RECEIVE_JITTER_ECONOMY_THRESHOLD_MS) ||
    (jitterBufferMs!==undefined&&jitterBufferMs>RECEIVE_BUFFER_ECONOMY_THRESHOLD_MS);
}

export function connectionHealth(sample:VideoTelemetry):HealthAdvice {
  const receive=sample.direction==="receive";
  // Only use counters belonging to this side of the media path. This avoids
  // calling ordinary receive-side jitter a host send-queue problem, or vice versa.
  if(receive&&(sample.packetLossPercent??0)>=3)return{severity:"warning",title:"网络存在丢包",detail:"尝试有线网络或更稳定的 Wi‑Fi；画质会继续自动调整。"};
  if(!receive&&(sample.remotePacketLossPercent??0)>=5)return{severity:"warning",title:"远端反馈存在丢包",detail:"对端报告视频包丢失；持续丢包时发送端会结合反馈与可用带宽收紧码率，网络可能在共享链路中拥塞。"};
  const remoteJitterMs=safe(sample.remoteJitterMs);
  if(!receive&&remoteJitterMs!=null&&remoteJitterMs>=35)return{severity:"warning",title:"远端反馈视频抖动偏高",detail:`对端报告视频 RTP 抖动约 ${Math.round(remoteJitterMs)} ms；连续高抖动反馈时发送端会收紧码率，持续压力还会降低画质档位。单次采样不代表链路故障。`};
  if(receive&&Number.isSafeInteger(sample.freezeDelta)&&sample.freezeDelta!>0){
    const target=typeof sample.jitterBufferTargetMs==="number"&&Number.isFinite(sample.jitterBufferTargetMs)&&sample.jitterBufferTargetMs>=0?sample.jitterBufferTargetMs:undefined;
    return{severity:"warning",title:"近期画面出现冻结",detail:target===undefined
      ?"浏览器未报告可用的接收缓冲提示，自动缓冲可能未生效；观察画面是否恢复。若持续发生，可检查网络抖动、丢包和接收设备负载。"
      :`已向浏览器请求 ${target} ms 的接收缓冲提示；实际缓冲由浏览器决定。观察画面是否恢复，若持续发生可检查网络抖动、丢包和接收设备负载。`};
  }
  const firstFrameMs=safe(sample.connectToFirstPresentedFrameMs);
  if(receive&&firstFrameMs!=null&&firstFrameMs>=FIRST_FRAME_WARNING_THRESHOLD_MS){
    return{severity:"warning",title:"首帧等待较久",detail:`本次连接从发起到 WebView 首帧呈现约 ${Math.round(firstFrameMs)} ms；这不是端到端输入延迟。可能包含信令、协商、采集、解码与绘制等待，后续画面若已稳定可继续观察。`};
  }
  const droppedFramePercent=safe(sample.droppedFramePercent);
  if(droppedFramePercent!=null&&droppedFramePercent>=DROPPED_FRAME_WARNING_THRESHOLD_PERCENT&&droppedFramePercent<=100){
    return receive
      ? {severity:"warning",title:"接收端丢弃帧偏高",detail:"最近接收统计约有 "+Math.round(droppedFramePercent)+"% 视频帧被丢弃；这可能来自解码、渲染或设备负载，不等同于网络丢包。请结合呈现帧率、解码耗时和冻结次数判断。"}
      : {severity:"warning",title:"电脑端编码前丢弃帧偏高",detail:"最近电脑端统计约有 "+Math.round(droppedFramePercent)+"% 视频帧未能进入编码链路；这可能来自采集或编码压力，不等同于网络丢包。可尝试流畅模式并观察后续采样。"};
  }
  const presentationTail=sample.presentation;
  const remoteTargetFps=safe(sample.remoteTargetFps);
  if(receive&&presentationTail&&presentationTail.samples>=10&&remoteTargetFps!=null&&remoteTargetFps>=5&&remoteTargetFps<=120&&presentationTail.fps<remoteTargetFps*.6)return{severity:"warning",title:"接收呈现帧率低于发送目标",detail:"WebView 当前呈现帧率明显低于电脑端发送目标；自动画质可能正在降档，也可能存在接收端解码或 GPU 压力。请结合冻结、解码耗时和实际操作感受判断。"};
  if(receive&&presentationTail&&presentationTail.samples>=10&&presentationTail.intervalP95Ms>=100)return{severity:"warning",title:"画面呈现 P95 间隔偏高",detail:"WebView 最近至少 5% 的呈现间隔达到或超过 100 ms；这更像接收端解码、绘制或设备调度压力，不等同于网络丢包。请结合冻结次数、解码耗时和 GPU 负载判断。"};
  if(receive&&presentationTail&&((presentationTail.intervalP99Ms??0)>=200||(presentationTail.intervalMaxMs??0)>=500))return{severity:"warning",title:"画面呈现出现长尾停顿",detail:"WebView 最近的少数呈现间隔明显变长；自动画质可能已暂时降档。可观察画面是否恢复，并检查接收设备的解码与 GPU 负载。"};
  const captureTiming=sample.captureTiming;
  const captureRuntime=captureTiming?.capture;
  if(captureRuntime&&captureRuntime.requests>=20&&captureRuntime.failedRequests>=CAPTURE_FAILURE_WARNING_COUNT){
    return{severity:"warning",title:"电脑端取帧请求持续失败",detail:"最近采集窗口有 "+captureRuntime.failedRequests+"/"+captureRuntime.requests+" 次取帧请求失败；其中可能包含已重试的瞬态采集或 IPC 错误。若后续仍增加，请手动结束并重新连接，或检查桌面捕获权限与主机状态。"};
  }
  if(captureTiming&&captureTiming.samples>=20){
    const replyP95=safe(captureTiming.replyP95Ms);
    if(replyP95!=null&&replyP95>=CAPTURE_REPLY_WARNING_THRESHOLD_MS)return{severity:"warning",title:"电脑取帧响应偏高",detail:`最近取帧响应 P95 约 ${Math.round(replyP95)} ms；这包含电脑端等待、复制与 IPC，可能增加首帧或持续画面延迟。请结合帧率与实际操作感受判断。`};
    const renderSubmitP95=safe(captureTiming.renderSubmitP95Ms);
    if(renderSubmitP95!=null&&renderSubmitP95>=RENDER_SUBMIT_WARNING_THRESHOLD_MS)return{severity:"warning",title:"绘制提交耗时偏高",detail:`最近绘制命令提交 P95 约 ${Math.round(renderSubmitP95)} ms；可能存在 WebView/GPU 绘制压力。该统计不等于显示扫描或端到端输入延迟。`};
    const gpuP95=safe(captureTiming.gpuImageTiming?.p95Ms);
    if(gpuP95!=null&&gpuP95>=GPU_IMAGE_WARNING_THRESHOLD_MS)return{severity:"warning",title:"GPU 图像更新耗时偏高",detail:`最近 GPU 图像更新 P95 约 ${Math.round(gpuP95)} ms；这是可选的 WebGL 计时信号，不代表硬件视频编码或实际显示耗时。`};
  }
  const remoteSendQueueMs=safe(sample.remoteSendQueueMs);
  if((!receive&&(sample.sendQueueMs??0)>REMOTE_SEND_QUEUE_WARNING_THRESHOLD_MS)||(receive&&(sample.jitterBufferMs??0)>120)||(receive&&remoteSendQueueMs!=null&&remoteSendQueueMs>REMOTE_SEND_QUEUE_WARNING_THRESHOLD_MS)){
    if(receive){
      if(remoteSendQueueMs!=null&&remoteSendQueueMs>50)return{severity:"warning",title:"电脑端 RTP 发送排队较高",detail:"最新对端样本显示电脑端视频 RTP 平均发送排队约 "+Math.round(remoteSendQueueMs)+" ms；这是发送侧媒体包的排队统计。可在电脑端降低画质或减少其他网络负载，再观察后续采样。"};
      const bufferMs=safe(sample.jitterBufferMs)!;
      const targetMs=safe(sample.jitterBufferTargetMs);
      const targetText=targetMs===undefined?"":`；浏览器提示目标约 ${Math.round(targetMs)} ms`;
      return{severity:"warning",title:"接收缓冲较高",detail:`当前接收抖动缓冲约 ${Math.round(bufferMs)} ms${targetText}，可能存在网络抖动或接收端处理压力；先观察缓冲与实际画面是否同时改善。`};
    }
    return{severity:"warning",title:"发送排队较高",detail:"发送端数据正在排队，可能增加画面延迟；先减少其他下载，再观察排队是否下降。"};
  }
  if((!receive&&(sample.qualityLimitation==="cpu"||(sample.encodeMs??0)>50))||(receive&&(sample.decodeMs??0)>50))return{severity:"warning",title:receive?"接收端解码压力较高":"电脑端编码压力较高",detail:receive?"当前接收设备处理视频较慢；可先尝试流畅模式或关闭占用 GPU 的应用。":"电脑端编码处理较慢；可先尝试流畅模式或关闭占用 GPU/CPU 的应用。"};
  if(receive&&sample.decoderPowerEfficient===false)return{severity:"normal",title:"浏览器未报告高能效解码路径",detail:"这是浏览器提供的解码能效提示，不等于硬件解码保证；若画面不流畅，可先尝试流畅模式或关闭占用 GPU 的应用，并结合解码耗时和呈现帧率观察。"};
  if(receive&&sample.decoderPowerEfficient===true)return{severity:"normal",title:"浏览器报告高能效解码路径",detail:"这是浏览器提供的解码能效提示，不等于硬件解码保证；仍需结合解码耗时、冻结次数和呈现帧率判断实际表现。"};
  const configuredTarget=safe(sample.targetBitrateKbps), browserTarget=safe(sample.encoderTargetKbps);
  if(!receive&&configuredTarget!=null&&configuredTarget>0&&browserTarget!=null&&browserTarget<configuredTarget*.7)return{severity:"warning",title:"浏览器编码目标低于上限",detail:"浏览器当前目标明显低于本地配置上限，可能正在响应网络拥塞、编码预算或浏览器策略；请结合实际码率、排队和丢包观察，不要将此统计解释为硬件编码证明。"};
  if((sample.rttMs??0)>250)return{severity:"warning",title:"网络往返较慢",detail:"长距离链路或中继可能增加延迟；此数值不是端到端操作延迟。"};
  if(sample.fps===0&&sample.bitrateKbps===0)return{severity:"normal",title:"当前画面更新较少",detail:"静止桌面可能没有新帧；仅凭低帧率无法判断是否卡顿。"};
  if(sample.bitrateKbps==null&&sample.fps==null&&sample.rttMs==null&&(receive||sample.encoderPowerEfficient==null))return{severity:"pending",title:"正在收集连接数据",detail:"获得连续采样后将显示趋势与状态提示。"};
  if(!receive&&sample.encoderPowerEfficient===false)return{severity:"normal",title:"浏览器未报告高能效编码路径",detail:"此统计不能单独判断是否使用硬件编码；自动模式在持续收到该报告时会限制高档位以减少编码压力。若 CPU 占用或编码帧率仍不理想，可尝试流畅模式并比较后续采样。"};
  if(!receive&&sample.encoderPowerEfficient===true)return{severity:"normal",title:"浏览器报告高能效编码路径",detail:"这是浏览器提供的能效提示，不等于硬件编码保证；仍需结合编码耗时与帧率判断实际表现。"};
  return{severity:"normal",title:"当前采样未见明显压力",detail:"依据本机可用统计判断，仍以实际操作感受为准。"};
}

export interface TrendPoint { at:number; rttMs?:number; bitrateKbps?:number; fps?:number }
function safe(value:unknown):number|undefined{return typeof value==="number"&&Number.isFinite(value)&&value>=0?value:undefined;}
export function appendTrend(history:TrendPoint[],sample:VideoTelemetry,at:number):TrendPoint[]{
  return [...history.filter(p=>at-p.at<90_000&&p.at<=at).slice(-29),{at,rttMs:safe(sample.rttMs),bitrateKbps:safe(sample.bitrateKbps),fps:safe(sample.fps)}];
}
export function trendSegments(points:TrendPoint[],field:"rttMs"|"bitrateKbps"):string[] {
  const values=points.map(p=>p[field]);const maximum=Math.max(1,...values.filter((v):v is number=>v!=null));
  const segments:string[]=[];let segment:string[]=[];
  values.forEach((value,i)=>{
    if(value==null||(i>0&&points[i].at-points[i-1].at>10_000)){if(segment.length)segments.push(segment.join(" "));segment=[];}
    if(value!=null)segment.push(`${points.length<2?100:i*100/(points.length-1)},${36-(value/maximum)*30}`);
  });if(segment.length)segments.push(segment.join(" "));
  return segments;
}
