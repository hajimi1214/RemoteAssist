export interface BgraTextureFormatExtension {
  BGRA_EXT?: number;
}

export interface CaptureUploadPlan {
  format: number;
  swizzleChannels: boolean;
}

export function captureUploadPlan(rgbaFormat: number, bgraExtension: BgraTextureFormatExtension | null): CaptureUploadPlan {
  const bgraFormat = bgraExtension?.BGRA_EXT;
  if (typeof bgraFormat === "number" && Number.isInteger(bgraFormat) && bgraFormat > 0) {
    return { format: bgraFormat, swizzleChannels: false };
  }
  return { format: rgbaFormat, swizzleChannels: true };
}

export function captureFragmentShaderSource(source: string, plan: CaptureUploadPlan): string {
  return plan.swizzleChannels ? source : source.replaceAll("vec4(c.b,c.g,c.r,1.)", "vec4(c.rgb,1.)");
}
