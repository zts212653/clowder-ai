import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { initDelivery, createDelivery, editedInputs, order as queueOrder } from './delivery.mjs';
import { initArchive, createArchive } from './archive.mjs';
import { initCouncil, createCouncil } from './council.mjs';
import { initialize } from './schema.mjs';
import { createBindings } from './bindings.mjs';
import { createProjections } from './projections.mjs';
import { execution } from './execution.mjs';
import { compose, route } from './compose.mjs';
import { fingerprint, reject, required } from './validation.mjs';

export function createKernel({ dbPath, invoke, timeoutMs = 180_000, replayLimit = 256, configure, resolveMember = (_, m) => m, ready, now = Date.now }) {
  const db = new DatabaseSync(dbPath);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args).map(row => ({ ...row }));
  const bus = new EventEmitter();
  const jobs = new Map();
  try {
    // Keep an exclusive OS-backed lock on an empty sidecar only. Main WAL
    // remains observable by read-only diagnostics and a crash releases the lock.
    run('ATTACH DATABASE ? AS lease', dbPath === ':memory:' ? dbPath : dbPath + '.writer');
    db.exec(`PRAGMA lease.locking_mode=EXCLUSIVE; PRAGMA lease.journal_mode=MEMORY;
      PRAGMA main.journal_mode=WAL; PRAGMA main.synchronous=FULL;
      BEGIN EXCLUSIVE; COMMIT;`);
    initialize(db);
    initDelivery(db);
    initArchive(db);
    initCouncil(db);
    configure?.({ db, get, all, run });
  } catch (error) {
    db.close();
    throw error;
  }

  const sql = { get, all, run };
  const features = { resolveMember };
  const { members, threadFor, snapshot, search, projection, listTeams, cursor, eventsSince } = createProjections(sql, replayLimit, features);
  const { createSpace, change } = createBindings(sql, notify);
  const common = { ...sql, notify, members, threadFor, enqueue };
  const archive = features.archive = createArchive({ ...common, createSpace });
  const council = features.council = createCouncil({ ...common, now,
    queueNext: (...args) => delivery.offer(...args), cancelTurn: (...args) => delivery.cancelTurn(...args) });
  const delivery = createDelivery({ ...common, council, archive, jobs, now });
  let outbox;

  function write(mutate) {
    db.exec('BEGIN IMMEDIATE');
    const committed = [];
    outbox = committed;
    let result;
    try {
      result = mutate();
      db.exec('COMMIT');
    } finally {
      outbox = undefined;
      if (db.isTransaction) db.exec('ROLLBACK');
    }
    committed.forEach(event => bus.emit('change', event));
    return result;
  }

  function notify({ teamId, projectId, threadId, userId: owner }, type, target) {
    const recipients = target ? [target] : [owner, ...all('SELECT grantee FROM thread_grants WHERE threadId=?', threadId)
      .map(row => row.grantee)];
    recipients.forEach(userId => {
      const { lastInsertRowid: id } = run('INSERT INTO events(teamId,threadId,userId,type) VALUES (?,?,?,?)',
        teamId, threadId, userId, type);
      outbox.push(type === 'projection.reset' ? { id, userId, type } : { id, userId, teamId, projectId, threadId, type });
    });
  }

  function commit(scope, type, mutate, onlyOwner=false) {
    write(() => {
      mutate();
      notify(scope, type, onlyOwner ? scope.userId : undefined);
    });
  }

  function enqueue(scope, text, targets, relay, retryOf = null, retrySource = null, details) {
    const { threadId, teamId } = scope;
    const turnId = randomUUID();
    const messageId = randomUUID();
    run('INSERT INTO turns(id,teamId,threadId,targets,relay,retryOf) VALUES (?,?,?,?,?,?)',
      turnId, teamId, threadId, JSON.stringify(targets), Number(relay), retryOf);
    run(`INSERT INTO messages(id,teamId,threadId,turnId,timestamp,role,text,status,sourceId)
      VALUES (?,?,?,?,?,'user',?,?,?)`, messageId, teamId, threadId, turnId, Date.now(), text,
      targets.length ? 'queued' : 'delivered', retrySource);
    if (details) run('INSERT INTO message_details VALUES (?,?)', messageId, JSON.stringify(details));
    if (details?.privateTo) archive.markPrivate(scope,turnId,details.privateTo);
    if (targets.length) delivery.offer(scope,messageId,relay ? targets.slice(0,1) : targets,details?.priority);
    notify(scope,targets.length?'turn.queued':'message.saved',details?.privateTo ? scope.userId : undefined);
    return { turnId, messageId };
  }

  function privateRecipient(input) {
    if (input.private!==undefined && typeof input.private!=='boolean') reject(400,'私密目标格式错误');
    if (!input.private && input.privateTo==null) return;
    const to=required(input.privateTo??input.targets?.[0],'私密收件人');
    if (!Array.isArray(input.targets)||input.targets.length!==1||input.targets[0]!==to||input.relay||
        input.mode && input.mode!=='direct' || /(?:^|[\s,;、(])@all\b/iu.test(String(input.text??'').normalize('NFKC'))) {
      reject(400,'私密消息必须且只能指定一名收件人');
    }
    return to;
  }
  function routePreview(userId, input) {
    const scope=threadFor(userId,input?.threadId,'write');
    const privateTo=privateRecipient(input);
    const preview=route(input,members(scope.teamId,scope.threadId));
    if (privateTo && (preview.targets[0]!==privateTo || preview.targets.length!==1)) reject(400,'私密目标不匹配');
    return {...preview,...(privateTo&&{privateTo})};
  }

  function stopThread(scope, emergency) {
    const {threadId,userId}=scope;
    // D9: normal stop keeps unrelated queued user inputs. An emergency stop clears them too.
    const rows=all(`SELECT DISTINCT turnId FROM messages WHERE threadId=? AND (status IN ('running','backoff') OR
      (id IN (SELECT sourceId FROM queue) AND status<>'queued') OR (status='queued' AND ?))`,threadId,Number(emergency));
    const reason=emergency?'已紧急停止':'用户已停止';
    for(const {turnId} of rows){
      delivery.cancelTurn(scope,turnId,reason);
      if(!archive.isPrivate(turnId)){
        if(council.owns(turnId))council.stop(scope,reason,turnId);
        else council.inform(scope,'stop',reason,turnId);
      }
    }
    if(emergency)council.stop(scope,reason);
    if(!rows.length)notify(scope,'turn.stopped',userId);
  }

  // A suggested quote can outlive the visible account defaults in a second
  // tab or while queued. Resolve it both on acceptance and before invocation.
  function validateFollowUp(scope,id,member) {
    const row=get(`SELECT m.turnId,d.body FROM messages m JOIN message_details d ON d.messageId=m.id
      WHERE m.id=? AND m.threadId=? AND m.memberId=? AND m.role='assistant' AND m.status='completed'`,
      id,scope.threadId,member.id);
    const request=row && JSON.parse(row.body).request;
    if(!request || !council.isCurrentSummary(scope,row.turnId,id) ||
      Object.entries(request).some(([key,value])=>member[key]!==value))
      reject(409,'讨论或成员设置已变化，请移除补问引用并重新核对');
    archive.validateSource(scope,id,member.id);
  }

  function mutate(scope,input,delegated) {
    const {teamId,threadId}=scope;
    const operation=delivery.command(scope,input)??council.command(scope,input)??archive.command(scope,input);
    if(operation!==undefined)return operation;
    if(input.type==='turn.stop'){
      if(input.memberId!=null)reject(400,'指定成员时还需要回合');
      stopThread(scope,false);
      return {};
    }
    if(!['draft.save','note.save','message.send','turn.retry'].includes(input.type)){
      council.beforeChange(scope,input);
      return change(scope,input);
    }
    const roster=members(teamId,threadId);
    if(input.type!=='turn.retry') {
      const privateTo=privateRecipient(input);
      const {text,...details}=compose(get,threadId,input,roster);
      const {targets,mode,relay}=details;
      if(privateTo){
        if(targets.length!==1||targets[0]!==privateTo||relay||details.correction?.stop)reject(400,'私密目标不匹配');
        details.privateTo=privateTo;
      }
      if(input.priority!==undefined){
        if(!['normal','urgent'].includes(input.priority))reject(400,'无效优先级');
        details.priority=input.priority;
      }
      for(const id of [...details.references,details.replyTo].filter(Boolean)) archive.validateSource(scope,id,privateTo);
      if(input.type==='draft.save'){
        const auto=input.followUpReferences;
        if(auto!==undefined){
          if(!privateTo||!Array.isArray(auto)||auto.length>2||new Set(auto).size!==auto.length||
            !auto.every(id=>details.references.includes(id)))reject(400,'无效的私密补问引用');
          details.followUpReferences=auto;
        }
        run('INSERT OR REPLACE INTO drafts VALUES (?,?)',threadId,JSON.stringify({text,...details}));
        notify(scope,'draft.saved',scope.userId);
        return {};
      }
      if(input.followUpFrom!==undefined){
        if(input.type!=='message.send'||!privateTo||!details.references.length)reject(400,'自动补问必须是有引用的私聊');
        details.followUpFrom=required(input.followUpFrom,'讨论来源');
        validateFollowUp(scope,details.followUpFrom,resolveMember(scope.userId,roster.find(m=>m.id===privateTo)));
      }
      if(!delegated)run('DELETE FROM drafts WHERE threadId=?',threadId);
      if(details.correction?.stop){
        stopThread(scope,true);
        const note={...details,targets:[],mode:'note',relay:false};
        const ids=enqueue(scope,text,[],false,null,null,note);
        return {...ids,targets:[],mode:'note',relay:false,halted:true};
      }
      return {...enqueue(scope,text,targets,relay,null,null,details),targets,mode,relay};
    }
    const turnId = required(input.turnId, '回合');
    const memberId = required(input.memberId, '成员');
    const original = get(`SELECT r.id,r.status,u.text,COALESCE(u.sourceId,r.sourceId) AS inputId FROM messages r
      JOIN messages u ON u.turnId=r.turnId AND u.role='user'
      WHERE r.threadId=? AND r.turnId=? AND r.memberId=?`, threadId, turnId, memberId);
    const recipient = roster.find(member => member.id === memberId && member.carrier !== 'mcp');
    if (council.owns(turnId) || !recipient || !original || !['failed', 'interrupted', 'timed_out'].includes(original.status) ||
        get('SELECT 1 FROM turns WHERE retryOf=? AND targets=?', turnId, JSON.stringify([memberId]))) {
      reject(409, '该投递不可再次重试');
    }
    if (get('SELECT 1 FROM ('+editedInputs+') WHERE turnId=?',turnId)) reject(409,'原消息已编辑，请另发新消息');
    const previous = JSON.parse(get('SELECT body FROM message_details WHERE messageId=?', original.id)?.body ?? '{}');
    const current = resolveMember(scope.userId, recipient);
    if (previous.request && Object.entries(previous.request).some(([key, value]) => current[key] !== value)) {
      reject(409, '账号、载体、模型或思考档位已变更，请恢复原设置或另发新消息');
    }
    const userInput = get(`SELECT d.body FROM messages m JOIN message_details d ON d.messageId=m.id
      WHERE m.turnId=? AND m.role='user'`, turnId);
    const origin = JSON.parse(userInput?.body ?? '{}');
    archive.validateSource(scope,original.inputId,origin.privateTo);
    archive.validateSource(scope,original.id,origin.privateTo);
    return enqueue(scope, original.text, [memberId], false, turnId, original.inputId,
      { ...origin, mode: 'direct', targets: [memberId], relay: false });
  }

  function command(userId, input, {legacy=false,delegated=false}={}) {
    const requestId = required(input?.requestId, '请求标识');
    const type = required(input.type, '操作');
    if (input.type !== type) reject(400, '无效操作');
    if (!['message.send','draft.save'].includes(type) && (input.privateTo!=null||input.private))
      reject(400,'此操作不接受私密路由，请单独发送私密消息');
    required(userId, '调用身份');
    if ((input.userId != null && input.userId !== userId) || input.sessionId != null || input.nativeSessionId != null ||
        input.sourceId != null || input.originTriggerMessageId != null || input.referenceThreadId != null ||
        (!legacy && Array.isArray(input.members) && input.members.some(m => m?.sessionId != null || m?.nativeSessionId != null))) {
      reject(403, '身份、会话或来源不可代填');
    }
    if (get('SELECT 1 FROM identities WHERE id=? AND active=0', userId)) reject(403, '身份已解绑');
    const hash = fingerprint(input);
    const access = ['team.restore','team.disable'].includes(type) ? 'restore' : 'write';
    const previous = get('SELECT * FROM command_receipts WHERE userId=? AND requestId=?', userId, requestId);
    if (previous) {
      if (previous.fingerprint !== hash) reject(409, '请求标识已用于不同内容');
      const result = JSON.parse(previous.result);
      threadFor(userId, result.threadId, access);
      return result;
    }
    const create = type === 'project.create' || type === 'thread.create';
    const scope = create ? undefined : threadFor(userId, input.threadId, type === 'team.restore' ? access : 'write');
    if (scope && ((input.projectId != null && input.projectId !== scope.projectId) ||
      (input.teamId != null && input.teamId !== scope.teamId))) reject(403, '线程与授权范围不匹配');

    if (input.expectedCursor !== undefined && input.expectedCursor !== cursor(userId)) reject(409, '视图已变化，请刷新');
    const result = write(() => {
      const ids = create ? createSpace(userId, input, legacy) : {
        teamId: scope.teamId, projectId: scope.projectId, threadId: scope.threadId, ...mutate(scope, input, delegated),
      };
      run('INSERT INTO command_receipts VALUES (?,?,?,?)', userId, requestId, hash, JSON.stringify(ids));
      return ids;
    });
    abortCanceled();
    if(result.deliveryId) submitInput(scope,result.deliveryId);
    if(scope && (type.startsWith('queue.') || type==='turn.stop' || type.startsWith('task.') ||
        result.turnId || type==='approval.decide')) drain(scope);
    return result;
  }

  // Commit cancellation first. A callback after this point cannot publish or rebind.
  function abortCanceled() {
    for(const job of jobs.values()) {
      if(get('SELECT status FROM messages WHERE id=?',job.id)?.status==='running')continue;
      jobs.delete(job.id);
      clearTimeout(job.timer);
      job.controller.abort();
    }
  }

  function submitInput(scope,id) {
    const row=get('SELECT responseId,text FROM input_deliveries WHERE id=?',id);
    const input=jobs.get(row.responseId)?.input;
    const settle=receipt=>{
      if(!db.isOpen||!get("SELECT 1 FROM input_deliveries WHERE id=? AND status='submitting'",id))return;
      const status=['accepted','rejected','turn_ended'].includes(receipt?.status)?receipt.status:'unknown';
      commit(scope,'input.'+status,()=>run('UPDATE input_deliveries SET status=? WHERE id=?',status,id),true);
    };
    Promise.resolve().then(()=>jobs.has(row.responseId)?input({deliveryId:id,text:row.text}):null).then(settle,()=>settle());
  }

  // The old Spike transport treats its single default thread as the team ID.
  // All writes still use the same command transaction and receipt mechanism.
  function createTeam(userId, data) {
    if (!Array.isArray(data?.members) || !data.members.length) reject(400, '请添加成员');
    const { threadId } = command(userId, { type: 'project.create', requestId: randomUUID(),
      name: data.name, members: data.members }, {legacy:true});
    return snapshot(userId, threadId);
  }

  function legacyWrite(userId, threadId, fields) {
    command(userId, { ...fields, threadId, requestId: randomUUID() });
    return snapshot(userId, threadId);
  }

  // Rank, urgency and insertion order are read from the only durable queue.
  // A slow peer does not block its siblings. A known pre-handoff failure reserves
  // its own lane until retry or cancellation, even after a restart.
  function drain(scope) {
    const {userId,teamId,projectId,threadId}=scope;
    const busy=new Map(all("SELECT id,memberId FROM messages WHERE threadId=? AND status IN ('running','backoff')",threadId)
      .map(row=>[row.memberId,row.id]));
    const pending=all(`SELECT q.*,m.turnId,s.id AS requestSource,s.text AS previous,s.role,t.userId,
      u.id AS originTriggerMessageId,u.text,v.relay,v.targets AS intent
      FROM queue q JOIN messages m ON m.id=q.sourceId JOIN teams t ON t.id=m.teamId
      JOIN messages s ON s.id=CASE WHEN m.role='user' THEN COALESCE(m.sourceId,m.id) ELSE m.id END
      JOIN messages u ON u.turnId=s.turnId AND u.role='user' JOIN turns v ON v.id=m.turnId
      WHERE m.threadId=? ORDER BY `+queueOrder,threadId);
    if(!pending.length)return;
    const roster=new Map(members(teamId,threadId).map(m=>[m.id,m]));
    for(const row of pending) {
      const held=JSON.parse(row.held);
      const targets=JSON.parse(row.targets);
      const available=targets.filter(m=>!busy.has(m)||held[m]?.id===busy.get(m)&&held[m].retryAt<=now());
      if(!available.length)continue;
      const privateTurn=archive.isPrivate(row.turnId);
      const table=privateTurn?'private_sessions':'native_sessions';
      const attempts=available.map(memberId=>{
        const prior=held[memberId];
        delete held[memberId];
        const id=prior?.id??randomUUID();
        busy.set(memberId,id);
        const member=resolveMember(userId,roster.get(memberId));
        const key=[userId,teamId,projectId,threadId,member.id,member.provider,member.carrier,member.accountId];
        const binding=get(`SELECT sessionId FROM `+table+` WHERE userId=? AND teamId=? AND projectId=?
          AND threadId=? AND memberId=? AND provider=? AND carrier=? AND accountId=?`,...key);
        const attempt=prior?get('SELECT count(*) AS n FROM delivery_attempts WHERE responseId=?',id).n+1:1;
        return {member,key,sessionId:binding?.sessionId,id,scope,attempt,privateTurn,table};
      });
      commit(scope,'turn.dispatched',()=>{
        run("UPDATE messages SET status='delivered' WHERE id=? AND role='user'",row.sourceId);
        attempts.forEach(({id,member,attempt})=>{
          if(attempt===1){
            run(`INSERT INTO messages (id,teamId,threadId,turnId,timestamp,role,memberId,sourceId,text,status)
              VALUES (?,?,?,?,?,'assistant',?,?,'','running')`,id,teamId,threadId,row.turnId,now(),member.id,row.sourceId);
            const {name:memberName,provider,carrier,accountId,model,effort}=member;
            const request={provider,carrier,accountId,model,effort};
            run('INSERT INTO message_details VALUES (?,?)',id,JSON.stringify({memberName,request}));
          }else{
            if(!run("UPDATE messages SET status='running',error=NULL WHERE id=? AND status='backoff'",id).changes)
              reject(409,'投递状态已改变');
          }
          run("INSERT INTO delivery_attempts(responseId,attempt,status,started) VALUES (?,?,'running',?)",id,attempt,now());
        });
        delivery.changeTargets(scope,row,targets.filter(id=>!available.includes(id)),held);
      },privateTurn);
      attempts.forEach(attempt=>launch(row,attempt));
    }
  }

  const launch=execution({get,run,commit,jobs,delivery,archive,council,validateFollowUp,invoke,drain,abortCanceled,now,timeoutMs});
  // Unknown delivery after a crash is terminal. Only unclaimed and explicitly
  // rejected-before-handoff items can be picked up again.
  const affected=(condition,...params)=>all(`SELECT DISTINCT m.threadId,t.userId
    FROM messages m JOIN teams t ON t.id=m.teamId WHERE ${condition}`,...params)
    .map(({userId,threadId})=>threadFor(userId,threadId,'write'));
  affected("m.status='running'").forEach(scope=>{
    const running=all("SELECT id,turnId FROM messages WHERE threadId=? AND status='running'",scope.threadId);
    commit(scope,'turn.interrupted',()=>{
      const reason='Host 已重启，回复中断';
      running.forEach(r=>delivery.finish(r.id,'interrupted',reason));
      run("UPDATE messages SET status='interrupted',error=? WHERE threadId=? AND status='running'",reason,scope.threadId);
      council.recover(scope);
    },running.every(r=>archive.isPrivate(r.turnId)));
  });

  function tick() {
    if(!db.isOpen)return;
    const due=council.hasDue(now())?write(()=>council.tick(now())):[];
    const waiting=affected(`m.id IN (SELECT q.sourceId FROM queue q, json_each(q.held) h
      WHERE json_extract(h.value,'$.retryAt')<=?)`,now());
    const scopes=new Map(waiting.map(s=>[s.threadId,s]));
    for(const id of due) {
      const {userId}=get('SELECT t.userId FROM threads h JOIN teams t ON t.id=h.teamId WHERE h.id=?',id);
      scopes.set(id,threadFor(userId,id,'write'));
    }
    scopes.forEach(drain);
  }
  let clock;
  Promise.resolve(ready).then(()=>{
    if(!db.isOpen)return;
    affected('m.id IN (SELECT sourceId FROM queue)').forEach(drain);
    clock=setInterval(tick,250);
    clock.unref();
  });

  return {
    tick, archive:(userId,threadId,input)=>archive.read(userId,threadId,input),
    publicSnapshot:(userId,threadId,mode)=>snapshot(userId,threadId,mode,true),
    createTeam, snapshot, search, projection, listTeams, eventsSince, routePreview,
    command: (userId, input, options) => command(userId, input, {delegated:options?.delegated}),
    send(userId, threadId, input) {
      if (Array.isArray(input?.targets) && !input.targets.length) reject(400, '无效的投递目标');
      return legacyWrite(userId, threadId, { type: 'message.send', text: input?.text, targets: input?.targets, relay: input?.relay,
        private: input?.private, privateTo: input?.privateTo });
    },
    stop: (userId, threadId) => legacyWrite(userId, threadId, { type: 'turn.stop' }),
    retry: (userId, threadId, turnId, memberId) => legacyWrite(userId, threadId, { type: 'turn.retry', turnId, memberId }),
    onEvent(listener) {
      bus.on('change', listener);
      return () => bus.off('change', listener);
    },
    diagnostics: () => ({
      journalMode: get('PRAGMA main.journal_mode').journal_mode,
      sqliteVersion: get('SELECT sqlite_version() AS version').version,
      integrity: get('PRAGMA main.integrity_check').integrity_check,
    }),
    close() {
      const active = [...jobs.values()];
      clearInterval(clock);
      jobs.clear();
      active.forEach(job => {
        clearTimeout(job.timer);
        job.controller.abort();
      });
      bus.removeAllListeners();
      db.close();
    },
  };
}
