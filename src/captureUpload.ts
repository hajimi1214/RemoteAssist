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
  const nv12SampleStart="vec4 c=texture2D(frame,uv);if(nv12){";
  const nv12SampleEnd="c=vec4(y+1.5748*cr,y-.187324*cb-.468124*cr,y+1.8556*cb,1.);}vec4 outputColor=";
  const optimizedSource=source.includes(nv12SampleStart)&&source.includes(nv12SampleEnd)
    ?source.replace(nv12SampleStart,"vec4 c=vec4(0.,0.,0.,1.);if(nv12){")
      .replace(nv12SampleEnd,"c=vec4(y+1.5748*cr,y-.187324*cb-.468124*cr,y+1.8556*cb,1.);}else{c=texture2D(frame,uv);}vec4 outputColor=")
    :source;
  return plan.swizzleChannels ? optimizedSource : optimizedSource.replaceAll("vec4(c.b,c.g,c.r,1.)", "vec4(c.rgb,1.)");
}
