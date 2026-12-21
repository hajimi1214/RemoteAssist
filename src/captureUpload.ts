import type { CapturePixelFormat } from "./captureFrame.ts";

export interface BgraTextureFormatExtension {
  BGRA_EXT?: number;
}

export const BGRA_TEXTURE_FORMAT = 0x80e1;

export interface CaptureUploadPlan {
  format: number;
  swizzleChannels: boolean;
}

export function captureTextureLayout(format: CapturePixelFormat, width: number, height: number) {
  return format === "nv12"
    ? { bgra: { width: 1, height: 1 }, luma: { width, height }, chroma: { width: width / 2, height: height / 2 } }
    : { bgra: { width, height }, luma: { width: 1, height: 1 }, chroma: { width: 1, height: 1 } };
}

export function captureUploadPlan(rgbaFormat: number, bgraExtension: BgraTextureFormatExtension | null): CaptureUploadPlan {
  const bgraFormat = bgraExtension?.BGRA_EXT;
  if (bgraFormat === BGRA_TEXTURE_FORMAT) {
    return { format: bgraFormat, swizzleChannels: false };
  }
  return { format: rgbaFormat, swizzleChannels: true };
}

export function captureUploadPlanFromExtension(
  rgbaFormat: number,
  readExtension: () => BgraTextureFormatExtension | null,
): CaptureUploadPlan {
  try {
    return captureUploadPlan(rgbaFormat, readExtension());
  } catch {
    return captureUploadPlan(rgbaFormat, null);
  }
}

export function captureFragmentShaderSource(source: string, plan: CaptureUploadPlan): string {
  return plan.swizzleChannels ? source : source.replaceAll("vec4(c.b,c.g,c.r,1.)", "vec4(c.rgb,1.)");
}
