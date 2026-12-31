import assert from "node:assert/strict";
import test from "node:test";
import { InputEventGate, inputFromPointer, WheelDeltaAccumulator, wheelInput, MAX_PENDING_NATIVE_EVENTS, POINTER_GEOMETRY_CACHE_MS } from "./inputEvents.ts";
import { relativeMouseSample } from "./gameInput.ts";

test("pointer movement reuses short-lived geometry while button edges refresh it", () => {
  const originalNow = Object.getOwnPropertyDescriptor(performance, "now");
  let now = 100;
  let reads = 0;
  Object.defineProperty(performance, "now", { configurable: true, value: () => now });
  const video = {
    videoWidth: 1920,
    videoHeight: 1080,
    getBoundingClientRect() {
      reads += 1;
      return { left: 0, top: 0, width: 1920, height: 1080 } as DOMRect;
    },
  } as unknown as HTMLVideoElement;
  const event = { clientX: 960, clientY: 540, button: 0 } as never;
  try {
    inputFromPointer("mouse_move", "session-token", video, event);
    inputFromPointer("mouse_move", "session-token", video, event);
    assert.equal(reads, 1);
    now += POINTER_GEOMETRY_CACHE_MS;
    inputFromPointer("mouse_move", "session-token", video, event);
    assert.equal(reads, 2);
    inputFromPointer("mouse_down", "session-token", video, event);
    inputFromPointer("mouse_up", "session-token", video, event);
    assert.equal(reads, 4);
  } finally {
    if (originalNow) Object.defineProperty(performance, "now", originalNow);
    else Reflect.deleteProperty(performance, "now");
  }
});

test("quality changes use the current authorization/token without injecting native input",async()=>{
  const commands:string[]=[];let authorized=true;
  const gate=new InputEventGate("session-secret",()=>authorized,120,async command=>{commands.push(command);});
  const value={type:"quality_mode",sessionToken:"session-secret",ts:Date.now(),payload:{mode:"sharp"}};
  await gate.accept(value);assert.deepEqual(commands,[]);
  await assert.rejects(gate.accept({...value,sessionToken:"other"}),/token/);
  await assert.rejects(gate.accept({...value,payload:{mode:"invalid"}}),/quality/);
  authorized=false;await assert.rejects(gate.accept(value),/authorized/);
});
test("quality requests stay bounded and rate limited",async()=>{
  const gate=new InputEventGate("session-secret",()=>true,1,async()=>{});
  const value={type:"quality_mode",sessionToken:"session-secret",ts:Date.now(),payload:{mode:"economy"}};
  await gate.accept(value);await assert.rejects(gate.accept(value),/rate_limited/);
  await assert.rejects(gate.accept({...value,ts:0}),/timestamp/);
});

test("wheel input preserves high-resolution scroll within a finite sender and receiver bound",async()=>{
  assert.deepEqual(wheelInput("session-secret",{deltaX:500,deltaY:-240}).payload,{deltaX:500,deltaY:-240});
  assert.deepEqual(wheelInput("session-secret",{deltaX:0,deltaY:3,deltaMode:1}).payload,{deltaX:0,deltaY:120},"three DOM lines normalize to one Windows wheel notch");
  assert.deepEqual(wheelInput("session-secret",{deltaX:-1,deltaY:0,deltaMode:2}).payload,{deltaX:-120,deltaY:0},"one DOM page normalizes to one Windows wheel notch");
  assert.deepEqual(wheelInput("session-secret",{deltaX:0,deltaY:12,deltaMode:0}).payload,{deltaX:0,deltaY:12},"pixel-mode touchpad deltas remain in pixel units");
  assert.deepEqual(wheelInput("session-secret",{deltaX:5000,deltaY:-5000}).payload,{deltaX:4096,deltaY:-4096},"large wheel samples use the finite per-event bound");
  const gate=new InputEventGate("session-secret",()=>true,120,async()=>{});
  await assert.rejects(gate.accept({type:"mouse_wheel",sessionToken:"session-secret",ts:Date.now(),payload:{deltaX:4097,deltaY:0}}),/invalid_wheel_payload/);
  await assert.rejects(gate.accept({type:"mouse_wheel",sessionToken:"session-secret",ts:Date.now(),payload:{deltaX:0,deltaY:Number.POSITIVE_INFINITY}}),/invalid_wheel_payload/);
});

test("fractional wheel deltas accumulate per axis and reset across release or token changes",()=>{
  const accumulator=new WheelDeltaAccumulator();
  assert.equal(accumulator.sample("session-a",{deltaX:0,deltaY:.3}),null);
  assert.equal(accumulator.sample("session-a",{deltaX:0,deltaY:.3}),null);
  assert.equal(accumulator.sample("session-a",{deltaX:.2,deltaY:.4})?.payload?.deltaY,1);
  assert.equal(accumulator.sample("session-a",{deltaX:.2,deltaY:0}),null,"an axis below one whole injection unit remains buffered without sending a zero event");
  accumulator.reset();
  assert.equal(accumulator.sample("session-a",{deltaX:.8,deltaY:0}),null);
  assert.equal(accumulator.sample("session-b",{deltaX:.3,deltaY:0}),null,"a new session discards old fractional movement");
  assert.equal(accumulator.sample("session-b",{deltaX:.7,deltaY:0})?.payload?.deltaX,1);
  const reverse=new WheelDeltaAccumulator();
  assert.equal(reverse.sample("session-r",{deltaX:0,deltaY:-.4}),null);
  assert.equal(reverse.sample("session-r",{deltaX:0,deltaY:-.6})?.payload?.deltaY,-1);
});

test("wheel accumulator preserves fractional remainder across events",()=>{
  const accumulator=new WheelDeltaAccumulator();
  assert.equal(accumulator.sample("session-carry",{deltaX:0,deltaY:119.5})?.payload?.deltaY,119);
  assert.equal(accumulator.sample("session-carry",{deltaX:0,deltaY:120})?.payload?.deltaY,120);
  assert.equal(accumulator.sample("session-carry",{deltaX:0,deltaY:.5})?.payload?.deltaY,1);
});

test("wheel accumulator retains high-resolution units instead of dropping to one notch",()=>{
  const accumulator=new WheelDeltaAccumulator();
  assert.equal(accumulator.sample("session-large",{deltaX:0,deltaY:600})?.payload?.deltaY,600);
  assert.equal(accumulator.sample("session-large",{deltaX:0,deltaY:-600})?.payload?.deltaY,-600);
  assert.equal(accumulator.sample("session-large",{deltaX:0,deltaY:5000})?.payload?.deltaY,4096);
});

test("presentation visibility, stall and keyframe recovery are restricted to authorized keepalives",async()=>{
  const commands:string[]=[];
  const gate=new InputEventGate("session-secret",()=>true,120,async command=>{commands.push(command);});
  const ping={type:"ping",sessionToken:"session-secret",ts:Date.now(),presentationVisible:false};
  await gate.accept(ping);
  await gate.accept({...ping,requestKeyFrame:true});
  await gate.accept({...ping,presentationStall:true});
  await gate.accept({...ping,presentationIntervalP95Ms:120});
  await gate.accept({...ping,presentationIntervalP99Ms:220,presentationIntervalMaxMs:520});
  assert.deepEqual(commands,["renew_input_lease","renew_input_lease","renew_input_lease","renew_input_lease","renew_input_lease"]);
  await assert.rejects(gate.accept({...ping,presentationVisible:"hidden" as never}),/invalid_presentation_visibility/);
  await assert.rejects(gate.accept({...ping,requestKeyFrame:"yes" as never}),/invalid_keyframe_request/);
  await assert.rejects(gate.accept({...ping,type:"key_down",requestKeyFrame:true}),/invalid_keyframe_request/);
  await assert.rejects(gate.accept({...ping,presentationStall:"yes" as never}),/invalid_presentation_stall/);
  await assert.rejects(gate.accept({...ping,type:"key_down",presentationStall:true}),/invalid_presentation_stall/);
  await assert.rejects(gate.accept({...ping,presentationIntervalP95Ms:NaN}),/invalid_presentation_interval/);
  await assert.rejects(gate.accept({...ping,presentationIntervalP95Ms:60_001}),/invalid_presentation_interval/);
  await assert.rejects(gate.accept({...ping,type:"key_down",presentationIntervalP95Ms:120}),/invalid_presentation_interval/);
  await assert.rejects(gate.accept({...ping,presentationIntervalP99Ms:Number.NaN}),/invalid_presentation_interval/);
  await assert.rejects(gate.accept({...ping,presentationIntervalMaxMs:60_001}),/invalid_presentation_interval/);
  await assert.rejects(gate.accept({...ping,type:"key_down",presentationIntervalMaxMs:120}),/invalid_presentation_interval/);
});

test("input rate limits recover after a backwards wall-clock adjustment",async()=>{
  const originalDateNow=Date.now;
  let wallTime=1_000_000,monotonicTime=0,delivered=0;
  Date.now=()=>wallTime;
  try{
    const gate=new InputEventGate("session-secret",()=>true,1,async()=>{delivered++;},()=>monotonicTime);
    const event={type:"key_down",sessionToken:"session-secret",ts:wallTime,payload:{key:"a",code:"KeyA"}};
    await gate.accept(event);
    wallTime-=60_000;monotonicTime=1_001;
    await gate.accept({...event,ts:wallTime});
    assert.equal(delivered,2);
  }finally{Date.now=originalDateNow;}
});

test("native input delivery is serialized and queued events recheck live authorization",async()=>{
  const calls:Array<Record<string,unknown>>=[];
  let authorized=true;
  let finishFirst:(()=>void)|undefined;
  const firstDelivery=new Promise<void>(resolve=>{finishFirst=resolve;});
  let signalFirstStarted:(()=>void)|undefined;
  const firstStarted=new Promise<void>(resolve=>{signalFirstStarted=resolve;});
  const gate=new InputEventGate("session-secret",()=>authorized,120,async(command,args)=>{
    calls.push({command,...(args??{})});
    if(calls.length===1){signalFirstStarted?.();await firstDelivery;}
  });
  const event=(type:"key_down"|"key_up",key:string)=>({type,sessionToken:"session-secret",ts:Date.now(),payload:{key,code:key==="a"?"KeyA":"KeyB"}});
  const first=gate.accept(event("key_down","a"));
  const second=gate.accept(event("key_down","b"));
  await firstStarted;
  assert.equal(calls.length,1);
  authorized=false;
  finishFirst?.();
  await first;
  await assert.rejects(second,/input_not_authorized/);
  assert.equal(calls.length,1);
});

test("queued mouse movement keeps only the newest coordinate without reordering native input",async()=>{
  const calls:Array<{command:string;args?:Record<string,unknown>}> = [];
  let finishFirst:(()=>void)|undefined;
  const firstDelivery=new Promise<void>(resolve=>{finishFirst=resolve;});
  let signalFirstStarted:(()=>void)|undefined;
  const firstStarted=new Promise<void>(resolve=>{signalFirstStarted=resolve;});
  const gate=new InputEventGate("session-secret",()=>true,120,async(command,args)=>{
    calls.push({command,args});
    if(calls.length===1){signalFirstStarted?.();await firstDelivery;}
  });
  const move=(sequence:number,x:number)=>({type:"mouse_move" as const,sessionToken:"session-secret",ts:Date.now(),sequence,payload:{x,y:20}});

  const first=gate.accept(move(1,10));
  await firstStarted;
  const second=gate.accept(move(2,11));
  const third=gate.accept(move(3,12));
  finishFirst?.();
  await Promise.all([first,second,third]);

  assert.deepEqual(calls.map(call=>(call.args?.event as {sequence:number}).sequence),[1,3]);
});

test("a release barrier drops a pending mouse move but remains ordered after the in-flight move",async()=>{
  const calls:Array<{command:string;args?:Record<string,unknown>}> = [];
  let finishFirst:(()=>void)|undefined;
  const firstDelivery=new Promise<void>(resolve=>{finishFirst=resolve;});
  let signalFirstStarted:(()=>void)|undefined;
  const firstStarted=new Promise<void>(resolve=>{signalFirstStarted=resolve;});
  const gate=new InputEventGate("session-secret",()=>true,120,async(command,args)=>{
    calls.push({command,args});
    if(calls.length===1){signalFirstStarted?.();await firstDelivery;}
  });
  const move=(sequence:number,x:number)=>({type:"mouse_move" as const,sessionToken:"session-secret",ts:Date.now(),sequence,payload:{x,y:20}});
  const first=gate.accept(move(1,10));
  await firstStarted;
  const pendingMove=gate.accept(move(2,11));
  const mouseUp=gate.accept({type:"mouse_up",sessionToken:"session-secret",ts:Date.now(),sequence:3,payload:{x:11,y:20,button:0}});
  finishFirst?.();
  await Promise.all([first,pendingMove,mouseUp]);

  assert.deepEqual(calls.map(call=>call.args?.event ? (call.args.event as {type:string}).type : call.command),["mouse_move","mouse_up"]);
});

test("disconnect drops a pending mouse move before clearing input authorization",async()=>{
  const calls:Array<{command:string;args?:Record<string,unknown>}> = [];
  let finishFirst:(()=>void)|undefined;
  const firstDelivery=new Promise<void>(resolve=>{finishFirst=resolve;});
  let signalFirstStarted:(()=>void)|undefined;
  const firstStarted=new Promise<void>(resolve=>{signalFirstStarted=resolve;});
  const gate=new InputEventGate("session-secret",()=>true,120,async(command,args)=>{
    calls.push({command,args});
    if(calls.length===1){signalFirstStarted?.();await firstDelivery;}
  });
  const move=(sequence:number,x:number)=>({type:"mouse_move" as const,sessionToken:"session-secret",ts:Date.now(),sequence,payload:{x,y:20}});
  const first=gate.accept(move(1,10));
  await firstStarted;
  const pendingMove=gate.accept(move(2,11));
  const disconnect=gate.accept({type:"disconnect",sessionToken:"session-secret",ts:Date.now(),sequence:3});
  finishFirst?.();
  await Promise.all([first,pendingMove,disconnect]);

  assert.deepEqual(calls.map(call=>call.args?.event ? (call.args.event as {type:string}).type : call.command),["mouse_move","clear_input_authorization"]);
  await assert.rejects(gate.accept(move(4,12)),/input_not_authorized/);
});

test("native IPC backlog fails closed and releases all held inputs instead of dropping an up edge",async()=>{
  const calls:Array<{command:string;args?:Record<string,unknown>}> = [];
  let authorized=true;
  let finishFirst:(()=>void)|undefined;
  const firstDelivery=new Promise<void>(resolve=>{finishFirst=resolve;});
  let signalFirstStarted:(()=>void)|undefined;
  const firstStarted=new Promise<void>(resolve=>{signalFirstStarted=resolve;});
  const gate=new InputEventGate("session-secret",()=>authorized,1000,async(command,args)=>{
    calls.push({command,args});
    if(command==="clear_input_authorization")authorized=false;
    if(calls.length===1){signalFirstStarted?.();await firstDelivery;}
  });
  const down={type:"key_down",sessionToken:"session-secret",ts:Date.now(),payload:{key:"a",code:"KeyA"}};
  const up={type:"key_up",sessionToken:"session-secret",ts:Date.now(),payload:{key:"a",code:"KeyA"}};
  const first=gate.accept(down);
  await firstStarted;
  const queued=Array.from({length:MAX_PENDING_NATIVE_EVENTS-1},()=>gate.accept(down).catch(error=>error));
  await assert.rejects(gate.accept(up),/input_delivery_backlogged/);
  assert.equal(calls.filter(call=>call.command==="release_remote_inputs").length,1);
  assert.equal(calls.filter(call=>call.command==="clear_input_authorization").length,1);
  finishFirst?.();
  await Promise.all([first,...queued]);
  await assert.rejects(gate.accept(down),/input_not_authorized/);
});

test("relative mouse controls remain schema-bounded and authorization-gated",async()=>{
  const commands:string[]=[];
  const gate=new InputEventGate("session-secret",()=>true,120,async command=>{commands.push(command);});
  const motion=relativeMouseSample(15,-3)!;
  await gate.accept({...motion,sessionToken:"session-secret",ts:Date.now(),sequence:1});
  assert.deepEqual(commands,["send_input_event"]);
  await assert.rejects(gate.accept({type:"mouse_relative",sessionToken:"session-secret",ts:Date.now(),sequence:2,payload:{dx:1025,dy:0}}),/invalid_mouse_delta/);
  await assert.rejects(gate.accept({type:"mouse_relative",sessionToken:"wrong",ts:Date.now(),sequence:3,payload:{dx:1,dy:1}}),/token/);
  await gate.accept({type:"mouse_down",sessionToken:"session-secret",ts:Date.now(),sequence:2,payload:{button:0,relative:true}});
  assert.deepEqual(commands,["send_input_event","send_input_event"]);
  await assert.rejects(gate.accept({type:"mouse_down",sessionToken:"session-secret",ts:Date.now(),sequence:3,payload:{relative:true}}),/invalid_mouse_button/);
});

test("queued relative mouse motion coalesces while native IPC is busy", async () => {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  let finishFirst: (() => void) | undefined;
  let firstStarted: (() => void) | undefined;
  const firstDelivery = new Promise<void>(resolve => { finishFirst = resolve; });
  const firstStartedPromise = new Promise<void>(resolve => { firstStarted = resolve; });
  const gate = new InputEventGate("session-secret", () => true, 120, async (command, args) => {
    calls.push({ command, args });
    if (calls.length === 1) {
      firstStarted?.();
      await firstDelivery;
    }
  });
  const relative = (sequence: number, dx: number, dy: number) => ({
    type: "mouse_relative" as const,
    sessionToken: "session-secret",
    ts: Date.now(),
    sequence,
    payload: { dx, dy },
  });

  const first = gate.accept(relative(1, 3, -2));
  await firstStartedPromise;
  const second = gate.accept(relative(2, 4, -1));
  const third = gate.accept(relative(3, 5, -3));
  finishFirst?.();
  await Promise.all([first, second, third]);

  assert.deepEqual(calls.map(call => (call.args?.event as { payload: { dx: number; dy: number } }).payload), [
    { dx: 3, dy: -2 },
    { dx: 9, dy: -4 },
  ]);
});

test("90Hz relative pointer leaves budget for 30 keyboard events",async()=>{
  let delivered=0;
  const gate=new InputEventGate("session-secret",()=>true,120,async()=>{delivered++;});
  for(let sequence=1;sequence<=90;sequence++){
    await gate.accept({type:"mouse_relative",sessionToken:"session-secret",ts:Date.now(),sequence,payload:{dx:1,dy:-1}});
  }
  for(let index=0;index<30;index++){
    await gate.accept({type:"key_down",sessionToken:"session-secret",ts:Date.now(),payload:{key:"a",code:"KeyA"}});
  }
  assert.equal(delivered,120);
  await assert.rejects(gate.accept({type:"mouse_relative",sessionToken:"session-secret",ts:Date.now(),sequence:91,payload:{dx:1,dy:-1}}),/input_rate_limited/);
});

test("wheel bursts cannot consume the reserved reliable key and click budget",async()=>{
  let delivered=0;
  const gate=new InputEventGate("session-secret",()=>true,120,async()=>{delivered++;},()=>0);
  for(let index=0;index<105;index++)await gate.accept({type:"mouse_wheel",sessionToken:"session-secret",ts:Date.now(),payload:{deltaX:0,deltaY:120}});
  for(let index=0;index<15;index++)await gate.accept({type:"key_down",sessionToken:"session-secret",ts:Date.now(),payload:{key:"a",code:"KeyA"}});
  assert.equal(delivered,120);
  await assert.rejects(gate.accept({type:"mouse_wheel",sessionToken:"session-secret",ts:Date.now(),payload:{deltaX:0,deltaY:1}}),/input_rate_limited/);
});

test("an invalid monotonic clock sample keeps input rate limiting fail-closed", async () => {
  const gate = new InputEventGate("session-secret", () => true, 1, async () => {}, () => Number.NaN);
  const event = { type: "mouse_wheel" as const, sessionToken: "session-secret", ts: Date.now(), payload: { deltaX: 0, deltaY: 1 } };
  await gate.accept(event);
  await assert.rejects(gate.accept(event), /input_rate_limited/);
});

test("an invalid input rate budget falls back to the bounded default", async () => {
  let delivered = 0;
  const gate = new InputEventGate("session-secret", () => true, Number.NaN, async () => { delivered++; }, () => 0);
  for (let index = 0; index < 120; index++) {
    await gate.accept({ type: "key_down", sessionToken: "session-secret", ts: Date.now(), payload: { key: "a", code: "KeyA" } });
  }
  assert.equal(delivered, 120);
  await assert.rejects(gate.accept({ type: "key_down", sessionToken: "session-secret", ts: Date.now(), payload: { key: "a", code: "KeyA" } }), /input_rate_limited/);
});

test("an excessive input rate budget is capped", async () => {
  let delivered = 0;
  const gate = new InputEventGate("session-secret", () => true, Number.MAX_SAFE_INTEGER, async () => { delivered++; }, () => 0);
  for (let index = 0; index < 1_000; index++) {
    await gate.accept({ type: "key_down", sessionToken: "session-secret", ts: Date.now(), payload: { key: "a", code: "KeyA" } });
  }
  assert.equal(delivered, 1_000);
  await assert.rejects(gate.accept({ type: "key_down", sessionToken: "session-secret", ts: Date.now(), payload: { key: "a", code: "KeyA" } }), /input_rate_limited/);
});

test("suspension blocks in-flight pointer motion until a sequenced resume release barrier",async()=>{
  const commands:Array<{command:string;args?:Record<string,unknown>}> = [];
  const gate=new InputEventGate("session-secret",()=>true,120,async(command,args)=>{commands.push({command,args});});
  const event=(type:"mouse_move"|"mouse_relative"|"release_all",sequence:number,payload:Record<string,unknown>={})=>({
    type,sessionToken:"session-secret",ts:Date.now(),sequence,payload
  });

  await gate.accept(event("mouse_move",1,{x:10,y:10}));
  await gate.suspend();
  await assert.rejects(gate.accept(event("mouse_move",2,{x:20,y:20})),/stale_pointer_event/);
  await gate.accept(event("release_all",3));
  await assert.rejects(gate.accept(event("mouse_move",2,{x:20,y:20})),/stale_pointer_event/);
  await assert.rejects(gate.accept(event("mouse_relative",2,{dx:1,dy:1})),/stale_pointer_event/);
  await gate.accept(event("mouse_move",4,{x:30,y:30}));

  assert.deepEqual(commands.map(call=>call.command),[
    "send_input_event",
    "release_remote_inputs",
    "release_remote_inputs",
    "send_input_event"
  ]);
  assert.equal((commands[0].args?.event as {sequence:number}).sequence,1);
  assert.equal((commands[3].args?.event as {sequence:number}).sequence,4);
});

test("repeated transport suspension shares one release barrier until explicit resume",async()=>{
  const commands:string[]=[];
  const gate=new InputEventGate("session-secret",()=>true,120,async command=>{commands.push(command);});
  const first=gate.suspend();
  const repeated=gate.suspend();
  assert.equal(first,repeated,"the same suspension window reuses its release promise");
  await Promise.all([first,repeated]);
  assert.deepEqual(commands,["release_remote_inputs"]);
  await gate.accept({type:"release_all",sessionToken:"session-secret",ts:Date.now(),sequence:1});
  await gate.suspend();
  assert.deepEqual(commands,["release_remote_inputs","release_remote_inputs","release_remote_inputs"],"a later suspension after the explicit resume gets a fresh barrier");
});

test("stale pointer replays are rejected before consuming the motion rate budget", async () => {
  const gate = new InputEventGate("session-secret", () => true, 17, async () => {});
  const move = (sequence: number) => ({
    type: "mouse_move" as const,
    sessionToken: "session-secret",
    ts: Date.now(),
    sequence,
    payload: { x: sequence, y: 20 },
  });

  await gate.accept(move(1));
  await assert.rejects(gate.accept(move(1)), /stale_pointer_event/);
  await gate.accept(move(2));
  await assert.rejects(gate.accept(move(3)), /input_rate_limited/);
});

test("suspension blocks queued keyboard and wheel input until release-all resumes the gate",async()=>{
  const gate=new InputEventGate("session-secret",()=>true,120,async()=>{});
  await gate.suspend();
  const base={sessionToken:"session-secret",ts:Date.now()};
  await assert.rejects(gate.accept({...base,type:"key_down",payload:{key:"a",code:"KeyA"}}),/input_suspended/);
  await assert.rejects(gate.accept({...base,type:"mouse_wheel",payload:{deltaX:0,deltaY:120}}),/input_suspended/);
  await gate.accept({...base,type:"ping"});
  await gate.accept({...base,type:"release_all",sequence:1});
  await gate.accept({...base,type:"key_down",payload:{key:"a",code:"KeyA"}});
});

test("host pause remains fail-closed after transport release-all until the host resumes it",async()=>{
  const commands:string[]=[];
  const gate=new InputEventGate("session-secret",()=>true,120,async command=>{commands.push(command);});
  const base={sessionToken:"session-secret",ts:Date.now()};
  await gate.setHostPaused(true);
  await assert.rejects(gate.accept({...base,type:"key_down",payload:{key:"a",code:"KeyA"}}),/input_host_paused/);
  await gate.accept({...base,type:"release_all"});
  await assert.rejects(gate.accept({...base,type:"mouse_wheel",payload:{deltaX:0,deltaY:120}}),/input_host_paused/);
  await gate.setHostPaused(false);
  await gate.accept({...base,type:"key_down",payload:{key:"a",code:"KeyA"}});
  assert.deepEqual(commands,["release_remote_inputs","release_remote_inputs","send_input_event"]);
});

test("an unsequenced release-all resumes pointer ordering after suspension",async()=>{
  const commands:Array<{command:string;args?:Record<string,unknown>}> = [];
  const gate=new InputEventGate("session-secret",()=>true,120,async(command,args)=>{commands.push({command,args});});
  await gate.suspend();
  const base={sessionToken:"session-secret",ts:Date.now()};
  await gate.accept({...base,type:"release_all"});
  await gate.accept({...base,type:"mouse_down",sequence:1,payload:{button:0,x:10,y:20}});
  assert.deepEqual(commands.map(command=>command.command),["release_remote_inputs","release_remote_inputs","send_input_event"]);
});
