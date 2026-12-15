import { secureCredentialStorage } from "./platform";
import { useEffect, useRef, useState } from "react";
import type { AuthResult, SignalingClient } from "./signaling";
import { BrandMark, ButtonSpinner, Icon, StatusMessage } from "./ui";
import { ModalFrame } from "./workspaceChrome";
import { authDialogErrorMessage, authErrorSuggestsServiceSettings } from "./authErrorMessage";
import { FloatingField, PasswordStrength, PasswordVisibility } from "./forms";
import { validateAuth, validateAuthField } from "./formRules";
import type { AuthErrors, AuthField } from "./formRules";
import { getAuthServiceTarget } from "./authServiceTarget";
import { createAuthDialogDraft, restoreAuthDialogDraft } from "./authDialogDraft";
import type { AuthDialogDraft } from "./authDialogDraft";

export function AuthDialog({ mode, error, onError, onMode, onAuth, signaling, onClose, onOpenServiceSettings, initialDraft, initialRemember, purpose }: {
  onClose: () => void; purpose: string; mode: "signin" | "register"; error: string; onError: (message: string) => void;
  onMode: (mode: "signin" | "register") => void;
  onOpenServiceSettings: (draft: AuthDialogDraft, remember: boolean) => void;
  initialDraft?: AuthDialogDraft | null;
  initialRemember?: boolean;
  onAuth: (result: AuthResult, remember: boolean) => Promise<void>; signaling: SignalingClient;
}) {
  const [busy, setBusy] = useState(false);
  const [requestPending, setRequestPending] = useState(false);
  const [showServiceSettings, setShowServiceSettings] = useState(false);
  const active = useRef(true);
  const request = useRef<AbortController | null>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; request.current?.abort(); }; }, []);
  function dismiss() { active.current = false; request.current?.abort(); onClose(); }
  const [showPassword, setShowPassword] = useState(false);
  const [remember, setRemember] = useState(secureCredentialStorage && initialRemember !== false);
  const restoredDraft = restoreAuthDialogDraft(initialDraft);
  const [registerStep, setRegisterStep] = useState<0 | 1>(restoredDraft.registerStep);
  const [focusField, setFocusField] = useState<AuthField | null>(null);
  const [form, setForm] = useState(restoredDraft.form);
  const [fieldErrors, setFieldErrors] = useState<AuthErrors>({});
  const formRef = useRef<HTMLFormElement>(null);
  const serviceTarget = getAuthServiceTarget(signaling);
  function openServiceSettings() {
    onOpenServiceSettings(createAuthDialogDraft(form, registerStep), remember);
  }
  useEffect(() => {
    if (focusField) { formRef.current?.querySelector<HTMLInputElement>(`[name="${focusField}"]`)?.focus(); setFocusField(null); }
  }, [focusField, registerStep]);
  function changeField(field: AuthField, value: string) {
    setForm(previous => ({...previous, [field]: value}));
    setFieldErrors(previous => ({...previous, [field]: undefined, ...(field === "password" ? {confirm: undefined} : {})}));
  }
  function blurField(field: AuthField) {
    // Dialog teardown also blurs inputs; it is not a user validation attempt.
    if (!formRef.current?.closest("dialog")?.open) return;
    setFieldErrors(previous => ({...previous, [field]: validateAuthField(field, form, mode) || undefined}));
  }
  function cancelRequest() {
    const controller = request.current;
    if (!controller) return;
    request.current = null;
    controller.abort();
    setRequestPending(false);
    setBusy(false);
    setShowServiceSettings(false);
    onError(mode === "register"
      ? "注册请求已取消。服务器可能已经创建账号；请先尝试登录，再决定是否重试注册。"
      : "登录请求已取消。你可以继续修改信息或服务地址，再手动重试。");
  }
  async function submit() {
    if (busy) return;
    onError("");
    setShowServiceSettings(false);
    const errors = validateAuth(form, mode);
    if (mode === "register" && registerStep === 0) {
      const accountErrors = { username: errors.username, email: errors.email };
      setFieldErrors(accountErrors);
      if (accountErrors.username || accountErrors.email) { setFocusField(accountErrors.username ? "username" : "email"); return; }
      setRegisterStep(1); setFocusField("password"); return;
    }
    setFieldErrors(errors);
    const firstField = Object.keys(errors)[0];
    if (firstField) { if (firstField === "username" || firstField === "email") setRegisterStep(0); setFocusField(firstField as AuthField); return; }
    setBusy(true);
    setRequestPending(true);
    const controller = new AbortController(); request.current = controller;
    try {
      const result = mode === "signin" ? await signaling.login(form.login.trim(), form.password, controller.signal) : await signaling.register(form.username.trim(), form.email.trim(), form.password, controller.signal);
      if (!active.current || controller.signal.aborted) { void signaling.logout(result.refreshToken).catch(() => undefined); return; }
      request.current = null;
      setRequestPending(false);
      await onAuth(result, remember);
    } catch (err) {
      if (active.current && !controller.signal.aborted) {
        onError(authDialogErrorMessage(mode, err));
        setShowServiceSettings(authErrorSuggestsServiceSettings(mode, err));
      }
    } finally {
      if (active.current && (request.current === controller || (!controller.signal.aborted && request.current === null))) {
        if (request.current === controller) request.current = null;
        setRequestPending(false);
        setBusy(false);
      }
    }
  }
  function changeMode() { onError(""); setShowServiceSettings(false); setFieldErrors({}); setRegisterStep(0); setShowPassword(false); setFocusField(mode === "signin" ? "username" : "login"); setForm({...form,password:"",confirm:""}); onMode(mode === "signin" ? "register" : "signin"); }
  const passwordStep = mode === "signin" || registerStep === 1;
  return <ModalFrame title={mode === "signin" ? "欢迎回来" : registerStep === 0 ? "创建你的账号" : "设置独立密码"} onClose={dismiss} className="login-dialog" closeLabel="关闭登录弹窗" closeDisabled={busy}>
    <div className="login-emblem"><BrandMark/><span>RemoteAssist</span></div>
    <div className="login-heading"><span className="eyebrow">{mode === "signin" ? "连接，从这里开始" : `第 ${registerStep + 1} 步，共 2 步 · 所有字段均需填写`}</span><h2 id="login-title">{mode === "signin" ? "欢迎回来" : registerStep === 0 ? "创建你的账号" : "设置独立密码"}</h2><p>{purpose}</p></div>
    <div className="auth-panel">
        <form ref={formRef} id="auth-form" noValidate onSubmit={(ev) => { ev.preventDefault(); void submit(); }} aria-busy={busy}>
          <div className="field-hint" role="note">
            <p>登录或注册信息将发送到</p>
            <strong>{serviceTarget.origin ?? serviceTarget.label}</strong>
            {serviceTarget.origin && <span>{serviceTarget.label}</span>}
            <button type="button" className="secondary-action wide-action" disabled={busy} onClick={openServiceSettings}>修改服务地址</button>
          </div>
          {mode === "signin" ? <FloatingField label="用户名或邮箱" help="使用注册时的用户名或邮箱登录。" name="login" data-initial-focus required autoComplete="username" autoCapitalize="none" spellCheck={false} value={form.login} onChange={ev => changeField("login", ev.target.value)} onBlur={() => blurField("login")} error={fieldErrors.login} disabled={busy} /> : registerStep === 0 && <>
            <FloatingField label="用户名" help="3–40 位英文字母、数字、下划线、点或短横线。" name="username" data-initial-focus required minLength={3} maxLength={40} autoComplete="username" autoCapitalize="none" spellCheck={false} value={form.username} onChange={ev => changeField("username", ev.target.value)} onBlur={() => blurField("username")} error={fieldErrors.username} disabled={busy} />
            <FloatingField label="邮箱" help="例如 you@example.com，也可用于登录。" name="email" required type="email" autoComplete="email" autoCapitalize="none" spellCheck={false} value={form.email} onChange={ev => changeField("email", ev.target.value)} onBlur={() => blurField("email")} error={fieldErrors.email} disabled={busy} />
          </>}
          {passwordStep && <>
          <FloatingField label="密码" help={mode === "register" ? "至少 8 个字符，建议使用较长的密码短语。" : "输入此账号的密码，可用右侧按钮查看。"} name="password" required minLength={mode === "register" ? 8 : undefined} type={showPassword ? "text" : "password"} autoComplete={mode === "signin" ? "current-password" : "new-password"} value={form.password} onChange={ev => changeField("password", ev.target.value)} onBlur={() => blurField("password")} error={fieldErrors.password} disabled={busy} trailing={<PasswordVisibility visible={showPassword} onToggle={() => setShowPassword(!showPassword)} disabled={busy}/>}>
            {mode === "register" && <PasswordStrength value={form.password}/>}
          </FloatingField>
          {mode === "register" && <FloatingField label="确认密码" help="再次输入相同密码，避免输入错误。" name="confirm" required type={showPassword ? "text" : "password"} autoComplete="new-password" value={form.confirm} onChange={ev => changeField("confirm", ev.target.value)} onBlur={() => blurField("confirm")} error={fieldErrors.confirm} disabled={busy} />}
          {secureCredentialStorage ? <label className="check-row"><input type="checkbox" checked={remember} onChange={(ev) => setRemember(ev.target.checked)} disabled={busy} />在这台电脑上记住登录</label> : <p className="field-hint">登录仅保留在本次运行，关闭后需重新登录。</p>}
          </>}
          {error && <StatusMessage error>{error}{showServiceSettings && <button type="button" className="secondary-action wide-action" disabled={busy} onClick={openServiceSettings}>检查或修改服务地址</button>}</StatusMessage>}
          <button className="primary-action wide-action" type="submit" disabled={busy} onPointerDown={ev=>{if(ev.button===0)ev.preventDefault();}}>{busy ? requestPending ? "正在连接…" : "正在保存登录…" : mode === "signin" ? "登录" : registerStep === 0 ? "下一步：设置密码" : "创建账号"}{busy ? <ButtonSpinner/> : <Icon name="arrow"/>}</button>
          {busy && requestPending && <button type="button" className="secondary-action wide-action" onClick={cancelRequest}>取消请求</button>}
          <p className="auth-switch">{mode === "register" && registerStep === 1 && <button type="button" className="link-button" disabled={busy} onClick={() => { setRegisterStep(0); setFieldErrors({}); setFocusField("username"); }}>上一步</button>}{mode === "signin" ? "还没有账号？" : "已经有账号？"}<button type="button" className="link-button" disabled={busy} onClick={changeMode}>{mode === "signin" ? "创建账号" : "返回登录"}</button></p>
        </form>
    </div>
    <p className="login-reassurance"><Icon name="shield"/>本人设备可直接连接，也可用一次性操控码协助他人。</p>
  </ModalFrame>;
}
