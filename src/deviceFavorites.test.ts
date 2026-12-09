import assert from "node:assert/strict";
import test from "node:test";
import { removeDeviceFavorite } from "./deviceFavorites.ts";

test("removing a revoked device preserves other favorites", () => {
  assert.deepEqual(removeDeviceFavorite(["first", "revoked", "last"], "revoked"), ["first", "last"]);
});

test("removing a non-favorite leaves the list unchanged", () => {
  assert.deepEqual(removeDeviceFavorite(["first", "last"], "other"), ["first", "last"]);
});
