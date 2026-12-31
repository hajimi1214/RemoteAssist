import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source=readFileSync(new URL("./HostVoiceShare.tsx",import.meta.url),"utf8");
const installStart=source.indexOf("async function installVoiceTrack(");
const installEnd=source.indexOf("async function start()",installStart);
const installSource=source.slice(installStart,installEnd);
const muteHandlerStart=installSource.indexOf("const onMute = () => {");
const muteHandlerEnd=installSource.indexOf('track.addEventListener("ended", onEnded',muteHandlerStart);
const muteHandlerSource=installSource.slice(muteHandlerStart,muteHandlerEnd);

test("host voice UI reports a temporarily muted source without switching it",()=>{
  assert.ok(installSource.includes('track.addEventListener("mute", onMute)'));
  assert.ok(installSource.includes('track.addEventListener("unmute", onUnmute)'));
  assert.ok(installSource.includes("等待同一音频来源恢复，不会自动切换设备或来源。"));
  assert.ok(installSource.includes("setSourceTemporarilyMuted(true)"));
  assert.ok(muteHandlerStart>=0&&muteHandlerEnd>muteHandlerStart);
  assert.equal(muteHandlerSource.includes("setVoiceSource("),false);
});

test("host voice track recovery is generation guarded, respects manual mute, and cleans listeners",()=>{
  assert.equal((installSource.match(/generation.current !== operation/g)??[]).length>=3,true);
  assert.ok(installSource.includes("const resumedMessage = !track.enabled"));
  assert.ok(installSource.includes('retrySource === "display"'));
  assert.ok(installSource.includes('retrySource === "system"'));
  assert.ok(installSource.includes("setMessage(resumedMessage)"));
  assert.ok(installSource.includes('track.removeEventListener("mute", onMute)'));
  assert.ok(installSource.includes('track.removeEventListener("unmute", onUnmute)'));
  assert.ok(installSource.includes("setSourceTemporarilyMuted(false)"));
});

test("host input-device refresh reports an unlisted active microphone without switching it",()=>{
  assert.ok(source.includes("activeMicrophoneIsMissing(activeMicrophoneIdRef.current, choices)"));
  assert.ok(source.includes("audioSourceRef.current === \"microphone\""));
  assert.ok(source.includes("activeMicrophoneMissing && <p className=\"field-hint\" role=\"status\" aria-live=\"polite\">"));
  assert.ok(source.includes("不会自动切换。</p>}"));
});

test("remote output device changes report unavailable routes without automatic fallback",()=>{
  const outputStart=source.indexOf("const onDeviceChange = () => {",source.indexOf("export function RemoteVoicePlayback"));
  const outputEnd=source.indexOf("mediaDevices?.addEventListener?.(\"devicechange\", onDeviceChange)",outputStart);
  assert.ok(outputStart>=0&&outputEnd>outputStart);
  const handler=source.slice(outputStart,outputEnd);
  assert.ok(handler.includes("activeAudioOutputIsMissing(selectedDeviceId, devices)"));
  assert.ok(handler.includes("setOutputDeviceUnavailable(unavailable)"));
  assert.ok(handler.includes("outputSelectionGeneration.current"));
  assert.ok(handler.includes("outputDeviceRefreshGeneration.current"));
  assert.ok(handler.includes("outputDeviceIdRef.current !== selectedDeviceId"));
  assert.equal(handler.includes("setOutputDevice("),false);
  assert.ok(source.includes("当前选择的音频输出未出现在可用列表中"));
});
