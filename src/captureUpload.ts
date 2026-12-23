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
  if (![width, height].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error("invalid_capture_dimensions");
  if (format === "nv12" && (width % 2 !== 0 || height % 2 !== 0)) throw new Error("invalid_nv12_dimensions");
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
  const nv12SamplingBlock="vec4 c=texture2D(frame,uv);if(nv12){float y=(texture2D(luma,uv).r*255.-16.)/219.;vec4 uvSample=texture2D(chroma,uv);float cb=(uvSample.r*255.-128.)/224.;float cr=(uvSample.a*255.-128.)/224.;c=vec4(y+1.5748*cr,y-.187324*cb-.468124*cr,y+1.8556*cb,1.);}vec4 outputColor=";
  const optimizedNv12SamplingBlock="vec4 c=vec4(0.,0.,0.,1.);if(nv12){float y=(texture2D(luma,uv).r*255.-16.)/219.;vec4 uvSample=texture2D(chroma,uv);float cb=(uvSample.r*255.-128.)/224.;float cr=(uvSample.a*255.-128.)/224.;c=vec4(y+1.5748*cr,y-.187324*cb-.468124*cr,y+1.8556*cb,1.);}else{c=texture2D(frame,uv);}vec4 outputColor=";
  const optimizedSource=source.replace(nv12SamplingBlock,optimizedNv12SamplingBlock);
  if(plan.swizzleChannels)return optimizedSource;
  return optimizedSource
    .replaceAll("vec4(c.b,c.g,c.r,1.)", "vec4(c.rgb,1.)")
    .replace("nv12?c:(swizzle?vec4(c.rgb,1.):vec4(c.rgb,1.))", "nv12?c:vec4(c.rgb,1.)");
}
