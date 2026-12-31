export const SECONDARY_DISPLAY_VIEWPORT_THRESHOLD = 0.1;

export function isSecondaryDisplayViewportVisible(isIntersecting: unknown, intersectionRatio: unknown): boolean {
  return isIntersecting === true && typeof intersectionRatio === "number" && Number.isFinite(intersectionRatio) &&
    intersectionRatio >= SECONDARY_DISPLAY_VIEWPORT_THRESHOLD;
}

export function hasFreshSecondaryDisplayFrame(
  previousPresentedFrames: number | undefined,
  currentPresentedFrames: number | undefined,
  previousMediaTime: number | undefined,
  currentMediaTime: number | undefined,
): boolean {
  if (previousPresentedFrames !== undefined && currentPresentedFrames !== undefined) {
    return currentPresentedFrames > previousPresentedFrames;
  }
  return previousMediaTime !== undefined && currentMediaTime !== undefined &&
    Number.isFinite(previousMediaTime) && Number.isFinite(currentMediaTime) && currentMediaTime > previousMediaTime + 0.001;
}
