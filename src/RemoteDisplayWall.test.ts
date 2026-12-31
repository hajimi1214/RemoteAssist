import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const componentSource = readFileSync(new URL("./RemoteDisplayWall.tsx", import.meta.url), "utf8");
const appSource = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");

test("accepts slot, stream, label, and optional state as wall input", () => {
  for (const contract of [
    "export type RemoteDisplayWallItem = {",
    "slotId: string;",
    "stream: MediaStream | null;",
    "label: string;",
    "state?: string;",
    "displays: readonly RemoteDisplayWallItem[];",
  ]) assert.ok(componentSource.includes(contract), `missing contract: ${contract}`);
});

test("shows one live stream and reports omitted overflow with fixed text", () => {
  for (const contract of [
    "const MAX_VISIBLE_DISPLAYS = 1;",
    "liveDisplays.slice(0, MAX_VISIBLE_DISPLAYS)",
    "liveDisplays.length > MAX_VISIBLE_DISPLAYS",
    "const OMITTED_DISPLAY_STATUS = \"最多显示一个副屏；其余副屏已省略。\";",
    "{hasOmittedDisplays &&",
  ]) assert.ok(componentSource.includes(contract), `missing overflow behavior: ${contract}`);
});

test("drops ended or invalid streams and clears playback attachment", () => {
  for (const contract of [
    "display.state.trim().toLowerCase() === \"ended\"",
    "stream.active === false",
    "stream.getVideoTracks().some(track => track.readyState === \"live\")",
    "track.addEventListener(\"ended\", markEnded)",
    "stream.addEventListener(\"inactive\", markEnded)",
    "video.srcObject = display.stream",
    "video.srcObject = null",
  ]) assert.ok(componentSource.includes(contract), `missing stream lifecycle behavior: ${contract}`);
});

test("renders identifiers as text in a non-interactive video element", () => {
  assert.ok(componentSource.includes("aria-label={`${display.label}，只读副屏`}"));
  assert.ok(componentSource.includes("{display.label}（{display.slotId}）"));
  assert.ok(componentSource.includes("controls={false} tabIndex={-1}"));
  const videoStart=componentSource.indexOf("<video");
  const videoEnd=componentSource.indexOf(" />",videoStart);
  assert.ok(videoStart>=0&&videoEnd>videoStart);
  const videoElement=componentSource.slice(videoStart,videoEnd);
  for (const interaction of ["onClick=", "onKeyDown=", "onPointerDown="]) {
    assert.equal(videoElement.includes(interaction), false, `unexpected video interaction: ${interaction}`);
  }
  assert.equal(componentSource.includes("dangerouslySetInnerHTML"),false);
});

test("announces autoplay rejection and exposes an accessible manual playback action", () => {
  const autoplayRejection = /void video\.play\(\)\.then\(\(\) => \{\s*if \(active\) setPlaybackBlocked\(false\);\s*\}\)\.catch\(\(\) => \{\s*if \(active\) setPlaybackBlocked\(true\);\s*\}\);/.test(componentSource);
  const accessibleFallback = [
    '<p role="status" aria-live="polite">副屏视频被 WebView 阻止自动播放。</p>',
    '<button type="button" className="secondary-action" onClick={retryPlayback}>手动播放副屏画面</button>',
  ].every(contract => componentSource.includes(contract));
  assert.ok(autoplayRejection && accessibleFallback, "autoplay rejection must expose a live status and an accessible manual retry");
});

test("manual playback retry calls only video.play and is wired to the fallback button", () => {
  const retryStart = componentSource.indexOf("const retryPlayback = () => {");
  const retryEnd = componentSource.indexOf("\n  };", retryStart);
  const retryHandler = retryStart >= 0 && retryEnd > retryStart
    ? componentSource.slice(retryStart, retryEnd + 5).replace(/\s+/g, " " ).trim()
    : "";
  assert.equal(
    `${retryHandler} ${componentSource.includes("onClick={retryPlayback}")}`,
    "const retryPlayback = () => { const video = videoRef.current; if (!video) return; void video.play().then(() => setPlaybackBlocked(false)).catch(() => setPlaybackBlocked(true)); }; true",
    "manual retry must only retry local media playback and update its status",
  );
});

test("clears the playback-blocked status when the video starts playing", () => {
  assert.ok(componentSource.includes("onPlaying={() => setPlaybackBlocked(false)}"));
});

test("keeps a polite manual re-share status after the final secondary stream ends", () => {
  assert.ok(componentSource.includes("displayEnded || streamEnded"));
  assert.ok(componentSource.includes("副屏共享已结束。请主机重新选择副屏并手动重新共享后再观看。"));
  assert.ok(componentSource.includes("<p role=\"status\" aria-live=\"polite\">{displayEnded || streamEnded"));
  assert.ok(appSource.includes("remoteDisplayStreams.length>0||remoteDisplayStatus===\"ended\""));
  assert.ok(appSource.includes("displayEnded={remoteDisplayStatus===\"ended\"}"));
});

test("clears stale end status on a new share and resets it when the session ends", () => {
  assert.ok(componentSource.includes("setStreamEnded(false)"));
  assert.ok(appSource.includes("setRemoteDisplayStatus(\"idle\")"));
});
