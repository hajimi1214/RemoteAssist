import { useState, type ChangeEvent, type DragEvent } from "react";
import type { ManualFileOffer as CoreOffer, ManualFileProgress as CoreProgress, ManualFileRole, ManualReceivedFile } from "./manualFileTransfer";

const MAX_FILE_TRANSFER_BYTES = 32 * 1024 * 1024;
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

export type ManualFileTransferProps = {
  supported: boolean;
  recipientLabel: string;
  onSend: (file: File) => number | undefined;
  onAccept: (requestId: number) => boolean;
  onDecline: (requestId: number) => boolean;
  onCancel: (requestId: number, requester: ManualFileTransferRole) => boolean;
  offer: ManualFileTransferOffer | null;
  progress: ManualFileTransferProgress[];
  received: ManualFileTransferReceived | null;
  onClearReceived: (requestId: number) => void;
};

type OfferNotice = { requestId: number; message: string; resolved: boolean };
type TransferNotice = { requestId: number; requester: ManualFileTransferRole; message: string; cancelled: boolean };
type ReceivedNotice = { requestId: number; message: string };

export function ManualFileTransfer({
  supported = false,
  recipientLabel,
  onSend,
  onAccept,
  onDecline,
  onCancel,
  offer = null,
  progress = [],
  received = null,
  onClearReceived,
}: ManualFileTransferProps) {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [sendNotice, setSendNotice] = useState("");
  const [offerNotice, setOfferNotice] = useState<OfferNotice | null>(null);
  const [transferNotice, setTransferNotice] = useState<TransferNotice | null>(null);
  const [receivedNotice, setReceivedNotice] = useState<ReceivedNotice | null>(null);
  const [fileDragActive, setFileDragActive] = useState(false);
  const selectedFileWithinLimit = selectedFile !== null && selectedFile.size <= MAX_FILE_TRANSFER_BYTES;
  const offerWithinLimit = offer !== null && Number.isSafeInteger(offer.size) && offer.size > 0 && offer.size <= MAX_FILE_TRANSFER_BYTES;

  function fileSelectionChanged(event: ChangeEvent<HTMLInputElement>) {
    const nextFile = event.currentTarget.files?.[0] ?? null;
    event.currentTarget.value = "";
    selectFile(nextFile);
  }

  function selectFile(nextFile: File | null) {
    setSelectedFile(nextFile);
    setSendNotice("");
  }

  function handleFileDragOver(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    if (event.dataTransfer.types.includes("Files")) setFileDragActive(true);
  }

  function handleFileDrop(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    setFileDragActive(false);
    if (supported) selectFile(event.dataTransfer.files[0] ?? null);
  }

  function sendSelectedFile() {
    if (!selectedFile || !selectedFileWithinLimit || !supported) return;
    try {
      const requestId = onSend(selectedFile);
      setSendNotice(requestId === undefined
        ? "文件未能提交发送，请确认连接状态后重试。"
        : "已提交发送请求；等待对方确认。");
    } catch {
      setSendNotice("文件未能提交发送，请确认连接状态后重试。");
    }
  }

  function decideOffer(decision: "accept" | "decline") {
    if (!offer || (decision === "accept" && (!supported || !offerWithinLimit))) return;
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

  return <section className="field-hint manual-file-transfer" aria-label="手动文件传输">
    <h3>手动文件传输</h3>
    <p className="field-hint">单个文件上限为 {formatByteCount(MAX_FILE_TRANSFER_BYTES)}（{MAX_FILE_TRANSFER_BYTES.toLocaleString()} 字节）。选择文件不会发送；只有点击“发送文件”后才会提交。</p>
    {!supported && <p className="field-hint" role="status" aria-live="polite">当前连接尚不支持文件传输。</p>}
    <section className={`field-hint manual-file-drop${fileDragActive ? " is-dragging" : ""}`} onDragEnter={handleFileDragOver} onDragOver={handleFileDragOver} onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFileDragActive(false); }} onDrop={handleFileDrop} aria-label="选择发送文件">
      <label>选择要发送的文件
        <input type="file" disabled={!supported} onChange={fileSelectionChanged} />
      </label>
      <p className="field-hint">也可以将文件拖到此区域选择；拖放只会选中文件，不会自动发送。</p>
    </section>
    {selectedFile && <p className="field-hint">已选择：{selectedFile.name}（{formatByteCount(selectedFile.size)}）</p>}
    {selectedFile && !selectedFileWithinLimit && <p className="field-hint" role="alert">文件超过 32 MiB 上限，无法发送。</p>}
    <button type="button" className="secondary-action" disabled={!supported || !selectedFileWithinLimit} onClick={sendSelectedFile}>发送文件</button>
    {sendNotice && <p className="field-hint" role="status" aria-live="polite">{sendNotice}</p>}

    {offer && <section className="field-hint" aria-label="收到文件请求">
      <h4>收到{roleLabel(offer.requester)}的文件请求</h4>
      <p>文件：{offer.name}</p>
      <p>类型：{offer.mimeType || "未知"}；大小：{formatByteCount(offer.size)}</p>
      {!offerWithinLimit && <p className="field-hint" role="alert">文件大小无效或超过 32 MiB 上限，不能接受；可以明确拒绝。</p>}
      {!supported && <p className="field-hint" role="status">当前连接尚不支持文件传输；接受不可用。</p>}
      <div className="hero-actions">
        <button type="button" className="secondary-action" disabled={!supported || !offerWithinLimit || (offerNotice?.requestId === offer.requestId && offerNotice.resolved)} onClick={() => decideOffer("accept")}>接受文件</button>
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
      const noticeMatches = transferNotice?.requestId === current.requestId && transferNotice.requester === current.requester;
      return <section key={`${current.requester}-${current.requestId}`} className="field-hint" aria-label="文件传输状态" aria-live="polite">
        <h4>文件传输：{current.status === "sending" && current.direction === "incoming" ? "正在接收" : current.status === "accepted" && current.direction === "outgoing" && transferredBytes === totalBytes ? "已发送，等待接收确认" : FILE_TRANSFER_STATUS_LABELS[current.status]}</h4>
        <p>方向：{current.direction === "outgoing" ? `发送给${recipientLabel}` : "接收"}；请求方：{roleLabel(current.requester)}</p>
        <p>{formatByteCount(transferredBytes)} / {formatByteCount(totalBytes)}</p>
        {totalBytes > 0 && <progress max={totalBytes} value={transferredBytes} aria-label="文件传输进度" />}
        {canCancel && <button type="button" className="secondary-action" disabled={noticeMatches && transferNotice.cancelled} onClick={() => cancelTransfer(current)}>取消传输</button>}
        {noticeMatches && <p className="field-hint" role={transferNotice.cancelled ? "status" : "alert"} aria-live="polite">{transferNotice.message}</p>}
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
