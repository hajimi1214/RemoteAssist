export type DamageRect = { x: number; y: number; width: number; height: number };
export type CaptureCursor = { x: number; y: number } | null;
type DamageMergeCandidate = { first: number; second: number; extraPixels: number };

const maxDamageDraws = 16;
const maxExtraDamageRatio = 0.005;
const maxExtraPixelsPerMerge = 16;

export function visibleCaptureCursor(x: number, y: number, width: number, height: number): CaptureCursor {
  return x >= 0 && y >= 0 && x < width && y < height ? { x, y } : null;
}

/** The shader composites a 12×20 pointer over the unmodified desktop texture. */
export function captureDamage(patches: readonly DamageRect[], before: CaptureCursor, after: CaptureCursor, width: number, height: number, drawBudget = maxDamageDraws): readonly DamageRect[] {
  const pointerChanged = before?.x !== after?.x || before?.y !== after?.y;
  const maximumDraws = Number.isSafeInteger(drawBudget) && drawBudget > 0 ? Math.min(maxDamageDraws, drawBudget) : maxDamageDraws;
  if (!pointerChanged && patches.length <= maximumDraws && !hasMergeableDamageRects(patches)) return patches;
  const rects: DamageRect[] = [...patches];
  if (pointerChanged) for (const point of [before, after]) {
    if (!point) continue;
    // One extra pixel on each side accommodates shader precision at the edge.
    const x = Math.max(0, point.x - 1), y = Math.max(0, point.y - 1);
    rects.push({x, y, width: Math.min(width, point.x + 13) - x, height: Math.min(height, point.y + 21) - y});
  }
  const mergeBudget = Math.floor(width * height * maxExtraDamageRatio);
  const merged = mergeContainedDamageRects(rects, mergeBudget);
  return reduceDamageDrawCalls(merged.rects, width, height, maximumDraws, merged.remainingExtraPixels);
}

function hasMergeableDamageRects(rects: readonly DamageRect[]): boolean {
  for (let index = 0; index < rects.length; index++) {
    for (let candidate = index + 1; candidate < rects.length; candidate++) {
      const first = rects[index], second = rects[candidate];
      if (damageMergeExtraPixels(first, second) <= maxExtraPixelsPerMerge) return true;
    }
  }
  return false;
}

function reduceDamageDrawCalls(rects: DamageRect[], width: number, height: number, maximumDraws: number, extraPixelBudget: number): DamageRect[] {
  const regions: Array<DamageRect | undefined> = [...rects];
  const candidates: DamageMergeCandidate[] = [];
  const compare = (first: DamageMergeCandidate, second: DamageMergeCandidate) =>
    first.extraPixels - second.extraPixels || first.first - second.first || first.second - second.second;
  const push = (candidate: DamageMergeCandidate) => {
    let index = candidates.length;
    candidates.push(candidate);
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (compare(candidates[parent], candidate) <= 0) break;
      candidates[index] = candidates[parent];
      index = parent;
    }
    candidates[index] = candidate;
  };
  const heapify = () => {
    for (let start = Math.floor(candidates.length / 2) - 1; start >= 0; start--) {
      const candidate = candidates[start];
      let index = start;
      while (true) {
        const left = index * 2 + 1;
        if (left >= candidates.length) break;
        const right = left + 1;
        const child = right < candidates.length && compare(candidates[right], candidates[left]) < 0 ? right : left;
        if (compare(candidates[child], candidate) >= 0) break;
        candidates[index] = candidates[child];
        index = child;
      }
      candidates[index] = candidate;
    }
  };
  const pop = (): DamageMergeCandidate | undefined => {
    const first = candidates[0];
    const last = candidates.pop();
    if (!first || !last || candidates.length === 0) return first;
    let index = 0;
    while (true) {
      const left = index * 2 + 1;
      if (left >= candidates.length) break;
      const right = left + 1;
      const child = right < candidates.length && compare(candidates[right], candidates[left]) < 0 ? right : left;
      if (compare(candidates[child], last) >= 0) break;
      candidates[index] = candidates[child];
      index = child;
    }
    candidates[index] = last;
    return first;
  };
  const addCandidate = (first: number, second: number, initial = false) => {
    const firstRect = regions[first], secondRect = regions[second];
    if (!firstRect || !secondRect) return;
    const extraPixels = damageMergeExtraPixels(firstRect, secondRect);
    if (extraPixels <= extraPixelBudget) {
      const candidate = { first, second, extraPixels };
      if (initial) candidates.push(candidate);
      else push(candidate);
    }
  };
  for (let first = 0; first < regions.length; first++) {
    for (let second = first + 1; second < regions.length; second++) addCandidate(first, second, true);
  }
  heapify();
  let activeCount = regions.length;
  while (activeCount > maximumDraws && candidates.length > 0) {
    const candidate = pop()!;
    if (candidate.extraPixels > extraPixelBudget) break;
    const firstRect = regions[candidate.first], secondRect = regions[candidate.second];
    if (!firstRect || !secondRect) continue;
    const bounds = damageBounds(firstRect, secondRect);
    regions[candidate.first] = undefined;
    regions[candidate.second] = undefined;
    const mergedIndex = regions.length;
    regions.push(bounds);
    activeCount--;
    extraPixelBudget -= candidate.extraPixels;
    for (let index = 0; index < mergedIndex; index++) if (regions[index]) addCandidate(index, mergedIndex);
  }
  return regions.filter((region): region is DamageRect => region !== undefined);
}

function damageBounds(first: DamageRect, second: DamageRect): DamageRect {
  const x = Math.min(first.x, second.x), y = Math.min(first.y, second.y);
  const right = Math.max(first.x + first.width, second.x + second.width);
  const bottom = Math.max(first.y + first.height, second.y + second.height);
  return { x, y, width: right - x, height: bottom - y };
}

function damageMergeExtraPixels(first: DamageRect, second: DamageRect): number {
  const left = Math.min(first.x, second.x), top = Math.min(first.y, second.y);
  const width = Math.max(first.x + first.width, second.x + second.width) - left;
  const height = Math.max(first.y + first.height, second.y + second.height) - top;
  const overlapWidth = Math.max(0, Math.min(first.x + first.width, second.x + second.width) - Math.max(first.x, second.x));
  const overlapHeight = Math.max(0, Math.min(first.y + first.height, second.y + second.height) - Math.max(first.y, second.y));
  const unionArea = first.width * first.height + second.width * second.height - overlapWidth * overlapHeight;
  return Math.max(0, width * height - unionArea);
}

function mergeContainedDamageRects(rects: DamageRect[], extraPixelBudget: number): { rects: DamageRect[]; remainingExtraPixels: number } {
  const remaining = [...rects];
  let merged = true;
  while (merged && extraPixelBudget >= 0) {
    merged = false;
    for (let index = 0; index < remaining.length && !merged; index++) {
      for (let candidate = index + 1; candidate < remaining.length; candidate++) {
        const combined = mergedDamageRect(remaining[index], remaining[candidate], extraPixelBudget);
        if (combined) {
          remaining[index] = combined.rect;
          extraPixelBudget -= combined.extraPixels;
          remaining.splice(candidate, 1);
          merged = true;
          break;
        }
      }
    }
  }
  return { rects: remaining, remainingExtraPixels: extraPixelBudget };
}

function mergedDamageRect(first: DamageRect, second: DamageRect, extraPixelBudget: number): { rect: DamageRect; extraPixels: number } | undefined {
  const extraPixels = damageMergeExtraPixels(first, second);
  if (extraPixels > maxExtraPixelsPerMerge || extraPixels > extraPixelBudget) return undefined;
  return { rect: damageBounds(first, second), extraPixels };
}

export function damageScissor(rect: DamageRect, height: number): [number, number, number, number] {
  return [rect.x, height - rect.y - rect.height, rect.width, rect.height];
}
