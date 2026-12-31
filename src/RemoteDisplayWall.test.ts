import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const componentSource = readFileSync(new URL("./RemoteDisplayWall.tsx", import.meta.url), "utf8");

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

test("provides an explicit manual playback retry when WebView autoplay is rejected", () => {
  for (const contract of [
    "void video.play().then(() => {",
    "if (active) setPlaybackBlocked(true);",
    "onPlaying={() => setPlaybackBlocked(false)}",
    "副屏视频被 WebView 阻止自动播放。",
    "onClick={retryPlayback}",
    "void video.play().then(() => setPlaybackBlocked(false)).catch(() => setPlaybackBlocked(true))",
  ]) assert.ok(componentSource.includes(contract), `missing playback fallback contract: ${contract}`);
  assert.ok(componentSource.includes("手动播放副屏画面"));
});
