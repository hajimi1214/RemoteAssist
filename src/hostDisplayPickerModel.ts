export type HostDisplayPickerDisplay = {
  id: string;
  name: string;
  width: number;
  height: number;
  isPrimary: boolean;
};

export type HostDisplayPickerSelection = HostDisplayPickerDisplay & { inputEpoch: number };
export type HostSharedDisplaySlot = { slotId: string; displayEpoch: number; display: HostDisplayPickerDisplay };

export type HostDisplayPickerList = {
  displays: HostDisplayPickerDisplay[];
  selectedId: string;
};

const MAX_HOST_DISPLAYS = 16;
const MAX_HOST_DISPLAY_ID_LENGTH = 128;
const MAX_HOST_DISPLAY_NAME_LENGTH = 256;
const MAX_HOST_DISPLAY_DIMENSION = 65_535;

function validDisplayDimension(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_HOST_DISPLAY_DIMENSION;
}

export function normalizeHostDisplayPickerList(value: unknown): HostDisplayPickerList | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.displays) || record.displays.length > MAX_HOST_DISPLAYS || typeof record.selectedId !== "string") return undefined;
  const displays: HostDisplayPickerDisplay[] = [];
  const ids = new Set<string>();
  for (const item of record.displays) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const display = item as Record<string, unknown>;
    const width = display.width;
    const height = display.height;
    if (typeof display.id !== "string" || display.id.length === 0 || display.id.length > MAX_HOST_DISPLAY_ID_LENGTH || display.id !== display.id.trim() || ids.has(display.id) ||
        typeof display.name !== "string" || display.name.length > MAX_HOST_DISPLAY_NAME_LENGTH ||
        !validDisplayDimension(width) || !validDisplayDimension(height) ||
        typeof display.isPrimary !== "boolean") return undefined;
    ids.add(display.id);
    displays.push({id:display.id,name:display.name,width,height,isPrimary:display.isPrimary});
  }
  if (record.selectedId && !ids.has(record.selectedId)) return undefined;
  return {displays,selectedId:record.selectedId};
}

export function normalizeHostDisplayPickerSelection(value: unknown, expectedId?: string): HostDisplayPickerSelection | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (expectedId !== undefined && record.id !== expectedId) return undefined;
  const inputEpoch = record.inputEpoch;
  if (!Number.isSafeInteger(inputEpoch) || (inputEpoch as number) < 1 || (inputEpoch as number) > 0xffff_ffff) return undefined;
  const list = normalizeHostDisplayPickerList({ displays: [record], selectedId: record.id });
  if (!list || list.displays.length !== 1) return undefined;
  return { ...list.displays[0], inputEpoch: inputEpoch as number };
}

export function normalizeHostSharedDisplaySlot(value: unknown, expectedId?: string): HostSharedDisplaySlot | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const identity = normalizeHostSharedDisplayIdentity(record);
  if (!identity) return undefined;
  const displays = normalizeHostDisplayPickerList({ displays: [record.display], selectedId: (record.display as Record<string, unknown> | null)?.id });
  if (!displays || displays.displays.length !== 1 || expectedId !== undefined && displays.displays[0].id !== expectedId) return undefined;
  return { ...identity, display: displays.displays[0] };
}

export function normalizeHostSharedDisplayIdentity(value: unknown): Pick<HostSharedDisplaySlot, "slotId" | "displayEpoch"> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const displayEpoch = record.displayEpoch;
  if (typeof record.slotId !== "string" || record.slotId.length === 0 || record.slotId.length > 64 ||
      /[\u0000-\u001f\u007f]/u.test(record.slotId) || !Number.isSafeInteger(displayEpoch) ||
      (displayEpoch as number) < 1 || (displayEpoch as number) > 0xffff_ffff) return undefined;
  return { slotId: record.slotId, displayEpoch: displayEpoch as number };
}

export function hostDisplaySelectionFailureMessage(error: unknown): string {
  if (error === "display_switch_limit" || error instanceof Error && error.message === "display_switch_limit")
    return "本次连接的显示器切换已达上限；当前共享画面和控制保持不变。请结束后手动重新连接再切换，不会自动重连。";
  return "切换或远端画面确认失败；为避免输入落到未确认的显示器，控制已停止。请重新进入设备；不会自动重连。";
}
