export type SharedDisplaySummary = {
  name: string;
  width: number;
  height: number;
  isPrimary: boolean;
};

export function normalizeSharedDisplaySummary(value: unknown): SharedDisplaySummary | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const display = value as Record<string, unknown>;
  if (typeof display.name !== "string" || display.name.length > 256 ||
      !Number.isSafeInteger(display.width) || (display.width as number) < 1 || (display.width as number) > 65_535 ||
      !Number.isSafeInteger(display.height) || (display.height as number) < 1 || (display.height as number) > 65_535 ||
      typeof display.isPrimary !== "boolean") return undefined;
  return {
    name: display.name.replace(/[\u0000-\u001f\u007f]/g, " ").trim(),
    width: display.width as number,
    height: display.height as number,
    isPrimary: display.isPrimary,
  };
}
