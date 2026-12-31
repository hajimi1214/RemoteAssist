export function localPlaybackSummary(totalFrames: unknown, droppedFrames: unknown): string | undefined {
  if (!Number.isSafeInteger(totalFrames) || !Number.isSafeInteger(droppedFrames) ||
      (totalFrames as number) < 0 || (droppedFrames as number) < 0 || (droppedFrames as number) > (totalFrames as number)) return;
  if (totalFrames === 0) return "本地尚无可用呈现帧统计。";
  const total = totalFrames as number;
  const dropped = droppedFrames as number;
  const dropPercent = Math.round((dropped / total) * 1000) / 10;
  return "本地呈现 " + total + " 帧；丢帧 " + dropped + "（" + dropPercent + "%）";
}
