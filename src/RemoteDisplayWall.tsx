import { useCallback, useEffect, useRef, useState } from "react";
import { MAX_SHARED_DISPLAY_STREAMS } from "./sharedDisplayLimits.ts";
import { localPlaybackSummary } from "./localPlaybackMetrics.ts";
import "./remoteDisplayWall.css";

export type RemoteDisplayWallItem = {
  slotId: string;
  stream: MediaStream | null;
  label: string;
  state?: string;
};

export type RemoteDisplayWallProps = {
  displays: readonly RemoteDisplayWallItem[];
  displayEnded?: boolean;
};

type LiveRemoteDisplayWallItem = RemoteDisplayWallItem & {
  stream: MediaStream;
};

const MAX_VISIBLE_DISPLAYS = MAX_SHARED_DISPLAY_STREAMS;
const OMITTED_DISPLAY_STATUS = "最多同时显示两块副屏；其余副屏已省略。";

function isLiveDisplay(display: RemoteDisplayWallItem): display is LiveRemoteDisplayWallItem {
  if (typeof display.slotId !== "string" || typeof display.label !== "string") return false;
  if (typeof display.state === "string" && display.state.trim().toLowerCase() === "ended") return false;

  const stream = display.stream;
  if (!stream || typeof stream.getVideoTracks !== "function" || stream.active === false) return false;

  try {
    return stream.getVideoTracks().some(track => track.readyState === "live");
  } catch {
    return false;
  }
}

type RemoteDisplayTileProps = {
  display: LiveRemoteDisplayWallItem;
  onStreamEnded: (stream: MediaStream) => void;
};

function RemoteDisplayTile({ display, onStreamEnded }: RemoteDisplayTileProps) {
  const figureRef = useRef<HTMLElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const playbackAttemptRef = useRef(0);
  const [playbackBlocked, setPlaybackBlocked] = useState(false);
  const [fullscreenFailed, setFullscreenFailed] = useState(false);
  const [localFullscreenActive, setLocalFullscreenActive] = useState(false);
  const [localMetrics, setLocalMetrics] = useState("本地呈现统计不可用。");

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    let active = true;
    const playWhenVisible = () => {
      const attempt = ++playbackAttemptRef.current;
      if (document.visibilityState === "hidden") {
        video.pause();
        return;
      }
      void video.play().then(() => {
        if (active && attempt === playbackAttemptRef.current && videoRef.current === video) setPlaybackBlocked(false);
      }).catch(() => {
        if (active && attempt === playbackAttemptRef.current && videoRef.current === video) setPlaybackBlocked(true);
      });
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        playbackAttemptRef.current++;
        video.pause();
        return;
      }
      playWhenVisible();
    };
    setPlaybackBlocked(false);
    video.srcObject = display.stream;
    document.addEventListener("visibilitychange", onVisibilityChange);
    playWhenVisible();
    return () => {
      active = false;
      playbackAttemptRef.current++;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      video.pause();
      if (video.srcObject === display.stream) video.srcObject = null;
    };
  }, [display.stream]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const sample = () => {
      if (document.visibilityState === "hidden" || typeof video.getVideoPlaybackQuality !== "function") return;
      try {
        const quality = video.getVideoPlaybackQuality();
        setLocalMetrics(localPlaybackSummary(quality.totalVideoFrames, quality.droppedVideoFrames) ?? "本地呈现统计不可用。");
      } catch {
        setLocalMetrics("本地呈现统计不可用。");
      }
    };
    sample();
    const timer = window.setInterval(sample, 2_000);
    const onVisibilityChange = () => { if (document.visibilityState === "visible") sample(); };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [display.stream]);

  const retryPlayback = () => {
    const video = videoRef.current;
    if (!video) return;
    const attempt = ++playbackAttemptRef.current;
    if (document.visibilityState === "hidden") {
      video.pause();
      return;
    }
    void video.play().then(() => {
      if (attempt === playbackAttemptRef.current && videoRef.current === video) setPlaybackBlocked(false);
    }).catch(() => {
      if (attempt === playbackAttemptRef.current && videoRef.current === video) setPlaybackBlocked(true);
    });
  };

  const enterLocalFullscreen = () => {
    const figure = figureRef.current;
    if (!figure || document.fullscreenElement) return;
    void figure.requestFullscreen().then(() => setFullscreenFailed(false)).catch(() => setFullscreenFailed(true));
  };

  useEffect(() => {
    const stream = display.stream;
    const tracks = stream.getVideoTracks();
    const markEnded = () => onStreamEnded(stream);

    if (!stream.active || !tracks.some(track => track.readyState === "live")) {
      markEnded();
      return;
    }

    const liveTracks = tracks.filter(track => track.readyState === "live");
    for (const track of liveTracks) track.addEventListener("ended", markEnded);
    stream.addEventListener("inactive", markEnded);

    return () => {
      for (const track of liveTracks) track.removeEventListener("ended", markEnded);
      stream.removeEventListener("inactive", markEnded);
    };
  }, [display.stream, onStreamEnded]);

  useEffect(() => {
    const updateFullscreenState = () => setLocalFullscreenActive(document.fullscreenElement === figureRef.current);
    document.addEventListener("fullscreenchange", updateFullscreenState);
    updateFullscreenState();
    return () => document.removeEventListener("fullscreenchange", updateFullscreenState);
  }, []);

  return <figure ref={figureRef} className="remote-display-tile">
    <video ref={videoRef} autoPlay muted playsInline controls={false} tabIndex={-1} aria-label={`${display.label}，只读副屏`} onPlaying={() => setPlaybackBlocked(false)} />
    {playbackBlocked && <p role="status" aria-live="polite">副屏视频被 WebView 阻止自动播放。</p>}
    {playbackBlocked && <button type="button" className="secondary-action" onClick={retryPlayback}>手动播放副屏画面</button>}
    <p className="remote-display-local-metrics" aria-live="off">{localMetrics}（仅本机 WebView 统计，不代表网络丢包）</p>
    <figcaption>{display.label}（{display.slotId}）{display.state && <span> · {display.state}</span>} <button type="button" className="link-button" disabled={Boolean(document.fullscreenElement) && !localFullscreenActive} onClick={enterLocalFullscreen}>{localFullscreenActive ? "正在本地全屏观看（按 Esc 退出）" : "本地全屏观看"}</button></figcaption>
    {fullscreenFailed && <p role="status" aria-live="polite">WebView 未允许副屏进入本地全屏；当前共享和主屏控制未改变。</p>}
  </figure>;
}

export function RemoteDisplayWall({ displays, displayEnded = false }: RemoteDisplayWallProps) {
  const endedStreams = useRef(new WeakSet<MediaStream>());
  const [streamEnded, setStreamEnded] = useState(false);
  const markStreamEnded = useCallback((stream: MediaStream) => {
    if (endedStreams.current.has(stream)) return;
    endedStreams.current.add(stream);
    setStreamEnded(true);
  }, []);

  useEffect(() => {
    if (displays.some(display => isLiveDisplay(display) && !endedStreams.current.has(display.stream))) {
      setStreamEnded(false);
    }
  }, [displays]);

  const liveDisplays = displays.filter(isLiveDisplay).filter(display => !endedStreams.current.has(display.stream));
  const visibleDisplays = liveDisplays.slice(0, MAX_VISIBLE_DISPLAYS);
  const hasOmittedDisplays = liveDisplays.length > MAX_VISIBLE_DISPLAYS;

  return <section className="remote-display-wall" aria-label="远程副屏">
    {visibleDisplays.map(display => <RemoteDisplayTile key={display.slotId} display={display} onStreamEnded={markStreamEnded} />)}
    {visibleDisplays.length === 0 && <p role="status" aria-live="polite">{displayEnded || streamEnded ? "副屏共享已结束。请主机重新选择副屏并手动重新共享后再观看。" : "暂无可观看的副屏。"}</p>}
    {hasOmittedDisplays && <p role="status" aria-live="polite">{OMITTED_DISPLAY_STATUS}</p>}
  </section>;
}
