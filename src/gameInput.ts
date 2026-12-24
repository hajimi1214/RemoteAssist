export const MAX_GAME_DELTA = 1024;
export type GameRelativeInput = {type: "mouse_relative"; payload: {dx: number; dy: number}};
export type NormalizedGamePointer = {x:number;y:number};

export function validGameDelta(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= MAX_GAME_DELTA;
}

export function clampGameDelta(value: number): number {
  return Number.isFinite(value) ? Math.max(-MAX_GAME_DELTA, Math.min(MAX_GAME_DELTA, Math.round(value))) : 0;
}

/** Convert one browser-locked pointer sample; zero motion is intentionally omitted. */
export function relativeMouseSample(movementX: number, movementY: number, sensitivity = 1): GameRelativeInput | null {
  if (!Number.isFinite(movementX) || !Number.isFinite(movementY) ||
      !Number.isFinite(sensitivity) || sensitivity < 0.25 || sensitivity > 4) return null;
  const dx=clampGameDelta(movementX*sensitivity), dy=clampGameDelta(movementY*sensitivity);
  return dx===0&&dy===0 ? null : {type:"mouse_relative",payload:{dx,dy}};
}

/** Preserve fractional PC mouse movement instead of rounding every DOM event. */
export class RelativeMouseAccumulator {
  private remainderX = 0;
  private remainderY = 0;
  private sensitivity?: number;

  reset(): void { this.remainderX = 0; this.remainderY = 0; this.sensitivity = undefined; }

  sample(movementX: number, movementY: number, sensitivity = 1): GameRelativeInput | null {
    if (!Number.isFinite(movementX) || !Number.isFinite(movementY) ||
        !Number.isFinite(sensitivity) || sensitivity < .25 || sensitivity > 4) {
      this.reset(); return null;
    }
    if (this.sensitivity !== sensitivity) { this.reset(); this.sensitivity = sensitivity; }
    const axis = (movement: number, remainder: number): [number, number] => {
      const scaled = movement * sensitivity;
      // An oversized/overflowing sample is bounded and never becomes a backlog.
      if (Math.abs(scaled) >= MAX_GAME_DELTA) return [Math.sign(scaled) * MAX_GAME_DELTA, 0];
      const total = scaled + remainder;
      // Tiny floating-point error must not defer the 20th 0.05-pixel sample.
      const whole = Math.trunc(total + Math.sign(total) * 1e-10);
      return [whole === 0 ? 0 : whole, total - whole];
    };
    const [dx, x] = axis(movementX, this.remainderX);
    const [dy, y] = axis(movementY, this.remainderY);
    this.remainderX = x; this.remainderY = y;
    return dx === 0 && dy === 0 ? null : {type: "mouse_relative", payload: {dx, dy}};
  }
}

const MAX_PENDING_GAME_DELTA=MAX_GAME_DELTA*4;
type RelativeFrameScheduler=(callback:()=>void)=>number;

function scheduleRelativeFrame(callback:()=>void):number {
  if(typeof globalThis.requestAnimationFrame==="function")return globalThis.requestAnimationFrame(callback);
  queueMicrotask(callback);
  return Number.NaN;
}

function cancelRelativeFrame(frameId:number):void {
  if(Number.isSafeInteger(frameId)&&typeof globalThis.cancelAnimationFrame==="function")globalThis.cancelAnimationFrame(frameId);
}

export class RelativeMouseFrameQueue {
  private pendingX=0;
  private pendingY=0;
  private frameId:number|undefined;
  private generation=0;

  constructor(
    private readonly send:(dx:number,dy:number)=>boolean,
    private readonly schedule:RelativeFrameScheduler=scheduleRelativeFrame,
    private readonly cancel:(frameId:number)=>void=cancelRelativeFrame,
  ){}

  push(dx:number,dy:number):boolean {
    if(!validGameDelta(dx)||!validGameDelta(dy))return false;
    if(dx===0&&dy===0)return true;
    if(this.frameId===undefined&&this.pendingX===0&&this.pendingY===0){
      if(!this.emit(dx,dy))return false;
      this.scheduleFrame();
      return true;
    }
    const nextX=this.pendingX+dx,nextY=this.pendingY+dy;
    if(Math.abs(nextX)>MAX_PENDING_GAME_DELTA||Math.abs(nextY)>MAX_PENDING_GAME_DELTA)return false;
    this.pendingX=nextX;this.pendingY=nextY;
    if(this.frameId===undefined)this.scheduleFrame();
    return true;
  }

  flush():boolean {
    this.cancelScheduledFrame();
    while(this.pendingX!==0||this.pendingY!==0){
      const dx=clampGameDelta(this.pendingX),dy=clampGameDelta(this.pendingY);
      if(!this.emit(dx,dy)){this.pendingX=0;this.pendingY=0;return false;}
      this.pendingX-=dx;this.pendingY-=dy;
    }
    return true;
  }

  reset():void {
    this.cancelScheduledFrame();
    this.pendingX=0;this.pendingY=0;
  }

  private scheduleFrame():void {
    const generation=++this.generation;
    this.frameId=this.schedule(()=>{
      if(generation!==this.generation)return;
      this.frameId=undefined;
      const hadPending=this.pendingX!==0||this.pendingY!==0;
      if(hadPending){
        const dx=clampGameDelta(this.pendingX),dy=clampGameDelta(this.pendingY);
        if(!this.emit(dx,dy)){this.pendingX=0;this.pendingY=0;return;}
        this.pendingX-=dx;this.pendingY-=dy;
        this.scheduleFrame();
      }
    });
  }

  private emit(dx:number,dy:number):boolean {
    try{return this.send(dx,dy);}catch{return false;}
  }

  private cancelScheduledFrame():void {
    this.generation++;
    if(this.frameId===undefined)return;
    try{this.cancel(this.frameId);}catch{}
    this.frameId=undefined;
  }
}

/** Games consume held state; repeated DOM downs must not crowd out real edges. */
export function shouldForwardRemoteKey(type: "key_down" | "key_up", repeat: boolean, gamePointerLocked: boolean): boolean {
  return !(gamePointerLocked && type === "key_down" && repeat);
}

export function normalizedTouchpadDelta(previous: NormalizedGamePointer, current: NormalizedGamePointer, width:number, height:number, sensitivity=1.25):GameRelativeInput|null{
  if(![previous.x,previous.y,current.x,current.y,width,height,sensitivity].every(Number.isFinite)||width<=0||height<=0||sensitivity<0.25||sensitivity>4)return null;
  return relativeMouseSample((current.x-previous.x)*width,(current.y-previous.y)*height,sensitivity);
}
