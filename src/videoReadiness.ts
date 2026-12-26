export const FIRST_FRAME_TIMEOUT_MS = 10_000;
export const FIRST_FRAME_TIMEOUT_MESSAGE = "尚未收到电脑画面，请检查电脑端是否仍在共享及双方网络；可以继续等待，或断开后重试";

export type VideoReadiness = "idle" | "waiting" | "ready" | "timed-out";

export async function requestVideoPlayback(video: Pick<HTMLMediaElement, "play">): Promise<boolean> {
  try {
    await video.play();
    return true;
  } catch {
    return false;
  }
}

export function requestVideoPlaybackWhenMetadata(video: HTMLVideoElement, onResult: (played: boolean) => void): () => void {
  let active = true;
  let requested = false;
  let observedSource = video.srcObject;
  let sourceGeneration = 0;
  const requestPlayback = () => {
    if (!active || video.srcObject === null || video.readyState < 1) return;
    if (video.srcObject !== observedSource) { observedSource = video.srcObject; requested = false; sourceGeneration++; }
    if (requested) return;
    requested = true;
    const requestGeneration = sourceGeneration;
    void requestVideoPlayback(video).then(played => {
      if (active && requestGeneration === sourceGeneration && video.srcObject === observedSource) {
        try { onResult(played); } catch {}
      }
    });
  };
  video.addEventListener("loadedmetadata", requestPlayback);
  requestPlayback();
  return () => {
    active = false;
    video.removeEventListener("loadedmetadata", requestPlayback);
  };
}

export function watchForFirstVideoFrame(video: HTMLVideoElement, onFrame: () => void): () => void {
  const frameVideo = video as HTMLVideoElement & {
    requestVideoFrameCallback?: (callback: () => void) => number;
    cancelVideoFrameCallback?: (handle: number) => void;
  };
  let stopped = false;
  let callbackHandle: number | undefined;
  let usingLoadedDataFallback = false;
  let observedSource = video.srcObject;
  const hasDimensions = () => video.videoWidth > 0 && video.videoHeight > 0;
  const notifyFrame = () => { try { onFrame(); } catch {} };
  const stop = () => {
    stopped = true;
    if (callbackHandle !== undefined) {
      try { frameVideo.cancelVideoFrameCallback?.(callbackHandle); } catch {}
    }
    video.removeEventListener("loadeddata", onLoadedData);
  };
  const onLoadedData = () => {
    if (stopped) return;
    if (video.srcObject !== observedSource) {
      observedSource = video.srcObject;
      if (video.readyState < 2 || !hasDimensions()) return;
    }
    if (video.readyState >= 2 && hasDimensions()) {
      stop();
      notifyFrame();
    }
  };
  const useLoadedDataFallback = () => {
    if (stopped || usingLoadedDataFallback) return;
    usingLoadedDataFallback = true;
    video.addEventListener("loadeddata", onLoadedData);
    onLoadedData();
  };

  if (video.readyState >= 2 && hasDimensions()) {
    stop();
    notifyFrame();
    return stop;
  }

  if (frameVideo.requestVideoFrameCallback) {
    const onVideoFrame = () => {
      if (stopped) return;
      if (video.srcObject !== observedSource) {
        observedSource = video.srcObject;
        try { callbackHandle = frameVideo.requestVideoFrameCallback!(onVideoFrame); }
        catch { useLoadedDataFallback(); }
        return;
      }
      if (hasDimensions()) {
        stop();
        notifyFrame();
      } else {
        try { callbackHandle = frameVideo.requestVideoFrameCallback!(onVideoFrame); }
        catch { useLoadedDataFallback(); }
      }
    };
    try { callbackHandle = frameVideo.requestVideoFrameCallback(onVideoFrame); }
    catch { useLoadedDataFallback(); }
  } else {
    video.addEventListener("loadeddata", onLoadedData);
    onLoadedData();
  }

  return stop;
}

export function createVideoReadiness(onChange: (state: VideoReadiness) => void) {
  let generation = 0;
  let state: VideoReadiness = "idle";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const notify = (next: VideoReadiness) => { try { onChange(next); } catch {} };

  function clearTimer() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  return {
    getState() {
      return state;
    },
    isCurrent(current: number) {
      return generation === current && state !== "idle";
    },
    start() {
      clearTimer();
      const current = ++generation;
      state = "waiting";
      notify(state);
      timer = setTimeout(() => {
        if (generation !== current || state !== "waiting") return;
        state = "timed-out";
        notify(state);
      }, FIRST_FRAME_TIMEOUT_MS);
      return current;
    },
    markReady(current: number) {
      if (generation !== current || state === "idle" || state === "ready") return false;
      clearTimer();
      state = "ready";
      notify(state);
      return true;
    },
    stop() {
      clearTimer();
      generation++;
      state = "idle";
    }
  };
}
