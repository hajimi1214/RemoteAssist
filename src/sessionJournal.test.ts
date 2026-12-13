import assert from "node:assert/strict";
import test from "node:test";
import { createSessionRecorder, filterSessionSummaries, removeSessionSummary, sanitizeSummaries, sessionDuration, sessionOutcome, sessionResult } from "./sessionJournal.ts";
import type { SessionRole, SessionSummary } from "./sessionJournal.ts";

function makeSummary(id:string,role:SessionRole,outcome:SessionSummary["outcome"],connectedAt:number|null):SessionSummary {
  return{id,role,startedAt:1000,connectedAt,endedAt:2000,outcome,route:"Unknown"};
}

test("session summary is emitted once even if close callbacks race",()=>{
  let clock=1000;const results:SessionSummary[]=[];
  const recorder=createSessionRecorder("control",s=>results.push(s),()=>clock,()=>"local-test-session-1");
  clock=2000;recorder.connected();recorder.route("P2P");clock=7000;recorder.finish("Stopped by controller");recorder.finish("Disconnected");
  assert.equal(results.length,1);assert.equal(results[0].outcome,"completed");assert.equal(sessionDuration(results[0]),"0 分 5 秒");
});
test("unconnected attempts and failed connected sessions remain distinct",()=>{
  const results:SessionSummary[]=[];const first=createSessionRecorder("share",s=>results.push(s),()=>1000,()=>"local-attempt-001");first.finish("Closed");
  const second=createSessionRecorder("control",s=>results.push(s),()=>1000,()=>"local-attempt-002");second.connected();second.finish("Connection lost");
  assert.equal(results[0].outcome,"cancelled");assert.equal(results[1].outcome,"interrupted");
  assert.equal(sessionOutcome("Disconnected",true),"interrupted");assert.equal(sessionOutcome("Session expired",true),"expired");
});
test("a rejected assistance attempt is recorded as failed before connection and interrupted after connection",()=>{
  const results:SessionSummary[]=[];
  const rejected=createSessionRecorder("share",s=>results.push(s),()=>1000,()=>"local-rejected-before-001");
  rejected.finish("Rejected");
  const ended=createSessionRecorder("share",s=>results.push(s),()=>1000,()=>"local-rejected-after-001");
  ended.connected();ended.finish("Rejected");

  assert.equal(results[0].outcome,"interrupted");
  assert.equal(sessionResult(results[0]),"failed");
  assert.equal(results[1].outcome,"interrupted");
  assert.equal(sessionResult(results[1]),"interrupted");
});
test("connected assistance interrupted by signaling shutdown is not marked completed",()=>{
  assert.equal(sessionOutcome("Signaling service unavailable",true),"interrupted");
  assert.equal(sessionOutcome("Service unavailable",true),"interrupted");
  assert.equal(sessionOutcome("Stopped by controller",true),"completed");
});
test("automatic host capture and recovery failures are interrupted before or after connection",()=>{
  for(const reason of ["Capture stopped","Connection recovery failed","Signaling connection interrupted"]){
    assert.equal(sessionOutcome(reason,true),"interrupted",`${reason} after connection`);
    assert.equal(sessionOutcome(reason,false),"interrupted",`${reason} before connection`);
  }
});
test("session results distinguish failed connection attempts from interrupted connections",()=>{
  assert.equal(sessionResult(makeSummary("local-failed-001","control","interrupted",null)),"failed");
  assert.equal(sessionResult(makeSummary("local-interrupted-001","control","interrupted",1500)),"interrupted");
});
test("a remote session end before connection is recoverable while an established end is completed",()=>{
  const results:SessionSummary[]=[];
  const pending=createSessionRecorder("control",s=>results.push(s),()=>1000,()=>"local-remote-end-before-001");
  pending.finish("Session ended");
  const connected=createSessionRecorder("control",s=>results.push(s),()=>1000,()=>"local-remote-end-after-001");
  connected.connected();connected.finish("Session ended");

  assert.equal(results[0].outcome,"interrupted");
  assert.equal(sessionResult(results[0]),"failed");
  assert.equal(results[1].outcome,"completed");
  assert.equal(sessionResult(results[1]),"completed");
});
test("session result classification preserves completed, cancelled, and expired outcomes",()=>{
  assert.equal(sessionResult(makeSummary("local-completed-001","control","completed",1500)),"completed");
  assert.equal(sessionResult(makeSummary("local-cancelled-001","share","cancelled",null)),"cancelled");
  assert.equal(sessionResult(makeSummary("local-expired-001","control","expired",1500)),"expired");
});
test("session history filters combine role and result and all selections preserve existing records",()=>{
  const records=[
    makeSummary("local-control-failed-01","control","interrupted",null),
    makeSummary("local-control-broke-001","control","interrupted",1500),
    makeSummary("local-share-failed-001","share","interrupted",null),
    makeSummary("local-share-done-001","share","completed",1500),
    makeSummary("local-control-done-001","control","completed",1500),
    makeSummary("local-control-cancel-01","control","cancelled",null),
    makeSummary("local-control-expired-01","control","expired",1500)
  ];
  assert.deepEqual(filterSessionSummaries(records,"control","failed").map(record=>record.id),["local-control-failed-01"]);
  assert.deepEqual(filterSessionSummaries(records,"control","interrupted").map(record=>record.id),["local-control-broke-001"]);
  assert.deepEqual(filterSessionSummaries(records,"all","completed").map(record=>record.id),["local-share-done-001","local-control-done-001"]);
  assert.deepEqual(filterSessionSummaries(records,"all","all"),records);
  assert.deepEqual(filterSessionSummaries(records,"share","all").map(record=>record.id),["local-share-failed-001","local-share-done-001"]);
});
test("deleting one session summary preserves the other records in their original order",()=>{
  const first=makeSummary("local-first-record-01","control","completed",1500);
  const deleted=makeSummary("local-delete-target-001","share","cancelled",null);
  const last=makeSummary("local-last-record-001","control","interrupted",1500);
  assert.deepEqual(removeSessionSummary([first,deleted,last],deleted.id),[first,last]);
});
test("deleting a missing session summary leaves records unchanged",()=>{
  const records=[makeSummary("local-existing-record-01","share","cancelled",null)];
  assert.deepEqual(removeSessionSummary(records,"local-missing-record-001"),records);
});
test("clock rollback does not produce an invalid connection timestamp",()=>{
  let clock=2000;const out:SessionSummary[]=[];const r=createSessionRecorder("control",s=>out.push(s),()=>clock,()=>"local-clock-test");
  clock=1000;r.connected();clock=3000;r.finish("Closed");assert.equal(sanitizeSummaries(out,3000).length,1);
});
test("control sessions snapshot a target name while share and code sessions stay generic",()=>{
  const results:SessionSummary[]=[];
  const direct=createSessionRecorder("control",s=>results.push(s),()=>1000,()=>"local-target-name-001");
  const target={deviceName:"机房电脑",note:"机房控制机"};
  direct.targetName(target.note||target.deviceName);target.note="更新后的备注";direct.finish("Closed");
  const code=createSessionRecorder("control",s=>results.push(s),()=>1000,()=>"local-code-session-001");code.finish("Closed");
  const share=createSessionRecorder("share",s=>results.push(s),()=>1000,()=>"local-share-session-001");share.targetName("ignored");share.finish("Closed");
  assert.equal(results[0].targetName,"机房控制机");
  assert.equal(Object.hasOwn(results[1],"targetName"),false);
  assert.equal(Object.hasOwn(results[2],"targetName"),false);
});
test("legacy and invalid target names fall back safely and sensitive fields stay outside the whitelist",()=>{
  const now=40*86400_000;
  const base={role:"control",startedAt:now-1000,connectedAt:null,endedAt:now,outcome:"cancelled",route:"Unknown"};
  const clean=sanitizeSummaries([
    {...base,id:"local-legacy-record-001"},
    {...base,id:"local-valid-name-001",targetName:"  Workstation  ",deviceId:"private-id",code:"12345678",token:"private-token",address:"https://private"},
    {...base,id:"local-empty-name-001",targetName:"   "},
    {...base,id:"local-long-name-001",targetName:"x".repeat(121)},
    {...base,id:"local-non-string-name-001",targetName:42},
    {...base,id:"local-control-name-001",targetName:"name\nwith line break"},
    {...base,id:"local-share-name-001",role:"share",targetName:"must be omitted"}
  ],now);
  assert.equal(Object.hasOwn(clean.find(record=>record.id==="local-legacy-record-001")!,"targetName"),false);
  assert.equal(clean.find(record=>record.id==="local-valid-name-001")?.targetName,"Workstation");
  for(const id of ["local-empty-name-001","local-long-name-001","local-non-string-name-001","local-control-name-001","local-share-name-001"]){
    assert.equal(Object.hasOwn(clean.find(record=>record.id===id)!,"targetName"),false);
  }
  const serialized=JSON.stringify(clean);
  for(const secret of ["private-id","12345678","private-token","https://private","must be omitted"])assert.equal(serialized.includes(secret),false);
  const sensitive=sanitizeSummaries([{
    ...base,id:"local-sensitive-fields-01",role:"control",targetName:"值班控制机",
    assistCode:"12345678",controllerToken:"controller-secret",accessToken:"access-secret",
    refreshToken:"refresh-secret",credentials:"turn-secret",sdp:"private-sdp"
  }],now);
  assert.equal(sensitive[0].targetName,"值班控制机");
  for(const key of ["assistCode","controllerToken","accessToken","refreshToken","credentials","sdp"]){
    assert.equal(Object.hasOwn(sensitive[0],key),false,`${key} must not be persisted`);
  }
});
test("saved records are bounded, time limited, deduplicated, and strip unknown fields",()=>{
  const now=40*86400_000;
  const base={role:"share",startedAt:now-1000,connectedAt:null,endedAt:now,outcome:"cancelled",route:"Unknown"};
  const records=Array.from({length:60},(_,i)=>({...base,id:`local-session-${i}`,token:"must-not-persist",code:"12345678",ip:"private"}));
  const clean=sanitizeSummaries([...records,records[0],{...base,id:"local-too-old",endedAt:0,startedAt:0}],now);
  assert.equal(clean.length,50);assert.equal(JSON.stringify(clean).includes("must-not-persist"),false);assert.equal(Object.hasOwn(clean[0],"code"),false);
  assert.deepEqual(sanitizeSummaries([{...base,id:"server-token"},{...base,id:"local-time-invalid",endedAt:now-2000}],now),[]);
  assert.deepEqual(sanitizeSummaries([{...base,id:"local-bad-date",startedAt:-1e20}],now),[]);
});
