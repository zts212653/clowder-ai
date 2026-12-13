// Recheck the rows and transport receipts. A completed UI card alone is not delivery evidence.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { assistantProse } from '../src/kernel/assistant-prose.js';
import { directive } from '../src/kernel/council-protocol.mjs';

export const sha=value=>createHash('sha256').update(value).digest('hex');
// Live text must be on screen. After cancellation users can scroll back to it.
export function visibleProse({id,live}) {
  const status=live?'running':'canceled';
  const card=document.querySelector('#messages .assistant[data-status="'+status+'"][data-message="'+id+'"]');
  if(!card)return '';
  const frame=document.querySelector('#messages').getBoundingClientRect();
  const visible=Array.from(card.querySelectorAll(':scope > :is(p,h3,h4,h5,h6,blockquote,ol,ul)')).filter(node=>{
    const rect=node.getBoundingClientRect();
    return rect.width>0 && rect.height>0 && node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) &&
      (!live || (rect.bottom>frame.top && rect.top<frame.bottom));
  });
  // Wait for a complete sample. A line containing only "1." may become a
  // browser list marker on the next paint. Never remove digits from the sample.
  const last=visible.at(-1);
  if(live&&last?.tagName==='P'&&/(?:^|\n)[ \t]*\d+\.?[ \t]*$/.test(last.innerText))return '';
  const text=visible.map(node=>node.innerText).join('').replace(/[^\p{L}\d]/gu,'');
  return live && text.length<12 ? '' : text;
}

// The browser paints list markers outside innerText. Compare the complete visible
// sample with the same rendered representation, separately from the raw text.
export function renderedSample(prefix,rendered) {
  assert.ok(prefix.length>=12);
  const offset=rendered.indexOf(prefix);
  assert.ok(offset>=0,'Visible text lost after interruption');
  return {offset,chars:rendered.length,full:sha(rendered),match:sha(rendered.slice(offset,offset+prefix.length))};
}

export function checkExampleTable(text,problem) {
  assert.ok(['max','capacity'].includes(problem));
  const tables=text.match(/\[\s*\[.*?\]\s*\]/gs);
  assert.equal(tables?.length,1,problem+' requires one result table');
  const expected=problem==='max'
    ? [[2,5],[5,2],[4,4]].map(([x,y])=>[x,y,Math.max(x,y)])
    : [9,10,11].map(n=>[n,n>=10]);
  const actual=JSON.parse(tables[0]);
  assert.deepEqual(actual,expected,problem+' inputs, order and results');
  return actual;
}

export function crossCheck(r,log,packages) {
  assert.ok(r.noReplay && r.task.status==='completed' && r.turn.status==='completed' && r.turn.relay===false);
  assert.equal(r.task.turnId,r.turnId);
  assert.equal(r.task.id,r.taskId);
  assert.ok(r.task.history.every(e=>e.ownerId));
  const db=new DatabaseSync(join('local-data',r.instance,'ledger.sqlite'),{readOnly:true});
  try {
    db.exec('PRAGMA query_only=ON');
    const rows=db.prepare('SELECT id,role,threadId,text,memberId,status,sourceId FROM messages WHERE turnId=? ORDER BY rowid').all(r.turnId);
    const seen=new Map();
    assert.equal(rows.length,r.edges.length+1);
    assert.equal(rows[0].id,r.messageId);
    assert.equal(rows[0].role,'user');
    assert.equal(rows[0].threadId,r.threadId);
    assert.equal(rows[0].status,'delivered');
    seen.set(rows[0].id,'user');
    const pairs=new Set();
    for(const [i,entry] of r.edges.entries()){
      const row=rows[i+1];
      assert.equal(row.role,'assistant');
      assert.equal(row.threadId,r.threadId);
      assert.equal(entry.sourceId,row.sourceId);
      assert.equal(entry.messageId,row.id);
      assert.equal(seen.get(row.sourceId),entry.from);
      assert.equal(entry.to,row.memberId);
      assert.equal(entry.turnId,r.turnId);
      assert.ok(entry.taskId===r.taskId && entry.to && entry.from && entry.pid && entry.pid!==r.pid);
      const pair=row.sourceId+'/'+row.memberId;
      assert.ok(!pairs.has(pair),'Duplicate target on a single source');
      pairs.add(pair);
      seen.set(row.id,row.memberId);
      assert.equal(row.status,'completed');
      assert.ok(row.text.trim());
      assert.equal(r.responses.find(x=>x.id===row.id).sha256,sha(row.text));
      const attempts=db.prepare('SELECT status FROM delivery_attempts WHERE responseId=?').all(row.id);
      assert.deepEqual(attempts.map(e=>e.status),['completed']);
      const entries=log.filter(e=>e.turnId===r.turnId&&e.deliveryId===row.id&&e.memberId===row.memberId);
      const sent=entries.filter(e=>['acp.prompt-sent','native.prompt-sent','native.turn'].includes(e.kind));
      const bound=entries.filter(e=>e.kind==='session.bound');
      assert.ok(entries.some(e=>e.kind==='native.spawn'&&e.pid===entry.pid));
      assert.equal(sent.length,1);
      assert.equal(sent[0].at,entry.at);
      assert.equal(sent[0].pid,entry.pid);
      assert.equal(bound.length,1);
      assert.equal(entry.ended,bound[0].at);
      assert.equal(bound[0].provider,entry.provider);
      assert.equal(sha(bound[0].nativeId),entry.session);
      assert.ok(packages.has(entry.package)&&entry.package===bound[0].sha256);
      assert.ok(r.task.history.some(h=>h.type==='dispatch'&&h.stage===entry.stage&&h.sourceId===row.sourceId&&h.targets.includes(row.memberId)));
      assert.equal(r.task.history.filter(h=>h.type==='response'&&h.sourceId===row.sourceId&&h.responseId===row.id&&h.ownerId===row.memberId&&h.action===entry.action).length,1);
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM queue q JOIN messages m ON m.id=q.sourceId WHERE m.turnId=?').get(r.turnId).n,0);
    assert.equal(r.turn.targets.length,r.clients.length);
    assert.ok(r.turn.targets.every(t=>t.status==='completed'));
    if(r.mode==='handoff'){
      assert.deepEqual(r.edges.map(h=>h.stage),['design','implement','review','test']);
      assert.deepEqual(r.edges.map(h=>h.action),['handoff','handoff','pass','pass']);
      assert.equal(new Set(r.edges.map(e=>e.provider)).size,4);
      assert.equal(r.handoffs.length,4);
      assert.deepEqual(r.verdictEvidence,r.task.history.filter(e=>e.type==='response').slice(2)
        .map(({stage,text,ownerId})=>({stage,text,ownerId})));
      assert.equal(r.verdictEvidence.length,2);
      for(const [i,decision] of r.verdictEvidence.entries()){
        assert.equal(decision.ownerId,rows[i+3].memberId);
        assert.equal(decision.stage,['review','test'][i]);
        checkExampleTable(decision.text,'max');
        const raw=rows[i+3].text.trimEnd().split('\n').at(-1).match(/^<council>\s*(\{.+\})\s*<\/council>$/);
        assert.ok(raw);
        const record=JSON.parse(raw[1]);
        assert.equal(record.action,'pass');
        assert.equal(record.text.trim(),decision.text);
      }
      for(const step of r.handoffs){
        const edge=r.edges.find(e=>e.messageId===step.id);
        const context=log.filter(e=>e.deliveryId===step.id&&e.kind==='agent.context');
        assert.equal(context.length,1);
        assert.ok(step.format?.length===64&&step.role?.length===64&&step.prompt?.length===64&&step.deliveries===1);
        assert.equal(context[0].responseFormatSha256,step.format);
        assert.equal(context[0].roleSha256,step.role);
        assert.equal(context[0].promptSha256,step.prompt);
        assert.equal(edge.stage,step.stage);
        assert.equal(edge.action,step.action);
        assert.equal(edge.to,step.memberId);
      }
      assert.deepEqual(r.proof,{implementation:sha(rows[2].text),review:sha(rows[3].text),equalCase:sha(rows[4].text)});
      assert.match(rows[2].text,/=>|function\s*\w*\s*\(/);
      assert.doesNotMatch(rows.map(m=>m.text).join(' '),/填写(?:设计|实现|评审|测试|验证)证据/);
    }else{
      const [leader]=r.edges, last=r.edges.at(-1);
      assert.ok(leader.action==='ask'&&last.stage==='summary'&&last.to===leader.to&&r.task.ownerId===leader.to);
      const branches=r.edges.filter(e=>e.stage==='discuss');
      assert.equal(branches.length,2);
      assert.equal(new Set(r.edges.map(e=>e.provider)).size,3);
      assert.ok(branches.every(e=>e.sourceId===leader.messageId&&e.to!==leader.to));
      assert.ok(Math.max(...branches.map(b=>b.at))<Math.min(...branches.map(b=>b.ended)));
      const q=branches.find(b=>b.action==='question'&&b.to==='skeptic');
      const cross=r.edges.find(e=>e.stage==='answer'&&e.sourceId===q?.messageId&&branches.some(b=>b.to===e.to&&b.to!==q.to));
      assert.ok(cross && r.edges.some(e=>e.stage==='question'&&e.to===q.to&&e.sourceId===cross.messageId));
      assert.ok(r.task.branches.length===2&&r.task.branches.every(b=>b.status==='completed'&&seen.has(b.responseId)));
      assert.ok(last.at>=Math.max(...r.edges.slice(0,-1).map(e=>e.ended)));
      assert.ok(rows.at(-1).text.includes(r.nonce));
    }
  } finally { db.close(); }
}

export function checkQueue(q){
  const {'J4-01':a,'J4-02':b,'J4-03':c}=q.cases;
  assert.ok([a,b,c].every(o=>o.status==='PASS'));
  assert.ok(a.permanent.visibleMs>=0&&a.permanent.visibleMs<=5000);
  assert.ok(a.recoverable.secondStarted>=a.recoverable.retryAt);
  const entries=q.worker.map(x=>x.message);
  assert.deepEqual(entries.filter(m=>m.startsWith('queue-denied:')),['queue-denied:open:1']);
  assert.ok(entries.includes('queue-recover:start:'+a.recoverable.responseId));
  assert.equal(b.before.visibleHistoryId,a.recoverable.turn.messageId);
  assert.notEqual(b.before.visibleHistoryId,b.before.visibleQueueId);
  assert.deepEqual(b.deliveredIds,[b.after.visibleHistoryId,b.after.visibleQueueId]);
  assert.deepEqual(b.deliveredIds,[b.before.visibleHistoryId,b.before.visibleQueueId]);
  assert.ok(c.stopAt<c.retryAt&&c.canceledAt>=c.stopAt&&c.observedThrough>c.retryAt);
  assert.equal(c.activeBeforeStop.length+c.openAttemptsBeforeStop.length,0);
  assert.deepEqual(entries.filter(m=>m.startsWith('queue-cancel:')),['queue-cancel:open:1']);
  assert.equal(q.scratchCleaned,true);
  return {permanentMs:a.permanent.visibleMs,recoveredAfterMs:a.recoverable.secondStarted-a.recoverable.turn.started,
    distinctMessages:b.deliveredIds.length,observedBeyondBackoffMs:c.observedThrough-c.retryAt};
}

export function checkDesk(d) {
  const c=d.checks;
  assert.ok(d.profileRemoved&&d.summary.pending===0&&d.summary.integrity==='ok');
  assert.ok(Object.keys(c).length>=12&&Object.values(c).every(x=>x.status==='PASS'));
  const parallel=c['C27-three-states'];
  assert.deepEqual(parallel.lanes.map(l=>l.status).sort(),['completed','running','waiting']);
  assert.equal(new Set(parallel.lanes.map(l=>l.memberId)).size,3);
  assert.ok(parallel.lanes.every(l=>l.shown));
  assert.equal(parallel.reconnect.length,3);
  assert.deepEqual(parallel.events.map(e=>e.type),['tool.start','tool.result']);
  assert.equal(c['C27-controlled-tool'].revokedStatus,403);
  assert.equal(c['C22-signal-resume'].wrongEvent,409);
  assert.equal(c['C22-signal-resume'].staleReplay,409);
  assert.equal(c['C22-return-timeout-takeover'].noImplicitDispatch,true);
  const no=c['C23-permission'];
  assert.deepEqual([no.wrongUser,no.revokedReader,no.delegated,no.revokedToken,no.staleVersion],[403,403,403,403,409]);
  const cases=['approve','modify','reject','withdraw','expire'].map(k=>c['C23-'+k]);
  assert.deepEqual(cases.map(e=>e.outcome),['approved','modified','rejected','withdrawn','expired']);
  assert.equal(new Set(cases.map(e=>e.receiptId)).size,5);
  assert.ok(cases.every(e=>e.receiptId&&e.staleReplay===409));
  assert.ok(cases[0].replayReturnedSameReceipt&&cases[0].arrivals.length===2);
  assert.deepEqual([...cases[0].outcomes].sort(),[200,409]);
  const inbox=c['C28-R11-inbox'];
  assert.ok(inbox.readAfterReopen&&inbox.mutedCount===0&&inbox.before-inbox.afterRead===1);
  for(const k of ['approval','stop','pending','receipt','mention','resume'])assert.ok(inbox.types.includes(k));
  return {receipts:cases.map(e=>e.outcome),race:cases[0].outcomes,lanes:parallel.lanes.map(l=>l.status),muted:inbox.mutedCount};
}

export function hasTotal(text,budget) {
  const compact=text.replace(/[ \t*_：:￥¥]/gu,'');
  const amount=budget+'(?:元|块)';
  return new RegExp('(?:合计|一共|共计|共|四人|4人|总计|总额|总价|预算)(?:为|是|约|不超过|上限|控制在|共|仅|共计){0,3}'+amount).test(compact)
    && !new RegExp('(?:每人|人均|每位|单人)(?:预算|约|是|为|各){0,3}'+amount+'|'+amount+'(?:/人|每人|一人)|'+4*budget+'元').test(compact);
}

// Group context excludes a valid standalone instruction. Explicit references
// preserve it. Both exclude an attached, unexecuted control suffix.
export const referenceDigest=text=>sha(assistantProse(text));
export function gameChoice(text) {
  const visible=directive(text)?text.split(/(?:^|\n)<council>/u,1)[0].trimEnd():assistantProse(text);
  const name=visible.match(/[「《“]([^」》”\n]{1,24})[」》”]/)?.[1]??visible.trim().replace(/[。！!.]$/,'');
  return {name,digest:sha(visible),sha256:sha(text)};
}

export const waterNotice = /(?:带|备|携|装|拿|别忘了?|记得)(?:上|好|满|些|足|够|足量|充足|适量|自己|各自|的|点|[一二两三几\d]+(?:瓶|壶|杯|毫升|升|ml|L)){0,5}(?:白开|开|纯净|清|矿泉|饮用|瓶装|温开|热|温)?水(?:壶|杯|瓶|袋|分|(?=[哦呀啊和及或以也并都喔哟哈吧加带够防\p{P}\p{S}\s]|$))/iu;

// This is the fixed Chinese library brief used by the two interruption tests.
// A title, plan or dispatch instruction alone is not part of the requested analysis.
function designBody(text) {
  return assistantProse(text.split('<council>',1)[0],true,true).replace(/^ *#+.*$/gm,'');
}

export function hasDesignGrowth(before,after) {
  if(!after.startsWith(before))return false;
  const start=designBody(before);
  const live=designBody(after);
  return live.startsWith(start)&&(live.slice(start.length).match(/\p{Script=Han}/gu)??[]).length>=3;
}

export function hasDesignProse(text) {
  return designBody(text).split(/[。？！\n]/u).slice(0,-1).some(line=>
    (line.match(/\p{Script=Han}/gu)??[]).length>=20&&
    !/我(?:将|先|会|准备|打算|正在)|接下来|稍后|正在(?:生成|准备|撰写)|请主持人|然后再发给|以下将|下面是|这是一份/u.test(line)&&
    /图书馆|馆舍|借阅|阅览|馆藏|读者|书架|书库|还书|阅读|入馆|进馆|馆门|入口|取书|安静区/u.test(line)&&
    /应|需|避|隔|靠|邻|布置|设置|布局|通往|分区|提供|使|承担|能否|是否|导致|减少|有助|影响|意味着|便于|可以|决定|取决|如果|就会|直接|进入|方便|缩短|保证|保障|因为|因此|围绕|优先/u.test(line));
}

export function checkInterrupt(r,log,carrier) {
  const {first,partial,child,stopped}=r;
  const streaming=carrier==='app_server';
  assert.equal(r.mode,streaming?'wave':'interrupt');
  assert.ok(first.status==='running'&&first.chars>5&&first.streamed>=(streaming?2:1));
  assert.ok(partial.status==='canceled'&&partial.id===first.id&&partial.chars>=first.chars&&partial.streamed>=first.streamed);
  assert.ok(r.noReplay&&stopped.status==='stopped'&&stopped.ownerId&&stopped.id===r.taskId);
  const events=log.filter(e=>e.turnId===r.turnId&&e.deliveryId===first.id);
  const expected=['native.spawn',streaming?'native.turn':'native.prompt-sent','native.terminate','native.exit'];
  const steps=events.filter(e=>expected.includes(e.kind));
  assert.deepEqual(steps.map(e=>e.kind),expected);
  assert.ok(steps.every(e=>e.pid===child.pid&&e.carrier===carrier&&e.pid!==r.pid));
  assert.ok(r.watchStartedAt<=steps[1].at&&steps[1].at<=first.at&&first.at<=r.stopAt);
  assert.ok(first.at-r.watchStartedAt<=75000&&r.stopAt<=child.terminate&&child.terminate<=child.exit);
  assert.equal(first.sourceId,r.messageId);
  assert.equal(first.memberId,'lead');
  if(streaming){
    const a=r.opening;
    assert.equal(a.id,first.id);
    assert.ok(a.streamed>0&&a.streamed<first.streamed&&a.chars<first.chars);
    assert.ok(a.at>=steps[1].at&&a.at<first.at);
  }
  assert.equal(steps[2].at,child.terminate);
  assert.equal(steps[3].at,child.exit);
  assert.ok(!events.some(e=>e.kind==='session.bound'));
  const db=new DatabaseSync(join('local-data',r.instance,'ledger.sqlite'),{readOnly:true});
  try {
    db.exec('PRAGMA query_only=ON');
    const row=db.prepare(`SELECT m.status,m.text,(SELECT count(*) FROM message_events x WHERE x.messageId=m.id
      AND json_extract(x.body,'$.type')='delta') AS deltas FROM messages m
      WHERE m.id=? AND m.turnId=? AND m.threadId=? AND m.sourceId=? AND m.role='assistant' AND m.memberId=?
      AND NOT EXISTS(SELECT 1 FROM archive_private a WHERE a.turnId=m.turnId)`)
      .get(first.id,r.turnId,r.threadId,r.messageId,first.memberId);
    assert.equal(row?.status,'canceled');
    assert.equal(row.deltas,partial.streamed);
    assert.equal(sha(row.text),partial.sha256);
    if(streaming)assert.ok(hasDesignGrowth(row.text.slice(0,r.opening.chars),row.text.slice(0,first.chars)));
    for(const slice of streaming?[r.opening,first]:[first]){
      const prefix=row.text.slice(0,slice.chars);
      assert.equal(sha(prefix),slice.sha256);
      assert.ok(hasDesignProse(prefix),'no substantive analysis before stop');
    }
  } finally { db.close(); }
}

export function checkFollowup(r,log,packages) {
  assert.ok(r.cleaned&&r.afterRefresh==='claude-code');
  assert.ok(r.route.includes('立即发送')&&r.route.includes('排队'));
  const db=new DatabaseSync(join('local-data',r.instance,'ledger.sqlite'),{readOnly:true});
  try {
    db.exec('PRAGMA query_only=ON');
    const answers=db.prepare(`SELECT m.id,m.text,m.turnId,m.sourceId,m.memberId,m.status,p.memberId AS recipient
      FROM messages m LEFT JOIN archive_private p ON p.turnId=m.turnId WHERE m.threadId=? AND m.role='assistant' ORDER BY m.rowid`).all(r.threadId);
    const receipt=(row,kind)=>log.filter(e=>e.deliveryId===row.id&&e.turnId===row.turnId&&e.memberId===row.memberId&&e.kind===kind);
    const byId=id=>answers.find(a=>a.id===id);
    const sessions=new Map();
    for(const a of answers) {
      assert.ok(a.status==='completed'&&a.text.trim());
      assert.doesNotMatch(a.text,/DSML|file_path/iu);
      const issued=['native.turn','native.prompt-sent','acp.prompt-sent'].flatMap(k=>receipt(a,k));
      const bindings=receipt(a,'session.bound');
      assert.equal(issued.length,1);
      assert.equal(bindings.length,1);
      assert.ok(packages.has(bindings[0].sha256));
      assert.ok(issued[0].pid!==r.pid&&log.some(e=>e.kind==='native.spawn'&&e.pid===issued[0].pid));
      assert.equal(receipt(a,'agent.context').length,1);
      sessions.set(a.id,bindings[0]);
    }
    const summary=byId(r.summary);
    assert.ok(summary&&summary.memberId==='claude-code'&&!summary.recipient);
    const task=JSON.parse(db.prepare('SELECT body FROM council_tasks WHERE id=? AND threadId=?').get(r.start.taskId,r.threadId).body);
    assert.ok(task.sourceId===summary.id&&task.stage==='summary'&&task.status==='completed'&&task.branches.length===2);
    const group=answers.filter(a=>a.turnId===r.group.turnId);
    assert.deepEqual(group.map(m=>m.memberId).sort(),['claude-code','codex','dsh']);
    assert.ok(group.every(a=>!a.recipient&&a.sourceId===r.group.messageId));
    for(const a of group)assert.equal(receipt(a,'agent.context')[0].sources.filter(s=>s.kind==='group-delivery'&&s.digest.length===64).length,1);
    assert.ok(!receipt(summary,'agent.context')[0].sources.some(s=>s.kind==='group-delivery'));
    const sources=receipt(summary,'agent.context')[0].sources.filter(s=>s.kind.startsWith('group-'));
    assert.deepEqual(sources,r.groups);
    assert.deepEqual(sources.map(s=>s.id),[r.group.messageId,...group.map(a=>a.id)]);
    assert.equal(sources[0].kind,'group-question');
    assert.deepEqual(r.choices.map(c=>c.member).sort(),['claude-code','codex','dsh']);
    assert.equal(new Set(r.choices.map(c=>c.id)).size,3);
    const lead=task.history.find(e=>e.stage==='lead'&&e.responseId);
    const turns=[byId(lead?.responseId),group.find(a=>a.memberId===summary.memberId),summary];
    assert.ok(turns.every(a=>a&&a.memberId===summary.memberId&&!a.recipient));
    assert.deepEqual(turns.map(a=>sessions.get(a.id).resumed),[false,true,true]);
    assert.equal(new Set(turns.map(a=>sessions.get(a.id).nativeId)).size,1);
    const identities=turns.map(a=>receipt(a,'agent.context')[0]);
    assert.ok(identities.every(e=>/^[a-f0-9]{64}$/.test(e.roleSha256)&&/^[a-f0-9]{64}$/.test(e.appendSha256)));
    assert.equal(new Set(identities.map(e=>e.roleSha256)).size,1);
    assert.equal(new Set(identities.map(e=>e.appendSha256)).size,3);
    assert.ok(identities[0].at<=identities[1].at&&identities[1].at<=identities[2].at);
    for(const str of [summary.text,r.seen])assert.ok(hasTotal(str,r.budget)&&[...'甲乙丙丁雨'].every(ch=>str.includes(ch)));
    const games=[];
    const sentAt=receipt(summary,'agent.context')[0].at;
    for(const c of r.choices) {
      const a=byId(c.id);
      assert.ok(a&&a.memberId===c.member&&a.turnId===r.group.turnId);
      const src=sources.find(s=>s.id===a.id);
      assert.ok(src&&src.kind==='group-reply'&&src.memberId===a.memberId&&src.sourceId===r.group.messageId&&!src.truncated);
      const {name:answer,digest,sha256}=gameChoice(a.text);
      assert.equal(src.digest,digest);
      assert.equal(c.sha256,sha256);
      assert.equal(c.digest,digest);
      assert.ok(sessions.get(a.id).at<=sentAt);
      games.push(answer);
      assert.ok(answer.length>0&&summary.text.includes(answer)&&r.seen.includes(answer)&&c.received);
    }
    const refs=[r.start.messageId,summary.id];
    assert.deepEqual(r.cited,refs);
    assert.equal(r.private.length,2);
    const original=db.prepare('SELECT text FROM messages WHERE id=? AND threadId=?').get(r.start.messageId,r.threadId).text;
    assert.ok(original.includes(r.nonce)&&original.includes('合计预算 '+r.budget+' 元'));
    for(const [i,p] of r.private.entries()) {
      const a=byId(p.reply);
      assert.ok(a&&a.memberId===summary.memberId&&a.recipient===summary.memberId&&a.sourceId===p.id&&sha(a.text)===p.sha256);
      assert.equal(answers.filter(m=>m.turnId===a.turnId).length,1);
      const source=JSON.parse(db.prepare('SELECT d.body FROM message_details d JOIN messages m ON d.messageId=m.id WHERE m.id=? AND m.threadId=?').get(a.sourceId,r.threadId).body);
      assert.equal(source.followUpFrom,i?undefined:summary.id);
      assert.equal(p.followUpFrom,source.followUpFrom);
      const selected=receipt(a,'agent.context')[0].sources.filter(e=>e.kind==='reference');
      assert.deepEqual(selected.map(m=>m.id),i?[]:refs);
      assert.deepEqual(selected.map(m=>m.digest),i?[]:[sha(original),referenceDigest(summary.text)]);
      assert.ok(p.visible&&hasTotal(a.text,r.budget)&&[...'甲乙丙丁雨'].every(ch=>a.text.includes(ch)));
      assert.ok(i?waterNotice.test(a.text):games.some(name=>a.text.includes(name)));
      const native=sessions.get(a.id);
      assert.notEqual(native.nativeId,sessions.get(summary.id).nativeId);
      assert.equal(native.resumed,Boolean(i));
      if(i)assert.equal(native.nativeId,sessions.get(r.private[0].reply).nativeId);
    }
    return {completed:answers.length,relatedGroupSources:sources.length,peerAnswers:r.choices.length-1,hostChoice:true,publicTurns:turns.length,
      budget:r.budget,summary:r.summary,privateReplies:r.private.length,recipientAfterReload:r.afterRefresh};
  } finally {
    db.close();
  }
}
