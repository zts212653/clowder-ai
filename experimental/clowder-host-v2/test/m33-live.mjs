import { webPort as configuredPort } from '../src/port.mjs';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {checkExampleTable,hasDesignGrowth,hasDesignProse} from '../scripts/m33-evidence.mjs';
import {identity,directory,instance,receipts,save,read,sha,until,verifyHost} from './m32-harness.mjs';

const [mode='discussion']=process.argv.slice(3);
assert.ok(['discussion','handoff','interrupt','wave','append','failure','private','resume','compare'].includes(mode));
const operator=identity('dev');
const pid=await verifyHost(operator);
const dir=directory('live/'+instance);
const path=join(dir,mode+'.json');
const nonce=randomBytes(5).toString('hex');
const report={status:'RUNNING',instance,pid,nonce,started:Date.now(),mode};
const persist=()=>save(path,report);
const {api,command,snapshot}=operator;
const turnLog=(turnId)=>receipts().filter(r=>r.turnId===turnId);

async function roster(ids,carriers={}) {
  const all=await until(async()=>{
    const state=await api('providers');
    const seats=ids.map(id=>{
      const p=state.find(p=>p.id===id);
      if(!carriers[id])return p;
      const profile=p?.accounts.find(a=>a.available&&a.carrier===carriers[id]);
      return profile&&{...profile,id};
    });
    return seats.every(p=>p?.available)?seats:null;
  },'client readiness');
  return all.map((p,i)=>{
    return {id:['lead','skeptic','designer','verifier'][i], name:['南星','白露','青竹','夏至'][i],
      description:['主持研究，基于其他成员的真实论据汇总。','负责检验方案，提出具体反例并向方案设计者交叉追问。','负责设计可行方案并回答验证者的问题。','独立评估测试用例。'][i],
      provider:p.id,carrier:p.carrier,accountId:p.accountId};
  });
}
function sample(m) {
  return {id:m.id,sourceId:m.sourceId,memberId:m.memberId,status:m.status,chars:m.text.length,
    sha256:sha(m.text),model:m.model,evidence:m.modelSource,streamed:m.events?.filter(e=>e.type==='delta').length};
}
async function discussion() {
  const compare=mode==='compare';
  const workflow=mode==='handoff';
  // Exercise both advertised transports regardless of probe completion order.
  const clients=await roster(['codex','kimi','claude-code',...(workflow?['agy']:[])],
    workflow?{}:{codex:compare?'cli':'app_server'});
  if(workflow) {
    const duties={lead:'确定函数接口和验收例',designer:'实现并贴出完整函数',skeptic:'独立审查代码与验算证据',verifier:'独立按用例手算验证'};
    clients.forEach(client=>client.description=duties[client.id]+'。');
  }
  const ids=await operator.project(clients,'边界实测 '+nonce);
  Object.assign(report,ids,{clients});
  const leaderId=compare?'designer':'lead';
  const targets=compare?['lead','skeptic']:['skeptic','designer'];
  const other=compare?'南星':'青竹';
  const prompt='本次讨论编号 '+nonce+'。离线编辑后重新联网，怎样避免丢失本地草稿？主持人请把问题并行发给两位候选成员。白露负责验证，提出一项方案并向'+other+'交叉追问一个真实的边界条件；'+other+'给出另一项方案，收到问题再回答。请主持人基于双方证据收束，汇总时保留编号。每次正文控制在 100 字，严格按阶段协议追加实际指令，不要使用工具。';
  const start=workflow?
    await command('workflow.start',{designerId:'lead',implementerId:'designer',reviewerId:'skeptic',testerId:'verifier',
      text:'编号 '+nonce+'。设计和实现一个返回两个数较大值的 JavaScript 纯函数，输入为两个有限的安全整数。实现者贴函数代码，评审和测试各自独立核对 (2,5)、(5,2)、(4,4)，各自的证据正文中请列一个 JSON 二维数组，依次列出三行 [第一个数,第二个数,实际返回值]，并说明相等值验算依据。全程不用工具，每人正文不超过 150 字，核对后按实际结果交班。'}):
    await command('discussion.start',{leaderId,targets,text:prompt});
  Object.assign(report,start);
  let size=-1;
  const final=await until(async()=>{
    const thread=await snapshot();
    const task=thread.council.tasks.find(t=>t.id===start.taskId);
    const rows=thread.messages.filter(m=>m.turnId===start.turnId);
    const timeline=thread.progress.filter(p=>p.turnId===start.turnId);
    if(task.history.length!==size){
      size=task.history.length;
      report.task=task;
      report.responses=rows.filter(m=>m.role==='assistant').map(sample);
      report.turn=thread.turns.find(t=>t.id===start.turnId);
      report.timeline=timeline.map(({id,turnId,memberId,status,attempts})=>({id,turnId,memberId,status,attempts}));
      persist();
      console.log(mode,task.stage,task.status,rows.map(m=>m.memberId??'user').join(','));
    }
    assert.ok(task.ownerId);
    if(task.status!=='running')return {task,rows,thread,timeline};
  },mode+' finish',270);
  const {task,rows,timeline}=final;
  if(workflow){
    const trace=turnLog(start.turnId);
    const answers=rows.filter(m=>m.role==='assistant');
    report.handoffs=answers.map(m=>{
      const events=trace.filter(e=>e.deliveryId===m.id&&e.memberId===m.memberId);
      const context=events.find(e=>e.kind==='agent.context');
      const reply=task.history.find(h=>h.responseId===m.id);
      return {id:m.id,stage:reply?.stage,action:reply?.action,memberId:m.memberId,format:context?.responseFormatSha256,
        role:context?.roleSha256,prompt:context?.promptSha256,
        deliveries:events.filter(e=>['acp.prompt-sent','native.prompt-sent','native.turn'].includes(e.kind)).length};
    });
    if(task.status==='blocked'){
      await wait(1000);
      const later=await snapshot();
      const same=later.council.tasks.find(t=>t.id===task.id);
      report.blocked={ownerId:task.ownerId,stage:task.stage,event:task.history.at(-1),actions:task.actions,
        stable:same.revision===task.revision&&later.messages.length===rows.length&&!later.queue.items.length,
        additionalPrompts:turnLog(start.turnId).slice(trace.length).filter(e=>['acp.prompt-sent','native.prompt-sent','native.turn'].includes(e.kind)).length};
    }
    persist();
    assert.ok(report.handoffs.every(row=>row.format?.length===64&&row.role?.length===64&&row.prompt?.length===64&&row.deliveries===1));
  }
  assert.equal(task.status,'completed');
  assert.equal(report.turn.relay,false);
  const answers=rows.filter(m=>m.role==='assistant');
  const dispatched=task.history.filter(h=>h.type==='dispatch');
  const replies=task.history.filter(h=>h.type==='response');
  assert.equal(replies.length,answers.length);
  assert.equal(dispatched.flatMap(h=>h.targets).length,answers.length);
  assert.equal(new Set(answers.map(m=>m.sourceId+':'+m.memberId)).size,answers.length);
  const log=turnLog(start.turnId);
  report.edges=answers.map(m=>{
    const request=dispatched.find(h=>h.sourceId===m.sourceId&&h.targets.includes(m.memberId));
    const source=rows.find(r=>r.id===m.sourceId);
    const response=replies.find(h=>h.ownerId===m.memberId&&h.sourceId===m.sourceId&&h.responseId===m.id);
    const lane=timeline.find(p=>p.id===m.id);
    assert.ok(request&&source&&response&&lane);
    assert.equal(m.status,'completed');
    assert.ok(m.text.trim()&&!/^\s*Error:/im.test(m.text));
    assert.ok(lane.attempts.length===1&&lane.attempts[0].status==='completed');
    const events=log.filter(e=>e.memberId===m.memberId&&e.deliveryId===m.id);
    const prompt=events.filter(e=>['acp.prompt-sent','native.prompt-sent','native.turn'].includes(e.kind));
    const bound=events.filter(e=>e.kind==='session.bound');
    assert.equal(prompt.length,1,m.memberId+' unique prompt per target');
    assert.equal(bound.length,1);
    const seat=clients.find(c=>c.id===m.memberId);
    assert.equal(bound[0].provider,seat.provider);
    assert.equal(bound[0].carrier,seat.carrier);
    assert.equal(bound[0].accountId,seat.accountId);
    const worker=events.find(e=>e.kind==='native.spawn'&&e.pid===prompt[0].pid);
    assert.ok(worker&&worker.pid!==pid);
    return {messageId:m.id,turnId:m.turnId,taskId:task.id,sourceId:m.sourceId,from:source.memberId??'user',to:m.memberId,
      stage:request.stage,action:response.action,pid:worker.pid,at:prompt[0].at,ended:bound[0].at,
      session:sha(bound[0].nativeId),package:bound[0].sha256,provider:worker.provider,resumed:bound[0].resumed};
  });
  const byStage=stage=>report.edges.filter(x=>x.stage===stage);
  assert.equal(answers[0].sourceId,start.messageId);
  assert.equal(report.turn.status,'completed');
  assert.deepEqual(report.turn.targets.map(row=>row.memberId).sort(),clients.map(row=>row.id).sort());
  if(workflow) {
    assert.deepEqual(report.edges.map(e=>e.stage),['design','implement','review','test']);
    assert.deepEqual(report.edges.map(e=>e.action),['handoff','handoff','pass','pass']);
    assert.equal(new Set(report.edges.map(e=>e.to)).size,4);
    assert.match(answers[1].text,/=>|function\s*\w*\s*\(/);
    for(const step of replies.slice(2))checkExampleTable(step.text,'max');
    report.verdictEvidence=replies.slice(2).map(({stage,text,ownerId})=>({stage,text,ownerId}));
    answers.forEach(m=>assert.doesNotMatch(m.text,/填写(?:设计|实现|评审|测试|验证)证据/));
    report.proof={implementation:sha(answers[1].text),review:sha(answers[2].text),equalCase:sha(answers[3].text)};
    report.edges.slice(1).forEach((e,i)=>assert.equal(e.sourceId,answers[i].id));
  }else{
    const branches=byStage('discuss');
    assert.deepEqual(branches.map(e=>e.to).sort(),[...targets].sort());
    assert.ok(branches.every(e=>e.from===leaderId&&e.sourceId===answers[0].id));
    assert.ok(Math.max(...branches.map(e=>e.at))<Math.min(...branches.map(e=>e.ended)),'parallel delivery overlap missing');
    assert.equal(byStage('lead')[0].action,'ask');
    const question=byStage('answer').find(e=>e.from==='skeptic'&&e.to===targets.find(t=>t!=='skeptic'));
    assert.ok(question,'missing directed cross-question');
    assert.ok(byStage('question').some(e=>e.to==='skeptic'&&e.sourceId===question.messageId));
    const last=report.edges.at(-1);
    assert.equal(last.stage,'summary');
    assert.equal(last.to,leaderId);
    assert.ok(answers.at(-1).text.includes(nonce));
    assert.ok(task.branches.length===2&&task.branches.every(b=>b.status==='completed'&&b.responseId));
    assert.ok(task.history.every(h=>h.ownerId));
    assert.equal(task.ownerId,leaderId);
  }
  await wait(700);
  const again=await snapshot();
  assert.equal(again.queue.items.length,0);
  assert.equal(again.messages.length,rows.length);
  assert.equal(again.council.tasks[0].revision,task.revision);
  report.noReplay=true;
  report.lastTextDigest=sha(answers.at(-1).text);
}
async function additional(action) {
  const {project,round}=operator;
  if(action==='append') {
    await until(async()=>(await api('providers')).find(p=>p.id==='codex')?.accounts.some(a=>a.available&&a.carrier==='app_server'),'live input profile');
    const ids=await project([{id:'live',name:'长风',provider:'codex',carrier:'app_server',accountId:'server'}],'原生追加');
    const work=await command('message.send',{text:'请写一篇至少四千字的长文，逐段分析八种山地植物的形态。直接输出正文，不用工具。若随后收到追加要求，请立刻按新要求简答并结束。'});
    Object.assign(report,ids,work);persist();
    const active=await until(async()=>{
      const s=await snapshot();
      const r=s.progress.find(p=>p.turnId===work.turnId&&p.memberId==='live');
      if(r&&r.status!=='running'&&r.status!=='queued')throw Error('Turn ended: '+r.status+' '+r.reason);
      return r?.canAppend?r:null;
    },'live input registration');
    const request={turnId:work.turnId,memberId:'live',text:'只回复这个随机标记 '+nonce+' 并结束，不再写长文。',requestId:nonce};
    const submitted=await command('turn.append',request);
    assert.deepEqual(await command('turn.append',request),submitted);
    const receipt=await until(async()=>{
      const item=(await snapshot()).progress.find(p=>p.id===active.id)?.appends?.find(x=>x.id===submitted.deliveryId);
      return item&&item.status!=='submitting'?item:null;
    },'native input receipt',25);
    report.append={id:receipt.id,status:receipt.status};
    persist();
    assert.ok(['read','accepted'].includes(receipt.status),'No positive native receipt '+receipt.status);
    const finished=await until(async()=>{
      const s=await snapshot();
      return !s.canStop?s:null;
    },'native finish',160);
    assert.equal(finished.turns.length,1);
    assert.equal(finished.messages.length,2);
    const result=finished.messages.find(m=>m.id===active.id);
    report.append.final=sample(result);
    report.append.echo=result.text.includes(nonce);
    const raw=turnLog(work.turnId);
    report.append.rpc=raw.filter(e=>['native.turn','native.input','input.receipt','input.read'].includes(e.kind))
      .map(({kind,deliveryId,status,pid,at})=>({kind,deliveryId,status,pid,at}));
    assert.equal(raw.filter(e=>e.kind==='native.turn').length,1);
    assert.equal(raw.filter(e=>e.kind==='native.input'&&e.deliveryId===submitted.deliveryId).length,1);
    const turn=raw.find(e=>e.kind==='native.turn');
    assert.ok(turn.pid&&turn.pid!==pid&&raw.some(e=>e.kind==='native.spawn'&&e.pid===turn.pid&&e.at<=turn.at));
    assert.equal(raw.find(e=>e.kind==='native.input'&&e.deliveryId===submitted.deliveryId).pid,turn.pid);
    assert.equal(raw.filter(e=>e.kind==='session.bound').length,1);
    assert.equal(result.status,'completed');
    assert.ok(report.append.echo,'Input acknowledged but marker absent');
    return;
  }
  if(action==='resume'){
    const prior=read(join(dir,'private.json'));
    assert.equal(prior.status,'PASS');
    assert.notEqual(prior.pid,pid);
    const thread=await snapshot();
    assert.equal(thread.threadId,prior.threadId);
    assert.ok(thread.council.tasks.some(r=>r.id===prior.hold.id&&r.status==='blocked'&&r.ownerId==='lead'));
    const publicTurn=await round({targets:['lead'],text:'请只复述这个公开对话第一条消息中的公开随机码。'});
    const secret=await round({targets:['lead'],privateTo:'lead',text:'请只原样复述这个私密对话第一条消息中的私密随机码。'});
    const bound=t=>t.trace.filter(e=>e.kind==='session.bound');
    for(const [t,kind] of [[publicTurn,'public'],[secret,'private']]){
      const m=t.rows[0];
      report[kind]={...sample(m),session:sha(bound(t)[0].nativeId),resumed:bound(t)[0].resumed,
        echo:m.text.includes(prior[kind].nonce),foreign:m.text.includes(prior[kind==='public'?'private':'public'].nonce)};
      assert.equal(report[kind].session,prior[kind].session);
      assert.ok(report[kind].resumed&&report[kind].echo&&!report[kind].foreign);
    }
    const other=await snapshot();
    const cross=other.council.tasks.find(r=>r.id===prior.hold.id);
    await command('task.signal',{taskId:cross.id,eventId:'after-restart',revision:prior.hold.revision},409);
    await command('task.takeover',{taskId:cross.id,revision:cross.revision});
    const recovered=(await snapshot()).council.tasks.find(r=>r.id===cross.id);
    assert.equal(recovered.ownerType,'user');
    report.returned={id:cross.id,reason:cross.history.at(-1).type,taken:recovered.ownerType};
    return;
  }
  const seats=await roster(['codex','kimi','claude-code'],action==='wave'?{codex:'app_server'}:action==='interrupt'?{codex:'cli'}:{});
  const ids=await project(seats,action+' '+nonce);
  Object.assign(report,ids);
  const task=async id=>(await snapshot()).council.tasks.find(t=>t.id===id);
  if(action==='private') {
    const guest=identity('carrier-guest');
    const guestId=(await guest.api('projection')).userId;
    await command('access.grant',{grantee:guestId});
    const before=await round({targets:['lead'],text:'本次公开随机码为 '+nonce+'。请逐字复述该码，不用工具。'});
    const guestBefore=await guest.api('projection?threadId='+ids.threadId);
    const next=randomBytes(8).toString('hex');
    const hidden=await round({targets:['lead'],privateTo:'lead',text:'本次私密随机码为 '+next+'。请逐字复述该码，不用工具。'});
    const guestAfter=await guest.api('projection?threadId='+ids.threadId);
    assert.deepEqual(guestAfter,guestBefore,'Reader observed private work');
    const projection=await api('delegations',{scope:'projection'});
    const view=await fetch('http://127.0.0.1:'+configuredPort()+'/api/projection?threadId='+ids.threadId,{headers:{Authorization:'Bearer '+projection.token}});
    assert.equal(view.status,200);
    const pub=await view.json();
    const exports=await guest.api('archive',{type:'export',threadId:ids.threadId});
    const search=await guest.api('search?threadId='+ids.threadId+'&q='+next);
    assert.deepEqual(search,[]);
    for(const value of [pub,guestAfter,exports]){
      assert.ok(JSON.stringify(value).includes(nonce));
      assert.ok(!JSON.stringify(value).includes(next));
    }
    await guest.api('archive',{type:'locate',threadId:ids.threadId,messageId:hidden.messageId},403);
    await command('message.send',{text:'引用',targets:['designer'],references:[hidden.messageId]},403);
    await command('message.send',{text:'@all hi',targets:['lead'],privateTo:'lead'},400);
    const scoped=await api('delegations',{scope:'command',threadId:ids.threadId});
    report.blockedCommands=[];
    for(const input of [
      ...['message.edit','message.trash','message.withdraw','thread.branch','message.forward'].map(type=>
        ({type,messageId:hidden.messageId,text:'private test',authorize:true})),
      {type:'turn.retry',turnId:hidden.turnId,memberId:'lead'},
      {type:'message.send',text:'星星罐子'},
      {type:'message.send',text:'test',targets:['lead'],privateTo:'lead'}
    ]) {
      const r=await fetch('http://127.0.0.1:'+configuredPort()+'/api/commands',{method:'POST',headers:{Authorization:'Bearer '+scoped.token,
        'Content-Type':'application/json'},body:JSON.stringify({threadId:ids.threadId,requestId:randomBytes(12).toString('hex'),...input})});
      assert.equal(r.status,403);
      report.blockedCommands.push({type:input.type,status:r.status});
    }
    await command('draft.save',{text:'private draft '+next,privateTo:'lead',targets:['lead']});
    const draft=(await snapshot()).draft;
    assert.equal(draft.privateTo,'lead');
    const saved=await fetch('http://127.0.0.1:'+configuredPort()+'/api/commands',{method:'POST',headers:{Authorization:'Bearer '+scoped.token,
      'Content-Type':'application/json'},body:JSON.stringify({type:'note.save',threadId:ids.threadId,
        requestId:randomBytes(12).toString('hex'),text:'delegated note '+nonce,mode:'note'})});
    assert.equal(saved.status,200);
    const {messageId:noteId}=await saved.json();
    const withNote=await snapshot();
    assert.deepEqual(withNote.draft,draft);
    assert.ok(withNote.messages.some(m=>m.id===noteId&&m.text==='delegated note '+nonce));
    report.delegatedNote={status:saved.status,preservedDraft:true};
    await api('delegations',{revoke:scoped.id});
    await api('delegations',{revoke:projection.id});
    await command('access.revoke',{grantee:guestId});
    await guest.api('projection?threadId='+ids.threadId,null,403);
    for(const [t,k,word] of [[before,'public',nonce],[hidden,'private',next]]) {
      const bound=t.trace.find(e=>e.kind==='session.bound');
      assert.ok(bound&&!bound.resumed&&t.rows[0].text.includes(word));
      report[k]={...sample(t.rows[0]),nonce:word,session:sha(bound.nativeId)};
    }
    assert.notEqual(report.public.session,report.private.session);
    const h=await command('task.start',{text:'等待观察 '+nonce,ownerId:'lead'});
    const transfer=await command('task.transfer',{taskId:h.taskId,revision:(await task(h.taskId)).revision,ownerId:'skeptic'});
    await command('task.wait',{taskId:transfer.taskId,revision:(await task(h.taskId)).revision,text:'等待事件',
      eventId:'after-restart',dueAt:Date.now()+2500});
    const held=await task(h.taskId);
    assert.equal(held.status,'waiting');
    report.hold={id:held.id,revision:held.revision,deadline:held.dueAt};
    report.denied=['reader','delegated projection','search','export','locate','refer','override','revoked'];
    return;
  }

  if(action==='failure'){
    const start=await command('task.start',{ownerId:'lead',text:'并行核实 '+nonce});
    const p=(await api('providers')).find(p=>p.id==='kimi');
    const id=p.pluginId;
    assert.ok(id);
    const text='只回答编号 '+nonce+' 附一个有关天气的简单事实，不用工具。';
    const revision=(await task(start.taskId)).revision;
    await api('extensions',{action:'disable',id});
    let first;
    try{
      const work=await command('task.delegate',{taskId:start.taskId,revision,targets:['skeptic','designer'],text});
      report.work=work;
      first=await until(async()=>{
        const t=await task(start.taskId);
        return t.status!=='running'?t:null;
      },'healthy response');
      report.blocked=first;persist();
      assert.equal(first.status,'blocked');
      assert.equal(first.ownerId,'lead');
      assert.equal(first.branches.find(b=>b.ownerId==='skeptic').status,'failed');
      assert.equal(first.branches.find(b=>b.ownerId==='designer').status,'completed');
      assert.equal(turnLog(work.turnId).filter(e=>e.kind==='session.bound').length,1);
    }finally{
      await api('extensions',{action:'enable',id});
    }
    await roster(['kimi']);
    assert.equal((await task(start.taskId)).revision,first.revision);
    const retry={taskId:start.taskId,revision:first.revision};
    const second=await command('task.resume',retry);
    await command('task.resume',retry,409);
    assert.notEqual(second.turnId,report.work.turnId);
    const done=await until(async()=>{
      const t=await task(start.taskId);
      return t.status!=='running'?t:null;
    },'repaired branch');
    report.repaired=done;persist();
    assert.equal(done.status,'active');
    assert.equal(done.ownerId,'lead');
    const prior=first.branches.find(b=>b.ownerId==='skeptic');
    const restored=done.branches.find(b=>b.id===prior.id);
    assert.equal(done.branches.length,first.branches.length);
    assert.equal(restored.status,'completed');
    assert.equal(restored.turnId,prior.turnId);
    assert.equal(restored.sourceId,prior.sourceId);
    assert.notEqual(restored.responseId,prior.responseId);
    assert.deepEqual(done.history.filter(h=>h.type==='dispatch'&&h.turnId===second.turnId).map(h=>h.targets),[['skeptic']]);
    assert.deepEqual(turnLog(second.turnId).filter(e=>e.kind==='session.bound').map(e=>e.memberId),['skeptic']);
    assert.equal(done.branches.find(b=>b.ownerId==='designer').responseId,first.branches.find(b=>b.ownerId==='designer').responseId);
    const final=await snapshot();
    report.answers=final.messages.filter(m=>m.role==='assistant').map(sample);
    assert.equal(report.answers.length,3);
    assert.ok(final.messages.some(m=>m.turnId===second.turnId&&m.role==='assistant'&&m.id===restored.responseId&&m.text.includes(nonce)));
    assert.equal(report.answers.filter(a=>a.memberId==='designer').length,1);
    report.originalInstructionRestored=true;
    await command('task.complete',{taskId:done.id,revision:done.revision});
    return;
  }
  assert.ok(action==='interrupt'||action==='wave');
  report.watchStartedAt=Date.now();
  const work=await command('discussion.start',{leaderId:'lead',targets:['skeptic','designer'],
    text:'请主持人先写一份两千字的公共图书馆设计分析，然后再发给两位成员并行讨论选址，不要使用工具。'});
  Object.assign(report,work);persist();
  const fragment=await until(async()=>{
    const s=await snapshot();
    const row=s.messages.find(m=>m.turnId===work.turnId&&m.sourceId===work.messageId&&m.role==='assistant'&&m.memberId==='lead'&&m.status==='running');
    if(!s.canStop)throw Error('missing first fragment');
    if(!row||!hasDesignProse(row.text))return;
    if(action==='wave'){
      if(!report.opening){
        report.opening={...sample(row),at:Date.now()};
        persist();
        return;
      }
      if(row.text.length<=report.opening.chars||sample(row).streamed<=report.opening.streamed)return;
      const before=row.text.slice(0,report.opening.chars);
      assert.equal(sha(before),report.opening.sha256);
      if(!hasDesignGrowth(before,row.text))return;
    }
    return row;
  },'streamed text',75);
  report.first={...sample(fragment),at:Date.now()};
  assert.ok(report.first.at-report.watchStartedAt<=75000,'no substantive text in 75 s');
  report.stopAt=Date.now();
  await command('turn.stop',{turnId:work.turnId});
  const s=await snapshot();
  const partial=s.messages.find(m=>m.id===fragment.id);
  report.partial=sample(partial);
  report.stopped=s.council.tasks.find(t=>t.id===work.taskId);
  persist();
  assert.equal(partial.status,'canceled');
  assert.ok(partial.text.startsWith(fragment.text));
  assert.equal(report.stopped.status,'stopped');
  assert.ok(report.stopped.ownerId);
  assert.equal(s.canStop,false);
  const child=await until(()=>{
    const calls=turnLog(work.turnId).filter(e=>e.deliveryId===fragment.id);
    const pid=calls.find(e=>e.kind==='native.spawn')?.pid;
    const terminate=calls.find(e=>e.kind==='native.terminate'&&e.pid===pid)?.at;
    const exit=calls.find(e=>e.kind==='native.exit'&&e.pid===pid)?.at;
    if(pid&&exit&&terminate)return {pid,terminate,exit};
  },'interrupted process',30);
  report.child=child;
  assert.ok(child.terminate>=report.stopAt&&child.exit>=child.terminate);
  await wait(1800);
  const late=await snapshot();
  assert.deepEqual(late.messages,s.messages);
  assert.deepEqual(late.council.tasks,s.council.tasks);
  assert.equal(late.queue.items.length,0);
  assert.equal(turnLog(work.turnId).filter(e=>e.kind==='session.bound'&&e.deliveryId===fragment.id).length,0);
  report.noReplay=true;
}

try {
  if(['discussion','handoff','compare'].includes(mode))await discussion();
  else await additional(mode);
  report.status='PASS';
} catch(error) {
  report.status='FAIL';
  report.error=String(error.message).slice(0,260);
  console.error(mode,report.error);
  process.exitCode=1;
}finally{
  report.finished=Date.now();
  persist();
  console.log(mode,report.status);
}
