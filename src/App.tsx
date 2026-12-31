import { compatibleQualityMode, qualityModeStatusLabel, readQualityPreference } from "./qualityMode";
import { writePreference } from "./preferenceStore";
import type { QualityMode } from "./qualityMode";
import { androidClient, controllerOnly, nativeDesktop, secureCredentialStorage } from "./platform";
import { MobileGuestPage, MobileHome, ServerDialog } from "./MobileHome";
import type { GuestServiceHealthConfirmation, ServiceHealthCheckCompletion } from "./MobileHome";
import type { MobileAction } from "./mobileInput";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { ComponentProps, ComponentType } from "react";
import { inputFromPointer, keyInput, WheelDeltaAccumulator } from "./inputEvents.ts";
import { RelativeMouseFrameQueue } from "./gameInput.ts";
import { AuthResult, Device, SignalingClient, SignalingHttpError, User } from "./signaling";
import type { UnauthorizedAccessRecovery } from "./signaling";
import type { ControllerPeer, PeerCallbacks, RemoteDisplayStream, SignalMessage, VoiceSource } from "./webrtc";
import { ManualClipboardText } from "./ManualClipboardText";
import { ManualFileTransfer } from "./ManualFileTransferPanel";
import { MANUAL_RECOVERY_SAFETY_COPY, recoveryOperationLiveRegion } from "./recoveryOperationStatus";
import type { ManualFileRecoverySummary } from "./ManualFileTransferPanel";
import { HostDisplayPicker } from "./HostDisplayPicker";
import { RemoteDisplayWall } from "./RemoteDisplayWall";
import { browserHostDisplayPreferenceStorage, clearLastHostDisplayId } from "./hostDisplayPreference";
import { HostVoiceShare, RemoteVoicePlayback } from "./HostVoiceShare";
import { CLIPBOARD_TEXT_REQUEST_TIMEOUT_MS } from "./clipboardTransfer.ts";
import type { ClipboardTextDecision, ClipboardTextProposal } from "./clipboardTransfer";
import type { ManualFileOffer, ManualFileProgress, ManualFileRole, ManualReceivedFile } from "./manualFileTransfer";
import { loadIceServersWithinNegotiationWindow, preloadIceConfiguration } from "./iceServerPreload";
import { NEGOTIATION_TIMEOUT_MS } from "./transportTiming";
import { INPUT_RELEASED_AFTER_DISCONNECT_NOTICE, InputNoticeLifetime, shouldAnnounceInputReleaseNotice } from "./inputNoticeLifetime.ts";
import { needsServiceConfiguration, readServiceAddress } from "./serviceProfile";
import type { ServiceProfile } from "./serviceProfile";
import { loadBoundServiceVersion, selectBoundServiceVersion } from "./serviceVersionBinding";
import type { BoundServiceVersion } from "./serviceVersionBinding";

import { SessionsPage } from "./pages";
import { BrandMark, Icon, RemoteScreen, StatusMessage, ConnectionDiagnostics } from "./ui";
import type { IconName } from "./ui";
import type { VideoTelemetry } from "./videoTelemetry";
import { shouldOfferQueueEconomyAction } from "./connectionHealth.ts";
import { manualFileTransferConnectionState } from "./manualFileQueue.ts";
import { clipboardTextSupportAfterConnection } from "./clipboardSync.ts";
import { clearManualFileRecovery } from "./manualFileRecovery.ts";
import { applySessionScopedRecoveryUpdate } from "./sessionRecoveryUpdate";
import { RecoveryCenter } from "./RecoveryCenter";
import { shouldClearRecoveryOnSessionEnd } from "./recoveryCenterModel.ts";
import { updateSecondaryDisplayStatus } from "./secondaryDisplayStatus.ts";

const QUALITY_REQUEST_ACK_TIMEOUT_MS=5_000;
const CLIPBOARD_REQUEST_WAITING_STATUS="文本已发送，等待对端处理。";
const CLIPBOARD_REQUEST_DELIVERED_WAITING_STATUS="文本已送到被控电脑，等待对方选择复制或拒绝。";
const CLIPBOARD_REQUEST_TIMEOUT_STATUS="对方暂未确认复制或拒绝；请确认连接后再次点击“发送文本”重试。不会自动重发。";
import { cancelVideoPresentationCallback, isCurrentVideoPresentation, requestVideoPresentationCallback, VideoPresentationWindow, watchVideoFrameCallbackSilence, watchVideoPlaybackProgress } from "./videoPresentation";
import type { VideoPresentationSummary } from "./videoPresentation";
import { usePreferences } from "./preferences";
import { useSessionJournal } from "./useSessionJournal";
import { createSessionRecorder } from "./sessionJournal";
import { beginFirstFrameTiming, bindFirstFrameTiming, markFirstFrameFallbackObserved, markFirstFramePresented } from "./firstFrameTiming.ts";
import { VIDEO_PLAYBACK_RETRY_FRAME_TIMEOUT_MS, VideoPlaybackRetryGate, cancelPendingVideoPlaybackRetry, canDismissVideoStallRecovery, canRecoverFromPresentedVideoFrame, restartVideoPlayback, videoStallFailureNotice, videoStallFrameOutcome, watchPostFirstFrameVideoStall, watchRemoteVideoTrackLifecycle, type VideoStallFailureKind, type VideoStallRecoveryWatcher, type RemoteVideoTrackLifecycleWatcher } from "./videoStallRecovery.ts";
import type { FirstFrameTiming } from "./firstFrameTiming.ts";
import { FIRST_FRAME_WAIT_NOTICE_DELAY_MS, firstFrameWaitAttemptKey, shouldShowFirstFrameWaitNotice } from "./firstFrameWaitNotice.ts";
import { PEER_READY_WAIT_NOTICE_DELAY_MS, peerReadyWaitAttemptKey, shouldShowPeerReadyWaitNotice } from "./peerReadyWaitNotice.ts";
import { stopNativeSessionsForServerSwitch, switchServerAfterAuthClear } from "./serverSwitch";
import { rememberServerAddress, verifyServerAddressWritable } from "./serverAddressStorage";
import { clearLoginContinuation, consumeLoginContinuation, loginTargetFromContinuation, rememberLoginContinuation } from "./loginContinuation";
import type { AuthMode, LoginContinuation } from "./loginContinuation";
import { clearGuestServiceContinuation, consumeGuestServiceContinuationDetails, rememberGuestServiceContinuation } from "./guestServiceContinuation";
import type { GuestServiceContinuationReason } from "./guestServiceContinuation";
import { updateOwnedActivity } from "./sessionActivity";
import type { OwnedActivity } from "./sessionActivity";
import { runIfCurrentGeneration } from "./sessionLifecycle";
import type { SessionSummary } from "./sessionJournal";
import { shouldSuggestServiceSettingsAfterClose, shouldSuggestServiceSettingsAfterResumeFailure } from "./joinServiceRecovery.ts";
import { canOfferDeviceReauthentication, canOfferOneTimeCodeReauthentication, reauthenticateDeviceConnection } from "./connectionReauthentication.ts";
import { startRemoteAssist } from "./sessionStartNavigation";
import { devicesAfterListRefreshFailure, devicesAfterListRefreshSuccess } from "./devicePresence";
import { deviceRefreshErrorAfterListResult, serviceReachableAfterDeviceRefresh } from "./deviceRefreshStatus";
import { isServiceHealthCheckFresh, SERVICE_HEALTH_RESULT_TTL_MS } from "./serviceHealthCheckStatus.ts";
import { DeviceListRefreshNotice } from "./DeviceListRefreshNotice";
import { DeviceRefreshEpochs } from "./deviceRefreshEpoch";
import { DeviceRefreshGate } from "./deviceRefreshGate";
import { devicePreparationMessage, selectDevicePreparationState, updateDevicePreparationError } from "./devicePreparation";
import {
  BOOTSTRAP_DEVICE_IDENTITY_ERROR,
  bootstrapRetryDelay,
  clearBootstrapDeviceIdentityError,
  isRetryableBootstrapFailure,
} from "./bootstrapRetry";
import { getOrCreateDeviceFingerprint, getOrCreateIndexedDbFingerprint } from "./deviceFingerprint";
import {
  AuthStateGuard,
  chooseStoredAuthPayload,
  commitAfterPersistence,
  credentialPersistenceFailureMessage,
  enqueueCredentialOperation,
  executeCredentialPersistenceAction,
  settleCredentialOperation,
  isCurrentCredentialRead
} from "./authPersistence";
import type { CredentialPersistenceAction } from "./authPersistence";
import { useDirectHost } from "./useDirectHost";
import type { AuthDialogDraft } from "./authDialogDraft";
import { authErrorSuggestsServiceSettings, authSuccessNotice } from "./authErrorMessage";
import { FeedbackDialog, nativeWindow, WindowBar } from "./workspaceChrome";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { DIRECT_HOST_SIGNALING_RECOVERY_MS, retrySignalingResume, waitForDirectHostResume } from "./directHostWebSocketRecovery";
import { pages, friendlyError, remoteConnectionLabel, isRemoteFrameReady, connectionRouteLabel, connectionCloseNotice, connectionResumeFailureNotice, shouldOfferConnectionDiagnostics, transportFailure, SERVICE_DISCONNECTED_BANNER_MESSAGE } from "./ux";
import type { View } from "./ux";
import { controlSessionEndNotice } from "./controlSessionEndNotice";
import type { SharedDisplaySummary } from "./sharedDisplaySummary.ts";

type ClipboardControllerCallbacks = PeerCallbacks;

function lazyRoute<Route extends ComponentType<any>>(load: () => Promise<{default: Route}>, name: string) {
  const Lazy = lazy<Route>(async () => {
    try {
      return await load();
    } catch {
      const FailedRoute = (() => <StatusMessage error>无法加载{name}模块。请检查网络后手动重新加载应用。<button type="button" className="secondary-action" onClick={() => window.location.reload()}>重新加载应用</button></StatusMessage>) as unknown as Route;
      return { default: FailedRoute };
    }
  });
  return (props: ComponentProps<Route>) => <Suspense fallback={<StatusMessage>正在加载{name}…</StatusMessage>}><Lazy {...props}/></Suspense>;
}

const SettingsPage = lazyRoute(() => import("./SettingsPage").then(module => ({default: module.SettingsPage})), "设置");
const DeviceWorkspace = lazyRoute(() => import("./DeviceWorkspace").then(module => ({default: module.DeviceWorkspace})), "设备列表");
const DashboardPage = lazyRoute(() => import("./WorkflowPages").then(module => ({default: module.DashboardPage})), "主页");
const RemoteAssistWorkspace = lazyRoute(() => import("./WorkflowPages").then(module => ({default: module.RemoteAssistWorkspace})), "远程协助");
const AuthDialog = lazyRoute(() => import("./AuthDialog").then(module => ({default: module.AuthDialog})), "登录");
function loadWebRtcModule() {
  return import("./webrtc.ts");
}

const appVersion = "0.15.1-alpha";
const navigationIcons: Record<View, IconName> = { Dashboard:"grid", "My Devices":"devices", "Remote Assist":"monitor", Sessions:"history", Settings:"settings" };
const ONE_TIME_CODE_SERVICE_CHECK_NOTICE = "服务地址已切换。请登录当前服务，与对方核对服务地址后，再输入对方重新生成的操控码。旧操控码不会自动重试。";
const ONE_TIME_CODE_REAUTH_CANCELLED_NOTICE = "重新登录已取消。旧操控码已丢弃，不会自动重试；请重新登录后让对方生成新码，再手动输入。";
const DEVICE_REAUTH_CANCELLED_NOTICE = "重新登录已取消。当前未连接任何设备；请重新登录后从我的设备手动选择电脑，不会自动连接。";
const GUEST_SERVICE_SWITCH_NOTICE = "服务地址已切换。请登录当前服务后继续远程协助。健康检查仅确认服务可响应，尚未验证远程桌面连接。";
const LOGIN_CONTINUATION_STORAGE_FAILURE_NOTICE = "服务地址已切换，但无法保存重新登录状态。请点击“继续登录”回到刚才的登录表单后手动登录；不会自动连接。";

type SessionDiagnosticSnapshot = {
  userId: string;
  serviceAddress: string;
  sample: VideoTelemetry | null;
  connectionStatus: string;
  frameReady: boolean;
  failureNotice: string;
  capturedAt: number;
  recovery: { kind: "assist-code" } | { kind: "device"; searchQuery: string };
};

type SessionRecoveryNotice = { userId: string; serviceAddress: string; message: string };
type ManualRecoveryDestination = "assist-code" | "device-list";
type ManualRecoveryFallback = { destination: ManualRecoveryDestination; attempt: number };

export function App() {
  const [signaling, setSignaling] = useState(() => new SignalingClient());
  const { address: currentServiceAddress, profile: serviceProfile } = readServiceAddress(signaling);
  const [auth, setAuth, authLoaded, credentialRestoreError, credentialPersistenceIssue, retryCredentialPersistence, authRef, retryCredentialRestore, credentialRestoreRetrying] = useStoredAuth();
  const [serviceVersionResult, setServiceVersionResult] = useState<BoundServiceVersion | null>(null);
  const [loginTarget, setLoginTarget] = useState<{ view: View; remember?: boolean; newAssistCode?: boolean; oneTimeCodeReauthentication?: boolean; deviceReauthentication?: boolean } | null>(null);
  const [pendingLoginContinuation, setPendingLoginContinuation] = useState<(LoginContinuation & { remember?: boolean; newAssistCode?: boolean; oneTimeCodeReauthentication?: boolean; deviceReauthentication?: boolean }) | null>(null);
  const [pendingAuthDialogDraft, setPendingAuthDialogDraft] = useState<AuthDialogDraft | null>(null);
  const [restoredAuthDialogDraft, setRestoredAuthDialogDraft] = useState<AuthDialogDraft | null>(null);
  const [resumedLoginContinuation, setResumedLoginContinuation] = useState<LoginContinuation | null>(null);
  const [restoreLoginAfterServerClose, setRestoreLoginAfterServerClose] = useState(false);
  const [loginError, setLoginError] = useState("");
  const [serverOpen, setServerOpen] = useState(false);
  const [serviceSettingsCandidateAddress, setServiceSettingsCandidateAddress] = useState<string | null>(null);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [authMode, setAuthMode] = useState<AuthMode>("signin");
  const [user, setUser] = useState<User | null>(auth?.user ?? null);
  const [device, setDevice] = useState<Device | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [devicePreparationError, setDevicePreparationError] = useState("");
  const [view, setView] = useState<View>("My Devices");
  const [settingsInitialSection, setSettingsInitialSection] = useState<"general" | "connection">("general");
  const [settingsInitialDiagnosticsExpanded, setSettingsInitialDiagnosticsExpanded] = useState(false);
  const [pendingDeviceSearch, setPendingDeviceSearch] = useState<string | undefined>();
  const [pendingDeviceReauthenticationSearch, setPendingDeviceReauthenticationSearch] = useState<{ userId: string; serviceAddress: string; query: string } | null>(null);
  const [deviceDiagnosticReturn, setDeviceDiagnosticReturn] = useState<{ userId: string; serviceAddress: string; query: string } | null>(null);
  const [assistCodeDiagnosticReturn, setAssistCodeDiagnosticReturn] = useState<{ userId: string; serviceAddress: string } | null>(null);
  const [relayDiagnosticReturn, setRelayDiagnosticReturn] = useState<{ userId: string; serviceAddress: string } | null>(null);
  const [sessionDiagnosticSnapshot, setSessionDiagnosticSnapshot] = useState<SessionDiagnosticSnapshot | null>(null);
  const [sessionRecoveryNotice, setSessionRecoveryNotice] = useState<SessionRecoveryNotice | null>(null);
  const sessionRecoveryNoticeRef = useRef<HTMLDivElement | null>(null);
  const [diagnosticReturnPending, setDiagnosticReturnPending] = useState(false);
  const diagnosticReturnPendingRef = useRef(false);
  const [manualRecoveryFallback, setManualRecoveryFallback] = useState<ManualRecoveryFallback | null>(null);
  const manualRecoveryReturnAttemptRef = useRef(0);
  const manualRecoveryFallbackRef = useRef<HTMLDivElement | null>(null);
  const diagnosticReturnNoticeRef = useRef<HTMLDivElement | null>(null);
  const sessionDiagnosticSnapshotRef = useRef<HTMLElement | null>(null);
  const [targetDevice,setTargetDevice]=useState<Device|null>(null);
  const [assistCode,setAssistCode]=useState<string|null>(null);
  const targetDeviceRef=useRef<Device|null>(null); targetDeviceRef.current=targetDevice;
  const assistCodeRef=useRef<string|null>(null); assistCodeRef.current=assistCode;
  const sessionRecoveryEpochRef=useRef(0);
  const sessionRecoveryEpoch=sessionRecoveryEpochRef.current;
  const [serviceStatus, setServiceStatus] = useState("Disconnected");
  const [error, setError] = useState("");
  const [deviceRefreshError, setDeviceRefreshError] = useState("");
  const [manualDeviceRefresh, setManualDeviceRefresh] = useState<{ owner: string; request: number } | null>(null);
  const [notice, setNotice] = useState("");
  const [serviceSwitchLoginPrompt, setServiceSwitchLoginPrompt] = useState(false);
  const [promptForNewAssistCode, setPromptForNewAssistCode] = useState(false);
  const [guestHealthConfirmation, setGuestHealthConfirmation] = useState<GuestServiceHealthConfirmation | null>(null);
  const [assistCodeServiceHealthResult, setAssistCodeServiceHealthResult] = useState<ServiceHealthCheckCompletion | null>(null);
  const pendingGuestServiceContinuationReason = useRef<GuestServiceContinuationReason | null>(null);
  const [sessionActivity, setSessionActivity] = useState<OwnedActivity>({ owner: null, active: false });
  const [assistHostActivity, setAssistHostActivity] = useState<OwnedActivity>({ owner: null, active: false });
  const sessionActive = sessionActivity.active;
  const assistHostActive = assistHostActivity.active;
  const [retry, setRetry] = useState(0);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const controlFullscreenEpoch = useRef(0);
  const restoreControlFullscreen = useRef(false);
  const openingDevice = useRef(false);
  const codeAssistStopRef = useRef<() => Promise<void>>(async () => {});
  const preferences = usePreferences();
  const journal=useSessionJournal(auth?.user.id);
  const directHost=useDirectHost(auth,device,signaling,!assistHostActive);
  const [directHostFileRecoverySummary,setDirectHostFileRecoverySummary]=useState<ManualFileRecoverySummary|null>(null);
  const ignoreUnscopedDirectHostRecoveryRef=useRef(false);
  const directHostFileRecoverySessionKey=`direct-host:${directHost.displaySessionGeneration}`;
  const updateDirectHostFileRecoverySummary=useCallback((summary:ManualFileRecoverySummary,sourceSessionKey?:string)=>{
    const currentSessionKey=directHost.active?directHostFileRecoverySessionKey:undefined;
    if(sourceSessionKey!==undefined&&sourceSessionKey===currentSessionKey)ignoreUnscopedDirectHostRecoveryRef.current=false;
    const sessionEnded=ignoreUnscopedDirectHostRecoveryRef.current||(!directHost.active&&directHostWasActiveRef.current);
    setDirectHostFileRecoverySummary(current=>applySessionScopedRecoveryUpdate(current,summary,currentSessionKey,sourceSessionKey,sessionEnded));
  },[directHost.active,directHostFileRecoverySessionKey]);
  const [directHostEndedNotice,setDirectHostEndedNotice]=useState(false);
  const directHostWasActiveRef=useRef(directHost.active);
  const [directHostDisplayPreferencePending,setDirectHostDisplayPreferencePending]=useState(false);
  const [directHostDisplaySwitchFailurePending,setDirectHostDisplaySwitchFailurePending]=useState(false);
  const [directHostDisplaySwitchPending,setDirectHostDisplaySwitchPending]=useState(false);
  const [directHostDisplayPreferenceClearEpoch,setDirectHostDisplayPreferenceClearEpoch]=useState(0);
  const clearDirectHostDisplayPreference=useCallback(()=>{
    clearLastHostDisplayId(browserHostDisplayPreferenceStorage());
    setDirectHostDisplayPreferencePending(false);
    setDirectHostDisplayPreferenceClearEpoch(previous=>previous+1);
    requestAnimationFrame(()=>document.getElementById("host-display-picker-open")?.focus());
  },[]);
  const clearDirectHostEndedNotice=useCallback(()=>{
    setDirectHostEndedNotice(false);
    requestAnimationFrame(()=>document.querySelector<HTMLButtonElement>(".direct-host-indicator button")?.focus());
  },[]);
  useEffect(()=>{
    const wasActive=directHostWasActiveRef.current;
    directHostWasActiveRef.current=directHost.active;
    if(!directHost.active){
      if(!directHost.receivedFile)setDirectHostFileRecoverySummary(null);
      setDirectHostDisplayPreferencePending(false);
      setDirectHostDisplaySwitchFailurePending(false);
      setDirectHostDisplaySwitchPending(false);
      if(wasActive){
        ignoreUnscopedDirectHostRecoveryRef.current=true;
        setDirectHostEndedNotice(true);
      }
    }else if(!wasActive){
      ignoreUnscopedDirectHostRecoveryRef.current=false;
      setDirectHostEndedNotice(false);
    }
  },[directHost.active,directHost.receivedFile]);
  const viewRef=useRef(view); viewRef.current=view;
  const deviceRef = useRef(device);
  deviceRef.current = device;
  const deviceRefreshEpochs = useRef(new DeviceRefreshEpochs());
  const manualDeviceRefreshGate = useRef(new DeviceRefreshGate()).current;
  const unauthorizedAccessRecoveryRef = useRef<UnauthorizedAccessRecovery>(async () => null);
  unauthorizedAccessRecoveryRef.current = recoverUnauthorizedAccess;
  const currentServiceVersion = selectBoundServiceVersion(serviceVersionResult, currentServiceAddress, auth?.user.id);
  const deviceRefreshOwner = auth && device
    ? JSON.stringify([auth.user.id, device.id, signaling.serviceURL()])
    : null;
  const manualDeviceRefreshPending = deviceRefreshOwner !== null &&
    manualDeviceRefresh?.owner === deviceRefreshOwner &&
    manualDeviceRefreshGate.isRefreshing(deviceRefreshOwner);
  const showDeviceDiagnosticReturn = view === "Settings" && !!auth && !!deviceDiagnosticReturn &&
    auth.user.id === deviceDiagnosticReturn.userId && currentServiceAddress === deviceDiagnosticReturn.serviceAddress;
  const showAssistCodeDiagnosticReturn = view === "Settings" && !!auth && !!assistCodeDiagnosticReturn &&
    auth.user.id === assistCodeDiagnosticReturn.userId && currentServiceAddress === assistCodeDiagnosticReturn.serviceAddress;
  const showRelayDiagnosticReturn = view === "Settings" && !!auth && !!relayDiagnosticReturn &&
    auth.user.id === relayDiagnosticReturn.userId && currentServiceAddress === relayDiagnosticReturn.serviceAddress;
  const showSessionDiagnosticSnapshot = view === "Settings" && !!auth && !!sessionDiagnosticSnapshot &&
    auth.user.id === sessionDiagnosticSnapshot.userId && currentServiceAddress === sessionDiagnosticSnapshot.serviceAddress;
  const showSessionRecoveryNotice = (view === "Remote Assist" || view === "My Devices") && !!auth && !!sessionRecoveryNotice &&
    auth.user.id === sessionRecoveryNotice.userId && currentServiceAddress === sessionRecoveryNotice.serviceAddress;
  const showDiagnosticReturnNotice = (showAssistCodeDiagnosticReturn && !showSessionDiagnosticSnapshot) || showRelayDiagnosticReturn || (showDeviceDiagnosticReturn && !showSessionDiagnosticSnapshot);

  useEffect(() => {
    if (!showSessionRecoveryNotice || typeof window === "undefined") return;
    const focusTimer = window.setTimeout(() => sessionRecoveryNoticeRef.current?.focus(), 0);
    return () => window.clearTimeout(focusTimer);
  }, [showSessionRecoveryNotice, sessionRecoveryNotice]);

  useEffect(() => {
    if (!manualRecoveryFallback || typeof window === "undefined") return;
    const focusTimer = window.setTimeout(() => {
      if (manualRecoveryFallbackRef.current?.isConnected) manualRecoveryFallbackRef.current.focus({ preventScroll: true });
    }, 0);
    return () => window.clearTimeout(focusTimer);
  }, [manualRecoveryFallback]);

  useEffect(() => {
    if (!showDiagnosticReturnNotice || typeof window === "undefined") return;
    const focusTimer = window.setTimeout(() => diagnosticReturnNoticeRef.current?.focus(), 0);
    return () => window.clearTimeout(focusTimer);
  }, [showDiagnosticReturnNotice]);

  useEffect(() => {
    if (!showSessionDiagnosticSnapshot || typeof window === "undefined") return;
    const focusTimer = window.setTimeout(() => sessionDiagnosticSnapshotRef.current?.focus(), 0);
    return () => window.clearTimeout(focusTimer);
  }, [showSessionDiagnosticSnapshot]);

  useEffect(() => {
    const continuation = consumeLoginContinuation(currentServiceAddress);
    if (continuation) {
      clearGuestServiceContinuation();
      setResumedLoginContinuation(continuation);
      return;
    }
    const guestContinuation = consumeGuestServiceContinuationDetails(currentServiceAddress);
    if (guestContinuation) {
      setView(guestContinuation.view);
      if (!auth && guestContinuation.view === "Remote Assist" && guestContinuation.healthCheck) {
        setGuestHealthConfirmation({
          address: guestContinuation.healthCheck.address,
          checkedAt: guestContinuation.healthCheck.checkedAt,
          elapsedMs: guestContinuation.healthCheck.elapsedMs,
        });
      }
      if (guestContinuation.reason === "one_time_code_service_check") {
        setNotice(ONE_TIME_CODE_SERVICE_CHECK_NOTICE);
        setServiceSwitchLoginPrompt(true);
      } else if (guestContinuation.view === "Remote Assist" && guestContinuation.reason === "guest_service_settings") {
        setNotice(GUEST_SERVICE_SWITCH_NOTICE);
        setServiceSwitchLoginPrompt(true);
      }
    }
  }, []);

  useEffect(() => {
    if (!authLoaded || !resumedLoginContinuation) return;
    setAuthMode(resumedLoginContinuation.mode);
    setLoginTarget(loginTargetFromContinuation(resumedLoginContinuation));
    setResumedLoginContinuation(null);
  }, [authLoaded, resumedLoginContinuation]);

  useEffect(() => {
    let cancelled = false;
    setServiceVersionResult(null);
    if (!auth || auth.user.id !== user?.id) return () => { cancelled = true; };
    const accessToken = auth.accessToken;
    const userId = auth.user.id;
    const serviceAddress = currentServiceAddress;
    const isCurrent = () => !cancelled &&
      authRef.current?.user.id === userId &&
      authRef.current.accessToken === accessToken &&
      signaling.serviceURL() === serviceAddress;
    void loadBoundServiceVersion(signaling, accessToken, serviceAddress, userId, isCurrent)
      .then(result => { if (result) setServiceVersionResult(result); })
      .catch(() => {
        if (isCurrent()) setServiceVersionResult({ serviceAddress, userId, version: null });
      });
    return () => { cancelled = true; };
  }, [auth?.user.id, auth?.accessToken, user?.id, currentServiceAddress, retry]);

  function clearSessionRecoveryNotice() { sessionRecoveryEpochRef.current += 1; setSessionRecoveryNotice(null); }
  function resetDiagnosticReturnAction() {
    manualRecoveryReturnAttemptRef.current++;
    diagnosticReturnPendingRef.current = false;
    setDiagnosticReturnPending(false);
    setManualRecoveryFallback(null);
  }
  function claimDiagnosticReturnAction(expectedEpoch: number) {
    if (expectedEpoch !== sessionRecoveryEpochRef.current || diagnosticReturnPendingRef.current) return false;
    diagnosticReturnPendingRef.current = true;
    setDiagnosticReturnPending(true);
    return true;
  }
  function focusManualRecoveryEntry(expectedEpoch: number) {
    if (typeof window === "undefined") return;
    window.setTimeout(() => {
      if (expectedEpoch !== sessionRecoveryEpochRef.current) return;
      const destination = viewRef.current === "Remote Assist" ? "assist-code" : viewRef.current === "My Devices" ? "device-list" : null;
      const entry = destination === "assist-code"
        ? document.getElementById("assist-code")
        : destination === "device-list"
          ? document.querySelector<HTMLInputElement>('[aria-label="搜索设备"]')
          : null;
      if (entry?.isConnected) {
        entry.focus({ preventScroll: true });
        if (document.activeElement === entry) return;
      }
      if (destination) showManualRecoveryFallback(destination);
      else headingRef.current?.focus({ preventScroll: true });
    }, 0);
  }
  function showManualRecoveryFallback(destination: ManualRecoveryDestination) {
    const attempt = ++manualRecoveryReturnAttemptRef.current;
    diagnosticReturnPendingRef.current = false;
    setDiagnosticReturnPending(false);
    clearSessionRecoveryNotice();
    setManualRecoveryFallback({ destination, attempt });
  }
  function startManualRecoveryReturn(destination: ManualRecoveryDestination) {
    const attempt = ++manualRecoveryReturnAttemptRef.current;
    sessionRecoveryEpochRef.current++;
    diagnosticReturnPendingRef.current = true;
    setDiagnosticReturnPending(true);
    setManualRecoveryFallback(null);
    const nextView: View = destination === "assist-code" ? "Remote Assist" : "My Devices";
    navigate(nextView, "general", false, true);
    if (typeof window === "undefined") {
      showManualRecoveryFallback(destination);
      return;
    }
    const deadline = Date.now() + 900;
    const verifyTarget = () => {
      if (manualRecoveryReturnAttemptRef.current !== attempt) return;
      if (viewRef.current !== nextView) {
        if (Date.now() < deadline) window.setTimeout(verifyTarget, 40);
        else showManualRecoveryFallback(destination);
        return;
      }
      const entry = destination === "assist-code"
        ? document.getElementById("assist-code")
        : document.querySelector<HTMLInputElement>('[aria-label="搜索设备"]');
      if (!entry?.isConnected) {
        if (Date.now() < deadline) window.setTimeout(verifyTarget, 40);
        else showManualRecoveryFallback(destination);
        return;
      }
      entry.focus({ preventScroll: true });
      if (document.activeElement === entry) {
        diagnosticReturnPendingRef.current = false;
        setDiagnosticReturnPending(false);
        setManualRecoveryFallback(null);
        return;
      }
      showManualRecoveryFallback(destination);
    };
    window.setTimeout(verifyTarget, 0);
  }
  function retryManualRecoveryFallback(destination: ManualRecoveryDestination, expectedAttempt: number) {
    if (manualRecoveryReturnAttemptRef.current !== expectedAttempt || manualRecoveryFallback?.attempt !== expectedAttempt) return;
    startManualRecoveryReturn(destination);
  }
  function dismissSessionRecoveryNotice(expectedEpoch = sessionRecoveryEpoch) {
    if (expectedEpoch !== sessionRecoveryEpochRef.current) return;
    clearSessionRecoveryNotice();
    focusManualRecoveryEntry(sessionRecoveryEpochRef.current);
  }
  function clearAccountData() { resetDiagnosticReturnAction();setTargetDevice(null);setAssistCode(null);setPendingDeviceSearch(undefined);setPendingDeviceReauthenticationSearch(null);setRelayDiagnosticReturn(null);setSessionDiagnosticSnapshot(null);clearSessionRecoveryNotice(); authRef.current = null; setUser(null); setDevice(null); setDevices([]); setDevicePreparationError(""); setDeviceRefreshError(""); setServiceStatus("Disconnected"); setView("My Devices"); }
  async function recoverUnauthorizedAccess(failedAccessToken: string): Promise<string | null> {
    const initialAuth = authRef.current;
    if (!initialAuth) return null;
    const userId = initialAuth.user.id;
    const serviceAddress = signaling.serviceURL();
    const isCurrentIdentity = () => authRef.current?.user.id === userId && signaling.serviceURL() === serviceAddress;
    const verifyCurrent = async (candidate: AuthResult): Promise<string | null> => {
      try {
        const currentUser = await signaling.me(candidate.accessToken);
        return currentUser.id === userId && isCurrentIdentity() && authRef.current?.accessToken === candidate.accessToken
          ? candidate.accessToken
          : null;
      } catch {
        return null;
      }
    };

    let refreshAuth = authRef.current;
    if (!refreshAuth || !isCurrentIdentity()) return null;
    if (refreshAuth.accessToken !== failedAccessToken) {
      const currentToken = await verifyCurrent(refreshAuth);
      if (currentToken) return currentToken;
      if (!isCurrentIdentity()) return null;
      const latestAuth = authRef.current;
      if (!latestAuth) return null;
      if (latestAuth.accessToken !== refreshAuth.accessToken) {
        const latestToken = await verifyCurrent(latestAuth);
        if (latestToken) return latestToken;
        if (!isCurrentIdentity() || authRef.current !== latestAuth) return null;
      }
      refreshAuth = latestAuth;
    }

    let refreshedAuth: AuthResult;
    try {
      refreshedAuth = await signaling.refresh(refreshAuth.refreshToken);
    } catch (err) {
      if (!(err instanceof SignalingHttpError) || err.status !== 401) return null;
      if (!isCurrentIdentity()) return null;
      const latestAuth = authRef.current;
      if (latestAuth !== refreshAuth) return latestAuth ? verifyCurrent(latestAuth) : null;
      clearAccountData();
      setNotice("登录已过期，请重新登录后继续使用。");
      await setAuth(null).catch(() => undefined);
      return null;
    }

    if (!isCurrentIdentity()) return null;
    const latestAuth = authRef.current;
    if (!latestAuth) return null;
    if (latestAuth !== refreshAuth) return verifyCurrent(latestAuth);
    try {
      const refreshedUser = await signaling.me(refreshedAuth.accessToken);
      if (refreshedUser.id !== userId || !isCurrentIdentity()) return null;
    } catch {
      return null;
    }

    if (!isCurrentIdentity()) return null;
    if (authRef.current !== refreshAuth) {
      const newerAuth = authRef.current;
      return newerAuth ? verifyCurrent(newerAuth) : null;
    }
    await setAuth(refreshedAuth);
    if (!isCurrentIdentity()) return null;
    const persistedAuth = authRef.current;
    if (persistedAuth?.accessToken === refreshedAuth.accessToken) return refreshedAuth.accessToken;
    return persistedAuth ? verifyCurrent(persistedAuth) : null;
  }
  function updateActivity(owner: symbol, active: boolean) { setSessionActivity(current => updateOwnedActivity(current, owner, active)); }
  function updateAssistHostActivity(owner: symbol, active: boolean) { setAssistHostActivity(current => updateOwnedActivity(current, owner, active)); }
  function guard(action: () => void) { action(); }
  function requestLogin(next: View = view, newAssistCode = false, oneTimeCodeReauthentication = false, deviceReauthentication = false) {
    if (needsServiceConfiguration(signaling)) {
      if (newAssistCode) pendingGuestServiceContinuationReason.current = "one_time_code_service_check";
      setPendingLoginContinuation({ view: next, mode: "signin", newAssistCode, oneTimeCodeReauthentication, deviceReauthentication });
      setServerOpen(true);
      return;
    }
    if (!authLoaded) { setNotice("正在恢复登录，请稍候再试。"); return; }
    setLoginError("");
    setAuthMode("signin");
    setLoginTarget({ view: next, newAssistCode, oneTimeCodeReauthentication, deviceReauthentication });
  }
  async function reauthenticateAfterDeviceRejection(oneTimeCodeSession = false) {
    const targetName = targetDevice?.note.trim() || targetDevice?.deviceName.trim() || "";
    const recoverySearch = !oneTimeCodeSession && auth && targetDevice && targetDevice.userId === auth.user.id && targetName
      ? { userId: auth.user.id, serviceAddress: currentServiceAddress, query: targetName }
      : null;
    setPendingDeviceReauthenticationSearch(recoverySearch);
    const opened = await reauthenticateDeviceConnection(
      async () => { await signOut(true, !oneTimeCodeSession); },
      () => requestLogin(oneTimeCodeSession ? "Remote Assist" : "My Devices", oneTimeCodeSession, oneTimeCodeSession, !oneTimeCodeSession),
    );
    if (!opened) setPendingDeviceReauthenticationSearch(null);
    return opened;
  }
  function openServiceSettingsFromLoginError(draft: AuthDialogDraft, remember: boolean) {
    if (!loginTarget) return;
    setPendingAuthDialogDraft(draft);
    setPendingLoginContinuation({ ...loginTarget, mode: authMode, remember });
    setRestoreLoginAfterServerClose(true);
    setLoginTarget(null);
    setLoginError("");
    setServerOpen(true);
  }
  function closeServerSettings() {
    const returnToLogin = restoreLoginAfterServerClose ? pendingLoginContinuation : null;
    const returnDraft = returnToLogin ? pendingAuthDialogDraft : null;
    const pendingReason = pendingGuestServiceContinuationReason.current;
    const completedAssistCodeHealthCheck = pendingReason === "one_time_code_service_check" &&
      !returnToLogin && assistCodeServiceHealthResult?.address === currentServiceAddress &&
      isServiceHealthCheckFresh(assistCodeServiceHealthResult, currentServiceAddress)
      ? assistCodeServiceHealthResult
      : null;
    clearLoginContinuation();
    clearGuestServiceContinuation();
    pendingGuestServiceContinuationReason.current = null;
    setPendingLoginContinuation(null);
    setPendingAuthDialogDraft(null);
    setRestoreLoginAfterServerClose(false);
    setServerOpen(false);
    setServiceSettingsCandidateAddress(null);
    setAssistCodeServiceHealthResult(completedAssistCodeHealthCheck);
    if (returnToLogin) {
      setRestoredAuthDialogDraft(returnDraft);
      setAuthMode(returnToLogin.mode);
      setLoginError("");
      setLoginTarget({ view: returnToLogin.view, remember: returnToLogin.remember, newAssistCode: returnToLogin.newAssistCode, oneTimeCodeReauthentication: returnToLogin.oneTimeCodeReauthentication, ...(returnToLogin.deviceReauthentication ? { deviceReauthentication: true } : {}) });
    } else setPendingDeviceReauthenticationSearch(null);
  }
  function openServiceSettings(candidateAddress?: string) {
    resetDiagnosticReturnAction();
    pendingGuestServiceContinuationReason.current = "guest_service_settings";
    setServiceSettingsCandidateAddress(candidateAddress ?? null);
    setServerOpen(true);
  }
  function captureSessionDiagnosticSnapshot(sample: VideoTelemetry | null, connectionStatus: string, frameReady: boolean, failureNotice: string, recovery: SessionDiagnosticSnapshot["recovery"]) {
    const currentAuth = authRef.current;
    if (!currentAuth) return;
    clearSessionRecoveryNotice();
    resetDiagnosticReturnAction();
    setSessionDiagnosticSnapshot({
      userId: currentAuth.user.id,
      serviceAddress: signaling.serviceURL(),
      sample: sample ? { ...sample } : null,
      connectionStatus,
      frameReady,
      failureNotice,
      capturedAt: Date.now(),
      recovery,
    });
  }
  function sessionRecoveryMessage(failureNotice: string, recovery: SessionDiagnosticSnapshot["recovery"]): string {
    return recovery.kind === "assist-code"
      ? `${failureNotice || "本次连接未能继续。"} 原操控码不会重用；请让对方生成新码后手动输入并点击“连接电脑”。`
      : `${failureNotice || "本次设备连接已结束。"} 已返回并筛选目标设备；检查状态后需手动点击“进入桌面”重试。`;
  }
  function preserveSessionFailure(failureNotice: string | undefined, recovery: SessionDiagnosticSnapshot["recovery"], expectedEpoch = sessionRecoveryEpoch) {
    const currentAuth = authRef.current;
    const sessionStillBound = recovery.kind === "assist-code" ? assistCodeRef.current !== null : targetDeviceRef.current !== null;
    if (!currentAuth || !failureNotice || !sessionStillBound || expectedEpoch !== sessionRecoveryEpochRef.current) return;
    setSessionRecoveryNotice({
      userId: currentAuth.user.id,
      serviceAddress: signaling.serviceURL(),
      message: sessionRecoveryMessage(failureNotice, recovery),
    });
    sessionRecoveryEpochRef.current += 1;
  }
  function returnFromSessionDiagnosticSnapshot(expectedEpoch = sessionRecoveryEpoch) {
    const snapshot = sessionDiagnosticSnapshot;
    if (!snapshot || !claimDiagnosticReturnAction(expectedEpoch)) return;
    setSessionDiagnosticSnapshot(null);
    const recoveryMessage = snapshot.recovery.kind === "assist-code"
      ? (snapshot.failureNotice || "本次连接未能继续。") + " 原操控码不会重用；请让对方生成新码后手动输入并点击“连接电脑”。"
      : (snapshot.failureNotice || "本次设备连接已结束。") + " 已返回并筛选目标设备；检查状态后需手动点击“进入桌面”重试。";
    setSessionRecoveryNotice({ userId: snapshot.userId, serviceAddress: snapshot.serviceAddress, message: recoveryMessage });
    if (snapshot.recovery.kind === "assist-code") {
      setAssistCodeDiagnosticReturn(null);
      setAssistCode(null);
      setPromptForNewAssistCode(true);
      startManualRecoveryReturn("assist-code");
      return;
    }
    setDeviceDiagnosticReturn(null);
    setPendingDeviceSearch(snapshot.recovery.searchQuery || undefined);
    startManualRecoveryReturn("device-list");
  }
  function recordAssistCodeServiceHealthResult(result: ServiceHealthCheckCompletion) {
    if (pendingGuestServiceContinuationReason.current === "one_time_code_service_check") {
      setAssistCodeServiceHealthResult(result);
    }
  }
  async function enterControlFullscreen() {
    if(!nativeWindow)return;
    const epoch=++controlFullscreenEpoch.current;
    const currentWindow=getCurrentWindow();
    restoreControlFullscreen.current=false;
    const wasFullscreen=await currentWindow.isFullscreen();
    if(epoch!==controlFullscreenEpoch.current)return;
    restoreControlFullscreen.current=!wasFullscreen;
    if(!wasFullscreen)await currentWindow.setFullscreen(true);
  }
  function leaveControlFullscreen() {
    controlFullscreenEpoch.current++;
    const shouldRestore=restoreControlFullscreen.current;
    restoreControlFullscreen.current=false;
    if(nativeWindow&&shouldRestore)void getCurrentWindow().setFullscreen(false).catch(()=>undefined);
  }
  function returnToDevices(searchTerm?: string, failureNotice = "") {
    resetDiagnosticReturnAction();
    if (failureNotice) preserveSessionFailure(failureNotice, { kind: "device", searchQuery: searchTerm?.trim() ?? "" });
    leaveControlFullscreen();setAssistCode(null);setTargetDevice(null);setPendingDeviceSearch(searchTerm?.trim()||undefined);setView("My Devices");
  }
  function connectDevice(item:Device){
    resetDiagnosticReturnAction();
    if(!auth){requestLogin("My Devices");return;}
    if(openingDevice.current)return;
    openingDevice.current=true;
    void loadWebRtcModule().catch(() => undefined);
    clearSessionRecoveryNotice();
    setError("");setNotice("");
    setPendingDeviceSearch(undefined);
    void (async()=>{
      try{await enterControlFullscreen();}
      catch{setNotice("全屏切换失败，正在以大画面打开远程桌面。可通过悬浮控制栏退出。")}
      setAssistCode(null);setTargetDevice(item);setView("Remote Assist");
      openingDevice.current=false;
    })();
  }
  async function refreshDevices(): Promise<boolean | undefined> {
    if (!auth || !device) return;
    const expectedAuth = auth;
    const expectedDeviceId = device.id;
    const requestEpoch = deviceRefreshEpochs.current.beginRequest();
    const results = await Promise.allSettled([
      signaling.heartbeat(auth.accessToken, device.id),
      signaling.devices(auth.accessToken, device.id)
    ]);
    if (authRef.current !== expectedAuth || deviceRef.current?.id !== expectedDeviceId) return;
    const heartbeatDevice = results[0].status === "fulfilled" ? results[0].value : null;
    const listSucceeded = results[1].status === "fulfilled";
    deviceRefreshEpochs.current.applyResult(requestEpoch, () => {
      setServiceStatus(serviceReachableAfterDeviceRefresh(
        results[0].status === "fulfilled",
        results[1].status === "fulfilled"
      ) ? "Connected" : "Disconnected");
      if (heartbeatDevice) {
        setDevice(heartbeatDevice);
      }
      if (results[1].status === "fulfilled") {
        setDevices(devicesAfterListRefreshSuccess(results[1].value ?? [], heartbeatDevice));
        setDeviceRefreshError(deviceRefreshErrorAfterListResult(true));
      } else {
        setDevices(previous => devicesAfterListRefreshFailure(previous, heartbeatDevice));
        setDeviceRefreshError(deviceRefreshErrorAfterListResult(false, friendlyError(results[1].reason)));
      }
    });
    return listSucceeded;
  }
  async function refreshDeviceListManually(): Promise<boolean | undefined> {
    if (!auth || !device || !deviceRefreshOwner) return;
    const expectedAuth = auth;
    const expectedDeviceId = device.id;
    const owner = deviceRefreshOwner;
    if (authRef.current !== expectedAuth || deviceRef.current?.id !== expectedDeviceId || readServiceAddress(signaling).address !== currentServiceAddress) return;
    const request = manualDeviceRefreshGate.begin(owner);
    if (request === null) return;
    setManualDeviceRefresh({ owner, request });
    try {
      return await refreshDevices();
    } finally {
      if (manualDeviceRefreshGate.finish(owner, request)) {
        setManualDeviceRefresh(current => current?.owner === owner && current.request === request ? null : current);
      }
    }
  }
  async function updateDeviceNote(deviceId: string, note: string): Promise<Device> {
    if (!auth || authRef.current !== auth) throw new Error("not_authenticated");
    const expectedAuth = auth;
    const expectedGeneration = authRef.identityGeneration;
    const ownerId = auth.user.id;
    if (deviceRef.current?.userId !== ownerId || !devices.some(item => item.id === deviceId && item.userId === ownerId)) {
      throw new Error("device_not_owned");
    }

    const updated = await signaling.updateDevice(expectedAuth.accessToken, deviceId, note.trim());
    if (updated.id !== deviceId || updated.userId !== ownerId) throw new Error("device_update_response_mismatch");
    if (authRef.current !== expectedAuth || authRef.identityGeneration !== expectedGeneration) {
      throw new Error("device_update_superseded");
    }
    const isCurrentIdentity = () => authRef.current === expectedAuth && authRef.identityGeneration === expectedGeneration;
    deviceRefreshEpochs.current.invalidatePendingRequests();
    setDevices(previous => isCurrentIdentity()
      ? previous.map(item => item.id === deviceId && item.userId === ownerId ? { ...item, note: updated.note } : item)
      : previous);
    setDevice(previous => isCurrentIdentity() && previous?.id === deviceId && previous.userId === ownerId
      ? { ...previous, note: updated.note }
      : previous);
    return updated;
  }
  async function revokeDevice(deviceId: string): Promise<void> {
    if (!auth || authRef.current !== auth) throw new Error("not_authenticated");
    const expectedAuth = auth;
    const ownerId = auth.user.id;
    const expectedServiceAddress = signaling.serviceURL();
    const currentDevice = deviceRef.current;
    if (currentDevice?.userId !== ownerId || currentDevice.id === deviceId || !devices.some(item => item.id === deviceId && item.userId === ownerId)) {
      throw new Error("device_not_owned_or_current");
    }

    await signaling.revokeDevice(expectedAuth.accessToken, deviceId);
    const isCurrentIdentity = () => authRef.current?.user.id === ownerId && signaling.serviceURL() === expectedServiceAddress;
    if (!isCurrentIdentity()) return;

    setDevices(previous => isCurrentIdentity()
      ? previous.filter(item => item.id !== deviceId || item.userId !== ownerId)
      : previous);

    let attemptedAuth = authRef.current;
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!attemptedAuth || !isCurrentIdentity()) return;
        const refreshedAuth = await signaling.refresh(attemptedAuth.refreshToken);
        if (!isCurrentIdentity()) return;
        try {
          await signaling.me(refreshedAuth.accessToken);
        } catch (err) {
          if (!(err instanceof SignalingHttpError) || err.status !== 401) throw err;
          const latestAuth = authRef.current;
          if (!latestAuth || !isCurrentIdentity() || attempt === 2) throw err;
          attemptedAuth = latestAuth.refreshToken !== attemptedAuth.refreshToken ? latestAuth : refreshedAuth;
          continue;
        }

        const latestAuth = authRef.current;
        if (!latestAuth || !isCurrentIdentity()) return;
        if (latestAuth.accessToken !== attemptedAuth.accessToken) {
          try {
            await signaling.me(latestAuth.accessToken);
            return;
          } catch (err) {
            if (!(err instanceof SignalingHttpError) || err.status !== 401 || attempt === 2) throw err;
            attemptedAuth = latestAuth;
            continue;
          }
        }
        await setAuth(refreshedAuth);
        return;
      }
      throw new Error("current_auth_refresh_did_not_converge");
    } catch (err) {
      if (!isCurrentIdentity()) return;
      if (err instanceof SignalingHttpError && err.status === 401) {
        const latestAuth = authRef.current;
        if (latestAuth && latestAuth.accessToken !== attemptedAuth?.accessToken) {
          try {
            await signaling.me(latestAuth.accessToken);
            return;
          } catch (latestError) {
            if (!isCurrentIdentity()) return;
            if (!(latestError instanceof SignalingHttpError) || latestError.status !== 401) {
              setNotice("设备已撤销，但当前登录状态暂时无法确认；请稍后重试登录操作。");
              return;
            }
          }
        }
        clearAccountData();
        setNotice("设备已撤销，但当前登录也已失效；请重新登录后继续使用。");
        await setAuth(null).catch(() => undefined);
      } else {
        setNotice("设备已撤销。当前登录续期暂未完成，系统会按已有计划重试；如仍无法操作，请重新登录。");
      }
    }
  }
  function navigate(next: View, initialSettingsSection: "general" | "connection" = "general", initialDiagnosticsExpanded = false, preserveManualRecoveryAttempt = false) {
    if (!preserveManualRecoveryAttempt) resetDiagnosticReturnAction();
    if (next === viewRef.current) return;
    if (next !== "My Devices" && next !== "Remote Assist") clearSessionRecoveryNotice();
    if (next !== "My Devices") setPendingDeviceSearch(undefined);
    if (next !== "Remote Assist") setAssistCodeServiceHealthResult(null);
    if (next !== "Settings") setSessionDiagnosticSnapshot(null);
    if (next !== "Settings") setDeviceDiagnosticReturn(null);
    if (next !== "Settings") setRelayDiagnosticReturn(null);
    guard(() => { if(next === "Settings") { setSettingsInitialSection(initialSettingsSection); setSettingsInitialDiagnosticsExpanded(initialDiagnosticsExpanded); } if(next!=="Remote Assist"){setTargetDevice(null);setAssistCode(null);setPromptForNewAssistCode(false);}else{setNotice("");}setView(next); });
  }
  useEffect(() => { headingRef.current?.focus({ preventScroll:true }); }, [view]);
  useEffect(() => {
    if (!deviceDiagnosticReturn) return;
    if (view !== "Settings" || !auth || auth.user.id !== deviceDiagnosticReturn.userId || currentServiceAddress !== deviceDiagnosticReturn.serviceAddress) {
      setDeviceDiagnosticReturn(null);
    }
  }, [auth?.user.id, currentServiceAddress, deviceDiagnosticReturn, view]);
  useEffect(() => {
    if (!assistCodeDiagnosticReturn) return;
    if (view !== "Settings" || !auth || auth.user.id !== assistCodeDiagnosticReturn.userId || currentServiceAddress !== assistCodeDiagnosticReturn.serviceAddress) {
      setAssistCodeDiagnosticReturn(null);
    }
  }, [assistCodeDiagnosticReturn, auth?.user.id, currentServiceAddress, view]);
  useEffect(() => {
    if (!relayDiagnosticReturn) return;
    if (view !== "Settings" || !auth || auth.user.id !== relayDiagnosticReturn.userId || currentServiceAddress !== relayDiagnosticReturn.serviceAddress) {
      setRelayDiagnosticReturn(null);
    }
  }, [auth?.user.id, currentServiceAddress, relayDiagnosticReturn, view]);
  useEffect(() => {
    if (!sessionDiagnosticSnapshot) return;
    if (view !== "Settings" || !auth || auth.user.id !== sessionDiagnosticSnapshot.userId || currentServiceAddress !== sessionDiagnosticSnapshot.serviceAddress) {
      setSessionDiagnosticSnapshot(null);
    }
  }, [auth?.user.id, currentServiceAddress, sessionDiagnosticSnapshot, view]);
  useEffect(() => {
    if (!sessionRecoveryNotice) return;
    if (!auth || auth.user.id !== sessionRecoveryNotice.userId || currentServiceAddress !== sessionRecoveryNotice.serviceAddress) clearSessionRecoveryNotice();
  }, [auth?.user.id, currentServiceAddress, sessionRecoveryNotice]);
  useEffect(() => {
    if (!assistCodeServiceHealthResult) return;
    const result = assistCodeServiceHealthResult;
    const timeout = window.setTimeout(() => {
      setAssistCodeServiceHealthResult(current =>
        current?.address === result.address && current.checkedAt === result.checkedAt ? null : current,
      );
    }, Math.max(0, result.checkedAt + SERVICE_HEALTH_RESULT_TTL_MS + 1 - Date.now()));
    return () => window.clearTimeout(timeout);
  }, [assistCodeServiceHealthResult]);
  useEffect(() => {
    if (serverOpen && pendingGuestServiceContinuationReason.current === "one_time_code_service_check") {
      setAssistCodeServiceHealthResult(null);
    }
  }, [serverOpen]);
  useEffect(() => {
    if (pendingDeviceReauthenticationSearch && currentServiceAddress !== pendingDeviceReauthenticationSearch.serviceAddress) {
      setPendingDeviceReauthenticationSearch(null);
    }
  }, [currentServiceAddress, pendingDeviceReauthenticationSearch]);

  useEffect(() => {
    const recovery: UnauthorizedAccessRecovery = failedToken => unauthorizedAccessRecoveryRef.current(failedToken);
    signaling.setUnauthorizedAccessRecovery(recovery);
    return () => signaling.setUnauthorizedAccessRecovery(undefined);
  }, [signaling]);

  useEffect(() => {
    if (!auth) return;
    let cancelled = false;
    const expected = auth;
    let timer: number;
    const refresh = async () => {
      try {
        const next = await signaling.refresh(expected.refreshToken);
        if (!cancelled && authRef.current === expected) await setAuth(next);
      } catch (err) {
        if (cancelled || authRef.current !== expected) return;
        if (err instanceof SignalingHttpError && err.status === 401) {
          clearAccountData(); setNotice("登录已过期，请重新登录后继续使用。");
          await setAuth(null);
        } else {
          setServiceStatus("Disconnected");
          timer = window.setTimeout(() => { void refresh(); }, 15_000);
        }
      }
    };
    const expires = Date.parse(auth.expiresAt);
    timer = window.setTimeout(() => { void refresh(); }, Number.isFinite(expires) ? Math.max(0, expires - Date.now() - 60_000) : 0);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [auth]);

  useEffect(() => {
    if (!authLoaded || !auth) return;
    let cancelled = false;
    let retryTimer: number | undefined;
    let retryAttempt = 0;
    const identityGeneration = authRef.identityGeneration;
    const serviceAddress = readServiceAddress(signaling).address;
    const isCurrentBootstrap = () => !cancelled && authRef.current === auth &&
      authRef.identityGeneration === identityGeneration && readServiceAddress(signaling).address === serviceAddress;
    setUser(auth.user);
    setServiceStatus("Connecting");
    async function bootstrap() {
      const bootstrapEpoch = deviceRefreshEpochs.current.beginRequest();
      try {
        let activeAuth = auth!;
        let me: User;
        try {
          me = await signaling.me(activeAuth.accessToken);
        } catch (err) {
          if (!isCurrentBootstrap()) return;
          if (!(err instanceof SignalingHttpError) || err.status !== 401) throw err;
          try {
            activeAuth = await signaling.refresh(activeAuth.refreshToken);
            if (isCurrentBootstrap()) await setAuth(activeAuth);
            return;
          } catch (refreshError) {
            if (refreshError instanceof SignalingHttpError && refreshError.status === 401) {
              if (!isCurrentBootstrap()) return;
              clearAccountData(); setNotice("登录已过期，请重新登录后继续使用。");
              await setAuth(null);
              return;
            }
            throw refreshError;
          }
        }
        if (!isCurrentBootstrap()) return;
        setUser(me);
        let localInfo: Awaited<ReturnType<typeof localDeviceInfo>>;
        try {
          localInfo = await localDeviceInfo();
        } catch {
          if (!isCurrentBootstrap()) return;
          deviceRefreshEpochs.current.applyResult(bootstrapEpoch, () => {
            setServiceStatus("Disconnected");
            setDevicePreparationError(current => updateDevicePreparationError(current, BOOTSTRAP_DEVICE_IDENTITY_ERROR));
            setError(BOOTSTRAP_DEVICE_IDENTITY_ERROR);
          });
          return;
        }
        if(!controllerOnly){try{localInfo.deviceName=await invoke<string>("local_device_name");}catch{}}
        if (!isCurrentBootstrap()) return;
        const registered = await signaling.registerDevice(activeAuth.accessToken, activeAuth.refreshToken, localInfo);
        if (!isCurrentBootstrap()) return;
        const registrationEpoch = deviceRefreshEpochs.current.beginRequest();
        try {
          localStorage.setItem("remoteassist.deviceId", registered.id);
        } catch {
          // This cached ID is not required for the authenticated device session.
        }
        deviceRefreshEpochs.current.applyResult(registrationEpoch, () => {
          setDevice(registered);
          setDevicePreparationError(current => updateDevicePreparationError(current, null));
          setServiceStatus("Connected");
          setError(clearBootstrapDeviceIdentityError);
        });
        const listRequestEpoch = deviceRefreshEpochs.current.beginRequest();
        try {
          const listed = await signaling.devices(activeAuth.accessToken, registered.id);
          if (!isCurrentBootstrap()) return;
          deviceRefreshEpochs.current.applyResult(listRequestEpoch, () => {
            setDevices(devicesAfterListRefreshSuccess(listed, registered));
            setServiceStatus("Connected");
          });
        } catch (error: unknown) {
          if (!isCurrentBootstrap()) return;
          deviceRefreshEpochs.current.applyResult(listRequestEpoch, () => {
            setDevices(previous => devicesAfterListRefreshFailure(previous, registered));
            setDeviceRefreshError(deviceRefreshErrorAfterListResult(false, friendlyError(error)));
            setServiceStatus(serviceReachableAfterDeviceRefresh(true, false) ? "Connected" : "Disconnected");
          });
        }
      } catch (bootstrapError) {
        if (isCurrentBootstrap()) {
          setDevicePreparationError(current => updateDevicePreparationError(current, friendlyError(bootstrapError)));
          deviceRefreshEpochs.current.applyResult(bootstrapEpoch, () => setServiceStatus("Disconnected"));
          const delay = isRetryableBootstrapFailure(bootstrapError) ? bootstrapRetryDelay(retryAttempt) : null;
          if (delay !== null) {
            retryAttempt += 1;
            retryTimer = window.setTimeout(() => {
              retryTimer = undefined;
              if (!isCurrentBootstrap()) return;
              setServiceStatus("Connecting");
              void bootstrap();
            }, delay);
          }
        }
      }
    }
    void bootstrap();
    return () => {
      cancelled = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    };
  }, [auth, authLoaded, retry]);

  useEffect(() => {
    if (!auth || !device) return;
    let cancelled = false;
    let timer: number;
    const poll = async () => {
      const listRequestEpoch = deviceRefreshEpochs.current.beginRequest();
      const results = await Promise.allSettled([signaling.heartbeat(auth.accessToken,device.id),signaling.devices(auth.accessToken,device.id)]);
      if (cancelled || authRef.current !== auth || deviceRef.current?.id !== device.id) return;
      const heartbeatDevice = results[0].status === "fulfilled" ? results[0].value : null;
      deviceRefreshEpochs.current.applyResult(listRequestEpoch, () => {
        setServiceStatus(serviceReachableAfterDeviceRefresh(
          results[0].status === "fulfilled",
          results[1].status === "fulfilled"
        ) ? "Connected" : "Disconnected");
        if (heartbeatDevice) setDevice(heartbeatDevice);
        if (results[1].status === "fulfilled") {
          setDevices(devicesAfterListRefreshSuccess(results[1].value ?? [], heartbeatDevice));
          setDeviceRefreshError(deviceRefreshErrorAfterListResult(true));
        } else {
          setDevices(previous => devicesAfterListRefreshFailure(previous, heartbeatDevice));
          setDeviceRefreshError(deviceRefreshErrorAfterListResult(false, friendlyError(results[1].reason)));
        }
      });
      timer = window.setTimeout(() => { void poll(); },12_000);
    };
    void poll();
    return () => { cancelled=true; window.clearTimeout(timer); };
  }, [auth, device?.id]);

  async function handleAuth(result: AuthResult, remember: boolean) {
    const destination = loginTarget;setTargetDevice(null);setAssistCode(null);
    const recoverySearch = pendingDeviceReauthenticationSearch;
    const canResumeDeviceSearch = recoverySearch && result.user.id === recoverySearch.userId && currentServiceAddress === recoverySearch.serviceAddress;
    setPendingDeviceSearch(canResumeDeviceSearch ? recoverySearch.query : undefined);
    setPendingDeviceReauthenticationSearch(null);
    setPendingAuthDialogDraft(null);
    setRestoredAuthDialogDraft(null);
    setServiceSwitchLoginPrompt(false);
    setPromptForNewAssistCode(destination?.view === "Remote Assist" && !!destination.newAssistCode);
    setDevice(null); setDevices([]); setDevicePreparationError(""); setDeviceRefreshError(""); setServiceStatus("Connecting");
    setLoginTarget(null); setLoginError(""); setUser(result.user); setError("");
    setNotice(authSuccessNotice(destination?.view ?? null));
    if (destination) setView(destination.view);
    await setAuth(result, remember);
  }

  async function signOut(requirePersistedStorageSuccess = false, preserveDeviceReauthenticationSearch = false) {
    const current = auth;
    const identityGeneration = authRef.identityGeneration;
    let credentialsCleared = false;
    try {
      credentialsCleared = await setAuth(null, undefined, requirePersistedStorageSuccess);
    } catch {
      throw new Error("stored_auth_clear_failed");
    }
    if (authRef.identityGeneration !== identityGeneration) {
      if (requirePersistedStorageSuccess) throw new Error("stored_auth_clear_failed");
      return;
    }
    if (!preserveDeviceReauthenticationSearch) setPendingDeviceReauthenticationSearch(null);
    setTargetDevice(null);
    setAssistCode(null);
    setPendingDeviceSearch(undefined);
    setUser(null);
    setDevice(null);
    setDevices([]);
    setDevicePreparationError("");
    setDeviceRefreshError("");
    setView("My Devices");
    setNotice(credentialsCleared ? "已退出登录，可以继续浏览。" : "已退出登录，但本机保存的登录凭据尚未删除。请查看提示并重试。"); setError(""); setServiceStatus("Disconnected");
    if (current) await signaling.logout(current.refreshToken).catch(() => undefined);
    if (requirePersistedStorageSuccess && authRef.identityGeneration !== identityGeneration) {
      throw new Error("stored_auth_clear_failed");
    }
  }

  async function changeServer(url: string) {
    const identityGeneration = authRef.identityGeneration;
    const previousServiceAddress = readServiceAddress(signaling).address;
    const loginContinuation = pendingLoginContinuation;
    // Switching services clears auth, so continue supported workspace routes as a guest.
    const guestContinuationView = viewRef.current;
    const confirmedGuestHealth = !signedIn && guestHealthConfirmation?.address === url &&
      isServiceHealthCheckFresh(guestHealthConfirmation, url) ? guestHealthConfirmation : undefined;
    const pendingGuestContinuationReason = pendingGuestServiceContinuationReason.current;
    const guestContinuationReason = pendingGuestContinuationReason === "guest_service_settings" && previousServiceAddress === url
      ? null
      : pendingGuestContinuationReason;
    await switchServerAfterAuthClear(
      () => verifyServerAddressWritable(window.localStorage, "remoteassist.serverURL", url),
      stopNativeSessionBeforeServerSwitch,
      () => signOut(true),
      () => {
        localStorage.setItem("remoteassist.serverURL", url);
        let historyStorage: Storage | null = null;
        try { historyStorage = window.localStorage; } catch { /* Optional address history must not interrupt switching. */ }
        if (historyStorage) {
          if (previousServiceAddress && previousServiceAddress !== url) rememberServerAddress(historyStorage, previousServiceAddress);
          rememberServerAddress(historyStorage, url);
        }
      },
      () => {
        clearLoginContinuation();
        clearGuestServiceContinuation();
        let continuationSaveFailed = false;
        if (loginContinuation) {
          continuationSaveFailed = !rememberLoginContinuation(loginContinuation.view, url, loginContinuation.mode, undefined, loginContinuation.newAssistCode, loginContinuation.oneTimeCodeReauthentication, loginContinuation.remember, loginContinuation.deviceReauthentication);
        } else if (guestContinuationView) rememberGuestServiceContinuation(guestContinuationView, url, undefined, guestContinuationReason, confirmedGuestHealth);
        pendingGuestServiceContinuationReason.current = null;
        if (continuationSaveFailed) {
          setSignaling(new SignalingClient(url));
          setNotice(LOGIN_CONTINUATION_STORAGE_FAILURE_NOTICE);
          setServiceSwitchLoginPrompt(true);
          setRestoreLoginAfterServerClose(true);
          setServerOpen(false);
          return;
        }
        window.location.reload();
      },
      () => {
        if (authRef.current !== null || authRef.identityGeneration !== identityGeneration) {
          throw new Error("stored_auth_clear_failed");
        }
      },
      () => {
        if (authRef.identityGeneration !== identityGeneration) {
          throw new Error("stored_auth_clear_failed");
        }
      }
    );
  }

  async function stopNativeSessionBeforeServerSwitch() {
    await stopNativeSessionsForServerSwitch(
      nativeDesktop ? () => invoke<void>("clear_input_authorization") : null,
      () => directHost.stopForServerSwitch(),
      () => codeAssistStopRef.current(),
    );
  }

  const registerCodeAssistStop = useCallback((stop: () => Promise<void>) => {
    codeAssistStopRef.current = stop;
  }, []);

  const signedIn = !!auth && !!user;
  const devicePreparationState = selectDevicePreparationState(signedIn, device !== null, serviceStatus);
  const preparationMessage = devicePreparationState ? devicePreparationMessage(devicePreparationState, devicePreparationError) : null;
  const publicView = signedIn ? user : null;
  const closeWindow = () => guard(() => { void getCurrentWindow().close().catch(() => setError("关闭窗口失败，请重试。")); });

  return (
    <div className={`app-frame${nativeWindow ? " native-frame" : ""}${androidClient?" android-frame":""}${sessionActive?" session-active":""}`}><WindowBar onClose={closeWindow} onError={setError}/>
    <main className="desktop-shell">
      <a className="skip-link" href="#workspace">跳到主要内容</a>
      <header className="app-nav">
        <button className="brand-lockup" onClick={() => navigate("Dashboard")} aria-label="RemoteAssist 工作台">
          <BrandMark />
          <span className="brand-wordmark"><b>Remote</b><strong>Assist</strong></span>
        </button>
        <nav className="nav-menu" aria-label="主要导航">
          {(["Dashboard", "My Devices", "Remote Assist", "Sessions", "Settings"] as View[]).map((item) => (
            <button key={item} aria-current={view===item?"page":undefined} className={view === item ? "nav-active" : ""} onClick={() => navigate(item)}><Icon name={navigationIcons[item]}/><span>{pages[item].title}</span></button>
          ))}
        </nav>
        <div className="nav-actions">
          {signedIn ? <><span className={`service-pill ${serviceStatus === "Connected" ? "is-online" : ""}`} role="status"><i />{serviceStatus==="Connected"?"信令服务在线":serviceStatus==="Connecting"?"正在连接":"信令服务离线"}</span><span className="user-chip" title={user!.username} aria-label={`当前账号 ${user!.username}`}>{user!.username.slice(0, 1).toUpperCase()}</span><button className="link-button" onClick={() => guard(()=>{void signOut().catch(()=>setError("退出登录未能完成，请重试。"));})}>退出登录</button></> : <><span className="guest-badge"><Icon name="monitor"/>{authLoaded ? "自由浏览" : "恢复登录中…"}</span><button className="primary-action nav-login" disabled={!authLoaded} onClick={() => requestLogin()}>登录<Icon name="arrow"/></button></>}
        </div>
      </header>
      <section className="workspace" id="workspace">
        <div className="page-heading">
          <div><span className="eyebrow">REMOTE ASSISTANCE WORKSPACE</span><h1 ref={headingRef} tabIndex={-1}>{pages[view].title}</h1><p>{pages[view].description}</p></div>
          {signedIn && device && <span className="device-badge"><i />{device.deviceName}</span>}
        </div>
        {signedIn && serviceStatus === "Disconnected" && <div className="connection-banner" role="status"><span>{SERVICE_DISCONNECTED_BANNER_MESSAGE}</span><button className="secondary-action" onClick={()=>setRetry((v)=>v+1)}>重新连接服务</button><button className="secondary-action" onClick={()=>guard(()=>setServerOpen(true))}>检查服务地址</button></div>}
        {!signedIn && (credentialRestoreError || credentialRestoreRetrying) && <StatusMessage error>{credentialRestoreError ?? "正在重试读取本机保存的登录凭据…"}{credentialRestoreError && <button className="secondary-action" disabled={credentialRestoreRetrying} onClick={() => { void retryCredentialRestore(); }}>{credentialRestoreRetrying ? "正在读取…" : "重试读取凭据"}</button>}</StatusMessage>}
        {credentialPersistenceIssue && <StatusMessage error>{credentialPersistenceIssue}<button className="secondary-action" onClick={() => { void retryCredentialPersistence(); }}>重试本机凭据操作</button></StatusMessage>}
        {error && <StatusMessage error>{error}</StatusMessage>}
        {showSessionRecoveryNotice && sessionRecoveryNotice && <div ref={sessionRecoveryNoticeRef} className="notice-banner session-recovery-notice" {...recoveryOperationLiveRegion("retryable")} tabIndex={0} aria-label="连接恢复提示"><span>{sessionRecoveryNotice.message} {MANUAL_RECOVERY_SAFETY_COPY}</span><button type="button" className="link-button" onClick={()=>dismissSessionRecoveryNotice(sessionRecoveryEpoch)}>关闭提示</button></div>}
        {manualRecoveryFallback && <div ref={manualRecoveryFallbackRef} className="notice-banner manual-recovery-fallback" {...recoveryOperationLiveRegion("retryable")} tabIndex={-1} aria-label="手动恢复入口"><span>未能自动定位到恢复入口。{MANUAL_RECOVERY_SAFETY_COPY} 请使用唯一的手动入口继续。</span><button type="button" className="secondary-action" disabled={diagnosticReturnPending} aria-busy={diagnosticReturnPending} onClick={()=>retryManualRecoveryFallback(manualRecoveryFallback.destination,manualRecoveryFallback.attempt)}>{diagnosticReturnPending?"正在返回…":manualRecoveryFallback.destination==="assist-code"?"手动返回操控码输入":"手动返回设备列表"}</button></div>}
        {signedIn && deviceRefreshError && <DeviceListRefreshNotice error={deviceRefreshError} refreshing={manualDeviceRefreshPending} onRefresh={refreshDeviceListManually}/>}
        {notice && <div className="notice-banner" role="status"><span>{notice}</span>{serviceSwitchLoginPrompt && (notice === ONE_TIME_CODE_SERVICE_CHECK_NOTICE || notice === GUEST_SERVICE_SWITCH_NOTICE) && <button type="button" className="secondary-action" disabled={!authLoaded} onClick={()=>requestLogin("Remote Assist", notice === ONE_TIME_CODE_SERVICE_CHECK_NOTICE)}>{authLoaded?"登录当前服务":"正在恢复登录…"}</button>}{notice === LOGIN_CONTINUATION_STORAGE_FAILURE_NOTICE && <button type="button" className="secondary-action" disabled={!authLoaded} onClick={closeServerSettings}>{authLoaded?"继续登录":"正在恢复登录…"}</button>}{notice === ONE_TIME_CODE_REAUTH_CANCELLED_NOTICE && <button type="button" className="secondary-action" disabled={!authLoaded} onClick={()=>requestLogin("Remote Assist", true)}>{authLoaded?"重新登录并输入新码":"正在恢复登录…"}</button>}{notice === DEVICE_REAUTH_CANCELLED_NOTICE && <button type="button" className="secondary-action" disabled={!authLoaded} onClick={()=>requestLogin("My Devices", false, false, true)}>{authLoaded?"重新登录并查找设备":"正在恢复登录…"}</button>}<button className="link-button" onClick={()=>{setNotice("");setServiceSwitchLoginPrompt(false);}}>关闭提示</button></div>}
        {(view === "My Devices" || view === "Remote Assist") && devicePreparationState && <section className="panel empty-state" role="status" aria-live="polite">
          <span className="empty-icon large-empty"><Icon name="devices"/></span>
          <h2>{devicePreparationState === "failed" ? "这台设备尚未准备就绪" : "正在准备这台设备"}</h2>
          <p>{preparationMessage}</p>
          {devicePreparationState === "failed" && <div className="hero-actions"><button type="button" className="primary-action" onClick={()=>setRetry(value=>value+1)}>重试准备设备</button><button type="button" className="secondary-action" onClick={()=>setServerOpen(true)}>检查服务设置</button></div>}
        </section>}
        {view === "Dashboard" && <DashboardPage username={signedIn?user?.username:undefined} onlineDevices={devices.filter(item=>item.online&&item.osName==="Windows").length} onMyDevices={()=>navigate("My Devices")} onRemoteAssist={()=>navigate("Remote Assist")}/>}
        {view === "My Devices" && signedIn && device && <DeviceWorkspace devices={devices} currentDevice={device} initialSearchQuery={pendingDeviceSearch} onInitialSearchConsumed={()=>setPendingDeviceSearch(undefined)} onConnect={connectDevice} onRefresh={refreshDeviceListManually} onUpdateNote={updateDeviceNote} onRevokeDevice={revokeDevice} onOpenServiceSettings={()=>setServerOpen(true)}/>}
        {view === "My Devices" && !signedIn && <MobileHome signedIn={false} signaling={signaling} onConnect={()=>requestLogin("My Devices")} onServer={()=>setServerOpen(true)}/>}
        {view === "Remote Assist" && signedIn && auth && device && assistCode && <ControlComputer key={`code-${assistCode}`} auth={auth} controller={device} joinCode={assistCode} signaling={signaling} serviceProfile={serviceProfile} serviceVersion={currentServiceVersion} onActivity={updateActivity} onRecord={summary=>journal.add(auth.user.id,summary)} onExitFullscreen={leaveControlFullscreen} onOpenServiceSettings={()=>{pendingGuestServiceContinuationReason.current = "one_time_code_service_check";leaveControlFullscreen();setServerOpen(true);}} onOpenConnectionDiagnostics={(sample,connectionStatus,frameReady,failureNotice)=>{captureSessionDiagnosticSnapshot(sample,connectionStatus,frameReady,failureNotice,{kind:"assist-code"});leaveControlFullscreen();setAssistCodeDiagnosticReturn({userId:auth.user.id,serviceAddress:currentServiceAddress});setAssistCode(null);setPromptForNewAssistCode(true);navigate("Settings", "connection");}} onReauthenticate={()=>reauthenticateAfterDeviceRejection(true)} onBack={failureNotice=>{preserveSessionFailure(failureNotice ?? "",{kind:"assist-code"});leaveControlFullscreen();setAssistCode(null);setPromptForNewAssistCode(true);setView("Remote Assist");}}/>}
        {view === "Remote Assist" && signedIn && auth && device && !targetDevice && !assistCode && <RemoteAssistWorkspace auth={auth} device={device} signaling={signaling} promptForNewAssistCode={promptForNewAssistCode} onNewAssistCodePromptConsumed={()=>setPromptForNewAssistCode(false)} onLogin={()=>requestLogin("Remote Assist")} onOpenServiceSettings={openServiceSettings} onOpenConnectionDiagnostics={()=>{clearSessionRecoveryNotice();resetDiagnosticReturnAction();setRelayDiagnosticReturn({userId:auth.user.id,serviceAddress:currentServiceAddress});navigate("Settings", "connection", true);}} onJoin={code=>{resetDiagnosticReturnAction();clearSessionRecoveryNotice();setPromptForNewAssistCode(false);void loadWebRtcModule().catch(()=>undefined);void enterControlFullscreen().catch(()=>undefined).finally(()=>{setTargetDevice(null);setAssistCode(code);});}} onActivity={updateActivity} onHostActive={updateAssistHostActivity} onRecord={summary=>journal.add(auth.user.id,summary)} onRegisterHostTeardown={registerCodeAssistStop}/>}
        {view === "Remote Assist" && !signedIn && <RemoteAssistWorkspace auth={null} device={null} signaling={signaling} confirmedHealthResult={guestHealthConfirmation} onLogin={()=>requestLogin("Remote Assist")} onOpenServiceSettings={openServiceSettings} onJoin={()=>undefined} onActivity={updateActivity} onHostActive={()=>undefined} onRecord={()=>undefined} onRegisterHostTeardown={registerCodeAssistStop}/>}
        {view === "Remote Assist" && auth && device && targetDevice && <ControlComputer key={`device-${targetDevice.id}`} auth={auth} target={targetDevice} controller={device} signaling={signaling} serviceProfile={serviceProfile} serviceVersion={currentServiceVersion} onActivity={updateActivity} onRecord={summary=>journal.add(auth.user.id,summary)} onExitFullscreen={leaveControlFullscreen} onOpenServiceSettings={()=>{leaveControlFullscreen();setServerOpen(true);}} onOpenConnectionDiagnostics={(sample,connectionStatus,frameReady,failureNotice)=>{leaveControlFullscreen();const query=targetDevice.note.trim()||targetDevice.deviceName.trim();captureSessionDiagnosticSnapshot(sample,connectionStatus,frameReady,failureNotice,{kind:"device",searchQuery:query});setDeviceDiagnosticReturn(query?{userId:auth.user.id,serviceAddress:currentServiceAddress,query}:null);navigate("Settings", "connection");}} onReauthenticate={reauthenticateAfterDeviceRejection} onBack={failureNotice=>returnToDevices(targetDevice.note.trim()||targetDevice.deviceName.trim(),failureNotice)}/> }
        {!signedIn && view === "Sessions" && <MobileGuestPage page="Sessions" signaling={signaling} onLogin={()=>requestLogin("Sessions")} onServer={()=>setServerOpen(true)}/>}
        {view === "Sessions" && signedIn && <SessionsPage records={journal.records} persist={journal.persist} storageError={journal.storageError} onPersistence={journal.setPersistence} onClear={journal.clear} onDelete={journal.remove} onRetryStorage={journal.retryStorage} onStart={()=>startRemoteAssist(navigate)} onDevices={searchTerm=>{setPendingDeviceSearch(searchTerm?.trim()||undefined);navigate("My Devices");}} />}
        {showSessionDiagnosticSnapshot && sessionDiagnosticSnapshot && <section ref={sessionDiagnosticSnapshotRef} tabIndex={-1} className="panel session-diagnostic-snapshot" aria-label="最近一次远程连接诊断">
          <div className="panel-heading"><h2>本次连接诊断快照</h2><time dateTime={new Date(sessionDiagnosticSnapshot.capturedAt).toISOString()}>{new Date(sessionDiagnosticSnapshot.capturedAt).toLocaleString()}</time></div>
          <p className="field-hint" role="status">会话结束时：{sessionDiagnosticSnapshot.connectionStatus}；首帧：{sessionDiagnosticSnapshot.frameReady ? "已呈现" : "未呈现"}。这是结束前的最后快照，不是实时连接状态。</p>
          {sessionDiagnosticSnapshot.failureNotice && <p className="field-hint" role="alert">结束前提示：{sessionDiagnosticSnapshot.failureNotice}</p>}
          {sessionDiagnosticSnapshot.sample
            ? <ConnectionDiagnostics sample={sessionDiagnosticSnapshot.sample} version={appVersion} serviceProfile={serviceProfile} serviceVersion={currentServiceVersion} failureNotice={sessionDiagnosticSnapshot.failureNotice}/>
            : <p className="field-hint" role="status">本次会话尚未取得可用的 WebRTC 媒体统计；可继续查看下方服务诊断。</p>}
          <button type="button" className="secondary-action" disabled={diagnosticReturnPending} aria-busy={diagnosticReturnPending} onClick={()=>returnFromSessionDiagnosticSnapshot(sessionRecoveryEpoch)}>{diagnosticReturnPending ? "正在返回…" : sessionDiagnosticSnapshot.recovery.kind === "assist-code" ? "返回并输入新操控码" : "返回设备列表并手动重试"}</button>
        </section>}
        {view === "Settings" && <>
          {showAssistCodeDiagnosticReturn && !showSessionDiagnosticSnapshot && <div ref={diagnosticReturnNoticeRef} className="notice-banner diagnostic-return-notice" role="status" aria-live="polite" aria-atomic="true" tabIndex={0} aria-label="连接诊断返回提示"><span>完成服务诊断后，可在这里输入新的操控码。</span><button type="button" className="secondary-action" disabled={diagnosticReturnPending} aria-busy={diagnosticReturnPending} onClick={()=>{if(!claimDiagnosticReturnAction(sessionRecoveryEpoch))return;setAssistCodeDiagnosticReturn(null);setAssistCode(null);setPromptForNewAssistCode(true);startManualRecoveryReturn("assist-code");}}>{diagnosticReturnPending?"正在返回…":"返回远程协助"}</button></div>}
          {showRelayDiagnosticReturn && <div ref={diagnosticReturnNoticeRef} className="notice-banner diagnostic-return-notice" role="status" aria-live="polite" aria-atomic="true" tabIndex={0} aria-label="连接诊断返回提示"><span>诊断完成后可返回远程协助；请手动核对服务并输入对方当前操控码，不会自动恢复旧码或连接。</span><button type="button" className="secondary-action" disabled={diagnosticReturnPending} aria-busy={diagnosticReturnPending} onClick={()=>{if(!claimDiagnosticReturnAction(sessionRecoveryEpoch))return;setRelayDiagnosticReturn(null);setPromptForNewAssistCode(true);startManualRecoveryReturn("assist-code");}}>{diagnosticReturnPending?"正在返回…":"返回远程协助手动继续"}</button></div>}
          {showDeviceDiagnosticReturn && !showSessionDiagnosticSnapshot && <div ref={diagnosticReturnNoticeRef} className="notice-banner diagnostic-return-notice" role="status" aria-live="polite" aria-atomic="true" tabIndex={0} aria-label="连接诊断返回提示"><span>可以回到设备列表查找刚才的电脑。</span><button type="button" className="secondary-action" disabled={diagnosticReturnPending} aria-busy={diagnosticReturnPending} onClick={()=>{if(!claimDiagnosticReturnAction(sessionRecoveryEpoch))return;const query=deviceDiagnosticReturn.query;setDeviceDiagnosticReturn(null);setPendingDeviceSearch(query);startManualRecoveryReturn("device-list");}}>{diagnosticReturnPending?"正在返回…":"返回设备列表查找这台电脑"}</button></div>}
          <SettingsPage initialSection={settingsInitialSection} initialDiagnosticsExpanded={settingsInitialDiagnosticsExpanded} onLogin={()=>requestLogin()} onChangeServer={()=>guard(()=>setServerOpen(true))} onNavigate={next=>navigate(next)} onFeedback={()=>setFeedbackOpen(true)} user={publicView} device={device} version={appVersion} serviceStatus={serviceStatus} preferences={preferences} auth={auth} signaling={signaling} />
        </>}
        {signedIn && device && !controllerOnly && !assistHostActive && <>
          <div className={`direct-host-indicator${directHost.active?" host-connected":""}`} role="status"><Icon name="monitor"/><span>{directHost.active?`${directHost.name} 正在控制这台电脑`:directHost.paused?"本人设备直连已暂停":"同账号本人设备直连已开启"}{directHost.error&&<small>{directHost.error}</small>}</span>{directHost.active&&<button type="button" onClick={()=>void directHost.setRemoteInputPaused(!directHost.hostInputPaused)}>{directHost.hostInputPaused?"恢复远程输入":"暂停远程输入（保留画面）"}</button>}<button onClick={directHost.paused?directHost.resume:directHost.pause}>{directHost.paused?"恢复访问":directHost.active?"停止并暂停访问":"暂停访问"}</button></div>
          {directHost.active && <>{directHost.displayPickerSupported&&<HostDisplayPicker supported sessionKey={directHost.displaySessionGeneration} listDisplays={directHost.listDisplays} selectDisplay={directHost.selectDisplay} shareAdditionalDisplay={directHost.shareAdditionalDisplay} stopAdditionalDisplay={directHost.stopAdditionalDisplay} onDisplayPreferenceStateChange={setDirectHostDisplayPreferencePending} onDisplaySwitchFailureChange={setDirectHostDisplaySwitchFailurePending} onDisplaySwitchPendingChange={setDirectHostDisplaySwitchPending} clearPreferenceEpoch={directHostDisplayPreferenceClearEpoch}/>}<ManualClipboardText mode="host" sessionKey={String(directHost.displaySessionGeneration)} supported={directHost.clipboardTextSupported&&!directHost.recovering} recovering={directHost.recovering} recipientLabel="控制端" fieldLabel="发送给控制端的文本" onSend={directHost.sendClipboardText} result={directHost.clipboardResult} proposal={directHost.clipboardProposal} senderLabel="控制端" proposalNotice={directHost.clipboardProposalNotice} onDecision={directHost.respondClipboardProposal} onCopied={()=>setNotice("对方发送的文本已复制到这台电脑。")} onDismiss={directHost.clearClipboardProposal}/></>}
          {(directHost.active||directHost.receivedFile||directHostEndedNotice)&&<>
            <RecoveryCenter firstFrameWaiting={false} videoRecovery={null} videoRetryPending={false} fileRecovery={directHostFileRecoverySummary} connectionEnded={directHostEndedNotice} displayPreferencePending={directHost.active && directHostDisplayPreferencePending} displaySwitchFailurePending={directHost.active && directHostDisplaySwitchFailurePending} displaySwitchPending={directHost.active && directHostDisplaySwitchPending} onClearDisplayPreference={clearDirectHostDisplayPreference} onClearConnectionEndNotice={clearDirectHostEndedNotice} onRetryVideo={()=>{}} onClearVideo={()=>{}} onClearFile={()=>{setDirectHostFileRecoverySummary(null);if(typeof window!=="undefined")clearManualFileRecovery(window.sessionStorage,window);}}/>
            {(directHost.active||directHost.receivedFile)&&<ManualFileTransfer supported={directHost.fileTransferSupported&&directHost.active&&!directHost.recovering} recovering={directHost.recovering} canAccept={!directHost.receivedFile} sessionKey={directHost.active?directHostFileRecoverySessionKey:undefined} recipientLabel="控制端" onSend={directHost.sendFile} onAccept={directHost.acceptFileTransfer} onDecline={directHost.declineFileTransfer} onCancel={directHost.cancelFileTransfer} onRequestResend={directHost.requestFileResend} resendRequest={directHost.fileResendRequest} onClearResendRequest={directHost.clearFileResendRequest} offer={directHost.fileOffer} progress={directHost.fileProgress} received={directHost.receivedFile} onClearReceived={directHost.clearReceivedFile} onRecoveryStateChange={updateDirectHostFileRecoverySummary}/>}
          </>}
        {directHost.active&&directHost.telemetry&&<ConnectionDiagnostics sample={directHost.telemetry} version={appVersion} serviceProfile={serviceProfile} serviceVersion={currentServiceVersion}/>}
        </>}
        <HostVoiceShare/>
      </section>
      <footer className="workspace-footer"><span>RemoteAssist {appVersion}</span><button className="feedback-trigger" onClick={() => setFeedbackOpen(true)}>使用反馈<Icon name="arrow"/></button><span>{sessionActive?"协助进行中 · 悬浮球可结束":"本人设备直连 · 远程协助使用一次性操控码"}</span></footer>
      {!serverOpen && view === "Remote Assist" && assistCodeServiceHealthResult?.address === currentServiceAddress && isServiceHealthCheckFresh(assistCodeServiceHealthResult, currentServiceAddress) && <div className="notice-banner" role="status" aria-live="polite">
        <span>{assistCodeServiceHealthResult.ok
          ? "当前服务健康检查通过；这只证明服务可响应，不代表操控码有效或远程桌面已连接。请与对方核对服务后，手动输入当前操控码。不会自动重连。"
          : "当前服务健康检查未通过。请检查服务地址、网络或证书后重试；操控码和连接均未自动重试。"}</span>
        {assistCodeServiceHealthResult.ok
          ? <button type="button" className="secondary-action" onClick={()=>{setAssistCodeServiceHealthResult(null);setAssistCode(null);setPromptForNewAssistCode(true);}}>返回操控码输入</button>
          : <button type="button" className="secondary-action" onClick={()=>{setAssistCodeServiceHealthResult(null);pendingGuestServiceContinuationReason.current="one_time_code_service_check";setServerOpen(true);}}>重新检查服务</button>}
        <button type="button" className="link-button" onClick={()=>setAssistCodeServiceHealthResult(null)}>关闭提示</button>
      </div>}
      {serverOpen && <ServerDialog signaling={signaling} candidateAddress={serviceSettingsCandidateAddress} onClose={closeServerSettings} onSave={changeServer} onHealthCheckSuccess={!signedIn && view === "Remote Assist" ? setGuestHealthConfirmation : undefined} onHealthCheckResult={recordAssistCodeServiceHealthResult}/>}
      {loginTarget && <AuthDialog mode={authMode} initialDraft={restoredAuthDialogDraft} initialRemember={loginTarget.remember} error={loginError} onError={setLoginError} onMode={setAuthMode} onAuth={handleAuth} signaling={signaling} onOpenServiceSettings={openServiceSettingsFromLoginError} onClose={() => { const cancelledOneTimeCodeReauthentication = loginTarget.oneTimeCodeReauthentication; const cancelledDeviceReauthentication = loginTarget.deviceReauthentication; setPendingDeviceReauthenticationSearch(null); setLoginTarget(null); setLoginError(""); setPendingAuthDialogDraft(null); setRestoredAuthDialogDraft(null); if (cancelledOneTimeCodeReauthentication) { setAssistCode(null); setPromptForNewAssistCode(true); setView("Remote Assist"); setNotice(ONE_TIME_CODE_REAUTH_CANCELLED_NOTICE); setServiceSwitchLoginPrompt(false); } else if (cancelledDeviceReauthentication) { setTargetDevice(null); setAssistCode(null); setView("My Devices"); setNotice(DEVICE_REAUTH_CANCELLED_NOTICE); setServiceSwitchLoginPrompt(false); } }} purpose={loginTarget.view==="Remote Assist"?"两端分别登录后，用一次性操控码建立本次协助。":secureCredentialStorage?"登录后可直接连接同账号在线电脑。此 Windows 电脑默认记住登录，被控电脑需开机并运行客户端。":"登录后可直接连接同账号在线电脑。被控电脑需开机并运行客户端。"}/>}
      {feedbackOpen && <FeedbackDialog version={appVersion} page={pages[view].title} connection={signedIn ? serviceStatus : "未登录"} onClose={() => setFeedbackOpen(false)}/>}
    </main></div>
  );
}

function ControlComputer({ auth, target, controller, joinCode, signaling, serviceProfile, serviceVersion, onBack, onExitFullscreen, onOpenServiceSettings, onOpenConnectionDiagnostics, onReauthenticate, onActivity, onRecord }: { auth: AuthResult; target?:Device;controller:Device;joinCode?:string;signaling:SignalingClient;serviceProfile:ServiceProfile;serviceVersion:string|null;onBack:(failureNotice?:string)=>void;onExitFullscreen:()=>void;onOpenServiceSettings:()=>void;onOpenConnectionDiagnostics?:(sample:VideoTelemetry|null, connectionStatus:string, frameReady:boolean, failureNotice:string)=>void;onReauthenticate?:()=>Promise<boolean>;onActivity: (owner: symbol, active: boolean) => void; onRecord:(summary:SessionSummary)=>void }) {
  const ClipboardTextPanel = typeof ManualClipboardText === "undefined" ? null : ManualClipboardText;
  type PresentedFrameVideo = HTMLVideoElement & {
    requestVideoFrameCallback?: (callback: (now: number, metadata: { presentedFrames: number }) => void) => number;
    cancelVideoFrameCallback?: (handle: number) => void;
  };
  const activityOwner = useRef<symbol | null>(null);
  const recorder=useRef<ReturnType<typeof createSessionRecorder>|null>(null);
  const latestAuth=useRef(auth);latestAuth.current=auth;
  const [status, setStatus] = useState("Idle");
  const statusRef=useRef(status);statusRef.current=status;
  const [statusEpoch, setStatusEpoch] = useState(0);
  const [frameReadySessionId, setFrameReadySessionId] = useState<string | null>(null);
  const [relay, setRelay] = useState<"P2P" | "TURN Relay" | "Unknown">("Unknown");
  const [latency, setLatency] = useState<number | null>(null);
  const [telemetry,setTelemetry]=useState<VideoTelemetry|null>(null);
  const [displaySwitching,setDisplaySwitching]=useState(false);
  const [sharedDisplay,setSharedDisplay]=useState<SharedDisplaySummary|null>(null);
  const firstFrameTimingRef = useRef<FirstFrameTiming>(beginFirstFrameTiming(0));
  const videoStreamSessionIdRef = useRef<string | null>(null);
  const firstFrameCallbackRef = useRef<{ video: PresentedFrameVideo; stream: MediaStream; sessionId: string; handle?: number; stop?: () => void } | null>(null);
  const [remoteStreamRevision, setRemoteStreamRevision] = useState(0);
  const [remoteDisplayStreams,setRemoteDisplayStreams]=useState<readonly RemoteDisplayStream[]>([]);
  const [remoteDisplayStatus,setRemoteDisplayStatus]=useState<"idle"|"active"|"ended">("idle");
  const [remoteAudioTrack, setRemoteAudioTrack] = useState<MediaStreamTrack | null>(null);
  const [remoteAudioSource, setRemoteAudioSource] = useState<VoiceSource | null>(null);
  const [remoteAudioMuted, setRemoteAudioMuted] = useState(false);
  const [remoteAudioRecoveryPending, setRemoteAudioRecoveryPending] = useState(false);
  const remoteStreamRevisionRef = useRef(0);
  const remoteVideoTrackWatcherRef = useRef<RemoteVideoTrackLifecycleWatcher | null>(null);
  const [inputNotice,setInputNotice]=useState("");
  const [inputReleaseNotice,setInputReleaseNotice]=useState(false);
  const manualRecoveryActionRef=useRef<HTMLButtonElement|null>(null);
  const inputReleaseNoticeSessionRef=useRef<string|null>(null);
  const inputReleaseNoticeDismissedGenerationRef=useRef<number|null>(null);
  const inputNoticeLifetimeRef=useRef<InputNoticeLifetime|null>(null);
  if(!inputNoticeLifetimeRef.current)inputNoticeLifetimeRef.current=new InputNoticeLifetime(setInputNotice);
  const [videoStallRecovery,setVideoStallRecovery]=useState<VideoStallFailureKind>(null);
  const [videoPlaybackRetryPending,setVideoPlaybackRetryPending]=useState(false);
  const videoStallRecoveryRef=useRef<VideoStallFailureKind>(null);
  const videoStallRecoveryTimerRef=useRef<ReturnType<typeof window.setTimeout>|undefined>(undefined);
  const videoPlaybackRetryFrameTimerRef=useRef<ReturnType<typeof window.setTimeout>|undefined>(undefined);
  const [documentVisible,setDocumentVisible]=useState(()=>!document.hidden && document.hasFocus());
  const videoPlaybackRetryGateRef=useRef<VideoPlaybackRetryGate|null>(null);
  if(!videoPlaybackRetryGateRef.current)videoPlaybackRetryGateRef.current=new VideoPlaybackRetryGate();
  const wheelDeltaAccumulatorRef=useRef<WheelDeltaAccumulator|null>(null);
  if(!wheelDeltaAccumulatorRef.current)wheelDeltaAccumulatorRef.current=new WheelDeltaAccumulator();
  const videoStallWatcherRef=useRef<VideoStallRecoveryWatcher|null>(null);
  function updateVideoStallRecovery(next:VideoStallFailureKind){
    window.clearTimeout(videoStallRecoveryTimerRef.current);
    videoStallRecoveryTimerRef.current=undefined;
    videoStallRecoveryRef.current=next;
    setVideoStallRecovery(next);
  }
  function cancelPendingPlaybackRetry(){
    cancelPendingVideoPlaybackRetry(videoPlaybackRetryGateRef.current,()=>{
      window.clearTimeout(videoPlaybackRetryFrameTimerRef.current);
      videoPlaybackRetryFrameTimerRef.current=undefined;
    },()=>setVideoPlaybackRetryPending(false));
  }
  function markVideoRecoverySucceeded(sessionId:string){
    if(sessionRef.current?.id!==sessionId)return;
    const previousRecovery=videoStallRecoveryRef.current;
    const playbackRetryPending=videoPlaybackRetryGateRef.current?.pending===true;
    if(!canRecoverFromPresentedVideoFrame(previousRecovery))return;
    const outcome=videoStallFrameOutcome(previousRecovery);
    if(!playbackRetryPending&&(outcome!=="recovered"||previousRecovery==="recovered"))return;
    window.clearTimeout(videoPlaybackRetryFrameTimerRef.current);
    videoPlaybackRetryFrameTimerRef.current=undefined;
    if(playbackRetryPending)videoPlaybackRetryGateRef.current?.cancel();
    if(playbackRetryPending)setVideoPlaybackRetryPending(false);
    updateVideoStallRecovery("recovered");
  }
  function handleRemoteVideoTrackLifecycleState(sessionId:string,state:"muted"|"unmuted"|"ended",isFrameReady:boolean){
    if(document.hidden||sessionRef.current?.id!==sessionId)return;
    if(state==="muted"){
      if(isFrameReady)videoStallWatcherRef.current?.reportStall();
      return;
    }
    if(state==="ended"){
      cancelPendingPlaybackRetry();
      setFrameReadySessionId(null);
      releaseInputs();
      updateVideoStallRecovery("track-ended");
      return;
    }
    if(!isFrameReady)return;
    const watcher=videoStallWatcherRef.current;
    if(!watcher||watcher.getState()==="clear")return;
    watcher.reportResume();
    updateVideoStallRecovery("track-resuming");
    videoStallRecoveryTimerRef.current=window.setTimeout(()=>{
      if(sessionRef.current?.id===sessionId&&videoStallRecoveryRef.current==="track-resuming")updateVideoStallRecovery("frozen");
    },VIDEO_PLAYBACK_RETRY_FRAME_TIMEOUT_MS);
  }
  const [qualityMode,setQualityMode]=useState<QualityMode>(readQualityPreference);
  const qualityModeRef=useRef(qualityMode);qualityModeRef.current=qualityMode;
  const [confirmedQualityMode,setConfirmedQualityMode]=useState<QualityMode>("auto");
  const [manualQualityRequestPending,setManualQualityRequestPending]=useState<QualityMode|null>(null);
  const [manualQualityRequestRetryMode,setManualQualityRequestRetryMode]=useState<QualityMode|null>(null);
  const manualQualityRequestRef=useRef<{id:number;mode:QualityMode}|null>(null);
  const manualQualityRequestIdentityRef=useRef(0);
  const manualQualityRequestTimerRef=useRef<number|undefined>(undefined);
  const [economyRequestPending,setEconomyRequestPending]=useState(false);
  const economyRequestTimerRef=useRef<number|undefined>(undefined);
  const economyRequestIdentityRef=useRef<object|null>(null);
  const [qualityControl,setQualityControl]=useState(false);
  const [gameInputSupported,setGameInputSupported]=useState(false);
  const gameInputSupportedRef=useRef(false);
  const [qualityNotice,setQualityNotice]=useState("");
  const [textSupported,setTextSupported]=useState(false);
  const [clipboardTextSupported,setClipboardTextSupported]=useState(false);
  const clipboardTextSupportedRef=useRef(false);
  const [clipboardResult,setClipboardResult]=useState("");
  const [clipboardProposal,setClipboardProposal]=useState<ClipboardTextProposal|null>(null);
  const [clipboardProposalNotice,setClipboardProposalNotice]=useState("");
  const [fileTransferSupported,setFileTransferSupported]=useState(false);
  const [fileTransferRecovering,setFileTransferRecovering]=useState(false);
  const fileTransferSupportedRef=useRef(false);
  const [fileOffer,setFileOffer]=useState<ManualFileOffer|null>(null);
  const [fileProgress,setFileProgress]=useState<ManualFileProgress[]>([]);
  const [fileResendRequest,setFileResendRequest]=useState<ManualFileOffer|null>(null);
  const [manualFileRecoverySummary,setManualFileRecoverySummary]=useState<ManualFileRecoverySummary|null>(null);
  const [receivedFile,setReceivedFile]=useState<ManualReceivedFile|null>(null);
  const receivedFileRef=useRef<ManualReceivedFile|null>(null);
  const latestClipboardRequestIdRef=useRef<number|null>(null);
  const latestClipboardProposalIdRef=useRef<number|null>(null);
  const clipboardRequestTimerRef=useRef<number|undefined>(undefined);
  function clearClipboardRequestTimer(){
    window.clearTimeout(clipboardRequestTimerRef.current);
    clipboardRequestTimerRef.current=undefined;
  }
  useEffect(()=>()=>{
    window.clearTimeout(clipboardRequestTimerRef.current);
    clipboardRequestTimerRef.current=undefined;
  },[]);
  const [session, setSession] = useState<{ id: string; controllerToken: string } | null>(null);
  const previousSessionIdRef=useRef<string|null>(null);
  useEffect(()=>{
    const currentSessionId=session?.id??null;
    const previousSessionId=previousSessionIdRef.current;
    if(shouldClearRecoveryOnSessionEnd(previousSessionId,currentSessionId)){
      setManualFileRecoverySummary(null);
      if(typeof window!=="undefined")clearManualFileRecovery(window.sessionStorage,window);
    }
    previousSessionIdRef.current=currentSessionId;
  },[session?.id]);
  useEffect(()=>{setDisplaySwitching(false);setSharedDisplay(null);},[session?.id]);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const presentationRef = useRef<VideoPresentationSummary | undefined>(undefined);
  const presentationAtRef = useRef(0);
  const presentationExpiry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const peerRef = useRef<ControllerPeer | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const resumeAbortControllerRef = useRef<AbortController | null>(null);
  const sessionRef = useRef<{ id: string; controllerToken: string } | null>(null);
  const updateRemoteAudioRecoveryPending = useCallback((pending: boolean, sourceSessionKey?: string) => {
    if (sourceSessionKey !== undefined && sessionRef.current?.id !== sourceSessionKey) return;
    if (sourceSessionKey === undefined && sessionRef.current) return;
    setRemoteAudioRecoveryPending(pending);
  }, []);
  const ignoreUnscopedFileRecoveryRef = useRef(false);
  const updateManualFileRecoverySummary = useCallback((summary: ManualFileRecoverySummary, sourceSessionKey?: string) => {
    const currentSessionKey=sessionRef.current?.id;
    if(sourceSessionKey!==undefined&&sourceSessionKey===currentSessionKey)ignoreUnscopedFileRecoveryRef.current=false;
    setManualFileRecoverySummary(current=>applySessionScopedRecoveryUpdate(current,summary,currentSessionKey,sourceSessionKey,ignoreUnscopedFileRecoveryRef.current));
  }, []);
  function clearManualQualityRequest(expected?:{id:number;mode:QualityMode}){
    if(expected&&manualQualityRequestRef.current!==expected)return false;
    manualQualityRequestIdentityRef.current++;
    manualQualityRequestRef.current=null;
    window.clearTimeout(manualQualityRequestTimerRef.current);
    manualQualityRequestTimerRef.current=undefined;
    setManualQualityRequestPending(null);
    setManualQualityRequestRetryMode(null);
    return true;
  }
  function clearEconomyRequest(expected?:object){
    if(expected&&economyRequestIdentityRef.current!==expected)return false;
    economyRequestIdentityRef.current=null;
    window.clearTimeout(economyRequestTimerRef.current);
    economyRequestTimerRef.current=undefined;
    setEconomyRequestPending(false);
    return true;
  }
  function handleQualityModeChange(mode:QualityMode){
    if(mode==="game"&&!gameInputSupportedRef.current)return;
    clearManualQualityRequest();
    if(mode==="economy")clearEconomyRequest();
    qualityModeRef.current=mode;
    setQualityMode(mode);
    writePreference("remoteassist.qualityMode",mode);
    if(!peerRef.current?.setQualityMode(mode)){
      setQualityNotice("画质未调整，连接可能已断开。");
      return;
    }
    const request={id:++manualQualityRequestIdentityRef.current,mode};
    manualQualityRequestRef.current=request;
    setManualQualityRequestPending(mode);
    setQualityNotice(`正在等待电脑端确认“${qualityModeStatusLabel(mode)}”画质…`);
    manualQualityRequestTimerRef.current=window.setTimeout(()=>{
      if(manualQualityRequestRef.current!==request||manualQualityRequestIdentityRef.current!==request.id)return;
      manualQualityRequestRef.current=null;
      manualQualityRequestTimerRef.current=undefined;
      setManualQualityRequestPending(null);
      setManualQualityRequestRetryMode(mode);
      if(qualityModeRef.current===mode)setQualityNotice(`电脑端暂未确认“${qualityModeStatusLabel(mode)}”画质；请确认对端在线后重试。`);
    },QUALITY_REQUEST_ACK_TIMEOUT_MS);
  }
  function requestQueueEconomy(){
    if(!peerRef.current?.setQualityMode("economy")){
      setQualityNotice("省带宽请求未排入发送队列；连接可能已断开。");
      return;
    }
    clearManualQualityRequest();
    clearEconomyRequest();
    qualityModeRef.current="economy";
    setQualityMode("economy");
    writePreference("remoteassist.qualityMode","economy");
    setEconomyRequestPending(true);
    setQualityNotice("省带宽请求已发送或排队，等待电脑端确认。");
    const request={};
    economyRequestIdentityRef.current=request;
    economyRequestTimerRef.current=window.setTimeout(()=>{
      if(economyRequestIdentityRef.current!==request)return;
      economyRequestIdentityRef.current=null;
      economyRequestTimerRef.current=undefined;
      setEconomyRequestPending(false);
      if(qualityModeRef.current==="economy"&&!manualQualityRequestRef.current)setQualityNotice("暂未收到电脑端省带宽确认；可再次尝试或在画质选项中调整。");
    },QUALITY_REQUEST_ACK_TIMEOUT_MS);
  }
  const gameRelativeFrameRef=useRef<RelativeMouseFrameQueue|null>(null);
  if(!gameRelativeFrameRef.current)gameRelativeFrameRef.current=new RelativeMouseFrameQueue((dx,dy)=>{
    const current=sessionRef.current;
    if(!current||statusRef.current!=="connected"||!gameInputSupportedRef.current)return false;
    return peerRef.current?.sendInput({type:"mouse_relative",sessionToken:current.controllerToken,ts:Date.now(),payload:{dx,dy}})??false;
  });
  useEffect(()=>{
    const queue=gameRelativeFrameRef.current;
    queue?.reset();
    return()=>queue?.reset();
  },[session?.id]);
  useEffect(()=>{if(status!=="connected")gameRelativeFrameRef.current?.reset();},[status]);
  useEffect(()=>{if(qualityMode!=="game"||!gameInputSupported)gameRelativeFrameRef.current?.reset();},[gameInputSupported,qualityMode]);
  const iceServerPreloadRef = useRef<{ abort(): void } | null>(null);
  const connectingRef = useRef(false);
  const readyTimer = useRef<number | undefined>(undefined);
  const generationRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [joinServiceSettingsAvailable, setJoinServiceSettingsAvailable] = useState(false);
  const [connectionDiagnosticsAvailable, setConnectionDiagnosticsAvailable] = useState(false);
  const [deviceReauthenticationAvailable, setDeviceReauthenticationAvailable] = useState(false);
  const [reauthenticationPending, setReauthenticationPending] = useState(false);
  const reauthenticationInFlight = useRef(false);
  const targetName = target ? target.note || target.deviceName : "一次性远程协助";
  const frameReady = isRemoteFrameReady(status, session?.id, frameReadySessionId);
  const controlFailureNotice = error || videoStallFailureNotice(videoStallRecovery) || (status === "connected" && !frameReady ? "连接已建立，但尚未收到远程画面首帧。" : "");
  const displayedConnectionStatus = remoteConnectionLabel(status, frameReady);
  const currentFirstFrameWaitKey = firstFrameWaitAttemptKey(session?.id, generationRef.current, statusEpoch);
  const [expiredFirstFrameWaitKey, setExpiredFirstFrameWaitKey] = useState<string | null>(null);
  useEffect(() => {
    setExpiredFirstFrameWaitKey(null);
    if (status !== "connected" || !currentFirstFrameWaitKey || frameReady) return;
    const attemptKey = currentFirstFrameWaitKey;
    const timer = window.setTimeout(() => setExpiredFirstFrameWaitKey(attemptKey), FIRST_FRAME_WAIT_NOTICE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [status, currentFirstFrameWaitKey, frameReady]);
  const showFirstFrameWaitNotice = shouldShowFirstFrameWaitNotice(
    {
      status,
      sessionId: session?.id,
      frameReady,
      attemptKey: currentFirstFrameWaitKey,
      expiredAttemptKey: expiredFirstFrameWaitKey,
    },
  );
  const currentPeerReadyWaitKey = peerReadyWaitAttemptKey(session?.id, generationRef.current, statusEpoch);
  const [expiredPeerReadyWaitKey, setExpiredPeerReadyWaitKey] = useState<string | null>(null);
  useEffect(() => {
    setExpiredPeerReadyWaitKey(null);
    if (status !== "Waiting for device" || !currentPeerReadyWaitKey) return;
    const attemptKey = currentPeerReadyWaitKey;
    const timer = window.setTimeout(() => setExpiredPeerReadyWaitKey(attemptKey), PEER_READY_WAIT_NOTICE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [status, currentPeerReadyWaitKey]);
  const showPeerReadyWaitNotice = shouldShowPeerReadyWaitNotice({
    status,
    sessionId: session?.id,
    attemptKey: currentPeerReadyWaitKey,
    expiredAttemptKey: expiredPeerReadyWaitKey,
  });
  useEffect(()=>{
    const video=videoRef.current;
    const activeSessionId=session?.id;
    if(!video||!activeSessionId||!frameReady||!documentVisible)return;
    const watcher=watchPostFirstFrameVideoStall(video,state=>{
      if(document.hidden||sessionRef.current?.id!==activeSessionId)return;
      if(state==="recoverable"){
        peerRef.current?.reportVideoPresentationStall();
        updateVideoStallRecovery("frozen");
      }
      else if(state==="clear")markVideoRecoverySucceeded(activeSessionId);
    });
    videoStallWatcherRef.current=watcher;
    return()=>{
      watcher.stop();
      if(videoStallWatcherRef.current===watcher)videoStallWatcherRef.current=null;
    };
  },[documentVisible,frameReady,session?.id]);
  useEffect(()=>{
    const video=videoRef.current;
    const activeSessionId=session?.id;
    if(!video||!activeSessionId||!documentVisible)return;
    const stream=video.srcObject as MediaStream|null;
    const tracks=stream?.getVideoTracks()??[];
    const track=tracks.find(candidate=>candidate.readyState==="live")??tracks[tracks.length-1];
    if(!track)return;
    const watcher=watchRemoteVideoTrackLifecycle(track,state=>{
      handleRemoteVideoTrackLifecycleState(activeSessionId,state,frameReady);
    });
    remoteVideoTrackWatcherRef.current=watcher;
    return()=>{
      watcher.stop();
      if(remoteVideoTrackWatcherRef.current===watcher)remoteVideoTrackWatcherRef.current=null;
    };
  },[documentVisible,frameReady,remoteStreamRevision,session?.id]);

  function clearFirstFrameCallback() {
    const current = firstFrameCallbackRef.current;
    firstFrameCallbackRef.current = null;
    if (current?.handle != null) cancelVideoPresentationCallback(current.video,current.handle);
    current?.stop?.();
  }

  function watchFirstPresentedFrame(videoElement: HTMLVideoElement, stream: MediaStream, sessionId: string) {
    clearFirstFrameCallback();
    const video = videoElement as PresentedFrameVideo;
    const timing = firstFrameTimingRef.current;
    if (!Number.isFinite(timing.startedAt) || timing.elapsedMs != null || timing.fallbackObserved) return;
    const watcher = { video, stream, sessionId, handle: undefined as number | undefined, stop: undefined as (() => void) | undefined };
    firstFrameCallbackRef.current = watcher;
    let callbackSilenceWatch: ReturnType<typeof watchVideoFrameCallbackSilence> | undefined;
    const watchPlaybackFallback = () => {
      callbackSilenceWatch?.stop();
      callbackSilenceWatch = undefined;
      const fallbackWatcher = { video, stream, sessionId, stop: undefined as (() => void) | undefined };
      firstFrameCallbackRef.current = fallbackWatcher;
      fallbackWatcher.stop = watchVideoPlaybackProgress(video, displayedFrames => {
        if (firstFrameCallbackRef.current !== fallbackWatcher) return;
        if (sessionRef.current?.id !== sessionId || videoStreamSessionIdRef.current !== sessionId || video.srcObject !== stream) {
          clearFirstFrameCallback();
          return;
        }
        const next = markFirstFrameFallbackObserved(firstFrameTimingRef.current, {
          sessionId, presentedFrames: displayedFrames, width: video.videoWidth, height: video.videoHeight,
        });
        if (next !== firstFrameTimingRef.current) {
          firstFrameTimingRef.current = next;
          setTelemetry(previous => previous ? { ...previous, firstFrameTimingFallback: true } : previous);
          clearFirstFrameCallback();
        }
      });
    };
    if (typeof video.requestVideoFrameCallback !== "function") {
      watchPlaybackFallback();
      return;
    }
    const onPresentedFrame = (now: number, metadata: { presentedFrames: number }) => {
      if (firstFrameCallbackRef.current !== watcher) return;
      if (sessionRef.current?.id !== sessionId || videoStreamSessionIdRef.current !== sessionId || video.srcObject !== stream) {
        clearFirstFrameCallback();
        return;
      }
      callbackSilenceWatch?.noteCallback();
      const next = markFirstFramePresented(firstFrameTimingRef.current, {
        sessionId, now, presentedFrames: metadata.presentedFrames, width: video.videoWidth, height: video.videoHeight,
      });
      if (next !== firstFrameTimingRef.current) {
        firstFrameTimingRef.current = next;
          setTelemetry(previous => previous ? { ...previous, connectToFirstPresentedFrameMs: next.elapsedMs, firstFrameTimingFallback: false } : previous);
        clearFirstFrameCallback();
        return;
      }
      const nextHandle=requestVideoPresentationCallback(video,onPresentedFrame);
      if(nextHandle===undefined){
        if(firstFrameCallbackRef.current===watcher)watchPlaybackFallback();
        return;
      }
      watcher.handle=nextHandle;
    };
    const initialHandle=requestVideoPresentationCallback(video,onPresentedFrame);
    if(initialHandle===undefined) {
      firstFrameCallbackRef.current=null;
      watchPlaybackFallback();
    }
    else {
      watcher.handle=initialHandle;
      callbackSilenceWatch=watchVideoFrameCallbackSilence(watchPlaybackFallback,{
        now:()=>performance.now(),
        setTimeout:(callback,delayMs)=>window.setTimeout(callback,delayMs),
        clearTimeout:handle=>window.clearTimeout(handle as number),
      });
      watcher.stop=()=>{
        callbackSilenceWatch?.stop();
        callbackSilenceWatch=undefined;
      };
    }
  }

  async function connect() {
    if (connectingRef.current) return;
    resumeAbortControllerRef.current?.abort();
    resumeAbortControllerRef.current = null;
    connectingRef.current = true;
    clearFirstFrameCallback();
    firstFrameTimingRef.current = beginFirstFrameTiming(performance.now());
    videoStreamSessionIdRef.current = null;
    setTelemetry(null);
    clipboardTextSupportedRef.current=false;
    setClipboardTextSupported(false);
    setClipboardResult("");
    clearClipboardRequestTimer();
    latestClipboardRequestIdRef.current=null;
    setClipboardProposal(null);
    latestClipboardProposalIdRef.current=null;
    setClipboardProposalNotice("");
    setFrameReadySessionId(null);
    setRemoteAudioTrack(null);
    setRemoteAudioRecoveryPending(false);
    updateVideoStallRecovery(null);
    setVideoPlaybackRetryPending(false);
    videoPlaybackRetryGateRef.current?.cancel();
    remoteVideoTrackWatcherRef.current?.stop();
    remoteVideoTrackWatcherRef.current=null;
    videoStallWatcherRef.current?.stop();
    videoStallWatcherRef.current=null;
    const generation = ++generationRef.current;
    const connectionOwner = Symbol("control-session");
    activityOwner.current = connectionOwner;
    const forCurrentGeneration = (callback: () => void) =>
      runIfCurrentGeneration(generationRef.current, generation, callback);
    setBusy(true); setError(""); setInputReleaseNotice(false); inputReleaseNoticeSessionRef.current=null; setJoinServiceSettingsAvailable(false); setConnectionDiagnosticsAvailable(false); setDeviceReauthenticationAvailable(false); onActivity(connectionOwner, true);
    recorder.current=createSessionRecorder("control",onRecord);
    if(target)recorder.current.targetName(target.note.trim()||target.deviceName);
    try {
      const webRtcModulePromise = loadWebRtcModule();
      const iceServerPreload = preloadIceConfiguration(signal => signaling.iceConfiguration(latestAuth.current.accessToken, signal));
      iceServerPreloadRef.current = iceServerPreload;
      const joined = joinCode
        ? await signaling.joinCodeSession(latestAuth.current.accessToken, joinCode)
        : target
          ? await signaling.connectDevice(latestAuth.current.accessToken,target.id,controller.id)
          : undefined;
      if (!joined) throw new Error("invalid_connection_target");
      if (!connectingRef.current || generationRef.current !== generation) { await signaling.disconnect(joined.id, joined.controllerToken).catch(() => undefined); return; }
      const { ControllerPeer } = await webRtcModulePromise.catch(async error => {
        await signaling.disconnect(joined.id, joined.controllerToken).catch(() => undefined);
        throw error;
      });
      if (!connectingRef.current || generationRef.current !== generation) { await signaling.disconnect(joined.id, joined.controllerToken).catch(() => undefined); return; }
      sessionRef.current = joined;
      ignoreUnscopedFileRecoveryRef.current = false;
      firstFrameTimingRef.current = bindFirstFrameTiming(firstFrameTimingRef.current, joined.id);
      setSession({ id: joined.id, controllerToken: joined.controllerToken });
      setBusy(false);
      setStatusEpoch(epoch => epoch + 1);
      setStatus("Waiting for device");
      const ws = new WebSocket(signaling.wsURL(joined.id, "controller"));
      wsRef.current = ws;
      let initialIceServerLoad = true;
      const callbacks: ClipboardControllerCallbacks = {
        onQualityControl: sample => forCurrentGeneration(() => {
          setQualityControl(sample.supported);
          if(sample.supported){
            setConfirmedQualityMode(sample.mode);
            const manualRequest=manualQualityRequestRef.current;
            if(sample.automatic===false&&manualRequest?.mode===sample.mode&&qualityModeRef.current===sample.mode){
              clearManualQualityRequest(manualRequest);
            }
            if(sample.mode==="economy"&&sample.automatic!==true&&qualityModeRef.current==="economy"){
              const economyRequest=economyRequestIdentityRef.current;
              if(economyRequest)clearEconomyRequest(economyRequest);
            }
          }
          if (sample.supported) {
            const compatibleMode = sample.mode === "game"
              ? compatibleQualityMode(sample.mode, gameInputSupportedRef.current)
              : sample.mode;
            const displayedMode=qualityModeStatusLabel(compatibleMode,sample.automatic);
            const manualRequest=manualQualityRequestRef.current;
            const waitingForManual=manualRequest&&qualityModeRef.current===manualRequest.mode?` · 仍在等待手动“${qualityModeStatusLabel(manualRequest.mode)}”确认`:"";
            setQualityNotice(`电脑端画质状态：${displayedMode}${sample.applied?" · 参数已应用":" · 编码参数由浏览器管理"}${waitingForManual}`);
          }
        }),
        onInputStatus: sample => forCurrentGeneration(() => {
          if (sample.hostPaused === true) inputNoticeLifetimeRef.current?.report("host_paused");
          else if (sample.hostPaused === false) inputNoticeLifetimeRef.current?.clear();
          else inputNoticeLifetimeRef.current?.report(sample.reason);
        }),
        onDisplaySwitchStatus: switchStatus => forCurrentGeneration(() => setDisplaySwitching(switchStatus==="switching")),
        onSharedDisplay: display => forCurrentGeneration(() => setSharedDisplay(display)),
        onTextSupport: supported => forCurrentGeneration(() => setTextSupported(supported)),
        onGameSupport: supported => forCurrentGeneration(() => {
          gameInputSupportedRef.current = supported;
          setGameInputSupported(supported);
          const compatibleMode = compatibleQualityMode(qualityModeRef.current, supported);
          if (compatibleMode !== qualityModeRef.current) {
            qualityModeRef.current = compatibleMode;
            setQualityMode(compatibleMode);
          }
        }),
        onRemoteStream: stream => forCurrentGeneration(() => {
          if (videoRef.current) {
            if(videoStreamSessionIdRef.current===joined.id)releaseInputs();
            videoStreamSessionIdRef.current = joined.id;
            videoRef.current.srcObject = stream;
            setFrameReadySessionId(null);
            clearTimeout(presentationExpiry.current);
            presentationExpiry.current = undefined;
            presentationRef.current = undefined;
            presentationAtRef.current = 0;
            setTelemetry(previous => {
              if (!previous?.presentation) return previous;
              const { presentation: _stalePresentation, ...current } = previous;
              return current;
            });
            const revision=remoteStreamRevisionRef.current+1;
            remoteStreamRevisionRef.current=revision;
            peerRef.current?.setPresentationStreamRevision(revision);
            setRemoteStreamRevision(revision);
            if(!document.hidden)watchFirstPresentedFrame(videoRef.current, stream, joined.id);
          }
        }),
        onRemoteDisplayStreams: displays => forCurrentGeneration(() => {
          setRemoteDisplayStatus(current => updateSecondaryDisplayStatus(current,displays.length));
          setRemoteDisplayStreams(displays);
        }),
        onRemoteAudioTrack: track => forCurrentGeneration(() => setRemoteAudioTrack(track)),
        onRemoteAudioSource: source => forCurrentGeneration(() => setRemoteAudioSource(source)),
        onRemoteAudioMuted: muted => forCurrentGeneration(() => setRemoteAudioMuted(muted)),
        onConnectionStatus: status => forCurrentGeneration(() => {
          clipboardTextSupportedRef.current=clipboardTextSupportAfterConnection(clipboardTextSupportedRef.current,status);
          setClipboardTextSupported(clipboardTextSupportedRef.current);
          const transferState=manualFileTransferConnectionState(fileTransferSupportedRef.current,status);
          fileTransferSupportedRef.current=transferState.supported;
          setFileTransferSupported(transferState.supported);
          setFileTransferRecovering(transferState.recovering);
          if (status === "connected") resumeAttempted = false;
          if (status !== "connected") {
            clearClipboardRequestTimer();
            setClipboardResult("");
            latestClipboardRequestIdRef.current=null;
            setClipboardProposal(null);
            latestClipboardProposalIdRef.current=null;
            setClipboardProposalNotice("");
            setRemoteAudioSource(null);
          }
          setStatusEpoch(epoch => epoch + 1);
          setStatus(status);
          if (status !== "connected") {
            setFrameReadySessionId(null);
            updateVideoStallRecovery(null);
            cancelPendingPlaybackRetry();
            videoStallWatcherRef.current?.stop();
            videoStallWatcherRef.current=null;
          }
          if (status === "connected") {
            window.clearTimeout(readyTimer.current);
            inputNoticeLifetimeRef.current?.clear();
            setInputReleaseNotice(false);
            inputReleaseNoticeSessionRef.current=null;
            recorder.current?.connected();
          }
          if (status === "recovering") {
            setRelay("Unknown");
            setLatency(null);
            setTelemetry(null);
          }
          if (["failed", "signaling error"].includes(status)) disconnect("Connection lost", generation);
        }),
        onRelayStatus: status => forCurrentGeneration(() => setRelay(status)),
        onLatency: sample => forCurrentGeneration(() => setLatency(sample)),
        onTelemetry: sample => forCurrentGeneration(() => {
          if (!sample) { setTelemetry(null); return; }
          if(!document.hidden&&sample.direction==="receive"&&Number.isSafeInteger(sample.freezeDelta)&&sample.freezeDelta!>0)
            videoStallWatcherRef.current?.reportStall();
          const presentation=performance.now()-presentationAtRef.current<=2_000?presentationRef.current:undefined;
          const timing=firstFrameTimingRef.current;
          const connectToFirstPresentedFrameMs=timing.sessionId===sessionRef.current?.id?timing.elapsedMs:undefined;
          const firstFrameTimingFallback=timing.sessionId===sessionRef.current?.id&&timing.fallbackObserved===true;
          setTelemetry({ ...sample, ...(presentation?{presentation}:{}), ...(connectToFirstPresentedFrameMs==null?{}:{connectToFirstPresentedFrameMs}), ...(firstFrameTimingFallback?{firstFrameTimingFallback:true}:{}) });
          recorder.current?.route(sample.route);
        }),
        onFailure: reason => forCurrentGeneration(() => {
          setError(transportFailure(reason));
          disconnect("Connection lost", generation, false, reason);
        }),
        onClipboardTextSupport: supported => forCurrentGeneration(() => {
          clipboardTextSupportedRef.current=supported;
          setClipboardTextSupported(supported);
          if(!supported){clearClipboardRequestTimer();setClipboardResult("");latestClipboardRequestIdRef.current=null;}
        }),
        onClipboardTextStatus: result => forCurrentGeneration(() => {
          if(result.requester==="host") {
            if(result.decision==="expired"&&latestClipboardProposalIdRef.current===result.requestId) {
              latestClipboardProposalIdRef.current=null;
              setClipboardProposal(null);
              setClipboardProposalNotice("被控电脑发送的文本提案已超过 15 秒，已过期；请对方重新手动发送。");
            }
            return;
          }
          if(result.requester!=="controller"||latestClipboardRequestIdRef.current!==result.requestId)return;
          if(result.decision==="copied"||result.decision==="declined"||result.decision==="superseded"||result.decision==="expired")clearClipboardRequestTimer();
          setClipboardResult(result.decision==="copied"
            ? "被控电脑已确认文本复制到其本机剪贴板。"
            : result.decision==="declined"
              ? "被控电脑拒绝了文本提案，未复制到剪贴板。"
              : result.decision==="copy_failed"
                ? "被控电脑复制失败；请对方检查剪贴板权限后重试。"
                : result.decision==="superseded"
                  ? "该提案已被被控电脑收到的新文本替代。"
                  : result.decision==="expired"
                    ? "被控电脑在 15 秒内未处理文本；提案已过期，请手动重新发送。"
                  : result.delivered
                    ? CLIPBOARD_REQUEST_DELIVERED_WAITING_STATUS
                    : "被控电脑未能接收文本；请确认连接后手动重试。");
        }),
        onClipboardText: (text, requestId) => forCurrentGeneration(() => {
          latestClipboardProposalIdRef.current=requestId;
          setClipboardProposal({ text, requestId });
          setClipboardProposalNotice("");
        }),
        onFileTransferSupport: supported => forCurrentGeneration(() => { fileTransferSupportedRef.current=supported; setFileTransferSupported(supported); }),
        onFileOffer: offer => forCurrentGeneration(() => {
          setFileOffer(offer);
          setFileProgress(previous => [...previous.filter(item => !(item.requestId === offer.requestId && item.requester === offer.requester)), { ...offer, direction: "incoming", status: "offered", transferredBytes: 0 }]);
        }),
        onFileTransferProgress: progress => forCurrentGeneration(() => {
          setFileProgress(previous => [...previous.filter(item => !(item.requestId === progress.requestId && item.requester === progress.requester)), progress].slice(-8));
          if (["declined", "cancelled", "expired", "failed", "completed"].includes(progress.status))
            setFileOffer(current => current?.requestId === progress.requestId && current.requester === progress.requester ? null : current);
        }),
        onFileReceived: file => {
          let retained=false;
          const current=forCurrentGeneration(()=>{
            if(receivedFileRef.current)return;
            receivedFileRef.current=file;
            setReceivedFile(file);
            retained=true;
          });
          return current&&retained;
        },
        onFileResendRequest: offer => forCurrentGeneration(() => setFileResendRequest(offer)),
      };
      const peer = new ControllerPeer(joined.id, joined.controllerToken, ws, [], callbacks,{qualityMode,loadIceServers:()=>{
        const forceRefresh=!initialIceServerLoad;
        initialIceServerLoad=false;
        return loadIceServersWithinNegotiationWindow(iceServerPreload,NEGOTIATION_TIMEOUT_MS,forceRefresh);
      }});
      peer.setPresentationVisible(!document.hidden && document.hasFocus());
      peerRef.current = peer;
      let activeSocket: WebSocket | null = null;
      let socketGeneration = 0;
      let resumeAttempted = false;
      let resumeDeadline = 0;
      const rejectAuthentication = () => {
        const closeCode = 1008;
        setError(connectionCloseNotice(closeCode, Boolean(joinCode)));
        setDeviceReauthenticationAvailable(canOfferDeviceReauthentication({ closeCode, oneTimeCodeSession: Boolean(joinCode) }));
        disconnect("Connection lost", generation);
      };
      const serviceClosed = () => {
        const closeCode = 1001;
        setError(connectionCloseNotice(closeCode, Boolean(joinCode)));
        setJoinServiceSettingsAvailable(shouldSuggestServiceSettingsAfterClose({ closeCode }));
        disconnect("Service unavailable", generation);
      };
      const attachSocket = (socket: WebSocket, resuming: boolean) => {
        const owner = ++socketGeneration;
        let resumeHandshakePending = resuming;
        let resumeReadyHandled = false;
        activeSocket = socket;
        wsRef.current = socket;
        const ownsSocket = () => activeSocket === socket && socketGeneration === owner;
        const startResume = () => {
          if (!ownsSocket() || resumeHandshakePending || resumeAttempted) return;
          if (!peer.suspendSignaling()) { disconnect("Connection lost", generation); return; }
          resumeAttempted = true;
          const resumeAbortController = new AbortController();
          resumeAbortControllerRef.current = resumeAbortController;
          resumeDeadline = Date.now() + DIRECT_HOST_SIGNALING_RECOVERY_MS;
          setError("连接暂时中断，正在尝试恢复…");
          window.setTimeout(() => forCurrentGeneration(() => {
            if (!ownsSocket()) return;
            void retrySignalingResume(resumeDeadline, timeoutMs => {
              const replacement = new WebSocket(signaling.wsURL(joined.id, "controller"));
              return waitForDirectHostResume(replacement, joined.id, joined.controllerToken, timeoutMs, peerConnected => {
                if (Date.now() >= resumeDeadline || !peer.replaceSignalingSocket(replacement)) return false;
                peer.setPeerSignalingAvailable(peerConnected);
                // The resume helper already consumed and validated this socket's
                // resumed ready frame, so bind it as an established socket.
                attachSocket(replacement, false);
                try {
                  peer.resumeSignaling();
                  setError("");
                  replacement.send(JSON.stringify({ type: "ping", sessionId: joined.id, sessionToken: joined.controllerToken, ts: Date.now() }));
                } catch {
                  disconnect("Connection failed", generation);
                  return false;
                }
                return true;
              }, resumeAbortController.signal);
            }, 100, 1_000, () => ownsSocket() && generationRef.current === generation, resumeAbortController.signal).catch(error => forCurrentGeneration(() => {
              if (error instanceof Error && error.message === "direct_host_resume_rejected") {
                rejectAuthentication();
                return;
              }
              if (error instanceof Error && error.message === "direct_host_resume_service_unavailable") {
                serviceClosed();
                return;
              }
              setJoinServiceSettingsAvailable(shouldSuggestServiceSettingsAfterResumeFailure(error));
              setError(connectionResumeFailureNotice(Boolean(joinCode)));
              disconnect("Connection lost", generation);
            }));
          }), 100);
        };
        socket.onopen = () => forCurrentGeneration(() => {
          if (!ownsSocket()) return;
          try { socket.send(JSON.stringify({ type: resumeHandshakePending ? "resume" : "authenticate", token: joined.controllerToken })); }
          catch { if (resumeHandshakePending) disconnect("Connection failed", generation); else startResume(); }
        });
        socket.onmessage = ev => forCurrentGeneration(() => {
          if (!ownsSocket()) return;
          let parsed: unknown;
          try { parsed = JSON.parse(ev.data); } catch { disconnect("Invalid signaling message", generation); return; }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !("type" in parsed) || typeof parsed.type !== "string") {
            disconnect("Invalid signaling message", generation);
            return;
          }
          const msg = parsed as SignalMessage;
          if (msg.sessionId !== joined.id) return;
          if (msg.type === "ready") {
            peer.setPeerSignalingAvailable(msg.peerConnected === true);
            if (resumeHandshakePending) {
              if (resumeReadyHandled) return;
              resumeReadyHandled = true;
              if (msg.resumed !== true || !peer.replaceSignalingSocket(socket)) { disconnect("Connection lost", generation); return; }
              resumeHandshakePending = false;
              peer.resumeSignaling();
              setError("");
            }
            try { socket.send(JSON.stringify({ type: "ping", sessionId: joined.id, sessionToken: joined.controllerToken, ts: Date.now() })); }
            catch { if (resumeHandshakePending) disconnect("Connection failed", generation); else startResume(); }
            return;
          }
          if (msg.type === "disconnect" || msg.type === "rejected" || msg.type === "expired") {
            setError(controlSessionEndNotice(msg.type, Boolean(joinCode)));
            disconnect(msg.type === "expired" ? "Session expired" : msg.type === "rejected" ? "Rejected" : "Session ended", generation);
            return;
          }
          void peer.handleSignal(msg);
        });
        socket.onclose = event => forCurrentGeneration(() => {
          if (!ownsSocket()) return;
          if (event.code === 1008) { rejectAuthentication(); return; }
          if (event.code === 1001) { serviceClosed(); return; }
          if (resumeHandshakePending) { disconnect("Connection lost", generation); return; }
          setError(connectionCloseNotice(event.code, Boolean(joinCode)));
          startResume();
        });
        socket.onerror = () => forCurrentGeneration(() => {
          if (!ownsSocket()) return;
          if (resumeHandshakePending) disconnect("Connection failed", generation);
          else startResume();
        });
      };
      attachSocket(ws, false);
      readyTimer.current=window.setTimeout(()=>forCurrentGeneration(()=>{
        setJoinServiceSettingsAvailable(Boolean(joinCode));
        setError(joinCode?"本次操控码已使用但未能建立连接。请让对方重新生成操控码，再返回输入新码。":"设备暂未就绪。请确认电脑客户端已升级、保持登录且没有暂停远程访问。");
        disconnect("failed", generation, false, "negotiation_timeout");
      }),55_000);
    } catch (err) {
      forCurrentGeneration(() => {
        const httpStatus = err instanceof SignalingHttpError ? err.status : undefined;
        const invalidOneTimeCode = Boolean(joinCode) && httpStatus === 404;
        setJoinServiceSettingsAvailable(!sessionRef.current && (invalidOneTimeCode || authErrorSuggestsServiceSettings("signin", err)));
        const reauthenticationAvailable = joinCode
          ? canOfferOneTimeCodeReauthentication({ httpStatus })
          : canOfferDeviceReauthentication({ httpStatus, oneTimeCodeSession: false });
        setDeviceReauthenticationAvailable(reauthenticationAvailable);
        setError(invalidOneTimeCode?"操控码无效、已过期或已经使用，也可能是两端服务地址不一致。请检查服务地址；若无误，请让对方重新生成操控码。":reauthenticationAvailable&&joinCode?"登录状态已失效。重新登录后，请让对方生成新操控码；旧码不会自动重试。":reauthenticationAvailable?"同账号设备连接请求未通过认证，可退出并重新登录后再试。":friendlyError(err));
        disconnect("failed", generation);
      });
    }
  }

  function sendPointer(type: "mouse_move" | "mouse_down" | "mouse_up", ev: React.PointerEvent<HTMLVideoElement>) {
    if (!session || !videoRef.current) return;
    if (!canSendControllerInput()) {
      if (type === "mouse_up") releaseInputs();
      return;
    }
    const input = inputFromPointer(type, session.controllerToken, videoRef.current, ev);
    if (input) {
      ev.preventDefault();
      if (type === "mouse_down") { ev.currentTarget.focus(); ev.currentTarget.setPointerCapture(ev.pointerId); }
      gameRelativeFrameRef.current?.flush();
      peerRef.current?.sendInput(input);
    } else if (type === "mouse_up") {
      releaseInputs();
    }
    if (type === "mouse_up" && ev.currentTarget.hasPointerCapture(ev.pointerId)) ev.currentTarget.releasePointerCapture(ev.pointerId);
  }

  function releaseInputs() {
    gameRelativeFrameRef.current?.flush();
    wheelDeltaAccumulatorRef.current?.reset();
    const current = sessionRef.current;
    if (current) peerRef.current?.sendInput({ type: "release_all", sessionToken: current.controllerToken, ts: Date.now() });
  }

  function manualExitRecoveryNotice(failureNotice: string) {
    return [failureNotice, sessionRef.current || inputReleaseNotice ? INPUT_RELEASED_AFTER_DISCONNECT_NOTICE : ""]
      .filter(Boolean)
      .join(" ");
  }

  function dismissInputReleaseNotice() {
    const expectedGeneration = generationRef.current;
    if (inputReleaseNoticeDismissedGenerationRef.current === expectedGeneration) return;
    inputReleaseNoticeDismissedGenerationRef.current = expectedGeneration;
    setInputReleaseNotice(false);
    if (typeof window === "undefined") return;
    window.setTimeout(() => {
      const action = manualRecoveryActionRef.current;
      if (generationRef.current !== expectedGeneration || sessionRef.current || !action?.isConnected) return;
      action.focus({ preventScroll: true });
    }, 0);
  }

  function canSendControllerInput(): boolean {
    return Boolean(sessionRef.current) && statusRef.current === "connected" && !document.hidden && document.hasFocus();
  }

  function sendMobile(action: MobileAction): boolean {
    const current=sessionRef.current;
    if(!current || !canSendControllerInput()){gameRelativeFrameRef.current?.reset();return false;}
    gameRelativeFrameRef.current?.flush();
    return peerRef.current?.sendInput({...action,sessionToken:current.controllerToken,ts:Date.now()}) ?? false;
  }
  function sendClipboardText(text: string): number | undefined {
    const current=sessionRef.current;
    const peer=peerRef.current;
    if(!current||!peer||statusRef.current!=="connected"||!clipboardTextSupportedRef.current)return undefined;
    const requestId=peer.sendClipboardText(text);
    if(requestId===undefined){
      setClipboardResult("文本未能发送，请确认对端支持且连接正常后重试。");
      return undefined;
    }
    clearClipboardRequestTimer();
    latestClipboardRequestIdRef.current=requestId??null;
    setClipboardResult(CLIPBOARD_REQUEST_WAITING_STATUS);
    clipboardRequestTimerRef.current=window.setTimeout(()=>{
      if(latestClipboardRequestIdRef.current!==requestId)return;
      clipboardRequestTimerRef.current=undefined;
      latestClipboardRequestIdRef.current=null;
      peer.cancelClipboardTextRequest(requestId);
      setClipboardResult(CLIPBOARD_REQUEST_TIMEOUT_STATUS);
    },CLIPBOARD_TEXT_REQUEST_TIMEOUT_MS);
    return requestId;
  }
  function respondClipboardProposal(requestId: number, decision: ClipboardTextDecision): boolean {
    const peer = peerRef.current as (ControllerPeer & {
      respondToClipboardText: (id: number, value: ClipboardTextDecision) => boolean;
      cancelClipboardTextRequest?: (id: number) => unknown;
    }) | null;
    return peer?.respondToClipboardText(requestId, decision) ?? false;
  }
  function clearClipboardProposal() {
    latestClipboardProposalIdRef.current=null;
    setClipboardProposal(null);
    setClipboardProposalNotice("");
  }
  function sendManualFile(file: File) {
    if (!sessionRef.current || statusRef.current !== "connected" || !fileTransferSupported) return undefined;
    return peerRef.current?.sendFile(file);
  }
  function acceptManualFile(requestId: number) { return peerRef.current?.acceptFileTransfer(requestId) ?? false; }
  function declineManualFile(requestId: number) { return peerRef.current?.declineFileTransfer(requestId) ?? false; }
  function cancelManualFile(requestId: number, requester: ManualFileRole) { return peerRef.current?.cancelFileTransfer(requestId, requester) ?? false; }
  function requestManualFileResend(offer: ManualFileOffer) { return peerRef.current?.requestFileResend(offer) ?? false; }
  function clearManualFileResendRequest() { setFileResendRequest(null); }
  function clearReceivedManualFile(requestId: number) {
    if (receivedFileRef.current?.requestId !== requestId) return;
    receivedFileRef.current=null;
    setReceivedFile(null);
  }
  function sendGameMouse(action:{type:"mouse_relative"|"mouse_down"|"mouse_up";payload:Record<string,unknown>}):boolean {
    const current=sessionRef.current;
    if(!current||!canSendControllerInput()||!gameInputSupported){gameRelativeFrameRef.current?.reset();return false;}
    if(action.type==="mouse_relative")return gameRelativeFrameRef.current?.push(Number(action.payload.dx),Number(action.payload.dy))??false;
    const flushed=gameRelativeFrameRef.current?.flush()??true;
    const sent=peerRef.current?.sendInput({...action,sessionToken:current.controllerToken,ts:Date.now()})??false;
    return flushed&&sent;
  }
  function sendKey(type: "key_down" | "key_up", ev: React.KeyboardEvent<HTMLVideoElement>) {
    if (!sessionRef.current) return;
    if (!canSendControllerInput()) return;
    ev.preventDefault();
    gameRelativeFrameRef.current?.flush();
    peerRef.current?.sendInput(keyInput(type, sessionRef.current.controllerToken, ev));
  }

  function sendWheel(ev: WheelEvent) {
    const current=sessionRef.current;
    if (!current || !canSendControllerInput()) return;
    ev.preventDefault();
    gameRelativeFrameRef.current?.flush();
    const input=wheelDeltaAccumulatorRef.current?.sample(current.controllerToken,ev);
    if(input)peerRef.current?.sendInput(input);
  }

  async function retryStalledVideoPlayback() {
    const current=sessionRef.current;
    const video=videoRef.current;
    const gate=videoPlaybackRetryGateRef.current;
    if(status!=="connected"||!current||!video||!gate)return;
    if(!video.srcObject){
      setError("当前没有可重试的远程视频流，请结束连接后从设备列表手动重新连接。");
      return;
    }
    releaseInputs();
    const attempt=gate.begin();
    if(attempt===undefined)return;
    setVideoPlaybackRetryPending(true);
    window.clearTimeout(videoPlaybackRetryFrameTimerRef.current);
    videoPlaybackRetryFrameTimerRef.current=window.setTimeout(()=>{
      videoPlaybackRetryFrameTimerRef.current=undefined;
      if(sessionRef.current?.id!==current.id||!gate.complete(attempt))return;
      setVideoPlaybackRetryPending(false);
      updateVideoStallRecovery("retry-timeout");
    },VIDEO_PLAYBACK_RETRY_FRAME_TIMEOUT_MS);
    try {
      await restartVideoPlayback(video);
      if(sessionRef.current?.id===current.id&&gate.isCurrentAttempt(attempt))peerRef.current?.requestVideoRecoveryKeyFrame();
    } catch {
      if(!gate.complete(attempt))return;
      window.clearTimeout(videoPlaybackRetryFrameTimerRef.current);
      videoPlaybackRetryFrameTimerRef.current=undefined;
      if(sessionRef.current?.id===current.id)updateVideoStallRecovery("playback-failed");
    } finally {
      if(sessionRef.current?.id===current.id&&!gate.pending)setVideoPlaybackRetryPending(false);
    }
  }

  function disconnect(reason = "Disconnected", expectedGeneration = generationRef.current, inputAlreadyReleased = false, transportFailureReason?: string) {
    if (generationRef.current !== expectedGeneration) return;
    ignoreUnscopedFileRecoveryRef.current = true;
    resumeAbortControllerRef.current?.abort();
    resumeAbortControllerRef.current = null;
    iceServerPreloadRef.current?.abort();
    iceServerPreloadRef.current = null;
    inputNoticeLifetimeRef.current?.clear();
    window.clearTimeout(videoPlaybackRetryFrameTimerRef.current);
    videoPlaybackRetryFrameTimerRef.current=undefined;
    generationRef.current++;
    setRemoteDisplayStatus("idle");
    setRemoteDisplayStreams([]);
    clearManualQualityRequest();
    clearEconomyRequest();
    connectingRef.current = false;
    setConnectionDiagnosticsAvailable(shouldOfferConnectionDiagnostics(transportFailureReason ?? ""));
    const current = sessionRef.current;
    if (current && !inputAlreadyReleased) {
      try { releaseInputs(); } catch { /* Continue teardown if the peer can no longer send input. */ }
    }
    if (current && shouldAnnounceInputReleaseNotice(current.id,inputReleaseNoticeSessionRef.current,reason)) {
      inputReleaseNoticeSessionRef.current=current.id;
      setInputReleaseNotice(true);
    }
    gameRelativeFrameRef.current?.reset();
    const ws = wsRef.current;
    if (current && ws?.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: "disconnect", sessionId: current.id, sessionToken: current.controllerToken, ts: Date.now() })); } catch { /* The HTTP disconnect remains the fallback. */ }
    }
    if (current) {
      try { void signaling.disconnect(current.id, current.controllerToken).catch(() => undefined); } catch { /* Local teardown must still complete. */ }
    }
    setFrameReadySessionId(null);
    setRemoteAudioTrack(null);
    setRemoteAudioRecoveryPending(false);
    setRemoteAudioSource(null);
    setRemoteAudioMuted(false);
    updateVideoStallRecovery(null);
    setVideoPlaybackRetryPending(false);
    videoPlaybackRetryGateRef.current?.cancel();
    videoStallWatcherRef.current?.stop();
    videoStallWatcherRef.current=null;
    recorder.current?.finish(reason);recorder.current=null;
    clearClipboardRequestTimer();
    latestClipboardRequestIdRef.current=null;
    window.clearTimeout(readyTimer.current); readyTimer.current=undefined;
    clearFirstFrameCallback();
    sessionRef.current = null;
    videoStreamSessionIdRef.current = null;
    wsRef.current = null;
    if (ws) { ws.onclose = null; ws.onmessage = null; ws.onerror = null; }
    peerRef.current?.close();
    peerRef.current = null;
    ws?.close();
    if (videoRef.current) videoRef.current.srcObject = null;
    setLatency(null);
    setTelemetry(null);setTextSupported(false);clipboardTextSupportedRef.current=false;setClipboardTextSupported(false);setClipboardResult("");setClipboardProposal(null);latestClipboardProposalIdRef.current=null;setClipboardProposalNotice("");setQualityControl(false);setConfirmedQualityMode("auto");setQualityNotice("");
    fileTransferSupportedRef.current=false;setFileTransferSupported(false);setFileTransferRecovering(false);setFileOffer(null);setFileProgress([]);setFileResendRequest(null);
    gameInputSupportedRef.current=false;setGameInputSupported(false);
    setInputNotice("");
    setRelay("Unknown");
    if(reason!=="Closed") { setStatusEpoch(epoch => epoch + 1);setStatus(reason); }
    setSession(null);
    const owner = activityOwner.current;
    activityOwner.current = null;
    setBusy(false);
    if (owner) onActivity(owner, false);
    onExitFullscreen();
  }

  async function reauthenticateAfterRejection() {
    if (!deviceReauthenticationAvailable || !onReauthenticate || reauthenticationInFlight.current) return;
    reauthenticationInFlight.current = true;
    setReauthenticationPending(true);
    const opened = await onReauthenticate().catch(() => false);
    if (!opened) {
      reauthenticationInFlight.current = false;
      setReauthenticationPending(false);
      setError("无法安全清除本机登录凭据，尚未重新登录。请检查本机凭据存储后重试。");
    }
  }

  useEffect(() => { const timer=setTimeout(()=>void connect(),0); return()=>{clearTimeout(timer);disconnect("Closed");}; }, []);

  useEffect(() => {
    const video = videoRef.current as (HTMLVideoElement & {
      requestVideoFrameCallback?: (callback: (now: number, metadata: { presentedFrames: number }) => void) => number;
      cancelVideoFrameCallback?: (handle: number) => void;
    }) | null;
    if (!video || !video.srcObject || !documentVisible) return;
    const presentation = new VideoPresentationWindow();
    const observedStreamRevision=remoteStreamRevisionRef.current;
    const observedStream=video.srcObject;
    let stopped = false;
    let callbackHandle: number | undefined;
    let stopPlaybackFallback: (() => void) | undefined;
    let callbackSilenceWatch: ReturnType<typeof watchVideoFrameCallbackSilence> | undefined;
    const publishPresentationSummary = (summary: ReturnType<VideoPresentationWindow["add"]>, at: number) => {
      if (!summary) return;
      presentationRef.current = summary;
      presentationAtRef.current = at;
      peerRef.current?.observePresentation(summary);
      setTelemetry(previous => previous ? { ...previous, presentation: summary } : previous);
      clearTimeout(presentationExpiry.current);
      presentationExpiry.current = setTimeout(() => {
        if (presentationRef.current !== summary) return;
        presentationRef.current = undefined;
        setTelemetry(previous => {
          if (!previous?.presentation) return previous;
          const { presentation: _expired, ...current } = previous;
          return current;
        });
      }, 2_000);
    };
    const usePlaybackFallback = () => {
      if (stopped || stopPlaybackFallback) return;
      callbackSilenceWatch?.stop();
      callbackSilenceWatch = undefined;
      stopPlaybackFallback = watchVideoPlaybackProgress(video, displayedFrames => {
        if (stopped || !isCurrentVideoPresentation(observedStreamRevision, remoteStreamRevisionRef.current, observedStream, video.srcObject)) return;
        if (!peerRef.current?.observePlaybackFrameCount(displayedFrames, observedStreamRevision)) return;
        videoStallWatcherRef.current?.reportProgress();
        const now = performance.now();
        publishPresentationSummary(presentation.add(now, displayedFrames), now);
        const currentSessionId = session?.id;
        if (currentSessionId && sessionRef.current?.id === currentSessionId) {
          setFrameReadySessionId(currentSessionId);
          markVideoRecoverySucceeded(currentSessionId);
        }
      });
    };
    const onFrame = (now: number, metadata: { presentedFrames: number }) => {
      if (stopped||!isCurrentVideoPresentation(observedStreamRevision,remoteStreamRevisionRef.current,observedStream,video.srcObject)) return;
      if(stopPlaybackFallback){stopPlaybackFallback();stopPlaybackFallback=undefined;}
      callbackSilenceWatch?.noteCallback();
      const currentFrameReady=peerRef.current?.observePresentedVideoFrame(metadata.presentedFrames,observedStreamRevision)===true;
      const resumedSessionId=session?.id;
      if(resumedSessionId&&sessionRef.current?.id===resumedSessionId){
        if(currentFrameReady)setFrameReadySessionId(resumedSessionId);
        if(currentFrameReady)markVideoRecoverySucceeded(resumedSessionId);
      }
      publishPresentationSummary(presentation.add(now, metadata.presentedFrames), now);
      const nextHandle=requestVideoPresentationCallback(video,onFrame);
      if(nextHandle===undefined){usePlaybackFallback();return;}
      callbackHandle=nextHandle;
    };
    const initialHandle=requestVideoPresentationCallback(video,onFrame);
    if(initialHandle===undefined)usePlaybackFallback();
    else{
      callbackHandle=initialHandle;
      callbackSilenceWatch=watchVideoFrameCallbackSilence(usePlaybackFallback,{
        now:()=>performance.now(),
        setTimeout:(callback,delayMs)=>window.setTimeout(callback,delayMs),
        clearTimeout:handle=>window.clearTimeout(handle as number),
      });
    }
    return () => {
      stopped = true;
      stopPlaybackFallback?.();
      callbackSilenceWatch?.stop();
      if (callbackHandle != null) cancelVideoPresentationCallback(video,callbackHandle);
      clearTimeout(presentationExpiry.current);
      presentationExpiry.current = undefined;
      presentation.reset();
      presentationRef.current = undefined;
      presentationAtRef.current = 0;
    };
  }, [documentVisible, session?.id, remoteStreamRevision]);

  useEffect(() => {
    const applyPresentationVisibility = (visible:boolean) => {
      setDocumentVisible(visible);
      peerRef.current?.setPresentationVisible(visible);
      if(!visible){
        releaseInputs();
        clearFirstFrameCallback();
        window.clearTimeout(videoPlaybackRetryFrameTimerRef.current);
        videoPlaybackRetryFrameTimerRef.current=undefined;
        updateVideoStallRecovery(null);
        cancelPendingPlaybackRetry();
      }else{
        const video=videoRef.current;
        const activeSession=sessionRef.current;
        const stream=video?.srcObject;
        const timing=firstFrameTimingRef.current;
        if(activeSession)setFrameReadySessionId(null);
        if(video&&stream&&activeSession&&timing.sessionId===activeSession.id&&timing.elapsedMs===undefined&&!timing.fallbackObserved)
          watchFirstPresentedFrame(video,stream as MediaStream,activeSession.id);
      }
    };
    const onVisibility = () => applyPresentationVisibility(!document.hidden && document.hasFocus());
    const onWindowBlur = () => applyPresentationVisibility(false);
    const onWindowFocus = () => applyPresentationVisibility(!document.hidden && document.hasFocus());
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("focus", onWindowFocus);
    window.addEventListener("pagehide", onWindowBlur);
    window.addEventListener("pageshow", onWindowFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => { window.removeEventListener("blur", onWindowBlur); window.removeEventListener("focus", onWindowFocus); window.removeEventListener("pagehide", onWindowBlur); window.removeEventListener("pageshow", onWindowFocus); document.removeEventListener("visibilitychange", onVisibility); };
  }, []);

  return (
    <section className="panel control-panel" id="control-panel" aria-label="远程桌面连接" aria-busy={busy}>
      <div className="panel-heading"><button className="secondary-action" onClick={()=>{const notice=busy?(joinCode?"连接尝试已取消；旧操控码不会自动重用，请手动输入新码。":"连接尝试已取消；不会自动重试，请确认设备后手动重新连接。"):manualExitRecoveryNotice(controlFailureNotice);disconnect("Stopped by controller",generationRef.current);onBack(notice);}}>{busy?"取消连接并返回":joinCode?"返回远程协助":"返回我的设备"}</button><h2>{targetName}</h2><span className={`presence ${status==="connected"?"online":"offline"}`} role="status"><i />{displayedConnectionStatus}</span></div>
      {session && remoteAudioTrack && remoteAudioSource !== null && <RemoteVoicePlayback track={remoteAudioTrack} source={remoteAudioSource} sessionKey={session.id} mutedByRemote={remoteAudioMuted} onRecoveryStateChange={updateRemoteAudioRecoveryPending}/>}
      {error&&<StatusMessage error>{error}</StatusMessage>}
      {inputNotice&&<StatusMessage>{inputNotice}</StatusMessage>}
      <RecoveryCenter
        firstFrameWaiting={showFirstFrameWaitNotice}
        videoRecovery={videoStallRecovery}
        videoRetryPending={videoPlaybackRetryPending}
        fileRecovery={manualFileRecoverySummary}
        connectionEnded={inputReleaseNotice}
        audioRecoveryPending={remoteAudioRecoveryPending}
        onRetryVideo={()=>void retryStalledVideoPlayback()}
        onClearVideo={()=>{cancelPendingPlaybackRetry();updateVideoStallRecovery(null);}}
        onClearFile={()=>{setManualFileRecoverySummary(null);if(typeof window!=="undefined")clearManualFileRecovery(window.sessionStorage,window);}}
        onClearConnectionEndNotice={dismissInputReleaseNotice}
      />
      {session && (status === "connected" || status === "recovering") && ClipboardTextPanel && <ClipboardTextPanel mode="controller" sessionKey={session.id} supported={clipboardTextSupported && status === "connected"} recovering={status === "recovering"} recipientLabel="被控电脑" fieldLabel="发送给被控电脑的文本" onSend={sendClipboardText} result={clipboardResult} proposal={clipboardProposal} senderLabel="被控电脑" proposalNotice={clipboardProposalNotice} onDecision={respondClipboardProposal} onDismiss={clearClipboardProposal}/>}
      <ManualFileTransfer supported={fileTransferSupported && status === "connected"} recovering={fileTransferRecovering} canAccept={!receivedFile} sessionKey={session?.id} recipientLabel="被控电脑" onSend={sendManualFile} onAccept={acceptManualFile} onDecline={declineManualFile} onCancel={cancelManualFile} onRequestResend={requestManualFileResend} resendRequest={fileResendRequest} onClearResendRequest={clearManualFileResendRequest} offer={fileOffer} progress={fileProgress} received={receivedFile} onClearReceived={clearReceivedManualFile} onRecoveryStateChange={updateManualFileRecoverySummary}/>
      {qualityNotice&&<div className="field-hint" role="status"><span>{qualityNotice}</span>{manualQualityRequestRetryMode&&status==="connected"&&<button type="button" className="secondary-action" onClick={()=>handleQualityModeChange(manualQualityRequestRetryMode)}>再次请求</button>}</div>}
      {!session&&(joinCode
        ? <div className="hero-actions"><button ref={manualRecoveryActionRef} type="button" className="primary-action" onClick={()=>{if(busy){disconnect("Stopped by controller",generationRef.current,true);onBack("连接尝试已取消；旧操控码不会自动重用，请手动输入新码。");}else onBack();}}>{busy?"取消连接并返回":"返回输入新操控码"}</button>{joinServiceSettingsAvailable&&onOpenServiceSettings&&<button type="button" className="secondary-action" onClick={onOpenServiceSettings}>检查服务地址</button>}{deviceReauthenticationAvailable&&onReauthenticate&&<button type="button" className="secondary-action" disabled={reauthenticationPending} onClick={()=>void reauthenticateAfterRejection()}>{reauthenticationPending?"正在退出登录…":"退出并重新登录"}</button>}</div>
        : joinServiceSettingsAvailable || (deviceReauthenticationAvailable&&onReauthenticate)
          ? <div className="hero-actions"><button ref={manualRecoveryActionRef} type="button" disabled={busy} aria-busy={busy} className="primary-action" onClick={()=>void connect()}>{busy?"正在连接…":"重新连接"}</button>{joinServiceSettingsAvailable&&<button type="button" className="secondary-action" onClick={onOpenServiceSettings}>检查服务地址</button>}{deviceReauthenticationAvailable&&onReauthenticate&&<button type="button" className="secondary-action" disabled={reauthenticationPending} onClick={()=>void reauthenticateAfterRejection()}>{reauthenticationPending?"正在退出登录…":"退出并重新登录"}</button>}</div>
          : <button ref={manualRecoveryActionRef} type="button" disabled={busy} aria-busy={busy} className="primary-action" onClick={()=>void connect()}>{busy?"正在连接…":"重新连接"}</button>)}
      {!session&&!busy&&connectionDiagnosticsAvailable&&onOpenConnectionDiagnostics&&<div className="hero-actions"><button type="button" className="secondary-action" onClick={()=>{setInputReleaseNotice(false);onOpenConnectionDiagnostics(telemetry,displayedConnectionStatus,frameReady,controlFailureNotice);}}>打开连接诊断</button></div>}
      {busy&&<p {...recoveryOperationLiveRegion("pending")}>正在连接设备；重复激活不会创建第二个连接。</p>}
      {showPeerReadyWaitNotice&&<p className="field-hint" role="status" aria-live="polite">{joinCode
        ? "仍在等待对方电脑响应。请让对方保持远程协助页面打开；如果返回后再次连接，请让对方生成新操控码。"
        : "仍在等待这台电脑就绪。请确认目标电脑在线、RemoteAssist 客户端正在运行且已登录；可返回设备列表后手动重试。"}</p>}
      {showFirstFrameWaitNotice&&!videoStallRecovery&&<div className="notice-banner" role="status" aria-live="polite"><span>{videoPlaybackRetryPending?"正在按你的请求恢复播放；等待远程首个新画面。":<>连接已建立，画面仍在等待。请检查对端是否允许共享屏幕。打开诊断会结束本次连接{joinCode?"，操控码已使用且不能重复使用；如需继续，请让对方生成新码。":"；诊断后可从设备列表重新连接。"}</>}</span><button type="button" className="secondary-action" disabled={videoPlaybackRetryPending} onClick={()=>void retryStalledVideoPlayback()}>{videoPlaybackRetryPending?"等待首帧…":"手动重试播放"}</button>{onOpenConnectionDiagnostics&&<button type="button" className="secondary-action" onClick={()=>{setInputReleaseNotice(false);onOpenConnectionDiagnostics(telemetry,displayedConnectionStatus,frameReady,controlFailureNotice);}}>结束连接并打开诊断</button>}</div>}
        <RemoteScreen qualityMode={qualityMode} sharedDisplay={sharedDisplay} displaySwitching={displaySwitching} gameInputSupported={gameInputSupported} onGameMouse={sendGameMouse} onQualityModeChange={qualityControl?handleQualityModeChange:undefined} telemetry={telemetry} latency={latency} onMobileAction={sendMobile} textSupported={textSupported} videoRef={videoRef} connected={status==="connected"} sessionKey={session?`${session.id}:${remoteStreamRevision}`:undefined} onRetryPlayback={()=>{peerRef.current?.requestVideoRecoveryKeyFrame();}} onFrameReady={frameSessionKey=>{const currentSessionId=sessionRef.current?.id;if(currentSessionId&&frameSessionKey===`${currentSessionId}:${remoteStreamRevisionRef.current}`&&peerRef.current?.observeFirstFramePresented())setFrameReadySessionId(currentSessionId);}} autoFullscreen deviceName={targetName} status={displayedConnectionStatus} onPointer={sendPointer} onKey={sendKey} onWheel={sendWheel} onRelease={releaseInputs} onExitFullscreen={onExitFullscreen} onDisconnect={()=>{const notice=manualExitRecoveryNotice(controlFailureNotice);disconnect("Stopped by controller", generationRef.current, true);onBack(notice);}} />
        {(remoteDisplayStreams.length>0||remoteDisplayStatus==="ended")&&<RemoteDisplayWall displayEnded={remoteDisplayStatus==="ended"} displays={remoteDisplayStreams.map(display=>({slotId:display.slotId,stream:display.stream,displayDimensions:display.displayDimensions,hostMaxFramerate:display.hostMaxFramerate,hostMaxBitrateKbps:display.hostMaxBitrateKbps}))} onRequestKeyFrame={slotId=>peerRef.current?.requestSharedDisplayKeyFrame(slotId)??false} onReportPresentationRate={(slotId,streamId,fps,visible,droppedFramePercent)=>peerRef.current?.reportSharedDisplayPresentation(slotId,streamId,fps,visible,droppedFramePercent)} onResetPresentationRate={(slotId,streamId)=>peerRef.current?.clearSharedDisplayPresentation(slotId,streamId)}/>}
        {videoStallRecovery&&session&&<div className="notice-banner video-stall-recovery-notice" role="status" aria-live="polite"><span>{videoStallRecovery==="recovered"?"远程画面已恢复。":videoStallRecovery==="track-ended"?"远程视频轨道已结束，播放重试无法恢复它。请断开并手动重新连接。":videoStallRecovery==="track-resuming"?"远程视频轨道已恢复，正在等待实际显示的新画面。":videoStallRecovery==="playback-failed"?"浏览器未能恢复远程视频播放。":videoPlaybackRetryPending?"正在按你的请求恢复视频播放；等待首个新画面。":videoStallRecovery==="retry-timeout"?"手动重试播放后仍未收到新画面；你可以再次重试，或断开后返回设备。":"检测到视频暂时未前进。你可以手动重试播放；若仍未恢复，可断开后再手动连接。"}</span>{canDismissVideoStallRecovery(videoStallRecovery)?<button type="button" className="secondary-action" onClick={()=>updateVideoStallRecovery(null)}>关闭提示</button>:<>{videoStallRecovery!=="track-ended"&&<button type="button" className="secondary-action" disabled={videoPlaybackRetryPending} onClick={()=>void retryStalledVideoPlayback()}>{videoPlaybackRetryPending?"等待新画面…":"手动重试播放"}</button>}{onOpenConnectionDiagnostics&&<button type="button" className="secondary-action" onClick={()=>{setInputReleaseNotice(false);onOpenConnectionDiagnostics(telemetry,displayedConnectionStatus,frameReady,controlFailureNotice);}}>结束连接并打开诊断</button>}<button type="button" className="secondary-action" onClick={()=>{const notice=manualExitRecoveryNotice(controlFailureNotice);releaseInputs();disconnect("Stopped by controller",generationRef.current,true);onBack(notice);}}>断开并返回设备</button></>}</div>}
       <dl className="connection-details"><div><dt>连接状态</dt><dd>{displayedConnectionStatus}</dd></div><div><dt>传输路径</dt><dd>{connectionRouteLabel(status,relay,telemetry?.relayProtocol)}</dd></div><div><dt>往返延迟</dt><dd>{latency == null ? "待测量" : `${latency} ms`}</dd></div>{(telemetry?.remoteTargetFps!=null||telemetry?.fps!=null||telemetry?.presentation)&&<div><dt>视频帧率（目标 / 解码 / 呈现）</dt><dd>{telemetry?.remoteTargetFps!=null?`${telemetry.remoteTargetFps} / `:"— / "}{telemetry?.fps!=null?`${telemetry.fps} / `:"— / "}{telemetry?.presentation?`${telemetry.presentation.fps} FPS`:"—"}</dd></div>}{(telemetry?.remoteTargetBitrateKbps!=null||telemetry?.remoteAppliedBitrateKbps!=null)&&<div><dt>电脑端码率上限（目标 / 已应用）</dt><dd>{telemetry?.remoteTargetBitrateKbps!=null?`${telemetry.remoteTargetBitrateKbps} kbps`:"—"} / {telemetry?.remoteAppliedBitrateKbps!=null?`${telemetry.remoteAppliedBitrateKbps} kbps`:"—"}</dd></div>}{telemetry?.remoteSendQueueMs!=null&&<div><dt>电脑端 RTP 平均发送排队</dt><dd>{typeof telemetry.remoteSendQueueMs==="number"&&Number.isFinite(telemetry.remoteSendQueueMs)&&telemetry.remoteSendQueueMs>=0?`${Math.round(telemetry.remoteSendQueueMs)} ms`:"—"}</dd></div>}{(telemetry?.jitterBufferMs!=null||telemetry?.jitterBufferTargetMs!=null)&&<div><dt>接收缓冲（平均实测停留 / 应用请求目标）</dt><dd>{typeof telemetry.jitterBufferMs==="number"&&Number.isFinite(telemetry.jitterBufferMs)&&telemetry.jitterBufferMs>=0?`${Math.round(telemetry.jitterBufferMs)} ms`:"—"} / {typeof telemetry.jitterBufferTargetMs==="number"&&Number.isFinite(telemetry.jitterBufferTargetMs)&&telemetry.jitterBufferTargetMs>=0?`${Math.round(telemetry.jitterBufferTargetMs)} ms`:"—"}</dd></div>}{telemetry?.captureTiming&&<div><dt>电脑端取帧 / 绘制 P95</dt><dd>{typeof telemetry.captureTiming.replyP95Ms==="number"&&Number.isFinite(telemetry.captureTiming.replyP95Ms)&&telemetry.captureTiming.replyP95Ms>=0?`${telemetry.captureTiming.replyP95Ms} ms`:"—"} / {typeof telemetry.captureTiming.renderSubmitP95Ms==="number"&&Number.isFinite(telemetry.captureTiming.renderSubmitP95Ms)&&telemetry.captureTiming.renderSubmitP95Ms>=0?`${telemetry.captureTiming.renderSubmitP95Ms} ms`:"—"}</dd></div>}{telemetry?.presentation&&<div><dt>WebView 呈现 P95 帧间隔</dt><dd>{telemetry.presentation.intervalP95Ms} ms</dd></div>}</dl>
      {telemetry?.encoderObservationChanges != null && telemetry.encoderObservationChanges > 0 && <p className="field-hint">本会话观察到浏览器编码器统计变化 {telemetry.encoderObservationChanges} 次；此计数不代表硬件编码。</p>}
      {telemetry && (telemetry.encoderPowerEfficient !== undefined || telemetry.decoderPowerEfficient !== undefined) && <p className="field-hint">浏览器报告的编码/解码高效标记：{telemetry.encoderPowerEfficient === undefined ? "—" : telemetry.encoderPowerEfficient ? "是" : "否"} / {telemetry.decoderPowerEfficient === undefined ? "—" : telemetry.decoderPowerEfficient ? "是" : "否"}；该浏览器统计不等同于硬件编码或 GPU Video Encode 验收。</p>}
      {shouldOfferQueueEconomyAction(telemetry,status==="connected",qualityControl,confirmedQualityMode)&&<button type="button" className="secondary-action" disabled={economyRequestPending||manualQualityRequestPending==="economy"} onClick={requestQueueEconomy}>{economyRequestPending?"等待电脑端确认省带宽…":"接收链路压力较高：手动切换到省带宽"}</button>}
      <ConnectionDiagnostics sample={telemetry} version={appVersion} serviceProfile={serviceProfile} serviceVersion={serviceVersion} failureNotice={controlFailureNotice} onManualPlaybackRetry={()=>void retryStalledVideoPlayback()} manualPlaybackRetryAvailable={showFirstFrameWaitNotice||(videoStallRecovery!==null&&!canDismissVideoStallRecovery(videoStallRecovery))} manualPlaybackRetryPending={videoPlaybackRetryPending} />
    </section>
  );
}

type StoredAuth = AuthResult;

function useStoredAuth(): [
  StoredAuth | null,
  (auth: StoredAuth | null, remember?: boolean, requirePersistedStorageSuccess?: boolean) => Promise<boolean>,
  boolean,
  string | null,
  string | null,
  () => Promise<boolean>,
  AuthStateGuard<StoredAuth>,
  () => Promise<void>,
  boolean
] {
  const [auth, setAuthState] = useState<StoredAuth | null>(null);
  const authRef = useRef(new AuthStateGuard<StoredAuth>(null)).current;
  const [loaded, setLoaded] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreRetrying, setRestoreRetrying] = useState(false);
  const [persistenceIssue, setPersistenceIssue] = useState<string | null>(null);
  const rememberRef = useRef(true);
  const generation = useRef(0);
  const storageQueue = useRef<Promise<void>>(Promise.resolve());
  const latestAction = useRef<CredentialPersistenceAction | null>(null);
  const credentialReadAttempt = useRef(0);

  function enqueueAction(action: CredentialPersistenceAction, shouldRun: () => boolean = () => true, onSuccess: () => void = () => {}) {
    latestAction.current = action;
    const scheduled = enqueueCredentialOperation(storageQueue.current, async () => {
      if (!shouldRun()) return;
      await commitAfterPersistence(() => executeCredentialPersistenceAction(action, {
        write: authState => invoke<void>("write_stored_auth", { authState }),
        delete: () => invoke<void>("delete_stored_auth"),
        removeLegacy: () => localStorage.removeItem("remoteassist.auth")
      }), onSuccess);
    });
    storageQueue.current = scheduled.queue;
    return scheduled.pending;
  }

  function settleAction(
    action: CredentialPersistenceAction,
    operation: () => Promise<void>,
    shouldUpdate: () => boolean,
    requireSuccess = false
  ) {
    return settleCredentialOperation(
      operation,
      () => { if (shouldUpdate()) setPersistenceIssue(null); },
      error => {
        if (shouldUpdate()) setPersistenceIssue(credentialPersistenceFailureMessage(action, error));
      },
      requireSuccess
    );
  }

  async function restoreStoredAuth(cancelled: () => boolean) {
    const started = generation.current;
    const attempt = ++credentialReadAttempt.current;
    const isCurrent = () => isCurrentCredentialRead(started, generation.current, cancelled(), attempt, credentialReadAttempt.current);
    setRestoreError(null);
    try {
      const raw = await invoke<string | null>("read_stored_auth");
      if (!isCurrent()) return;
      let resolution: ReturnType<typeof chooseStoredAuthPayload<StoredAuth>>;
      try {
        resolution = chooseStoredAuthPayload<StoredAuth>(raw, () => localStorage.getItem("remoteassist.auth"));
      } catch {
        setRestoreError("无法读取此设备上旧版保存的登录状态。请检查本机存储，或主动重新登录。");
        return;
      }

      if (resolution.kind === "none") return;
      if (resolution.kind === "invalid") {
        if (resolution.warn) {
          setRestoreError(resolution.source === "native"
            ? "无法恢复此设备上保存的登录状态。请主动重新登录。"
            : "此设备上旧版保存的登录状态无效。请主动重新登录。");
        }
        const action: CredentialPersistenceAction = { kind: "remove-legacy" };
        const pending = enqueueAction(action, isCurrent);
        await settleAction(action, () => pending, isCurrent);
        return;
      }

      if (authRef.current !== null) return;
      rememberRef.current = true;
      authRef.commit(authRef.begin(resolution.auth), resolution.auth);
      setAuthState(resolution.auth);
      const action: CredentialPersistenceAction = resolution.source === "legacy"
        ? { kind: "migrate", authState: JSON.stringify(resolution.auth) }
        : { kind: "remove-legacy" };
      const pending = enqueueAction(action, isCurrent);
      await settleAction(action, () => pending, isCurrent);
    } catch {
      if (isCurrent()) setRestoreError("无法恢复此设备上保存的登录状态。请检查 Windows 凭据管理器，或主动重新登录。");
    } finally {
      if (!cancelled() && attempt === credentialReadAttempt.current) {
        setLoaded(true);
        setRestoreRetrying(false);
      }
    }
  }

  async function retryCredentialRestore() {
    if (!secureCredentialStorage || authRef.current !== null || restoreRetrying || !restoreError) return;
    setRestoreRetrying(true);
    await restoreStoredAuth(() => false);
  }

  useEffect(() => {
    if (!secureCredentialStorage) { setLoaded(true); return; }
    let cancelled = false;
    void restoreStoredAuth(() => cancelled);
    return () => { cancelled = true; };
  }, []);
  async function setAuth(next: StoredAuth | null, remember?: boolean, requirePersistedStorageSuccess = false) {
    const stateRequest = authRef.begin(next);
    const request = ++generation.current;
    const commitState = () => {
      if (!authRef.commit(stateRequest, next)) throw new Error("stored_auth_operation_superseded");
      setAuthState(next);
    };
    setPersistenceIssue(null);
    if (remember != null) rememberRef.current = remember;
    const persist = !!next && rememberRef.current && secureCredentialStorage;
    setRestoreError(null);
    if (!secureCredentialStorage) {
      commitState();
      setPersistenceIssue(null);
      return true;
    }

    const action: CredentialPersistenceAction = persist
      ? { kind: "write", authState: JSON.stringify(next) }
      : { kind: "delete" };
    const pendingWrite = enqueueAction(action, () => true, requirePersistedStorageSuccess ? commitState : () => {});
    if (requirePersistedStorageSuccess) {
      return settleAction(
        action,
        async () => {
          try { await pendingWrite; }
          catch (error) { authRef.rollback(stateRequest); throw error; }
        },
        () => generation.current === request,
        true
      );
    }

    commitState();
    return settleAction(action, () => pendingWrite, () => generation.current === request);
  }

  async function retryCredentialPersistence() {
    const action = latestAction.current;
    if (!action || !persistenceIssue || !secureCredentialStorage) return true;
    const request = ++generation.current;
    const pending = enqueueAction(action);
    return settleAction(
      action,
      () => pending,
      () => generation.current === request
    );
  }
  return [auth, setAuth, loaded, restoreError, persistenceIssue, retryCredentialPersistence, authRef, retryCredentialRestore, restoreRetrying];
}

async function localDeviceInfo() {
  const fingerprint = await getOrCreateDeviceFingerprint({
    storage: {
      getItem: (key: string) => window.localStorage.getItem(key),
      setItem: (key: string, value: string) => window.localStorage.setItem(key, value)
    },
    persistFallback: existingFingerprint => isTauri()
      ? invoke<string>("local_device_fingerprint", { existingFingerprint })
      : getOrCreateIndexedDbFingerprint(null, existingFingerprint)
  });
  return {
    deviceName: androidClient ? "Android 手机 / 平板" : navigator.userAgent.includes("Windows") ? "Windows PC" : "RemoteAssist Device",
    deviceFingerprint: fingerprint,
    osName: androidClient ? "Android" : controllerOnly ? "Web Controller" : navigator.userAgent.includes("Windows") ? "Windows" : navigator.platform,
    appVersion
  };
}
