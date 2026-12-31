import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { hostDisplaySelectionFailureMessage, normalizeHostDisplayPickerList, normalizeHostDisplayPickerSelection, normalizeHostSharedDisplaySlot } from "./hostDisplayPickerModel";
import { MAX_SHARED_DISPLAY_STREAMS } from "./sharedDisplayLimits.ts";
import { browserHostDisplayPreferenceStorage, clearLastHostDisplayId, readLastHostDisplayId, writeLastHostDisplayId } from "./hostDisplayPreference";
import type { HostDisplayPickerDisplay, HostDisplayPickerList, HostDisplayPickerSelection, HostSharedDisplaySlot } from "./hostDisplayPickerModel";

export type { HostDisplayPickerDisplay, HostDisplayPickerList, HostDisplayPickerSelection } from "./hostDisplayPickerModel";

export type HostDisplayPickerProps = {
  supported: boolean;
  sessionKey?: string | number;
  listDisplays: () => Promise<HostDisplayPickerList>;
  selectDisplay: (id: string) => Promise<HostDisplayPickerSelection>;
  shareAdditionalDisplay?: (id: string) => Promise<HostSharedDisplaySlot>;
  stopAdditionalDisplay?: (slotId: string, displayEpoch: number) => Promise<boolean>;
  onDisplayPreferenceStateChange?: (pending: boolean) => void;
  onDisplaySwitchFailureChange?: (failed: boolean) => void;
  onDisplaySwitchPendingChange?: (pending: boolean) => void;
  clearPreferenceEpoch?: number;
};

function displayLabel(display: HostDisplayPickerDisplay) {
  return `${display.name || "未命名显示器"} · ${display.width} × ${display.height}${display.isPrimary ? " · 主显示器" : ""}`;
}

export function HostDisplayPicker({ supported, sessionKey, listDisplays, selectDisplay, shareAdditionalDisplay, stopAdditionalDisplay, onDisplayPreferenceStateChange, onDisplaySwitchFailureChange, onDisplaySwitchPendingChange, clearPreferenceEpoch = 0 }: HostDisplayPickerProps) {
  const [displays, setDisplays] = useState<HostDisplayPickerDisplay[] | null>(null);
  const [currentDisplay, setCurrentDisplay] = useState<HostDisplayPickerDisplay | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectingId, setSelectingId] = useState<string | null>(null);
  const [lastSelectedId, setLastSelectedId] = useState(() => readLastHostDisplayId(browserHostDisplayPreferenceStorage()));
  const [listError, setListError] = useState("");
  const [listRefreshNotice, setListRefreshNotice] = useState("");
  const [selectionError, setSelectionError] = useState("");
  const [sharedSlots, setSharedSlots] = useState<HostSharedDisplaySlot[]>([]);
  const [sharingId, setSharingId] = useState<string | null>(null);
  const [sharingError, setSharingError] = useState("");
  const [sharingLimitReached, setSharingLimitReached] = useState(false);
  const requestEpoch = useRef(0);
  const sessionKeyRef = useRef(sessionKey);
  const mounted = useRef(true);
  const listDisplaysRef = useRef(listDisplays);
  const selectDisplayRef = useRef(selectDisplay);
  const shareAdditionalDisplayRef = useRef(shareAdditionalDisplay);
  const stopAdditionalDisplayRef = useRef(stopAdditionalDisplay);
  const preferenceStateChangeRef = useRef(onDisplayPreferenceStateChange);
  const displaySwitchFailureChangeRef = useRef(onDisplaySwitchFailureChange);
  const displaySwitchPendingChangeRef = useRef(onDisplaySwitchPendingChange);
  const clearPreferenceEpochRef = useRef(clearPreferenceEpoch);
  listDisplaysRef.current = listDisplays;
  selectDisplayRef.current = selectDisplay;
  shareAdditionalDisplayRef.current = shareAdditionalDisplay;
  stopAdditionalDisplayRef.current = stopAdditionalDisplay;
  preferenceStateChangeRef.current = onDisplayPreferenceStateChange;
  displaySwitchFailureChangeRef.current = onDisplaySwitchFailureChange;
  displaySwitchPendingChangeRef.current = onDisplaySwitchPendingChange;

  useLayoutEffect(() => {
    if (sessionKeyRef.current === sessionKey) return;
    sessionKeyRef.current = sessionKey;
    requestEpoch.current++;
    setDisplays(null);
    setCurrentDisplay(null);
    setLoading(false);
    setSelectingId(null);
    setListError("");
    setListRefreshNotice("");
    setSelectionError("");
    setSharedSlots([]);
    setSharingId(null);
    setSharingError("");
    setSharingLimitReached(false);
    preferenceStateChangeRef.current?.(false);
    displaySwitchFailureChangeRef.current?.(false);
    displaySwitchPendingChangeRef.current?.(false);
  }, [sessionKey]);

  useEffect(() => {
    if (clearPreferenceEpochRef.current === clearPreferenceEpoch) return;
    clearPreferenceEpochRef.current = clearPreferenceEpoch;
    requestEpoch.current++;
    setLastSelectedId("");
    setLoading(false);
    setSelectionError("");
    setSelectingId(null);
    preferenceStateChangeRef.current?.(false);
    displaySwitchFailureChangeRef.current?.(false);
    displaySwitchPendingChangeRef.current?.(false);
  }, [clearPreferenceEpoch]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      requestEpoch.current++;
    };
  }, []);

  useEffect(() => {
    requestEpoch.current++;
    setDisplays(null);
    setCurrentDisplay(null);
    setLoading(false);
    setSelectingId(null);
    setListError("");
    setListRefreshNotice("");
    setSelectionError("");
  }, [listDisplays, selectDisplay]);

  useEffect(() => {
    const onPageHide = () => {
      requestEpoch.current++;
      preferenceStateChangeRef.current?.(false);
      displaySwitchFailureChangeRef.current?.(false);
      displaySwitchPendingChangeRef.current?.(false);
      setDisplays(null);
      setCurrentDisplay(null);
      setLoading(false);
      setSelectingId(null);
      setListError("");
      setListRefreshNotice("");
      setSelectionError("");
    };
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, []);

  const displayPreferencePending = displays !== null && lastSelectedId.length > 0 && currentDisplay?.id !== lastSelectedId;

  useEffect(() => {
    preferenceStateChangeRef.current?.(displayPreferencePending);
  }, [displayPreferencePending]);

  useEffect(() => () => preferenceStateChangeRef.current?.(false), []);

  const displaySwitchFailurePending = selectionError.length > 0;

  useEffect(() => {
    displaySwitchFailureChangeRef.current?.(displaySwitchFailurePending);
  }, [displaySwitchFailurePending]);

  useEffect(() => () => displaySwitchFailureChangeRef.current?.(false), []);

  const selectionPending = selectingId !== null;

  useEffect(() => {
    displaySwitchPendingChangeRef.current?.(selectionPending);
  }, [selectionPending]);

  useEffect(() => () => displaySwitchPendingChangeRef.current?.(false), []);

  async function loadDisplays() {
    if (!supported || loading || selectingId !== null || sharingId !== null) return;

    const isRefresh = displays !== null;
    const request = ++requestEpoch.current;
    const requestListDisplays = listDisplays;
    const requestSelectDisplay = selectDisplay;
    const isCurrentRequest = () => mounted.current && request === requestEpoch.current &&
      listDisplaysRef.current === requestListDisplays && selectDisplayRef.current === requestSelectDisplay;
    setLoading(true);
    setListError("");
    setListRefreshNotice("");
    setSelectionError("");
    displaySwitchFailureChangeRef.current?.(false);
    try {
      const result = normalizeHostDisplayPickerList(await requestListDisplays());
      if (!result) throw new Error("invalid_display_list");
      if (!isCurrentRequest()) return;
      setDisplays(result.displays);
      setCurrentDisplay(result.displays.find(display => display.id === result.selectedId) ?? null);
      if (isRefresh) setListRefreshNotice(`显示器列表已更新：发现 ${result.displays.length} 台；本次未执行切屏。`);
    } catch {
      if (isCurrentRequest()) setListError("无法刷新本机显示器列表；保留上次已知选择。请确认连接后手动重试。");
    } finally {
      if (isCurrentRequest()) setLoading(false);
    }
  }

  async function selectDisplayFromClick(display: HostDisplayPickerDisplay) {
    if (!supported || selectingId !== null || loading || sharingId !== null || sharedSlots.some(slot => slot.display.id === display.id)) return;
    setListRefreshNotice("");
    if (currentDisplay?.id === display.id) {
      setSelectionError("");
      return;
    }

    const request = ++requestEpoch.current;
    const requestListDisplays = listDisplays;
    const requestSelectDisplay = selectDisplay;
    const isCurrentRequest = () => mounted.current && request === requestEpoch.current &&
      listDisplaysRef.current === requestListDisplays && selectDisplayRef.current === requestSelectDisplay;
    setSelectingId(display.id);
    setSelectionError("");
    displaySwitchFailureChangeRef.current?.(false);
    displaySwitchPendingChangeRef.current?.(true);
    try {
      const selected = normalizeHostDisplayPickerSelection(await requestSelectDisplay(display.id), display.id);
      if (!selected) throw new Error("invalid_display_selection");
      if (isCurrentRequest()) {
        setCurrentDisplay(selected);
        setLastSelectedId(selected.id);
        writeLastHostDisplayId(browserHostDisplayPreferenceStorage(), selected.id);
      }
    } catch (error) {
      if (isCurrentRequest()) setSelectionError(hostDisplaySelectionFailureMessage(error));
    } finally {
      if (isCurrentRequest()) setSelectingId(null);
    }
  }

  async function shareAdditionalDisplayFromClick(display: HostDisplayPickerDisplay) {
    const share = shareAdditionalDisplay;
    if (!supported || !share || !stopAdditionalDisplay || loading || selectionPending || sharingId !== null ||
        sharedSlots.some(slot => slot.display.id === display.id) || currentDisplay?.id === display.id) return;
    setListRefreshNotice("");
    if (sharedSlots.length >= MAX_SHARED_DISPLAY_STREAMS) {
      setSharingError(`同时只读共享最多 ${MAX_SHARED_DISPLAY_STREAMS} 块副屏；请先停止一块再重试。`);
      return;
    }
    const request = ++requestEpoch.current;
    const isCurrentRequest = () => mounted.current && request === requestEpoch.current &&
      shareAdditionalDisplayRef.current === share && stopAdditionalDisplayRef.current === stopAdditionalDisplay;
    setSharingId(display.id);
    setSharingError("");
    try {
      const result = normalizeHostSharedDisplaySlot(await share(display.id), display.id);
      if (!result) throw new Error("invalid_shared_display");
      if (!isCurrentRequest()) {
        await stopAdditionalDisplay(result.slotId, result.displayEpoch);
        return;
      }
      setSharedSlots(current => current.some(slot => slot.slotId === result.slotId) ? current : [...current, result]);
    } catch (error) {
      const negotiationLimitReached = error instanceof Error && error.message === "display_share_limit";
      const concurrentLimitReached = error instanceof Error && error.message === "display_limit";
      if (isCurrentRequest()) {
        setSharingError(negotiationLimitReached
          ? "本次连接的副屏协商次数已达上限；请结束后手动重新连接。"
          : concurrentLimitReached
            ? `同时只读共享最多 ${MAX_SHARED_DISPLAY_STREAMS} 块副屏；停止一块后可手动重试。`
            : "副屏共享未建立；主屏控制保持不变。请确认后手动重试。");
        if (negotiationLimitReached) setSharingLimitReached(true);
      }
    } finally {
      if (isCurrentRequest()) setSharingId(null);
    }
  }

  async function stopAdditionalDisplayFromClick(shared: HostSharedDisplaySlot) {
    const stop = stopAdditionalDisplay;
    if (!sharedSlots.some(slot => slot.slotId === shared.slotId && slot.displayEpoch === shared.displayEpoch) || !stop || sharingId !== null) return;
    setListRefreshNotice("");
    const request = ++requestEpoch.current;
    const isCurrentRequest = () => mounted.current && request === requestEpoch.current &&
      stopAdditionalDisplayRef.current === stop;
    setSharingId(shared.display.id);
    setSharingError("");
    try {
      const removed = await stop(shared.slotId, shared.displayEpoch);
      if (!isCurrentRequest()) return;
      if (removed) setSharedSlots(current => current.filter(slot => slot.slotId !== shared.slotId || slot.displayEpoch !== shared.displayEpoch));
      else setSharingError("副屏状态已变化；请刷新列表后确认。");
    } catch {
      if (isCurrentRequest()) setSharingError("无法停止副屏共享；主屏仍保持当前状态。请手动重试。");
    } finally {
      if (isCurrentRequest()) setSharingId(null);
    }
  }

  function clearLastDisplayPreference() {
    setLastSelectedId("");
    clearLastHostDisplayId(browserHostDisplayPreferenceStorage());
  }

  return <section className="relay-preflight" aria-label="共享显示器" aria-busy={loading || selectionPending || sharingId !== null}>
    <div className="relay-preflight-copy">
      <h4>共享显示器</h4>
      <p>只有点击“选择共享显示器”后才会读取列表；切换主显示器或共享副屏都需主机明确点击。最多同时只读共享 {MAX_SHARED_DISPLAY_STREAMS} 块副屏，每块都会增加采集与编码负载。</p>
    </div>
    <div className="relay-preflight-actions">
      <button id="host-display-picker-open" type="button" className="secondary-action" disabled={!supported || loading || selectionPending || sharingId !== null} onClick={() => void loadDisplays()}>
        {loading ? "正在读取显示器…" : "选择共享显示器"}
      </button>
      {lastSelectedId && <button type="button" className="link-button" disabled={selectionPending} onClick={clearLastDisplayPreference}>清除上次显示器偏好</button>}
    </div>
    {!supported && <p className="field-hint" role="status" aria-live="polite">此客户端不支持选择共享显示器。</p>}
    {loading && <p className="field-hint" role="status" aria-live="polite">正在读取本机显示器列表…</p>}
    {listRefreshNotice && <p className="field-hint" role="status" aria-live="polite">{listRefreshNotice}</p>}
    {listError && <p className="field-hint" role="alert">{listError}</p>}
    {displays?.length === 0 && !loading && <p className="field-hint" role="status" aria-live="polite">没有发现可共享的显示器。请点击“选择共享显示器”重试。</p>}
    {selectionPending && <p className="field-hint" role="status" aria-live="polite">正在切换共享显示器…</p>}
    {displays && displays.length > 0 && <div className="relay-preflight-actions" role="group" aria-label="可共享显示器">
      <button type="button" className="link-button" disabled={!supported || loading || selectionPending || sharingId !== null} onClick={() => void loadDisplays()}>{loading ? "正在刷新列表…" : "刷新本机显示器列表"}</button>
      {displays.map(display => {
        const selected = currentDisplay?.id === display.id;
        const wasLastSelected = lastSelectedId === display.id && !selected;
        const label = displayLabel(display);
        const shared = sharedSlots.some(slot => slot.display.id === display.id);
        return <div key={display.id} className="relay-preflight-actions">
          <button
            type="button"
            className="secondary-action"
            disabled={!supported || loading || selectionPending || sharingId !== null || shared}
            aria-label={label + (selected ? "，当前共享显示器" : wasLastSelected ? "，上次手动选择；需手动点击切换" : "")}
            aria-pressed={selected}
            onClick={() => void selectDisplayFromClick(display)}
          >
            {label}{selected ? " · 当前共享" : selectingId === display.id ? " · 正在切换…" : wasLastSelected ? " · 上次手动选择" : shared ? " · 副屏共享中" : ""}
          </button>
          {shareAdditionalDisplay && !shared && <button type="button" className="secondary-action"
            disabled={!supported || loading || selectionPending || sharingId !== null || selected || shared || sharedSlots.length >= MAX_SHARED_DISPLAY_STREAMS || sharingLimitReached}
            onClick={() => void shareAdditionalDisplayFromClick(display)}>{sharingId === display.id ? "正在启动副屏…" : "同时只读共享"}</button>}
        </div>;
      })}
    </div>}
    {currentDisplay && <p className="field-hint" role="status" aria-live="polite">当前共享显示器：{displayLabel(currentDisplay)}</p>}
    {sharedSlots.map(sharedSlot => <p key={`${sharedSlot.slotId}:${sharedSlot.displayEpoch}`} className="field-hint" role="status" aria-live="polite">副屏只读共享中：{displayLabel(sharedSlot.display)} <button type="button" className="link-button" disabled={sharingId !== null} onClick={() => void stopAdditionalDisplayFromClick(sharedSlot)}>{sharingId === sharedSlot.display.id ? "正在停止…" : "停止副屏共享"}</button></p>)}
    {sharingError && <p className="field-hint" role="alert">{sharingError}</p>}
    {selectionError && <p className="field-hint" role="alert">{selectionError}</p>}
  </section>;
}
