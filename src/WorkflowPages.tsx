import { useEffect, useRef, useState, type ClipboardEvent } from "react";
import type { AuthResult, Device, SignalingClient } from "./signaling";
import { Icon, StatusMessage } from "./ui";
import { useCodeAssistHost } from "./useCodeAssistHost";
import { ManualClipboardText } from "./ManualClipboardText";
import { ManualFileTransfer } from "./ManualFileTransferPanel";
import { HostDisplayPicker } from "./HostDisplayPicker";
import { remainingAssistCodeSeconds, shouldRevealAssistCode } from "./assistCodeExpiry";
import { copyAssistCode } from "./assistCodeClipboard";
import { formatAssistInvite } from "./assistInvite";
import { parseAssistInvitePaste } from "./assistInvitePaste";
import type { SessionSummary } from "./sessionJournal";
import { nativeDesktop } from "./platform";
import { GuestServiceHealthCheck } from "./MobileHome";
import type { GuestServiceHealthConfirmation } from "./MobileHome";
import { readServiceAddress, serviceProfileLabel } from "./serviceProfile";
import { copyServiceAddress } from "./serviceAddressClipboard";
import { codeAssistHostRecoveryNotice } from "./assistCodeHostStatus";
import { renewExpiredAssistCode } from "./expiredAssistCodeRenewal.ts";
import { RemoteAssistRelayPreflight } from "./RemoteAssistRelayPreflight.tsx";

const hostServiceSettingsErrors = new Set([
  "无法生成操控码，请检查服务是否在线并重新登录。",
  "信令服务已关闭或正在重启。请等服务恢复后重新生成操控码。",
  "协助连接已中断。请检查网络和服务状态，再重新生成操控码。",
]);

export function shouldOfferHostServiceSettings(error: string | null | undefined): boolean {
  return !!error && hostServiceSettingsErrors.has(error);
}

export function DashboardPage({ username, onlineDevices, onMyDevices, onRemoteAssist }: {
  username?: string;
  onlineDevices: number;
  onMyDevices: () => void;
  onRemoteAssist: () => void;
}) {
  return <section className="dashboard-page">
    <article className="welcome-hero">
      <div className="hero-copy">
        <span className="hero-kicker"><span/>REMOTEASSIST</span>
        <h2>{username ? `${username}，` : "欢迎使用，"}<br/><em>选择一种连接方式。</em></h2>
        <p>自己的设备可直接连接。帮助他人时，使用一次性操控码。</p>
        <div className="hero-actions"><button className="primary-action" onClick={onMyDevices}>打开我的设备<Icon name="arrow"/></button><button className="hero-secondary" onClick={onRemoteAssist}>开始远程协助</button></div>
        <div className="hero-assurance"><Icon name="shield"/>被控电脑始终显示连接状态，可随时结束协助。</div>
      </div>
      <div className="hero-visual" aria-hidden="true"><span className="orbit"/><span className="orbit orbit-secondary"/><div className="hero-computer"><i/><Icon name="monitor"/><span>我的电脑</span></div><span className="hero-link"><Icon name="arrow"/></span><div className="hero-computer remote"><i/><Icon name="devices"/><span>协助设备</span></div></div>
    </article>
    <div className="metric-grid"><article className="metric-card"><span className="metric-icon blue-icon"><Icon name="devices"/></span><span>同账号在线设备</span><strong>{onlineDevices}<small>台</small></strong><small>选择本人设备后直接进入桌面。</small></article><article className="metric-card"><span className="metric-icon green-icon"><Icon name="monitor"/></span><span>一次性远程协助</span><strong>操控码</strong><small>另一位用户输入本次有效的 8 位码。</small></article></div>
  </section>;
}

export function RemoteAssistWorkspace({ auth, device, signaling, onLogin, onOpenServiceSettings, onOpenConnectionDiagnostics, confirmedHealthResult, promptForNewAssistCode, onNewAssistCodePromptConsumed, onJoin, onActivity, onHostActive, onRecord, onRegisterHostTeardown }: {
  auth: AuthResult | null;
  device: Device | null;
  signaling: SignalingClient;
  onLogin: () => void;
  onOpenServiceSettings: (candidateAddress?: string) => void;
  onOpenConnectionDiagnostics?: () => void;
  confirmedHealthResult?: GuestServiceHealthConfirmation | null;
  promptForNewAssistCode?: boolean;
  onNewAssistCodePromptConsumed?: () => void;
  onJoin: (code: string) => void;
  onActivity: (owner: symbol, active: boolean) => void;
  onHostActive: (owner: symbol, active: boolean) => void;
  onRecord: (record: SessionSummary) => void;
  onRegisterHostTeardown: (stop: () => Promise<void>) => void;
}) {
  if (!auth || !device) {
    const { address } = readServiceAddress(signaling);
    return <RemoteAssistGuest address={address || null} signaling={signaling} confirmedHealthResult={confirmedHealthResult} onLogin={onLogin} onOpenServiceSettings={onOpenServiceSettings}/>;
  }
  return <SignedInRemoteAssist auth={auth} device={device} signaling={signaling} promptForNewAssistCode={promptForNewAssistCode} onNewAssistCodePromptConsumed={onNewAssistCodePromptConsumed} onOpenServiceSettings={onOpenServiceSettings} onOpenConnectionDiagnostics={onOpenConnectionDiagnostics} onJoin={onJoin} onActivity={onActivity} onHostActive={onHostActive} onRecord={onRecord} onRegisterHostTeardown={onRegisterHostTeardown}/>;
}

function RemoteAssistGuest({ address, signaling, confirmedHealthResult, onLogin, onOpenServiceSettings }: { address: string | null; signaling: SignalingClient; confirmedHealthResult?: GuestServiceHealthConfirmation | null; onLogin: () => void; onOpenServiceSettings: (candidateAddress?: string) => void }) {
  return <section className="remote-assist-page"><div className="assist-intro"><span className="eyebrow">ONE-TIME REMOTE ASSISTANCE</span><h2>帮助另一位用户操作电脑</h2><p>两个人各用自己的设备。被协助者生成一次性操控码，协助者输入后连接。</p></div><RemoteAssistServiceSummary signaling={signaling} onOpenServiceSettings={onOpenServiceSettings}/><GuestServiceHealthCheck address={address} signaling={signaling} confirmedResult={confirmedHealthResult} showTarget={false} onOpenServiceSettings={onOpenServiceSettings}/><article className="assist-auth-card"><span className="workflow-icon"><Icon name="devices"/></span><div><h3>登录后开始远程协助</h3><p>两端登录到同一个信令服务即可使用不同账号。自己的多台设备请到“我的设备”连接。</p></div><button className="primary-action" onClick={onLogin}>登录或注册<Icon name="arrow"/></button></article></section>;
}

export function RemoteAssistServiceSummary({ signaling, onOpenServiceSettings, showProfileSummary = true, showSettingsAction = true }: { signaling: SignalingClient; onOpenServiceSettings: (candidateAddress?: string) => void; showProfileSummary?: boolean; showSettingsAction?: boolean }) {
  const [copyFeedback, setCopyFeedback] = useState<"copied" | "failed" | null>(null);
  const { address, profile } = readServiceAddress(signaling);
  const copyable = profile !== "unconfigured" && profile !== "invalid" && address !== "";
  let serviceOrigin: string | null = null;
  if (copyable) {
    try {
      serviceOrigin = new URL(address).origin;
    } catch {
      // A classified service address should parse, but never expose an unparsed value.
    }
  }
  async function copyOrigin() {
    setCopyFeedback(null);
    if (!serviceOrigin) {
      setCopyFeedback("failed");
      return;
    }
    try {
      const copied = await copyServiceAddress(serviceOrigin, profile, navigator.clipboard);
      setCopyFeedback(copied ? "copied" : "failed");
    } catch {
      setCopyFeedback("failed");
    }
  }

  return <article className="assist-service-summary assist-flow-card" aria-label="当前服务地址">
    <div className="assist-flow-heading"><div><span className="eyebrow">双方连接核对</span><h3>两端需使用同一个服务地址</h3></div></div>
    {showProfileSummary && <p>服务类型：{serviceProfileLabel(profile)}</p>}
    {serviceOrigin
      ? <>
        <label htmlFor="remote-assist-service-origin">当前服务地址</label>
        <input id="remote-assist-service-origin" type="text" readOnly value={serviceOrigin} onFocus={event => event.currentTarget.select()} onClick={event => event.currentTarget.select()} aria-label="当前安全服务根地址，可手动选择复制"/>
        <button type="button" className="secondary-action" onClick={() => void copyOrigin()}>复制服务地址</button>
      </>
      : showProfileSummary && <p>{profile === "invalid" ? "当前地址无效或不安全，请设置可信服务地址。" : "尚未设置服务地址，请先设置可信服务地址。"}</p>}
    {copyFeedback === "copied" && <p role="status" aria-live="polite">已复制服务地址。</p>}
    {copyFeedback === "failed" && <p role="alert" aria-live="assertive">无法复制服务地址，请手动选择并复制。</p>}
    {showSettingsAction && <button type="button" className="secondary-action" onClick={()=>onOpenServiceSettings()}>检查或修改服务地址</button>}
  </article>;
}

function SignedInRemoteAssist({ auth, device, signaling, promptForNewAssistCode = false, onNewAssistCodePromptConsumed, onOpenServiceSettings, onOpenConnectionDiagnostics, onJoin, onActivity, onHostActive, onRecord, onRegisterHostTeardown }: {
  auth: AuthResult;
  device: Device;
  signaling: SignalingClient;
  promptForNewAssistCode?: boolean;
  onNewAssistCodePromptConsumed?: () => void;
  onOpenServiceSettings: (candidateAddress?: string) => void;
  onOpenConnectionDiagnostics?: () => void;
  onJoin: (code: string) => void;
  onActivity: (owner: symbol, active: boolean) => void;
  onHostActive: (owner: symbol, active: boolean) => void;
  onRecord: (record: SessionSummary) => void;
  onRegisterHostTeardown: (stop: () => Promise<void>) => void;
}) {
  const { address: currentServiceAddress, profile: currentServiceProfile } = readServiceAddress(signaling);
  const [enteredCode, setEnteredCode] = useState("");
  const [showNewAssistCodePrompt, setShowNewAssistCodePrompt] = useState(promptForNewAssistCode);
  const codeInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!promptForNewAssistCode) return;
    setShowNewAssistCodePrompt(true);
    setEnteredCode("");
    codeInputRef.current?.focus();
    onNewAssistCodePromptConsumed?.();
  }, [promptForNewAssistCode, onNewAssistCodePromptConsumed]);
  const joinStarted = useRef(false);
  const hostActionInFlight = useRef(false);
  const [stoppingHost, setStoppingHost] = useState(false);
  const [joinPending, setJoinPending] = useState(false);
  const [renewingExpiredCode, setRenewingExpiredCode] = useState(false);
  const [hostStopNotice, setHostStopNotice] = useState("");
  const [pasteError, setPasteError] = useState("");
  const [pasteServiceMismatch, setPasteServiceMismatch] = useState<null | { configuredOrigin: string; inviteOrigin: string }>(null);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [inviteCopied, setInviteCopied] = useState(false);
  const [inviteCopyFailed, setInviteCopyFailed] = useState(false);
  const copyStateRef = useRef<{ codeId: string | null; expiresAt: string | null; consumed: boolean; expired: boolean }>({ codeId: null, expiresAt: null, consumed: false, expired: false });
  const copyInFlightCodeIdsRef = useRef(new Set<string>());
  const copyFeedbackGenerationRef = useRef(0);
  const copyFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inviteCopyGenerationRef = useRef(0);
  const inviteCopyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const host = useCodeAssistHost(
    auth,
    device,
    signaling,
    onActivity,
    onHostActive,
    onRecord,
  );
  useEffect(() => {
    onRegisterHostTeardown(host.stopForServerSwitch);
    return () => onRegisterHostTeardown(async () => {});
  }, [host.stopForServerSwitch, onRegisterHostTeardown]);
  const [clockMs, setClockMs] = useState(() => Date.now());
  useEffect(() => {
    if (!host?.code || host.controllerName) return;
    const updateClock = () => setClockMs(Date.now());
    updateClock();
    const timer = window.setInterval(updateClock, 1000);
    return () => window.clearInterval(timer);
  }, [host?.code?.id, host?.code?.expiresAt, host?.controllerName]);
  const remainingSeconds = host?.code
    ? remainingAssistCodeSeconds(host.code.expiresAt, clockMs)
    : null;
  const codeConsumed = !!host?.controllerName;
  const hostRecoveryNotice = codeConsumed
    ? codeAssistHostRecoveryNotice(host?.controllerName ?? "")
    : null;
  const codeExpired = !codeConsumed && remainingSeconds === 0;
  const expiryUnavailable = !codeConsumed && !!host?.code && remainingSeconds === null;
  const hostCleanupRetryRequired = host?.error === "无法安全释放远程输入，请重试结束本次远程协助。";
  const codeVisible = !!host?.code && shouldRevealAssistCode(codeConsumed, remainingSeconds);
  copyStateRef.current = { codeId: host?.code?.id ?? null, expiresAt: host?.code?.expiresAt ?? null, consumed: codeConsumed, expired: codeExpired };
  useEffect(() => {
    copyFeedbackGenerationRef.current++;
    clearTimeout(copyFeedbackTimerRef.current);
    copyFeedbackTimerRef.current = undefined;
    inviteCopyGenerationRef.current++;
    clearTimeout(inviteCopyTimerRef.current);
    inviteCopyTimerRef.current = undefined;
    setCopied(false);
    setCopyFailed(false);
    setInviteCopied(false);
    setInviteCopyFailed(false);
    return () => {
      copyFeedbackGenerationRef.current++;
      clearTimeout(copyFeedbackTimerRef.current);
      copyFeedbackTimerRef.current = undefined;
      inviteCopyGenerationRef.current++;
      clearTimeout(inviteCopyTimerRef.current);
      inviteCopyTimerRef.current = undefined;
    };
  }, [host?.code?.id, codeConsumed, codeExpired, currentServiceAddress, currentServiceProfile]);
  const remainingLabel = remainingSeconds === null
    ? ""
    : `${String(Math.floor(remainingSeconds / 60)).padStart(2, "0")}:${String(remainingSeconds % 60).padStart(2, "0")}`;
  const validCode = /^\d{8}$/.test(enteredCode);
  const handleCodePaste = (event: ClipboardEvent<HTMLInputElement>) => {
    event.preventDefault();
    const result = parseAssistInvitePaste({
      text: event.clipboardData.getData("text"),
      configuredServiceAddress: currentServiceAddress,
    });
    if (result.kind === "mismatch") {
      setEnteredCode("");
      setPasteError("两端服务地址不一致，请核对当前服务地址后再粘贴。");
      setPasteServiceMismatch({ configuredOrigin: result.configuredOrigin, inviteOrigin: result.inviteOrigin });
      return;
    }
    if (result.kind === "invalid") {
      setEnteredCode("");
      setPasteError("粘贴内容必须是 8 位数字，可用空格或短横线分隔。");
      setPasteServiceMismatch(null);
      return;
    }
    setEnteredCode(result.code);
    setPasteError("");
    setPasteServiceMismatch(null);
  };
  const copyCode = async () => {
    if (!host?.code) return;
    const codeId = host.code.id;
    if (copyInFlightCodeIdsRef.current.has(codeId)) return;
    const startingState = copyStateRef.current;
    if (startingState.codeId !== codeId || startingState.consumed || startingState.expired ||
      !startingState.expiresAt || !shouldRevealAssistCode(false, remainingAssistCodeSeconds(startingState.expiresAt, Date.now()))) return;

    copyInFlightCodeIdsRef.current.add(codeId);
    const generation = ++copyFeedbackGenerationRef.current;
    clearTimeout(copyFeedbackTimerRef.current);
    copyFeedbackTimerRef.current = undefined;
    setCopied(false);
    setCopyFailed(false);
    try {
      const result = await copyAssistCode(
        host.code.code,
        host.code.expiresAt,
        codeConsumed,
        text => navigator.clipboard.writeText(text),
      );
      const currentCopyState = copyStateRef.current;
      const codeStillCopyable = currentCopyState.codeId === codeId && !currentCopyState.consumed &&
        !currentCopyState.expired && !!currentCopyState.expiresAt &&
        shouldRevealAssistCode(false, remainingAssistCodeSeconds(currentCopyState.expiresAt, Date.now()));
      if (generation !== copyFeedbackGenerationRef.current || !codeStillCopyable || result === "unavailable") return;
      if (result === "failed") {
        setCopied(false);
        setCopyFailed(true);
        return;
      }

      setCopyFailed(false);
      setCopied(true);
      copyFeedbackTimerRef.current = setTimeout(() => {
        if (generation !== copyFeedbackGenerationRef.current || copyStateRef.current.codeId !== codeId) return;
        setCopied(false);
        copyFeedbackTimerRef.current = undefined;
      }, 1600);
    } finally {
      copyInFlightCodeIdsRef.current.delete(codeId);
    }
  };
  const copyInvite = async () => {
    const code = host?.code;
    if (!code || !codeVisible) return;

    const text = formatAssistInvite({
      serviceAddress: currentServiceAddress,
      serviceProfile: currentServiceProfile,
      code: code.code,
      expiresAt: code.expiresAt,
      consumed: codeConsumed,
    });
    if (!text) return;

    const codeId = code.id;
    const serviceAddress = currentServiceAddress;
    const generation = ++inviteCopyGenerationRef.current;
    clearTimeout(inviteCopyTimerRef.current);
    inviteCopyTimerRef.current = undefined;
    setInviteCopied(false);
    setInviteCopyFailed(false);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      if (generation === inviteCopyGenerationRef.current &&
        copyStateRef.current.codeId === codeId && !copyStateRef.current.consumed && !copyStateRef.current.expired &&
        readServiceAddress(signaling).address === serviceAddress) {
        setInviteCopyFailed(true);
      }
      return;
    }

    const currentCopyState = copyStateRef.current;
    const currentService = readServiceAddress(signaling);
    const inviteStillValid = formatAssistInvite({
      serviceAddress: currentServiceAddress,
      serviceProfile: currentServiceProfile,
      code: code.code,
      expiresAt: code.expiresAt,
      consumed: currentCopyState.consumed,
      nowMs: Date.now(),
    }) !== null;
    if (generation !== inviteCopyGenerationRef.current || currentCopyState.codeId !== codeId || currentCopyState.consumed || currentCopyState.expired ||
      currentService.address !== serviceAddress || !inviteStillValid) return;
    setInviteCopied(true);
    inviteCopyTimerRef.current = window.setTimeout(() => {
      if (generation !== inviteCopyGenerationRef.current || copyStateRef.current.codeId !== codeId) return;
      setInviteCopied(false);
      inviteCopyTimerRef.current = undefined;
    }, 1600);
  };
  const renewExpiredCode = () => {
    if (!codeExpired || codeConsumed || hostActionInFlight.current) return;
    hostActionInFlight.current = true;
    setRenewingExpiredCode(true);
    void renewExpiredAssistCode({
      codeExpired,
      codeConsumed,
      stop: host.stop,
      start: host.start,
    }).catch(() => undefined).finally(() => {
      hostActionInFlight.current = false;
      setRenewingExpiredCode(false);
    });
  };
  const stopHostSession = async () => {
    if (hostActionInFlight.current) return;
    hostActionInFlight.current = true;
    setStoppingHost(true);
    setHostStopNotice("");
    try {
      await host.stop();
      setHostStopNotice("本次远程协助已结束，屏幕共享和远程输入已停止。可以按需生成新操控码。");
    } catch {
      // The host hook exposes its native cleanup error; never announce success here.
    } finally {
      hostActionInFlight.current = false;
      setStoppingHost(false);
    }
  };

  return <section className="remote-assist-page">
    <div className="assist-intro"><span className="eyebrow">ONE-TIME REMOTE ASSISTANCE</span><h2>帮助另一位用户操作电脑</h2><p>两个人各用自己的设备。被协助者生成一次性操控码，协助者输入后连接。</p></div>
    <RemoteAssistServiceSummary signaling={signaling} onOpenServiceSettings={onOpenServiceSettings} showProfileSummary={false}/>
    <div className="assist-flow-grid">
      {nativeDesktop&&<article className="assist-flow-card assist-host-card">
        <div className="assist-flow-heading"><span className="workflow-icon"><Icon name="monitor"/></span><div><h3>我需要别人协助</h3><p>在这台 Windows 电脑生成本次操控码。</p></div></div>
        {host?.error&&<StatusMessage error>{host.error}{!host.code&&shouldOfferHostServiceSettings(host.error)&&<button type="button" className="secondary-action" onClick={()=>onOpenServiceSettings()}>检查服务地址</button>}</StatusMessage>}
        {hostStopNotice&&<p role="status" aria-live="polite">{hostStopNotice}</p>}
        {host?.code && <>{host.displayPickerSupported && <HostDisplayPicker supported sessionKey={host.code.id} listDisplays={host.listDisplays} selectDisplay={host.selectDisplay} shareAdditionalDisplay={host.shareAdditionalDisplay} stopAdditionalDisplay={host.stopAdditionalDisplay}/>}<ManualClipboardText mode="host" sessionKey={host.code.id} supported={host.clipboardTextSupported&&!host.recovering} recovering={host.recovering} recipientLabel="协助者" fieldLabel="发送给协助者的文本" onSend={host.sendClipboardText} result={host.clipboardResult} proposal={host.clipboardProposal} senderLabel="协助者" proposalNotice={host.clipboardProposalNotice} onDecision={host.respondClipboardProposal} onCopied={()=>setHostStopNotice("对方发送的文本已复制到这台电脑。")} onDismiss={host.clearClipboardProposal}/></>}
        {host&&(host.code||host.receivedFile)&&<ManualFileTransfer
          supported={Boolean(host.code)&&host.fileTransferSupported&&!host.recovering}
          recovering={host.recovering}
          canAccept={!host.receivedFile}
          sessionKey={host.code?.code}
          recipientLabel="协助者"
          onSend={host.sendFile}
          onAccept={host.acceptFileTransfer}
          onDecline={host.declineFileTransfer}
          onCancel={host.cancelFileTransfer}
          onRequestResend={host.requestFileResend}
          resendRequest={host.fileResendRequest}
          onClearResendRequest={host.clearFileResendRequest}
          offer={host.fileOffer}
          progress={host.fileProgress}
          received={host.receivedFile}
          onClearReceived={host.clearReceivedFile}
        />}
        {stoppingHost ? <p role="status">正在结束远程协助…</p>
        : !host?.code && hostCleanupRetryRequired ? <button type="button" className="danger-quiet" onClick={()=>void stopHostSession()}>重试结束远程协助</button>
        : host?.waitingForReady ? <div className="share-active"><p role="status">正在等待信令服务就绪，请稍候…</p><button type="button" className="danger-quiet" onClick={()=>void stopHostSession()}>取消生成操控码</button></div>
        : renewingExpiredCode && !host?.code ? <p role="status">正在重新生成操控码…</p>
        : host?.code ? <div className="share-active"><div className="code-row">{codeVisible && <span className="code-box" aria-label={`操控码 ${host.code.code}`}>{host.code.code}</span>}<button className="secondary-action" disabled={!codeVisible} onClick={()=>void copyCode()}><Icon name="copy"/>{copied?"已复制":"复制操控码"}</button>{codeVisible&&formatAssistInvite({serviceAddress:currentServiceAddress,serviceProfile:currentServiceProfile,code:host.code.code,expiresAt:host.code.expiresAt,consumed:codeConsumed,nowMs:clockMs})&&<button type="button" className="secondary-action" onClick={()=>void copyInvite()}><Icon name="copy"/>{inviteCopied?"已复制协助信息":"复制协助信息"}</button>}</div>
          {copyFailed && codeVisible && <p role="alert" className="field-hint">复制失败，请手动选择并复制上方操控码。</p>}
          {inviteCopyFailed&&codeVisible&&<p role="alert" className="field-hint">复制协助信息失败，请重试或手动分享服务地址和操控码。</p>}
          {!codeConsumed&&!codeExpired&&!expiryUnavailable&&<p className="field-hint" role="status" aria-live="polite">操控码已就绪，等待协助者输入。连接尚未建立；你可以随时结束本次远程协助。</p>}
          {codeConsumed
             ? <><div className="field-hint" role="status" aria-live="polite"><strong>协助状态</strong><span>{host?.controllerName}</span></div>{hostRecoveryNotice && <p className="field-hint">{hostRecoveryNotice}</p>}<div className="field-hint host-input-pause-control" role="group" aria-label="远程输入控制"><p role="status" aria-live="polite">{host?.hostInputPaused ? "已暂停远程输入；画面仍可观看，恢复需要你手动点击。" : "远程输入当前可用；你可以暂时暂停输入而不结束画面共享。"}</p><button type="button" className="secondary-action" disabled={host.recovering} onClick={()=>void host.setRemoteInputPaused(!host.hostInputPaused)}>{host?.hostInputPaused ? "恢复远程输入" : "暂停远程输入（保留画面）"}</button></div></>
            : codeExpired
              ? <p role="status">操控码已过期，不能再使用。可以直接重新生成新码。</p>
              : expiryUnavailable
                ? <p role="status">无法读取操控码有效期，已禁用复制。结束本次远程协助后可重新生成。</p>
                : <p>剩余有效时间：<time dateTime={host.code.expiresAt}>{remainingLabel}</time>。输入即表示允许本次控制。</p>}
          {codeExpired&&!codeConsumed&&!hostCleanupRetryRequired&&<button type="button" className="primary-action" disabled={renewingExpiredCode||host.busy} onClick={renewExpiredCode}>{renewingExpiredCode?"正在重新生成…":"重新生成操控码"}<Icon name="arrow"/></button>}
          <button className="danger-quiet" disabled={renewingExpiredCode} onClick={()=>void stopHostSession()}>{hostCleanupRetryRequired ? "重试结束远程协助" : "结束本次远程协助"}</button></div> : <div className="share-start"><div className="large-monitor"><Icon name="monitor"/></div><div><strong>生成一次性操控码</strong><p>把 8 位码告诉正在协助你的人。码被使用后立即失效，本次连接可随时结束。</p><button className="primary-action" disabled={host?.busy} onClick={()=>{setHostStopNotice("");void host?.start();}}>{host?.busy?"正在生成…":"生成操控码"}<Icon name="arrow"/></button></div></div>}
      </article>}
      <article className="assist-flow-card assist-controller-card">
        <div className="assist-flow-heading"><span className="workflow-icon green-icon"><Icon name="devices"/></span><div><h3>我来协助别人</h3><p>输入对方电脑上显示的一次性操控码。</p></div></div>
        <GuestServiceHealthCheck address={currentServiceAddress || null} signaling={signaling} showTarget={false} onOpenServiceSettings={onOpenServiceSettings}/>
        <RemoteAssistRelayPreflight auth={auth} signaling={signaling} onOpenConnectionDiagnostics={onOpenConnectionDiagnostics}/>
        {showNewAssistCodePrompt && <p id="new-assist-code-prompt" className="field-hint" role="status" aria-live="polite" aria-atomic="true">请让对方重新生成操控码，再输入新码并点击“连接电脑”。旧操控码不会自动重试。</p>}
        <form className="join-form" noValidate onSubmit={event=>{event.preventDefault();if(!validCode||joinStarted.current)return;joinStarted.current=true;setJoinPending(true);onJoin(enteredCode);}}>
          <label htmlFor="assist-code">8 位操控码</label>
          <div><input ref={codeInputRef} id="assist-code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{8}" aria-describedby={showNewAssistCodePrompt ? "new-assist-code-prompt" : undefined} value={enteredCode} disabled={joinPending} onPaste={handleCodePaste} onChange={event=>{setEnteredCode(event.target.value);setPasteError("");setPasteServiceMismatch(null);}} placeholder="输入 8 位数字"/><button type="submit" className="primary-action" disabled={!validCode||joinPending} aria-busy={joinPending}>{joinPending?"正在连接…":"连接电脑"}<Icon name="arrow"/></button></div>
          {pasteError && <small className="field-hint" role="alert">{pasteError}{pasteServiceMismatch && <> <span>当前服务地址：{pasteServiceMismatch.configuredOrigin}；邀请服务地址：{pasteServiceMismatch.inviteOrigin}。</span> <button type="button" className="secondary-action" onClick={() => onOpenServiceSettings(pasteServiceMismatch.inviteOrigin)}>检查服务地址</button></>}</small>}
          <small>连接前请与对方核对两端显示的服务地址一致；连接失败后请对方重新生成操控码，不要重用旧码。</small>
        </form>
      </article>
    </div>
  </section>;
}
