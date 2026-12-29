import assert from "node:assert/strict";
import test from "node:test";
import { HeartbeatTracker, INPUT_EVENT_RATE_BUDGET, INTERACTIVE_INPUT_POINTER_RESERVE_MS, LatestPointer, MAX_POINTER_RATE_DURING_INTERACTION, MIN_POINTER_RATE_DURING_INTERACTION, POINTER_MAX_AGE_MS, POINTER_INTERVAL_MS, POINTER_RATE_LIMIT_RECOVERY_MS, PointerPacingBackoff, RATE_LIMITED_POINTER_INTERVAL_MS, RELATIVE_POINTER_INTERVAL_MS } from "./transportTiming.ts";

test("late pong is correlated with its probe after a newer ping", () => {
  const heartbeats = new HeartbeatTracker(0);
  const first = heartbeats.probe(0);
  const second = heartbeats.probe(2000);
  assert.equal(heartbeats.acknowledge(first, 2500), 2500);
  assert.equal(heartbeats.acknowledge(second, 2700), 700);
  assert.equal(heartbeats.acknowledge(first, 2800), null);
  assert.equal(heartbeats.acknowledge(99, 3000), null);
  assert.equal(heartbeats.expired(10699), false);
  assert.equal(heartbeats.expired(10700), true);
});

test("expired or invalid pongs cannot keep the connection alive", () => {
  const heartbeats = new HeartbeatTracker(0);
  const id = heartbeats.probe(0);
  assert.equal(heartbeats.acknowledge(id, 8000), null);
  assert.equal(heartbeats.acknowledge(NaN, 8000), null);
  assert.equal(heartbeats.expired(8000), true);
});

test("invalid monotonic times cannot create a live heartbeat or acknowledge a probe", () => {
  const heartbeats = new HeartbeatTracker(0);
  const id = heartbeats.probe(Number.NaN);
  assert.equal(heartbeats.acknowledge(id, Number.POSITIVE_INFINITY), null);
  assert.equal(heartbeats.acknowledge(id, -1), null);
  assert.equal(heartbeats.expired(Number.NaN), true);
  assert.equal(heartbeats.acknowledge(id, 1), 1);
});

test("pointer burst sends first and final positions, not stale queued movement", () => {
  let now = 0;
  let callback: (() => void) | undefined;
  const sent: number[] = [];
  const queue = new LatestPointer<number>((n) => { sent.push(n); }, 20, () => now,
    (fn) => { callback=fn; return 1 as unknown as ReturnType<typeof setTimeout>; }, () => { callback=undefined; });
  queue.push(1);
  now=5; queue.push(2); now=10; queue.push(3);
  assert.deepEqual(sent,[1]);
  now=20; callback?.();
  assert.deepEqual(sent,[1,3]);
  now=25; queue.push(4); queue.discard(); now=40; callback?.();
  assert.deepEqual(sent,[1,3]);
  queue.close(); queue.push(5); queue.flush();
  assert.deepEqual(sent,[1,3]);
});

test("a button barrier can flush pending coalesced motion through an ordered transport", () => {
  let now = 0;
  let callback: (() => void) | undefined;
  const pointerSent: number[] = [];
  const orderedSent: number[] = [];
  const queue = new LatestPointer<number>(value => { pointerSent.push(value); }, 20, () => now,
    fn => { callback = fn; return 1 as unknown as ReturnType<typeof setTimeout>; },
    () => { callback = undefined; });

  queue.push(1);
  now = 1;
  queue.push(2);
  assert.deepEqual(pointerSent, [1]);
  assert.equal(queue.flushWith(value => { orderedSent.push(value); return true; }), true);
  assert.deepEqual(orderedSent, [2]);
  assert.equal(callback, undefined);
  now = 30;
  queue.flush();
  assert.deepEqual(pointerSent, [1]);
  queue.close();
});

test("a failed button-barrier flush retains fresh motion for one bounded retry",()=>{
  let now=0;
  let callback:(()=>void)|undefined;
  let attempts=0;
  const sent:number[]=[];
  const queue=new LatestPointer<number>(value=>{sent.push(value);return true;},20,()=>now,fn=>{callback=fn;return 1 as unknown as ReturnType<typeof setTimeout>;},()=>{callback=undefined;});
  queue.push(1);
  sent.length=0;
  now=1;queue.push(2);
  assert.equal(queue.flushWith(value=>{attempts++;if(attempts>1)sent.push(value);return attempts>1;}),false);
  assert.deepEqual(sent,[]);
  now=21;callback?.();
  assert.deepEqual(sent,[2]);
  assert.equal(queue.flush(),undefined);
  queue.close();
});

test("pointer pacing can deliver a fresh position within a 60Hz frame without exceeding the input gate",()=>{
  assert.ok(POINTER_INTERVAL_MS<1000/60);assert.ok(1000/POINTER_INTERVAL_MS<=100);
  let now=0;const sent:number[]=[];
  const queue=new LatestPointer<number>(n=>{sent.push(n);},POINTER_INTERVAL_MS,()=>now,()=>1 as unknown as ReturnType<typeof setTimeout>,()=>undefined);
  queue.push(1);now=10;queue.push(2);now=12;queue.flush();assert.deepEqual(sent,[1,2]);queue.close();
});

function pointerHarness() {
  let now = 0;
  let callback: (() => void) | undefined;
  let blocked = true;
  const sent: number[] = [];
  const queue = new LatestPointer<number>(value => { if (blocked) return false; sent.push(value); return true; }, 20, () => now,
    fn => { callback=fn; return 1 as unknown as ReturnType<typeof setTimeout>; }, () => { callback=undefined; });
  return { queue, sent, tick(time:number) { now=time; const fn=callback; callback=undefined; fn?.(); },
    setTime(time:number) { now=time; }, unblock() { blocked=false; }, pending() { return callback!=null; } };
}

test("backpressure retains only the latest pointer and delivers it when the buffer drains", () => {
  const harness=pointerHarness();
  harness.queue.push(1);
  harness.setTime(5); harness.queue.push(2);
  harness.setTime(10); harness.queue.push(3);
  harness.tick(30);
  assert.deepEqual(harness.sent,[]);
  harness.unblock(); harness.setTime(35); harness.queue.flush();
  assert.deepEqual(harness.sent,[3]);
  assert.equal(harness.pending(),false);
  harness.setTime(36); harness.queue.push(4); harness.queue.flush();
  assert.deepEqual(harness.sent,[3]); // buffer callbacks cannot bypass the pacing interval
  harness.tick(55);
  assert.deepEqual(harness.sent,[3,4]);
});

test("paused pointer queues cancel retry timers and resume with only fresh latest motion",()=>{
  let now=0,callback:(()=>void)|undefined,attempts=0,blocked=true;
  const sent:number[]=[];
  const queue=new LatestPointer<number>(value=>{attempts++;if(blocked)return false;sent.push(value);return true;},20,()=>now,fn=>{callback=fn;return 1 as unknown as ReturnType<typeof setTimeout>;},()=>{callback=undefined;});
  queue.push(1);
  assert.equal(attempts,1);
  queue.pause();
  assert.equal(callback,undefined,"pausing cancels the pending retry timer");
  now=40;queue.push(2);now=80;queue.push(3);
  assert.equal(attempts,1,"new motion is coalesced without timer-driven retries while blocked");
  blocked=false;queue.resume();
  assert.deepEqual(sent,[3],"resume delivers only the freshest pending position");
  queue.close();
});

test("congested pointer expires even if timers were delayed and is not replayed after draining", () => {
  const harness=pointerHarness(); harness.queue.push(1);
  harness.tick(POINTER_MAX_AGE_MS);
  assert.equal(harness.pending(),false);
  harness.unblock(); harness.queue.flush();
  assert.deepEqual(harness.sent,[]);
  harness.queue.push(2);
  assert.deepEqual(harness.sent,[2]);
});

test("release barriers and close discard a backpressured pointer before buffer events can replay it", () => {
  const harness=pointerHarness(); harness.queue.push(1); harness.queue.discard();
  harness.unblock(); harness.queue.flush(); harness.tick(20);
  assert.deepEqual(harness.sent,[]);
  harness.queue.close(); harness.queue.push(2); harness.queue.flush();
  assert.deepEqual(harness.sent,[]); assert.equal(harness.pending(),false);
});

test("synchronous send failure that closes the queue cannot schedule a retry", () => {
  let scheduled=false;
  const queue=new LatestPointer<number>(()=>{queue.close();return false;},20,()=>0,
    ()=>{scheduled=true;return 1 as unknown as ReturnType<typeof setTimeout>;},()=>undefined);
  queue.push(1);
  assert.equal(scheduled,false);
});

test("coalesced relative motion accumulates rather than retaining only the last small delta",()=>{
  let now=0,callback:(()=>void)|undefined;
  const sent:{dx:number;dy:number}[]=[];
  const queue=new LatestPointer<{dx:number;dy:number}>(v=>{sent.push(v);return true;},10,()=>now,
    fn=>{callback=fn;return 1 as unknown as ReturnType<typeof setTimeout>;},()=>{callback=undefined;},
    (a,b)=>({dx:a.dx+b.dx,dy:a.dy+b.dy}),45);
  queue.push({dx:2,dy:-1});
  now=1;queue.push({dx:3,dy:-2});
  now=2;queue.push({dx:4,dy:-3});
  assert.deepEqual(sent,[{dx:2,dy:-1}]);
  now=10;callback?.();
  assert.deepEqual(sent,[{dx:2,dy:-1},{dx:7,dy:-5}]);
  queue.close();
});

test("relative game motion matches the 90Hz game sender budget and stays below the input gate",()=>{
  assert.equal(RELATIVE_POINTER_INTERVAL_MS,1000/90);
  assert.ok(1000/RELATIVE_POINTER_INTERVAL_MS<=120);
  let now=0,callback:(()=>void)|undefined;
  const sent:{dx:number;dy:number}[]=[];
  const queue=new LatestPointer<{dx:number;dy:number}>(value=>{sent.push(value);return true;},RELATIVE_POINTER_INTERVAL_MS,()=>now,
    fn=>{callback=fn;return 1 as unknown as ReturnType<typeof setTimeout>;},()=>{callback=undefined;},
    (older,newer)=>({dx:older.dx+newer.dx,dy:older.dy+newer.dy}),45);
  queue.push({dx:1,dy:2});
  now=8;queue.push({dx:2,dy:3});
  assert.deepEqual(sent,[{dx:1,dy:2}]);
  now=1000/80;callback?.();
  assert.deepEqual(sent,[{dx:1,dy:2},{dx:2,dy:3}]);
  queue.close();
});

test("pointer-rate backoff lasts five clean seconds and extends on repeated limits",()=>{
  const pacing=new PointerPacingBackoff();
  const base=RELATIVE_POINTER_INTERVAL_MS;
  assert.equal(pacing.interval(base,0),base);
  pacing.noteLimited(0);
  assert.equal(pacing.interval(base,1),RATE_LIMITED_POINTER_INTERVAL_MS);
  pacing.noteLimited(4_000);
  assert.equal(pacing.interval(base,POINTER_RATE_LIMIT_RECOVERY_MS+3_999),RATE_LIMITED_POINTER_INTERVAL_MS);
  assert.equal(pacing.interval(base,POINTER_RATE_LIMIT_RECOVERY_MS+4_000),base);
  pacing.noteLimited(Number.NaN);
  assert.equal(pacing.interval(base,POINTER_RATE_LIMIT_RECOVERY_MS+4_001),base);
  pacing.reset();
  assert.equal(pacing.interval(base,5_000),base);
});

test("keyboard activity reserves reliable input budget with bounded pointer pacing",()=>{
  const pacing=new PointerPacingBackoff();
  const base=RELATIVE_POINTER_INTERVAL_MS;
  pacing.noteInteractiveInput(100);
  assert.equal(pacing.interval(base,100),RATE_LIMITED_POINTER_INTERVAL_MS);
  assert.equal(pacing.interval(base,100+INTERACTIVE_INPUT_POINTER_RESERVE_MS-1),RATE_LIMITED_POINTER_INTERVAL_MS);
  pacing.noteInteractiveInput(900);
  assert.equal(pacing.interval(base,100+INTERACTIVE_INPUT_POINTER_RESERVE_MS),RATE_LIMITED_POINTER_INTERVAL_MS,"a new reliable input event extends the reserve window");
  assert.equal(pacing.interval(base,900+INTERACTIVE_INPUT_POINTER_RESERVE_MS),base,"the pointer returns to 90 Hz after keyboard activity settles");
  pacing.noteInteractiveInput(Number.NaN);
  assert.equal(pacing.interval(base,900+INTERACTIVE_INPUT_POINTER_RESERVE_MS),base,"invalid timestamps cannot prolong the reserve");
  pacing.noteInteractiveInput(2_000);
  pacing.reset();
  assert.equal(pacing.interval(base,2_001),base,"session reset clears the keyboard reserve");
});

test("pointer pacing follows reliable event bursts while preserving visible feedback",()=>{
  const pacing=new PointerPacingBackoff();
  const base=RELATIVE_POINTER_INTERVAL_MS;
  for(let index=0;index<45;index++)pacing.noteInteractiveInput(index*10);
  assert.equal(pacing.interval(base,440),1000/MAX_POINTER_RATE_DURING_INTERACTION,"light keyboard activity stays capped at 60 Hz");
  for(let index=45;index<75;index++)pacing.noteInteractiveInput(index*10);
  assert.equal(pacing.interval(base,740),1000/(INPUT_EVENT_RATE_BUDGET-75-15),"dense reliable input leaves a matching residual pointer budget");
  for(let index=75;index<INPUT_EVENT_RATE_BUDGET;index++)pacing.noteInteractiveInput(index*10);
  assert.equal(pacing.interval(base,1190),1000/MIN_POINTER_RATE_DURING_INTERACTION,"a full input event budget retains a visible 15 Hz pointer floor");
  assert.equal(pacing.interval(base,2190),base,"expired event samples restore normal 90 Hz pointer pacing");
});

test("channel backpressure slows pointer retries only until each channel drains",()=>{
  const pacing=new PointerPacingBackoff();
  const base=RELATIVE_POINTER_INTERVAL_MS;
  pacing.noteBackpressure("pointer");
  pacing.noteBackpressure("input");
  assert.equal(pacing.interval(base,0),RATE_LIMITED_POINTER_INTERVAL_MS);
  pacing.clearBackpressure("pointer");
  assert.equal(pacing.interval(base,0),RATE_LIMITED_POINTER_INTERVAL_MS,"the other channel remains backpressured");
  pacing.clearBackpressure("input");
  assert.equal(pacing.interval(base,0),base,"normal motion pacing resumes as soon as both channels drain");
  pacing.noteBackpressure("pointer");
  pacing.noteLimited(0);
  pacing.clearBackpressure("pointer");
  assert.equal(pacing.interval(base,1),RATE_LIMITED_POINTER_INTERVAL_MS,"server rate-limit feedback keeps its independent recovery window");
});

test("changing pointer pacing recalculates a pending timer without early sends",()=>{
  let now=0,callback:(()=>void)|undefined;
  const sent:number[]=[];
  const queue=new LatestPointer<number>(value=>{sent.push(value);return true;},20,()=>now,fn=>{callback=fn;return 1 as unknown as ReturnType<typeof setTimeout>;},()=>{callback=undefined;});
  queue.push(1);now=5;queue.push(2);
  queue.setIntervalMs(30);now=15;callback?.();
  assert.deepEqual(sent,[1]);
  queue.setIntervalMs(10);now=20;callback?.();
  assert.deepEqual(sent,[1,2]);
  queue.close();
});

test("invalid pointer clocks discard queued motion instead of scheduling an invalid retry",()=>{
  let now=Number.NaN;
  let scheduled=0;
  const sent:number[]=[];
  const queue=new LatestPointer<number>(value=>{sent.push(value);return true;},20,()=>now,()=>{scheduled++;return 1 as unknown as ReturnType<typeof setTimeout>;},()=>{});
  queue.push(1);
  assert.deepEqual(sent,[]);
  assert.equal(scheduled,0);
  now=Number.POSITIVE_INFINITY;
  queue.push(2);
  assert.deepEqual(sent,[]);
  assert.equal(scheduled,0);
  queue.close();
});

test("a monotonic clock rollback discards stale motion and lets fresh input send immediately",()=>{
  let now=0;
  let callback:(()=>void)|undefined;
  const sent:number[]=[];
  const queue=new LatestPointer<number>(value=>{sent.push(value);return true;},20,()=>now,
    fn=>{callback=fn;return 1 as unknown as ReturnType<typeof setTimeout>;},()=>{callback=undefined;});
  queue.push(1);
  now=5;
  queue.push(2);
  now=1;
  queue.flush();
  assert.deepEqual(sent,[1],"the queued pre-rollback coordinate is discarded");
  queue.push(3);
  assert.deepEqual(sent,[1,3],"fresh post-rollback input does not inherit the old pacing timestamp");
  assert.equal(callback,undefined);
  queue.close();
});

test("a stale pointer timer cannot bypass a newer pacing interval",()=>{
  let now=0;
  const callbacks:(()=>void)[]=[];
  const sent:number[]=[];
  const queue=new LatestPointer<number>(value=>{sent.push(value);return true;},20,()=>now,fn=>{callbacks.push(fn);return callbacks.length as unknown as ReturnType<typeof setTimeout>;},()=>{});
  queue.push(1);
  now=1;
  queue.push(2);
  queue.setIntervalMs(30);
  callbacks[0]?.();
  assert.deepEqual(sent,[1]);
  now=30;
  callbacks[1]?.();
  assert.deepEqual(sent,[1,2]);
  queue.close();
});
