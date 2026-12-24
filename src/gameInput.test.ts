import assert from "node:assert/strict";
import test from "node:test";
import { clampGameDelta, normalizedTouchpadDelta, relativeMouseSample, RelativeMouseAccumulator, RelativeMouseFrameQueue, shouldForwardRemoteKey, validGameDelta } from "./gameInput.ts";

function createFrameScheduler(){
  let nextId=1;
  const callbacks=new Map<number,()=>void>();
  const cancelled:number[]=[];
  return{
    schedule(callback:()=>void){const id=nextId++;callbacks.set(id,callback);return id;},
    cancel(id:number){cancelled.push(id);callbacks.delete(id);},
    runNext(){const entry=callbacks.entries().next().value as [number,()=>void]|undefined;if(!entry)return;callbacks.delete(entry[0]);entry[1]();},
    pending(){return callbacks.size;},
    cancelled,
  };
}

test("relative game pointer samples preserve sign and bounded sensitivity",()=>{
  assert.deepEqual(relativeMouseSample(5,-4,1.5),{type:"mouse_relative",payload:{dx:8,dy:-6}});
  assert.equal(relativeMouseSample(0.2,0.2),null);
  assert.deepEqual(relativeMouseSample(900,-900),{type:"mouse_relative",payload:{dx:900,dy:-900}});
  assert.deepEqual(relativeMouseSample(5000,-5000),{type:"mouse_relative",payload:{dx:1024,dy:-1024}});
  assert.equal(relativeMouseSample(1,1,99),null);
  assert.equal(validGameDelta(1024),true);assert.equal(validGameDelta(-1024),true);
  for(const value of [1025,-1025,0.5,NaN,Infinity,"2"])assert.equal(validGameDelta(value),false);
  assert.equal(clampGameDelta(NaN),0);
});

test("touchpad converts only differences between captured video points to game deltas",()=>{
  assert.deepEqual(normalizedTouchpadDelta({x:0.5,y:0.5},{x:0.51,y:0.48},1920,1080),{type:"mouse_relative",payload:{dx:24,dy:-27}});
  assert.equal(normalizedTouchpadDelta({x:0.5,y:0.5},{x:0.50001,y:0.50001},1920,1080),null);
  assert.equal(normalizedTouchpadDelta({x:0,y:0},{x:1,y:1},0,1080),null);
});

test("relative mouse accumulator preserves fractional motion across DOM samples",()=>{
  const mouse=new RelativeMouseAccumulator();
  for(let i=0;i<19;i++)assert.equal(mouse.sample(0.05,0.05),null);
  assert.deepEqual(mouse.sample(0.05,0.05),{type:"mouse_relative",payload:{dx:1,dy:1}});
  assert.equal(mouse.sample(-0.4,-0.4,1),null);
  assert.deepEqual(mouse.sample(-0.6,-0.6,1),{type:"mouse_relative",payload:{dx:-1,dy:-1}});
});

test("relative mouse accumulator clears fractional state when sensitivity or input validity changes",()=>{
  const mouse=new RelativeMouseAccumulator();
  assert.equal(mouse.sample(0.75,0),null);
  assert.equal(mouse.sample(0.1,0,2),null); // sensitivity change starts a fresh accumulation
  assert.equal(mouse.sample(0.25,0,2),null);
  assert.deepEqual(mouse.sample(0.3,0,2),{type:"mouse_relative",payload:{dx:1,dy:0}});
  assert.equal(mouse.sample(0.75,0),null); // another sensitivity change
  assert.equal(mouse.sample(Number.NaN,0),null); // invalid input clears rather than retaining a stale fraction
  assert.deepEqual(mouse.sample(1.25,0),{type:"mouse_relative",payload:{dx:1,dy:0}});
  assert.deepEqual(mouse.sample(10000,0),{type:"mouse_relative",payload:{dx:1024,dy:0}});
  assert.equal(mouse.sample(Infinity,0),null);
  assert.deepEqual(mouse.sample(1,0),{type:"mouse_relative",payload:{dx:1,dy:0}});
});

test("relative mouse frame queue sends the first move immediately and coalesces continuous motion",()=>{
  const scheduler=createFrameScheduler();
  const sent:Array<[number,number]>=[];
  const queue=new RelativeMouseFrameQueue((dx,dy)=>{sent.push([dx,dy]);return true;},scheduler.schedule,scheduler.cancel);
  assert.equal(queue.push(1,0),true);
  assert.deepEqual(sent,[[1,0]]);
  assert.equal(queue.push(5,-3),true);
  assert.equal(queue.push(-2,1),true);
  assert.deepEqual(sent,[[1,0]]);
  scheduler.runNext();
  assert.deepEqual(sent,[[1,0],[3,-2]]);
  assert.equal(scheduler.pending(),1,"active movement keeps one frame window open");
  queue.push(4,2);
  scheduler.runNext();
  assert.deepEqual(sent,[[1,0],[3,-2],[4,2]]);
  assert.equal(scheduler.pending(),1);
  scheduler.runNext();
  assert.equal(scheduler.pending(),0,"one idle frame ends the coalescing window");
  assert.equal(queue.push(2,1),true);
  assert.deepEqual(sent.at(-1),[2,1],"the first sample after idle remains immediate");
  queue.reset();
});

test("relative mouse frame queue flushes bounded signed chunks before input edges",()=>{
  const scheduler=createFrameScheduler();
  const sent:Array<[number,number]>=[];
  const queue=new RelativeMouseFrameQueue((dx,dy)=>{sent.push([dx,dy]);return true;},scheduler.schedule,scheduler.cancel);
  queue.push(1,0);
  for(let index=0;index<4;index++)assert.equal(queue.push(1024,-1024),true);
  assert.equal(queue.push(1,0),false,"overflow is rejected instead of silently growing the pending backlog");
  assert.equal(queue.flush(),true);
  sent.push([0,0]);
  assert.deepEqual(sent,[[1,0],[1024,-1024],[1024,-1024],[1024,-1024],[1024,-1024],[0,0]]);
  assert.equal(scheduler.pending(),0,"flush cancels frame work before the following edge");
});

test("relative mouse frame queue bounds 120 input samples to one immediate send plus one per frame",()=>{
  const scheduler=createFrameScheduler();
  const sent:Array<[number,number]>=[];
  const queue=new RelativeMouseFrameQueue((dx,dy)=>{sent.push([dx,dy]);return true;},scheduler.schedule,scheduler.cancel);
  for(let index=0;index<120;index++){
    assert.equal(queue.push(1,index%2===0?1:-1),true);
    if(index%2===1)scheduler.runNext();
  }
  assert.equal(queue.flush(),true);
  assert.equal(sent.length,61);
  assert.equal(sent.reduce((sum,[dx])=>sum+dx,0),120,"frame batching preserves horizontal relative distance");
  assert.equal(sent.reduce((sum,[,dy])=>sum+dy,0),0,"opposite vertical samples cancel without shifting order");
});

test("relative mouse frame queue reset cancels stale sums and failed sends clear queued motion",()=>{
  const scheduler=createFrameScheduler();
  const sent:Array<[number,number]>=[];
  const queue=new RelativeMouseFrameQueue((dx,dy)=>{sent.push([dx,dy]);return sent.length!==3;},scheduler.schedule,scheduler.cancel);
  queue.push(1,0);
  queue.push(6,-2);
  queue.reset();
  scheduler.runNext();
  assert.deepEqual(sent,[[1,0]]);
  assert.equal(scheduler.pending(),0);
  assert.equal(queue.push(2,0),true);
  assert.equal(queue.push(4,0),true);
  scheduler.runNext();
  assert.deepEqual(sent,[[1,0],[2,0],[4,0]],"failed delivery clears pending motion without blocking future input");
  assert.equal(queue.push(8,0),true);
  assert.deepEqual(sent.at(-1),[8,0]);
});

test("only repeated keydown events are suppressed while game pointer lock is active",()=>{
  assert.equal(shouldForwardRemoteKey("key_down",false,true),true);
  assert.equal(shouldForwardRemoteKey("key_down",true,true),false);
  assert.equal(shouldForwardRemoteKey("key_up",true,true),true);
  assert.equal(shouldForwardRemoteKey("key_down",true,false),true);
});

