export function localPlaybackFrameRate(currentFrames: unknown, previousFrames: unknown, elapsedMs: unknown): number | undefined {
  if (!Number.isSafeInteger(currentFrames) || !Number.isSafeInteger(previousFrames) ||
      (currentFrames as number) < 0 || (previousFrames as number) < 0 ||
      (currentFrames as number) < (previousFrames as number) ||
      typeof elapsedMs !== "number" || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return;
  const fps = ((currentFrames as number) - (previousFrames as number)) * 1000 / elapsedMs;
  if (!Number.isFinite(fps)) return;
  const roundedFps = Math.round(fps * 10) / 10;
  return Number.isFinite(roundedFps) ? roundedFps : undefined;
}

export function localPlaybackDroppedFramePercent(
  currentTotalVideoFrames: unknown,
  previousTotalVideoFrames: unknown,
  currentDroppedFrames: unknown,
  previousDroppedFrames: unknown,
): number | undefined {
  if (![currentTotalVideoFrames, previousTotalVideoFrames, currentDroppedFrames, previousDroppedFrames].every(Number.isSafeInteger) ||
      (currentTotalVideoFrames as number) < (previousTotalVideoFrames as number) ||
      (currentDroppedFrames as number) < (previousDroppedFrames as number) ||
      (previousTotalVideoFrames as number) < 0 || (previousDroppedFrames as number) < 0) return;
  const totalVideoFrameDelta = (currentTotalVideoFrames as number) - (previousTotalVideoFrames as number);
  const droppedDelta = (currentDroppedFrames as number) - (previousDroppedFrames as number);
  if (!Number.isSafeInteger(totalVideoFrameDelta) || totalVideoFrameDelta <= 0 || droppedDelta > totalVideoFrameDelta) return;
  const percent = droppedDelta / totalVideoFrameDelta * 100;
  return Number.isFinite(percent) ? Math.round(percent * 10) / 10 : undefined;
}

export function localPlaybackSummary(totalFrames: unknown, droppedFrames: unknown, fps?: unknown): string | undefined {
  if (!Number.isSafeInteger(totalFrames) || !Number.isSafeInteger(droppedFrames) ||
      (totalFrames as number) < 0 || (droppedFrames as number) < 0 || (droppedFrames as number) > (totalFrames as number)) return;
  let fpsSummary = "";
  if (fps !== undefined) {
    if (typeof fps !== "number" || !Number.isFinite(fps) || fps < 0) return;
    const roundedFps = Math.round(fps * 10) / 10;
    if (!Number.isFinite(roundedFps)) return;
    fpsSummary = "本地呈现 " + roundedFps.toFixed(1) + " FPS";
  }
  if (totalFrames === 0) {
    return fpsSummary ? "本地尚无可用呈现帧统计；" + fpsSummary : "本地尚无可用呈现帧统计。";
  }
  const total = totalFrames as number;
  const dropped = droppedFrames as number;
  const dropPercent = Math.round((dropped / total) * 1000) / 10;
  const summary = "本地呈现 " + total + " 帧；丢帧 " + dropped + "（" + dropPercent + "%）";
  return fpsSummary ? summary + "；" + fpsSummary : summary;
}
