import assert from "node:assert/strict";
import test from "node:test";
import type { AuthResult } from "./signaling.ts";
import {
  AuthStateGuard,
  commitAfterPersistence,
  chooseStoredAuthPayload,
  credentialPersistenceFailureMessage,
  enqueueCredentialOperation,
  executeCredentialPersistenceAction,
  isCurrentCredentialRead,
  settleCredentialOperation
} from "./authPersistence.ts";

function savedAuth(): AuthResult {
  return {
    user: { id: "synthetic-user", username: "synthetic-user", email: "synthetic@example.invalid", role: "user" },
    accessToken: "synthetic-access",
    refreshToken: "synthetic-refresh",
    expiresAt: "2020-01-01T00:00:00Z"
  };
}

test("starting strict clearing invalidates the old asynchronous scope immediately", () => {
  const original = savedAuth();
  const guard = new AuthStateGuard(original);
  guard.begin(null);
  assert.equal(guard.current, null);
});

test("a delayed refresh cannot queue a write behind the pending strict delete", async () => {
  const original = savedAuth();
  const guard = new AuthStateGuard(original);
  const expected = guard.current;
  let releaseDelete!: () => void;
  const deletion = new Promise<void>(resolve => { releaseDelete = resolve; });
  let stored: AuthResult | null = original;
  let writes = 0;
  const request = guard.begin(null);
  const clearing = enqueueCredentialOperation(Promise.resolve(), async () => {
    await commitAfterPersistence(async () => { await deletion; stored = null; }, () => {
      assert.equal(guard.commit(request, null), true);
    });
  });
  let queue = clearing.queue;
  await Promise.resolve().then(() => {
    if (guard.current !== expected) return;
    queue = enqueueCredentialOperation(queue, async () => {
      stored = { ...original, accessToken: "synthetic-refresh-result-token" };
      writes += 1;
    }).queue;
  });
  releaseDelete();
  await queue;
  assert.equal(writes, 0);
  assert.equal(stored, null);
});

test("failed strict clearing restores the same account scope", () => {
  const original = savedAuth();
  const guard = new AuthStateGuard(original);
  const request = guard.begin(null);
  guard.rollback(request);
  assert.equal(guard.current, original);
});

test("an older clear failure cannot unblock a newer pending sign-out", () => {
  const original = savedAuth();
  const guard = new AuthStateGuard(original);
  const earlier = guard.begin(null);
  const latest = guard.begin(null);
  guard.rollback(earlier);
  assert.equal(guard.current, null);
  guard.rollback(latest);
  assert.equal(guard.current, original);
});

test("an old clear cannot replace a new login or roll it back on failure", () => {
  const original = savedAuth();
  const next = { ...original, accessToken: "synthetic-next-login" };
  const guard = new AuthStateGuard(original);
  const clearing = guard.begin(null);
  const login = guard.begin(next);
  assert.equal(guard.commit(login, next), true);
  assert.equal(guard.commit(clearing, null), false);
  guard.rollback(clearing);
  assert.equal(guard.current, next);
});

test("ordinary auth rotation commits immediately and advances the identity epoch", () => {
  const original = savedAuth();
  const rotated = { ...original, accessToken: "synthetic-rotated-access-token" };
  const guard = new AuthStateGuard(original);
  const before = guard.identityGeneration;
  const request = guard.begin(rotated);
  assert.equal(guard.commit(request, rotated), true);
  assert.equal(guard.current, rotated);
  assert.equal(guard.identityGeneration, before + 1);
  guard.begin(null);
  assert.equal(guard.identityGeneration, before + 1);
});

test("an earlier successful clear is committed before a later queued clear can fail", async () => {
  const original = savedAuth();
  const guard = new AuthStateGuard(original);
  const first = guard.begin(null);
  const second = guard.begin(null);
  let queuedState: AuthResult | null = original;
  const success = enqueueCredentialOperation(Promise.resolve(), () => commitAfterPersistence(
    async () => {},
    () => {
      assert.equal(guard.commit(first, null), true);
      queuedState = null;
    }
  ));
  const failure = enqueueCredentialOperation(success.queue, async () => {
    assert.equal(queuedState, null);
    throw new Error("synthetic-second-clear-failure");
  });
  await assert.rejects(failure.pending, /synthetic-second-clear-failure/);
  guard.rollback(second);
  assert.equal(guard.current, null);
});

test("clear-login-clear ABA cannot erase the newer committed rollback baseline", () => {
  const original = savedAuth();
  const next = { ...original, accessToken: "synthetic-next-login" };
  const guard = new AuthStateGuard(original);
  const first = guard.begin(null);
  const login = guard.begin(next);
  assert.equal(guard.commit(login, next), true);
  const latest = guard.begin(null);
  assert.equal(guard.commit(first, null), false);
  guard.rollback(latest);
  assert.equal(guard.current, next);
});

test("persisted auth state is committed only after credential storage succeeds", async () => {
  const operations: string[] = [];

  await commitAfterPersistence(
    async () => { operations.push("credential-write"); },
    () => { operations.push("state-commit"); }
  );

  assert.deepEqual(operations, ["credential-write", "state-commit"]);
});

test("failed credential persistence leaves the current auth state uncommitted", async () => {
  const operations: string[] = [];

  await assert.rejects(
    commitAfterPersistence(
      async () => { operations.push("credential-delete"); throw new Error("credential_store_delete_failed"); },
      () => { operations.push("state-commit"); }
    ),
    /credential_store_delete_failed/
  );

  assert.deepEqual(operations, ["credential-delete"]);
});

test("a failed remembered-login write is reported and can be retried", async () => {
  let legacyValue: string | null = "legacy-auth";
  let issue: string | null = null;
  let attempts = 0;
  const action = { kind: "write" as const, authState: "secure-auth" };
  const persist = () => executeCredentialPersistenceAction(action, {
    write: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("credential_store_write_failed");
    },
    delete: async () => undefined,
    removeLegacy: () => { legacyValue = null; }
  });

  const firstAttempt = await settleCredentialOperation(
    persist,
    () => { issue = null; },
    () => { issue = "credential-save-failed"; }
  );
  assert.equal(firstAttempt, false);
  assert.equal(issue, "credential-save-failed");
  assert.equal(legacyValue, "legacy-auth");

  const retry = await settleCredentialOperation(
    persist,
    () => { issue = null; },
    () => { issue = "credential-save-failed"; }
  );
  assert.equal(retry, true);
  assert.equal(issue, null);
  assert.equal(legacyValue, null);
});

test("failed credential deletion is reported and remains retryable", async () => {
  let legacyValue: string | null = "legacy-auth";
  let issue: string | null = null;
  let attempts = 0;
  const action = { kind: "delete" as const };
  const remove = () => executeCredentialPersistenceAction(action, {
    write: async () => undefined,
    delete: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("credential_store_delete_failed");
    },
    removeLegacy: () => { legacyValue = null; }
  });

  const firstAttempt = await settleCredentialOperation(
    remove,
    () => { issue = null; },
    () => { issue = "credential-delete-failed"; }
  );
  assert.equal(firstAttempt, false);
  assert.equal(issue, "credential-delete-failed");
  assert.equal(legacyValue, "legacy-auth");

  const retry = await settleCredentialOperation(
    remove,
    () => { issue = null; },
    () => { issue = "credential-delete-failed"; }
  );
  assert.equal(retry, true);
  assert.equal(issue, null);
  assert.equal(legacyValue, null);
});

test("legacy login data is removed only after the native credential write succeeds", async () => {
  let legacyValue: string | null = "legacy-auth";
  const operations: string[] = [];

  await assert.rejects(
    executeCredentialPersistenceAction(
      { kind: "migrate", authState: "secure-auth" },
      {
        write: async () => { operations.push("write"); throw new Error("credential_store_write_failed"); },
        delete: async () => { operations.push("delete"); },
        removeLegacy: () => { operations.push("remove-legacy"); legacyValue = null; }
      }
    ),
    /credential_store_write_failed/
  );

  assert.deepEqual(operations, ["write"]);
  assert.equal(legacyValue, "legacy-auth");
});

test("successful credential save precedes removal of the legacy copy", async () => {
  let legacyValue: string | null = "legacy-auth";
  const operations: string[] = [];

  await executeCredentialPersistenceAction(
    { kind: "migrate", authState: "secure-auth" },
    {
      write: async authState => { operations.push(`write:${authState}`); },
      delete: async () => { operations.push("delete"); },
      removeLegacy: () => { operations.push("remove-legacy"); legacyValue = null; }
    }
  );

  assert.deepEqual(operations, ["write:secure-auth", "remove-legacy"]);
  assert.equal(legacyValue, null);
});

test("credential persistence warnings describe saved-login and legacy-copy risks", () => {
  const deleteMessage = credentialPersistenceFailureMessage({ kind: "delete" }, new Error("credential_store_delete_failed"));
  const writeMessage = credentialPersistenceFailureMessage({ kind: "write", authState: "secure-auth" }, new Error("credential_store_write_failed"));
  const migrationMessage = credentialPersistenceFailureMessage({ kind: "migrate", authState: "secure-auth" }, new Error("credential_store_write_failed"));

  assert.match(deleteMessage, /重启时仍可能恢复之前的登录状态/);
  assert.match(writeMessage, /可能恢复之前保存的登录状态/);
  assert.match(migrationMessage, /旧版本地凭据仍保留/);
});

test("credential operations stay ordered after a failed operation", async () => {
  const operations: string[] = [];
  const first = enqueueCredentialOperation(Promise.resolve(), async () => {
    operations.push("first-start");
    throw new Error("failure");
  });
  const second = enqueueCredentialOperation(first.queue, async () => {
    operations.push("second");
  });

  await assert.rejects(first.pending, /failure/);
  await second.pending;
  assert.deepEqual(operations, ["first-start", "second"]);
});

test("invalid native auth fails closed without reading legacy auth and schedules legacy cleanup", async () => {
  let legacyValue: string | null = JSON.stringify(savedAuth());
  let legacyReads = 0;
  let cleanupAttempts = 0;
  let persistenceIssue: string | null = null;
  const resolution = chooseStoredAuthPayload<AuthResult>("{invalid-json", () => {
    legacyReads += 1;
    return legacyValue;
  });

  assert.deepEqual(resolution, { kind: "invalid", source: "native", warn: true });
  assert.equal(legacyReads, 0);

  const cleanup = () => executeCredentialPersistenceAction({ kind: "remove-legacy" }, {
    write: async () => undefined,
    delete: async () => undefined,
    removeLegacy: () => {
      cleanupAttempts += 1;
      if (cleanupAttempts === 1) throw new Error("storage_unavailable");
      legacyValue = null;
    }
  });

  const firstAttempt = await settleCredentialOperation(
    cleanup,
    () => { persistenceIssue = null; },
    error => { persistenceIssue = credentialPersistenceFailureMessage({ kind: "remove-legacy" }, error); }
  );
  assert.equal(firstAttempt, false);
  assert.match(persistenceIssue ?? "", /旧版本地登录副本未能删除/);
  assert.notEqual(legacyValue, null);

  const retry = await settleCredentialOperation(
    cleanup,
    () => { persistenceIssue = null; },
    error => { persistenceIssue = credentialPersistenceFailureMessage({ kind: "remove-legacy" }, error); }
  );
  assert.equal(retry, true);
  assert.equal(persistenceIssue, null);
  assert.equal(legacyValue, null);
});

test("invalid native auth shape does not fall back to a valid legacy payload", () => {
  let legacyReads = 0;
  const resolution = chooseStoredAuthPayload<AuthResult>(
    JSON.stringify({ ...savedAuth(), accessToken: 7 }),
    () => {
      legacyReads += 1;
      return JSON.stringify(savedAuth());
    }
  );

  assert.deepEqual(resolution, { kind: "invalid", source: "native", warn: true });
  assert.equal(legacyReads, 0);
});

test("missing native auth reads and validates the legacy payload lazily", () => {
  let legacyReads = 0;
  const auth = savedAuth();
  const resolution = chooseStoredAuthPayload<AuthResult>(null, () => {
    legacyReads += 1;
    return JSON.stringify({
      ...auth,
      remember: true
    });
  });

  assert.deepEqual(resolution, {
    kind: "valid",
    auth,
    source: "legacy"
  });
  assert.equal(legacyReads, 1);
});

test("saved auth rejects missing, null, or non-string usernames before rendering", () => {
  for (const username of [undefined, null, 7, {}, [], ""]) {
    const auth = savedAuth();
    const raw = JSON.stringify({ ...auth, user: { ...auth.user, username } });
    let legacyReads = 0;
    const native = chooseStoredAuthPayload<AuthResult>(raw, () => {
      legacyReads += 1;
      return JSON.stringify(auth);
    });

    assert.deepEqual(native, { kind: "invalid", source: "native", warn: true });
    assert.equal(legacyReads, 0);
    assert.deepEqual(chooseStoredAuthPayload<AuthResult>(null, () => raw), {
      kind: "invalid", source: "legacy", warn: true
    });
  }
});

test("saved auth validates user fields and token metadata for native and legacy storage", () => {
  const auth = savedAuth();
  const invalidUsers = [
    undefined, null, [], "user", { id: auth.user.id },
    { ...auth.user, id: "" }, { ...auth.user, id: 7 },
    { ...auth.user, email: undefined }, { ...auth.user, email: {} },
    { ...auth.user, role: undefined }, { ...auth.user, role: "owner" }
  ];
  const invalidPayloads = [
    ...invalidUsers.map(user => ({ ...auth, user })),
    ...[undefined, null, 7, ""].map(accessToken => ({ ...auth, accessToken })),
    ...[undefined, null, 7, ""].map(refreshToken => ({ ...auth, refreshToken })),
    ...[undefined, null, 7, {}, "", "not-a-date"].map(expiresAt => ({ ...auth, expiresAt }))
  ];
  for (const payload of invalidPayloads) {
    const raw = JSON.stringify(payload);
    assert.deepEqual(chooseStoredAuthPayload<AuthResult>(raw, () => null), {
      kind: "invalid", source: "native", warn: true
    });
    assert.deepEqual(chooseStoredAuthPayload<AuthResult>(null, () => raw), {
      kind: "invalid", source: "legacy", warn: true
    });
  }
});

test("valid saved auth preserves opaque tokens and expired dates for normal refresh", () => {
  for (const role of ["user", "admin"] as const) {
    const auth = savedAuth();
    auth.user.role = role;
    auth.accessToken = "opaque.access+value/=";
    auth.refreshToken = "opaque refresh value";
    const resolution = chooseStoredAuthPayload<AuthResult>(JSON.stringify(auth), () => {
      throw new Error("Native auth must not read legacy storage.");
    });
    assert.deepEqual(resolution, { kind: "valid", auth, source: "native" });
    if (resolution.kind === "valid") {
      assert.equal(resolution.auth.user.username.slice(0, 1).toUpperCase(), "S");
    }
  }
});

test("saved auth still honors an explicit disabled remember flag without a warning", () => {
  const raw = JSON.stringify({ ...savedAuth(), remember: false });
  assert.deepEqual(chooseStoredAuthPayload<AuthResult>(raw, () => null), {
    kind: "invalid", source: "native", warn: false
  });
  assert.deepEqual(chooseStoredAuthPayload<AuthResult>(null, () => raw), {
    kind: "invalid", source: "legacy", warn: false
  });
});

test("a native credential read rejection arriving after login cannot overwrite current state", () => {
  assert.equal(isCurrentCredentialRead(0, 1, false), false);
  assert.equal(isCurrentCredentialRead(0, 0, true), false);
  assert.equal(isCurrentCredentialRead(0, 0, false), true);
  assert.equal(isCurrentCredentialRead(0, 0, false, 1, 2), false);
  assert.equal(isCurrentCredentialRead(0, 0, false, 2, 2), true);
});

test("starting a new credential operation clears the old issue and ignores a late failure", async () => {
  let generation = 0;
  let issue: string | null = "old-delete-failure";
  let rejectOldOperation: ((error: Error) => void) | undefined;
  const oldRequest = ++generation;
  const oldOperation = new Promise<void>((_resolve, reject) => { rejectOldOperation = reject; });
  const oldResult = settleCredentialOperation(
    () => oldOperation,
    () => { if (generation === oldRequest) issue = null; },
    () => { if (generation === oldRequest) issue = "old-delete-failure"; }
  );

  const newRequest = ++generation;
  issue = null;
  rejectOldOperation?.(new Error("late-delete-failure"));
  assert.equal(await oldResult, false);
  assert.equal(issue, null);

  await settleCredentialOperation(
    async () => undefined,
    () => { if (generation === newRequest) issue = null; },
    () => { if (generation === newRequest) issue = "new-operation-failure"; }
  );
  assert.equal(issue, null);
});
