import assert from "node:assert/strict";
import test from "node:test";
import { applyH264VideoCodecPreference, h264PreferredVideoCodecs } from "./videoCodecPreference.ts";

const codec = (mimeType: string, sdpFmtpLine?: string) => ({ mimeType, clockRate: 90_000, sdpFmtpLine });

test("H.264 preference reorders the complete receiver list without mutating capabilities", () => {
  const sender = [codec("video/VP8"), codec("video/rtx", "apt=96"), codec("video/H264", "profile-level-id=42e01f")];
  const receiver = [codec("video/AV1"), codec("video/H264", "profile-level-id=42e01f"), codec("video/H264", "profile-level-id=4d0032"), codec("video/red"), codec("video/rtx", "apt=96")];

  const preferred = h264PreferredVideoCodecs(sender, receiver)!;
  assert.deepEqual(preferred.map(item => item.mimeType), ["video/H264", "video/H264", "video/AV1", "video/red", "video/rtx"]);
  assert.deepEqual(preferred.slice(0, 2).map(item => item.sdpFmtpLine), ["profile-level-id=42e01f", "profile-level-id=4d0032"]);
  assert.deepEqual(preferred.slice(2), receiver.filter(item => item.mimeType !== "video/H264"));
  assert.equal(preferred.length, receiver.length);
  assert.deepEqual(sender.map(item => item.mimeType), ["video/VP8", "video/rtx", "video/H264"], "the capability arrays remain untouched");
  assert.deepEqual(receiver.map(item => item.mimeType), ["video/AV1", "video/H264", "video/H264", "video/red", "video/rtx"], "receiver capability order stays intact");
});

test("H.264 preference favors common hardware-friendly packetization and baseline profiles", () => {
  const sender = [codec("video/H264")];
  const receiver = [
    codec("video/H264", "profile-level-id=4d0032;packetization-mode=1"),
    codec("video/H264", "profile-level-id=42e01f"),
    codec("video/H264", "profile-level-id=42e01f;packetization-mode=1"),
  ];

  const preferred = h264PreferredVideoCodecs(sender, receiver)!;
  assert.deepEqual(preferred.map(item => item.sdpFmtpLine), [
    "profile-level-id=42e01f;packetization-mode=1",
    "profile-level-id=4d0032;packetization-mode=1",
    "profile-level-id=42e01f",
  ]);
});
test("H.264 preference keeps constrained-baseline levels in the hardware-friendly tier",()=>{
  const sender=[codec("video/H264")];
  const receiver=[codec("video/H264","profile-level-id=4d0032;packetization-mode=1"),codec("video/H264","profile-level-id=42e00d;packetization-mode=1")];
  assert.equal(h264PreferredVideoCodecs(sender,receiver)![0]?.sdpFmtpLine,receiver[1]?.sdpFmtpLine);
});
test("H.264 preference selects the highest level within an equal constrained-baseline tier",()=>{
  const sender=[codec("video/H264")];
  const receiver=[codec("video/H264","profile-level-id=42e00d;packetization-mode=1"),codec("video/H264","profile-level-id=42e01f;packetization-mode=1"),codec("video/H264","profile-level-id=42e00b;packetization-mode=1")];
  assert.deepEqual(h264PreferredVideoCodecs(sender,receiver)!.map(item=>item.sdpFmtpLine),[
    "profile-level-id=42e01f;packetization-mode=1",
    "profile-level-id=42e00d;packetization-mode=1",
    "profile-level-id=42e00b;packetization-mode=1",
  ]);
});
test("H.264 preference parses padded and mixed-case fmtp parameters",()=>{
  const sender=[codec("video/H264")];
  const receiver=[codec("video/H264"," PROFILE-LEVEL-ID = 42E01F ; PACKETIZATION-MODE = 1 "),codec("video/H264","profile-level-id=4d0032;packetization-mode=1")];
  assert.equal(h264PreferredVideoCodecs(sender,receiver)![0]?.sdpFmtpLine,receiver[0]?.sdpFmtpLine);
});
test("H.264 preference trims capability MIME type before matching",()=>{
  const preferred=h264PreferredVideoCodecs([codec(" video/H264 ")],[codec(" video/H264 "),codec("video/VP9")])!;
  assert.equal(preferred[0]?.mimeType," video/H264 ");
});

test("H.264 preference is skipped when the sender or transceiver cannot support it", () => {
  assert.equal(h264PreferredVideoCodecs([codec("video/VP8")], [codec("video/H264")]), undefined);
  assert.equal(h264PreferredVideoCodecs(null, [codec("video/H264")]), undefined);
  assert.equal(h264PreferredVideoCodecs([codec("video/H264")], [codec("video/VP8")]), undefined);

  assert.equal(applyH264VideoCodecPreference({ setCodecPreferences: undefined }, [codec("video/H264")], []), false);
});

test("codec preference errors leave browser negotiation available", () => {
  const applied = applyH264VideoCodecPreference({
    setCodecPreferences() { throw new Error("synthetic unsupported runtime"); },
  }, [codec("video/H264")], [codec("video/VP8")]);
  assert.equal(applied, false);
});

test("malformed runtime codec MIME values are ignored without throwing", () => {
  const malformed = { mimeType: null, clockRate: 90_000 } as unknown as { mimeType: string; clockRate: number };
  assert.equal(h264PreferredVideoCodecs([codec("video/H264")], [malformed]), undefined);
  assert.equal(applyH264VideoCodecPreference({ setCodecPreferences() {} }, [codec("video/H264")], [malformed]), false);
});

test("null capability entries are ignored without aborting negotiation", () => {
  const preferred = h264PreferredVideoCodecs([codec("video/H264")], [null, codec("video/H264"), codec("video/VP8")] as never[]);
  assert.deepEqual(preferred?.map(item => item.mimeType), ["video/H264", "video/VP8"]);
});

test("malformed runtime fmtp values do not abort codec ordering", () => {
  const malformed = { mimeType: "video/H264", clockRate: 90_000, sdpFmtpLine: 42 } as unknown as { mimeType: string; clockRate: number; sdpFmtpLine: string };
  const preferred = h264PreferredVideoCodecs([codec("video/H264")], [malformed, codec("video/VP8")]);
  assert.equal(preferred?.[0], malformed);
});
