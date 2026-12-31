export function localPlaybackFrameRate(currentFrames: unknown, previousFrames: unknown, elapsedMs: unknown): number | undefined {
  if (!Number.isSafeInteger(currentFrames) || !Number.isSafeInteger(previousFrames) ||
      (currentFrames as number) < 0 || (previousFrames as number) < 0 ||
      (currentFrames as number) < (previousFrames as number) ||
      typeof elapsedMs !== "number" || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return;
  const fps = ((currentFrames as number) - (previousFrames as number)) * 1000 / elapsedMs;
  return Number.isFinite(fps) ? Math.round(fps * 10) / 10 : undefined;
}

export function localPlaybackSummary(totalFrames: unknown, droppedFrames: unknown, fps?: unknown): string | undefined {
  if (!Number.isSafeInteger(totalFrames) || !Number.isSafeInteger(droppedFrames) ||
      (totalFrames as number) < 0 || (droppedFrames as number) < 0 || (droppedFrames as number) > (totalFrames as number)) return;
  if (totalFrames === 0) return "本地尚无可用呈现帧统计。";
  const total = totalFrames as number;
  const dropped = droppedFrames as number;
  const dropPercent = Math.round((dropped / total) * 1000) / 10;
  const fpsSummary = typeof fps === "number" && Number.isFinite(fps) && fps >= 0
    ? "；本地呈现 " + fps.toFixed(1) + " FPS"
    : "";
  return "本地呈现 " + total + " 帧；丢帧 " + dropped + "（" + dropPercent + "%）" + fpsSummary;
}
