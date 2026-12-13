import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { base, directory, identity, instance, receipts, save, sha, until, verifyHost } from './m32-harness.mjs';

// Same member, provider and account. Only the thread changes. Replay from the
// reader cursor through the public SSE endpoint, including after revocation.
const out=join(directory('sibling/'+instance),'result.json');
const actor=identity('dev'),reader=identity('carrier-guest');
const pid=await verifyHost(actor);
const proof={instance,pid,status:'RUNNING',started:Date.now()};
const saveProof=()=>save(out,proof);
const token=()=>randomBytes(8).toString('hex');
const [markerA,markerB,reason]=[token(),token(),token()];
async function replay(cursor,untilType){
  const abort=new AbortController();
  const res=await fetch(base+'/api/events',{headers:{Cookie:reader.state.cookie,'Last-Event-ID':String(cursor)},
    signal:AbortSignal.any([abort.signal,AbortSignal.timeout(10000)])});
  assert.equal(res.status,200);
  let text='';
  try{
    for await(const chunk of res.body.pipeThrough(new TextDecoderStream())){
      text+=chunk;
      const rows=text.split('\n\n').slice(0,-1).flatMap(line=>{
        const match=/^id: (\d+)\ndata: (.+)$/.exec(line);
        if(!match)return [];
        const body=JSON.parse(match[2]);
        assert.equal(body.id,Number(match[1]));
        return [body];
      });
      if(rows.some(r=>r.type===untilType)){
        assert.ok(rows.every((e,i)=>e.id>(i?rows[i-1].id:cursor)));
        return rows;
      }
    }
    throw Error('Missing reader event');
  }finally{abort.abort();}
}

try{
  const seats=await until(async()=>{
    const p=(await actor.api('providers')).find(p=>p.id==='codex'&&p.carrier==='cli'&&p.available);
    return p?[{id:'seat',name:'白茶',provider:p.id,carrier:p.carrier,accountId:p.accountId}]:null;
  },'primary Codex');
  const a=await actor.project(seats,'双线程 '+token());
  const b=await actor.command('thread.create',{projectId:a.projectId,name:'并行对照'});
  assert.equal(a.teamId,b.teamId);
  assert.notEqual(a.threadId,b.threadId);
  const grantee=(await reader.api('projection')).userId;
  const guest=()=>reader.api('projection?threadId='+a.threadId);
  await actor.command('access.grant',{grantee});
  await reader.api('projection?threadId='+b.threadId,null,403);
  const subject=await actor.command('task.start',{ownerId:'seat',text:'第 '+markerA+' 组。不用工具，撰写 1500 字的水循环讲稿。'});
  const task=async()=>(await actor.snapshot()).council.tasks.find(t=>t.id===subject.taskId);
  const active=await actor.command('task.run',{taskId:subject.taskId,revision:(await task()).revision});
  const next=await actor.command('message.send',{threadId:b.threadId,targets:['seat'],text:'只逐字复述编号 '+markerB+'，不用工具。'});
  Object.assign(proof,{first:{threadId:a.threadId,turnId:active.turnId},second:{threadId:b.threadId,turnId:next.turnId}});
  const events=(work,kind)=>receipts().filter(e=>e.turnId===work.turnId&&e.kind===kind);
  const prompted=await until(()=>{
    const p=[active,next].map(w=>events(w,'native.prompt-sent')[0]);
    return p.every(Boolean)?p:null;
  },'two actual prompt sends',60);
  assert.notEqual(prompted[0].pid,prompted[1].pid);
  proof.prompts=prompted.map(({pid,at,deliveryId,memberId,provider,sha256})=>({pid,at,deliveryId,memberId,provider,sha256}));
  saveProof();
  const current=await guest();
  const running=await Promise.all([a,b].map(s=>actor.snapshot(s.threadId)));
  for(const [i,v] of running.entries()){
    assert.ok(v.messages.some(m=>m.status==='running'&&m.memberId==='seat'&&m.id===prompted[i].deliveryId));
    assert.ok(v.canStop);
  }
  assert.ok(current.thread.messages.some(m=>m.id===prompted[0].deliveryId&&m.status==='running'));
  proof.stopAt=Date.now();
  await actor.command('task.stop',{taskId:subject.taskId,revision:(await task()).revision,text:reason});
  const replayed=await replay(current.cursor,'turn.stopped');
  assert.equal(replayed.filter(r=>r.type==='turn.stopped').length,1);
  assert.ok(replayed.every(r=>r.threadId===a.threadId));
  const view=await guest();
  assert.ok(view.thread.messages.some(m=>m.id===prompted[0].deliveryId&&m.status==='canceled'));
  for(const forbidden of [reason,markerB,b.threadId])assert.ok(!JSON.stringify([view,replayed]).includes(forbidden));
  await actor.command('access.revoke',{grantee});
  const revoked=await replay(view.cursor,'projection.reset');
  assert.ok(revoked.every(v=>v.type==='projection.reset'&&!v.threadId));
  await reader.api('projection?threadId='+a.threadId,null,403);
  proof.reader={before:current.cursor,after:view.cursor,replayed,revoked,maskedOwnerReason:true,otherThreadDenied:403};
  saveProof();
  const healthy=await until(async()=>{
    const m=(await actor.snapshot(b.threadId)).messages.find(m=>m.id===prompted[1].deliveryId);
    return m&&m.status!=='running'?m:null;
  },'sibling response',190);
  assert.equal(healthy.status,'completed');
  assert.ok(healthy.text.includes(markerB)&&!healthy.text.includes(markerA));
  const exit=await until(()=>events(active,'native.exit').find(e=>e.pid===prompted[0].pid),'stopped child');
  const terminate=events(active,'native.terminate').find(e=>e.pid===exit.pid);
  assert.ok(terminate?.at>=proof.stopAt&&exit.at>=terminate.at);
  assert.equal(events(active,'session.bound').length,0);
  assert.equal(events(next,'session.bound').length,1);
  assert.equal(events(next,'native.terminate').length,0);
  for(const work of [active,next])assert.equal(events(work,'native.prompt-sent').length,1);
  const first=await actor.snapshot();
  assert.ok(first.messages.some(m=>m.id===prompted[0].deliveryId&&m.status==='canceled'));
  assert.ok(!first.canStop&&first.sessions.length===0&&!JSON.stringify(first).includes(markerB));
  proof.details={sameSeat:true,healthy:healthy.id,digest:sha(healthy.text),chars:healthy.text.length,
    echo:true,stopPid:exit.pid,terminateAt:terminate.at,exitAt:exit.at,lateBindings:0,unintendedSignals:0};
  proof.status='PASS';
} catch (e) {
  proof.error=String(e.message).slice(0,240);
  proof.status='FAIL';
  console.error(e.stack.split('\n').filter(s=>s.includes('m33-sibling')).slice(0,1),proof.error);
  process.exitCode=1;
} finally {
  proof.ended=Date.now();
  saveProof();
  console.log(instance,'sibling',proof.status);
}
