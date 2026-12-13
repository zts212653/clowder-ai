import { randomUUID } from 'node:crypto';
import { actions, createLedger, workflowResume } from './council-ledger.mjs';
import { assistantProse } from './assistant-prose.js';
import { candidates, chosenTargets, councilPrompt, directive } from './council-protocol.mjs';
import { field, reject, required } from './validation.mjs';

export { initCouncil } from './council-ledger.mjs';

const workflow = ['design','implement','review','test'];
const starts = new Set(['discussion.start','workflow.start','task.start']);
const body = (text, label = '任务内容') => field(required(text,label),label,32768);
const memberHolder = id => ({ id, type: 'member' });
const humanHolder = scope => ({ id: scope.userId, type: 'user' });
const holder = task => ({ id: task.ownerId, type: task.ownerType, stage: task.stage });
function assign(task, next) {
  task.ownerId = next.id;
  task.ownerType = next.type;
  if (next.stage) task.stage = next.stage;
}
function back(scope, task) {
  assign(task, task.stack.pop() ?? humanHolder(scope));
}
function clearWait(task) {
  task.dueAt = task.waitingFor = task.eventId = task.approvalId = null;
}

// A retry follows the failed request. The branch owner may have asked a
// different member to answer, and a later sibling may have finished last.
function failedRequests(task) {
  if (task.history.at(-1)?.type !== 'task.blocked' &&
      !(task.kind === 'discussion' && task.ownerType === 'user' &&
        task.history.findLast(h => h.type === 'task.blocked')?.sourceId === task.sourceId)) return [];
  const last = task.requests.find(r => r.responseId === task.sourceId);
  if (!last) return [];
  if (!last.branchId) return task.kind === 'discussion' ? [last] : [];
  const batch = task.branches.find(branch => branch.id === last.branchId).turnId;
  const failed = new Set(task.branches.filter(b => b.turnId === batch && b.status === 'failed').map(b => b.responseId));
  return task.requests.filter(r => failed.has(r.responseId));
}

export function createCouncil({ get, all, run, notify, members, threadFor, enqueue, queueNext, cancelTurn, now = Date.now }) {
  const ledger = createLedger({ get, all, run, notify, now });
  function audit(task, type, text, extra) {
    task.history.push({ type, at: now(), ownerId: task.ownerId, ownerType: task.ownerType,
      stage: task.stage, sourceId: task.sourceId, text, ...extra });
  }
  function deadline(value) {
    if (!Number.isSafeInteger(value) || value <= now()) reject(400,'截止时间必须在未来');
    return value;
  }
  const { save, post } = ledger;
  const roster = scope => members(scope.teamId,scope.threadId).filter(member => member.carrier !== 'mcp');
  function check(scope, ids) {
    const active = roster(scope);
    if (!Array.isArray(ids) || !ids.length || ids.some(id => !active.some(m => m.id === id))) {
      reject(400,'请选择可用的真实协作成员');
    }
    return [...new Set(ids)];
  }

  function publish(scope, task, type, text, approvalId) {
    save(scope,task);
    const pending = ['active','blocked','waiting','approval'].includes(task.status);
    post(scope,type,text,task,task.sourceId,approvalId,pending);
  }
  function dispatch(scope, task, stage, targets, text, { sourceId, branch, retry = [] } = {}) {
    let ids;
    const previous = retry[0];
    if (sourceId) {
      queueNext(scope,sourceId,targets);
    } else {
      check(scope,targets);
      const retryOf = previous && get('SELECT turnId FROM messages WHERE id=?',previous.sourceId).turnId;
      ids = enqueue(scope,text,targets,false,retryOf ?? null,previous?.sourceId ?? null,
        { targets, mode: targets.length === 1 ? 'direct' : 'group', relay: false, taskId: task.id });
      sourceId = ids.messageId;
      task.turnId = ids.turnId;
    }
    task.status = 'running';
    task.stage = stage === 'delegate' ? 'work' : stage;
    task.sourceId = sourceId;
    targets.forEach(ownerId => {
      let branchId = branch?.id;
      const failed = retry.find(r => r.ownerId === ownerId);
      if (failed?.branchId) {
        branchId = failed.branchId;
        Object.assign(task.branches.find(b => b.id === branchId),{ status:'running', responseId:null, text, error:null });
      } else if (stage === 'delegate' || stage === 'discuss') {
        branchId = randomUUID();
        task.branches.push({ id: branchId, turnId: task.turnId, ownerId, status: 'running', sourceId, responseId: null, text, error: null });
      }
      task.requests.push({ stage, sourceId, ownerId, text, branchId, responseId: null });
    });
    audit(task,'dispatch',text,{ stage, sourceId, targets, turnId: task.turnId,
      ...(previous && { retrySourceId:previous.sourceId, retryResponseIds:retry.map(r => r.responseId) }) });
    return ids;
  }

  function requestApproval(scope,task,text,expiresAt) {
    const card = { id: randomUUID(), taskId: task.id, text, status: 'pending', revision: 1,
      sourceId: task.sourceId, expiresAt, receipt: null, requestedBy: task.ownerId, requestedAt: now() };
    ledger.storeCard(card);
    task.stack.push(holder(task));
    assign(task,humanHolder(scope));
    task.status = 'approval';
    task.approvalId = card.id;
    task.waitingFor = text;
    task.dueAt = expiresAt;
    audit(task,'approval.request',text,{ approvalId: card.id, expiresAt });
    publish(scope,task,'approval',text,card.id);
    return { approvalId: card.id };
  }
  function closeCard(scope, task, decision, text, at = now()) {
    const card = ledger.card(scope,task.approvalId);
    card.status = { approve: 'approved', modify: 'modified', reject: 'rejected', withdraw: 'withdrawn', expire: 'expired' }[decision];
    ++card.revision;
    card.receipt = { decision, text, at, userId: decision === 'expire' ? null : scope.userId, sourceId: card.sourceId };
    ledger.storeCard(card);
    audit(task,'approval.' + card.status,text,{ approvalId: card.id, at });
    clearWait(task);
    back(scope,task);
    return card;
  }
  function decide(scope, input) {
    const card = ledger.card(scope,input.approvalId);
    const task = ledger.current(scope,card.taskId);
    if (card.status !== 'pending' || input.revision !== card.revision || card.expiresAt <= now() ||
        task.status !== 'approval' || task.approvalId !== card.id) reject(409,'审批已结算、已过期或版本失效');
    const { decision } = input;
    const label = { approve: '已批准', modify: '修改后批准', reject: '已拒绝', withdraw: '已撤回' };
    if (typeof decision !== 'string' || !Object.hasOwn(label,decision)) reject(400,'审批决定无效');
    const comment = decision === 'modify' ? body(input.text,'修改内容') : field(input.text ?? '','决定说明',32768);
    const text = label[decision] + ' · ' + card.text + (comment ? '\n' + comment : '');
    closeCard(scope,task,decision,comment);
    task.status = 'blocked';
    const ids = ['approve','modify'].includes(decision) ? dispatch(scope,task,'work',[task.ownerId],text) : {};
    publish(scope,task,'receipt',text,card.id);
    return { taskId: task.id, approvalId: card.id, ...ids };
  }
  function wait(scope,task,text,dueAt,eventId) {
    if (task.history.some(item => item.eventId === eventId)) reject(409,'等待事件标识已使用');
    task.status = 'waiting';
    task.dueAt = dueAt;
    task.eventId = eventId;
    task.waitingFor = text;
    audit(task,'task.wait',text,{ dueAt,eventId });
    publish(scope,task,'pending',text);
    return { eventId };
  }
  function halt(scope, task, reason, status) {
    if (task.status === 'running') {
      cancelTurn(scope,task.turnId,reason);
      task.branches.filter(branch => branch.status === 'running')
        .forEach(branch => Object.assign(branch,{ status: 'canceled', error: reason }));
    }
    const approvalId = task.approvalId;
    if (approvalId) closeCard(scope,task,'withdraw',reason);
    clearWait(task);
    task.stack = [];
    assign(task,humanHolder(scope));
    task.status = status;
    audit(task,status === 'active' ? 'task.takeover' : 'task.stop',reason);
    publish(scope,task,status === 'active' ? 'receipt' : 'stop',reason,approvalId);
  }

  function start(scope, input) {
    const kind = input.type.split('.')[0];
    const text = body(input.text);
    const task = { id: randomUUID(), kind, text, status: 'active', stage: 'work', turnId: null,
      ownerType: 'member', revision: 0, branches: [], history: [], requests: [], stack: [humanHolder(scope)],
      targets: [], sourceId: null };
    clearWait(task);
    if (kind === 'workflow') {
      const { designerId: design, implementerId: implement, reviewerId: review, testerId: test } = input;
      check(scope,[design,implement,review,test]);
      if (new Set([implement,review,test]).size !== 3) reject(400,'实现、评审和测试必须独立执行');
      task.roles = { design, implement, review, test };
      task.ownerId = design;
      task.stage = 'design';
    } else if (kind === 'discussion') {
      task.ownerId = check(scope,[input.leaderId])[0];
      task.targets = check(scope,input.targets).filter(id => id !== task.ownerId);
      if (!task.targets.length) reject(400,'请选择发起者以外的候选成员');
      task.leaderId = task.ownerId;
      task.stage = 'lead';
    } else {
      task.ownerId = check(scope,[input.ownerId])[0];
    }
    let ids;
    if (kind === 'task') {
      ids = enqueue(scope,text,[],false,null,null,{ targets: [], mode: 'note', relay: false, taskId: task.id });
      task.turnId = ids.turnId;
      task.sourceId = ids.messageId;
      audit(task,input.type,text);
      publish(scope,task,'pending',text);
    } else {
      ids = dispatch(scope,task,task.stage,[task.ownerId],text);
      save(scope,task);
    }
    return { taskId: task.id, ...ids };
  }

  function command(scope,input) {
    const { type } = input;
    if ((starts.has(type) || type.startsWith('task.') || type.startsWith('approval.')) &&
        (input.privateTo != null || input.private)) reject(400,'协作不能隐式公开私密委托');
    if (starts.has(type)) return start(scope,input);
    if (type === 'inbox.mute' || type === 'inbox.read') return ledger.inboxCommand(scope,input);
    if (type === 'approval.decide') return decide(scope,input);
    if (!type.startsWith('task.') && type !== 'approval.request') return;
    const task = ledger.current(scope,input.taskId);
    if (task.revision !== input.revision || !actions(task).includes(type)) reject(409,'责任已变化或当前不可操作');
    const result = { taskId: task.id };
    if (type === 'task.takeover' || type === 'task.stop') {
      halt(scope,task,field(input.text ?? '','原因',4096) || (type === 'task.stop' ? '用户已停止' : '用户已接管'),
        type === 'task.stop' ? 'stopped' : 'active');
      return result;
    }
    if (type === 'approval.request') return { ...result,
      ...requestApproval(scope,task,body(input.text,'审批内容'),deadline(input.expiresAt ?? now() + 86400000)) };
    if (type === 'task.wait') return { ...result, ...wait(scope,task,body(input.text,'等待事项'),deadline(input.dueAt),
      field(required(input.eventId ?? randomUUID(),'事件标识'),'事件标识',256)) };
    if (type === 'task.delegate') {
      const targets = check(scope,input.targets);
      if (targets.includes(task.ownerId)) reject(400,'不能委托给当前责任人');
      const ids = dispatch(scope,task,'delegate',targets,body(input.text,'分支委托'));
      save(scope,task);
      return { ...result, ...ids };
    }
    const text = field(input.text ?? '','说明',32768);
    if (['task.run','task.resume','task.signal'].includes(type)) {
      if (task.dueAt && task.dueAt <= now()) reject(409,'等待已超时');
      if (type === 'task.signal' && input.eventId !== task.eventId) reject(409,'不匹配的等待事件');
      const failures = failedRequests(task);
      if (task.ownerType === 'user') {
        // Stopping releases member locks. A later takeover must not deliver
        // prior evidence to a replacement account, including on the next hop.
        const rebound = get(`SELECT 1 FROM council_turns u JOIN messages m ON m.turnId=u.turnId
          JOIN message_details d ON d.messageId=m.id
          JOIN member_bindings b ON b.teamId=m.teamId AND b.memberId=m.memberId
          WHERE u.taskId=? AND (b.active=0 OR b.provider<>json_extract(d.body,'$.request.provider')
            OR b.carrier<>json_extract(d.body,'$.request.carrier')
            OR b.accountId<>json_extract(d.body,'$.request.accountId')) LIMIT 1`,task.id);
        if (rebound) reject(409,'原协作成员绑定已变更，请恢复原绑定或发起新的任务');
        task.stack.push(humanHolder(scope));
        const next = task.roles ? workflowResume(task) : {stage:failures[0]?.stage ?? 'lead',ownerId:task.leaderId};
        task.stage = next.stage;
        assign(task,memberHolder(next.ownerId));
      }
      if (task.roles) check(scope,Object.values(task.roles));
      // Identical sources can share a new queue entry. Distinct follow-up
      // questions need separate resumptions, even when addressed to one member.
      const retry = failures.filter(r => r.sourceId === failures[0].sourceId);
      const instruction = [retry[0]?.text ?? task.waitingFor,text].filter(Boolean).join('\n') || task.text;
      audit(task,type,instruction,{ eventId: task.eventId });
      clearWait(task);
      const stage = task.kind === 'discussion' ? 'lead' : task.stage;
      const ids = retry.length
        ? dispatch(scope,task,retry[0].stage,retry.map(r => r.ownerId),instruction,{ retry })
        : dispatch(scope,task,stage,[task.ownerId],instruction);
      if (type === 'task.run') save(scope,task);
      else publish(scope,task,'resume',instruction);
      return { ...result, ...ids };
    }
    if (type === 'task.transfer') {
      const ownerId = check(scope,[input.ownerId])[0];
      if (task.ownerType === 'member' && task.ownerId === ownerId) reject(400,'请转交给其他成员');
      task.stack.push(holder(task));
      assign(task,memberHolder(ownerId));
    } else if (type === 'task.return') back(scope,task);
    task.status = type === 'task.complete' ? 'completed' : 'active';
    const note = text || ({ 'task.transfer': '已转交', 'task.return': '已交回', 'task.complete': '责任已完成' })[type];
    audit(task,type,note);
    publish(scope,task,task.status === 'active' ? 'pending' : 'receipt',note);
    return result;
  }

  // The host and peers can answer a group follow-up while branches run.
  // Re-read visible, completed replies at summary time. This is a snapshot,
  // never a new dispatch, an implicit wait, or another task's transcript.
  function groupReplies(scope, task) {
    const start = task.requests.findLastIndex(r => r.stage === 'lead');
    const batch = task.requests.slice(start + 1).filter(r => r.stage === 'discuss');
    const peers = JSON.stringify([...new Set(batch.map(r => r.ownerId))]);
    const rows = all(`SELECT u.id AS sourceId,u.text AS question,r.id,r.memberId,r.text,
        json_extract(d.body,'$.memberName') AS name
      FROM messages u JOIN turns t ON t.id=u.turnId
      JOIN messages host ON host.sourceId=u.id AND host.turnId=u.turnId AND host.memberId=?
      JOIN messages r ON r.sourceId=u.id AND r.turnId=u.turnId
      LEFT JOIN message_details d ON d.messageId=r.id
      WHERE u.threadId=? AND u.teamId=? AND u.role='user' AND u.status='delivered'
        AND u.rowid>(SELECT rowid FROM messages WHERE id=?) AND t.relay=0 AND t.retryOf IS NULL
        AND host.status='completed' AND r.status='completed'
        AND EXISTS(SELECT 1 FROM json_each(t.targets) WHERE value IN (SELECT value FROM json_each(?)))
        AND (r.memberId=host.memberId OR r.memberId IN (SELECT value FROM json_each(?)))
        AND NOT EXISTS(SELECT 1 FROM archive_private p WHERE p.turnId=t.id)
        AND NOT EXISTS(SELECT 1 FROM council_turns c WHERE c.turnId=t.id)
        AND NOT EXISTS(SELECT 1 FROM archive_marks a WHERE a.messageId=u.id AND a.editedAt IS NOT NULL)
        AND NOT EXISTS(SELECT 1 FROM archive_hidden h WHERE h.messageId IN (u.id,host.id,r.id))
      ORDER BY u.rowid DESC,r.rowid DESC LIMIT 24`,
    task.leaderId, scope.threadId, scope.teamId, task.requests[start].sourceId, peers, peers);
    const excerpts = new Map();
    for (const {sourceId,question,id,memberId,name,text} of rows.reverse()) {
      excerpts.set(sourceId,{kind:'group-question',id:sourceId,text:question});
      const command = directive(text,question);
      const visible = command ? text.split(/(?:^|\n)<council>/u,1)[0].trimEnd() : assistantProse(text);
      if (visible) excerpts.set(id,{kind:'group-reply',id,sourceId,memberId,name:name||memberId,text:visible});
    }
    return [...excerpts.values()];
  }

  function prompt({ scope, row, member, text }) {
    const task = ledger.byTurn(scope,row.turnId);
    if (!task) return { text };
    const request = task.requests.find(r => r.sourceId === row.sourceId && r.ownerId === member.id && !r.responseId);
    if (!request) reject(409,'协作请求已被撤回');
    const facts = all("SELECT m.id,m.memberId,m.sourceId,m.status,m.text FROM messages m JOIN council_turns c " +
      "ON m.turnId=c.turnId WHERE c.taskId=? AND m.threadId=? AND m.role='assistant' AND m.status='completed' ORDER BY m.rowid",
      task.id,scope.threadId).map(row => ({ ...row, text: assistantProse(row.text) }));
    const packet = councilPrompt(task,request,roster(scope),facts);
    if (request.stage === 'summary') packet.groupReplies = groupReplies(scope,task);
    return packet;
  }

  function settle({ scope, row, id, member, status, text, error }) {
    const prose = assistantProse(text, status !== 'completed');
    const task = ledger.byTurn(scope,row.turnId);
    if (!task) {
      if (status === 'completed' && /(?:^|[\s，,])@我(?:$|[\s，,。！？：:])/u.test(prose) &&
        !get("SELECT 1 FROM council_inbox WHERE sourceId=? AND type='mention'",id)) {
        post(scope,'mention',prose.slice(0,512),null,id);
      }
      return;
    }
    if (task.turnId !== row.turnId || task.status !== 'running') return;
    const request = task.requests.find(r => r.sourceId === row.sourceId && r.ownerId === member.id && !r.responseId);
    if (!request) return;
    request.responseId = id;
    task.sourceId = id;
    const { stage } = request;
    const instruction = status === 'completed' ? directive(text,task.text,request.text) : undefined;
    const action = instruction?.action;
    const failure = status !== 'completed' || action === 'fail';
    const reason = error || instruction?.text || prose || '未完成执行';
    audit(task,'response',reason,{ stage, ownerId: member.id, ownerType: 'member', sourceId: row.sourceId,
      responseId: id, action, status, targets: instruction?.targets });
    function block(message, returnBall = true, detail) {
      if (returnBall) back(scope,task);
      task.status = 'blocked';
      audit(task,'task.blocked',message,detail);
      publish(scope,task,'pending',message);
    }
    function done() {
      task.status = 'completed';
      audit(task,'task.completed',reason);
      publish(scope,task,'receipt',reason);
    }

    if (request.branchId) {
      const branch = task.branches.find(b => b.id === request.branchId);
      const batch = task.branches.filter(b => b.turnId === branch.turnId);
      if (stage === 'discuss' && action === 'question') {
        const targets = chosenTargets(instruction,candidates(task,roster(scope)),
          batch.map(b => b.ownerId).filter(owner => owner !== member.id));
        if (targets.length === 1) {
          dispatch(scope,task,'answer',targets,instruction.text,{ sourceId:id, branch });
          save(scope,task);
          return;
        }
      }
      if (stage === 'answer' && !failure) {
        dispatch(scope,task,'question',[branch.ownerId],reason,{ sourceId:id, branch });
        save(scope,task);
        return;
      }
      Object.assign(branch,{ status: failure ? 'failed' : 'completed', responseId: id, text: reason, error: failure ? reason : null });
      if (batch.some(b => b.status === 'running')) {
        save(scope,task);
      } else if (batch.some(b => b.status === 'failed')) {
        block(batch.filter(b => b.status === 'failed').map(b => b.ownerId + ' · ' + b.error).join('\n'),false);
      } else if (task.kind === 'discussion') {
        dispatch(scope,task,'summary',[task.leaderId],'请汇总全部分支证据与追问结果',{ sourceId:id });
        save(scope,task);
      } else {
        task.status = 'active';
        audit(task,'task.return','所有委托已逐一完成');
        publish(scope,task,'receipt','所有委托已逐一完成');
      }
      return;
    }
    if (failure) return block(reason);
    if (task.kind === 'workflow') {
      const index = workflow.indexOf(stage);
      if (action !== (index < 2 ? 'handoff' : 'pass')) {
        const label = {design:'设计',implement:'实现',review:'评审',test:'测试'}[stage];
        return block(label + '未提交有效的交接结果，请在任务卡核对责任人后恢复执行。',true,{incompleteStage:stage});
      }
      if (stage === 'test') return done();
      const next = workflow[index + 1];
      task.stack.push(holder(task));
      assign(task,memberHolder(task.roles[next]));
      dispatch(scope,task,next,[task.ownerId],instruction.text,{ sourceId:id });
      save(scope,task);
      return;
    }
    if (stage === 'lead') {
      if (action !== 'ask') return block('发起人没有给出有效的邀请。请在任务卡中补充要求后恢复，或接管此项。',false);
      const targets = chosenTargets(instruction,candidates(task,roster(scope)),task.targets);
      if (!targets.length) return block('未能匹配合法的讨论对象',false);
      dispatch(scope,task,'discuss',targets,instruction.text,{ sourceId:id });
      save(scope,task);
      return;
    }
    if (stage === 'work' && action === 'approval') {
      requestApproval(scope,task,instruction.text,now() + 86400000);
      return;
    }
    if (stage === 'work' && action === 'wait') {
      if (!Number.isSafeInteger(instruction.dueAt) || instruction.dueAt <= now()) return block('等待截止时间无效');
      wait(scope,task,instruction.text,instruction.dueAt,randomUUID());
      return;
    }
    done();
  }

  function stop(scope,reason,turnId) {
    ledger.tasks(scope.threadId).filter(task => (!turnId || task.turnId === turnId) &&
      ['running','waiting','approval'].includes(task.status)).forEach(task => halt(scope,task,reason,'stopped'));
  }
  function recover(scope) {
    ledger.tasks(scope.threadId).filter(task => task.status === 'running' &&
      get("SELECT 1 FROM messages WHERE turnId=? AND status='interrupted'",task.turnId))
      .forEach(task => halt(scope,task,'Host 重启，执行中断，由用户接管','blocked'));
  }
  const hasDue = at => Boolean(get('SELECT 1 FROM council_tasks WHERE dueAt<=? LIMIT 1',at));
  function tick(now) {
    const due = all('SELECT c.threadId,t.userId,c.body FROM council_tasks c JOIN threads h ON h.id=c.threadId ' +
      'JOIN teams t ON t.id=h.teamId WHERE c.dueAt<=?',now);
    due.forEach(({ threadId, userId, body }) => {
      const scope = threadFor(userId,threadId,'write');
      const task = JSON.parse(body);
      const approvalId = task.approvalId;
      const text = (approvalId ? '审批过期' : '等待超时') + ' · ' + task.waitingFor;
      if (approvalId) closeCard(scope,task,'expire',text,now);
      else {
        audit(task,'task.timeout',text,{ at: now, eventId: task.eventId });
        clearWait(task);
        back(scope,task);
      }
      task.status = 'blocked';
      publish(scope,task,approvalId ? 'receipt' : 'pending',text,approvalId);
    });
    return [];
  }

  function beforeChange(scope,input) {
    const { type } = input;
    const binding = ['member.disable','member.update','member.bind','member.unlink','thread.member'].includes(type);
    if (!binding && !['team.disable','team.unlink','thread.unlink','project.unlink','identity.unlink'].includes(type)) return;
    const memberId = binding ? required(input.memberId,'成员') : null;
    const rows = all('SELECT c.body,h.id,h.projectId,h.teamId FROM council_tasks c JOIN threads h ON c.threadId=h.id ' +
      'JOIN teams t ON t.id=h.teamId WHERE t.userId=?',scope.userId);
    const held = rows.some(row => {
      if (type.startsWith('thread.') && row.id !== scope.threadId) return false;
      if (type === 'project.unlink' && row.projectId !== scope.projectId) return false;
      if (type !== 'identity.unlink' && row.teamId !== scope.teamId) return false;
      const task = JSON.parse(row.body);
      if (['completed','stopped'].includes(task.status)) return false;
      if (!binding) return true;
      const failed = failedRequests(task);
      if (task.ownerType === 'user' && task.status !== 'approval' && !failed.length) return false;
      return [task.ownerId,task.leaderId,...failed.map(r => r.ownerId),
        ...task.stack.filter(h => h.type === 'member').map(h => h.id),...task.targets,
        ...Object.values(task.roles ?? {}),...task.branches.filter(b => b.status === 'running').map(b => b.ownerId)].includes(memberId);
    });
    if (held) reject(409,'请先接管或停止关联的未结责任');
  }

  function response(scope, turnId, id) {
    return ledger.byTurn(scope,turnId)?.history.find(event=>event.type==='response' && event.responseId===id);
  }

  return { command, prompt, settle, hasDue, tick, stop, recover, beforeChange, response,
    owns: ledger.owns, isCurrentSummary: ledger.isCurrentSummary, inform: ledger.inform, inbox: ledger.inbox, snapshot: ledger.snapshot };
}
