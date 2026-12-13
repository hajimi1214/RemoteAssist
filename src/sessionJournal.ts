export type SessionRole = "share" | "control";
export type SessionOutcome = "completed" | "interrupted" | "cancelled" | "expired";
export type SessionResult = "completed" | "failed" | "interrupted" | "cancelled" | "expired";
export interface SessionSummary {
  id: string;
  role: SessionRole;
  startedAt: number;
  connectedAt: number | null;
  endedAt: number;
  outcome: SessionOutcome;
  route: "P2P" | "TURN Relay" | "Unknown";
  targetName?: string;
}
const retentionMs=30*24*60*60*1000;
const maxEntries=50;
const maxTargetNameLength=120;

function sanitizeTargetName(value: unknown): string | undefined {
  if(typeof value!=="string")return undefined;
  const name=value.trim();
  if(!name||Array.from(name).length>maxTargetNameLength||/[\u0000-\u001f\u007f]/.test(name))return undefined;
  return name;
}

// Whitelist fields when loading or saving: only control summaries may also
// carry the target's display name. Never persist codes, IDs, tokens, addresses,
// SDP, screen contents, or input events.
export function sanitizeSummaries(value: unknown, now=Date.now()): SessionSummary[] {
  if(!Array.isArray(value))return[];
  const unique=new Set<string>();
  return value.slice(0,500).flatMap((item):SessionSummary[]=>{
    if(!item||typeof item!=="object")return[];
    const {id,role,startedAt,connectedAt,endedAt,outcome,route,targetName:rawTargetName}=item as SessionSummary;
    if(typeof id!=="string"||!/^local-[a-zA-Z0-9-]{8,80}$/.test(id)||unique.has(id))return[];
    if(!["share","control"].includes(role)||!["completed","interrupted","cancelled","expired"].includes(outcome)||!["P2P","TURN Relay","Unknown"].includes(route))return[];
    if(!Number.isSafeInteger(startedAt)||!Number.isSafeInteger(endedAt)||startedAt<0||endedAt>8.64e15||endedAt<startedAt||endedAt>now+60_000||endedAt<now-retentionMs)return[];
    if(connectedAt!==null&&(!Number.isFinite(connectedAt)||connectedAt<startedAt||connectedAt>endedAt))return[];
    unique.add(id);
    const targetName=role==="control"?sanitizeTargetName(rawTargetName):undefined;
    return[{id,role,startedAt,connectedAt,endedAt,outcome,route,...(targetName?{targetName}:{})}];
  }).sort((a,b)=>b.endedAt-a.endedAt).slice(0,maxEntries);
}

export function sessionOutcome(reason:string, connected:boolean):SessionOutcome {
  if(/expired/i.test(reason))return"expired";
  if(reason==="Session ended")return connected?"completed":"interrupted";
  if(["Connection lost","Connection failed","Connection recovery failed","Capture stopped","Signaling connection interrupted","Disconnected","Service unavailable","Signaling service unavailable","failed","Invalid signaling message","Rejected"].includes(reason))return"interrupted";
  return connected?"completed":"cancelled";
}

export function sessionResult(summary:SessionSummary):SessionResult {
  if(summary.outcome==="interrupted")return summary.connectedAt==null?"failed":"interrupted";
  return summary.outcome;
}

export function filterSessionSummaries(records:SessionSummary[],role:SessionRole|"all",result:SessionResult|"all"):SessionSummary[] {
  return records.filter(record=>(role==="all"||record.role===role)&&(result==="all"||sessionResult(record)===result));
}

export function removeSessionSummary(records:SessionSummary[],id:string):SessionSummary[] {
  return records.filter(record=>record.id!==id);
}

export function sessionDuration(summary:SessionSummary):string {
  if(summary.connectedAt==null)return"未建立连接";
  const total=Math.max(0,Math.floor((summary.endedAt-summary.connectedAt)/1000));
  const minutes=Math.floor(total/60);
  return minutes>=60?`${Math.floor(minutes/60)} 小时 ${minutes%60} 分钟`:`${minutes} 分 ${total%60} 秒`;
}

export function createSessionRecorder(role:SessionRole,emit:(summary:SessionSummary)=>void,now=()=>Date.now(),id=()=>`local-${crypto.randomUUID()}`) {
  const startedAt=now();const localId=id();let connectedAt:number|null=null;let ended=false;
  let route:SessionSummary["route"]="Unknown";
  let targetName:string|undefined;
  return {
    connected(){if(!ended&&connectedAt==null)connectedAt=Math.max(startedAt,now());},
    route(next:SessionSummary["route"]){if(!ended)route=next;},
    targetName(name:string){if(!ended&&role==="control")targetName=sanitizeTargetName(name);},
    finish(reason:string){if(ended)return;ended=true;const endedAt=Math.max(startedAt,connectedAt??0,now());emit({id:localId,role,startedAt,connectedAt,endedAt,outcome:sessionOutcome(reason,connectedAt!=null),route,...(targetName?{targetName}:{})});}
  };
}
