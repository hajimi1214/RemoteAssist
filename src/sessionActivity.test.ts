import assert from "node:assert/strict";
import test from "node:test";
import { updateOwnedActivity } from "./sessionActivity.ts";

test("an old session teardown cannot clear a newer session activity state", () => {
  const oldOwner = Symbol("old session");
  const currentOwner = Symbol("current session");
  const initial = { owner: null, active: false };
  const oldSession = updateOwnedActivity(initial, oldOwner, true);
  const currentSession = updateOwnedActivity(oldSession, currentOwner, true);

  assert.equal(updateOwnedActivity(currentSession, oldOwner, false), currentSession);
  assert.deepEqual(updateOwnedActivity(currentSession, currentOwner, false), initial);
});
