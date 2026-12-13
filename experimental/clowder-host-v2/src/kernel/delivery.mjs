import { randomUUID } from 'node:crypto';
import { field, reject, required } from './validation.mjs';
import { correction, route } from './compose.mjs';

// queue is the only collection of pending targets. Attempts describe what actually
// happened at the boundary, including failures before the first native prompt.
export function initDelivery(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare('PRAGMA table_info(queue)').all().some(c => c.name === 'priority')) db.exec(`
      ALTER TABLE queue ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE queue ADD COLUMN rank INTEGER;
      ALTER TABLE queue ADD COLUMN held TEXT NOT NULL DEFAULT '{}';
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS queue_revisions(threadId TEXT PRIMARY KEY REFERENCES threads, revision INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS delivery_attempts(
        responseId TEXT REFERENCES messages, attempt INTEGER, status TEXT NOT NULL, started INTEGER NOT NULL,
        ended INTEGER, reason TEXT, PRIMARY KEY(responseId,attempt)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS input_deliveries(
        id TEXT PRIMARY KEY, responseId TEXT NOT NULL REFERENCES messages, text TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS input_response ON input_deliveries(responseId);
      CREATE TABLE IF NOT EXISTS private_sessions(
        userId TEXT, teamId TEXT, projectId TEXT, threadId TEXT, memberId TEXT, provider TEXT, carrier TEXT, accountId TEXT,
        sessionId TEXT NOT NULL, PRIMARY KEY(userId,teamId,projectId,threadId,memberId,provider,carrier,accountId),
        FOREIGN KEY(threadId,projectId,teamId) REFERENCES threads(id,projectId,teamId),
        FOREIGN KEY(teamId,memberId) REFERENCES members, FOREIGN KEY(userId,provider,carrier,accountId) REFERENCES accounts
      ) STRICT;
      UPDATE input_deliveries SET status='unknown' WHERE status='submitting';
      COMMIT;`);
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
  }
}

// A manual retry keeps the source of the first delivery, including a relay step.
export const editedInputs = `SELECT u.threadId,u.turnId FROM messages u
  JOIN messages s ON s.id=COALESCE(u.sourceId,u.id)
  JOIN messages original ON original.turnId=s.turnId AND original.role='user'
  JOIN archive_marks a ON a.messageId IN (original.id,u.id)
  WHERE u.role='user' AND a.editedAt IS NOT NULL`;

export const order = 'q.rank IS NULL, q.rank, q.priority DESC, q.rowid';
export function createDelivery({get,all,run,notify,members,enqueue,council,archive,jobs,now}) {
  function revision(threadId) {
    return get('SELECT revision FROM queue_revisions WHERE threadId=?',threadId)?.revision ?? 0;
  }
  function advance(threadId) {
    run(`INSERT INTO queue_revisions VALUES (?,1) ON CONFLICT DO UPDATE SET revision=revision+1`,threadId);
  }
  function offer(scope, sourceId, targets, priority='normal') {
    if (!['urgent','normal'].includes(priority)) reject(400,'无效优先级');
    if (!targets.length || targets.length!==new Set(targets).size) reject(400,'投递目标为空或重复');
    const source=get('SELECT turnId FROM messages WHERE id=? AND threadId=?',sourceId,scope.threadId);
    if (!source) reject(403,'交接来源无效');
    const roster=members(scope.teamId,scope.threadId);
    if(!targets.every(id=>roster.some(m=>m.id===id && m.carrier!=='mcp'))) reject(409,'成员不可用');
    if (targets.some(m=>get('SELECT 1 FROM messages WHERE sourceId=? AND memberId=?',sourceId,m))) reject(409,'已交接给该成员');
    run('INSERT INTO queue(sourceId,targets,priority) VALUES (?,?,?)',sourceId,JSON.stringify(targets),Number(priority==='urgent'));
    advance(scope.threadId);
  }
  function changeTargets(scope, row, targets, held) {
    if (targets.length) run('UPDATE queue SET targets=?,held=? WHERE sourceId=?',
      JSON.stringify(targets),JSON.stringify(held),row.sourceId);
    else run('DELETE FROM queue WHERE sourceId=?',row.sourceId);
    advance(scope.threadId);
  }
  function finish(id,status,reason) {
    run(`UPDATE delivery_attempts SET ended=?,status=?,reason=? WHERE responseId=? AND status='running'`,
      now(),status,reason??null,id);
  }
  function hold(scope,row,id,memberId,attempt,reason) {
    const pending=get('SELECT * FROM queue WHERE sourceId=?',row.sourceId);
    const held=JSON.parse(pending?.held??'{}');
    const retryAt=now()+10000*2**(attempt-1);
    held[memberId]={id,retryAt,reason};
    finish(id,'not_sent',reason);
    run("UPDATE messages SET status='backoff',error=? WHERE id=?",reason,id);
    if(pending) changeTargets(scope,row,[...JSON.parse(pending.targets),memberId],held);
    else {
      run('INSERT INTO queue VALUES (?,?,?,?,?)',row.sourceId,JSON.stringify([memberId]),row.priority,row.rank,JSON.stringify(held));
      advance(scope.threadId);
    }
  }
  function cancelTurn(scope,turnId,reason,memberId) {
    const {threadId}=scope;
    const entries=all(`SELECT q.* FROM queue q JOIN messages m ON m.id=q.sourceId
      WHERE m.threadId=? AND m.turnId=?`,threadId,turnId);
    const active=all(`SELECT id FROM messages WHERE threadId=? AND turnId=? AND status IN ('running','backoff')
      AND (? IS NULL OR memberId=?)`,threadId,turnId,memberId??null,memberId??null);
    for(const row of entries) {
      const held=JSON.parse(row.held);
      const targets=JSON.parse(row.targets);
      if(memberId && !targets.includes(memberId) && !active.length) continue;
      if(memberId) delete held[memberId];
      changeTargets(scope,row,memberId?targets.filter(target=>target!==memberId):[],held);
    }
    for(const {id} of active) {
      finish(id,'canceled',reason);
      run("UPDATE messages SET status='canceled',error=? WHERE id=?",reason,id);
      run("UPDATE input_deliveries SET status='unknown' WHERE responseId=? AND status='submitting'",id);
    }
    if(!memberId) run("UPDATE messages SET status='canceled',error=? WHERE turnId=? AND threadId=? AND status='queued'",reason,turnId,threadId);
    const count=active.length+entries.length;
    if(count)notify(scope,'turn.stopped',archive.isPrivate(turnId)?scope.userId:undefined);
    return count;
  }
  function stop(scope,turnId,memberId,reason) {
    const group=council.owns(turnId);
    if (!cancelTurn(scope,turnId,reason,group?undefined:memberId)) reject(409,'工作已结束');
    if (group) council.stop(scope,reason,turnId);
    else if (!archive.isPrivate(turnId)) council.inform(scope,'stop',reason,turnId);
  }
  function interrupt(scope,targets) {
    for(const memberId of targets) {
      const active=get("SELECT turnId FROM messages WHERE threadId=? AND memberId=? AND status IN ('running','backoff')",
        scope.threadId,memberId);
      if(active) stop(scope,active.turnId,memberId,'新引导已终止上一代');
    }
  }

  function command(scope,input) {
    const {threadId,teamId,userId}=scope;
    const {type,turnId,memberId,messageId}=input;
    if(type==='turn.stop' && turnId!==undefined) {
      const member=memberId===undefined?undefined:required(memberId,'成员');
      const turn=required(turnId,'回合');
      const current=get(`SELECT 1 FROM messages m WHERE m.threadId=? AND m.turnId=? AND
        ((m.status IN ('running','backoff') AND (? IS NULL OR memberId=?))
          OR (? IS NULL AND EXISTS(SELECT 1 FROM queue WHERE sourceId=m.id)))`,threadId,turn,member??null,member??null,member??null);
      if(!current) reject(409,'没有匹配的活动目标');
      stop(scope,turn,member,'用户停止');
      return {};
    }
    if(type==='turn.steer'||type==='turn.append') {
      const text=field(required(input.text,'内容'),'内容',65536);
      const active=get(`SELECT id,status FROM messages WHERE threadId=? AND turnId=? AND memberId=?
        AND status IN ('running','backoff')`,threadId,required(turnId,'回合'),required(memberId,'成员'));
      if(!active||council.owns(turnId))reject(409,'请通过当前责任卡操作，或刷新运行状态');
      const privateTo=archive.isPrivate(turnId)?memberId:null;
      if(type==='turn.append'){
        if(!jobs.get(active.id)?.input)reject(409,'当前载体没有运行中的追加通道，请排队或使用引导');
        const id=randomUUID();
        run('INSERT INTO input_deliveries VALUES (?,?,?,?,?)',id,active.id,text,'submitting',now());
        notify(scope,'input.submitting',userId);
        return {deliveryId:id};
      }
      stop(scope,turnId,memberId,'新引导已终止上一代');
      const next=enqueue(scope,text,[memberId],false,null,null,{mode:'direct',targets:[memberId],priority:'urgent',
        steerOf:turnId,...(privateTo&&{privateTo})});
      run('UPDATE queue SET rank=-1 WHERE sourceId=?',next.messageId);
      return next;
    }
    if(!type.startsWith('queue.'))return;
    if(input.revision!==revision(threadId))reject(409,'队列已变化，刷新后再操作');
    const pending=all(`SELECT q.*,m.turnId,m.text,m.role,m.status,t.retryOf FROM queue q
      JOIN messages m ON m.id=q.sourceId JOIN turns t ON t.id=m.turnId
      WHERE m.threadId=? AND m.status='queued' AND m.role='user' ORDER BY `+order,threadId);
    if(type==='queue.reorder'){
      const seq=input.order;
      if(!Array.isArray(seq)||!seq.length||seq.length!==pending.length||new Set(seq).size!==seq.length||
        !pending.every(row=>seq.includes(row.sourceId)))reject(409,'排序仅接受完整的待发列表');
      seq.forEach((id,i)=>run('UPDATE queue SET rank=? WHERE sourceId=?',i,id));
    }else{
      const item=pending.find(row=>row.sourceId===messageId);
      if(!item||council.owns(item.turnId))reject(409,'此项已投递或由责任卡管理');
      const targets=JSON.parse(item.targets);
      if(type==='queue.withdraw') cancelTurn(scope,item.turnId,'用户撤排');
      else if(type==='queue.steer') {
        interrupt(scope,targets);
        run('UPDATE queue SET rank=-1 WHERE sourceId=?',messageId);
      }else if(type==='queue.edit'&&!item.retryOf){
        const text=field(required(input.text,'消息'),'消息',65536);
        const info=JSON.parse(get('SELECT body FROM message_details WHERE messageId=?',messageId).body);
        const routed=route({...info,text},members(teamId,threadId));
        if(JSON.stringify(routed.targets)!==JSON.stringify(info.targets))reject(409,'编辑不能改变收件人');
        info.correction=correction(text);
        if(info.correction?.stop || (info.privateTo && /(?:^|[\s,;、(])@all\b/iu.test(text.normalize('NFKC'))))reject(400,'请通过独立消息发送紧急指令或群发');
        run('UPDATE message_details SET body=? WHERE messageId=?',JSON.stringify(info),messageId);
        run('UPDATE messages SET text=? WHERE id=?',text,messageId);
      }else reject(409,'不支持的排队操作');
    }
    advance(threadId);
    notify(scope,type,userId);
    return {};
  }
  return {offer,changeTargets,finish,hold,cancelTurn,command};
}
