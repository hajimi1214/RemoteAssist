import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import type { AuthResult, Device, SignalingClient, User } from "./signaling";
import { ConfirmDialog, Icon, StatusMessage } from "./ui";
import type { IconName } from "./ui";
import { FloatingField } from "./forms";
import type { usePreferences } from "./preferences";
import { getPreferenceStorageState, readPreference, subscribePreferenceStorage, writePreference } from "./preferenceStore";
import { readQualityPreference } from "./qualityMode";
import type { QualityMode } from "./qualityMode";
import { androidClient, nativeDesktop } from "./platform";
import { friendlyError } from "./ux";
import { readServiceAddress, serviceProfileDescription, serviceProfileLabel } from "./serviceProfile";
import { canCopyServiceAddress, copyServiceAddress } from "./serviceAddressClipboard";
import { createServiceDiagnosticReport } from "./serviceDiagnosticReport";
import { serviceHealthCheckMessage, serviceHealthCheckSuccessMessage } from "./serviceHealthCheckMessage";
import { claimServiceHealthAutoCheck, SERVICE_HEALTH_RESULT_TTL_MS, serviceHealthCheckStatus } from "./serviceHealthCheckStatus";
import { testTurnRelay, TURN_RELAY_CHECK_TIMEOUT_MS, type TurnRelayCheckResult } from "./turnRelayCheck";
import { browserAudioPreferenceResetStorage, clearAudioPreferences } from "./audioPreferenceReset";
import type { View } from "./ux";

type Section = "general" | "streaming" | "connection" | "account" | "about";
const sections: { id: Section; label: string; hint: string; icon: IconName }[] = [
  { id: "general", label: "通用", hint: "外观与辅助功能", icon: "settings" },
  { id: "streaming", label: "远程体验", hint: "画质与操控偏好", icon: "monitor" },
  { id: "connection", label: "连接服务", hint: "服务地址与状态", icon: "grid" },
  { id: "account", label: "账号与设备", hint: "身份与设备管理", icon: "devices" },
  { id: "about", label: "关于", hint: "版本与使用反馈", icon: "info" },
];
const searchable: { section: Section; title: string; description: string; keywords: string; target?: string }[] = [
  { section: "general", title: "界面主题", description: "跟随系统、浅色或深色", keywords: "外观 夜间 颜色 theme dark light", target: "theme" },
  { section: "general", title: "更大的文字", description: "增大界面文字与控件", keywords: "字体 字号 阅读 高分辨率", target: "text" },
  { section: "general", title: "减少界面动画", description: "关闭界面过渡，保留操作反馈", keywords: "辅助功能 动效 motion", target: "motion" },
  { section: "streaming", title: "默认远程画质", description: "自动、清晰、流畅、省带宽或游戏", keywords: "分辨率 4k 60 fps 帧率 视频 quality", target: "quality" },
  { section: "streaming", title: "默认触控方式", description: "直触或触控板", keywords: "手机 平板 安卓 触屏 鼠标 touch", target: "touch" },
  { section: "streaming", title: "游戏鼠标灵敏度", description: "用滑块或精确数值调整", keywords: "游戏 速度 sensitivity", target: "sensitivity" },
  { section: "connection", title: "连接服务地址", description: "查看并更换登录和设备发现服务", keywords: "服务器 阿里云 ecs https ip 域名 网络", target: "server" },
  { section: "connection", title: "连接与隐私", description: "了解直连、中继和输入释放", keywords: "安全 turn p2p 权限" },
  { section: "account", title: "账号与设备", description: "查看邮箱、当前设备和账号角色", keywords: "用户名 登录 管理员 邮件 绑定" },
  { section: "account", title: "会话记录", description: "管理本机保存的连接摘要", keywords: "历史 清空 保留 存储" },
  { section: "about", title: "应用版本", description: "查看版本、运行环境和发布通道", keywords: "关于 版本号 alpha" },
  { section: "about", title: "使用反馈", description: "生成一份可复制的问题报告", keywords: "帮助 报错 建议 联系" },
];
const qualityDetails: Record<QualityMode, string> = {
  auto: "根据编码负载和网络状况自动调整，适合大多数连接。",
  sharp: "优先保留画面细节，最高 4K / 60 fps 目标。",
  smooth: "优先动态流畅度，必要时降低分辨率。",
  economy: "降低传输负载，适合带宽受限的网络。",
  game: "最高 1440p60 编码目标；主机不支持时会回退，实际游戏兼容性需实测。",
};

type Props = {
  user: User | null; device: Device | null; version: string; serviceStatus: string;
  preferences: ReturnType<typeof usePreferences>; auth: AuthResult | null; signaling: SignalingClient;
  initialSection?: Section;
  initialDiagnosticsExpanded?: boolean;
  onLogin: () => void; onChangeServer: () => void; onNavigate: (view: View) => void; onFeedback: () => void;
};

function Panel({ icon, title, description, children }: { icon: IconName; title: string; description: string; children: ReactNode }) {
  return <article className="settings-panel">
    <div className="settings-panel-heading"><span className="settings-panel-icon"><Icon name={icon}/></span><div><h3>{title}</h3><p>{description}</p></div></div>
    {children}
  </article>;
}

function Note({ children }: { children: ReactNode }) {
  return <div className="settings-note"><Icon name="info"/><span>{children}</span></div>;
}

export function SettingsPage({ user, device, version, serviceStatus, preferences, auth, signaling, initialSection = "general", initialDiagnosticsExpanded = false, onLogin, onChangeServer, onNavigate, onFeedback }: Props) {
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const pendingFocus = useRef<string | null>(null);
  const [section, setSection] = useState<Section>(initialSection);
  const [query, setQuery] = useState("");
  const [quality, setQuality] = useState<QualityMode>(readQualityPreference);
  const [touchMode, setTouchMode] = useState(() => readPreference("remoteassist.touchMode") === "touchpad" ? "touchpad" : "direct");
  const [sensitivity, setSensitivity] = useState(() => {
    const value = Number(readPreference("remoteassist.gameSensitivity"));
    return Number.isFinite(value) && value >= .25 && value <= 4 ? value : 1;
  });
  const [sensitivityDraft, setSensitivityDraft] = useState(() => String(sensitivity));
  const [sensitivityError, setSensitivityError] = useState("");
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetNotice, setResetNotice] = useState("");
  const [serviceCopyNotice, setServiceCopyNotice] = useState("");
  const [serviceDiagnosticCopyNotice, setServiceDiagnosticCopyNotice] = useState<{ ok: boolean; message: string } | null>(null);
  const [serviceDiagnosticExpanded, setServiceDiagnosticExpanded] = useState(initialDiagnosticsExpanded);
  const serviceDiagnosticDetails = useRef<HTMLDetailsElement>(null);
  const serviceDiagnosticTextarea = useRef<HTMLTextAreaElement>(null);
  const [serviceHealthCheckPending, setServiceHealthCheckPending] = useState(false);
  const [serviceHealthCheckResult, setServiceHealthCheckResult] = useState<{ address: string; ok: boolean; message: string; checkedAt: number } | null>(null);
  const [healthResultExpiryTick, setHealthResultExpiryTick] = useState(0);
  const serviceHealthCheckGeneration = useRef(0);
  const serviceHealthCheckBusy = useRef(false);
  const autoCheckedServiceAddresses = useRef(new Set<string>());
  const turnRelayCheckGeneration = useRef(0);
  const turnRelayCheckController = useRef<AbortController | null>(null);
  const turnRelayPeerTask = useRef<Promise<TurnRelayCheckResult> | null>(null);
  const [turnRelayCheckPending, setTurnRelayCheckPending] = useState(false);
  const [turnRelayCheckResult, setTurnRelayCheckResult] = useState<{ status: TurnRelayCheckResult["status"] | "configuration_failed"; relayProtocol?: TurnRelayCheckResult["relayProtocol"] } | null>(null);
  const [serviceVersionResult, setServiceVersionResult] = useState<{ address: string; userId: string; version: string | null } | null>(null);
  const [adminState, setAdminState] = useState<{ status: string; identityStorage: string; requiresHostConsent: boolean } | null>(null);
  const [adminError, setAdminError] = useState("");
  const [adminPending, setAdminPending] = useState(false);
  const [adminCheckAttempt, setAdminCheckAttempt] = useState(0);
  const storageState = useSyncExternalStore(subscribePreferenceStorage, getPreferenceStorageState, getPreferenceStorageState);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const results = normalizedQuery ? searchable.filter(item => `${item.title} ${item.description} ${item.keywords}`.toLocaleLowerCase().includes(normalizedQuery)) : [];
  const active = sections.find(item => item.id === section)!;
  const { address: serviceURL, profile: serviceProfile } = readServiceAddress(signaling);
  const turnRelayIdentity = `${user?.id ?? ""}\u0000${auth?.user.id ?? ""}\u0000${serviceURL}`;
  const currentTurnRelayIdentity = useRef(turnRelayIdentity);
  currentTurnRelayIdentity.current = turnRelayIdentity;
  const currentTurnRelayAuth = useRef(auth);
  currentTurnRelayAuth.current = auth;
  const previousServiceURL = useRef(serviceURL);
  const serviceAddressCopyable = canCopyServiceAddress(serviceURL, serviceProfile);
  const serviceHealthCheckAvailable = serviceURL.trim() !== "" && serviceProfile !== "unconfigured" && serviceProfile !== "invalid";
  const serviceHealthStatus = serviceHealthCheckStatus({
    userPresent: user !== null,
    serviceStatus,
    currentAddress: serviceURL,
    healthResult: serviceHealthCheckResult,
  });
  const serviceLabel = !user && serviceHealthCheckPending ? "正在检查当前服务…" : serviceHealthStatus.label;
  const currentServiceVersion = user && serviceVersionResult?.address === serviceURL && serviceVersionResult.userId === user.id
    ? serviceVersionResult.version
    : null;
  const serviceDiagnosticReport = createServiceDiagnosticReport({
    clientVersion: version,
    serviceProfile,
    signalingStatus: serviceStatus,
    serviceAddress: serviceURL,
    healthCheckPending: serviceHealthCheckPending,
    healthCheckResult: serviceHealthCheckResult,
    serverVersion: currentServiceVersion,
  });

  useEffect(() => {
    if (previousServiceURL.current === serviceURL) return;
    previousServiceURL.current = serviceURL;
    serviceHealthCheckGeneration.current += 1;
    serviceHealthCheckBusy.current = false;
    setServiceHealthCheckPending(false);
    setServiceHealthCheckResult(null);
  }, [serviceURL]);

  useEffect(() => {
    setTurnRelayCheckPending(false);
    setTurnRelayCheckResult(null);
    return () => {
      turnRelayCheckGeneration.current += 1;
      turnRelayCheckController.current?.abort();
      turnRelayCheckController.current = null;
    };
  }, [auth, turnRelayIdentity]);

  useEffect(() => {
    if (!serviceHealthCheckResult || serviceHealthCheckResult.address !== serviceURL) return;
    const { checkedAt } = serviceHealthCheckResult;
    const expiresAt = checkedAt + SERVICE_HEALTH_RESULT_TTL_MS + 1;
    const timeout = window.setTimeout(
      () => {
        autoCheckedServiceAddresses.current.delete(serviceURL);
        setHealthResultExpiryTick(tick => tick + 1);
        if (user !== null) {
          setServiceHealthCheckResult(current =>
            current?.address === serviceURL && current.checkedAt === checkedAt ? null : current,
          );
        }
      },
      Math.max(0, expiresAt - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [user, serviceURL, serviceHealthCheckResult]);

  useEffect(() => {
    let cancelled = false;
    setServiceVersionResult(null);
    if (!user || !auth || auth.user.id !== user.id) return () => { cancelled = true; };
    const address = serviceURL;
    void signaling.serviceVersion(auth.accessToken).then(version => {
      if (!cancelled) setServiceVersionResult({ address, userId: user.id, version });
    });
    return () => { cancelled = true; };
  }, [user?.id, auth?.user.id, auth?.accessToken, serviceURL, signaling]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setAdminState(null); setAdminError("");
    if (user?.role === "admin" && auth && auth.user.id === user.id) {
      setAdminPending(true);
      void signaling.adminStatus(auth.accessToken, controller.signal)
        .then(value => { if (!cancelled) setAdminState(value); })
        .catch(error => { if (!cancelled) setAdminError(friendlyError(error)); })
        .finally(() => { if (!cancelled) setAdminPending(false); });
    } else {
      setAdminPending(false);
    }
    return () => { cancelled = true; controller.abort(); };
  }, [user?.id, user?.role, auth?.user.id, auth?.accessToken, serviceURL, signaling, adminCheckAttempt]);

  useEffect(() => {
    const target = pendingFocus.current;
    if (target === null || normalizedQuery) return;
    pendingFocus.current = null;
    const control = target ? document.getElementById(`${id}-${target}`) : null;
    (control ?? heading.current)?.focus({ preventScroll: true });
    if (control) control.scrollIntoView({ block: "nearest", behavior: "instant" });
  }, [section, normalizedQuery, id]);

  function openSection(next: Section, target = "") {
    pendingFocus.current = target;
    setSection(next); setQuery("");
    if (next === section && !normalizedQuery) { pendingFocus.current = null; heading.current?.focus({ preventScroll: true }); }
  }

  function saveSensitivity(value: number) {
    setSensitivity(value); setSensitivityDraft(String(value)); setSensitivityError("");
    writePreference("remoteassist.gameSensitivity", String(value));
  }

  function validateSensitivity() {
    const value = sensitivityDraft.trim() === "" ? NaN : Number(sensitivityDraft);
    if (!Number.isFinite(value) || value < .25 || value > 4) { setSensitivityError("请输入 0.25 到 4 之间的数值，例如 1.25。"); return; }
    if (Math.abs(value * 20 - Math.round(value * 20)) > .000001) { setSensitivityError("请以 0.05 为步长填写，例如 1.20 或 1.25。"); return; }
    saveSensitivity(value);
  }

  function restoreDefaults() {
    preferences.setTheme("system"); preferences.setLargeText(false); preferences.setReducedMotion(false);
    setQuality("auto"); writePreference("remoteassist.qualityMode", "auto");
    setTouchMode("direct"); writePreference("remoteassist.touchMode", "direct");
    saveSensitivity(1);
    const audioCleared = clearAudioPreferences(browserAudioPreferenceResetStorage());
    setConfirmReset(false);
    setResetNotice(audioCleared
      ? "已恢复界面与远程体验默认值，包括本机音频偏好。服务地址、登录信息和会话记录保持不变。"
      : "界面与远程体验默认值已恢复，但本机音频偏好未能清除。请检查存储权限后重试。服务地址、登录信息和会话记录保持不变。");
  }

  async function copyCurrentServiceAddress() {
    try {
      const copied = await copyServiceAddress(serviceURL, serviceProfile, navigator.clipboard);
      setServiceCopyNotice(copied ? "已复制当前服务地址。" : "复制失败，请检查剪贴板权限，或手动选择服务地址。");
    } catch {
      setServiceCopyNotice("复制失败，请检查剪贴板权限，或手动选择服务地址。");
    }
  }

  async function copyServiceDiagnostic() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard_unavailable");
      await navigator.clipboard.writeText(serviceDiagnosticReport);
      setServiceDiagnosticCopyNotice({ ok: true, message: "已复制服务诊断。" });
      setServiceDiagnosticExpanded(false);
    } catch {
      setServiceDiagnosticCopyNotice({ ok: false, message: "自动复制失败，已展开服务诊断；请选择文本后手动复制。" });
      setServiceDiagnosticExpanded(true);
      if (serviceDiagnosticDetails.current) serviceDiagnosticDetails.current.open = true;
      serviceDiagnosticTextarea.current?.focus();
    }
  }

  const checkCurrentServiceHealth = useCallback(async () => {
    if (!serviceHealthCheckAvailable || serviceHealthCheckBusy.current) return;
    const address = serviceURL;
    const generation = ++serviceHealthCheckGeneration.current;
    serviceHealthCheckBusy.current = true;
    setServiceHealthCheckPending(true);
    setServiceHealthCheckResult(null);
    try {
      const durationMs = await signaling.testServerHealth(address);
      if (generation === serviceHealthCheckGeneration.current) {
        setServiceHealthCheckResult({ address, ok: true, message: serviceHealthCheckSuccessMessage(durationMs), checkedAt: Date.now() });
      }
    } catch (error: unknown) {
      if (generation === serviceHealthCheckGeneration.current) {
        setServiceHealthCheckResult({ address, ok: false, message: serviceHealthCheckMessage(error), checkedAt: Date.now() });
      }
    } finally {
      if (generation === serviceHealthCheckGeneration.current) {
        serviceHealthCheckBusy.current = false;
        setServiceHealthCheckPending(false);
      }
    }
  }, [serviceHealthCheckAvailable, serviceURL, signaling]);

  const checkTurnRelay = useCallback(() => {
    if (!user || !auth || auth.user.id !== user.id || !serviceHealthCheckAvailable) return;
    const generation = ++turnRelayCheckGeneration.current;
    const identity = turnRelayIdentity;
    const requestAuth = auth;
    const previousPeerTask = turnRelayPeerTask.current;
    turnRelayCheckController.current?.abort();
    const controller = new AbortController();
    turnRelayCheckController.current = controller;
    setTurnRelayCheckPending(true);
    setTurnRelayCheckResult(null);

    const isCurrent = () => generation === turnRelayCheckGeneration.current &&
      currentTurnRelayIdentity.current === identity && currentTurnRelayAuth.current === requestAuth;
    let timedOut = false;
    let rejectDeadline!: (reason: Error) => void;
    const deadline = new Promise<never>((_, reject) => { rejectDeadline = reject; });
    const cancelled = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(new Error("turn_check_cancelled")), { once: true });
    });
    // Either promise can settle before a slow prior task or ICE request reaches its race.
    void deadline.catch(() => undefined);
    void cancelled.catch(() => undefined);
    const timeout = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
      rejectDeadline(new Error("turn_check_timeout"));
    }, 15_000);
    let peerTask: Promise<TurnRelayCheckResult> | null = null;
    const task = (async () => {
      try {
        if (previousPeerTask) {
          await Promise.race([previousPeerTask.then(() => undefined, () => undefined), deadline, cancelled]);
        }
        if (!isCurrent() || controller.signal.aborted) return;
        const iceServers = await Promise.race([signaling.iceServers(requestAuth.accessToken), deadline, cancelled]);
        if (!isCurrent() || controller.signal.aborted) return;
        peerTask = testTurnRelay(iceServers, { signal: controller.signal, timeoutMs: TURN_RELAY_CHECK_TIMEOUT_MS });
        turnRelayPeerTask.current = peerTask;
        const result = await Promise.race([peerTask, deadline, cancelled]);
        if (isCurrent() && !controller.signal.aborted) setTurnRelayCheckResult(result);
      } catch {
        if (isCurrent() && (!controller.signal.aborted || timedOut)) {
          setTurnRelayCheckResult({ status: timedOut ? "timeout" : "configuration_failed" });
        }
      } finally {
        window.clearTimeout(timeout);
        // Keep the allocation lock until the helper has completed its abort cleanup.
        await peerTask?.catch(() => undefined);
        if (peerTask && turnRelayPeerTask.current === peerTask) turnRelayPeerTask.current = null;
        if (isCurrent()) {
          turnRelayCheckController.current = null;
          setTurnRelayCheckPending(false);
        }
      }
    })();
    void task;
  }, [auth, serviceHealthCheckAvailable, signaling, turnRelayIdentity, user]);

  const cancelTurnRelayCheck = useCallback(() => {
    turnRelayCheckController.current?.abort();
  }, []);

  const turnRelayResultMessage = turnRelayCheckResult?.status === "passed"
    ? `本机 TURN 中继连通性测试通过${turnRelayCheckResult.relayProtocol ? `（${turnRelayCheckResult.relayProtocol.toUpperCase()}）` : ""}。`
    : turnRelayCheckResult?.status === "turn_not_configured" ? "当前服务未配置 TURN 中继。"
    : turnRelayCheckResult?.status === "allocation_failed" ? "无法分配 TURN 中继地址，请检查服务端 TURN 地址、凭据和防火墙配置。"
    : turnRelayCheckResult?.status === "relay_connectivity_failed" ? "TURN 已分配中继，但本机连通性测试未通过；请检查 TURN 转发端口、防火墙或网络策略。"
    : turnRelayCheckResult?.status === "timeout" ? "TURN 中继测试超时，请检查当前网络和服务端配置后重试。"
    : turnRelayCheckResult?.status === "unsupported" ? "当前运行环境不支持 WebRTC 中继测试。"
    : turnRelayCheckResult?.status === "configuration_failed" ? "无法取得服务端 ICE 配置，请检查登录状态和服务连接后重试。"
    : null;

  useEffect(() => {
    if (user !== null || section !== "connection" || !serviceHealthCheckAvailable) return;
    if (!claimServiceHealthAutoCheck(
      autoCheckedServiceAddresses.current,
      serviceURL,
      serviceHealthCheckResult,
      serviceHealthCheckBusy.current,
    )) return;
    void checkCurrentServiceHealth();
  }, [user, section, serviceURL, serviceHealthCheckAvailable, serviceHealthCheckResult, healthResultExpiryTick, checkCurrentServiceHealth]);

  return <section className="settings-experience" aria-label="设置中心">
    <aside className="settings-sidebar">
      <div className="settings-sidebar-heading"><h2>设置中心</h2><p>按你的设备和习惯调整。</p></div>
      <div className="settings-search">
        <FloatingField id={`${id}-search`} label="搜索设置" help="可搜索画质、鼠标、服务地址等。" type="search" name="settings-search" autoComplete="off" value={query}
          onChange={event => setQuery(event.target.value)} onKeyDown={event => {
            if (event.key === "Escape") { setQuery(""); event.stopPropagation(); }
            if (event.key === "Enter" && results[0]) { event.preventDefault(); openSection(results[0].section, results[0].target); }
          }}/>
      </div>
      <nav className="settings-sidebar-nav" aria-label="设置分类">{sections.map(item =>
        <button key={item.id} type="button" className={section === item.id && !normalizedQuery ? "settings-nav-selected" : ""} aria-current={section === item.id && !normalizedQuery ? "page" : undefined} onClick={() => openSection(item.id)}>
          <span className="settings-nav-icon"><Icon name={item.icon}/></span><span><strong>{item.label}</strong><small>{item.hint}</small></span>
        </button>)}</nav>
      <div className="settings-sidebar-foot"><Icon name="shield"/><span>个人偏好仅存于本机<br/><small>远程设置用于下一次连接</small></span></div>
    </aside>

    <div className="settings-main">
      <header className="settings-page-heading"><div><h2 ref={heading} tabIndex={-1}>{normalizedQuery ? "搜索设置" : active.label}</h2><p>{normalizedQuery ? "找到选项后可直接跳转调整。" : active.hint}</p></div>
        <span className={`settings-save-indicator ${storageState === "memory" ? "storage-warning" : ""}`} role="status" aria-live="polite"><Icon name={storageState === "memory" ? "alert" : storageState === "saved" ? "check" : "settings"}/>{storageState === "memory" ? "仅本次运行有效" : storageState === "saved" ? "已保存到本机" : "更改后自动保存"}</span>
      </header>
      {storageState === "memory" && <StatusMessage error>本地存储不可用。选项已在本次运行中生效，关闭软件后可能丢失；请允许应用使用本地存储。</StatusMessage>}
      {resetNotice && <div className="settings-reset-notice" role="status"><Icon name="check"/><span>{resetNotice}</span><button type="button" className="link-button" onClick={() => setResetNotice("")}>关闭</button></div>}

      {normalizedQuery ? <article className="settings-panel settings-search-results">
        <p className="settings-results-count" role="status" aria-live="polite">找到 {results.length} 项设置</p>
        {results.length ? <ul>{results.map(item => <li key={item.title}><button type="button" onClick={() => openSection(item.section, item.target)}><span><strong>{item.title}</strong><small>{sections.find(group => group.id === item.section)!.label} · {item.description}</small></span><Icon name="arrow"/></button></li>)}</ul>
          : <div className="settings-search-empty"><Icon name="search"/><h3>没有匹配的设置</h3><p>试试“画质”“鼠标”或“服务地址”。</p><button type="button" className="secondary-action" onClick={() => { setQuery(""); document.getElementById(`${id}-search`)?.focus(); }}>清除搜索</button></div>}
      </article> : <>
        {section === "general" && <Panel icon="sun" title="外观与辅助功能" description="调整显示方式，减少阅读和操作负担。">
          <fieldset className="theme-options"><legend>界面主题</legend><p className="field-hint" id={`${id}-theme-help`}>选择跟随系统，或固定使用浅色、深色外观。</p><div>{([{ value: "system", label: "跟随系统", icon: "monitor" }, { value: "light", label: "浅色", icon: "sun" }, { value: "dark", label: "深色", icon: "moon" }] as const).map((option, index) =>
            <label key={option.value} className={preferences.theme === option.value ? "selected" : ""}><input id={index === 0 ? `${id}-theme` : undefined} type="radio" name="settings-theme" value={option.value} checked={preferences.theme === option.value} onChange={() => preferences.setTheme(option.value)} aria-describedby={`${id}-theme-help`}/><Icon name={option.icon}/><span>{option.label}</span></label>)}</div></fieldset>
          <label className="check-row setting-row"><span><strong>更大的文字</strong><small>放大文字与控件，适合高分辨率屏幕。</small></span><input id={`${id}-text`} type="checkbox" role="switch" name="large-text" checked={preferences.largeText} onChange={event => preferences.setLargeText(event.target.checked)}/></label>
          <label className="check-row setting-row"><span><strong>减少界面动画</strong><small>减少过渡效果；系统开启减少动画时也会遵循。</small></span><input id={`${id}-motion`} type="checkbox" role="switch" name="reduced-motion" checked={preferences.reducedMotion} onChange={event => preferences.setReducedMotion(event.target.checked)}/></label>
        </Panel>}

        {section === "streaming" && <>
          <Panel icon="monitor" title="默认远程画质" description="新连接优先使用此档位，连接中也可单独调整。">
            <div className="settings-field"><span><label htmlFor={`${id}-quality`}>画质档位</label><small id={`${id}-quality-help`}>{qualityDetails[quality]}</small></span><select id={`${id}-quality`} name="quality-mode" value={quality} aria-describedby={`${id}-quality-help`} onChange={event => { const mode = event.target.value as QualityMode; setQuality(mode); writePreference("remoteassist.qualityMode", mode); }}><option value="auto">自动平衡（推荐）</option><option value="sharp">清晰优先</option><option value="smooth">流畅优先</option><option value="economy">省带宽</option><option value="game">游戏（1440p60 目标）</option></select></div>
            <Note>画质和帧率取决于两端设备与网络。拥塞时会自动调整，设定目标不代表实测性能。</Note>
          </Panel>
          <Panel icon="devices" title="触控与游戏视角" description="选择适合手机、平板和鼠标的默认行为。">
            <fieldset className="settings-choice-group"><legend>默认触控方式</legend><div className="settings-choice-grid">{([{ value: "direct", label: "直触", detail: "点击位置映射到远程鼠标" }, { value: "touchpad", label: "触控板", detail: "滑动相对移动，抬手不跳位" }] as const).map((option, index) =>
              <label key={option.value} className={touchMode === option.value ? "selected" : ""}><input id={index === 0 ? `${id}-touch` : undefined} type="radio" name="settings-touch-mode" value={option.value} checked={touchMode === option.value} onChange={() => { setTouchMode(option.value); writePreference("remoteassist.touchMode", option.value); }}/><span><strong>{option.label}</strong><small>{option.detail}</small></span></label>)}</div></fieldset>
            <div className="settings-field settings-range-field"><span><strong id={`${id}-sensitivity-title`}>游戏鼠标灵敏度</strong><small id={`${id}-sensitivity-help`}>0.25× 至 4×，以 0.05 递增。输入数值后离开输入框应用。</small></span><div className="settings-exact-control"><input type="range" aria-label="游戏鼠标灵敏度滑块" aria-describedby={`${id}-sensitivity-help`} name="sensitivity-slider" min="0.25" max="4" step="0.05" value={sensitivity} onChange={event => saveSensitivity(Number(event.target.value))}/><div className="settings-number-wrap"><label htmlFor={`${id}-sensitivity`} className="sr-only">游戏鼠标灵敏度数值</label><input id={`${id}-sensitivity`} type="number" name="sensitivity-value" inputMode="decimal" autoComplete="off" min="0.25" max="4" step="0.05" value={sensitivityDraft} aria-invalid={sensitivityError ? true : undefined} aria-describedby={`${id}-sensitivity-help${sensitivityError ? ` ${id}-sensitivity-error` : ""}`} onChange={event => setSensitivityDraft(event.target.value)} onBlur={validateSensitivity} onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }}/><span aria-hidden="true">×</span></div></div></div>
            {sensitivityError && <p id={`${id}-sensitivity-error`} className="field-error" role="alert">{sensitivityError}</p>}
            <Note>游戏视角控制需要手动开启鼠标捕获。按 Esc 退出捕获，再按 Esc 暂停操作；部分游戏可能不接受标准模拟输入。</Note>
          </Panel>
        </>}

        {section === "connection" && <>
          <Panel icon="grid" title="连接服务" description="手机、平板和电脑需要使用同一个服务地址。">
            <div className="settings-service-card"><span className={`settings-service-mark ${serviceHealthStatus.online ? "online" : ""}`}><i/></span><div className="settings-service-copy"><strong role="status" aria-live="polite">{serviceLabel}</strong><small>{serviceURL || serviceProfileLabel(serviceProfile)}</small><small>服务类型：{serviceProfileLabel(serviceProfile)}</small><small>服务端版本：{currentServiceVersion ?? "未知"}</small></div><button id={`${id}-copy-server`} className="secondary-action" type="button" onClick={() => void copyCurrentServiceAddress()} disabled={!serviceAddressCopyable}>复制当前服务地址</button><button id={`${id}-server`} className="secondary-action" type="button" onClick={onChangeServer}>修改服务地址</button></div>
            {serviceCopyNotice && <p className="field-hint" role="status" aria-live="polite">{serviceCopyNotice}</p>}
            <div className="settings-action-row"><button id={`${id}-copy-service-diagnostic`} type="button" className="secondary-action" onClick={() => void copyServiceDiagnostic()}>复制服务诊断</button></div>
            {serviceDiagnosticCopyNotice && <div className="field-hint" role={serviceDiagnosticCopyNotice.ok ? "status" : "alert"} aria-live={serviceDiagnosticCopyNotice.ok ? "polite" : "assertive"}><span>{serviceDiagnosticCopyNotice.message}</span>{!serviceDiagnosticCopyNotice.ok && <button type="button" className="secondary-action" onClick={() => void copyServiceDiagnostic()}>再次复制服务诊断</button>}</div>}
            <details ref={serviceDiagnosticDetails} className="settings-service-diagnostic" open={serviceDiagnosticExpanded} onToggle={event => setServiceDiagnosticExpanded(event.currentTarget.open)}>
              <summary>查看服务诊断</summary>
              <p id={`${id}-service-diagnostic-help`} className="field-hint">可选择下方文本手动复制。报告会随当前服务和健康状态更新。</p>
              <textarea ref={serviceDiagnosticTextarea} aria-label="服务诊断报告（只读）" aria-describedby={`${id}-service-diagnostic-help`} readOnly rows={8} value={serviceDiagnosticReport} onFocus={event => event.currentTarget.select()}/>
            </details>
            <div className="settings-action-row"><button id={`${id}-check-server`} type="button" className="secondary-action" onClick={() => void checkCurrentServiceHealth()} disabled={!serviceHealthCheckAvailable || serviceHealthCheckPending}>{serviceHealthCheckPending ? "正在检查当前服务…" : "检查当前服务"}</button></div>
            {serviceHealthCheckPending && <p className="field-hint" role="status" aria-live="polite">正在匿名检查当前服务健康状态…</p>}
            {serviceHealthStatus.healthResult && <p className="field-hint" role={serviceHealthStatus.healthResult.ok ? "status" : "alert"} aria-live={serviceHealthStatus.healthResult.ok ? "polite" : "assertive"}>{serviceHealthStatus.healthResult.message}</p>}
            {user && auth?.user.id === user.id && <>
              <div className="settings-action-row"><button id={`${id}-check-turn`} type="button" className="secondary-action" onClick={() => checkTurnRelay()} disabled={!serviceHealthCheckAvailable}>{turnRelayCheckPending ? "重新测试 TURN 中继" : "测试 TURN 中继"}</button>{turnRelayCheckPending && <button id={`${id}-cancel-turn`} type="button" className="secondary-action" onClick={cancelTurnRelayCheck}>取消测试</button>}</div>
              {turnRelayCheckPending && <p className="field-hint" role="status" aria-live="polite">正在测试本机 TURN 中继连通性…</p>}
              {turnRelayResultMessage && <p className="field-hint" role={turnRelayCheckResult?.status === "passed" ? "status" : "alert"} aria-live={turnRelayCheckResult?.status === "passed" ? "polite" : "assertive"}>{turnRelayResultMessage}</p>}
              <p className="field-hint">测试只在你点击后创建短时本机中继连接，会产生少量 TURN 流量。结果仅验证本机本次中继路径，不代表第二台设备或公网已验证。</p>
            </>}
            <Note>{serviceProfileDescription(serviceProfile)} 社区服务尚未提供；RemoteAssist 不默认连接第三方服务器。切换服务将退出当前账号并重新载入，请先结束正在进行的远程连接。</Note>
          </Panel>
          <Panel icon="shield" title="连接与隐私" description="访问状态保持可见，电脑端可随时暂停远程访问。">
            <ul className="settings-feature-list"><li><Icon name="check"/><span>同账号设备按设备归属校验，连接时无需临时连接码。</span></li><li><Icon name="check"/><span>优先使用设备直连，无法直连时才使用 TURN 中继。</span></li><li><Icon name="check"/><span>失焦、会话过期或断开时释放远程输入。</span></li><li><Icon name="check"/><span>会话摘要只保存时间、结果和传输路径，不保存画面与键盘内容。</span></li></ul>
          </Panel>
        </>}

        {section === "account" && <>
          <Panel icon="devices" title="账号与设备" description="账号信息和设备归属由当前服务维护。">
            {user ? <><div className="settings-profile"><span className="settings-avatar" aria-hidden="true">{user.username.slice(0, 1).toUpperCase()}</span><span><strong>{user.username}</strong><small>{user.role === "admin" ? "管理员账号" : "RemoteAssist 账号"}</small></span></div><dl className="settings-account-details"><div className="setting-row"><dt>邮箱</dt><dd>{user.email}</dd></div><div className="setting-row"><dt>账号角色</dt><dd>{user.role === "admin" ? "管理员" : "普通用户"}</dd></div><div className="setting-row"><dt>当前设备</dt><dd>{device?.deviceName ?? "等待设备登记"}</dd></div></dl><div className="settings-action-row"><button type="button" className="secondary-action" onClick={() => onNavigate("My Devices")}>管理我的设备</button><button type="button" className="secondary-action" onClick={() => onNavigate("Sessions")}>管理会话记录</button></div></>
              : <div className="settings-empty-account"><span className="settings-panel-icon"><Icon name="shield"/></span><div><strong>登录后管理账号</strong><p>未登录时也能调整本机外观和远程体验偏好。</p><button type="button" className="primary-action" onClick={onLogin}>登录账号</button></div></div>}
          </Panel>
          {user?.role === "admin" && <AdminServiceCheckPanel state={adminState} error={adminError} pending={adminPending} onRetry={() => {
            if (adminPending) return;
            setAdminPending(true);
            setAdminCheckAttempt(attempt => attempt + 1);
          }}/>}
        </>}

        {section === "about" && <>
          <Panel icon="monitor" title="RemoteAssist" description="连接你的设备，访问状态始终可见。"><div className="setting-row"><span>版本</span><strong>{version}</strong></div><div className="setting-row"><span>运行环境</span><strong>{androidClient ? "Android 控制端" : nativeDesktop ? "Windows 桌面端" : "浏览器 / WebView"}</strong></div><div className="setting-row"><span>发布通道</span><strong>{version.includes("alpha") ? "Alpha 预览版" : "正式版本"}</strong></div><Note>当前版本未接入自动更新与系统声音传输。具体游戏控制和跨网体验仍需实机验证。</Note></Panel>
          <article className="settings-panel settings-feedback-panel"><div><h3>反馈问题，帮助改进体验</h3><p>生成包含版本和当前状态的反馈报告，由你复制并发送。</p></div><button type="button" className="secondary-action" onClick={onFeedback}>生成反馈报告</button></article>
        </>}
        {(section === "general" || section === "streaming") && <footer className="settings-defaults"><p>需要重新开始？只重置界面和远程体验偏好。</p><button type="button" className="link-button" onClick={() => setConfirmReset(true)}>恢复默认设置</button></footer>}
      </>}
    </div>
    {confirmReset && <ConfirmDialog title="恢复默认设置？" description="主题、字号、动画、画质、触控和鼠标灵敏度将恢复默认。不会修改服务地址、登录信息、设备绑定或会话记录。" confirmLabel="恢复默认设置" onCancel={() => setConfirmReset(false)} onConfirm={restoreDefaults}/>}
  </section>;
}

type AdminServiceCheckState = { status: string; identityStorage: string; requiresHostConsent: boolean };

export function AdminServiceCheckPanel({ state, error, pending, onRetry }: {
  state: AdminServiceCheckState | null;
  error: string;
  pending: boolean;
  onRetry: () => void;
}) {
  return <Panel icon="settings" title="管理员服务检查" description="只读检查当前服务角色和账号存储类型。">
    {error && <><StatusMessage error>{error}</StatusMessage><div className="settings-action-row"><button type="button" className="secondary-action" disabled={pending} onClick={onRetry}>{pending ? "正在重新检查…" : "重新检查服务状态"}</button></div></>}
    <div className="setting-row"><span>服务端角色校验</span><strong role="status" aria-live="polite">{pending ? "正在检查…" : state ? "已通过" : error ? "检查失败" : "尚未检查"}</strong></div>
    <div className="setting-row"><span>账号存储</span><strong>{pending ? "正在检查…" : state?.identityStorage === "memory" ? "本机预览（内存）" : state?.identityStorage === "postgresql" ? "PostgreSQL" : "待检查"}</strong></div>
    <Note>管理员身份不改变设备归属校验。</Note>
  </Panel>;
}
