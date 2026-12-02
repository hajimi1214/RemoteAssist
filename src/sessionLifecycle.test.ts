import assert from "node:assert/strict";
import test from "node:test";
import { updateOwnedActivity } from "./sessionActivity.ts";
import {
  canClearCodeAssistSwitchRequest,
  canStartCodeAssistSession,
  finishCurrentSession,
  retryAfterCleanupFailure,
  runIfCurrentGeneration,
} from "./sessionLifecycle.ts";

test("a late retry from an old code session cannot finish a newer session", async () => {
  type Session = { activityOwner: symbol; cleanupRetry?: Promise<void> };
  const oldSession: Session = { activityOwner: Symbol("old code session") };
  const newSession: Session = { activityOwner: Symbol("new code session") };
  const failedCleanup = Promise.reject(new Error("injected_clear_failure"));
  let resolveRetry: (() => void) | undefined;
  const retryBarrier = new Promise<void>(resolve => { resolveRetry = resolve; });
  let retryCount = 0;
  let currentSession: Session | null = oldSession;
  let displayedCode: string | null = "old-code";
  let sharingActivity = updateOwnedActivity({ owner: null, active: false }, oldSession.activityOwner, true);
  let connectedActivity = updateOwnedActivity({ owner: null, active: false }, oldSession.activityOwner, true);

  const finishOldSession = () => {
    finishCurrentSession(currentSession, oldSession, () => {
      currentSession = null;
      displayedCode = null;
      sharingActivity = updateOwnedActivity(sharingActivity, oldSession.activityOwner, false);
      connectedActivity = updateOwnedActivity(connectedActivity, oldSession.activityOwner, false);
    });
  };
  const retryOldCleanup = () => {
    retryCount += 1;
    return retryBarrier;
  };

  const firstStop = retryAfterCleanupFailure(oldSession, failedCleanup, retryOldCleanup, finishOldSession);
  const concurrentStop = retryAfterCleanupFailure(oldSession, failedCleanup, retryOldCleanup, finishOldSession);
  assert.equal(firstStop, concurrentStop);

  await Promise.resolve();
  assert.equal(retryCount, 1);

  currentSession = newSession;
  displayedCode = "new-code";
  sharingActivity = updateOwnedActivity(sharingActivity, newSession.activityOwner, true);
  connectedActivity = updateOwnedActivity(connectedActivity, newSession.activityOwner, true);
  const newSharingActivity = sharingActivity;
  const newConnectedActivity = connectedActivity;

  resolveRetry!();
  await Promise.all([firstStop, concurrentStop]);

  assert.equal(currentSession, newSession);
  assert.equal(displayedCode, "new-code");
  assert.equal(sharingActivity, newSharingActivity);
  assert.equal(connectedActivity, newConnectedActivity);
});

test("a callback from an old control connection cannot disconnect or clear a newer connection", () => {
  let generation = 1;
  let status = "connected";
  let disconnectCount = 0;
  const oldOwner = Symbol("old control connection");
  const newOwner = Symbol("new control connection");
  let activity = updateOwnedActivity({ owner: null, active: false }, oldOwner, true);

  const oldDisconnectedCallback = () => runIfCurrentGeneration(generation, 1, () => {
    disconnectCount += 1;
    status = "Disconnected";
    activity = updateOwnedActivity(activity, oldOwner, false);
  });

  generation = 2;
  activity = updateOwnedActivity(activity, newOwner, true);
  oldDisconnectedCallback();

  assert.equal(disconnectCount, 0);
  assert.equal(status, "connected");
  assert.deepEqual(activity, { owner: newOwner, active: true });
});

test("code-assist start recovers after native cleanup succeeds and stays blocked while cleanup is pending", () => {
  let switchRequested = true;
  const serverSwitchStopInFlight = false;
  let hasPendingCleanup = true;

  if (canClearCodeAssistSwitchRequest(serverSwitchStopInFlight, hasPendingCleanup)) {
    switchRequested = false;
  }
  assert.equal(canStartCodeAssistSession(true, false, false, switchRequested, hasPendingCleanup), false);
  assert.equal(canClearCodeAssistSwitchRequest(true, false), false);

  hasPendingCleanup = false;
  if (canClearCodeAssistSwitchRequest(serverSwitchStopInFlight, hasPendingCleanup)) {
    switchRequested = false;
  }

  assert.equal(canStartCodeAssistSession(true, false, false, switchRequested, hasPendingCleanup), true);
});
