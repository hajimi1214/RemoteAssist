import { useState } from "react";
import { androidClient } from "./platform";
import type { SignalingClient } from "./signaling";
import { normalizeServerAddress } from "./mobileInput";
import { developmentBuild, lanTestBuild } from "./lanTest";
import { classifyServiceAddress, readServiceAddress, serviceProfileDescription, serviceProfileLabel } from "./serviceProfile";
import { FloatingField } from "./forms";
import { ModalFrame } from "./workspaceChrome";
import { Icon } from "./ui";

export function MobileHome({ signedIn, username, signaling, onConnect, onServer }: { signedIn: boolean; username?: string; signaling: SignalingClient; onConnect: () => void; onServer: () => void }) {
  const { address, profile } = readServiceAddress(signaling);
  return <section className="mobile-home"><div className="mobile-welcome"><span className="eyebrow">{androidClient?"REMOTEASSIST · 移动控制端":"REMOTEASSIST · 我的设备"}</span><h2>电脑不在身边，<br/><em>操作依然顺手。</em></h2><p>{signedIn ? `${username}，准备好连接你的电脑了吗？` : "登录同一个账号，直接连接你的在线 Windows 电脑。"}</p><span className="mobile-welcome-icon"><Icon name="monitor"/></span></div>
    <button className="mobile-connect-card" onClick={onConnect}><span><Icon name="devices"/></span><div><strong>连接我的电脑</strong><small>{signedIn?"选择同账号在线电脑":"登录后选择同账号在线电脑"}</small></div><Icon name="arrow"/></button>
    <ol className="mobile-start-steps"><li><b>1</b><span><strong>电脑保持在线</strong><small>运行新版 Windows 客户端并登录。</small></span></li><li><b>2</b><span><strong>选择我的设备</strong><small>手机与电脑连接同一信令服务。</small></span></li><li><b>3</b><span><strong>直接进入桌面</strong><small>点击、拖拽、滚动，也可以发送中文。</small></span></li></ol>
    <button className="mobile-server-link" onClick={onServer}><Icon name="settings"/><span>服务地址<small>{address || serviceProfileLabel(profile)}</small><small>服务类型：{serviceProfileLabel(profile)}</small></span><Icon name="arrow"/></button>
  </section>;
}

export function MobileGuestPage({ page, signaling, onLogin, onServer }: { page: "My Devices" | "Sessions"; signaling: SignalingClient; onLogin: () => void; onServer: () => void }) {
  const sessions = page === "Sessions";
  const { address, profile } = readServiceAddress(signaling);
  return <section className="mobile-guest-page"><span className="guest-feature-icon"><Icon name={sessions ? "history" : "devices"}/></span><h2>{sessions ? "登录后查看协助记录" : "登录后管理设备"}</h2><p>{sessions ? "登录后可以查看连接时间、方向、结果和传输路径。" : "登录后可以查看设备、添加备注并发起协助请求。"}</p><button className="primary-action" onClick={onLogin}>登录后使用<Icon name="arrow"/></button><button className="mobile-server-link" onClick={onServer}><Icon name="settings"/><span>服务地址<small>{address || serviceProfileLabel(profile)}</small><small>服务类型：{serviceProfileLabel(profile)}</small></span><Icon name="arrow"/></button></section>;
}

export function ServerDialog({ signaling, onSave, onClose }: { signaling: SignalingClient; onSave: (url: string) => Promise<void>; onClose: () => void }) {
  const [service,setService]=useState(()=>readServiceAddress(signaling));const [error,setError]=useState("");const [busy,setBusy]=useState(false);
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
  return <ModalFrame title="连接服务设置" onClose={onClose} className="server-dialog"><span className="eyebrow">连接你的服务</span><h2>手机和电脑用同一地址</h2><p>{serviceHelp}</p><div className="service-profile-summary" aria-live="polite"><strong>服务类型：{serviceProfileLabel(profile)}</strong><span>{serviceProfileDescription(profile)}</span><small>社区服务尚未提供；RemoteAssist 不默认连接第三方服务器。</small></div><form noValidate onSubmit={event=>{event.preventDefault();if(busy)return;let next:string;try{next=normalizeServerAddress(url);}catch{setError(validationError);return;}setBusy(true);void onSave(next).catch((error: unknown)=>{setError(error instanceof Error&&error.message==="server_address_storage_unavailable"?"无法保存服务地址，原服务和登录状态均未更改。":error instanceof Error&&error.message==="server_address_storage_probe_cleanup_failed"?"无法清理临时存储检查项，尚未退出登录。请检查服务地址存储后重试。":error instanceof Error&&error.message==="server_address_save_after_auth_clear_failed"?"登录凭据已清除，但服务地址未能保存。请检查浏览器存储后重新登录。":error instanceof Error&&error.message==="stored_auth_clear_failed"?"无法清除旧服务器登录凭据，服务地址未更改。":error instanceof Error&&error.message==="native_capture_clear_failed"?"无法确认旧会话已结束，服务地址未更改。请先停止远程访问后重试。":"保存失败，请重试。");setBusy(false);});}}>
    <FloatingField label="服务地址" help={transportHelp} value={url} onChange={event=>{setService({address:event.target.value,profile:classifyServiceAddress(event.target.value)});setError("");}} type="url" autoCapitalize="none" spellCheck={false} autoComplete="url" data-initial-focus required error={error} disabled={busy}/><p className="field-hint">切换地址将退出当前账号，需要重新登录。这里仅保存服务地址。</p><button type="submit" className="primary-action wide-action" disabled={busy}>{busy?"正在保存…":"保存并重新载入"}</button></form></ModalFrame>;
}
