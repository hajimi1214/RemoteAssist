export type DamageRect = { x: number; y: number; width: number; height: number };
export type CaptureCursor = { x: number; y: number } | null;

export function visibleCaptureCursor(x: number, y: number, width: number, height: number): CaptureCursor {
  return x >= 0 && y >= 0 && x < width && y < height ? { x, y } : null;
}

/** The shader composites a 12×20 pointer over the unmodified desktop texture. */
export function captureDamage(patches: readonly DamageRect[], before: CaptureCursor, after: CaptureCursor, width: number, height: number): DamageRect[] {
  const pointerChanged = before?.x !== after?.x || before?.y !== after?.y;
  const rects: DamageRect[] = patches.map(({x, y, width, height}) => ({x, y, width, height}));
  if (pointerChanged) for (const point of [before, after]) {
    if (!point) continue;
    // One extra pixel on each side accommodates shader precision at the edge.
    const x = Math.max(0, point.x - 1), y = Math.max(0, point.y - 1);
    rects.push({x, y, width: Math.min(width, point.x + 13) - x, height: Math.min(height, point.y + 21) - y});
  }
  return mergeContainedDamageRects(rects);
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
