import assert from "node:assert/strict";
import test from "node:test";
import { InputEventGate } from "./inputEvents.ts";
import { MAX_CLIPBOARD_TRANSFER_BYTES, MAX_CLIPBOARD_TRANSFER_REQUEST_ID, validClipboardTransferText } from "./clipboardTransfer.ts";

const sessionToken="clipboard-session";

function clipboardProposal(text:unknown,requestId:unknown=1){
  return {type:"clipboard_text",sessionToken,ts:Date.now(),payload:{text,requestId}};
}

test("clipboard text validation enforces UTF-8 byte bounds and rejects empty, NUL, and invalid Unicode",()=>{
  assert.equal(validClipboardTransferText("x".repeat(MAX_CLIPBOARD_TRANSFER_BYTES)),true);
  assert.equal(validClipboardTransferText("💡".repeat(MAX_CLIPBOARD_TRANSFER_BYTES/4)),true);
  assert.equal(validClipboardTransferText("💡".repeat(MAX_CLIPBOARD_TRANSFER_BYTES/4+1)),false);
  assert.equal(validClipboardTransferText(""),false);
  assert.equal(validClipboardTransferText("clipboard\0text"),false);
  assert.equal(validClipboardTransferText("\ud800"),false);
  assert.equal(validClipboardTransferText("\udc00"),false);
  assert.equal(validClipboardTransferText(null),false);
  assert.equal(validClipboardTransferText(123),false);
});

test("authorized clipboard proposals renew only the native lease and are schema- and rate-bounded",async()=>{
  const commands:string[]=[];
  const callbacks:string[]=[];
  let authorized=true;
  let now=1_000;
  const gate=new InputEventGate(sessionToken,()=>authorized,120,async command=>{commands.push(command);},()=>now);
  const text="\u0001".repeat(MAX_CLIPBOARD_TRANSFER_BYTES);
  const proposal=clipboardProposal(text);

  await gate.accept(proposal,value=>callbacks.push(value));
  assert.deepEqual(commands,["renew_input_lease"]);
  assert.deepEqual(callbacks,[text]);
  await assert.rejects(gate.accept(proposal),/clipboard_text_rate_limited/);
  await assert.rejects(gate.accept(clipboardProposal("too large",0)),/invalid_clipboard_text_payload/);
  await assert.rejects(gate.accept(clipboardProposal("too large",MAX_CLIPBOARD_TRANSFER_REQUEST_ID+1)),/invalid_clipboard_text_payload/);
  await assert.rejects(gate.accept(clipboardProposal("x".repeat(MAX_CLIPBOARD_TRANSFER_BYTES+1))),/invalid_clipboard_text_payload/);
  await assert.rejects(gate.accept({...proposal,sessionToken:"unrelated-session"}),/token/);
  now+=1_000;
  authorized=false;
  await assert.rejects(gate.accept(proposal),/authorized/);
  assert.deepEqual(commands,["renew_input_lease"]);
  assert.deepEqual(callbacks,[text]);
});

test("clipboard delivery rechecks native authorization after lease renewal resolves",async()=>{
  let authorized=true;
  let signalRenewStarted!:()=>void;
  let releaseRenew!:()=>void;
  const renewStarted=new Promise<void>(resolve=>{signalRenewStarted=resolve;});
  const received:string[]=[];
  const gate=new InputEventGate(sessionToken,()=>authorized,120,async command=>{
    assert.equal(command,"renew_input_lease");
    signalRenewStarted();
    await new Promise<void>(resolve=>{releaseRenew=resolve;});
  });
  const pending=gate.accept(clipboardProposal("visible after authorization"),value=>received.push(value));

  await renewStarted;
  authorized=false;
  releaseRenew();
  await assert.rejects(pending,/authorized/);
  assert.deepEqual(received,[]);
});
