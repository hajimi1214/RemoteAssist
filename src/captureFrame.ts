// Private native-to-WebView packet protocol. Pixels are uncompressed BGRA8 or NV12;
// every packet is validated before the caller mutates an existing GPU texture.
export const CAPTURE_FULL_V1 = 0x40000000;
export const CAPTURE_DELTA_V1 = 0x80000000;
export const CAPTURE_NV12_V1 = 0x20000000;
const maximumPixels = 33_177_600;
const maximumRects = 64;

export function shouldResyncCaptureFrame(error: unknown): boolean {
  return error instanceof Error && ["stale_capture_packet", "cursor_without_capture_baseline", "delta_without_capture_baseline", "invalid_capture_delta_sequence"].includes(error.message);
}

export type CapturePixelFormat = "bgra8" | "nv12";
export type CaptureBaseline = { width: number; height: number; sequence?: number; format?: CapturePixelFormat };
export type CaptureRect = { x: number; y: number; width: number; height: number; pixels: Uint8Array; chroma?: Uint8Array };
export type CaptureFrame = CaptureBaseline & { kind: "full" | "delta" | "cursor"; cursorX: number; cursorY: number; rects: CaptureRect[] };

function captureRect(raw: ArrayBuffer, offset: number, x: number, y: number, width: number, height: number, format: CapturePixelFormat): { rect: CaptureRect; nextOffset: number } {
  if(format==="nv12"&&(x%2!==0||y%2!==0||width%2!==0||height%2!==0))throw new Error("invalid_nv12_rect_alignment");
  const pixelsLength=width*height*(format==="nv12"?1:4);
  const chromaLength=format==="nv12"?pixelsLength/2:0;
  if(pixelsLength+chromaLength>raw.byteLength-offset)throw new Error("invalid_capture_rect");
  const pixels=new Uint8Array(raw,offset,pixelsLength);
  const chroma=format==="nv12"?new Uint8Array(raw,offset+pixelsLength,chromaLength):undefined;
  return {rect:{x,y,width,height,pixels,...(chroma?{chroma}:{})},nextOffset:offset+pixelsLength+chromaLength};
}

export function parseCaptureFrame(raw: ArrayBuffer, previous: CaptureBaseline | null, maximumTexture: number): CaptureFrame | null {
  if (raw.byteLength === 0) return null;
  if (raw.byteLength < 16 || raw.byteLength > 28 + maximumRects * 16 + maximumPixels * 4) throw new Error("invalid_capture_packet");
  const header = new DataView(raw), taggedWidth = header.getUint32(0, true);
  const flag = (taggedWidth & 0xc0000000) >>> 0;
  const format: CapturePixelFormat=(taggedWidth&CAPTURE_NV12_V1)!==0?"nv12":"bgra8";
  const width = taggedWidth & (format==="nv12"?0x1fffffff:0x3fffffff), height = header.getUint32(4, true);
  if (!width || !height || width > maximumTexture || height > maximumTexture || width * height > maximumPixels) throw new Error("invalid_capture_dimensions");
  if(format==="nv12"&&(width%2!==0||height%2!==0))throw new Error("invalid_nv12_dimensions");
  const common = { width, height, cursorX: header.getInt32(8, true), cursorY: header.getInt32(12, true) };
  if (flag === 0) {
    if (raw.byteLength === 16) {
      if (!previous || previous.width !== width || previous.height !== height) throw new Error("cursor_without_capture_baseline");
      return { ...common, kind: "cursor", sequence: previous.sequence, format: previous.format??"bgra8", rects: [] };
    }
    if (raw.byteLength !== 16 + width * height * 4) throw new Error("invalid_capture_full_length");
    const payload=captureRect(raw,16,0,0,width,height,format);
    if(payload.nextOffset!==raw.byteLength)throw new Error("invalid_capture_full_length");
    return { ...common, format, kind: "full", rects: [payload.rect] };
  }
  if (flag !== CAPTURE_FULL_V1 && flag !== (CAPTURE_DELTA_V1 >>> 0)) throw new Error("unknown_capture_packet");
  if (raw.byteLength < 20) throw new Error("invalid_capture_packet");
  const sequence = header.getUint32(16, true);
  if (sequence === 0 || (previous?.sequence != null && sequence <= previous.sequence)) throw new Error("stale_capture_packet");
  if (flag === CAPTURE_FULL_V1) {
    const payload=captureRect(raw,20,0,0,width,height,format);
    if(payload.nextOffset!==raw.byteLength)throw new Error("invalid_capture_full_length");
    return { ...common, sequence, format, kind: "full", rects: [payload.rect] };
  }
  if (raw.byteLength < 28 || !previous || previous.width !== width || previous.height !== height || previous.sequence == null) throw new Error("delta_without_capture_baseline");
  if((previous.format??"bgra8")!==format)throw new Error("delta_without_capture_baseline");
  const baseSequence = header.getUint32(20, true), count = header.getUint32(24, true);
  if (baseSequence !== previous.sequence || sequence !== baseSequence + 1 || count === 0 || count > maximumRects) throw new Error("invalid_capture_delta_sequence");
  const rects: CaptureRect[] = [];
  let offset = 28;
  for (let index = 0; index < count; index++) {
    if (offset + 16 > raw.byteLength) throw new Error("truncated_capture_rect");
    const x = header.getUint32(offset, true), y = header.getUint32(offset + 4, true), w = header.getUint32(offset + 8, true), h = header.getUint32(offset + 12, true);
    offset += 16;
    if (!w || !h || x >= width || y >= height || w > width - x || h > height - y) throw new Error("invalid_capture_rect");
    if (rects.some(rect => x < rect.x + rect.width && x + w > rect.x && y < rect.y + rect.height && y + h > rect.y)) throw new Error("overlapping_capture_rects");
    const payload=captureRect(raw,offset,x,y,w,h,format);
    rects.push(payload.rect);offset=payload.nextOffset;
  }
  if (offset !== raw.byteLength) throw new Error("trailing_capture_bytes");
  return { ...common, sequence, format, kind: "delta", rects };
}
