import assert from "node:assert/strict";
import test from "node:test";
import { captureFragmentShaderSource, captureUploadPlan, captureUploadPlanFromExtension } from "./captureUpload.ts";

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
