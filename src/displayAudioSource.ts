export function takeDisplayAudioTrack(stream: Pick<MediaStream, "getAudioTracks" | "getTracks">): MediaStreamTrack {
  const track = stream.getAudioTracks()[0];
  for (const extraTrack of stream.getTracks()) if (extraTrack !== track) extraTrack.stop();
  if (!track) throw new Error("display_audio_unavailable");
  return track;
}
