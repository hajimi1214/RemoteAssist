import { useState } from "react";
import { ConfirmDialog, Icon, StatusMessage } from "./ui";
import { filterSessionSummaries, sessionDuration, sessionResult } from "./sessionJournal";
import type { SessionResult, SessionRole, SessionSummary } from "./sessionJournal";
import { sessionHistoryRecoveryTarget } from "./sessionHistoryRecovery.ts";

function SessionRow({record,onDelete,onStart,onDevices}:{record:SessionSummary;onDelete:()=>void;onStart:()=>void;onDevices:(searchTerm?:string)=>void}) {
  const outcomes:Record<SessionResult,string>={completed:"已结束",failed:"连接失败",interrupted:"连接中断",cancelled:"已取消",expired:"会话到期"};
  const result=sessionResult(record);
  const startedAt=new Date(record.startedAt).toLocaleString("zh-CN");
  const canContinue = result === "failed" || result === "interrupted" || result === "expired";
  const recoveryTarget = sessionHistoryRecoveryTarget(record);
  const continueLabel = record.role === "share" ? "重新发起协助" : recoveryTarget ? "查找此设备" : "返回远程协助";
  const continueAction = record.role === "share" || !recoveryTarget ? onStart : () => onDevices(recoveryTarget);
  return <article className="journal-row"><span className="device-symbol"><Icon name={record.role==="share"?"monitor":"devices"}/></span><div><strong>{record.role==="share"?"共享这台电脑":record.targetName||"连接另一台电脑"}</strong><time dateTime={new Date(record.startedAt).toISOString()}>{startedAt}</time></div><div className="journal-duration"><strong>{sessionDuration(record)}</strong><span>{record.route==="P2P"?"设备直连":record.route==="TURN Relay"?"中继连接":"未确定路径"}</span></div><span className={`outcome-badge ${record.outcome}`}>{outcomes[result]}</span>{canContinue&&<button type="button" className="secondary-action" onClick={continueAction}>{continueLabel}</button>}<button type="button" className="danger-quiet" aria-label={`删除${record.role==="share"?"共享":"连接"}会话摘要 ${startedAt}`} onClick={onDelete}>删除</button></article>;
}

export function SessionsPage({ onStart,onDevices,records,persist,storageError,onPersistence,onClear,onDelete,onRetryStorage }: { onStart: () => void;onDevices:(searchTerm?:string)=>void;records:SessionSummary[];persist:boolean;storageError:string;onPersistence:(enabled:boolean)=>void;onClear:()=>void;onDelete:(id:string)=>void;onRetryStorage:()=>void }) {
  const [filter,setFilter]=useState<SessionRole|"all">("all");const [resultFilter,setResultFilter]=useState<SessionResult|"all">("all");const [confirm,setConfirm]=useState(false);const [confirmDelete,setConfirmDelete]=useState<SessionSummary|null>(null);const [copyNotice,setCopyNotice]=useState("");const [fallbackReport,setFallbackReport]=useState<string|null>(null);
  const shown=filterSessionSummaries(records,filter,resultFilter);
  const established=records.filter(r=>r.connectedAt!=null).length;
  const copyVisibleSummaries = async () => {
    const outcomes:Record<SessionResult,string>={completed:"已结束",failed:"连接失败",interrupted:"连接中断",cancelled:"已取消",expired:"会话到期"};
    const text=shown.map(record=>[
      new Date(record.startedAt).toLocaleString("zh-CN"),
      record.role==="share"?"共享这台电脑":record.targetName||"连接另一台电脑",
      sessionDuration(record),
      outcomes[sessionResult(record)],
      record.route==="P2P"?"设备直连":record.route==="TURN Relay"?"中继连接":"未确定路径",
    ].join(" · ")).join("\n");
    try {
      if(!navigator.clipboard?.writeText)throw new Error("clipboard-unavailable");
      await navigator.clipboard.writeText(text);
      setFallbackReport(null);
      setCopyNotice("已复制当前筛选的会话摘要。");
    } catch {
      setFallbackReport(text);
      setCopyNotice("复制失败，请检查剪贴板权限后重试。");
    }
  };
  const clearCopyFallback = () => { setFallbackReport(null); setCopyNotice(""); };
  return <section className="journal-page"><div className="journal-overview"><div><span className="eyebrow">SESSION ACTIVITY</span><h2>让每一次协助都有迹可循</h2><p>记录时间、方向、结果和传输路径；同账号直连还会记下当时的目标设备显示名。不记录屏幕、键盘内容或连接码。</p></div><span className="journal-total"><b>{established}</b>次已建立连接</span></div><section className="table-card"><div className="section-head"><div><div className="journal-filter" role="group" aria-label="筛选会话类型">{[{id:"all",label:"全部"},{id:"share",label:"我共享的"},{id:"control",label:"我连接的"}].map(item=><button className={filter===item.id?"active":""} aria-pressed={filter===item.id} key={item.id} onClick={()=>{setFilter(item.id as SessionRole|"all");setFallbackReport(null);}}>{item.label}</button>)}</div><div className="journal-filter" role="group" aria-label="筛选会话结果">{([{id:"all",label:"全部结果"},{id:"completed",label:"已结束"},{id:"failed",label:"连接失败"},{id:"interrupted",label:"连接中断"},{id:"cancelled",label:"已取消"},{id:"expired",label:"会话到期"}] as const).map(item=><button className={resultFilter===item.id?"active":""} aria-pressed={resultFilter===item.id} key={item.id} onClick={()=>{setResultFilter(item.id);setFallbackReport(null);}}>{item.label}</button>)}</div></div><div className="hero-actions"><button type="button" className="secondary-action" disabled={!shown.length} onClick={()=>void copyVisibleSummaries()}>复制当前筛选摘要</button><button className="danger-quiet" disabled={!records.length} onClick={()=>setConfirm(true)}>清空摘要</button></div></div>{copyNotice&&<p role={fallbackReport?"alert":"status"} aria-live="polite">{copyNotice}</p>}{fallbackReport!==null&&<div className="diagnostic-copy-fallback"><p role="alert" aria-live="assertive">无法自动复制，请手动选择并复制以下会话摘要。</p><label htmlFor="session-summary-copy-fallback">会话摘要（只读）</label><textarea id="session-summary-copy-fallback" readOnly rows={8} value={fallbackReport} onFocus={event=>event.currentTarget.select()}/><button type="button" className="secondary-action" onClick={()=>void copyVisibleSummaries()}>再次复制摘要</button></div>}{shown.length?shown.map(record=><SessionRow key={record.id} record={record} onDelete={()=>setConfirmDelete(record)} onStart={onStart} onDevices={onDevices}/>):records.length?<div className="empty-state"><span className="empty-icon large-empty"><Icon name="history"/></span><h2>没有符合筛选条件的会话摘要</h2><p>试试其他会话类型或结果。</p><button className="secondary-action" onClick={()=>{setFilter("all");setResultFilter("all");clearCopyFallback();}}>清除筛选</button></div>:<div className="empty-state"><span className="empty-icon large-empty"><Icon name="history"/></span><h2>还没有会话摘要</h2><p>选择一种连接方式开始，结束后这里会显示摘要。仅发起但未连接的尝试也会单独标记。</p><div className="hero-actions"><button className="primary-action" onClick={onStart}>发起协助<Icon name="arrow"/></button><button className="secondary-action" onClick={()=>onDevices()}>连接我的电脑</button></div></div>}<label className="journal-storage check-row"><input type="checkbox" checked={persist} onChange={ev=>onPersistence(ev.target.checked)}/><span><strong>在这台电脑上保留摘要</strong><small>{persist?"最近 30 天最多 50 条；含当时的目标设备显示名。关闭后删除已保存副本，本次运行仍可查看。":"当前只在本次登录中显示，退出后不保存。"}</small></span></label>{storageError&&<StatusMessage error>{storageError}<button className="secondary-action" onClick={onRetryStorage}>重试本地存储操作</button></StatusMessage>}</section>{confirm&&<ConfirmDialog title="清空本机的会话摘要？" description="会删除此账号在这台电脑上的摘要，不影响设备绑定或正在进行的协助。" confirmLabel="清空摘要" onCancel={()=>setConfirm(false)} onConfirm={()=>{clearCopyFallback();onClear();setConfirm(false);}}/>}{confirmDelete&&<ConfirmDialog title="删除这条会话摘要？" description={persist?"只会删除选中的本机摘要；如果保存失败，页面会提示磁盘副本可能仍保留。":"只会从当前会话列表删除选中的本机摘要，不会写入磁盘。"} confirmLabel="删除摘要" onCancel={()=>setConfirmDelete(null)} onConfirm={()=>{clearCopyFallback();onDelete(confirmDelete.id);setConfirmDelete(null);}}/>}</section>;
}
