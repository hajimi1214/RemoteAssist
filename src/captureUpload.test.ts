import assert from "node:assert/strict";
import test from "node:test";
import { captureFragmentShaderSource, captureTextureLayout, captureUploadPlan, captureUploadPlanFromExtension } from "./captureUpload.ts";

test("capture allocates full dimensions only for active pixel planes", () => {
  assert.deepEqual(captureTextureLayout("bgra8", 3840, 2160), {
    bgra: { width: 3840, height: 2160 }, luma: { width: 1, height: 1 }, chroma: { width: 1, height: 1 },
  });
  assert.deepEqual(captureTextureLayout("nv12", 3840, 2160), {
    bgra: { width: 1, height: 1 }, luma: { width: 3840, height: 2160 }, chroma: { width: 1920, height: 1080 },
  });
});

test("texture layouts preserve odd BGRA dimensions and reset unused planes on format switches", () => {
  assert.deepEqual(captureTextureLayout("bgra8", 1279, 719).bgra, { width: 1279, height: 719 });
  const yuv = captureTextureLayout("nv12", 1280, 720);
  const bgra = captureTextureLayout("bgra8", 1280, 720);
  assert.deepEqual(yuv.chroma, { width: 640, height: 360 });
  assert.deepEqual(bgra.chroma, { width: 1, height: 1 });
  assert.deepEqual(bgra.bgra, { width: 1280, height: 720 });
  assert.deepEqual(captureTextureLayout("nv12", 1280, 720), yuv);
});

test("NV12 layout rejects odd or non-positive dimensions before GPU allocation", () => {
  assert.throws(() => captureTextureLayout("nv12", 1279, 720), /invalid_nv12_dimensions/);
  assert.throws(() => captureTextureLayout("nv12", 1280, 719), /invalid_nv12_dimensions/);
  assert.throws(() => captureTextureLayout("bgra8", 0, 720), /invalid_capture_dimensions/);
  assert.throws(() => captureTextureLayout("bgra8", 1280.5, 720), /invalid_capture_dimensions/);
});

test("uses the BGRA texture format without shader swizzling when the extension is valid", () => {
  assert.deepEqual(captureUploadPlan(0x1908, { BGRA_EXT: 0x80e1 }), {
    format: 0x80e1,
    swizzleChannels: false,
  });
});

test("falls back to RGBA upload and shader swizzling when BGRA is unavailable", () => {
  assert.deepEqual(captureUploadPlan(0x1908, null), {
    format: 0x1908,
    swizzleChannels: true,
  });
  assert.deepEqual(captureUploadPlan(0x1908, { BGRA_EXT: Number.NaN }), {
    format: 0x1908,
    swizzleChannels: true,
  });
  assert.deepEqual(captureUploadPlan(0x1908, { BGRA_EXT: 0x1234 }), {
    format: 0x1908,
    swizzleChannels: true,
  });
});

test("removes shader channel reversal only for BGRA upload", () => {
  const source = "vec4 outputColor=nv12?c:(swizzle?vec4(c.b,c.g,c.r,1.):vec4(c.rgb,1.));";
  const bgraPlan = captureUploadPlan(0x1908, { BGRA_EXT: 0x80e1 });
  const rgbaPlan = captureUploadPlan(0x1908, null);

  assert.equal(captureFragmentShaderSource(source, bgraPlan), "vec4 outputColor=nv12?c:vec4(c.rgb,1.);");
  assert.equal(captureFragmentShaderSource(source, rgbaPlan), source);
});

test("leaves separated NV12-like fragments unchanged instead of rewriting unrelated shader code",()=>{
  const source="vec4 c=texture2D(frame,uv);void unrelated(){c=vec4(y+1.5748*cr,y-.187324*cb-.468124*cr,y+1.8556*cb,1.);}vec4 outputColor=";
  const plan=captureUploadPlan(0x1908,{BGRA_EXT:0x80e1});
  assert.equal(captureFragmentShaderSource(source,plan),source);
});

test("format-aware shader sampling skips the inactive BGRA plane for NV12 frames",()=>{
  const source="void main(){vec4 c=texture2D(frame,uv);if(nv12){float y=(texture2D(luma,uv).r*255.-16.)/219.;vec4 uvSample=texture2D(chroma,uv);float cb=(uvSample.r*255.-128.)/224.;float cr=(uvSample.a*255.-128.)/224.;c=vec4(y+1.5748*cr,y-.187324*cb-.468124*cr,y+1.8556*cb,1.);}vec4 outputColor=nv12?c:(swizzle?vec4(c.b,c.g,c.r,1.):vec4(c.rgb,1.));}";
  const sampling=captureFragmentShaderSource(source,captureUploadPlan(0x1908,null));
  assert.match(sampling,/if\(nv12\)\{float y=\(texture2D\(luma,uv\)\.r\*255\.-16\.\)\/219\.;vec4 uvSample=texture2D\(chroma,uv\)/);
  assert.match(sampling,/\}else\{c=texture2D\(frame,uv\);\}vec4 outputColor=/);
  assert.doesNotMatch(sampling,/void main\(\)\{vec4 c=texture2D\(frame,uv\);if\(nv12\)/);
});

test("a throwing WebGL extension query falls back to RGBA without aborting capture setup", () => {
  assert.deepEqual(captureUploadPlanFromExtension(0x1908, () => {
    throw new Error("synthetic extension query failure");
  }), {
    format: 0x1908,
    swizzleChannels: true,
  });
});
