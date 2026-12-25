import assert from "node:assert/strict";
import test from "node:test";
import { InputEventGate } from "./inputEvents.ts";
import { TouchController, TouchpadController, dispatchKeyChord, dispatchMouseClick, filledVideoLayout, isSameServerAddress, normalizeServerAddress, normalizeTouchpadMotionMode, normalizeTouchpadSensitivity, pointerMovementSamples, touchpadMotionAcceleration, touchpadSensitivityMultiplier, validRemoteText } from "./mobileInput.ts";
import type { MobileAction } from "./mobileInput.ts";
const p=(id=1,x=20,y=20,at=0)=>({id,x:x/100,y:y/100,clientX:x,clientY:y,at});
test("touchpad pointer coalescing keeps the final position and falls back safely",()=>{
  const event={clientX:30,clientY:40,getCoalescedEvents:()=>[{clientX:24,clientY:30},{clientX:28,clientY:36}]};
  assert.deepEqual(pointerMovementSamples(event).map(({clientX,clientY})=>({clientX,clientY})),[{clientX:24,clientY:30},{clientX:28,clientY:36},{clientX:30,clientY:40}]);
  assert.deepEqual(pointerMovementSamples({clientX:30,clientY:40,timeStamp:18,getCoalescedEvents:()=>[{clientX:24,clientY:30,timeStamp:12},{clientX:28,clientY:36,timeStamp:15}]}).map(sample=>sample.timeStamp),[12,15,18]);
  assert.deepEqual(pointerMovementSamples({clientX:5,clientY:7,getCoalescedEvents:()=>[]}),[{clientX:5,clientY:7}]);
  assert.deepEqual(pointerMovementSamples({clientX:8,clientY:9,getCoalescedEvents:()=>{throw new Error("unsupported");}}),[{clientX:8,clientY:9}]);
  assert.deepEqual(pointerMovementSamples({clientX:Number.NaN,clientY:9,getCoalescedEvents:()=>[]}),[]);
});
test("invalid touch samples cancel the gesture instead of emitting non-finite input",()=>{
  const touch=new TouchController();
  assert.deepEqual(touch.down({id:1,x:Number.NaN,y:.2,clientX:20,clientY:20,at:0},false),[{type:"release_all"}]);
  const touchpad=new TouchpadController();
  assert.deepEqual(touchpad.down({id:1,x:.2,y:.2,clientX:20,clientY:20,at:Number.POSITIVE_INFINITY},false),[{type:"release_all"}]);
});
test("touchpad integrates coalesced finger samples into one final remote position",()=>{
  const touchpad=new TouchpadController(1.25);touchpad.setPointer({x:.5,y:.5});touchpad.down(p(1,20,20),false);
  const event={clientX:30,clientY:40,getCoalescedEvents:()=>[{clientX:24,clientY:30},{clientX:28,clientY:36}]};
  const bounds={width:100,height:100};
  const points=pointerMovementSamples(event).map(sample=>({...p(1,30,40),clientX:sample.clientX,clientY:sample.clientY}));
  const [finalMove]=touchpad.moveMany(points,bounds);
  assert.equal(finalMove?.type,"mouse_move");
  assert.ok(Math.abs(Number(finalMove?.payload?.x)-.625)<1e-12);
  assert.ok(Math.abs(Number(finalMove?.payload?.y)-.75)<1e-12);
});
test("touchpad clamps each coalesced sample before integrating a reversal at the edge",()=>{
  const touchpad=new TouchpadController(1,false);touchpad.setPointer({x:.9,y:.5});touchpad.down(p(1,20,20,0),false);
  const [move]=touchpad.moveMany([p(1,50,20,100),p(1,0,20,200)],{width:100,height:100});
  assert.equal(move?.type,"mouse_move");
  assert.equal(move?.payload?.x,.5,"the first sample reaches the edge before the reverse sample is applied");
});
test("touchpad fast coalesced motion after an idle gap uses sample timing and bounded acceleration",()=>{
  const touchpad=new TouchpadController(1);touchpad.setPointer({x:.1,y:.5});touchpad.down(p(1,0,20,0),false);
  const samples=pointerMovementSamples({clientX:23,clientY:20,timeStamp:1005,getCoalescedEvents:()=>[
    {clientX:20,clientY:20,timeStamp:1000},
    {clientX:23,clientY:20,timeStamp:1005},
  ]}).map(sample=>({...p(1,sample.clientX,sample.clientY,sample.timeStamp??1005),clientX:sample.clientX,clientY:sample.clientY}));
  const [move]=touchpad.moveMany(samples,{width:100,height:100});
  const expected=.1+.2*touchpadMotionAcceleration(20,1000/60)+.03*touchpadMotionAcceleration(3,5);
  assert.equal(move?.type,"mouse_move");
  assert.ok(Math.abs(Number(move?.payload?.x)-expected)<1e-12,"idle time must not dilute the fast first sample, and each sample keeps its own speed estimate");
  assert.ok((touchpad.position()?.x??0)<=.1+.23*1.75,"acceleration must remain within the existing upper bound");
});
test("touchpad coalesces multi-touch scroll samples into one cumulative wheel event",()=>{
  const touchpad=new TouchpadController();touchpad.setPointer({x:.5,y:.5});touchpad.down(p(1,20,20),false);touchpad.down(p(2,40,20),false);
  const event={clientX:40,clientY:30,getCoalescedEvents:()=>[{clientX:40,clientY:22},{clientX:40,clientY:25}]};
  const points=pointerMovementSamples(event).map(sample=>({...p(2,40,30),clientX:sample.clientX,clientY:sample.clientY}));
  assert.deepEqual(touchpad.moveMany(points,{width:100,height:100}),[{type:"mouse_wheel",payload:{deltaX:0,deltaY:-5}}]);
});
test("touchpad preserves horizontal two-finger scroll in the bounded wheel payload",()=>{
  const touchpad=new TouchpadController();touchpad.setPointer({x:.5,y:.5});touchpad.down(p(1,20,20),false);touchpad.down(p(2,40,20),false);
  assert.deepEqual(touchpad.move(p(2,50,20),{width:100,height:100}),[{type:"mouse_wheel",payload:{deltaX:-5,deltaY:0}}]);
});
test("touchpad cursor acceleration preserves slow precision and bounds fast sweeps",()=>{
  assert.equal(touchpadMotionAcceleration(10,100),1);
  assert.equal(touchpadMotionAcceleration(10,0),1);
  assert.equal(touchpadMotionAcceleration(Number.NaN,5),1);
  assert.equal(touchpadMotionAcceleration(10,5),1.75);

  const precise=new TouchpadController(1);precise.setPointer({x:.5,y:.5});precise.down(p(1,10,10,0),false);
  const preciseMove=precise.move(p(1,20,10,100),{width:100,height:100})[0];
  assert.equal(preciseMove?.payload?.x,.6);
  const fast=new TouchpadController(1);fast.setPointer({x:.5,y:.5});fast.down(p(1,10,10,0),false);
  const fastMove=fast.move(p(1,20,10,5),{width:100,height:100})[0];
  assert.equal(fastMove?.payload?.x,.675,"the same fast finger sweep covers more remote desktop distance");
});
test("touch taps click only on release, movement does not accidentally click",()=>{
  const t=new TouchController(); assert.equal(t.down(p(),false)[0].type,"mouse_move");
  assert.deepEqual(t.up(p(1,20,20,100)).map(a=>a.type),["mouse_down","mouse_up"]);
  t.down(p(),false);t.move(p(1,40,40,30));assert.deepEqual(t.up(p(1,40,40,100)),[]);
});
test("drag releases, cancellation and second fingers never synthesize a tap",()=>{
  const t=new TouchController();assert.equal(t.down(p(),true)[0].type,"mouse_down");
  assert.equal(t.up(p(1,30,30,100))[0].type,"mouse_up");
  t.down(p(),true);assert.equal(t.down(p(2),false)[0].type,"release_all");
  assert.equal(t.move(p(2,20,60,60))[0].type,"mouse_wheel");
  assert.deepEqual(t.up(p(1,20,20,100)),[]);assert.deepEqual(t.up(p(2,20,60,100)),[]);
  t.down(p(),true);assert.equal(t.cancel()[0].type,"release_all");assert.deepEqual(t.up(p()),[]);
});
test("two-finger scroll cannot turn the remaining finger into a click",()=>{
  const t=new TouchController();t.down(p(1,20,20),false);t.down(p(2,40,20),false);
  assert.equal(t.move(p(2,40,50))[0].type,"mouse_wheel");assert.deepEqual(t.up(p(1,20,20,80)),[]);
  assert.deepEqual(t.move(p(2,40,70)),[]);assert.deepEqual(t.up(p(2,40,70,140)),[]);
  t.down(p(1,20,20,200),false);t.down(p(2,40,20,200),false);assert.equal(t.move(p(2,40,50,230))[0].type,"mouse_wheel");
});
test("long press and distant up without move do not activate desktop",()=>{
  const t=new TouchController();t.down(p(),false);assert.deepEqual(t.up(p(1,20,20,1000)),[]);
  t.down(p(),false);assert.deepEqual(t.up(p(1,80,80,100)),[]);
});
test("finger jitter stays a tap but interrupted pointer capture cannot replay it",()=>{
  const t=new TouchController();t.down(p(),false);assert.ok(t.hasPointer(1));t.move(p(1,29,28,100));
  assert.deepEqual(t.up(p(1,29,28,200)).map(action=>action.type),["mouse_down","mouse_up"]);assert.equal(t.hasPointer(1),false);
  t.down(p(),true);t.cancel();assert.deepEqual(t.up(p(1,20,20,200)),[]);
});
test("filled video layout preserves source ratio while covering the viewport",()=>{
  const layout=filledVideoLayout({width:1200,height:800},{width:1920,height:1080});
  assert.equal(layout.height,800);assert.ok(layout.width>=1200);assert.equal(layout.width/layout.height,1920/1080);
  assert.deepEqual(filledVideoLayout({width:0,height:800},{width:1920,height:1080}),{width:0,height:0,scale:1});
});
test("Unicode text accepts bounded composed input and rejects malformed/control data",()=>{
  assert.ok(validRemoteText("中文 🙂\nhello\tworld"));assert.ok(validRemoteText("a".repeat(128)));
  for(const s of ["","a".repeat(129),"\u0000","\u001b","\ud800","\udc00"])assert.equal(validRemoteText(s),false);
});
test("Android service address cannot embed secrets, paths or insecure transport",()=>{
  assert.equal(normalizeServerAddress(" https://assist.example.com/ "),"https://assist.example.com");
  for(const s of ["http://example.com","https://user:pass@example.com","https://example.com/a","https://example.com/?token=a","https://example.com/#a"])assert.throws(()=>normalizeServerAddress(s));
});
test("same service comparison folds URL case, default HTTPS port and trailing slash",()=>{
  assert.equal(isSameServerAddress("https://ASSIST.example.com:443/","https://assist.example.com"),true);
});
test("same service comparison rejects different or invalid addresses",()=>{
  assert.equal(isSameServerAddress("https://other.example.com","https://assist.example.com"),false);
  for(const current of ["","not a URL","http://assist.example.com"])assert.equal(isSameServerAddress("https://assist.example.com",current),false);
  assert.equal(isSameServerAddress("https://assist.example.com/path","https://assist.example.com"),false);
});
test("development service address accepts local HTTP only in development mode",()=>{
  assert.equal(normalizeServerAddress("http://localhost:8080",true),"http://localhost:8080");
  assert.equal(normalizeServerAddress("http://127.0.0.1:8080",true),"http://127.0.0.1:8080");
  for(const address of ["http://localhost:8080","http://assist.example.com","http://192.168.0.20:8080"])assert.throws(()=>normalizeServerAddress(address,false));
  for(const address of ["http://assist.example.com","http://192.168.0.20:8080"])assert.throws(()=>normalizeServerAddress(address,true));
});
test("touchpad repositions relatively without jumping to a new finger contact",()=>{
  const t=new TouchpadController(1);t.setPointer({x:.4,y:.5});
  assert.deepEqual(t.down(p(1,10,10),false)[0].payload,{x:.4,y:.5,button:0});
  assert.deepEqual(t.move(p(1,30,40),{width:100,height:100})[0].payload,{x:.6000000000000001,y:.8,button:0});
  assert.deepEqual(t.up(p(1,30,40,100)),[]);
  assert.deepEqual(t.down(p(1,80,80,200),false)[0].payload,{x:.6000000000000001,y:.8,button:0});
  assert.deepEqual(t.up(p(1,80,80,300)).map(action=>action.type),["mouse_down","mouse_up"]);
});
test("touchpad recenters only through an explicit bounded mouse movement",()=>{
  const touchpad=new TouchpadController(1,false);
  touchpad.setPointer({x:.9,y:.1});
  assert.deepEqual(touchpad.centerPointer(),{type:"mouse_move",payload:{x:.5,y:.5,button:0}});
  assert.deepEqual(touchpad.position(),{x:.5,y:.5});
  touchpad.down(p(1,20,20,0),false);
  assert.deepEqual(touchpad.move(p(1,30,40,100),{width:100,height:100})[0]?.payload,{x:.6,y:.7,button:0},
    "subsequent relative motion starts from the centered cursor");
});
test("touchpad drag applies the final pointer-up movement before releasing the button",()=>{
  const touchpad=new TouchpadController();touchpad.setPointer({x:.5,y:.5});
  touchpad.down(p(1,10,10,0),true);
  assert.deepEqual(touchpad.up(p(1,30,40,100),{width:100,height:100}),[
    {type:"mouse_move",payload:{x:.75,y:.875,button:0}},
    {type:"mouse_up",payload:{x:.75,y:.875,button:0}},
  ]);
});
test("coalesced touchpad scroll remains within one bounded wheel event and preserves the remainder",()=>{
  const touchpad=new TouchpadController();
  touchpad.setPointer({x:.5,y:.5});
  touchpad.down(p(1,10,10),false);touchpad.down(p(2,30,10),false);
  const coalesced=Array.from({length:4},(_,index)=>p(2,30,100+index*100));
  const first=touchpad.moveMany(coalesced,{width:100,height:100});
  assert.deepEqual(first,[{type:"mouse_wheel",payload:{deltaX:0,deltaY:-120}}]);
  const remainder=touchpad.move(p(2,30,501,16),{width:100,height:100});
  assert.deepEqual(remainder,[{type:"mouse_wheel",payload:{deltaX:0,deltaY:-120}}],"the remaining coalesced scroll is drained by later movement without exceeding the native payload bound");
});
test("coalesced scroll backlog is bounded so reversing direction does not replay stale wheel motion",()=>{
  const touchpad=new TouchpadController();
  touchpad.setPointer({x:.5,y:.5});
  touchpad.down(p(1,10,10),false);touchpad.down(p(2,30,10),false);
  const burst=Array.from({length:20},(_,index)=>p(2,30,100+index*100));
  assert.deepEqual(touchpad.moveMany(burst,{width:100,height:100}),[{type:"mouse_wheel",payload:{deltaX:0,deltaY:-120}}]);
  assert.deepEqual(touchpad.move(p(2,30,1800,16),{width:100,height:100}),[{type:"mouse_wheel",payload:{deltaX:0,deltaY:-20}}],"a short reversal cancels most of the bounded remainder instead of flushing a long stale-scroll backlog");
});
test("coalesced touchpad wheel output passes the authorized input gate",async()=>{
  const touchpad=new TouchpadController();
  touchpad.setPointer({x:.5,y:.5});
  touchpad.down(p(1,10,10),false);touchpad.down(p(2,30,10),false);
  const actions=touchpad.moveMany(Array.from({length:20},(_,index)=>p(2,30,100+index*100)),{width:100,height:100});
  const delivered:Record<string,unknown>[]=[];
  const gate=new InputEventGate("mobile-session",()=>true,120,async(command,args)=>{if(command==="send_input_event")delivered.push(args?.event as Record<string,unknown>);});
  for(const action of actions)await gate.accept({ ...action,sessionToken:"mobile-session",ts:Date.now() });
  assert.deepEqual(delivered.map(event=>event.type),["mouse_wheel"]);
  assert.deepEqual(delivered[0]?.payload,{deltaX:0,deltaY:-120});
});
test("a paced touchpad gesture delivers its bounded release tail through the input gate",async()=>{
  const touchpad=new TouchpadController();
  touchpad.setPointer({x:.5,y:.5});
  touchpad.down(p(1,10,10,0),false);touchpad.down(p(2,30,10,0),false);
  const actions=[
    ...touchpad.move(p(2,30,20,0),{width:100,height:100}),
    ...touchpad.move(p(2,30,40,5),{width:100,height:100}),
    ...touchpad.up(p(2,30,40,6)),
    ...touchpad.up(p(1,10,10,7)),
  ];
  const delivered:Record<string,unknown>[]=[];
  const gate=new InputEventGate("mobile-session",()=>true,120,async(command,args)=>{if(command==="send_input_event")delivered.push(args?.event as Record<string,unknown>);});
  for(const action of actions)await gate.accept({...action,sessionToken:"mobile-session",ts:Date.now()});
  assert.deepEqual(delivered.map(event=>(event.payload as Record<string,unknown>).deltaY),[-5,-10]);
});
test("touchpad scroll pacing coalesces 120Hz motion below the reserved input budget",()=>{
  const touchpad=new TouchpadController();
  touchpad.setPointer({x:.5,y:.5});
  touchpad.down(p(1,10,10,0),false);touchpad.down(p(2,30,10,0),false);
  const first=touchpad.move(p(2,30,20,0),{width:100,height:100});
  const second=touchpad.move(p(2,30,30,8),{width:100,height:100});
  const third=touchpad.move(p(2,30,40,16),{width:100,height:100});
  assert.deepEqual(first,[{type:"mouse_wheel",payload:{deltaX:0,deltaY:-5}}]);
  assert.deepEqual(second,[],"a touch sample inside the 90Hz interval is accumulated, not rate-limited by the host");
  assert.deepEqual(third,[{type:"mouse_wheel",payload:{deltaX:0,deltaY:-10}}]);
});
test("touchpad release flushes one bounded scroll tail when pacing deferred it",()=>{
  const touchpad=new TouchpadController();
  touchpad.setPointer({x:.5,y:.5});
  touchpad.down(p(1,10,10,0),false);touchpad.down(p(2,30,10,0),false);
  assert.deepEqual(touchpad.move(p(2,30,20,0),{width:100,height:100}),[{type:"mouse_wheel",payload:{deltaX:0,deltaY:-5}}]);
  assert.deepEqual(touchpad.move(p(2,30,40,5),{width:100,height:100}),[]);
  assert.deepEqual(touchpad.up(p(2,30,40,6)),[]);
  assert.deepEqual(touchpad.up(p(1,10,10,7)),[{type:"mouse_wheel",payload:{deltaX:0,deltaY:-10}}]);
});
test("touchpad release includes the final pointer-up position in its scroll tail",()=>{
  const touchpad=new TouchpadController();
  touchpad.setPointer({x:.5,y:.5});
  touchpad.down(p(1,10,10,0),false);touchpad.down(p(2,30,10,0),false);
  assert.deepEqual(touchpad.move(p(2,30,20,0),{width:100,height:100}),[{type:"mouse_wheel",payload:{deltaX:0,deltaY:-5}}]);
  assert.deepEqual(touchpad.up(p(2,30,40,5)),[]);
  assert.deepEqual(touchpad.up(p(1,10,10,6)),[{type:"mouse_wheel",payload:{deltaX:0,deltaY:-10}}]);
});
test("touchpad release drains the full bounded pending tail as two safe wheel events",()=>{
  const touchpad=new TouchpadController();
  touchpad.setPointer({x:.5,y:.5});
  touchpad.down(p(1,10,10,0),false);touchpad.down(p(2,30,10,0),false);
  assert.deepEqual(touchpad.move(p(2,30,20,0),{width:100,height:100}),[{type:"mouse_wheel",payload:{deltaX:0,deltaY:-5}}]);
  const burst=Array.from({length:8},(_,index)=>p(2,30,100+index*100,5));
  assert.deepEqual(touchpad.moveMany(burst,{width:100,height:100}),[]);
  assert.deepEqual(touchpad.up(p(2,30,800,6)),[]);
  assert.deepEqual(touchpad.up(p(1,10,10,21)),[
    {type:"mouse_wheel",payload:{deltaX:0,deltaY:-120}},
    {type:"mouse_wheel",payload:{deltaX:0,deltaY:-120}},
  ]);
});
test("touchpad sensitivity preferences accept the three levels and default missing or invalid values to standard",()=>{
  assert.deepEqual(touchpadSensitivityMultiplier,{low:0.75,standard:1.25,high:2});
  assert.equal(normalizeTouchpadSensitivity("low"),"low");
  assert.equal(normalizeTouchpadSensitivity("standard"),"standard");
  assert.equal(normalizeTouchpadSensitivity("high"),"high");
  for(const value of [null,undefined,"","invalid","1.25"])assert.equal(normalizeTouchpadSensitivity(value),"standard");
});
test("touchpad motion preference defaults to accelerated and accepts explicit linear mode",()=>{
  assert.equal(normalizeTouchpadMotionMode("accelerated"),"accelerated");
  assert.equal(normalizeTouchpadMotionMode("linear"),"linear");
  for(const value of [null,undefined,"","invalid"])assert.equal(normalizeTouchpadMotionMode(value),"accelerated");
});
test("linear touchpad motion keeps sensitivity and releases a held drag",()=>{
  const touchpad=new TouchpadController(touchpadSensitivityMultiplier.high);touchpad.setPointer({x:.5,y:.5});
  touchpad.down(p(1,10,10,0),true);touchpad.setAccelerationEnabled(false);
  assert.deepEqual(touchpad.up(p(1,30,20,5),{width:100,height:100}),[
    {type:"mouse_move",payload:{x:.9,y:.7,button:0}},
    {type:"mouse_up",payload:{x:.9,y:.7,button:0}},
  ]);
  assert.equal(touchpad.hasPointer(1),false);
});
test("touchpad sensitivity levels scale the same relative finger movement",()=>{
  for(const [level,multiplier] of Object.entries(touchpadSensitivityMultiplier)){
    const t=new TouchpadController(multiplier);t.setPointer({x:.5,y:.5});
    t.down(p(1,20,20),false);
    const move=t.move(p(1,30,20,100),{width:100,height:100})[0];
    assert.equal(move.type,"mouse_move",`${level} must retain relative cursor movement`);
    assert.ok(Math.abs(Number(move.payload?.x)-(.5+.1*multiplier))<1e-12,`${level} must apply ${multiplier}x horizontal sensitivity`);
    assert.equal(move.payload?.y,.5,`${level} must not change the unmoved axis`);
  }
});
test("touchpad applies a dynamically selected sensitivity to subsequent movement",()=>{
  const t=new TouchpadController(touchpadSensitivityMultiplier.standard);t.setPointer({x:.5,y:.5});
  t.down(p(1,20,20),false);
  t.setSensitivity(touchpadSensitivityMultiplier.high);
  t.move(p(1,30,20,100),{width:100,height:100});
  assert.ok(Math.abs((t.position()?.x??0)-.7)<1e-12,"switching from standard to high must apply 2x to the subsequent move");
});
test("touchpad sensitivity keeps edge clamping and the default standard multiplier",()=>{
  const defaultTouchpad=new TouchpadController();defaultTouchpad.setPointer({x:.5,y:.5});
  defaultTouchpad.down(p(1,20,20),false);
  defaultTouchpad.move(p(1,30,20,100),{width:100,height:100});
  assert.ok(Math.abs((defaultTouchpad.position()?.x??0)-.625)<1e-12,"the default constructor must retain 1.25x movement");

  const highSensitivity=new TouchpadController(touchpadSensitivityMultiplier.high);highSensitivity.setPointer({x:.9,y:.1});
  highSensitivity.down(p(1,20,20),false);
  highSensitivity.move(p(1,40,0,30),{width:100,height:100});
  assert.deepEqual(highSensitivity.position(),{x:1,y:0});
});
test("touchpad clamps only actual captured motion and never clicks after multi-touch or cancellation",()=>{
  const t=new TouchpadController();assert.equal(t.position(),undefined);assert.deepEqual(t.move(p(1),{width:100,height:100}),[]);
  t.down(p(1,20,20),true);t.move(p(1,400,-400),{width:100,height:100});assert.deepEqual(t.position(),{x:1,y:0});
  assert.equal(t.down(p(2,30,30),false)[0].type,"release_all");assert.equal(t.move(p(2,30,70),{width:100,height:100})[0].type,"mouse_wheel");
  assert.deepEqual(t.up(p(1,400,-400,100)),[]);assert.deepEqual(t.up(p(2,30,70,100)),[]);
  t.down(p(),true);assert.equal(t.cancel()[0].type,"release_all");assert.deepEqual(t.up(p(1,20,20,200)),[]);
});
test("one-shot chords release target and modifiers in reverse order",()=>{
  const actions:MobileAction[]=[];
  assert.equal(dispatchKeyChord(action=>{actions.push(action);return true;},"c","KeyC",["Control","Shift","Control"]),true);
  assert.deepEqual(actions.map(action=>`${action.type}:${action.payload?.key}`),["key_down:Control","key_down:Shift","key_down:c","key_up:c","key_up:Shift","key_up:Control"]);
});
test("failed chord delivery attempts every release and a release-all barrier",()=>{
  for(const throws of[false,true]){
    const actions:MobileAction[]=[];
    const success=dispatchKeyChord(action=>{actions.push(action);if(action.type==="key_down"&&action.payload?.key==="v"){if(throws)throw new Error("closed");return false;}return true;},"v","KeyV",["Control","Alt"]);
    assert.equal(success,false);assert.deepEqual(actions.slice(-4).map(action=>`${action.type}:${action.payload?.key??""}`),["key_up:v","key_up:Alt","key_up:Control","release_all:"]);
  }
});
test("mobile mouse click sends down and up with the same payload when accepted",()=>{
  const payload={x:.25,y:.75,button:2},actions:MobileAction[]=[];let releases=0;
  assert.equal(dispatchMouseClick(action=>{actions.push(action);return true;},payload,()=>releases++),true);
  assert.deepEqual(actions.map(action=>action.type),["mouse_down","mouse_up"]);
  assert.equal(actions[0].payload,payload);assert.equal(actions[1].payload,payload);assert.equal(releases,0);
});
test("mobile mouse click still attempts mouse-up when mouse-down is rejected or throws",()=>{
  for(const throws of [false,true]){
    const actions:MobileAction[]=[];let releases=0;
    const accepted=dispatchMouseClick(action=>{actions.push(action);if(action.type==="mouse_down"){if(throws)throw new Error("send failed");return false;}return true;},{x:.5,y:.5,button:0},()=>releases++);
    assert.equal(accepted,false);assert.deepEqual(actions.map(action=>action.type),["mouse_down","mouse_up"]);assert.equal(releases,0);
  }
});
test("mobile mouse click falls back to release when mouse-up is rejected or throws",()=>{
  for(const throws of [false,true]){
    const actions:MobileAction[]=[];let releases=0;
    const accepted=dispatchMouseClick(action=>{actions.push(action);if(action.type==="mouse_up"){if(throws)throw new Error("send failed");return false;}return true;},{x:.5,y:.5,button:0},()=>releases++);
    assert.equal(accepted,false);assert.deepEqual(actions.map(action=>action.type),["mouse_down","mouse_up"]);assert.equal(releases,1);
  }
});
