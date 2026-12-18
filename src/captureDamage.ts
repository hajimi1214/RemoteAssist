export type DamageRect = { x: number; y: number; width: number; height: number };
export type CaptureCursor = { x: number; y: number } | null;

const maxDamageDraws = 16;
const maxExtraDamageRatio = 0.005;

export function visibleCaptureCursor(x: number, y: number, width: number, height: number): CaptureCursor {
  return x >= 0 && y >= 0 && x < width && y < height ? { x, y } : null;
}

/** The shader composites a 12×20 pointer over the unmodified desktop texture. */
export function captureDamage(patches: readonly DamageRect[], before: CaptureCursor, after: CaptureCursor, width: number, height: number): readonly DamageRect[] {
  const pointerChanged = before?.x !== after?.x || before?.y !== after?.y;
  if (!pointerChanged && patches.length <= maxDamageDraws && !hasMergeableDamageRects(patches)) return patches;
  const rects: DamageRect[] = [...patches];
  if (pointerChanged) for (const point of [before, after]) {
    if (!point) continue;
    // One extra pixel on each side accommodates shader precision at the edge.
    const x = Math.max(0, point.x - 1), y = Math.max(0, point.y - 1);
    rects.push({x, y, width: Math.min(width, point.x + 13) - x, height: Math.min(height, point.y + 21) - y});
  }
  return reduceDamageDrawCalls(mergeContainedDamageRects(rects), width, height);
}

function hasMergeableDamageRects(rects: readonly DamageRect[]): boolean {
  for (let index = 0; index < rects.length; index++) {
    for (let candidate = index + 1; candidate < rects.length; candidate++) {
      const first = rects[index], second = rects[candidate];
      const x = Math.min(first.x, second.x), y = Math.min(first.y, second.y);
      const right = Math.max(first.x + first.width, second.x + second.width);
      const bottom = Math.max(first.y + first.height, second.y + second.height);
      const touches = first.x <= second.x + second.width && second.x <= first.x + first.width &&
        first.y <= second.y + second.height && second.y <= first.y + first.height;
      if (touches && (right - x) * (bottom - y) <= first.width * first.height + second.width * second.height) return true;
    }
  }
  return false;
}

function reduceDamageDrawCalls(rects: DamageRect[], width: number, height: number): DamageRect[] {
  const remaining = [...rects];
  let extraPixelBudget = Math.floor(width * height * maxExtraDamageRatio);
  while (remaining.length > maxDamageDraws && extraPixelBudget > 0) {
    const candidates: { first: number; second: number; bounds: DamageRect; extraPixels: number }[] = [];
    for (let first = 0; first < remaining.length; first++) {
      for (let second = first + 1; second < remaining.length; second++) {
        const bounds = damageBounds(remaining[first], remaining[second]);
        const sourceArea = remaining[first].width * remaining[first].height + remaining[second].width * remaining[second].height;
        const extraPixels = Math.max(0, bounds.width * bounds.height - sourceArea);
        if (extraPixels <= extraPixelBudget) candidates.push({ first, second, bounds, extraPixels });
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
      if (remaining.length - mergedIndices.size + mergedRects.length <= maxDamageDraws) break;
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

function mergeContainedDamageRects(rects: DamageRect[]): DamageRect[] {
  const remaining = [...rects];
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
  return remaining;
}

function mergedDamageRect(first: DamageRect, second: DamageRect): DamageRect | undefined {
  const x = Math.min(first.x, second.x), y = Math.min(first.y, second.y);
  const right = Math.max(first.x + first.width, second.x + second.width);
  const bottom = Math.max(first.y + first.height, second.y + second.height);
  const combinedWidth = right - x, combinedHeight = bottom - y;
  const firstArea = first.width * first.height, secondArea = second.width * second.height;
  const touches = first.x <= second.x + second.width && second.x <= first.x + first.width &&
    first.y <= second.y + second.height && second.y <= first.y + first.height;
  if (!touches || combinedWidth * combinedHeight > firstArea + secondArea) return undefined;
  return {x, y, width: combinedWidth, height: combinedHeight};
}

export function damageScissor(rect: DamageRect, height: number): [number, number, number, number] {
  return [rect.x, height - rect.y - rect.height, rect.width, rect.height];
}
