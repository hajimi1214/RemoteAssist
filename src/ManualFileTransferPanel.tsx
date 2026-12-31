import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import type { ManualFileOffer as CoreOffer, ManualFileProgress as CoreProgress, ManualFileRole, ManualReceivedFile } from "./manualFileTransfer";
import { appendManualQueueEntries, shouldReturnManualFileToRetryQueue } from "./manualFileQueue";
import { clearManualFileRecovery, createManualFileRecoverySnapshot, MANUAL_FILE_RECOVERY_CLEARED_EVENT, MANUAL_FILE_RECOVERY_STORAGE_KEY, readManualFileRecovery, serializeManualFileRecovery, type ManualFileRecoverySnapshot } from "./manualFileRecovery";
import type { RecoveryCenterFileSummary } from "./recoveryCenterModel";
import { recoveryOperationLiveRegion } from "./recoveryOperationStatus";

const MAX_FILE_TRANSFER_BYTES = 32 * 1024 * 1024;
const MAX_QUEUED_FILE_COUNT = 8;
const FILE_RESEND_WAIT_TIMEOUT_MS = 15_000;
const FILE_TRANSFER_STATUS_LABELS = {
  offered: "等待对方确认",
  accepted: "对方已接受，等待传输开始",
  sending: "正在发送",
  declined: "对方已拒绝",
  cancelled: "传输已取消",
  expired: "请求已过期",
  completed: "传输完成",
  failed: "传输失败",
} as const;

export type ManualFileTransferRole = ManualFileRole;

export type ManualFileTransferOffer = CoreOffer;

export type ManualFileTransferProgress = CoreProgress;

export type ManualFileTransferReceived = ManualReceivedFile;

export type ManualFileRecoverySummary = RecoveryCenterFileSummary;

export type ManualFileTransferProps = {
  supported: boolean;
  recovering?: boolean;
  canAccept?: boolean;
  sessionKey?: string;
  recipientLabel: string;
  onSend: (file: File) => number | undefined;
  onAccept: (requestId: number) => boolean;
  onDecline: (requestId: number) => boolean;
  onCancel: (requestId: number, requester: ManualFileTransferRole) => boolean;
  onRequestResend: (offer: ManualFileTransferOffer) => boolean;
  resendRequest: ManualFileTransferOffer | null;
  onClearResendRequest: () => void;
  offer: ManualFileTransferOffer | null;
  progress: ManualFileTransferProgress[];
  received: ManualFileTransferReceived | null;
  onClearReceived: (requestId: number) => void;
  onRecoveryStateChange?: (summary: ManualFileRecoverySummary, sessionKey?: string) => void;
};

type OfferNotice = { requestId: number; message: string; resolved: boolean };
type TransferNotice = { requestId: number; requester: ManualFileTransferRole; message: string; cancelled: boolean };
type ReceivedNotice = { requestId: number; message: string };
type QueuedFile = { id: number; file: File; requestId?: number; retryNotice?: string };
type ResendPending = { requestId: number; requester: ManualFileTransferRole; attempt: number };
type ResendAudit = ManualFileTransferOffer & { message: string; at: number };

export function ManualFileTransfer({
  supported = false,
  recovering = false,
  canAccept = true,
  sessionKey,
  recipientLabel,
  onSend,
  onAccept,
  onDecline,
  onCancel,
  onRequestResend,
  resendRequest = null,
  onClearResendRequest,
  offer = null,
  progress = [],
  received = null,
  onClearReceived,
  onRecoveryStateChange,
}: ManualFileTransferProps) {
  const [selectedFiles, setSelectedFiles] = useState<QueuedFile[]>([]);
  const [sendNotice, setSendNotice] = useState("");
  const [offerNotice, setOfferNotice] = useState<OfferNotice | null>(null);
  const [transferNotice, setTransferNotice] = useState<TransferNotice | null>(null);
  const [receivedNotice, setReceivedNotice] = useState<ReceivedNotice | null>(null);
  const [fileDragActive, setFileDragActive] = useState(false);
  const [activeOutgoingRequestId, setActiveOutgoingRequestId] = useState<number | undefined>(undefined);
  const [resendPending, setResendPending] = useState<ResendPending | null>(null);
  const resendPendingRef = useRef<ResendPending | null>(null);
  const [resendAudit, setResendAudit] = useState<ResendAudit | null>(null);
  const [recoverySnapshot, setRecoverySnapshot] = useState<ManualFileRecoverySnapshot | null>(() =>
    readManualFileRecovery(typeof window === "undefined" ? null : window.sessionStorage));
  const [recoveryClearNotice, setRecoveryClearNotice] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const resendTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const resendAttemptRef = useRef(0);
  const resendRequestButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const lastResendRequestKey = useRef<string | undefined>(undefined);
  const nextQueuedFileId = useRef(1);
  const previousSessionKey = useRef(sessionKey);
  const outgoingTransferInProgress = activeOutgoingRequestId !== undefined || progress.some(current => current.direction === "outgoing" &&
    (current.status === "offered" || current.status === "accepted" || current.status === "sending"));
  const offerWithinLimit = offer !== null && Number.isSafeInteger(offer.size) && offer.size > 0 && offer.size <= MAX_FILE_TRANSFER_BYTES;

  function updateResendPending(next: ResendPending | null) {
    resendPendingRef.current = next;
    setResendPending(next);
  }

  function resendRequestKey(current: Pick<ManualFileTransferProgress, "requestId" | "requester">) {
    return current.requester + ":" + current.requestId;
  }

  function clearManualRecoverySnapshot(notice = "") {
    const cleared = typeof window === "undefined" || clearManualFileRecovery(window.sessionStorage, window);
    setRecoverySnapshot(null);
    setRecoveryClearNotice(cleared ? notice : "无法清除本机文件传输恢复提示；浏览器拒绝修改本地存储，请在隐私设置允许后再次手动清除。当前连接未受影响。");
  }

  useEffect(() => {
    const clearFromRecoveryCenter = () => {
      setRecoverySnapshot(null);
      setRecoveryClearNotice("已从恢复中心清除本机文件传输恢复提示；当前连接和会话未受影响。");
    };
    window.addEventListener(MANUAL_FILE_RECOVERY_CLEARED_EVENT, clearFromRecoveryCenter);
    return () => window.removeEventListener(MANUAL_FILE_RECOVERY_CLEARED_EVENT, clearFromRecoveryCenter);
  }, []);

  useEffect(() => {
    if (activeOutgoingRequestId === undefined) return;
    const current = progress.find(item => item.direction === "outgoing" && item.requestId === activeOutgoingRequestId);
    if (current?.status === "completed") {
      setSelectedFiles(previous => previous.filter(item => item.requestId !== activeOutgoingRequestId));
      setActiveOutgoingRequestId(undefined);
      const incomingActive = progress.some(item => item.direction === "incoming" &&
        (item.status === "offered" || item.status === "accepted" || item.status === "sending"));
      if (selectedFiles.filter(item => item.requestId !== activeOutgoingRequestId).length === 0 && !incomingActive)
        clearManualRecoverySnapshot();
      return;
    }
    if (current && (current.status === "declined" || current.status === "cancelled" || current.status === "expired" || current.status === "failed")) {
      const retryNotice = current.failureReason === "integrity_mismatch" ? "文件完整性校验未通过；请重新选择原文件并手动重发。"
        : current.failureReason === "integrity_unavailable" ? "接收端无法执行文件完整性校验；请更新双方客户端后再手动重发。"
        : current.status === "declined" ? "对方拒绝了请求；可手动重试或移出队列。"
        : current.status === "expired" ? "请求已过期；可手动重试或移出队列。"
          : current.status === "cancelled" ? "传输已取消；可手动重试或移出队列。"
            : current.failureReason === "receiver_not_retained" ? "接收方未能留存文件；可确认对方接收状态后手动重试。"
            : "传输失败；可手动重试或移出队列。";
      setSelectedFiles(previous => previous.map(item => item.requestId === activeOutgoingRequestId
        ? { ...item, requestId: undefined, retryNotice }
        : item));
      setActiveOutgoingRequestId(undefined);
    }
  }, [activeOutgoingRequestId, progress]);

  useEffect(() => {
    return () => {
      if (resendTimerRef.current !== undefined) clearTimeout(resendTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!transferNotice) return;
    const current = progress.find(item => item.requestId === transferNotice.requestId && item.requester === transferNotice.requester);
    if (!current) setTransferNotice(null);
  }, [progress, transferNotice]);

  useEffect(() => {
    if (previousSessionKey.current === sessionKey) return;
    previousSessionKey.current = sessionKey;
    if (activeOutgoingRequestId !== undefined) {
      setSelectedFiles(previous => previous.map(item => item.requestId === activeOutgoingRequestId
        ? { ...item, requestId: undefined, retryNotice: "会话已更换；可手动重试或移出队列。" }
        : item));
      setActiveOutgoingRequestId(undefined);
    }
    setOfferNotice(null);
    setTransferNotice(null);
    if (resendTimerRef.current !== undefined) clearTimeout(resendTimerRef.current);
    resendTimerRef.current = undefined;
    updateResendPending(null);
    setResendAudit(null);
    lastResendRequestKey.current = undefined;
    clearManualRecoverySnapshot();
    setReceivedNotice(null);
    setSendNotice("");
    setFileDragActive(false);
  }, [activeOutgoingRequestId, sessionKey]);

  useEffect(() => {
    const persist = () => {
      const incomingActive = progress.filter(item => item.direction === "incoming" &&
        (item.status === "offered" || item.status === "accepted" || item.status === "sending"));
      const pendingCount = selectedFiles.length + incomingActive.length;
      if (pendingCount < 1) {
        try { window.sessionStorage.removeItem(MANUAL_FILE_RECOVERY_STORAGE_KEY); } catch {}
        return;
      }
      const totalBytes = selectedFiles.reduce((sum, item) => sum + Math.max(0, item.file.size), 0) +
        incomingActive.reduce((sum, item) => sum + Math.max(0, item.size), 0);
      const snapshot = createManualFileRecoverySnapshot(
        Math.min(MAX_QUEUED_FILE_COUNT, pendingCount),
        Math.min(MAX_FILE_TRANSFER_BYTES * MAX_QUEUED_FILE_COUNT, totalBytes));
      const serialized = serializeManualFileRecovery(snapshot);
      if (!serialized) return;
      try { window.sessionStorage.setItem(MANUAL_FILE_RECOVERY_STORAGE_KEY, serialized); } catch {}
    };
    window.addEventListener("pagehide", persist);
    window.addEventListener("beforeunload", persist);
    return () => {
      window.removeEventListener("pagehide", persist);
      window.removeEventListener("beforeunload", persist);
    };
  }, [progress, selectedFiles]);

  useEffect(() => {
    const incomingActive = progress.filter(item => item.direction === "incoming" &&
      (item.status === "offered" || item.status === "accepted" || item.status === "sending"));
    const activeCount = selectedFiles.length + incomingActive.length;
    const activeBytes = selectedFiles.reduce((sum, item) => sum + Math.max(0, item.file.size), 0) +
      incomingActive.reduce((sum, item) => sum + Math.max(0, item.size), 0);
    onRecoveryStateChange?.({
      pendingCount: activeCount > 0 ? activeCount : recoverySnapshot?.pendingCount ?? 0,
      totalBytes: activeBytes > 0 ? activeBytes : recoverySnapshot?.totalBytes ?? 0,
      persisted: recoverySnapshot !== null,
      resendWaiting: resendPending !== null || resendRequest !== null,
    }, sessionKey);
  }, [onRecoveryStateChange, progress, recoverySnapshot, resendPending, resendRequest, selectedFiles, sessionKey]);

  useEffect(() => {
    if (!resendRequest) {
      lastResendRequestKey.current = undefined;
      return;
    }
    const key = resendRequest.requester + ":" + resendRequest.requestId + ":" + resendRequest.name + ":" + resendRequest.size;
    if (lastResendRequestKey.current === key) return;
    lastResendRequestKey.current = key;
    setResendAudit({ ...resendRequest, message: "已收到对方的重发请求；等待用户重新选择文件并手动发送。", at: Date.now() });
  }, [resendRequest]);

  useEffect(() => {
    if (!resendPending) return;
    const abandon = (event: Event) => {
      if (event.type !== "pagehide" && !document.hidden) return;
      if (resendTimerRef.current !== undefined) clearTimeout(resendTimerRef.current);
      resendTimerRef.current = undefined;
      const pending = resendPendingRef.current ?? resendPending;
      if (!pending) return;
      updateResendPending(null);
      setTransferNotice({
        requestId: pending.requestId,
        requester: pending.requester,
        cancelled: true,
        message: "页面已离开，等待已停止；未自动重试。返回后可手动再次要求对方发送。",
      });
      const currentAudit = progress.find(item => item.requestId === pending.requestId && item.requester === pending.requester);
      if (currentAudit) setResendAudit({ ...currentAudit, message: "页面离开后已停止等待；未自动重试。", at: Date.now() });
    };
    document.addEventListener("visibilitychange", abandon);
    window.addEventListener("pagehide", abandon);
    return () => {
      document.removeEventListener("visibilitychange", abandon);
      window.removeEventListener("pagehide", abandon);
    };
  }, [resendPending]);

  useEffect(() => {
    if (!shouldReturnManualFileToRetryQueue(supported, recovering, activeOutgoingRequestId)) return;
    setSelectedFiles(previous => previous.map(item => item.requestId === activeOutgoingRequestId
      ? { ...item, requestId: undefined, retryNotice: "连接已断开；重连后可手动重试或移出队列。" }
      : item));
    setActiveOutgoingRequestId(undefined);
  }, [activeOutgoingRequestId, recovering, supported]);

  function fileSelectionChanged(event: ChangeEvent<HTMLInputElement>) {
    const nextFiles = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    selectFiles(nextFiles);
  }

  function selectFiles(nextFiles: File[]) {
    if (nextFiles.length > 0) clearManualRecoverySnapshot();
    const incomingEntries = nextFiles.map(file => ({ id: nextQueuedFileId.current++, file }));
    const result = appendManualQueueEntries(selectedFiles, incomingEntries, MAX_QUEUED_FILE_COUNT);
    setSelectedFiles(previous => appendManualQueueEntries(previous, incomingEntries, MAX_QUEUED_FILE_COUNT).entries);
    setSendNotice(result.rejectedCount > 0
      ? `队列最多 ${MAX_QUEUED_FILE_COUNT} 个文件，本次加入 ${result.acceptedCount} 个，${result.rejectedCount} 个未加入。`
      : "");
  }

  function handleFileDragOver(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    if (event.dataTransfer.types.includes("Files")) setFileDragActive(true);
  }

  function handleFileDrop(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    setFileDragActive(false);
    const droppedFiles = Array.from(event.dataTransfer.files);
    if (supported && droppedFiles.length > 0) selectFiles(droppedFiles);
  }

  function sendQueuedFile(queuedFile: QueuedFile) {
    if (!supported || outgoingTransferInProgress || queuedFile.file.size > MAX_FILE_TRANSFER_BYTES) return;
    try {
      const requestId = onSend(queuedFile.file);
      if (requestId === undefined) {
        setSendNotice("文件未能提交发送；该文件仍留在队列中，请确认连接状态后重试。");
        return;
      }
      setSelectedFiles(previous => previous.map(item => item.id === queuedFile.id
        ? { ...item, requestId, retryNotice: undefined }
        : item));
      setActiveOutgoingRequestId(requestId);
      setSendNotice(`已提交“${queuedFile.file.name}”发送请求；等待对方确认。`);
    } catch {
      setSendNotice("文件未能提交发送；该文件仍留在队列中，请确认连接状态后重试。");
    }
  }

  function removeQueuedFile(id: number) {
    const remaining = selectedFiles.filter(item => item.id !== id);
    setSelectedFiles(remaining);
    const incomingActive = progress.some(item => item.direction === "incoming" &&
      (item.status === "offered" || item.status === "accepted" || item.status === "sending"));
    if (remaining.length === 0 && !incomingActive) clearManualRecoverySnapshot();
    setSendNotice("");
  }

  function decideOffer(decision: "accept" | "decline") {
    if (!offer || (decision === "accept" && (!supported || !canAccept || !offerWithinLimit))) return;
    try {
      const resolved = decision === "accept" ? onAccept(offer.requestId) : onDecline(offer.requestId);
      setOfferNotice({
        requestId: offer.requestId,
        resolved,
        message: resolved
          ? decision === "accept" ? "已接受文件请求，等待传输开始。" : "已拒绝文件请求。"
          : decision === "accept" ? "接受请求未送达；请确认连接后重试。" : "拒绝请求未送达；请确认连接后重试。",
      });
    } catch {
      setOfferNotice({
        requestId: offer.requestId,
        resolved: false,
        message: decision === "accept" ? "接受请求未送达；请确认连接后重试。" : "拒绝请求未送达；请确认连接后重试。",
      });
    }
  }

  function cancelTransfer(current: ManualFileTransferProgress) {
    try {
      const cancelled = onCancel(current.requestId, current.requester);
      setTransferNotice({
        requestId: current.requestId,
        requester: current.requester,
        cancelled,
        message: cancelled ? "已提交取消请求；等待传输状态更新。" : "取消请求未送达；可确认连接后重试。",
      });
    } catch {
      setTransferNotice({
        requestId: current.requestId,
        requester: current.requester,
        cancelled: false,
        message: "取消请求未送达；可确认连接后重试。",
      });
    }
  }

  function requestResend(current: ManualFileTransferProgress) {
    if (!supported || recovering || resendPendingRef.current || resendPending) return;
    let requested = false;
    try {
      requested = onRequestResend(current);
    } catch {
      requested = false;
    }
    setTransferNotice({
      requestId: current.requestId,
      requester: current.requester,
      cancelled: requested,
      message: requested ? "已通知发送方；等待对方重新选择文件并手动发送。不会自动重发。" : "重发请求未送达；请确认连接后重试。",
    });
    setResendAudit({ ...current, message: requested ? "已发送重发请求；等待对方重新选择并手动发送。" : "重发请求未送达；可手动再次尝试。", at: Date.now() });
    if (!requested) return;
    const pending = { requestId: current.requestId, requester: current.requester, attempt: ++resendAttemptRef.current };
    updateResendPending(pending);
    resendTimerRef.current = setTimeout(() => {
      resendTimerRef.current = undefined;
      const active = resendPendingRef.current;
      if (active?.attempt !== pending.attempt) return;
      updateResendPending(null);
      setTransferNotice({
        requestId: pending.requestId,
        requester: pending.requester,
        cancelled: true,
        message: "等待对方重新发送已超时；可手动再次要求对方发送，不会自动重试。",
      });
      const currentAudit = progress.find(item => item.requestId === pending.requestId && item.requester === pending.requester);
      if (currentAudit) setResendAudit({ ...currentAudit, message: "等待已超时；未自动重试，可手动再次请求。", at: Date.now() });
    }, FILE_RESEND_WAIT_TIMEOUT_MS);
  }

  function cancelResendWait(current: ManualFileTransferProgress) {
    const pending = resendPendingRef.current ?? resendPending;
    if (pending?.requestId !== current.requestId || pending.requester !== current.requester) return;
    if (resendTimerRef.current !== undefined) clearTimeout(resendTimerRef.current);
    resendTimerRef.current = undefined;
    updateResendPending(null);
    setTransferNotice({
      requestId: current.requestId,
      requester: current.requester,
      cancelled: true,
      message: "已停止等待；未自动重试。需要时可再次手动要求对方发送。",
    });
    setResendAudit({ ...current, message: "用户已停止等待；未自动重试。", at: Date.now() });
    if (typeof window !== "undefined") window.setTimeout(() => resendRequestButtonRefs.current.get(resendRequestKey(current))?.focus(), 0);
  }

  function saveReceivedFile() {
    if (!received) return;
    let objectUrl: string | undefined;
    const anchor = document.createElement("a");
    try {
      objectUrl = URL.createObjectURL(received.blob);
      anchor.href = objectUrl;
      anchor.download = safeDownloadName(received.name);
      anchor.rel = "noopener";
      anchor.hidden = true;
      document.body.appendChild(anchor);
      anchor.click();
      setReceivedNotice({ requestId: received.requestId, message: "已请求保存文件；请在下载记录中确认结果。" });
    } catch {
      setReceivedNotice({ requestId: received.requestId, message: "无法启动文件保存；请检查应用权限后重试。" });
    } finally {
      anchor.remove();
      if (objectUrl) window.setTimeout(() => URL.revokeObjectURL(objectUrl as string), 60_000);
    }
  }

  function clearReceivedFile() {
    if (!received) return;
    try {
      onClearReceived(received.requestId);
      setReceivedNotice({ requestId: received.requestId, message: "已移除接收文件。" });
    } catch {
      setReceivedNotice({ requestId: received.requestId, message: "无法移除接收文件；请重试。" });
    }
  }

  if (!supported && selectedFiles.length === 0 && !offer && progress.length === 0 && !received && !resendRequest && !recoverySnapshot && !recoveryClearNotice) return null;

  return <section className="field-hint manual-file-transfer" aria-label="手动文件传输">
    <h3>手动文件传输</h3>
    <p className="field-hint">每个文件上限为 {formatByteCount(MAX_FILE_TRANSFER_BYTES)}（{MAX_FILE_TRANSFER_BYTES.toLocaleString()} 字节）。选择文件不会发送；每次点击对应文件的“发送此文件”后才会提交。</p>
    {recoverySnapshot && <section className="field-hint" role="status" aria-live="polite" aria-label="文件传输恢复提示">
      <p>检测到上次页面离开前有 {recoverySnapshot.pendingCount} 个未完成文件项（约 {formatByteCount(recoverySnapshot.totalBytes)}）。这里只恢复脱敏计数；旧会话、文件内容和传输请求均已清除，不会自动重连或重发。</p>
      <div className="hero-actions">
        <button type="button" className="secondary-action" disabled={!supported} onClick={() => { clearManualRecoverySnapshot(); setSendNotice("请重新选择文件；选择后仍需点击“发送此文件”，不会自动发送。"); fileInputRef.current?.click(); }}>重新选择文件</button>
        <button type="button" className="secondary-action" onClick={() => clearManualRecoverySnapshot("已清除本机文件传输恢复提示；当前连接和会话未受影响，不会自动重连或重发。")}>清除恢复提示</button>
      </div>
      {!supported && <p className="field-hint">当前文件传输通道不可用；恢复后仍需你手动选择文件并发起发送。</p>}
    </section>}
    {recoveryClearNotice && <p className="field-hint" role="status" aria-live="polite">{recoveryClearNotice}</p>}
    {!supported && <p className="field-hint" role="status" aria-live="polite">{recovering ? "文件传输暂时暂停；当前请求保留在本次会话中，等待连接恢复，不会自动创建新请求。" : "文件传输通道当前不可用；已选文件不会发送，重连后可继续手动处理队列。"}</p>}
    <section className={`field-hint manual-file-drop${fileDragActive ? " is-dragging" : ""}`} onDragEnter={handleFileDragOver} onDragOver={handleFileDragOver} onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFileDragActive(false); }} onDrop={handleFileDrop} aria-label="选择发送文件">
      <label>选择要发送的文件
        <input ref={fileInputRef} type="file" multiple disabled={!supported} onChange={fileSelectionChanged} />
      </label>
      <p className="field-hint">也可以将文件拖到此区域选择；最多 {MAX_QUEUED_FILE_COUNT} 个，每个文件都需单独点击发送，不会自动发送。</p>
      {resendRequest && <div className="field-hint" role="status" aria-live="polite">
        <p>对方要求重新发送“{resendRequest.name}”。为避免复用旧会话或旧内容，请重新选择文件，再点击“发送此文件”。</p>
        <button type="button" className="secondary-action" disabled={!supported} onClick={() => { clearManualRecoverySnapshot(); setSelectedFiles([]); setResendAudit({ ...resendRequest, message: "已确认重发请求；旧队列已清除，等待重新选择文件。", at: Date.now() }); onClearResendRequest(); setSendNotice("请重新选择文件；选择后仍需点击“发送此文件”，不会自动发送。"); fileInputRef.current?.click(); }}>重新选择文件</button>
      </div>}
      {resendAudit && <p className="field-hint" role="status" aria-live="polite">重发记录：{resendAudit.message}（{resendAudit.name}，{formatByteCount(resendAudit.size)}；{new Date(resendAudit.at).toLocaleTimeString()}）</p>}
    </section>
    {selectedFiles.length > 0 && <section className="field-hint" aria-label="待发送文件队列">
      <h4>待发送文件（{selectedFiles.length}）</h4>
      {selectedFiles.map(queuedFile => {
        const withinLimit = queuedFile.file.size <= MAX_FILE_TRANSFER_BYTES;
        return <div className="manual-file-queue-item" key={queuedFile.id}>
          <span>{queuedFile.file.name}（{formatByteCount(queuedFile.file.size)}）</span>
          {!withinLimit && <span role="alert">文件超过 32 MiB 上限，无法发送。</span>}
          {queuedFile.retryNotice && <span role="alert">{queuedFile.retryNotice}</span>}
          {queuedFile.requestId !== undefined && <span role="status">请求已提交；等待传输结果。</span>}
          <button type="button" className="secondary-action" disabled={!supported || !withinLimit || outgoingTransferInProgress || queuedFile.requestId !== undefined} onClick={() => sendQueuedFile(queuedFile)}>{queuedFile.retryNotice ? "手动重试此文件" : "发送此文件"}</button>
          <button type="button" className="secondary-action" onClick={() => removeQueuedFile(queuedFile.id)}>移出队列</button>
        </div>;
      })}
      {outgoingTransferInProgress && <p className="field-hint" role="status">当前有一个文件正在发送或等待对方确认；完成、取消或失败后可继续发送队列。</p>}
    </section>}
    {sendNotice && <p className="field-hint" role="status" aria-live="polite">{sendNotice}</p>}

    {offer && <section className="field-hint" aria-label="收到文件请求">
      <h4>收到{roleLabel(offer.requester)}的文件请求</h4>
      <p>文件：{offer.name}</p>
      <p>类型：{offer.mimeType || "未知"}；大小：{formatByteCount(offer.size)}</p>
      {!offerWithinLimit && <p className="field-hint" role="alert">文件大小无效或超过 32 MiB 上限，不能接受；可以明确拒绝。</p>}
      {!supported && <p className="field-hint" role="status">当前连接尚不支持文件传输；接受不可用。</p>}
      {!canAccept && <p className="field-hint" role="status">已有一个未移除的接收文件；请先保存或移除它，再接受下一份。</p>}
      <div className="hero-actions">
        <button type="button" className="secondary-action" disabled={!supported || !canAccept || !offerWithinLimit || (offerNotice?.requestId === offer.requestId && offerNotice.resolved)} onClick={() => decideOffer("accept")}>接受文件</button>
        <button type="button" className="secondary-action" disabled={offerNotice?.requestId === offer.requestId && offerNotice.resolved} onClick={() => decideOffer("decline")}>拒绝文件</button>
      </div>
      {offerNotice?.requestId === offer.requestId && <p className="field-hint" role={offerNotice.resolved ? "status" : "alert"} aria-live="polite">{offerNotice.message}</p>}
    </section>}

    {progress.map(current => {
      const totalBytes = Number.isFinite(current.size) ? Math.max(0, current.size) : 0;
      const transferredBytes = Number.isFinite(current.transferredBytes)
        ? Math.max(0, Math.min(current.transferredBytes, totalBytes || Math.max(0, current.transferredBytes)))
        : 0;
      const canCancel = current.status === "offered" || current.status === "accepted" || current.status === "sending";
      const canRequestResend = current.direction === "incoming" && (current.status === "cancelled" || current.status === "expired");
      const resendWaiting = resendPending?.requestId === current.requestId && resendPending.requester === current.requester;
      const anotherResendWaiting = resendPending !== null && !resendWaiting;
      const noticeMatches = transferNotice?.requestId === current.requestId && transferNotice.requester === current.requester;
      return <section key={`${current.requester}-${current.requestId}`} className="field-hint" aria-label="文件传输状态" aria-live="polite">
        <h4>文件传输：{current.failureReason === "receiver_not_retained" ? "接收方未能留存文件" : current.failureReason === "integrity_mismatch" ? "文件完整性校验失败" : current.failureReason === "integrity_unavailable" ? "文件完整性校验不可用" : current.status === "sending" && current.direction === "incoming" ? "正在接收" : current.status === "accepted" && current.direction === "outgoing" && transferredBytes === totalBytes ? "已发送，等待接收确认" : FILE_TRANSFER_STATUS_LABELS[current.status]}</h4>
        {current.status === "cancelled" && <p className="field-hint" role="status">{current.direction === "outgoing" ? "传输已取消；发送方可在待发送队列中手动重试，不会自动重发旧请求。" : "对方已取消传输；如需继续，请让对方重新手动发送文件。"}</p>}
        {current.status === "expired" && <p className="field-hint" role="status">请求已过期；{current.direction === "outgoing" ? "发送方可在待发送队列中手动重试。" : "请让对方重新手动发送文件。"} 不会自动重发。</p>}
        {current.direction === "incoming" && current.status === "failed" && <p className="field-hint" role="alert">文件未能完整接收，未确认传输完成；请检查连接后，让发送方在队列中手动重试。</p>}
        <p>方向：{current.direction === "outgoing" ? `发送给${recipientLabel}` : "接收"}；请求方：{roleLabel(current.requester)}</p>
        <p>{formatByteCount(transferredBytes)} / {formatByteCount(totalBytes)}</p>
        {totalBytes > 0 && <progress max={totalBytes} value={transferredBytes} aria-label="文件传输进度" />}
        {canCancel && <button type="button" className="secondary-action" disabled={noticeMatches && transferNotice.cancelled} onClick={() => cancelTransfer(current)}>取消传输</button>}
        {canRequestResend && <button
          type="button"
          className="secondary-action"
          aria-disabled={!supported || recovering || resendPending !== null}
          aria-busy={resendWaiting}
          ref={element => { const key = resendRequestKey(current); if (element) resendRequestButtonRefs.current.set(key, element); else resendRequestButtonRefs.current.delete(key); }}
          onClick={() => requestResend(current)}
        >{resendWaiting ? "处理中：等待对方重新发送…" : anotherResendWaiting ? "另一个重发请求处理中" : noticeMatches && !transferNotice.cancelled ? "重发未送达；可手动重试" : noticeMatches && transferNotice.cancelled ? "已取消等待；可再次要求对方重新发送" : "要求对方重新发送"}</button>}
        {resendWaiting && <p className="field-hint" {...recoveryOperationLiveRegion("pending")}>重发请求已发出，正在等待发送方重新选择并手动发送；不会自动重发。你可以停止等待。</p>}
        {anotherResendWaiting && canRequestResend && <p className="field-hint" role="status">另一条重发请求正在处理中；本条暂不可操作。</p>}
        {resendWaiting && <button type="button" className="secondary-action" onClick={() => cancelResendWait(current)}>停止等待</button>}
        {noticeMatches && <p className="field-hint" {...recoveryOperationLiveRegion(transferNotice.cancelled ? "cancelled" : "retryable")}>{transferNotice.message}</p>}
      </section>;
    })}

    {received && <section className="field-hint" aria-label="已接收文件">
      <h4>文件已接收</h4>
      <p>{received.name}（{received.mimeType || "未知类型"}，{formatByteCount(received.blob.size)}）</p>
      <p>文件不会自动保存；点击下方按钮后才会请求下载。</p>
      <div className="hero-actions">
        <button type="button" className="secondary-action" onClick={saveReceivedFile}>保存文件</button>
        <button type="button" className="secondary-action" onClick={clearReceivedFile}>移除接收文件</button>
      </div>
      {receivedNotice?.requestId === received.requestId && <p className="field-hint" role="status" aria-live="polite">{receivedNotice.message}</p>}
    </section>}
  </section>;
}

function roleLabel(requester: ManualFileTransferRole) {
  return requester === "host" ? "主机" : "控制端";
}

function formatByteCount(byteLength: number) {
  const safeByteLength = Number.isFinite(byteLength) ? Math.max(0, Math.trunc(byteLength)) : 0;
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let scaledLength = safeByteLength;
  let unitIndex = 0;
  while (scaledLength >= 1024 && unitIndex < units.length - 1) {
    scaledLength /= 1024;
    unitIndex += 1;
  }
  const precision = unitIndex === 0 || scaledLength >= 10 ? 0 : 1;
  return `${scaledLength.toFixed(precision)} ${units[unitIndex]}`;
}

function safeDownloadName(metadataName: string) {
  const lastPathPart = metadataName.replace(/\\/g, "/").split("/").pop() ?? "";
  const cleanedName = lastPathPart
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_")
    .trim()
    .replace(/[. ]+$/g, "")
    .slice(0, 240);
  if (!cleanedName || cleanedName === "." || cleanedName === "..") return "received-file";
  const fileStem = cleanedName.split(".", 1)[0];
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(fileStem)) return `_${cleanedName}`;
  return cleanedName;
}
