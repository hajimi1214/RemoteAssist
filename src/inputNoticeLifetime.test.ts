import assert from "node:assert/strict";
import test from "node:test";
import { INPUT_HOST_PAUSED_NOTICE, INPUT_PAUSED_NOTICE, INPUT_RATE_LIMIT_NOTICE, INPUT_REJECTED_NOTICE, INPUT_RELEASED_AFTER_DISCONNECT_NOTICE, InputNoticeLifetime, shouldAnnounceInputReleaseNotice } from "./inputNoticeLifetime.ts";
import { POINTER_RATE_LIMIT_RECOVERY_MS } from "./transportTiming.ts";

function noticeHarness() {
  let notice = "";
  let nextTimer = 0;
  const timers = new Map<number, { callback: () => void; delay: number }>();
  const lifetime = new InputNoticeLifetime(
    update => { notice = typeof update === "function" ? update(notice) : update; },
    (callback, delay) => { const id = ++nextTimer; timers.set(id, {callback, delay}); return id as unknown as ReturnType<typeof setTimeout>; },
    id => { timers.delete(id as unknown as number); },
  );
  return {lifetime,timers,notice:()=>notice,fire(id:number) { const timer=timers.get(id); if(!timer)return; timers.delete(id); timer.callback(); }};
}

test("repeated rate limits restart the transient notice recovery window",()=>{
  const harness=noticeHarness();
  harness.lifetime.report("limited");
  const first=[...harness.timers.keys()][0];
  harness.lifetime.report("limited");
  const second=[...harness.timers.keys()][0];
  assert.notEqual(first,second);
  assert.equal(harness.timers.get(second)?.delay,POINTER_RATE_LIMIT_RECOVERY_MS);
  harness.fire(first);
  assert.equal(harness.notice(),INPUT_RATE_LIMIT_NOTICE);
  harness.fire(second);
  assert.equal(harness.notice(),"");
});

test("a rejection cancels the older rate-limit expiry and remains visible",()=>{
  const harness=noticeHarness();
  harness.lifetime.report("limited");
  const timer=[...harness.timers.keys()][0];
  harness.lifetime.report("rejected");
  harness.fire(timer);
  assert.equal(harness.notice(),INPUT_REJECTED_NOTICE);
  assert.equal(harness.timers.size,0);
});

test("a recovery pause remains visible until the transport reports connected",()=>{
  const harness=noticeHarness();
  harness.lifetime.report("paused");
  assert.equal(harness.notice(),INPUT_PAUSED_NOTICE);
  assert.equal(harness.timers.size,0);
  harness.lifetime.clear();
  assert.equal(harness.notice(),"");
});

test("a host pause uses a distinct manual-resume notice",()=>{
  const harness=noticeHarness();
  harness.lifetime.report("host_paused");
  assert.equal(harness.notice(),INPUT_HOST_PAUSED_NOTICE);
  assert.notEqual(harness.notice(),INPUT_PAUSED_NOTICE);
  assert.equal(harness.timers.size,0);
});

test("disconnect clear cancels pending notice expiry",()=>{
  const harness=noticeHarness();
  harness.lifetime.report("limited");
  const timer=[...harness.timers.keys()][0];
  harness.lifetime.clear();
  harness.fire(timer);
  assert.equal(harness.notice(),"");
  assert.equal(harness.timers.size,0);
});

test("a stale rate-limit timer cannot clear a newer notice",()=>{
  let notice="";
  const callbacks:(()=>void)[]=[];
  const lifetime=new InputNoticeLifetime(
    update=>{ notice=typeof update === "function" ? update(notice) : update; },
    callback=>{ callbacks.push(callback); return callbacks.length as unknown as ReturnType<typeof setTimeout>; },
    ()=>{},
  );
  lifetime.report("limited");
  lifetime.report("limited");
  callbacks[0]?.();
  assert.equal(notice,INPUT_RATE_LIMIT_NOTICE);
  callbacks[1]?.();
  assert.equal(notice,"");
});

test("the connection-end input release notice requires a manual reconnect",()=>{
  assert.match(INPUT_RELEASED_AFTER_DISCONNECT_NOTICE,/远程输入已释放/);
  assert.match(INPUT_RELEASED_AFTER_DISCONNECT_NOTICE,/手动重新连接/);
  assert.match(INPUT_RELEASED_AFTER_DISCONNECT_NOTICE,/不会自动重连/);
});

test("the same ended session announces once and a new session can announce again",()=>{
  assert.equal(shouldAnnounceInputReleaseNotice("session-1",null,"Connection lost"),true);
  assert.equal(shouldAnnounceInputReleaseNotice("session-1","session-1","Connection lost"),false);
  assert.equal(shouldAnnounceInputReleaseNotice("session-2",null,"Connection lost"),true);
  assert.equal(shouldAnnounceInputReleaseNotice("session-1",null,"Closed"),false);
});
