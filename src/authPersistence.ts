export type CredentialPersistenceAction =
  | { kind: "write"; authState: string }
  | { kind: "migrate"; authState: string }
  | { kind: "delete" }
  | { kind: "remove-legacy" };

export type CredentialPersistenceDependencies = {
  write: (authState: string) => Promise<void>;
  delete: () => Promise<void>;
  removeLegacy: () => void;
};

export class AuthStateGuard<T> {
  current: T | null;
  identityGeneration = 0;
  private committed: T | null;
  private desired: T | null;
  private revision = 0;
  private committedRevision = 0;

  constructor(auth: T | null) {
    this.current = this.committed = this.desired = auth;
  }

  begin(next: T | null): number {
    // Update the asynchronous scope synchronously, independently of React renders.
    this.current = this.desired = next;
    if (next !== null) this.identityGeneration += 1;
    return ++this.revision;
  }

  commit(revision: number, next: T | null): boolean {
    // Consecutive clears may share a successful guest state, but an older clear
    // must never replace a newer committed login, even after another clear starts.
    if (revision <= this.committedRevision ||
        (revision !== this.revision && (next !== null || this.desired !== null))) return false;
    this.committed = next;
    this.committedRevision = revision;
    if (revision === this.revision) this.current = next;
    return true;
  }

  rollback(revision: number): void {
    if (revision !== this.revision) return;
    this.current = this.desired = this.committed;
  }
}

export type StoredAuthPayloadResolution<T> =
  | { kind: "none" }
  | { kind: "valid"; auth: T; source: "native" | "legacy" }
  | { kind: "invalid"; source: "native" | "legacy"; warn: boolean };

export function isCurrentCredentialRead(
  startedGeneration: number,
  currentGeneration: number,
  cancelled: boolean,
  readAttempt?: number,
  currentReadAttempt?: number
): boolean {
  return !cancelled && startedGeneration === currentGeneration &&
    (readAttempt === undefined || readAttempt === currentReadAttempt);
}

export function chooseStoredAuthPayload<T>(
  nativeRaw: string | null,
  readLegacy: () => string | null
): StoredAuthPayloadResolution<T> {
  const source = nativeRaw === null ? "legacy" : "native";
  const raw = nativeRaw === null ? readLegacy() : nativeRaw;
  if (raw === null) return { kind: "none" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "invalid", source, warn: true };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "invalid", source, warn: true };
  }

  const candidate = parsed as {
    remember?: unknown;
    user?: { id?: unknown; username?: unknown; email?: unknown; role?: unknown };
    accessToken?: unknown;
    refreshToken?: unknown;
    expiresAt?: unknown;
  };
  if (candidate.remember === false) return { kind: "invalid", source, warn: false };
  const user = candidate.user;
  if (!user || typeof user !== "object" || Array.isArray(user) ||
      typeof user.id !== "string" || !user.id ||
      typeof user.username !== "string" || !user.username ||
      typeof user.email !== "string" ||
      (user.role !== "user" && user.role !== "admin") ||
      typeof candidate.accessToken !== "string" || !candidate.accessToken ||
      typeof candidate.refreshToken !== "string" || !candidate.refreshToken ||
      typeof candidate.expiresAt !== "string" || !Number.isFinite(Date.parse(candidate.expiresAt))) {
    return { kind: "invalid", source, warn: true };
  }

  const { remember: _remember, ...auth } = candidate as Record<string, unknown>;
  return { kind: "valid", auth: auth as T, source };
}

export function enqueueCredentialOperation(
  queue: Promise<void>,
  operation: () => Promise<void>
): { pending: Promise<void>; queue: Promise<void> } {
  const pending = queue.then(operation);
  return { pending, queue: pending.catch(() => undefined) };
}

export async function executeCredentialPersistenceAction(
  action: CredentialPersistenceAction,
  dependencies: CredentialPersistenceDependencies
): Promise<void> {
  if (action.kind === "remove-legacy") {
    try {
      dependencies.removeLegacy();
    } catch {
      throw new Error("legacy_auth_cleanup_failed");
    }
    return;
  }

  if (action.kind === "write" || action.kind === "migrate") {
    await dependencies.write(action.authState);
  } else if (action.kind === "delete") {
    await dependencies.delete();
  }

  try {
    dependencies.removeLegacy();
  } catch {
    throw new Error("legacy_auth_cleanup_failed");
  }
}

export function credentialPersistenceFailureMessage(
  action: CredentialPersistenceAction,
  error: unknown
): string {
  if (error instanceof Error && error.message === "legacy_auth_cleanup_failed") {
    return "凭据操作已完成，但旧版本地登录副本未能删除。请重试本机凭据清理。";
  }
  if (action.kind === "delete") {
    return "无法删除此设备上保存的登录凭据。应用重启时仍可能恢复之前的登录状态，请重试。";
  }
  if (action.kind === "migrate") {
    return "无法将旧登录状态迁移到 Windows 凭据管理器。旧版本地凭据仍保留，当前会话可以继续使用，请重试。";
  }
  if (action.kind === "remove-legacy") {
    return "无法删除旧版本地登录副本。该副本仍保留在此设备上，请重试清理。";
  }
  return "登录已在本次运行中生效，但无法更新 Windows 凭据管理器。关闭应用后可能恢复之前保存的登录状态，或要求重新登录。请重试。";
}

export async function settleCredentialOperation(
  operation: () => Promise<void>,
  onSuccess: () => void,
  onFailure: (error: unknown) => void,
  requireSuccess = false
): Promise<boolean> {
  try {
    await operation();
    onSuccess();
    return true;
  } catch (error) {
    onFailure(error);
    if (requireSuccess) throw error;
    return false;
  }
}

export async function commitAfterPersistence(
  persist: () => Promise<void>,
  commit: () => void
): Promise<void> {
  await persist();
  commit();
}
