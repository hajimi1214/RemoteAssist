export function isCurrentLiveDisplayTrack(stream: MediaStream, expectedTrack: MediaStreamTrack): boolean {
  if (stream.active === false || expectedTrack.readyState !== "live") return false;
  try {
    return stream.getVideoTracks().some(track => track === expectedTrack && track.readyState === "live");
  } catch {
    return false;
  }
}

export function safeVideoFrameCount(read: () => number): number | undefined {
  try {
    const count = read();
    return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
  } catch {
    return undefined;
  }
}
