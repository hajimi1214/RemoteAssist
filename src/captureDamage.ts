export type DamageRect = { x: number; y: number; width: number; height: number };
export type CaptureCursor = { x: number; y: number } | null;
type DamageRegion = DamageRect & { sourceArea: number };
type DamageMergeCandidate = { first: number; second: number; extraPixels: number };

const maxDamageDraws = 16;
const maxExtraDamageRatio = 0.005;
const maxExtraPixelsPerMerge = 4;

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
  return reduceDamageDrawCalls(mergeContainedDamageRects(rects), width, height, maximumDraws);
}

function hasMergeableDamageRects(rects: readonly DamageRect[]): boolean {
  for (let index = 0; index < rects.length; index++) {
    for (let candidate = index + 1; candidate < rects.length; candidate++) {
      const first = rects[index], second = rects[candidate];
      const left = Math.min(first.x, second.x), top = Math.min(first.y, second.y);
      const right = Math.max(first.x + first.width, second.x + second.width);
      const bottom = Math.max(first.y + first.height, second.y + second.height);
      const extraPixels = Math.max(0, (right - left) * (bottom - top) -
        first.width * first.height - second.width * second.height);
      if (extraPixels <= maxExtraPixelsPerMerge) return true;
    }
  }
  return false;
}

function reduceDamageDrawCalls(rects: DamageRect[], width: number, height: number, maximumDraws: number): DamageRect[] {
  const regions: Array<DamageRegion | undefined> = rects.map(damageRegion);
  const candidates: DamageMergeCandidate[] = [];
  let extraPixelBudget = Math.floor(width * height * maxExtraDamageRatio);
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
    const bounds = damageBounds(firstRect, secondRect);
    const extraPixels = Math.max(0, bounds.width * bounds.height - firstRect.sourceArea - secondRect.sourceArea);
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
    regions.push({ ...bounds, sourceArea: firstRect.sourceArea + secondRect.sourceArea });
    activeCount--;
    extraPixelBudget -= candidate.extraPixels;
    for (let index = 0; index < mergedIndex; index++) if (regions[index]) addCandidate(index, mergedIndex);
  }
  return regions.filter((region): region is DamageRegion => region !== undefined)
    .map(({ x, y, width, height }) => ({ x, y, width, height }));
}

function damageBounds(first: DamageRect, second: DamageRect): DamageRect {
  const x = Math.min(first.x, second.x), y = Math.min(first.y, second.y);
  const right = Math.max(first.x + first.width, second.x + second.width);
  const bottom = Math.max(first.y + first.height, second.y + second.height);
  return { x, y, width: right - x, height: bottom - y };
}

function damageRegion(rect: DamageRect): DamageRegion {
  return { ...rect, sourceArea: rect.width * rect.height };
}

function canMergeDamageRects(first: DamageRegion, second: DamageRegion): boolean {
  const bounds = damageBounds(first, second);
  return Math.max(0, bounds.width * bounds.height - first.sourceArea - second.sourceArea) <= maxExtraPixelsPerMerge;
}

function mergeContainedDamageRects(rects: DamageRect[]): DamageRect[] {
  const remaining = rects.map(damageRegion);
  let merged = true;
  while (merged) {
    merged = false;
    for (let index = 0; index < remaining.length && !merged; index++) {
      for (let candidate = index + 1; candidate < remaining.length; candidate++) {
        const combined = mergedDamageRect(remaining[index], remaining[candidate]);
        if (combined) {
          remaining[index] = combined;
          remaining.splice(candidate, 1);
          merged = true;
          break;
        }
      }
    }
  }
  return remaining.map(({x,y,width,height})=>({x,y,width,height}));
}

function mergedDamageRect(first: DamageRegion, second: DamageRegion): DamageRegion | undefined {
  if (!canMergeDamageRects(first, second)) return undefined;
  return {...damageBounds(first, second),sourceArea:first.sourceArea+second.sourceArea};
}

export function damageScissor(rect: DamageRect, height: number): [number, number, number, number] {
  return [rect.x, height - rect.y - rect.height, rect.width, rect.height];
}
