import { allowsLanHttp, allowsLocalDevelopmentHttp, developmentBuild } from "./lanTest.ts";

export type MobileAction = { type: "mouse_move" | "mouse_down" | "mouse_up" | "mouse_wheel" | "key_down" | "key_up" | "text_input" | "release_all"; payload?: Record<string, unknown> };
export type PointerMovementSample = Pick<PointerEvent, "clientX" | "clientY"> & Partial<Pick<PointerEvent, "timeStamp">>;
export type TouchPoint = { id: number; x: number; y: number; clientX: number; clientY: number; at: number };
export const TOUCH_TAP_SLOP = 14;
export const TOUCH_TAP_MAX_MS = 850;
const MAX_TOUCHPAD_SCROLL_PENDING = 240;
const TOUCHPAD_SCROLL_INTERVAL_MS = 1000 / 90;
const TOUCHPAD_ACCELERATION_START_PX_PER_MS = 0.6;
const TOUCHPAD_ACCELERATION_FULL_PX_PER_MS = 2;
const TOUCHPAD_MAX_ACCELERATION = 1.75;
const TOUCHPAD_ACCELERATION_IDLE_GAP_MS = 100;
const TOUCHPAD_ACCELERATION_SAMPLE_INTERVAL_MS = 1000 / 60;
export type TouchMode = "direct" | "touchpad";
export type TouchpadSensitivity = "low" | "standard" | "high";
export type TouchpadMotionMode = "accelerated" | "linear";
export const touchpadSensitivityMultiplier: Record<TouchpadSensitivity, number> = { low: 0.75, standard: 1.25, high: 2 };
function validTouchPoint(point: TouchPoint): boolean {
  return Number.isSafeInteger(point.id) && Number.isFinite(point.x) && Number.isFinite(point.y) &&
    Number.isFinite(point.clientX) && Number.isFinite(point.clientY) && Number.isFinite(point.at);
}
export function normalizeTouchpadMotionMode(value: string | null | undefined): TouchpadMotionMode {
  return value === "linear" ? "linear" : "accelerated";
}
function touchpadMotionElapsedMs(at: number, previousAt: number | undefined): number {
  const elapsedMs = previousAt === undefined ? Number.NaN : at - previousAt;
  return Number.isFinite(elapsedMs) && elapsedMs > TOUCHPAD_ACCELERATION_IDLE_GAP_MS
    ? TOUCHPAD_ACCELERATION_SAMPLE_INTERVAL_MS
    : elapsedMs;
}
export function touchpadMotionAcceleration(distancePx: number, elapsedMs: number): number {
  if (!Number.isFinite(distancePx) || distancePx <= 0 || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return 1;
  const speed = distancePx / elapsedMs;
  const progress = Math.max(0, Math.min(1,
    (speed - TOUCHPAD_ACCELERATION_START_PX_PER_MS) /
    (TOUCHPAD_ACCELERATION_FULL_PX_PER_MS - TOUCHPAD_ACCELERATION_START_PX_PER_MS)));
  return 1 + progress * (TOUCHPAD_MAX_ACCELERATION - 1);
}
export function normalizeTouchpadSensitivity(value: string | null | undefined): TouchpadSensitivity {
  return value === "low" || value === "high" ? value : "standard";
}
export type RemoteModifier = "Control" | "Alt" | "Shift";
export type NormalizedPoint = { x: number; y: number };

export function pointerMovementSamples(event: PointerMovementSample & { getCoalescedEvents?: () => PointerMovementSample[] }): PointerMovementSample[] {
  let coalesced: PointerMovementSample[] = [];
  try { coalesced = event.getCoalescedEvents?.() ?? []; } catch {}
  const samples = coalesced.filter(sample => Number.isFinite(sample.clientX) && Number.isFinite(sample.clientY)).map(sample => ({
    clientX: sample.clientX,
    clientY: sample.clientY,
    ...(Number.isFinite(sample.timeStamp) ? { timeStamp: sample.timeStamp } : {}),
  }));
  const latest = samples.at(-1);
  const current = Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
    ? { clientX: event.clientX, clientY: event.clientY, ...(Number.isFinite(event.timeStamp) ? { timeStamp: event.timeStamp } : {}) }
    : undefined;
  if (current && (!latest || latest.clientX !== current.clientX || latest.clientY !== current.clientY)) samples.push(current);
  return samples.length ? samples : current ? [current] : [];
}

/** A gesture never becomes a click after a second finger or a cancellation. */
export class TouchController {
  private points = new Map<number, TouchPoint>();
  private start?: TouchPoint;
  private dragging = false;
  private multiple = false;
  private moved = false;
  private scrollY = 0;
  down(point: TouchPoint, drag: boolean): MobileAction[] {
    if(!validTouchPoint(point))return this.cancel();
    this.points.set(point.id, point);
    if (this.points.size > 1) {
      this.multiple = true; this.dragging = false;
      this.scrollY = this.centroid();
      return [{ type: "release_all" }];
    }
    this.start = point; this.moved = false; this.multiple = false; this.dragging = drag;
    return [{ type: drag ? "mouse_down" : "mouse_move", payload: { x: point.x, y: point.y, button: 0 } }];
  }
  move(point: TouchPoint): MobileAction[] {
    if(!validTouchPoint(point))return this.cancel();
    if (!this.points.has(point.id)) return [];
    this.points.set(point.id, point);
    if (this.multiple) {
      if (this.points.size !== 2) return [];
      const y = this.centroid(), deltaY = this.scrollY - y; this.scrollY = y;
      return Math.abs(deltaY) >= 1 ? [{ type: "mouse_wheel", payload: { deltaX: 0, deltaY: Math.max(-120, Math.min(120, deltaY)) } }] : [];
    }
    if (this.start && Math.hypot(point.clientX - this.start.clientX, point.clientY - this.start.clientY) > TOUCH_TAP_SLOP) this.moved = true;
    return [{ type: "mouse_move", payload: { x: point.x, y: point.y, button: 0 } }];
  }
  up(point: TouchPoint): MobileAction[] {
    if(!validTouchPoint(point))return this.cancel();
    if (!this.points.has(point.id)) return [];
    this.points.delete(point.id);
    const payload = { x: point.x, y: point.y, button: 0 };
    const actions: MobileAction[] = this.multiple ? [] : this.dragging ? [{ type: "mouse_up", payload }] : !this.moved && this.start && point.at - this.start.at < TOUCH_TAP_MAX_MS && Math.hypot(point.clientX - this.start.clientX, point.clientY - this.start.clientY) <= TOUCH_TAP_SLOP ? [{ type: "mouse_down", payload }, { type: "mouse_up", payload }] : [];
    if (!this.points.size) { this.start = undefined; this.multiple = false; this.dragging = false; }
    return actions;
  }
  cancel(): MobileAction[] { this.points.clear(); this.start = undefined; this.multiple = false; this.dragging = false; return [{ type: "release_all" }]; }
  hasPointer(id: number): boolean { return this.points.has(id); }
  private centroid() { return [...this.points.values()].reduce((sum, point) => sum + point.clientY, 0) / this.points.size; }
}

/** Relative movement is derived only from contacts on the displayed video. */
export class TouchpadController {
  private points = new Map<number, TouchPoint>();
  private start?: TouchPoint;
  private pointer?: NormalizedPoint;
  private dragging = false;
  private multiple = false;
  private moved = false;
  private scrollX = 0;
  private scrollY = 0;
  private scrollPendingX = 0;
  private scrollPendingY = 0;
  private lastScrollAt?: number;
  private lastPointerMotionAt?: number;
  private sensitivity:number;
  private accelerationEnabled:boolean;
  constructor(sensitivity = 1.25, accelerationEnabled = true) {this.sensitivity=Number.isFinite(sensitivity)&&sensitivity>0?sensitivity:1.25;this.accelerationEnabled=accelerationEnabled;}
  setSensitivity(sensitivity:number):void {this.sensitivity=Number.isFinite(sensitivity)&&sensitivity>0?sensitivity:1.25;}
  setAccelerationEnabled(enabled:boolean):void {this.accelerationEnabled=enabled;}
  setPointer(point: NormalizedPoint): void {
    if(Number.isFinite(point.x)&&Number.isFinite(point.y))this.pointer={x:Math.max(0,Math.min(1,point.x)),y:Math.max(0,Math.min(1,point.y))};
  }
  centerPointer():MobileAction {
    this.pointer={x:0.5,y:0.5};
    return {type:"mouse_move",payload:{x:0.5,y:0.5,button:0}};
  }
  position(): NormalizedPoint | undefined { return this.pointer ? {...this.pointer} : undefined; }
  down(point:TouchPoint,drag:boolean):MobileAction[] {
    if(!validTouchPoint(point))return this.cancel();
    this.points.set(point.id,point);
    if(this.points.size>1){const centroid=this.centroid();this.multiple=true;this.dragging=false;this.lastPointerMotionAt=undefined;this.scrollX=centroid.x;this.scrollY=centroid.y;this.scrollPendingX=0;this.scrollPendingY=0;this.lastScrollAt=undefined;return[{type:"release_all"}];}
    // The first deliberate contact establishes a real mapped location; later
    // contacts retain the cursor instead of jumping it to the finger.
    if(!this.pointer)this.setPointer(point);
    this.start=point;this.dragging=drag;this.multiple=false;this.moved=false;this.lastPointerMotionAt=Number.isFinite(point.at)?point.at:undefined;
    return[{type:drag?"mouse_down":"mouse_move",payload:{...this.pointer!,button:0}}];
  }
  move(point:TouchPoint,bounds:{width:number;height:number}):MobileAction[] {
    if(!validTouchPoint(point))return this.cancel();
    return this.moveMany([point],bounds);
  }
  moveMany(points:readonly TouchPoint[],bounds:{width:number;height:number}):MobileAction[] {
    let pointerChanged=false;
    for(const point of points){
      const previous=this.points.get(point.id);if(!previous)continue;
      this.points.set(point.id,point);
      if(this.multiple){
        if(this.points.size!==2)continue;
        const next=this.centroid();this.scrollPendingX+=this.scrollX-next.x;this.scrollPendingY+=this.scrollY-next.y;this.scrollX=next.x;this.scrollY=next.y;
        this.scrollPendingX=Math.max(-MAX_TOUCHPAD_SCROLL_PENDING,Math.min(MAX_TOUCHPAD_SCROLL_PENDING,this.scrollPendingX));
        this.scrollPendingY=Math.max(-MAX_TOUCHPAD_SCROLL_PENDING,Math.min(MAX_TOUCHPAD_SCROLL_PENDING,this.scrollPendingY));
        continue;
      }
      if(!this.pointer||![bounds.width,bounds.height].every(value=>Number.isFinite(value)&&value>0))continue;
      if(this.start&&Math.hypot(point.clientX-this.start.clientX,point.clientY-this.start.clientY)>TOUCH_TAP_SLOP)this.moved=true;
      const deltaX=point.clientX-previous.clientX;
      const deltaY=point.clientY-previous.clientY;
      if(deltaX===0&&deltaY===0)continue;
      const elapsedMs=touchpadMotionElapsedMs(point.at,this.lastPointerMotionAt);
      const acceleration=this.accelerationEnabled?touchpadMotionAcceleration(Math.hypot(deltaX,deltaY),elapsedMs):1;
      this.pointer={
        x:Math.max(0,Math.min(1,this.pointer.x+deltaX/bounds.width*this.sensitivity*acceleration)),
        y:Math.max(0,Math.min(1,this.pointer.y+deltaY/bounds.height*this.sensitivity*acceleration)),
      };
      pointerChanged=true;
      if(Number.isFinite(point.at)&&(this.lastPointerMotionAt===undefined||point.at>this.lastPointerMotionAt))this.lastPointerMotionAt=point.at;
    }
    const observedAt=points.at(-1)?.at;
    const scrollPacingReady=this.lastScrollAt===undefined||
      (Number.isFinite(observedAt)&&observedAt!-this.lastScrollAt>=TOUCHPAD_SCROLL_INTERVAL_MS);
    if(this.multiple&&(Math.abs(this.scrollPendingX)>=1||Math.abs(this.scrollPendingY)>=1)&&scrollPacingReady){
      const deltaX=Math.max(-120,Math.min(120,this.scrollPendingX));
      const deltaY=Math.max(-120,Math.min(120,this.scrollPendingY));
      this.scrollPendingX-=deltaX;
      this.scrollPendingY-=deltaY;
      this.lastScrollAt=observedAt;
      return [{type:"mouse_wheel",payload:{deltaX,deltaY}}];
    }
    return pointerChanged&&this.pointer?[{type:"mouse_move",payload:{...this.pointer,button:0}}]:[];
  }
  up(point:TouchPoint,bounds?:{width:number;height:number}):MobileAction[] {
    if(!validTouchPoint(point))return this.cancel();
    if(!this.points.has(point.id))return[];
    const previous=this.points.get(point.id)!;
    const finalMove:MobileAction[]=[];
    if(!this.multiple&&this.pointer&&bounds&&[bounds.width,bounds.height].every(value=>Number.isFinite(value)&&value>0)){
      const deltaX=(point.clientX-previous.clientX)/bounds.width*this.sensitivity;
      const deltaY=(point.clientY-previous.clientY)/bounds.height*this.sensitivity;
      if(Number.isFinite(deltaX)&&Number.isFinite(deltaY)&&(deltaX!==0||deltaY!==0)){
        const elapsedMs=touchpadMotionElapsedMs(point.at,this.lastPointerMotionAt??previous.at);
        const acceleration=this.accelerationEnabled?touchpadMotionAcceleration(Math.hypot(point.clientX-previous.clientX,point.clientY-previous.clientY),elapsedMs):1;
        this.pointer={x:Math.max(0,Math.min(1,this.pointer.x+deltaX*acceleration)),y:Math.max(0,Math.min(1,this.pointer.y+deltaY*acceleration))};
        finalMove.push({type:"mouse_move",payload:{...this.pointer,button:0}});
      }
    }
    if(this.multiple&&this.points.size===2){
      this.points.set(point.id,point);
      const next=this.centroid();this.scrollPendingX+=this.scrollX-next.x;this.scrollPendingY+=this.scrollY-next.y;this.scrollX=next.x;this.scrollY=next.y;
      this.scrollPendingX=Math.max(-MAX_TOUCHPAD_SCROLL_PENDING,Math.min(MAX_TOUCHPAD_SCROLL_PENDING,this.scrollPendingX));
      this.scrollPendingY=Math.max(-MAX_TOUCHPAD_SCROLL_PENDING,Math.min(MAX_TOUCHPAD_SCROLL_PENDING,this.scrollPendingY));
    }
    this.points.delete(point.id);
    const payload=this.pointer?{...this.pointer,button:0}:undefined;
    const click=!this.moved&&this.start&&point.at-this.start.at<TOUCH_TAP_MAX_MS&&Math.hypot(point.clientX-this.start.clientX,point.clientY-this.start.clientY)<=TOUCH_TAP_SLOP;
    const wasMultiple=this.multiple;
    const terminalActions:MobileAction[]=!payload||wasMultiple?[]:this.dragging?[{type:"mouse_up",payload}]:click?[{type:"mouse_down",payload},{type:"mouse_up",payload}]:[];
    const actions:MobileAction[]=[...finalMove,...terminalActions];
    if(!this.points.size){
      while(wasMultiple&&(Math.abs(this.scrollPendingX)>=1||Math.abs(this.scrollPendingY)>=1)){
        const deltaX=Math.max(-120,Math.min(120,this.scrollPendingX));
        const deltaY=Math.max(-120,Math.min(120,this.scrollPendingY));
        actions.push({type:"mouse_wheel",payload:{deltaX,deltaY}});
        this.scrollPendingX-=deltaX;
        this.scrollPendingY-=deltaY;
      }
      this.start=undefined;this.multiple=false;this.dragging=false;this.scrollPendingX=0;this.scrollPendingY=0;this.lastScrollAt=undefined;this.lastPointerMotionAt=undefined;
    }
    return actions;
  }
  cancel():MobileAction[]{this.points.clear();this.start=undefined;this.multiple=false;this.dragging=false;this.scrollPendingX=0;this.scrollPendingY=0;this.lastScrollAt=undefined;this.lastPointerMotionAt=undefined;return[{type:"release_all"}];}
  hasPointer(id:number):boolean{return this.points.has(id);}
  private centroid(){const total=[...this.points.values()].reduce((sum,point)=>({x:sum.x+point.clientX,y:sum.y+point.clientY}),{x:0,y:0});return{x:total.x/this.points.size,y:total.y/this.points.size};}
}

/** One-shot modifiers are never held between UI button taps. */
export function dispatchKeyChord(send:(action:MobileAction)=>boolean,key:string,code:string,modifiers:readonly RemoteModifier[]=[]):boolean {
  const selected=[...new Set(modifiers)].filter(value=>["Control","Alt","Shift"].includes(value));
  const keys=[...selected.map(value=>({key:value,code:`${value}Left`})),{key,code}];
  const pressed:Array<{key:string;code:string}>=[];let success=true;
  const flags={ctrlKey:selected.includes("Control"),altKey:selected.includes("Alt"),shiftKey:selected.includes("Shift"),metaKey:false};
  try{
    for(const item of keys){pressed.push(item);if(!send({type:"key_down",payload:{...item,...flags}})){success=false;break;}}
  }catch{success=false;}
  finally{
    for(const item of pressed.reverse())try{if(!send({type:"key_up",payload:{...item,...flags}}))success=false;}catch{success=false;}
    if(!success)try{send({type:"release_all"});}catch{/* A closed channel cannot retain a new key press. */}
  }
  return success;
}

/** Always attempt mouse-up after mouse-down; fall back to release-all if release is not accepted. */
export function dispatchMouseClick(
  send: (action: MobileAction) => boolean,
  payload: Record<string, unknown>,
  onRelease: () => void,
): boolean {
  let downAccepted = false;
  let upAccepted = false;
  try { downAccepted = send({ type: "mouse_down", payload }); } catch { /* Still attempt mouse-up. */ }
  try { upAccepted = send({ type: "mouse_up", payload }); } catch { /* Fall back to release-all below. */ }
  if (!upAccepted) onRelease();
  return downAccepted && upAccepted;
}

/** Fill crops the source at the viewport edges and never stretches its ratio. */
export function filledVideoLayout(container: {width:number;height:number}, source: {width:number;height:number}) {
  if (![container.width,container.height,source.width,source.height].every(value=>Number.isFinite(value)&&value>0)) return {width:0,height:0,scale:1};
  const scale=Math.max(container.width/source.width,container.height/source.height);
  return {width:source.width*scale,height:source.height*scale,scale};
}

export function validRemoteText(text: string): boolean {
  return text.length > 0 && text.length <= 128 && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text) && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text);
}

export function normalizeServerAddress(value: string, isDevelopmentBuild = developmentBuild): string {
  const url = new URL(value.trim());
  if (!(url.protocol === "https:" || allowsLocalDevelopmentHttp(url, isDevelopmentBuild) || allowsLanHttp(url)) || url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("请输入 HTTPS 服务根地址，例如 https://assist.example.com，不包含账号、路径或参数。");
  return url.origin;
}

export function isSameServerAddress(candidate: string, current: string): boolean {
  try {
    return normalizeServerAddress(candidate) === normalizeServerAddress(current);
  } catch {
    return false;
  }
}
