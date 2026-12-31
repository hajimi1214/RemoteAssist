export function isCurrentLiveDisplayTrack(stream: MediaStream, expectedTrack: MediaStreamTrack): boolean {
  if (stream.active === false || expectedTrack.readyState !== "live") return false;
  try {
    return stream.getVideoTracks().some(track => track === expectedTrack && track.readyState === "live");
  } catch {
    return false;
  }
}
