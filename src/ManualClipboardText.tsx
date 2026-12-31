import { useEffect, useRef, useState, type FormEvent } from "react";
import { MAX_CLIPBOARD_TRANSFER_BYTES, validClipboardTransferText } from "./clipboardTransfer";
import { readManualClipboardText } from "./manualClipboardRead";
import type { ClipboardTextDecision, ClipboardTextProposal } from "./clipboardTransfer";
import { ClipboardSyncPoller, shouldResetClipboardConsent, shouldRunClipboardSync, type ClipboardSyncStatus } from "./clipboardSync";

type ComposerProps = {
  supported: boolean;
  recipientLabel: string;
  fieldLabel: string;
  onSend: (text: string) => number | undefined;
  result: string;
};

type InboundProposalProps = {
  proposal: ClipboardTextProposal | null;
  senderLabel: string;
  proposalNotice?: string;
  onDecision: (requestId: number, decision: ClipboardTextDecision) => boolean;
  onCopied?: () => void;
  onDismiss: () => void;
};

type ReceivedClipboardProposalProps = Omit<InboundProposalProps, "proposal"> & {
  proposal: ClipboardTextProposal;
  autoCopy?: boolean;
  onAutoCopied?: (text: string) => void;
};

type ControllerProps = ComposerProps & InboundProposalProps & { mode: "controller" };
type HostProps = ComposerProps & InboundProposalProps & { mode: "host" };

type ManualClipboardTextProps = (ControllerProps | HostProps) & { recovering?: boolean; sessionKey?: string };

export function ManualClipboardText(props: ManualClipboardTextProps) {
  const [syncEnabled, setSyncEnabled] = useState(false);
  const [autoApplyEnabled, setAutoApplyEnabled] = useState(false);
  const [consentSessionKey, setConsentSessionKey] = useState(props.sessionKey);
  const consentSessionCurrent = consentSessionKey === props.sessionKey;
  const [sessionResetNotice, setSessionResetNotice] = useState("");
  const [syncNotice, setSyncNotice] = useState("");
  const syncRef = useRef<ClipboardSyncPoller | null>(null);
  const lastObservedSyncTextRef = useRef<string | undefined>(undefined);
  const sendRef = useRef(props.onSend);
  sendRef.current = props.onSend;

  useEffect(() => {
    if (!shouldResetClipboardConsent(consentSessionKey, props.sessionKey)) return;
    syncRef.current?.stop();
    syncRef.current = null;
    lastObservedSyncTextRef.current = undefined;
    setSyncEnabled(false);
    setAutoApplyEnabled(false);
    setSyncNotice("");
    setSessionResetNotice("会话已更换；自动读取和自动写入剪贴板的授权已清除，需要在新会话中重新手动开启。");
    setConsentSessionKey(props.sessionKey);
  }, [consentSessionKey, props.sessionKey]);

  useEffect(() => {
    if (!consentSessionCurrent || !syncEnabled || !props.supported) {
      syncRef.current?.stop();
      syncRef.current = null;
      if (!syncEnabled) lastObservedSyncTextRef.current = undefined;
      if (!consentSessionCurrent) setSyncNotice("会话已更换；自动读取和自动写入剪贴板的授权已清除。");
      else if (syncEnabled && !props.supported) setSyncNotice(props.recovering
        ? "连接正在恢复；剪贴板同步暂时暂停，恢复后只发送新的文本变化。"
        : "等待文本传输支持；同步尚未启动。");
      return;
    }
    const poller = new ClipboardSyncPoller({
      read: async () => {
        if (!navigator.clipboard?.readText) throw new Error("clipboard_unavailable");
        return navigator.clipboard.readText();
      },
      send: text => sendRef.current(text),
      onStatus: status => setSyncNotice(clipboardSyncStatusMessage(status)),
    });
    if (lastObservedSyncTextRef.current !== undefined) poller.ignoreText(lastObservedSyncTextRef.current);
    syncRef.current = poller;
    const updateForegroundSync = () => {
      if (!shouldRunClipboardSync(true, props.supported, document.visibilityState !== "hidden", document.hasFocus())) {
        poller.stop();
        setSyncNotice(document.visibilityState === "hidden"
          ? "窗口已隐藏，已暂停读取本机剪贴板；回到前台后恢复。"
          : "应用窗口未聚焦，已暂停读取本机剪贴板；重新聚焦后恢复。");
      } else {
        setSyncNotice("应用窗口已回到前台，恢复读取本机剪贴板。");
        poller.start();
      }
    };
    const onPageHide = () => {
      poller.stop();
      setSyncNotice("页面已离开，已暂停读取本机剪贴板；返回后按当前开关状态恢复。未自动发送迟到读取结果。");
    };
    document.addEventListener("visibilitychange", updateForegroundSync);
    window.addEventListener("blur", updateForegroundSync);
    window.addEventListener("focus", updateForegroundSync);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", updateForegroundSync);
    updateForegroundSync();
    return () => {
      document.removeEventListener("visibilitychange", updateForegroundSync);
      window.removeEventListener("blur", updateForegroundSync);
      window.removeEventListener("focus", updateForegroundSync);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", updateForegroundSync);
      poller.stop();
      const lastObservedText = poller.getLastObservedText();
      if (lastObservedText !== undefined) lastObservedSyncTextRef.current = lastObservedText;
      if (syncRef.current === poller) syncRef.current = null;
    };
  }, [consentSessionCurrent, props.recovering, props.sessionKey, props.supported, syncEnabled]);

  return <>
    <ClipboardTextComposer key={props.sessionKey} supported={props.supported} recipientLabel={props.recipientLabel} fieldLabel={props.fieldLabel}
      onSend={props.onSend} result={props.result} syncEnabled={consentSessionCurrent && syncEnabled}
      onSyncEnabledChange={enabled=>{if(consentSessionCurrent){setSyncEnabled(enabled);if(enabled)setSessionResetNotice("");}}}
      syncNotice={syncNotice} />
    {sessionResetNotice && <p className="field-hint" role="status" aria-live="polite">{sessionResetNotice}</p>}
    {props.proposalNotice && <p className="field-hint" role="status" aria-live="polite">{props.proposalNotice}</p>}
    {props.proposal && <ReceivedClipboardProposal proposal={props.proposal} senderLabel={props.senderLabel}
      onDecision={props.onDecision} onCopied={props.onCopied} onDismiss={props.onDismiss}
      autoCopy={consentSessionCurrent && autoApplyEnabled} onAutoCopied={text => syncRef.current?.ignoreText(text)} />}
    <label className="check-row clipboard-sync-toggle">
      <span><strong>收到文本后自动写入本机剪贴板</strong><small>仅在你开启此选项后生效；关闭时仍可逐条点击“复制到这台电脑”。</small></span>
      <input type="checkbox" role="switch" checked={consentSessionCurrent && autoApplyEnabled} onChange={event => {if(!consentSessionCurrent)return;setAutoApplyEnabled(event.target.checked);if(event.target.checked)setSessionResetNotice("");}} />
    </label>
  </>;
}

function clipboardSyncStatusMessage(status: ClipboardSyncStatus): string {
  if (status === "reading") return "正在读取本机剪贴板；只会发送检测到的新文本。";
  if (status === "synced") return "新的本机剪贴板文本已发送；对端仍按其同意设置处理。";
  if (status === "empty") return "本机剪贴板为空，未发送空文本。";
  if (status === "too_large") return "本机剪贴板文本超过 " + MAX_CLIPBOARD_TRANSFER_BYTES + " UTF-8 字节，未发送。";
  if (status === "waiting") return "文本暂未发送；连接或发送队列未就绪，稍后会再次尝试。";
  if (status === "unavailable") return "无法读取本机剪贴板；请检查权限，或关闭同步后手动发送。";
  return "剪贴板同步已关闭。";
}

function ClipboardTextComposer({ supported, recipientLabel, fieldLabel, onSend, result, syncEnabled, onSyncEnabledChange, syncNotice }: ComposerProps & {
  syncEnabled: boolean;
  onSyncEnabledChange: (enabled: boolean) => void;
  syncNotice: string;
}) {
  const [text, setText] = useState("");
  const [submittedText, setSubmittedText] = useState<string | null>(null);
  const [clipboardReadNotice, setClipboardReadNotice] = useState("");
  const clipboardReadGeneration = useRef(0);
  const byteLength = new TextEncoder().encode(text).byteLength;
  const valid = validClipboardTransferText(text);

  useEffect(() => {
    const invalidateClipboardRead = () => { clipboardReadGeneration.current++; };
    window.addEventListener("pagehide", invalidateClipboardRead);
    return () => {
      window.removeEventListener("pagehide", invalidateClipboardRead);
      clipboardReadGeneration.current++;
    };
  }, []);

  function preventFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    event.stopPropagation();
  }

  function sendClicked() {
    if (!supported || !valid) return;
    onSend(text);
    setSubmittedText(text);
  }

  async function readLocalClipboard() {
    const operation = ++clipboardReadGeneration.current;
    setClipboardReadNotice("等待系统剪贴板权限；读取后不会自动发送。");
    let readText: (() => Promise<string>) | undefined;
    try {
      const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
      if (clipboard && typeof clipboard.readText === "function") readText = () => clipboard.readText();
    } catch {
    }
    const result = await readManualClipboardText(readText);
    if (operation !== clipboardReadGeneration.current) return;
    if (result.status === "read") {
      setText(result.text);
      setSubmittedText(null);
      const bytes = new TextEncoder().encode(result.text).byteLength;
      setClipboardReadNotice(`已填入 ${bytes} 个 UTF-8 字节到草稿；检查预览后仍需点击“发送文本”。`);
    } else if (result.status === "empty") {
      setText("");
      setSubmittedText(null);
      setClipboardReadNotice("本机剪贴板为空，草稿已清空；未发送任何内容。");
    } else if (result.status === "unavailable") {
      setClipboardReadNotice("当前环境不支持读取剪贴板；可以手动粘贴到文本框。未发送任何内容。");
    } else if (result.status === "too_large") {
      setClipboardReadNotice(`本机剪贴板文本超过 ${MAX_CLIPBOARD_TRANSFER_BYTES} UTF-8 字节上限，未填入草稿、未发送。请先复制较短片段。`);
    } else {
      setClipboardReadNotice("未能读取本机剪贴板；请检查系统权限或手动粘贴。未发送任何内容。");
    }
  }

  return <section className="field-hint manual-clipboard-text" aria-label="手动发送文本">
    <h3>手动发送文本</h3>
    <form noValidate onSubmit={preventFormSubmit}>
      <label>{fieldLabel}
        <textarea rows={4} value={text} onChange={event => { clipboardReadGeneration.current++; setText(event.target.value); setSubmittedText(null); setClipboardReadNotice(""); }} />
      </label>
      <p className="field-hint">{byteLength} / {MAX_CLIPBOARD_TRANSFER_BYTES} UTF-8 字节。可点击读取本机剪贴板到草稿；只有再点击“发送文本”后才会传输。</p>
      <button type="button" className="secondary-action" onClick={() => void readLocalClipboard()}>读取本机剪贴板并预览</button>
      {clipboardReadNotice && <p className="field-hint" role="status" aria-live="polite">{clipboardReadNotice}</p>}
      {text.length > 0 && !valid && <p className="field-hint" role="alert">{byteLength > MAX_CLIPBOARD_TRANSFER_BYTES ? "文本超过 4096 UTF-8 字节，无法发送。" : "文本为空或包含不支持的字符，无法发送。"}</p>}
      {!supported && <p className="field-hint" role="status">等待连接及{recipientLabel}文本传输支持；支持前无法发送。</p>}
      <button type="submit" className="secondary-action" disabled={!supported || !valid} onClick={sendClicked}>发送文本</button>
      <label className="check-row clipboard-sync-toggle">
        <span><strong>自动同步本机剪贴板的新文本</strong><small>仅本机显式开启后读取；不会自动连接、改服务地址或发送空文本。</small></span>
        <input type="checkbox" role="switch" checked={syncEnabled} disabled={!supported} onChange={event => onSyncEnabledChange(event.target.checked)} />
      </label>
      {syncEnabled && syncNotice && <p className="field-hint" role="status" aria-live="polite">{syncNotice}</p>}
    </form>
    {submittedText === text && result && <p className="field-hint" role="status" aria-live="polite">{result}</p>}
  </section>;
}

function ReceivedClipboardProposal({ proposal, senderLabel, onDecision, onCopied, onDismiss, autoCopy = false, onAutoCopied }: ReceivedClipboardProposalProps) {
  const [copiedRequestId, setCopiedRequestId] = useState<number>();
  const [notifiedCopyRequestId, setNotifiedCopyRequestId] = useState<number>();
  const [copyError, setCopyError] = useState("");
  const copySucceeded = copiedRequestId === proposal.requestId;
  const copyNotified = notifiedCopyRequestId === proposal.requestId;

  useEffect(() => {
    setCopyError("");
    setCopiedRequestId(undefined);
    setNotifiedCopyRequestId(undefined);
  }, [proposal.requestId]);

  useEffect(() => {
    if (!autoCopy) return;
    void copyToThisComputer(true);
  }, [autoCopy, proposal.requestId]);

  async function copyToThisComputer(isAutomatic = false) {
    setCopyError("");
    if (copySucceeded) {
      if (onDecision(proposal.requestId, "copied")) setNotifiedCopyRequestId(proposal.requestId);
      else setCopyError("已复制，但结果通知未送达；请检查连接后重试。");
      return;
    }
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard_unavailable");
      await navigator.clipboard.writeText(proposal.text);
      setCopiedRequestId(proposal.requestId);
      onCopied?.();
      if (isAutomatic) onAutoCopied?.(proposal.text);
    } catch {
      onDecision(proposal.requestId, "copy_failed");
      setCopyError("复制失败，请检查剪贴板权限后重试。");
      return;
    }
    if (onDecision(proposal.requestId, "copied")) setNotifiedCopyRequestId(proposal.requestId);
    else setCopyError("已复制，但结果通知未送达；请检查连接后重试。");
  }

  function declineProposal() {
    if (copySucceeded) {
      if (!copyNotified && !onDecision(proposal.requestId, "copied")) {
        setCopyError("复制结果未送达，请检查连接后重试。");
        return;
      }
      onDismiss();
      return;
    }
    if (onDecision(proposal.requestId, "declined")) onDismiss();
    else setCopyError("拒绝结果未送达，请检查连接后重试。");
  }

  return <section className="field-hint manual-clipboard-text" aria-label={`收到${senderLabel}发送的文本`}>
    <h3>收到{senderLabel}发送的文本</h3>
    <p>{senderLabel}已主动发送这段文本。只有点击“复制到这台电脑”后，才会写入本机剪贴板。</p>
    <label>文本内容（只读）<textarea rows={4} readOnly value={proposal.text} /></label>
    <div className="hero-actions">
      <button type="button" className="secondary-action" disabled={copySucceeded && copyNotified} onClick={() => void copyToThisComputer()}>{copySucceeded ? copyNotified ? "已复制" : "重试发送复制结果" : "复制到这台电脑"}</button>
      <button type="button" className="secondary-action" onClick={declineProposal}>{copySucceeded ? "关闭提案" : "拒绝并关闭"}</button>
    </div>
    {copySucceeded && <p className="field-hint" role="status" aria-live="polite">已复制到这台电脑。现在可以关闭提案。</p>}
    {copyError && <p className="field-hint" role="alert">{copyError}</p>}
  </section>;
}
