import type { VideoStallFailureKind } from "./videoStallRecovery";
import { normalizeRecoveryCenterFileSummary, type RecoveryCenterFileSummary } from "./recoveryCenterModel";
import { INPUT_RELEASED_AFTER_DISCONNECT_NOTICE } from "./inputNoticeLifetime.ts";
import { MANUAL_RECOVERY_SAFETY_COPY, recoveryOperationLiveRegion } from "./recoveryOperationStatus";

export type RecoveryCenterProps = {
  firstFrameWaiting: boolean;
  videoRecovery: VideoStallFailureKind;
  videoRetryPending: boolean;
  fileRecovery: RecoveryCenterFileSummary | null;
  connectionEnded?: boolean;
  audioRecoveryPending?: boolean;
  displayPreferencePending?: boolean;
  displaySwitchFailurePending?: boolean;
  displaySwitchPending?: boolean;
  onRetryVideo: () => void;
  onClearVideo: () => void;
  onClearFile: () => void;
  onClearDisplayPreference?: () => void;
  onClearConnectionEndNotice?: () => void;
};

function byteCount(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "未知大小";
  if (value < 1024) return String(Math.round(value)) + " B";
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + " KiB";
  return (value / (1024 * 1024)).toFixed(1) + " MiB";
}

function videoRecoveryLabel(value: VideoStallFailureKind): string {
  if (value === "track-ended") return "远程视频轨道已结束，需要手动重新连接。";
  if (value === "track-resuming") return "远程视频轨道正在恢复，等待新的实际画面。";
  if (value === "playback-failed") return "远程视频播放未能恢复，可手动再次请求。";
  if (value === "retry-timeout") return "手动播放重试尚未收到新画面。";
  if (value === "recovered") return "远程画面已恢复。";
  return "检测到远程画面暂时未前进。";
}

export function RecoveryCenter({
  firstFrameWaiting,
  videoRecovery,
  videoRetryPending,
  fileRecovery,
  connectionEnded,
  audioRecoveryPending = false,
  displayPreferencePending = false,
  displaySwitchFailurePending = false,
  displaySwitchPending = false,
  onRetryVideo,
  onClearVideo,
  onClearFile,
  onClearDisplayPreference,
  onClearConnectionEndNotice,
}: RecoveryCenterProps) {
  const sanitizedFileRecovery = normalizeRecoveryCenterFileSummary(fileRecovery);
  const hasFileRecovery = sanitizedFileRecovery !== null &&
    (sanitizedFileRecovery.persisted || sanitizedFileRecovery.pendingCount > 0 || sanitizedFileRecovery.resendWaiting);
  const activeAudioRecoveryPending = connectionEnded !== true && audioRecoveryPending;
  const activeDisplayPreferencePending = connectionEnded !== true && displayPreferencePending;
  const activeDisplaySwitchFailurePending = connectionEnded !== true && displaySwitchFailurePending;
  const activeDisplaySwitchPending = connectionEnded !== true && displaySwitchPending;
  const hasRecoveryItems = firstFrameWaiting || videoRecovery !== null || hasFileRecovery || activeAudioRecoveryPending || activeDisplayPreferencePending || activeDisplaySwitchFailurePending || activeDisplaySwitchPending;
  if (!hasRecoveryItems && connectionEnded !== true) return null;

  return <>
    {connectionEnded === true && <p {...recoveryOperationLiveRegion("cancelled")} className="field-hint" tabIndex={0}>
      {INPUT_RELEASED_AFTER_DISCONNECT_NOTICE} {MANUAL_RECOVERY_SAFETY_COPY}
    </p>}
    {connectionEnded === true && onClearConnectionEndNotice && <button type="button" className="link-button" onClick={onClearConnectionEndNotice}>清除结束提示</button>}
    {hasRecoveryItems && <details className="field-hint recovery-center" open>
    <summary>恢复中心（只显示脱敏状态）</summary>
    <p>{MANUAL_RECOVERY_SAFETY_COPY} 连接结束后，恢复状态会失效。</p>
    <div className="recovery-center-items">
      {firstFrameWaiting && <div {...recoveryOperationLiveRegion(videoRetryPending ? "pending" : "complete")} className="field-hint">
        <strong>首帧等待</strong>
        <p>连接已建立，但尚未收到新的远程画面。</p>
        <div className="hero-actions">
          <button type="button" className="secondary-action" disabled={videoRetryPending} aria-busy={videoRetryPending} onClick={onRetryVideo}>{videoRetryPending ? "等待新画面…" : "重新请求首帧"}</button>
          <button type="button" className="link-button" onClick={onClearVideo}>清除提示</button>
        </div>
      </div>}
      {videoRecovery && <div {...recoveryOperationLiveRegion(videoRetryPending ? "pending" : "complete")} className="field-hint">
        <strong>视频恢复</strong>
        <p>{videoRecoveryLabel(videoRecovery)}</p>
        <div className="hero-actions">
          {videoRecovery !== "track-ended" && videoRecovery !== "recovered" && <button type="button" className="secondary-action" disabled={videoRetryPending} aria-busy={videoRetryPending} onClick={onRetryVideo}>{videoRetryPending ? "等待新画面…" : "手动重试播放"}</button>}
          <button type="button" className="link-button" onClick={onClearVideo}>清除提示</button>
        </div>
      </div>}
      {activeAudioRecoveryPending && <div {...recoveryOperationLiveRegion("cancelled")} className="field-hint">
        <strong>对端音频</strong>
        <p>声音已安全暂停；请在音频面板使用唯一的“手动恢复对端声音”入口，不会自动续播。</p>
      </div>}
      {activeDisplayPreferencePending && <div {...recoveryOperationLiveRegion("complete")} className="field-hint">
        <strong>显示器偏好</strong>
        <p>发现上次手动选择的显示器偏好；仅显示脱敏提示。该显示器当前可能不可用，可清除偏好或在共享显示器区域手动选择，不会自动切换或改变当前共享画面。</p>
        {onClearDisplayPreference && <button type="button" className="link-button" onClick={onClearDisplayPreference}>清除本地显示器偏好</button>}
      </div>}
      {activeDisplaySwitchFailurePending && <div {...recoveryOperationLiveRegion("retryable")} className="field-hint">
        <strong>显示器切换</strong>
        <p>显示器切换未完成；请在共享显示器区域手动重试或重新进入设备，不会自动切换。</p>
      </div>}
      {activeDisplaySwitchPending && <div {...recoveryOperationLiveRegion("pending")} className="field-hint">
        <strong>显示器切换</strong>
        <p>正在切换到你选择的显示器，等待新画面确认；未完成前不会自动启动其他切换。</p>
      </div>}
      {hasFileRecovery && sanitizedFileRecovery && <div {...recoveryOperationLiveRegion(sanitizedFileRecovery.resendWaiting ? "pending" : "complete")} className="field-hint">
        <strong>文件传输恢复</strong>
        <p>{sanitizedFileRecovery.resendWaiting ? "正在等待对方重新发送；不会自动重发。" : "有 " + sanitizedFileRecovery.pendingCount + " 个未完成文件项，约 " + byteCount(sanitizedFileRecovery.totalBytes) + "。只恢复脱敏计数，旧文件内容和请求不会复用。"}</p>
        <p>请在下方文件传输区域重新选择、发送或清除提示；不会自动连接、重发或读取文件内容。</p>
        <button type="button" className="link-button" onClick={onClearFile}>清除文件恢复提示</button>
      </div>}
    </div>
    </details>}
  </>;
}
