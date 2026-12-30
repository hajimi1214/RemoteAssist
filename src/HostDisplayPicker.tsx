import { useEffect, useRef, useState } from "react";
import { hostDisplaySelectionFailureMessage, normalizeHostDisplayPickerList, normalizeHostDisplayPickerSelection } from "./hostDisplayPickerModel";
import { browserHostDisplayPreferenceStorage, clearLastHostDisplayId, readLastHostDisplayId, writeLastHostDisplayId } from "./hostDisplayPreference";
import type { HostDisplayPickerDisplay, HostDisplayPickerList, HostDisplayPickerSelection } from "./hostDisplayPickerModel";

export type { HostDisplayPickerDisplay, HostDisplayPickerList, HostDisplayPickerSelection } from "./hostDisplayPickerModel";

export type HostDisplayPickerProps = {
  supported: boolean;
  listDisplays: () => Promise<HostDisplayPickerList>;
  selectDisplay: (id: string) => Promise<HostDisplayPickerSelection>;
  onDisplayPreferenceStateChange?: (pending: boolean) => void;
  onDisplaySwitchFailureChange?: (failed: boolean) => void;
  onDisplaySwitchPendingChange?: (pending: boolean) => void;
  clearPreferenceEpoch?: number;
};

function displayLabel(display: HostDisplayPickerDisplay) {
  return `${display.name || "未命名显示器"} · ${display.width} × ${display.height}${display.isPrimary ? " · 主显示器" : ""}`;
}

export function HostDisplayPicker({ supported, listDisplays, selectDisplay, onDisplayPreferenceStateChange, onDisplaySwitchFailureChange, onDisplaySwitchPendingChange, clearPreferenceEpoch = 0 }: HostDisplayPickerProps) {
  const [displays, setDisplays] = useState<HostDisplayPickerDisplay[] | null>(null);
  const [currentDisplay, setCurrentDisplay] = useState<HostDisplayPickerDisplay | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectingId, setSelectingId] = useState<string | null>(null);
  const [lastSelectedId, setLastSelectedId] = useState(() => readLastHostDisplayId(browserHostDisplayPreferenceStorage()));
  const [listError, setListError] = useState("");
  const [selectionError, setSelectionError] = useState("");
  const requestEpoch = useRef(0);
  const mounted = useRef(true);
  const listDisplaysRef = useRef(listDisplays);
  const selectDisplayRef = useRef(selectDisplay);
  const preferenceStateChangeRef = useRef(onDisplayPreferenceStateChange);
  const displaySwitchFailureChangeRef = useRef(onDisplaySwitchFailureChange);
  const displaySwitchPendingChangeRef = useRef(onDisplaySwitchPendingChange);
  const clearPreferenceEpochRef = useRef(clearPreferenceEpoch);
  listDisplaysRef.current = listDisplays;
  selectDisplayRef.current = selectDisplay;
  preferenceStateChangeRef.current = onDisplayPreferenceStateChange;
  displaySwitchFailureChangeRef.current = onDisplaySwitchFailureChange;
  displaySwitchPendingChangeRef.current = onDisplaySwitchPendingChange;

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
    if (!supported || loading || selectingId !== null) return;

    const request = ++requestEpoch.current;
    const requestListDisplays = listDisplays;
    const requestSelectDisplay = selectDisplay;
    const isCurrentRequest = () => mounted.current && request === requestEpoch.current &&
      listDisplaysRef.current === requestListDisplays && selectDisplayRef.current === requestSelectDisplay;
    setLoading(true);
    setListError("");
    setSelectionError("");
    displaySwitchFailureChangeRef.current?.(false);
    try {
      const result = normalizeHostDisplayPickerList(await requestListDisplays());
      if (!result) throw new Error("invalid_display_list");
      if (!isCurrentRequest()) return;
      setDisplays(result.displays);
      setCurrentDisplay(result.displays.find(display => display.id === result.selectedId) ?? null);
    } catch {
      if (isCurrentRequest()) setListError("无法刷新本机显示器列表；保留上次已知选择。请确认连接后手动重试。");
    } finally {
      if (isCurrentRequest()) setLoading(false);
    }
  }

  async function selectDisplayFromClick(display: HostDisplayPickerDisplay) {
    if (!supported || selectingId !== null || loading) return;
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

  function clearLastDisplayPreference() {
    setLastSelectedId("");
    clearLastHostDisplayId(browserHostDisplayPreferenceStorage());
  }

  return <section className="relay-preflight" aria-label="共享显示器" aria-busy={loading || selectionPending}>
    <div className="relay-preflight-copy">
      <h4>共享显示器</h4>
      <p>只有点击“选择共享显示器”后才会读取列表；选择具体显示器后才会切换共享目标。</p>
    </div>
    <div className="relay-preflight-actions">
      <button id="host-display-picker-open" type="button" className="secondary-action" disabled={!supported || loading || selectionPending} onClick={() => void loadDisplays()}>
        {loading ? "正在读取显示器…" : "选择共享显示器"}
      </button>
      {lastSelectedId && <button type="button" className="link-button" disabled={selectionPending} onClick={clearLastDisplayPreference}>清除上次显示器偏好</button>}
    </div>
    {!supported && <p className="field-hint" role="status" aria-live="polite">此客户端不支持选择共享显示器。</p>}
    {loading && <p className="field-hint" role="status" aria-live="polite">正在读取本机显示器列表…</p>}
    {listError && <p className="field-hint" role="alert">{listError}</p>}
    {displays?.length === 0 && !loading && <p className="field-hint" role="status" aria-live="polite">没有发现可共享的显示器。请点击“选择共享显示器”重试。</p>}
    {selectionPending && <p className="field-hint" role="status" aria-live="polite">正在切换共享显示器…</p>}
    {displays && displays.length > 0 && <div className="relay-preflight-actions" role="group" aria-label="可共享显示器">
      {displays.map(display => {
        const selected = currentDisplay?.id === display.id;
        const wasLastSelected = lastSelectedId === display.id && !selected;
        const label = displayLabel(display);
        return <button
          key={display.id}
          type="button"
          className="secondary-action"
          disabled={!supported || loading || selectionPending}
          aria-label={label + (selected ? "，当前共享显示器" : wasLastSelected ? "，上次手动选择；需手动点击切换" : "")}
          aria-pressed={selected}
          onClick={() => void selectDisplayFromClick(display)}
        >
          {label}{selected ? " · 当前共享" : selectingId === display.id ? " · 正在切换…" : wasLastSelected ? " · 上次手动选择" : ""}
        </button>;
      })}
    </div>}
    {currentDisplay && <p className="field-hint" role="status" aria-live="polite">当前共享显示器：{displayLabel(currentDisplay)}</p>}
    {selectionError && <p className="field-hint" role="alert">{selectionError}</p>}
  </section>;
}
