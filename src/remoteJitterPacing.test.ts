import assert from "node:assert/strict";
import test from "node:test";
import { RemoteJitterBitratePolicy } from "./remoteJitterPacing.ts";

test("sustained remote jitter caps sender bitrate after two fresh windows",()=>{
  const policy=new RemoteJitterBitratePolicy();
  assert.equal(policy.observe(35,0),false);
  assert.equal(policy.limit(8_000_000,0),8_000_000);
  assert.equal(policy.observe(35,1_500),true);
  assert.equal(policy.limit(8_000_000,1_500),6_000_000);
});

test("severe remote jitter lowers the bitrate cap further after separate reports",()=>{
  const policy=new RemoteJitterBitratePolicy();
  policy.observe(35,0);
  policy.observe(35,1_500);
  assert.equal(policy.observe(120,3_000),false);
  assert.equal(policy.observe(120,4_500),true);
  assert.equal(policy.limit(8_000_000,4_500),4_000_000);
});

test("alternating ordinary and severe jitter activates the ordinary cap but not severe escalation",()=>{
  const policy=new RemoteJitterBitratePolicy();
  assert.equal(policy.observe(35,0),false);
  assert.equal(policy.observe(120,1_500),true);
  assert.equal(policy.limit(8_000_000,1_500),6_000_000);
  assert.equal(policy.observe(35,3_000),false);
  assert.equal(policy.observe(120,4_500),false,"one severe sample after moderate pressure does not escalate");
  assert.equal(policy.limit(8_000_000,4_500),6_000_000);
  assert.equal(policy.observe(120,6_000),true,"consecutive severe reports raise the cap to the severe tier");
  assert.equal(policy.limit(8_000_000,6_000),4_000_000);
});

test("moderate jitter cannot recover a severe bitrate cap; healthy windows recover one tier at a time",()=>{
  const policy=new RemoteJitterBitratePolicy();
  policy.observe(120,0);
  policy.observe(120,1_500);
  assert.equal(policy.limit(8_000_000,1_500),4_000_000);
  for(const time of [2_000,3_500,5_000,6_500])policy.observe(25,time);
  assert.equal(policy.limit(8_000_000,6_500),4_000_000);
  for(const time of [7_000,8_500,10_000])assert.equal(policy.observe(15,time),false);
  assert.equal(policy.observe(15,11_500),true);
  assert.equal(policy.limit(8_000_000,11_500),6_000_000);
});

test("four healthy windows over four seconds recover the remaining bitrate tier",()=>{
  const policy=new RemoteJitterBitratePolicy();
  policy.observe(120,0);
  policy.observe(120,1_500);
  policy.observe(15,2_000);
  policy.observe(15,3_500);
  policy.observe(15,5_000);
  policy.observe(15,6_500);
  policy.observe(15,8_000);
  assert.equal(policy.limit(8_000_000,8_000),6_000_000);
  for(const time of [9_500,11_000])assert.equal(policy.observe(15,time),false);
  assert.equal(policy.observe(15,12_000),true);
  assert.equal(policy.limit(8_000_000,12_000),8_000_000);
});

test("missing, invalid, duplicate, and out-of-order jitter do not refresh pressure or advance recovery",()=>{
  const policy=new RemoteJitterBitratePolicy();
  policy.observe(120,0);
  policy.observe(120,1_500);
  assert.equal(policy.observe(undefined,2_000),false);
  assert.equal(policy.observe(Number.NaN,2_500),false);
  assert.equal(policy.observe(15,2_400),false);
  assert.equal(policy.observe(15,3_000),false);
  assert.equal(policy.limit(8_000_000,8_001),8_000_000,"stale valid jitter releases the cap instead of holding bitrate down");
});

test("duplicate or out-of-order timestamps break pending pressure and recovery streaks",()=>{
  const pressure=new RemoteJitterBitratePolicy();
  assert.equal(pressure.observe(35,0),false);
  assert.equal(pressure.observe(35,0),false);
  assert.equal(pressure.observe(35,1_500),false,"a duplicate timestamp cannot count toward pressure");
  assert.equal(pressure.limit(8_000_000,1_500),8_000_000);
  assert.equal(pressure.observe(35,3_000),true,"two fresh pressure samples are still required");

  const recovery=new RemoteJitterBitratePolicy();
  recovery.observe(120,0);
  recovery.observe(120,1_500);
  recovery.observe(15,2_000);
  recovery.observe(15,3_500);
  recovery.observe(15,5_000);
  assert.equal(recovery.observe(15,4_000),false,"an out-of-order sample breaks recovery hysteresis");
  assert.equal(recovery.observe(15,6_500),false);
  assert.equal(recovery.limit(8_000_000,6_500),4_000_000);
});

test("invalid bitrate inputs stay invalid and lower requested profiles are not raised",()=>{
  const policy=new RemoteJitterBitratePolicy();
  policy.observe(35,0);
  policy.observe(35,1_500);
  assert.equal(policy.limit(Number.NaN,1_500),Number.NaN);
  assert.equal(policy.limit(-1,1_500),-1);
  assert.equal(policy.limit(320_000,1_500),240_000);
});
