import assert from "node:assert/strict";
import test from "node:test";
import { applyH264VideoCodecPreference, h264PreferredVideoCodecs } from "./videoCodecPreference.ts";

const codec = (mimeType: string, sdpFmtpLine?: string) => ({ mimeType, clockRate: 90_000, sdpFmtpLine });

test("H.264 preference keeps the complete sender and receiver fallback codec set", () => {
  const sender = [codec("video/VP8"), codec("video/rtx", "apt=96"), codec("video/H264", "profile-level-id=42e01f")];
  const receiver = [codec("video/AV1"), codec("video/H264", "profile-level-id=42e01f"), codec("video/red"), codec("video/rtx", "apt=96")];

  const preferred = h264PreferredVideoCodecs(sender, receiver)!;
  assert.deepEqual(preferred.map(item => item.mimeType), ["video/H264", "video/VP8", "video/rtx", "video/AV1", "video/red"]);
  assert.equal(preferred.length, 5);
  assert.deepEqual(sender.map(item => item.mimeType), ["video/VP8", "video/rtx", "video/H264"], "the capability arrays remain untouched");
});

test("H.264 preference is skipped when the sender or transceiver cannot support it", () => {
  assert.equal(h264PreferredVideoCodecs([codec("video/VP8")], [codec("video/H264")]), undefined);
  assert.equal(h264PreferredVideoCodecs(null, [codec("video/H264")]), undefined);

  assert.equal(applyH264VideoCodecPreference({ setCodecPreferences: undefined }, [codec("video/H264")], []), false);
});

test("codec preference errors leave browser negotiation available", () => {
  const applied = applyH264VideoCodecPreference({
    setCodecPreferences() { throw new Error("synthetic unsupported runtime"); },
  }, [codec("video/H264")], [codec("video/VP8")]);
  assert.equal(applied, false);
});
