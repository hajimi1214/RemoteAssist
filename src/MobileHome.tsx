import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { androidClient } from "./platform";
import type { SignalingClient } from "./signaling";
import { isSameServerAddress, normalizeServerAddress } from "./mobileInput";
import { developmentBuild, lanTestBuild } from "./lanTest";
import { classifyServiceAddress, readServiceAddress, serviceProfileDescription, serviceProfileLabel } from "./serviceProfile";
import { serviceHealthCheckMessage, serviceHealthCheckSuccessMessage } from "./serviceHealthCheckMessage";
import { isServiceHealthCheckFresh, SERVICE_HEALTH_RESULT_TTL_MS } from "./serviceHealthCheckStatus";
import { checkGuestServiceHealth, type GuestServiceHealthResult } from "./guestServiceHealth";
import { readSavedServerAddresses, removeSavedServerAddress, setSavedServerAddressName } from "./serverAddressStorage";
import { FloatingField } from "./forms";
import { ModalFrame } from "./workspaceChrome";
import { Icon } from "./ui";

export function MobileHome({ signedIn, username, signaling, onConnect, onServer }: { signedIn: boolean; username?: string; signaling: SignalingClient; onConnect: () => void; onServer: () => void }) {
  const { address, profile } = readServiceAddress(signaling);
  return <section className="mobile-home"><div className="mobile-welcome"><span className="eyebrow">{androidClient?"REMOTEASSIST · 移动控制端":"REMOTEASSIST · 我的设备"}</span><h2>电脑不在身边，<br/><em>操作依然顺手。</em></h2><p>{signedIn ? `${username}，准备好连接你的电脑了吗？` : "登录同一个账号，直接连接你的在线 Windows 电脑。"}</p>{!signedIn && (profile === "unconfigured" || profile === "invalid") && <div className="service-profile-summary" role="status"><strong>{profile === "invalid" ? "当前服务地址无效" : "还没有设置服务地址"}</strong><span>设置你信任的 RemoteAssist 服务地址后，再登录连接设备。</span><button type="button" className="secondary-action" onClick={onServer}>设置服务地址</button></div>}<span className="mobile-welcome-icon"><Icon name="monitor"/></span></div>
    <button className="mobile-connect-card" onClick={onConnect}><span><Icon name="devices"/></span><div><strong>连接我的电脑</strong><small>{signedIn?"选择同账号在线电脑":"登录后选择同账号在线电脑"}</small></div><Icon name="arrow"/></button>
    <ol className="mobile-start-steps"><li><b>1</b><span><strong>电脑保持在线</strong><small>运行新版 Windows 客户端并登录。</small></span></li><li><b>2</b><span><strong>选择我的设备</strong><small>手机与电脑连接同一信令服务。</small></span></li><li><b>3</b><span><strong>直接进入桌面</strong><small>点击、拖拽、滚动，也可以发送中文。</small></span></li></ol>
    {!signedIn && <GuestServiceHealthCheck address={address || null} signaling={signaling} onOpenServiceSettings={onServer}/>}
    <button className="mobile-server-link" onClick={onServer}><Icon name="settings"/><span>服务地址<small>{address || serviceProfileLabel(profile)}</small><small>服务类型：{serviceProfileLabel(profile)}</small></span><Icon name="arrow"/></button>
  </section>;
}

export type GuestServiceHealthDisplayResult = {
  address: string | null;
  value: Exclude<GuestServiceHealthResult, { kind: "stale" }> | { kind: "checking" } | { kind: "cancelled" };
  checkedAt: number | null;
} | null;

export type GuestServiceHealthConfirmation = {
  address: string;
  elapsedMs?: number;
  checkedAt: number;
};

export type ServiceHealthCheckCompletion = GuestServiceHealthConfirmation & { ok: boolean };

export function GuestServiceHealthResultStatus({ result, address, now = Date.now() }: { result: GuestServiceHealthDisplayResult; address: string | null; now?: number }) {
  if (!result || result.address !== address) return null;
  const { value, checkedAt } = result;
  if (value.kind === "checking") return <p className="field-hint" role="status" aria-live="polite">正在匿名检查服务健康状态…</p>;
  if (value.kind === "cancelled") return <p className="field-hint" role="status" aria-live="polite">检查已取消，可以重新检查当前服务。</p>;
  if (checkedAt === null || !isServiceHealthCheckFresh({ address: result.address ?? "", checkedAt }, address ?? "", now)) {
    return <p className="field-hint" role="status" aria-live="polite">上次检查已过期，请重新检查当前服务。</p>;
  }
  return value.kind === "healthy"
    ? <p className="field-hint" role="status" aria-live="polite">{serviceHealthCheckSuccessMessage(value.elapsedMs)}</p>
    : <p className="field-hint" role="alert" aria-live="assertive">{value.message}</p>;
}

export function GuestServiceHealthCheck({ address, signaling, showTarget = true, onOpenServiceSettings, confirmedResult }: { address: string | null; signaling: SignalingClient; showTarget?: boolean; onOpenServiceSettings?: () => void; confirmedResult?: GuestServiceHealthConfirmation | null }) {
  const targetProfile = address ? classifyServiceAddress(address) : "unconfigured";
  let targetOrigin: string | null = null;
  if (address && (targetProfile === "local" || targetProfile === "lan" || targetProfile === "self-hosted")) {
    try {
      targetOrigin = new URL(address).origin;
    } catch {
      // Classification and parsing should agree; keep the target hidden if they do not.
    }
  }
  const [result, setResult] = useState<GuestServiceHealthDisplayResult>(null);
  const [, refreshFreshness] = useState(0);
  const controllerRef = useRef<AbortController | null>(null);
  const visibleResult = result?.address === address ? result.value : null;

  useEffect(() => {
    setResult(null);
    return () => {
      const controller = controllerRef.current;
      controllerRef.current = null;
      controller?.abort();
    };
  }, [address, signaling]);

  useEffect(() => {
    if (!confirmedResult || confirmedResult.address !== address) return;
    const isFresh = isServiceHealthCheckFresh({ address: confirmedResult.address, checkedAt: confirmedResult.checkedAt }, address ?? "", Date.now());
    if (isFresh) {
      const controller = controllerRef.current;
      controllerRef.current = null;
      controller?.abort();
    } else if (controllerRef.current) {
      return;
    }
    setResult({
      address: confirmedResult.address,
      value: { kind: "healthy", address: confirmedResult.address, elapsedMs: confirmedResult.elapsedMs ?? 0 },
      checkedAt: confirmedResult.checkedAt,
    });
  }, [address, confirmedResult]);

  useEffect(() => {
    if (!result || result.address !== address || result.checkedAt === null) return;
    // Only refresh the label; an old timer must never replace a retry's result.
    const timeout = window.setTimeout(() => refreshFreshness(current => current + 1), Math.max(0, result.checkedAt + SERVICE_HEALTH_RESULT_TTL_MS + 1 - Date.now()));
    return () => window.clearTimeout(timeout);
  }, [result, address]);

  async function checkCurrentService() {
    if (controllerRef.current) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    setResult({ address, value: { kind: "checking" }, checkedAt: null });
    const outcome = await checkGuestServiceHealth(
      address,
      () => readServiceAddress(signaling).address || null,
      (url, signal) => signaling.testServerHealth(url, signal),
      controller.signal,
    );
    if (controllerRef.current !== controller) return;
    controllerRef.current = null;
    setResult(outcome.kind === "stale" ? null : { address, value: outcome, checkedAt: Date.now() });
  }

  function cancelCurrentServiceCheck() {
    const controller = controllerRef.current;
    if (!controller) return;
    controllerRef.current = null;
    setResult({ address, value: { kind: "cancelled" }, checkedAt: null });
    controller.abort();
  }

  return <div className="mobile-guest-health">
    {showTarget && <p className="field-hint" role="note">
      检查目标： <strong>{targetOrigin ?? serviceProfileLabel(targetProfile)}</strong>
      {targetOrigin && <span>（{serviceProfileLabel(targetProfile)}）</span>}
    </p>}
    <button type="button" className="secondary-action" onClick={() => void checkCurrentService()} disabled={visibleResult?.kind === "checking"}>
      {visibleResult?.kind === "checking" ? "正在检查当前服务…" : "检查当前服务"}
    </button>
    {visibleResult?.kind === "checking" && <button type="button" className="secondary-action" onClick={cancelCurrentServiceCheck}>取消检查</button>}
    {visibleResult?.kind === "error" && onOpenServiceSettings && <button type="button" className="secondary-action" onClick={onOpenServiceSettings}>检查服务设置</button>}
    <GuestServiceHealthResultStatus result={result} address={address}/>
  </div>;
}

export function MobileGuestPage({ page, signaling, onLogin, onServer }: { page: "My Devices" | "Sessions"; signaling: SignalingClient; onLogin: () => void; onServer: () => void }) {
  const sessions = page === "Sessions";
  const { address, profile } = readServiceAddress(signaling);
  return <section className="mobile-guest-page"><span className="guest-feature-icon"><Icon name={sessions ? "history" : "devices"}/></span><h2>{sessions ? "登录后查看协助记录" : "登录后管理设备"}</h2><p>{sessions ? "登录后可以查看连接时间、方向、结果和传输路径。" : "登录后可以查看设备、添加备注并发起协助请求。"}</p><button className="primary-action" onClick={onLogin}>登录后使用<Icon name="arrow"/></button><GuestServiceHealthCheck address={address || null} signaling={signaling} onOpenServiceSettings={onServer}/><button className="mobile-server-link" onClick={onServer}><Icon name="settings"/><span>服务地址<small>{address || serviceProfileLabel(profile)}</small><small>服务类型：{serviceProfileLabel(profile)}</small></span><Icon name="arrow"/></button></section>;
}

export function ServerDialog({ signaling, onSave, onClose, onHealthCheckSuccess, onHealthCheckResult, candidateAddress }: { signaling: SignalingClient; onSave: (url: string) => Promise<void>; onClose: () => void; onHealthCheckSuccess?: (result: GuestServiceHealthConfirmation) => void; onHealthCheckResult?: (result: ServiceHealthCheckCompletion) => void; candidateAddress?: string | null }) {
  const [service,setService]=useState(()=>candidateAddress ? { address: candidateAddress, profile: classifyServiceAddress(candidateAddress) } : readServiceAddress(signaling));const [error,setError]=useState("");const [busy,setBusy]=useState(false);const [testing,setTesting]=useState(false);const [testResult,setTestResult]=useState<{ok:boolean;message:string;elapsedMs?:number}|null>(null);const [testedAddress,setTestedAddress]=useState<string|null>(null);const [testedAt,setTestedAt]=useState<number|null>(null);
  const saveInFlight = useRef(false);
  const testController = useRef<AbortController | null>(null);
  const [savedAddresses, setSavedAddresses] = useState(() => {
    try { return readSavedServerAddresses(window.localStorage); } catch { return []; }
  });
  const [selectedSavedAddress, setSelectedSavedAddress] = useState("");
  const [selectedSavedName, setSelectedSavedName] = useState("");
  const [historyError, setHistoryError] = useState("");
  const { address: url, profile } = service;
  const transportHelp = lanTestBuild && developmentBuild
    ? "开发测试构建可填写本机 HTTP 地址，例如 http://localhost:8080，也可填写同一路由器内的私有 IPv4 HTTP 地址。"
    : lanTestBuild
      ? "局域网测试包可填写同一路由器内的私有 IPv4 HTTP 地址，例如 http://192.168.0.100:8080。"
      : developmentBuild
        ? "开发构建可填写本机 HTTP 地址，例如 http://localhost:8080；跨设备使用请配置受信任的 HTTPS 服务。"
        : "填写你信任的 HTTPS 服务地址，例如 https://assist.example.com。";
  const validationError = lanTestBuild && developmentBuild
    ? "请输入 HTTPS 地址、本机 localhost HTTP 地址，或局域网私有 IPv4 HTTP 根地址。"
    : lanTestBuild
      ? "请输入有效的 HTTPS 地址，或局域网私有 IPv4 HTTP 根地址。"
      : developmentBuild
        ? "请输入有效的 HTTPS 根地址，或本机 localhost HTTP 根地址。"
        : "请输入有效的 HTTPS 根地址，不包含账号、路径或参数。";
  const serviceHelp = lanTestBuild && developmentBuild
    ? "开发测试构建可连接本机服务或同一路由器内的测试服务。"
    : lanTestBuild
      ? "仅用于同一路由器的测试服务。"
      : developmentBuild
        ? "开发环境可使用本机服务；跨设备连接请使用 HTTPS。"
        : "填写手机和电脑都能访问的 RemoteAssist HTTPS 服务地址。跨网连接时可能需要中继服务。";
  let normalizedCandidate: string | null = null;
  try { normalizedCandidate = normalizeServerAddress(url); } catch { /* Invalid input remains available for correction. */ }
  const currentService = readServiceAddress(signaling);
  const currentAddress = currentService.address;
  const savedNameCodePoints = Array.from(selectedSavedName.trim()).length;
  const savedNameError = savedNameCodePoints > 32 ? "服务名称最多 32 个字符。" : undefined;
  const sameAsCurrent = normalizedCandidate !== null && isSameServerAddress(normalizedCandidate, currentAddress);
  const candidateTested = normalizedCandidate !== null && testedAt !== null && isServiceHealthCheckFresh({ address: testedAddress ?? "", checkedAt: testedAt }, normalizedCandidate);

  function abortTestRequest() {
    const controller = testController.current;
    testController.current = null;
    controller?.abort();
  }
  useEffect(() => () => abortTestRequest(), []);

  function cancelTestConnection() {
    abortTestRequest();
    setTesting(false);
    setTestedAddress(null);
    setTestedAt(null);
    setTestResult({ ok: false, message: "测试已取消。请修改地址后重新测试。" });
  }
  function dismiss() {
    if (saveInFlight.current) return;
    abortTestRequest();
    onClose();
  }

  function returnToCurrentService() {
    if (saveInFlight.current || !sameAsCurrent || !candidateTested || !testResult?.ok || !normalizedCandidate || testedAt === null) return;
    dismiss();
  }

  useEffect(() => {
    if (testedAt === null) return;
    const timeout = window.setTimeout(() => {
      setTestedAddress(null);
      setTestedAt(null);
      setTestResult({ ok: false, message: "健康检查已超过 30 秒有效期，请重新测试后再保存。" });
    }, Math.max(0, testedAt + SERVICE_HEALTH_RESULT_TTL_MS + 1 - Date.now()));
    return () => window.clearTimeout(timeout);
  }, [testedAt]);
  async function testConnection() {
    if (busy || testController.current) return;
    let candidate: string;
    try {
      candidate = normalizeServerAddress(url);
    } catch {
      setTestResult({ ok: false, message: validationError });
      return;
    }

    const controller = new AbortController();
    testController.current = controller;
    // Controller identity also rejects late results from cancelled or replaced tests.
    const isCurrent = () => testController.current === controller && !controller.signal.aborted;
    setError("");
    setTestResult(null);
    setTestedAddress(null);
    setTestedAt(null);
    setTesting(true);
    try {
      const measuredMs = await signaling.testServerHealth(candidate, controller.signal);
      if (!isCurrent()) return;
      const elapsedMs = Number.isFinite(measuredMs) ? Math.max(0, Math.round(measuredMs)) : undefined;
      const checkedAt = Date.now();
      setTestedAddress(candidate);
      setTestedAt(checkedAt);
      setTestResult({ ok: true, elapsedMs, message: "健康检查通过。此检查不验证账号登录或远程桌面连接。" });
      onHealthCheckResult?.({ address: candidate, ok: true, elapsedMs, checkedAt });
      onHealthCheckSuccess?.({ address: candidate, elapsedMs, checkedAt });
    } catch (checkError: unknown) {
      if (!isCurrent()) return;
      setTestedAddress(null);
      setTestedAt(null);
      setTestResult({ ok: false, message: serviceHealthCheckMessage(checkError) });
      onHealthCheckResult?.({ address: candidate, ok: false, checkedAt: Date.now() });
    } finally {
      if (isCurrent()) {
        testController.current = null;
        setTesting(false);
      }
    }
  }

  function removeSelectedAddress() {
    if (busy || testing || !selectedSavedAddress) return;
    try {
      removeSavedServerAddress(window.localStorage, selectedSavedAddress);
    } catch {
      setHistoryError("移除失败，请重试或检查本机存储。");
      return;
    }

    setSavedAddresses(addresses => addresses.filter(saved => saved.address !== selectedSavedAddress));
    setSelectedSavedAddress("");
    setSelectedSavedName("");
    setHistoryError("");
  }

  function saveSelectedAddressName() {
    if (busy || testing || !selectedSavedAddress) return;
    const name = selectedSavedName.trim();
    if (Array.from(name).length > 32) {
      setHistoryError("服务名称最多 32 个字符。");
      return;
    }
    try {
      setSavedServerAddressName(window.localStorage, selectedSavedAddress, name);
    } catch {
      setHistoryError("无法保存服务名称，请检查本机存储后重试。");
      return;
    }

    setSavedAddresses(addresses => addresses.map(saved => saved.address === selectedSavedAddress
      ? { ...saved, name: name || saved.address }
      : saved));
    setSelectedSavedName(name);
    setHistoryError("");
  }

  function saveConnection(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saveInFlight.current || busy || testing) return;

    let next: string;
    try {
      next = normalizeServerAddress(url);
    } catch {
      setError(validationError);
      return;
    }
    if (isSameServerAddress(next, currentAddress)) {
      setError("");
      setTestResult({ ok: true, message: "这是当前服务地址，无需切换、退出登录或重新加载。" });
      return;
    }
    if (!isServiceHealthCheckFresh(testedAddress && testedAt !== null ? { address: testedAddress, checkedAt: testedAt } : null, next)) {
      setTestedAddress(null);
      setTestedAt(null);
      setTestResult({ ok: false, message: "请先测试当前服务地址；成功的健康检查仅在 30 秒内可用于切换。" });
      return;
    }

    saveInFlight.current = true;
    setBusy(true);
    void Promise.resolve().then(() => onSave(next)).catch((saveError: unknown) => {
      setError(saveError instanceof Error&&saveError.message==="server_address_storage_unavailable"?"无法保存服务地址，原服务和登录状态均未更改。":saveError instanceof Error&&saveError.message==="server_address_storage_probe_cleanup_failed"?"无法清理临时存储检查项，尚未退出登录。请检查浏览器存储后重试。":saveError instanceof Error&&saveError.message==="server_address_save_after_auth_clear_failed"?"登录凭据已清除，但服务地址未能保存。请检查浏览器存储后重新登录。":saveError instanceof Error&&saveError.message==="stored_auth_clear_failed"?"无法清除旧服务器登录凭据，服务地址未更改。":saveError instanceof Error&&saveError.message==="native_capture_clear_failed"?"无法确认旧会话已结束，服务地址未更改。请先停止远程访问后重试。":"保存失败，请重试。");
      saveInFlight.current = false;
      setBusy(false);
    });
  }

  return <ModalFrame title="连接服务设置" onClose={dismiss} closeDisabled={busy} className="server-dialog">
    <span className="eyebrow">连接你的服务</span><h2>手机和电脑用同一地址</h2><p>{serviceHelp}</p>
    <div className="service-profile-summary" aria-live="polite"><strong>服务类型：{serviceProfileLabel(profile)}</strong><span>{serviceProfileDescription(profile)}</span><small>社区服务尚未提供；RemoteAssist 不默认连接第三方服务器。</small></div>
    <form noValidate onSubmit={saveConnection}>
      {savedAddresses.length > 0 && <>
        <label className="form-field"><span>已切换的服务</span><select aria-label="选择已切换的服务地址" value={selectedSavedAddress} disabled={busy||testing} onChange={event=>{
          const address=event.target.value;
          setSelectedSavedAddress(address);
          setHistoryError("");
          const saved=savedAddresses.find(item=>item.address===address);
          setSelectedSavedName(saved&&saved.name!==saved.address?saved.name:"");
          setError("");
          setTestResult(null);
          setTestedAddress(null);
          setTestedAt(null);
          setService(address?{address,profile:classifyServiceAddress(address)}:currentService);
        }}><option value="">从历史地址中选择</option>{savedAddresses.map(saved=><option key={saved.address} value={saved.address}>{saved.name!==saved.address?`${saved.name} — ${saved.address}`:saved.address}</option>)}</select><span className="field-hint">选择后仍需测试连接，确认可用后才能切换。</span></label>
        {selectedSavedAddress&&<>
          <FloatingField label="服务名称（仅保存在本机）" help="最多 32 个字符；留空则用地址显示。名称不会发送到服务器。" value={selectedSavedName} onChange={event=>{setSelectedSavedName(event.target.value);setHistoryError("");}} autoComplete="off" disabled={busy||testing} trailing={<span aria-live="polite">{savedNameCodePoints}/32</span>} error={savedNameError}/>
          <button type="button" className="secondary-action wide-action" disabled={busy||testing||!!savedNameError} onClick={saveSelectedAddressName}>保存名称</button>
        </>}
        <button type="button" className="secondary-action wide-action" disabled={busy||testing||!selectedSavedAddress} onClick={removeSelectedAddress}>移除历史地址</button>
        {historyError&&<p className="field-hint" role="alert" aria-live="assertive">{historyError}</p>}
      </>}
      <FloatingField label="服务地址" help={transportHelp} value={url} onChange={event=>{setSelectedSavedAddress("");setSelectedSavedName("");setService({address:event.target.value,profile:classifyServiceAddress(event.target.value)});setError("");setTestResult(null);setTestedAddress(null);setTestedAt(null);}} type="url" autoCapitalize="none" spellCheck={false} autoComplete="url" data-initial-focus required error={error} disabled={busy||testing}/>
      {candidateAddress && normalizedCandidate !== currentAddress && <p className="field-hint" role="status">此地址来自收到的协助邀请，仅为候选值。请先确认你信任该服务并测试连接；只有手动保存后才会切换当前服务。</p>}
      {sameAsCurrent&&<p className="field-hint" role="status" aria-live="polite">当前服务地址已生效，无需切换或重新加载。</p>}
      {testing&&<p className="field-hint" role="status" aria-live="polite">正在检查候选服务…</p>}
      {testResult&&<p className="field-hint" role={testResult.ok?"status":"alert"} aria-live={testResult.ok?"polite":"assertive"}>{testResult.message}{testResult.elapsedMs!==undefined&&<> /healthz 健康检查耗时 {testResult.elapsedMs} ms（仅表示服务健康响应时间，不代表远程桌面或输入时延）。</>}</p>}
      <p className="field-hint">{sameAsCurrent?"测试连接只检查当前服务状态，不会保存地址或退出登录。":"切换地址将退出当前账号，需要重新登录。请先测试当前地址；测试不会保存地址或退出登录。"}</p>
      <button type="button" className="secondary-action wide-action" disabled={busy||testing} onClick={()=>void testConnection()}>{testing?"正在测试…":"测试连接"}</button>
      {testing&&<button type="button" className="secondary-action wide-action" onClick={cancelTestConnection}>取消测试</button>}
      {busy&&<p className="field-hint" role="status" aria-live="polite">正在保存并切换服务，期间不能取消，请稍候。</p>}
      {sameAsCurrent&&candidateTested&&testResult?.ok
        ? <button type="button" className="primary-action wide-action" disabled={busy||testing} onClick={returnToCurrentService}>使用当前服务并返回</button>
        : <button type="submit" className="primary-action wide-action" disabled={busy||testing||!candidateTested||sameAsCurrent}>{sameAsCurrent?"已是当前服务":busy?"正在保存…":"保存并重新载入"}</button>}
    </form>
  </ModalFrame>;
}
