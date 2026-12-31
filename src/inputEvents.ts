import { invoke } from "@tauri-apps/api/core";
import { mapVideoPoint } from "./pointerMapping.ts";
import { PointerOrder } from "./inputSequence.ts";
import { validRemoteText } from "./mobileInput.ts";
import { isQualityMode } from "./qualityMode.ts";
import { clampGameDelta, validGameDelta } from "./gameInput.ts";
import { MAX_CLIPBOARD_TRANSFER_BYTES, MAX_CLIPBOARD_TRANSFER_MESSAGE_BYTES, MAX_CLIPBOARD_TRANSFER_REQUEST_ID, validClipboardTransferText } from "./clipboardTransfer.ts";

export type InputEventType =
  | "mouse_move"
  | "mouse_relative"
  | "mouse_down"
  | "mouse_up"
  | "mouse_wheel"
  | "key_down"
  | "key_up"
  | "text_input"
  | "clipboard_text"
  | "quality_mode"
  | "release_all"
  | "ping"
  | "pong"
  | "disconnect";

export interface RemoteInputEvent {
  type: InputEventType;
  sessionToken: string;
  ts: number;
  sequence?: number;
  presentationVisible?: boolean;
  requestKeyFrame?: boolean;
  presentationStall?: boolean;
  presentationIntervalP95Ms?: number;
  presentationIntervalP99Ms?: number;
  presentationIntervalMaxMs?: number;
  payload?: Record<string, unknown>;
}

const maxInputMessageBytes = 16 * 1024;
const maxClockSkewMs = 30_000;
export const LEGACY_WHEEL_DELTA_LIMIT = 120;
export const MAX_WHEEL_DELTA = 4096;
const reliableInputRateReserve = 15;
export const MAX_PENDING_NATIVE_EVENTS = 256;
export const MAX_INPUT_EVENTS_PER_SECOND = 1_000;
export const POINTER_GEOMETRY_CACHE_MS = 16;

type PointerGeometry = Pick<DOMRect, "left" | "top" | "width" | "height">;

const pointerGeometryCache = new WeakMap<HTMLVideoElement, { capturedAt: number; rect: PointerGeometry }>();

function pointerGeometry(element: HTMLVideoElement, forceFresh: boolean): PointerGeometry {
  const now = performance.now();
  const cached = pointerGeometryCache.get(element);
  if (!forceFresh && cached && now >= cached.capturedAt && now - cached.capturedAt < POINTER_GEOMETRY_CACHE_MS) {
    return cached.rect;
  }
  const measured = element.getBoundingClientRect();
  const rect: PointerGeometry = {
    left: measured.left,
    top: measured.top,
    width: measured.width,
    height: measured.height,
  };
  pointerGeometryCache.set(element, { capturedAt: now, rect });
  return rect;
}
const utf8 = new TextEncoder();
const validInputTypes = new Set<string>([
  "mouse_move", "mouse_relative", "mouse_down", "mouse_up", "mouse_wheel",
  "key_down", "key_up", "text_input", "clipboard_text", "quality_mode", "release_all",
  "ping", "pong", "disconnect",
]);
const hostPauseBlockedInputTypes = new Set<InputEventType>(["mouse_move", "mouse_relative", "mouse_down", "mouse_up", "mouse_wheel", "key_down", "key_up", "text_input"]);

export class InputEventGate {
  private hits: number[] = [];
  private nonPriorityHits: number[] = [];
  private lastClipboardTextAt?: number;
  private readonly pointerOrder = new PointerOrder();
  private readonly expectedSessionToken: string;
  private readonly isAuthorized: () => boolean;
  private readonly maxPerSecond: number;
  private readonly deliver: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  private readonly monotonicNow: () => number;
  private deliveryTail: Promise<void> = Promise.resolve();
  private pendingNativeEvents = 0;
  private overflowRevocationStarted = false;
  private disconnected = false;
  private suspended = false;
  private hostPaused = false;
  private suspensionPromise?: Promise<void>;
  private pendingPointerEvent?: RemoteInputEvent;
  private pointerDrain?: Promise<void>;

  constructor(
    expectedSessionToken: string,
    isAuthorized: () => boolean,
    maxPerSecond = 120,
    deliver: (command: string, args?: Record<string, unknown>) => Promise<unknown> = invoke,
    monotonicNow: () => number = () => performance.now()
  ) {
    this.expectedSessionToken=expectedSessionToken;this.isAuthorized=isAuthorized;
    this.maxPerSecond=Number.isSafeInteger(maxPerSecond)&&maxPerSecond>0?Math.min(maxPerSecond,MAX_INPUT_EVENTS_PER_SECOND):120;
    this.deliver=deliver;this.monotonicNow=monotonicNow;
  }

  suspend(): Promise<void> {
    if (this.suspended && this.suspensionPromise) return this.suspensionPromise;
    this.suspended = true;
    this.pendingPointerEvent = undefined;
    this.pointerOrder.suspend();
    this.suspensionPromise = this.deliverInOrder("release_remote_inputs", { sessionToken: this.expectedSessionToken }, true, true).then(() => undefined);
    return this.suspensionPromise;
  }

  async setHostPaused(paused: boolean): Promise<void> {
    if (this.disconnected) throw new Error("input_not_authorized");
    if (this.hostPaused === paused) return;
    this.hostPaused = paused;
    this.pendingPointerEvent = undefined;
    if (paused) {
      this.pointerOrder.suspend();
      await this.deliverInOrder("release_remote_inputs", { sessionToken: this.expectedSessionToken }, true, true);
      return;
    }
    if (!this.suspended) this.pointerOrder.resume();
  }

  async accept(raw: unknown, onClipboardText?: (text: string, requestId: number) => void): Promise<void> {
    if (this.disconnected) throw new Error("input_not_authorized");
    const event = this.parse(raw);
    if (this.suspended && !["release_all", "ping", "pong", "quality_mode", "disconnect"].includes(event.type)) {
      throw new Error("input_suspended");
    }
    if (this.hostPaused && hostPauseBlockedInputTypes.has(event.type)) throw new Error("input_host_paused");
    if (event.type === "quality_mode") return;
    if (event.type === "ping") {
      await this.deliverInOrder("renew_input_lease", { sessionToken: event.sessionToken });
      return;
    }
    if (event.type === "pong") {
      return;
    }
    if (event.type === "clipboard_text") {
      await this.deliverInOrder("renew_input_lease", { sessionToken: event.sessionToken }, true, false, () => {
        if (this.disconnected || !this.isAuthorized()) throw new Error("input_not_authorized");
        onClipboardText?.(event.payload!.text as string,event.payload!.requestId as number);
      });
      return;
    }
    if (event.type === "disconnect") {
      this.disconnected = true;
      this.pendingPointerEvent = undefined;
      this.pointerOrder.suspend();
      await this.deliverInOrder("clear_input_authorization", undefined, false);
      return;
    }
    if (event.type === "release_all") {
      this.pendingPointerEvent = undefined;
      await this.deliverInOrder("release_remote_inputs", { sessionToken: event.sessionToken }, true, true);
      this.suspended = false;
      this.suspensionPromise = undefined;
      if (!this.hostPaused) this.pointerOrder.resume();
      return;
    }
    if (event.type === "mouse_move" || event.type === "mouse_relative") {
      return this.enqueuePointerEvent(event);
    }
    if (["mouse_down", "mouse_up", "text_input", "disconnect"].includes(event.type)) {
      this.pendingPointerEvent = undefined;
    }
    await this.deliverInOrder("send_input_event", { event });
  }

  private enqueuePointerEvent(event: RemoteInputEvent): Promise<void> {
    const pending = this.pendingPointerEvent;
    if (event.type === "mouse_relative" && pending?.type === "mouse_relative") {
      const pendingPayload = pending.payload ?? {};
      const nextPayload = event.payload ?? {};
      this.pendingPointerEvent = {
        ...event,
        payload: {
          ...nextPayload,
          dx: clampGameDelta(Number(pendingPayload.dx) + Number(nextPayload.dx)),
          dy: clampGameDelta(Number(pendingPayload.dy) + Number(nextPayload.dy)),
        },
      };
    } else {
      this.pendingPointerEvent = event;
    }
    if (!this.pointerDrain) {
      this.pointerDrain = this.drainPointerEvents().finally(() => {
        this.pointerDrain = undefined;
      });
    }
    return this.pointerDrain;
  }

  private async drainPointerEvents(): Promise<void> {
    while (this.pendingPointerEvent) {
      const event = this.pendingPointerEvent;
      this.pendingPointerEvent = undefined;
      await this.deliverInOrder("send_input_event", { event });
    }
  }

  private deliverInOrder(command: string, args?: Record<string, unknown>, requiresLiveAuthorization = true, releaseBarrier = false, afterDelivery?: () => void): Promise<unknown> {
    const eventType = args?.event && typeof args.event === "object"
      ? (args.event as RemoteInputEvent).type
      : undefined;
    const releaseEdge = releaseBarrier || eventType === "key_up" || eventType === "mouse_up" || eventType === "release_all";
    if (this.pendingNativeEvents >= MAX_PENDING_NATIVE_EVENTS && releaseEdge) {
      // Under an extreme native IPC backlog, release all held inputs immediately
      // and revoke the lease instead of dropping a key/button release.
      if (this.overflowRevocationStarted) return Promise.reject(new Error("input_delivery_backlogged"));
      this.overflowRevocationStarted = true;
      this.disconnected = true;
      this.suspended = true;
      this.pendingPointerEvent = undefined;
      this.pointerOrder.suspend();
      return this.deliver("release_remote_inputs", { sessionToken: this.expectedSessionToken })
        .catch(() => undefined)
        .then(() => this.deliver("clear_input_authorization"))
        .then(() => {
          throw new Error("input_delivery_backlogged");
        });
    }
    if (this.pendingNativeEvents >= MAX_PENDING_NATIVE_EVENTS && command !== "clear_input_authorization") {
      return Promise.reject(new Error("input_delivery_backlogged"));
    }
    this.pendingNativeEvents++;
    const delivery = this.deliveryTail.catch(() => undefined).then(async () => {
      if (requiresLiveAuthorization && !this.isAuthorized()) throw new Error("input_not_authorized");
      if (this.hostPaused && eventType && hostPauseBlockedInputTypes.has(eventType as InputEventType)) throw new Error("input_host_paused");
      const result = await this.deliver(command, args);
      afterDelivery?.();
      return result;
    });
    this.deliveryTail = delivery.then(() => undefined, () => undefined);
    return delivery.finally(() => { this.pendingNativeEvents--; });
  }

  private parse(raw: unknown): RemoteInputEvent {
    const encoded = JSON.stringify(raw);
    const clipboardText = raw && typeof raw === "object" && (raw as Record<string, unknown>).type === "clipboard_text";
    const maxMessageBytes = clipboardText ? MAX_CLIPBOARD_TRANSFER_MESSAGE_BYTES : maxInputMessageBytes;
    if (!encoded || utf8.encode(encoded).byteLength > maxMessageBytes) {
      throw new Error("input_message_too_large");
    }
    if (!this.isAuthorized()) {
      throw new Error("input_not_authorized");
    }
    if (!raw || typeof raw !== "object") {
      throw new Error("invalid_input_event");
    }
    const event = raw as RemoteInputEvent;
    if (!validType(event.type) || event.sessionToken !== this.expectedSessionToken) {
      throw new Error("invalid_input_token_or_type");
    }
    if (!Number.isFinite(event.ts) || Math.abs(Date.now() - event.ts) > maxClockSkewMs) {
      throw new Error("invalid_input_timestamp");
    }
    validatePayload(event);
    if (!this.pointerOrder.canAccept(event.type, event.sequence)) throw new Error("stale_pointer_event");
    if (event.type === "clipboard_text") this.checkClipboardTextRate();
    else if (!["key_up", "mouse_up", "release_all", "ping", "pong"].includes(event.type)) {
      const priority=["key_down","mouse_down","text_input"].includes(event.type);
      this.checkRate(priority);
    }
    if (!this.pointerOrder.accept(event.type, event.sequence)) throw new Error("stale_pointer_event");
    return event;
  }

  private checkRate(priority:boolean): void {
    const sampledNow = this.monotonicNow();
    const now = Number.isFinite(sampledNow) && sampledNow >= 0 ? sampledNow : performance.now();
    const expire=(events:number[])=>{
      let write=0;
      for(const seen of events)if(now-seen<1000)events[write++]=seen;
      events.length=write;
    };
    expire(this.hits);
    expire(this.nonPriorityHits);
    if (this.hits.length >= this.maxPerSecond) {
      throw new Error("input_rate_limited");
    }
    const reserved=Math.min(reliableInputRateReserve,Math.max(0,this.maxPerSecond-1));
    if(!priority&&this.nonPriorityHits.length>=this.maxPerSecond-reserved)throw new Error("input_rate_limited");
    this.hits.push(now);
    if(!priority)this.nonPriorityHits.push(now);
  }

  private checkClipboardTextRate(): void {
    const sampledNow = this.monotonicNow();
    const now = Number.isFinite(sampledNow) && sampledNow >= 0 ? sampledNow : performance.now();
    if (this.lastClipboardTextAt !== undefined && (now < this.lastClipboardTextAt || now - this.lastClipboardTextAt < 1_000)) {
      throw new Error("clipboard_text_rate_limited");
    }
    this.lastClipboardTextAt = now;
  }
}

export function inputFromPointer(
  type: "mouse_move" | "mouse_down" | "mouse_up",
  sessionToken: string,
  element: HTMLVideoElement,
  ev: React.PointerEvent
): RemoteInputEvent | null {
  const rect = pointerGeometry(element, type !== "mouse_move");
  const point = mapVideoPoint(rect, element.videoWidth, element.videoHeight, ev.clientX, ev.clientY);
  if (!point) return null;
  return {
    type,
    sessionToken,
    ts: Date.now(),
    payload: {
      x: point.x,
      y: point.y,
      button: ev.button
    }
  };
}

export function wheelInput(sessionToken: string, ev: Pick<WheelEvent,"deltaX"|"deltaY"> & Partial<Pick<WheelEvent,"deltaMode">>): RemoteInputEvent {
  const unitScale=ev.deltaMode===1?40:ev.deltaMode===2?LEGACY_WHEEL_DELTA_LIMIT:1;
  const clampDelta=(value:number)=>Number.isFinite(value)?Math.max(-MAX_WHEEL_DELTA,Math.min(MAX_WHEEL_DELTA,value*unitScale)):value;
  return {
    type: "mouse_wheel",
    sessionToken,
    ts: Date.now(),
    payload: { deltaX: clampDelta(ev.deltaX), deltaY: clampDelta(ev.deltaY) }
  };
}

export class WheelDeltaAccumulator {
  private sessionToken?: string;
  private remainderX=0;
  private remainderY=0;

  sample(sessionToken:string,ev:Pick<WheelEvent,"deltaX"|"deltaY">&Partial<Pick<WheelEvent,"deltaMode">>):RemoteInputEvent|null {
    if(this.sessionToken!==sessionToken){this.reset();this.sessionToken=sessionToken;}
    const normalized=wheelInput(sessionToken,ev);
    const payload=normalized.payload!;
    const deltaX=this.accumulate(Number(payload.deltaX),"x");
    const deltaY=this.accumulate(Number(payload.deltaY),"y");
    return deltaX===0&&deltaY===0?null:{...normalized,payload:{deltaX,deltaY}};
  }

  reset():void {
    this.sessionToken=undefined;
    this.remainderX=0;
    this.remainderY=0;
  }

  private accumulate(delta:number,axis:"x"|"y"):number {
    const remainder=axis==="x"?this.remainderX:this.remainderY;
    if(!Number.isFinite(delta)){if(axis==="x")this.remainderX=0;else this.remainderY=0;return 0;}
    const total=delta+remainder;
    if(Math.abs(total)>=MAX_WHEEL_DELTA){
      const emitted=Math.sign(total)*MAX_WHEEL_DELTA;
      const remaining=total-emitted;
      if(axis==="x")this.remainderX=remaining;else this.remainderY=remaining;
      return emitted;
    }
    const whole=Math.trunc(total+Math.sign(total)*1e-10);
    if(axis==="x")this.remainderX=total-whole;else this.remainderY=total-whole;
    return whole;
  }
}

export function keyInput(type: "key_down" | "key_up", sessionToken: string, ev: React.KeyboardEvent): RemoteInputEvent {
  return {
    type,
    sessionToken,
    ts: Date.now(),
    payload: {
      key: ev.key,
      code: ev.code,
      ctrlKey: ev.ctrlKey,
      altKey: ev.altKey,
      shiftKey: ev.shiftKey,
      metaKey: ev.metaKey
    }
  };
}

function validType(value: string): value is InputEventType {
  return validInputTypes.has(value);
}

function validatePayload(event: RemoteInputEvent): void {
  const payload = event.payload ?? {};
  if (event.type === "ping" && event.presentationVisible !== undefined && typeof event.presentationVisible !== "boolean") {
    throw new Error("invalid_presentation_visibility");
  }
  if (event.requestKeyFrame !== undefined && (event.type !== "ping" || typeof event.requestKeyFrame !== "boolean")) {
    throw new Error("invalid_keyframe_request");
  }
  if (event.presentationStall !== undefined && (event.type !== "ping" || typeof event.presentationStall !== "boolean")) {
    throw new Error("invalid_presentation_stall");
  }
  if (event.presentationIntervalP95Ms !== undefined && (event.type !== "ping" || typeof event.presentationIntervalP95Ms !== "number" ||
      !Number.isFinite(event.presentationIntervalP95Ms) || event.presentationIntervalP95Ms < 0 || event.presentationIntervalP95Ms > 60_000)) {
    throw new Error("invalid_presentation_interval");
  }
  for (const interval of [event.presentationIntervalP99Ms, event.presentationIntervalMaxMs]) {
    if (interval !== undefined && (event.type !== "ping" || typeof interval !== "number" ||
        !Number.isFinite(interval) || interval < 0 || interval > 60_000)) {
      throw new Error("invalid_presentation_interval");
    }
  }
  if (event.type === "quality_mode" && !isQualityMode(payload.mode)) throw new Error("invalid_quality_mode");
  if (event.type === "text_input" && (typeof payload.text !== "string" || !validRemoteText(payload.text))) throw new Error("invalid_text_payload");
  if (event.type === "clipboard_text" && (!validClipboardTransferText(payload.text) || !Number.isSafeInteger(payload.requestId) ||
      (payload.requestId as number) < 1 || (payload.requestId as number) > MAX_CLIPBOARD_TRANSFER_REQUEST_ID ||
      utf8.encode(payload.text).byteLength > MAX_CLIPBOARD_TRANSFER_BYTES)) throw new Error("invalid_clipboard_text_payload");
  if (event.type.startsWith("mouse_")) {
    if (event.type === "mouse_relative") {
      if (!validGameDelta(payload.dx) || !validGameDelta(payload.dy)) throw new Error("invalid_mouse_delta");
      return;
    }
    if ((event.type === "mouse_down" || event.type === "mouse_up") && payload.relative === true) {
      if (payload.button !== 0 && payload.button !== 1 && payload.button !== 2) throw new Error("invalid_mouse_button");
      return;
    }
    if (event.type === "mouse_wheel") {
      if (!Number.isFinite(payload.deltaX) || !Number.isFinite(payload.deltaY) ||
          Math.abs(payload.deltaX as number) > MAX_WHEEL_DELTA || Math.abs(payload.deltaY as number) > MAX_WHEEL_DELTA) {
        throw new Error("invalid_wheel_payload");
      }
      return;
    }
    if (!Number.isFinite(payload.x) || !Number.isFinite(payload.y)) {
      throw new Error("invalid_mouse_payload");
    }
  }
  if (event.type.startsWith("key_") && (typeof payload.key !== "string" || typeof payload.code !== "string")) {
    throw new Error("invalid_key_payload");
  }
}
