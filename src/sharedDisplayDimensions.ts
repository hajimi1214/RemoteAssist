export type SharedDisplayDimensions = {
  width: number;
  height: number;
};

export function normalizeSharedDisplayDimensions(value: unknown): SharedDisplayDimensions | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const dimensions = value as Record<string, unknown>;
  if (!Number.isSafeInteger(dimensions.width) || (dimensions.width as number) < 1 || (dimensions.width as number) > 65_535 ||
      !Number.isSafeInteger(dimensions.height) || (dimensions.height as number) < 1 || (dimensions.height as number) > 65_535) return undefined;
  return { width: dimensions.width as number, height: dimensions.height as number };
}
