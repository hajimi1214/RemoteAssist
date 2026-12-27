import { useEffect, useState, type FormEvent } from "react";
import { MAX_CLIPBOARD_TRANSFER_BYTES, validClipboardTransferText } from "./clipboardTransfer";
import type { ClipboardTextProposal } from "./clipboardTransfer";

type ControllerProps = {
  mode: "controller";
  supported: boolean;
  onSend: (text: string) => number | undefined;
  result: string;
};

type HostProps = {
  mode: "host";
  proposal: ClipboardTextProposal;
  onCopied: () => void;
  onDismiss: () => void;
};

type ManualClipboardTextProps = ControllerProps | HostProps;

export function ManualClipboardText(props: ManualClipboardTextProps) {
  if (props.mode === "host") return <HostClipboardText {...props} />;
  return <ControllerClipboardText {...props} />;
}

function ControllerClipboardText({ supported, onSend, result }: ControllerProps) {
  const [text, setText] = useState("");
  const [submittedText, setSubmittedText] = useState<string | null>(null);
  const byteLength = new TextEncoder().encode(text).byteLength;
  const valid = validClipboardTransferText(text);

  function preventFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    event.stopPropagation();
  }

  function sendClicked() {
    if (!supported || !valid) return;
    onSend(text);
    setSubmittedText(text);
  }

  return <section className="field-hint manual-clipboard-text" aria-label="手动发送文本">
    <h3>手动发送文本</h3>
    <form noValidate onSubmit={preventFormSubmit}>
      <label>发送给对方电脑的文本
        <textarea rows={4} value={text} onChange={event => { setText(event.target.value); setSubmittedText(null); }} />
      </label>
      <p className="field-hint">{byteLength} / {MAX_CLIPBOARD_TRANSFER_BYTES} UTF-8 字节。只有点击“发送文本”后才会发送；不会自动读取本机剪贴板。</p>
      {text.length > 0 && !valid && <p className="field-hint" role="alert">{byteLength > MAX_CLIPBOARD_TRANSFER_BYTES ? "文本超过 4096 UTF-8 字节，无法发送。" : "文本为空或包含不支持的字符，无法发送。"}</p>}
      {!supported && <p className="field-hint" role="status">等待连接及对端文本传输支持；支持前无法发送。</p>}
      <button type="submit" className="secondary-action" disabled={!supported || !valid} onClick={sendClicked}>发送文本</button>
    </form>
    {submittedText === text && result && <p className="field-hint" role="status" aria-live="polite">{result}</p>}
  </section>;
}

function HostClipboardText({ proposal, onCopied, onDismiss }: HostProps) {
  const [copiedRequestId, setCopiedRequestId] = useState<number>();
  const [copyError, setCopyError] = useState("");
  const copySucceeded = copiedRequestId === proposal.requestId;

  useEffect(() => {
    setCopyError("");
    setCopiedRequestId(undefined);
  }, [proposal.requestId]);

  async function copyToThisComputer() {
    setCopyError("");
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard_unavailable");
      await navigator.clipboard.writeText(proposal.text);
      setCopiedRequestId(proposal.requestId);
      onCopied();
    } catch {
      setCopyError("复制失败，请检查剪贴板权限后重试。");
    }
  }

  return <section className="field-hint manual-clipboard-text" aria-label="收到的远端文本">
    <h3>收到远端文本</h3>
    <p>对方已主动发送这段文本。只有点击下方按钮后，才会复制到这台电脑。</p>
    <label>文本内容（只读）<textarea rows={4} readOnly value={proposal.text} /></label>
    <div className="hero-actions">
      <button type="button" className="secondary-action" onClick={() => void copyToThisComputer()}>复制到这台电脑</button>
      <button type="button" className="secondary-action" disabled={!copySucceeded} onClick={onDismiss}>关闭提案</button>
    </div>
    {copySucceeded && <p className="field-hint" role="status" aria-live="polite">已复制到这台电脑。现在可以关闭提案。</p>}
    {copyError && <p className="field-hint" role="alert">{copyError}</p>}
  </section>;
}
