import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Device } from "./signaling";
import { ConfirmDialog, Icon } from "./ui";
import { activateDeviceFromList, canDirectControl, classifyDirectControlClient } from "./deviceActivation";
import { removeDeviceFavorite } from "./deviceFavorites";
import { formatDeviceLastSeen } from "./deviceLastSeen";
import { sortDevices, type DeviceSort } from "./deviceSort";
import { deviceAvailabilityHint } from "./deviceAvailabilityHint";
import type { PresenceDevice } from "./devicePresence";
import { shouldShowServiceSetupPrompt } from "./deviceEmptyState";
import { DeviceRefreshGate } from "./deviceRefreshGate";
import { browserDeviceSelectionPreferenceStorage, readLastSelectedDeviceId, writeLastSelectedDeviceId } from "./deviceSelectionPreference";
import { browserDeviceSortPreferenceStorage, readDeviceSortPreference, writeDeviceSortPreference } from "./deviceSortPreference";

type Layout = "focus" | "grid" | "list";
type DeviceFilter = "all" | "online" | "offline" | "windows";
const DEVICE_NOTE_MAX_CODE_POINTS = 120;
const SERVICE_SETUP_GUIDANCE = "请在另一台电脑上连接同一连接服务，并用同一账号登录，同时保持 RemoteAssist 运行。";
function FavoriteIcon({ filled = false }: { filled?: boolean }) {
  return <svg className="ui-icon" viewBox="0 0 24 24" fill={filled ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true"><path d="m12 3 2.8 5.7 6.3.9-4.6 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9Z"/></svg>;
}
function PlatformIcon({ device }: { device: Device }) {
  return <span className={`device-platform-icon ${device.osName === "Windows" ? "windows-platform" : ""}`}>{device.osName === "Windows" ? <svg className="device-windows-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 3h8v8H3zm10 0h8v8h-8zM3 13h8v8H3zm10 0h8v8h-8z"/></svg> : <Icon name="devices"/>}</span>;
}
function LayoutIcon({ value }: { value: Layout }) {
  return <svg className="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">{value === "focus" ? <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 15h18"/></> : value === "grid" ? <><rect x="3" y="4" width="7" height="7" rx="1"/><rect x="14" y="4" width="7" height="7" rx="1"/><rect x="3" y="15" width="7" height="5" rx="1"/><rect x="14" y="15" width="7" height="5" rx="1"/></> : <><path d="M9 6h12M9 12h12M9 18h12"/><rect x="3" y="5" width="2" height="2" rx=".3"/><rect x="3" y="11" width="2" height="2" rx=".3"/><rect x="3" y="17" width="2" height="2" rx=".3"/></>}</svg>;
}
function readFavorites(owner: string): string[] {
  if (!owner) return [];
  try { const raw = localStorage.getItem(`remoteassist.favoriteDevices.${encodeURIComponent(owner)}`); if (!raw || raw.length > 10000) return []; const value: unknown = JSON.parse(raw); return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === "string" && item.length <= 128))].slice(0,50) : []; } catch { return []; }
}
function readLayout(owner: string): Layout {
  if (!owner) return "focus";
  try { const value = localStorage.getItem(`remoteassist.deviceLayout.${encodeURIComponent(owner)}`); return value === "grid" || value === "list" ? value : "focus"; } catch { return "focus"; }
}
function deviceTitle(item: Device) { return item.note || item.deviceName; }
function readyToConnect(item: Device, currentDevice: Device | null) { return canDirectControl(item,currentDevice); }
function clientCompatibility(item: Device) { return item.current || item.osName !== "Windows" ? "supported" : classifyDirectControlClient(item); }
function clientUpgradeGuide(item: Device) {
  if (clientCompatibility(item) !== "outdated") return null;
  return <details className="device-upgrade-guide" aria-label="电脑端升级方法"><summary>查看升级方法</summary><ol>
    <li>从服务管理员或你信任的分发渠道取得 Windows 安装包，版本至少为 0.10。</li>
    <li>在被控电脑上手动退出旧版 RemoteAssist，运行安装器，并按 Windows 确认或 UAC 提示完成更新。</li>
    <li>启动新版并登录同一服务和账号，然后刷新设备列表。连接仍需你手动点击“进入桌面”。</li>
  </ol></details>;
}
function stateLabel(item: PresenceDevice, currentDevice: Device | null) { const compatibility = clientCompatibility(item);return item.current || item.id === currentDevice?.id ? "当前设备" : item.osName !== "Windows" ? item.osName === "Android" ? "移动控制端" : "浏览器控制端" : compatibility === "outdated" ? "需要升级" : compatibility === "unknown" ? "版本待确认" : item.presenceUnknown ? "状态未知" : item.online ? "可连接" : "离线"; }
function presenceLabel(item: PresenceDevice) { return item.presenceUnknown ? "状态未知" : item.online ? "在线" : "离线"; }
function availabilityHintId(item: Device) { return `device-availability-${encodeURIComponent(item.id)}`; }
function DesktopArtwork({ compact = false, platform = "Windows" }: { compact?: boolean; platform?: string }) {
  return <div className={`device-desktop-scenery${compact ? " compact-scenery" : ""}`} aria-hidden="true"><span className="desktop-orb"/><span className="desktop-orb small-orb"/><span className="desktop-wallpaper-ribbon"/><div className="device-preview-monitor"><div className="preview-monitor-top"><i/><i/><i/><span/></div><div className="preview-monitor-workspace"><span className="preview-window-nav"/><div><b/><section><i/><i/></section><em/><em/></div></div><div className="preview-monitor-dock"><i/><i/><i/><i/></div></div><div className="preview-device-accent"><Icon name={platform === "Windows" ? "monitor" : "devices"}/><span>{platform}<span>{platform === "Windows" ? "远程电脑" : "控制端设备"}</span></span></div></div>;
}

export function DeviceWorkspace({ devices, currentDevice, initialSearchQuery, onInitialSearchConsumed, onConnect, onRefresh, onUpdateNote, onRevokeDevice, onOpenServiceSettings }: { devices: PresenceDevice[]; currentDevice: Device | null; initialSearchQuery?: string; onInitialSearchConsumed?: () => void; onConnect: (device: Device) => void; onRefresh: () => Promise<boolean | void>; onUpdateNote: (deviceId: string, note: string) => Promise<Device>; onRevokeDevice: (deviceId: string) => Promise<void>; onOpenServiceSettings: () => void }) {
  const owner = currentDevice?.userId ?? devices[0]?.userId ?? "";
  const selectionPreferenceStorage = browserDeviceSelectionPreferenceStorage();
  const sortPreferenceStorage = browserDeviceSortPreferenceStorage();
  const refreshGate = useRef(new DeviceRefreshGate()).current;
  const previousRefreshing = useRef(false);
  const lastRefreshSucceeded = useRef<boolean | undefined | null>(null);
  const [refreshRequest, setRefreshRequest] = useState<{ owner: string; id: number } | null>(null);
  const refreshing = refreshRequest?.owner === owner && refreshGate.isRefreshing(owner);
  const [favoriteState,setFavoriteState] = useState(() => ({owner,ids:readFavorites(owner)}));
  const favorites = favoriteState.owner === owner ? favoriteState.ids : [];
  const [layoutState,setLayoutState] = useState(() => ({owner,value:readLayout(owner)}));
  const layout = layoutState.owner === owner ? layoutState.value : "focus";
  const [sort,setSort] = useState<DeviceSort>(() => readDeviceSortPreference(owner, sortPreferenceStorage));
  const [selected,setSelected] = useState(() => readLastSelectedDeviceId(owner, selectionPreferenceStorage));
  const [query,setQuery] = useState(initialSearchQuery ?? "");
  const [recoverySearchActive,setRecoverySearchActive] = useState(!!initialSearchQuery);
  const [group,setGroup] = useState<"all" | "favorites">("all");
  const [filter,setFilter] = useState<DeviceFilter>("all");
  const [expanded,setExpanded] = useState(true);
  const [menuOpen,setMenuOpen] = useState(false);
  const [showDetails,setShowDetails] = useState(false);
  const [message,setMessage] = useState("");
  const [noteEditor,setNoteEditor] = useState<{deviceId:string;draft:string;error:string}|null>(null);
  const [noteSaving,setNoteSaving] = useState(false);
  const [revokeDialog,setRevokeDialog] = useState<{deviceId:string;name:string;error:string}|null>(null);
  const [revokeSaving,setRevokeSaving] = useState(false);
  const revokeInFlight = useRef(false);
  const menu = useRef<HTMLDivElement>(null);
  async function refreshDevices() {
    const request = refreshGate.begin(owner);
    if (request === null) return;
    setRefreshRequest({ owner, id: request });
    lastRefreshSucceeded.current = false;
    try {
      const result = await onRefresh();
      lastRefreshSucceeded.current = result === true ? true : result === false ? false : undefined;
    } finally {
      if (refreshGate.finish(owner, request)) {
        setRefreshRequest(current => current?.id === request ? null : current);
      }
    }
  }
  useEffect(() => {
    if (previousRefreshing.current && !refreshing)
      setMessage(lastRefreshSucceeded.current === false
        ? "设备列表刷新失败；当前仍显示上次结果，请按提示重试。"
        : lastRefreshSucceeded.current === true
          ? "设备列表已刷新，在线状态已更新。"
          : "刷新未开始；另一个刷新操作仍在进行，请稍后再试。");
    if (!refreshing) lastRefreshSucceeded.current = null;
    previousRefreshing.current = refreshing;
  }, [refreshing]);
  useEffect(() => { setFavoriteState({owner,ids:readFavorites(owner)});setLayoutState({owner,value:readLayout(owner)});setSort(readDeviceSortPreference(owner, sortPreferenceStorage));setSelected(readLastSelectedDeviceId(owner, selectionPreferenceStorage));setQuery("");setRecoverySearchActive(false);setFilter("all");setGroup("all");setMenuOpen(false);setShowDetails(false);setMessage("");setNoteEditor(null);setRevokeDialog(null); },[owner]);
  useEffect(() => {
    if (!initialSearchQuery) return;
    setQuery(initialSearchQuery);
    setSelected("");
    setRecoverySearchActive(true);
    setFilter("all");
    setGroup("all");
    onInitialSearchConsumed?.();
  }, [initialSearchQuery]);
  useEffect(() => { if (!menuOpen) return; const outside = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node)) setMenuOpen(false); }; const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { setMenuOpen(false);menu.current?.querySelector<HTMLButtonElement>(":scope > button")?.focus(); } }; document.addEventListener("pointerdown",outside);document.addEventListener("keydown",escape);return()=>{document.removeEventListener("pointerdown",outside);document.removeEventListener("keydown",escape);}; },[menuOpen]);
  const ownDevices = devices.filter(item => !!owner && item.userId === owner);
  const remoteDeviceCount = ownDevices.filter(item => !item.current && item.id !== currentDevice?.id).length;
  const onlineCount = ownDevices.filter(item=>item.online).length;
  const presenceUnknownCount = ownDevices.filter(item=>item.presenceUnknown).length;
  const favoriteDevices = ownDevices.filter(item => favorites.includes(item.id));
  const groupDevices = ownDevices.filter(item=>group === "all" || favorites.includes(item.id));
  const visible = groupDevices.filter(item => (filter === "all" || filter === "online" && item.online || filter === "offline" && !item.online && !item.presenceUnknown || filter === "windows" && item.osName === "Windows") && `${item.deviceName} ${item.note} ${item.osName}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const orderedVisible = sortDevices(visible,sort) as PresenceDevice[];
  const showServiceSetupPrompt = shouldShowServiceSetupPrompt(remoteDeviceCount,group,query,filter);
  const target = orderedVisible.find(item => item.id === selected) ?? (recoverySearchActive ? undefined : orderedVisible.find(item => readyToConnect(item,currentDevice)) ?? orderedVisible.find(item => !item.current && item.osName === "Windows") ?? orderedVisible[0]);
  const connectable = !!target && readyToConnect(target,currentDevice);
  const name = target ? deviceTitle(target) : "";
  const selectDevice = (item: Device) => { if (!noteSaving && noteEditor?.deviceId !== item.id) setNoteEditor(null);setSelected(item.id);writeLastSelectedDeviceId(owner,item.id,selectionPreferenceStorage);setMenuOpen(false);setShowDetails(recoverySearchActive);setMessage(""); };
  const activateDevice = (item: Device) => { writeLastSelectedDeviceId(owner,item.id,selectionPreferenceStorage); return recoverySearchActive ? selectDevice(item) : activateDeviceFromList(item,currentDevice,onConnect,selectDevice); };
  const chooseLayout = (value: Layout) => { setLayoutState({owner,value});setMenuOpen(false);if(owner)try{localStorage.setItem(`remoteassist.deviceLayout.${encodeURIComponent(owner)}`,value);}catch{setMessage("布局已更新，本机保存失败。");} };
  const chooseSort = (value: DeviceSort) => { if(target)setSelected(target.id);setSort(writeDeviceSortPreference(owner,value,sortPreferenceStorage));setMenuOpen(false); };
  const canRevoke = (item: Device) => !!currentDevice && item.userId === currentDevice.userId && !item.current && item.id !== currentDevice.id;
  const beginRevoke = (item: Device) => { if (!canRevoke(item) || revokeSaving) return;setRevokeDialog({deviceId:item.id,name:deviceTitle(item),error:""});setMenuOpen(false); };
  const confirmRevoke = async () => {
    const pending = revokeDialog;
    if (!pending || revokeInFlight.current) return;
    const item = ownDevices.find(device => device.id === pending.deviceId);
    if (!item || !canRevoke(item)) { setRevokeDialog(null);return; }
    revokeInFlight.current = true;
    setRevokeSaving(true);
    setRevokeDialog(current => current?.deviceId === item.id ? { ...current,error:"" } : current);
    try {
      await onRevokeDevice(item.id);
      const remainingFavorites = removeDeviceFavorite(favorites,item.id);
      const favoriteSaved = remainingFavorites.length === favorites.length || (() => {
        setFavoriteState(current => current.owner === owner ? { owner,ids:remainingFavorites } : current);
        try { localStorage.setItem(`remoteassist.favoriteDevices.${encodeURIComponent(owner)}`,JSON.stringify(remainingFavorites));return true; } catch { return false; }
      })();
      setRevokeDialog(current => current?.deviceId === item.id ? null : current);
      setSelected(current => current === item.id ? "" : current);
      setNoteEditor(current => current?.deviceId === item.id ? null : current);
      setShowDetails(false);
      setMessage(favoriteSaved ? `${pending.name} 已撤销。` : `${pending.name} 已撤销，但本机收藏记录未能清理。`);
    } catch {
      const error = "设备撤销失败，请重试。";
      setRevokeDialog(current => current?.deviceId === item.id ? { ...current,error } : current);
      setMessage(error);
    } finally {
      revokeInFlight.current = false;
      setRevokeSaving(false);
    }
  };
  const toggleFavorite = (item: Device = target!) => {
    if (!item || !owner) return;
    const removing = favorites.includes(item.id);
    const ids = removing ? favorites.filter(id=>id!==item.id) : [...favorites,item.id].slice(-50);
    setFavoriteState({owner,ids});setMenuOpen(false);menu.current?.querySelector<HTMLButtonElement>(":scope > button")?.focus();
    try { localStorage.setItem(`remoteassist.favoriteDevices.${encodeURIComponent(owner)}`,JSON.stringify(ids));setMessage(removing ? "已取消收藏。" : "已收藏此设备。"); } catch { setMessage("收藏已在本次运行更新，本机保存失败。"); }
  };
  const editNote = (item: Device) => { if (noteSaving) return;setSelected(item.id);setNoteEditor({deviceId:item.id,draft:item.note,error:""});setMessage("");setMenuOpen(false); };
  const saveNote = async (event: FormEvent<HTMLFormElement>, deviceId: string) => {
    event.preventDefault();
    if (!noteEditor || noteEditor.deviceId !== deviceId || noteSaving) return;
    const note = noteEditor.draft.trim();
    if (Array.from(note).length > DEVICE_NOTE_MAX_CODE_POINTS) {
      setNoteEditor(current => current?.deviceId === deviceId ? { ...current,error:"备注不能超过 120 个 Unicode 字符。" } : current);
      return;
    }
    setNoteSaving(true);
    try {
      await onUpdateNote(deviceId,note);
      setNoteEditor(current => current?.deviceId === deviceId ? null : current);
      setMessage("设备备注已保存。");
    } catch {
      setNoteEditor(current => current?.deviceId === deviceId ? { ...current,error:"备注保存失败，请重试。" } : current);
    } finally {
      setNoteSaving(false);
    }
  };
  const noteForm = (item: Device) => {
    if (noteEditor?.deviceId !== item.id) return null;
    const inputId = `device-note-input-${encodeURIComponent(item.id)}`;
    const countId = `${inputId}-count`;
    const errorId = `${inputId}-error`;
    const noteLength = Array.from(noteEditor.draft.trim()).length;
    const noteTooLong = noteLength > DEVICE_NOTE_MAX_CODE_POINTS;
    const noteError = noteTooLong ? "备注不能超过 120 个 Unicode 字符。" : noteEditor.error;
    return <form className="note-form" style={layout === "list" ? { gridColumn: "1 / -1" } : undefined} onSubmit={event=>saveNote(event,item.id)}><label htmlFor={inputId}>设备备注<input id={inputId} type="text" value={noteEditor.draft} disabled={noteSaving} autoFocus aria-invalid={noteError?true:undefined} aria-describedby={`${countId}${noteError?` ${errorId}`:""}`} onChange={event=>setNoteEditor(current=>current?.deviceId===item.id?{...current,draft:event.target.value,error:""}:current)}/><small id={countId} aria-live="polite" aria-atomic="true">{noteLength}/{DEVICE_NOTE_MAX_CODE_POINTS} 个字符</small></label><div><button className="primary-action" type="submit" disabled={noteSaving||noteTooLong}>{noteSaving?"保存中…":"保存备注"}</button><button className="secondary-action" type="button" disabled={noteSaving} onClick={()=>setNoteEditor(null)}>取消</button></div>{noteError&&<p id={errorId} className="field-error" role="alert">{noteError}</p>}</form>;
  };
  const title = !target ? "" : target.current || target.id === currentDevice?.id ? "这是当前设备" : target.osName !== "Windows" ? "移动与浏览器控制端" : clientCompatibility(target) === "outdated" ? "需要升级电脑端" : clientCompatibility(target) === "unknown" ? "版本待确认" : target.presenceUnknown ? "设备状态未知" : !target.online ? "设备已离线" : "进入桌面";
  const targetAvailabilityHint = target ? deviceAvailabilityHint(target,currentDevice) : "";
  const subtitle = targetAvailabilityHint || "同账号直连，无需连接码";
  const resetFilters = () => { setQuery("");setRecoverySearchActive(false);setFilter("all");if(group === "favorites" && !favoriteDevices.length)setGroup("all"); };
  const connectButton = (item: PresenceDevice) => <button className="device-connect-button" disabled={!readyToConnect(item,currentDevice) || recoverySearchActive && target?.id !== item.id} aria-label={`全屏操控 ${deviceTitle(item)}`} aria-describedby={recoverySearchActive && target?.id !== item.id ? "device-recovery-selection-hint" : !readyToConnect(item,currentDevice) && deviceAvailabilityHint(item,currentDevice) ? availabilityHintId(item) : undefined} onClick={()=>onConnect(item)}><Icon name="monitor"/>进入桌面</button>;
  return <section className={`device-workspace layout-${layout}`}>
    <aside className="device-sidebar" aria-label="设备列表与分组">
      <div className="device-sidebar-label">DEVICE CENTER</div>
      <button className="device-group-heading" aria-expanded={expanded} aria-controls="my-device-items" onClick={()=>setExpanded(!expanded)}><Icon name="devices"/><span>我的设备</span><span className="device-group-count">{ownDevices.length}</span><svg className={expanded ? "device-chevron expanded" : "device-chevron"} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></button>
      <label className="device-filter"><Icon name="search"/><input type="search" value={query} autoFocus={Boolean(initialSearchQuery)} onChange={event=>{setQuery(event.target.value);if(!event.target.value.trim())setRecoverySearchActive(false);setMenuOpen(false);}} placeholder="搜索名称、备注或系统" aria-label="搜索设备" aria-describedby={recoverySearchActive ? "device-recovery-selection-hint" : undefined}/></label>
      <div id="my-device-items" className="device-nav-list" hidden={!expanded}>{orderedVisible.map(item=><button key={item.id} className={target?.id===item.id?"device-nav-active":""} aria-pressed={target?.id===item.id} aria-label={`${deviceTitle(item)}，${item.current?"本机":item.osName}，${presenceLabel(item)}`} title={!recoverySearchActive&&readyToConnect(item,currentDevice)?`进入桌面并操控 ${deviceTitle(item)}`:`查看设备 ${deviceTitle(item)}`} onClick={()=>activateDevice(item)}><i className={item.presenceUnknown?"unknown":item.online?"online":"offline"} aria-hidden="true"/><PlatformIcon device={item}/><span className="device-nav-label">{deviceTitle(item)}<small>{item.current?"本机":item.osName}</small></span>{favorites.includes(item.id)&&<span className="device-nav-favorite" aria-label="已收藏"><FavoriteIcon filled/></span>}</button>)}{!orderedVisible.length&&<p>没有匹配的设备</p>}</div>
      <nav className="device-collections" aria-label="设备分组"><button className={group==="all"?"collection-active":""} aria-pressed={group==="all"} onClick={()=>{setGroup("all");setExpanded(true);setMenuOpen(false);}}><Icon name="grid"/><span>全部设备</span><small>{ownDevices.length}</small></button><button className={group==="favorites"?"collection-active":""} aria-pressed={group==="favorites"} onClick={()=>{setGroup("favorites");setExpanded(true);setMenuOpen(false);}}><FavoriteIcon/><span>收藏设备</span><small>{favoriteDevices.length}</small></button></nav>
      <div className="device-sidebar-bottom"><button className="device-refresh" disabled={refreshing} onClick={()=>void refreshDevices()}><Icon name="history"/>{refreshing?"正在刷新…":"刷新设备"}</button><p className="device-account-note"><Icon name="shield"/>仅连接当前账号的设备</p></div>
    </aside>
    <div className="device-main">
      <header className="device-workspace-toolbar"><div><span className="device-toolbar-eyebrow">YOUR CONNECTED DEVICES</span><h2>{group==="favorites"?"收藏设备":"全部设备"}<span>{groupDevices.length}</span></h2><p><i/>{onlineCount} 台在线{presenceUnknownCount>0&&<><span>·</span>{presenceUnknownCount} 台状态未知</>}<span>·</span>{favoriteDevices.length} 台收藏</p></div><div className="device-workspace-controls"><label className="device-sort-control"><span>排序</span><select aria-label="设备排序" value={sort} onChange={event=>chooseSort(event.target.value as DeviceSort)}><option value="lastSeen">最近在线</option><option value="name">名称 A–Z</option></select></label><div className="device-layout-switch" role="group" aria-label="设备布局">{([{value:"focus",label:"桌面布局"},{value:"grid",label:"网格布局"},{value:"list",label:"列表布局"}] as const).map(item=><button key={item.value} className={layout===item.value?"selected":""} aria-label={item.label} title={item.label} aria-pressed={layout===item.value} onClick={()=>chooseLayout(item.value)}><LayoutIcon value={item.value}/><span>{item.value==="focus"?"桌面":item.value==="grid"?"网格":"列表"}</span></button>)}</div></div></header>
      <div className="device-main-filters"><div className="device-status-filters" role="group" aria-label="筛选设备">{([{value:"all",label:"全部"},{value:"online",label:"在线"},{value:"offline",label:"离线"},{value:"windows",label:"Windows"}] as const).map(item=><button key={item.value} aria-pressed={filter===item.value} className={filter===item.value?"selected":""} onClick={()=>{setFilter(item.value);setMenuOpen(false);}}>{item.value==="online"&&<i/>}{item.label}</button>)}</div><p className="device-result-count" role="status" aria-live="polite">{query.trim()?`找到 ${visible.length} 台设备`:`${visible.length} 台设备`}</p>{recoverySearchActive&&<p id="device-recovery-selection-hint" className="device-recovery-selection-hint" role="status">先选中并查看设备，再连接。</p>}</div>
      <div className="device-main-content">
      {showServiceSetupPrompt && target && (target.current || target.id === currentDevice?.id) && <div className="assist-banner" role="status"><span>{SERVICE_SETUP_GUIDANCE}</span><button type="button" className="secondary-action" onClick={onOpenServiceSettings}>检查连接服务</button></div>}
      {!target && recoverySearchActive && orderedVisible.length > 0 ? <div className="device-list-empty" role="status"><Icon name="devices"/><h2>找到 {orderedVisible.length} 台匹配设备</h2><p>请从设备列表中选择要查看或连接的设备，确认后点击“进入桌面”。搜索不会自动选择设备。</p><button type="button" className="secondary-action" onClick={resetFilters}>清除筛选</button></div> : !target ? <div className="device-list-empty"><Icon name="devices"/><h2>{group==="favorites"&&!favoriteDevices.length?"还没有收藏设备":query.trim()||filter!=="all"?"没有符合条件的设备":"还没有设备"}</h2><p>{group==="favorites"&&!favoriteDevices.length?"收藏常用电脑，在这里更快找到。":query.trim()||filter!=="all"?"试试其他关键词，或清除筛选。":showServiceSetupPrompt?SERVICE_SETUP_GUIDANCE:"在电脑和平板登录同一个账号，设备就会出现在这里。"}</p><div className="hero-actions"><button className="primary-action" disabled={refreshing && !query.trim() && filter==="all" && group!=="favorites"} onClick={()=>{if(group==="favorites"){resetFilters();setGroup("all");}else if(query.trim()||filter!=="all")resetFilters();else void refreshDevices();}}>{query.trim()||filter!=="all"?"清除筛选":group==="favorites"?"查看全部设备":refreshing?"正在刷新…":"刷新设备"}</button>{recoverySearchActive && query.trim() && orderedVisible.length === 0 && <button type="button" className="secondary-action" disabled={refreshing} aria-busy={refreshing} onClick={()=>void refreshDevices()}>{refreshing?"正在刷新…":"刷新设备列表"}</button>}{showServiceSetupPrompt&&<button type="button" className="secondary-action" onClick={onOpenServiceSettings}>检查连接服务</button>}</div></div> : layout === "focus" ? <div className="device-stage">
        <header className="device-stage-heading"><span className={`device-online-pill ${target.online?"is-online":""}`}><i/>{presenceLabel(target)}</span><div><h2>{name}</h2><p>{target.osName}{target.current?" · 本机":" · 我的账号"}</p></div><div className="device-context" ref={menu}><button className="device-more" aria-label="设备更多选项" title="设备更多选项" aria-expanded={menuOpen} aria-controls="device-context-options" onClick={()=>setMenuOpen(!menuOpen)}><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg></button>{menuOpen&&<div className="device-context-menu" id="device-context-options" role="group" aria-label="设备选项"><button onClick={()=>toggleFavorite()}><FavoriteIcon filled={favorites.includes(target.id)}/>{favorites.includes(target.id)?"取消收藏":"收藏设备"}</button><button disabled={noteSaving} onClick={()=>editNote(target)}><Icon name="settings"/>编辑备注</button><button onClick={()=>{setShowDetails(!showDetails);setMenuOpen(false);menu.current?.querySelector<HTMLButtonElement>(":scope > button")?.focus();}}><Icon name="info"/>{showDetails?"收起设备详情":"设备详情"}</button><button disabled={refreshing} onClick={()=>{setMenuOpen(false);void refreshDevices();}}><Icon name="history"/>{refreshing?"正在刷新…":"刷新状态"}</button>{canRevoke(target)&&<button disabled={revokeSaving} onClick={()=>beginRevoke(target)}><Icon name="shield"/>撤销设备</button>}</div>}</div></header>
        <article className="device-desktop-card"><button className="device-preview" disabled={!connectable} aria-label={connectable?`进入桌面并全屏操控 ${name}`:title} aria-describedby={!connectable && targetAvailabilityHint ? availabilityHintId(target) : undefined} onClick={()=>onConnect(target)}><DesktopArtwork platform={target.osName}/><span className="device-preview-caption">{target.current?"当前设备":"远程电脑"}</span><span className="device-enter"><strong>{title}</strong>{connectable&&<Icon name="arrow"/>}<small id={availabilityHintId(target)}>{connectable?"点击后直接全屏操控这台电脑":subtitle}</small></span><span className="device-art-platform"><Icon name={target.osName === "Windows" ? "monitor" : "devices"}/>{target.osName}</span></button></article>
        <div className="device-stage-footer"><p className="device-stage-note">连接后显示实时桌面，按原始屏幕比例播放。</p><span className="device-quality-target">最高 4K · 60 帧目标</span></div>
        {clientUpgradeGuide(target)}
        {noteForm(target)}
      </div> : <div className={layout === "grid" ? "device-card-grid" : "device-table-list"}>{orderedVisible.map(item=><article className={`device-overview-item${item.current?" current-device-item":""}${recoverySearchActive&&target?.id===item.id?" device-overview-selected":""}`} key={item.id}>
        {layout === "grid"&&<button className="device-grid-preview" onClick={()=>activateDevice(item)} aria-label={!recoverySearchActive&&readyToConnect(item,currentDevice)?`进入桌面并操控 ${deviceTitle(item)}`:`查看设备 ${deviceTitle(item)}`}><DesktopArtwork compact platform={item.osName}/><span className={`device-mini-presence ${item.online?"online":""}`}><i/>{presenceLabel(item)}</span><span className="device-grid-preview-label">{recoverySearchActive?"查看设备":readyToConnect(item,currentDevice)?"进入桌面 · 全屏操控":item.osName==="Windows"?"Windows 桌面":"控制端设备"}</span></button>}
        <div className="device-overview-heading"><PlatformIcon device={item}/><button className="device-overview-name" aria-pressed={target?.id===item.id} onClick={()=>activateDevice(item)} title={!recoverySearchActive&&readyToConnect(item,currentDevice)?`进入桌面并操控 ${deviceTitle(item)}`:`查看设备 ${deviceTitle(item)}`}><strong>{deviceTitle(item)}</strong><small>{item.current?"本机":item.osName}{recoverySearchActive?" · 选择查看":""}</small></button><button className="device-quick-favorite" aria-label={`编辑 ${deviceTitle(item)} 的备注`} title={`编辑备注：${deviceTitle(item)}`} disabled={noteSaving} onClick={()=>editNote(item)}><Icon name="settings"/></button><button className="device-quick-favorite" aria-label={`${favorites.includes(item.id)?"取消收藏":"收藏"} ${deviceTitle(item)}`} aria-pressed={favorites.includes(item.id)} onClick={()=>toggleFavorite(item)}><FavoriteIcon filled={favorites.includes(item.id)}/></button></div>
        <div className="device-overview-status"><span className={`device-state-label${item.online?" online":""}`}><i/>{stateLabel(item,currentDevice)}</span><span>{item.appVersion}</span>{deviceAvailabilityHint(item,currentDevice)&&<small id={availabilityHintId(item)} className="device-version-guidance">{deviceAvailabilityHint(item,currentDevice)}</small>}{clientUpgradeGuide(item)}{!item.online&&<small className="device-last-seen">最近在线：{formatDeviceLastSeen(item.lastSeenAt)}</small>}</div><div className="device-overview-actions">{connectButton(item)}{canRevoke(item)&&<button type="button" className="danger-quiet device-revoke-button" disabled={revokeSaving} onClick={()=>beginRevoke(item)}>撤销设备</button>}</div>{noteForm(item)}
      </article>)}</div>}{showDetails && target && <dl className="device-details"><div><dt>系统</dt><dd>{target.osName}</dd></div><div><dt>客户端</dt><dd>{target.appVersion}</dd></div><div><dt>最近在线</dt><dd>{Number.isFinite(Date.parse(target.lastSeenAt))?new Date(target.lastSeenAt).toLocaleString("zh-CN"):"待更新"}</dd></div></dl>}
      </div>
      <p className="device-workspace-status" role="status" aria-live="polite">{message}</p>
    </div>
    {revokeDialog&&<ConfirmDialog title="撤销设备？" description={`将撤销“${revokeDialog.name}”的设备凭据，并关闭该设备正在进行的协助。此操作不可撤销。${revokeSaving?" 正在撤销…":revokeDialog.error?` ${revokeDialog.error}`:""}`} confirmLabel={revokeSaving?"正在撤销…":"撤销设备"} onCancel={()=>setRevokeDialog(null)} onConfirm={()=>void confirmRevoke()}/>}
  </section>;
}
