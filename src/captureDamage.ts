export type DamageRect = { x: number; y: number; width: number; height: number };
export type CaptureCursor = { x: number; y: number } | null;
type DamageRegion = DamageRect & { sourceArea: number };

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
  const remaining = [...rects];
  let extraPixelBudget = Math.floor(width * height * maxExtraDamageRatio);
  while (remaining.length > maximumDraws && extraPixelBudget > 0) {
    const candidates: { first: number; second: number; bounds: DamageRect; extraPixels: number }[] = [];
    for (let first = 0; first < remaining.length; first++) {
      for (let second = first + 1; second < remaining.length; second++) {
        const firstRect=remaining[first],secondRect=remaining[second];
        const x=Math.min(firstRect.x,secondRect.x),y=Math.min(firstRect.y,secondRect.y);
        const right=Math.max(firstRect.x+firstRect.width,secondRect.x+secondRect.width);
        const bottom=Math.max(firstRect.y+firstRect.height,secondRect.y+secondRect.height);
        const width=right-x,height=bottom-y;
        const sourceArea=firstRect.width*firstRect.height+secondRect.width*secondRect.height;
        const extraPixels=Math.max(0,width*height-sourceArea);
        if(extraPixels<=extraPixelBudget)candidates.push({first,second,bounds:{x,y,width,height},extraPixels});
      }
    }
    if (!candidates.length) break;
    candidates.sort((first, second) => first.extraPixels - second.extraPixels);
    const mergedIndices = new Set<number>();
    const mergedRects: DamageRect[] = [];
    for (const candidate of candidates) {
      if (mergedIndices.has(candidate.first) || mergedIndices.has(candidate.second) || candidate.extraPixels > extraPixelBudget) continue;
      mergedIndices.add(candidate.first);
      mergedIndices.add(candidate.second);
      mergedRects.push(candidate.bounds);
      extraPixelBudget -= candidate.extraPixels;
      if (remaining.length - mergedIndices.size + mergedRects.length <= maximumDraws) break;
    }
    if (!mergedRects.length) break;
    const next = remaining.filter((_rect, index) => !mergedIndices.has(index));
    next.push(...mergedRects);
    remaining.splice(0, remaining.length, ...next);
  }
  return remaining;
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
