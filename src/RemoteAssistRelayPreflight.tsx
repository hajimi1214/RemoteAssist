import { useEffect, useRef, useState } from "react";
import type { AuthResult, SignalingClient } from "./signaling.ts";
import { readServiceAddress } from "./serviceProfile.ts";
import {
  remoteAssistRelayPreflightMessage,
  runRemoteAssistRelayPreflight,
  type RemoteAssistRelayPreflightResult,
} from "./remoteAssistRelayPreflight.ts";

type ActiveCheck = {
  generation: number;
  identity: string;
  controller: AbortController;
};

export function RemoteAssistRelayPreflight({ auth, signaling, onOpenConnectionDiagnostics }: {
  auth: AuthResult;
  signaling: SignalingClient;
  onOpenConnectionDiagnostics?: () => void;
}) {
  const serviceAddress = readServiceAddress(signaling).address;
  const identity = `${serviceAddress}\u0000${auth.user.id}\u0000${auth.accessToken}`;
  const currentIdentity = useRef(identity);
  currentIdentity.current = identity;
  const generation = useRef(0);
  const activeCheck = useRef<ActiveCheck | null>(null);
  const mounted = useRef(false);
  const [pending, setPending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [result, setResult] = useState<RemoteAssistRelayPreflightResult | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current += 1;
      activeCheck.current?.controller.abort();
    };
  }, []);

  useEffect(() => {
    setResult(null);
    return () => {
      generation.current += 1;
      activeCheck.current?.controller.abort();
    };
  }, [identity, signaling]);

  const startCheck = () => {
    if (activeCheck.current) return;
    const check: ActiveCheck = {
      generation: ++generation.current,
      identity,
      controller: new AbortController(),
    };
    activeCheck.current = check;
    setResult(null);
    setPending(true);
    setCancelling(false);

    void runRemoteAssistRelayPreflight({
      signaling,
      accessToken: auth.accessToken,
      signal: check.controller.signal,
    }).then(nextResult => {
      const isCurrent = activeCheck.current === check &&
        generation.current === check.generation &&
        currentIdentity.current === check.identity;
      if (isCurrent) setResult(nextResult);
    }).finally(() => {
      if (activeCheck.current !== check) return;
      activeCheck.current = null;
      if (mounted.current) {
        setPending(false);
        setCancelling(false);
      }
    });
  };

  const cancelCheck = () => {
    const check = activeCheck.current;
    if (!check || check.controller.signal.aborted) return;
    setCancelling(true);
    check.controller.abort();
  };

  return <section className="relay-preflight" aria-label="本机 TURN 中继检查">
    <div className="relay-preflight-copy">
      <h4>检查本机 TURN 中继</h4>
      <p>仅在点击后进行本机中继测试，不会发起远程连接或改变当前会话。</p>
    </div>
    <div className="relay-preflight-actions">
      <button type="button" className="secondary-action" onClick={startCheck} disabled={pending}>
        {pending ? cancelling ? "正在结束测试…" : "正在检查…" : "开始检查"}
      </button>
      {pending && <button type="button" className="secondary-action" onClick={cancelCheck} disabled={cancelling}>
        {cancelling ? "正在释放连接…" : "取消"}
      </button>}
    </div>
    <small>检查会创建短时本机 TURN 连接并产生少量中继流量；结果只验证本机，不代表双机或公网验收。</small>
    {pending && <p role="status" aria-live="polite">正在检查本机 TURN 中继…</p>}
    {result && <RemoteAssistRelayPreflightResultNotice result={result} onOpenConnectionDiagnostics={onOpenConnectionDiagnostics} onRetry={startCheck}/>}
  </section>;
}

export function RemoteAssistRelayPreflightResultNotice({ result, onOpenConnectionDiagnostics, onRetry }: {
  result: RemoteAssistRelayPreflightResult;
  onOpenConnectionDiagnostics?: () => void;
  onRetry?: () => void;
}) {
  const failed = result.status !== "passed" && result.status !== "cancelled";
  return <div className="relay-preflight-result">
    <p role={result.status === "passed" || result.status === "cancelled" ? "status" : "alert"} aria-live={result.status === "passed" || result.status === "cancelled" ? "polite" : "assertive"}>
      {remoteAssistRelayPreflightMessage(result)}
    </p>
    {result.status === "passed" && <p className="field-hint">请核对双方服务地址一致，输入对方当前的 8 位操控码，再点击“连接电脑”。</p>}
    {failed && <div className="relay-preflight-actions">
      {onRetry && <button type="button" className="secondary-action" onClick={onRetry}>再次检查</button>}
      {onOpenConnectionDiagnostics && <button type="button" className="secondary-action" onClick={onOpenConnectionDiagnostics}>打开连接诊断</button>}
    </div>}
  </div>;
}
