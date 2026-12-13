import { assistantProse } from './assistant-prose.js';
import { editedInputs, order } from './delivery.mjs';

// An executed standalone instruction has a separate authoritative response.
export function excerpt(text, response, incomplete = false) {
  if (!response?.action) return assistantProse(text, incomplete);
  return text.split(/(?:^|\n)<council>/u,1)[0].trimEnd() || response.text;
}

export function statusBoard({get,all},scope,messages,council,owned) {
  const threadId=scope.threadId;
  const privateTo=new Map(all(`SELECT p.turnId,p.memberId FROM archive_private p
    JOIN turns t ON t.id=p.turnId WHERE t.threadId=?`,threadId).map(p=>[p.turnId,p.memberId]));
  const active=new Set(messages.filter(m=>m.role==='user').map(m=>m.turnId));
  for(const {turnId} of all('SELECT turnId FROM ('+editedInputs+') WHERE threadId=?',threadId))active.delete(turnId);
  const attempts = Map.groupBy(all(`SELECT a.* FROM delivery_attempts a JOIN messages m ON m.id=a.responseId
    WHERE m.threadId=? ORDER BY a.attempt`,threadId),a=>a.responseId);
  const inputs = Map.groupBy(all(`SELECT i.* FROM input_deliveries i JOIN messages m ON m.id=i.responseId
    WHERE m.threadId=? ORDER BY i.rowid`,threadId),i=>i.responseId);
  const pending = all(`SELECT q.*,m.turnId,m.status,m.text,m.timestamp,m.role,t.retryOf FROM queue q
    JOIN messages m ON m.id=q.sourceId JOIN turns t ON t.id=m.turnId WHERE m.threadId=? ORDER BY `+order,threadId);
  const revision=get('SELECT revision FROM queue_revisions WHERE threadId=?',threadId)?.revision??0;
  const responses=new Map(council.tasks.flatMap(t=>t.history.filter(e=>e.type==='response').map(e=>[e.responseId,e])));
  const items=[],progress=[];
  let canStop=false;
  for(const entry of pending) {
    const {sourceId:id,turnId,text}=entry;
    const targets=JSON.parse(entry.targets);
    const editable = !owned(turnId);
    if(entry.role==='user'&&entry.status==='queued') {
      items.push({id,turnId,privateTo:privateTo.get(turnId),text,targets,priority:entry.priority?'urgent':'normal',status:'queued',
        canEdit:editable&&!entry.retryOf,canSteer:editable,canWithdraw:editable,canAppend:false});
    } else canStop=true;
    for(const memberId of targets) {
      if (!JSON.parse(entry.held)[memberId]) progress.push({id:id+'-'+memberId,sourceId:id,turnId,memberId,privateTo:privateTo.get(turnId),status:'queued',
        reason:entry.status==='queued'?'等待投递':'等待该成员空闲',updatedAt:entry.timestamp,events:[],attempts:[],
        canStop:false,canAppend:false,canSteer:false,canRetry:false});
    }
  }
  const retried=new Set(all('SELECT retryOf,targets FROM turns WHERE threadId=? AND retryOf IS NOT NULL',threadId)
    .flatMap(r=>JSON.parse(r.targets).map(m=>r.retryOf+'-'+m)));
  for(const m of messages) {
    if(m.role!=='assistant')continue;
    const log=attempts.get(m.id)??[];
    const current=log.at(-1);
    const waiting=m.status==='backoff';
    const control=m.status==='running'||waiting;
    const manual=!owned(m.turnId);
    const retry=waiting?pending.find(p=>p.sourceId===m.sourceId):null;
    const retryAt=retry?JSON.parse(retry.held)[m.memberId]?.retryAt:null;
    const canRetry=manual && active.has(m.turnId) && ['failed','interrupted','timed_out'].includes(m.status) && !retried.has(m.turnId+'-'+m.memberId);
    if (control) canStop=true;
    progress.push({id:m.id,sourceId:m.sourceId,turnId:m.turnId,memberId:m.memberId,privateTo:privateTo.get(m.turnId),status:m.status,
      reason:m.error,retryAt,text:excerpt(m.text,responses.get(m.id),m.status!=='completed').slice(0,240),updatedAt:current?.ended??m.events.at(-1)?.timestamp??m.timestamp,
      events:m.events,attempts:log,appends:inputs.get(m.id)??[],canStop:control,stopsTask:!manual,canSteer:control&&manual,
      canAppend:manual&&m.status==='running'&&m.events.some(e=>e.type==='input.ready'),canRetry});
  }
  for (const task of council.tasks) {
    if(!['waiting','approval','blocked'].includes(task.status))continue;
    progress.push({id:task.id,turnId:task.turnId,memberId:task.ownerId,status:'waiting',text:task.text,taskId:task.id,
      reason:task.waitingFor||task.status,updatedAt:task.history.at(-1)?.at,events:[],attempts:[],canStop:false,
      canAppend:false,canSteer:false,canRetry:false});
  }
  return {queue:{revision,items},progress,canStop};
}
