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
  const swizzle = "vec4(c.b,c.g,c.r,1.)";
  const source = swizzle + ";" + swizzle;
  const bgraPlan = captureUploadPlan(0x1908, { BGRA_EXT: 0x80e1 });
  const rgbaPlan = captureUploadPlan(0x1908, null);

  assert.equal(captureFragmentShaderSource(source, bgraPlan), "vec4(c.rgb,1.);vec4(c.rgb,1.)");
  assert.equal(captureFragmentShaderSource(source, rgbaPlan), source);
});

test("a throwing WebGL extension query falls back to RGBA without aborting capture setup", () => {
  assert.deepEqual(captureUploadPlanFromExtension(0x1908, () => {
    throw new Error("synthetic extension query failure");
  }), {
    format: 0x1908,
    swizzleChannels: true,
  });
});
