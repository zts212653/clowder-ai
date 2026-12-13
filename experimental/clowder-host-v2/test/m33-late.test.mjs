import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setImmediate } from 'node:timers/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createKernel } from '../src/kernel/index.mjs';

// A deterministic producer, not an AI client. Stdout crosses the process boundary
// after terminal state is visible. A Promise resolved by the test alone is insufficient.
const childCode=`
const lines=require('node:readline').createInterface({input:process.stdin});
lines.on('line',value=>{
  if(value==='start')return console.log(JSON.stringify({pid:process.pid,chunk:'partial'}));
  console.log(JSON.stringify({pid:process.pid,answer:value,at:Date.now()}));
  lines.close();
});
`;
for(const terminal of ['canceled','timed_out']) {
  test('C19 C20 C21 F03 actual late child output after '+terminal+' cannot dispatch a sibling, bind or change history',
    {timeout:16000},async t=>{
    const cwd=mkdtempSync(join(process.env.TEMP,'arrivals-'));
    const dbPath=join(cwd,'ledger.sqlite');
    const children=Array.from({length:2},()=>{
      const proc=spawn(process.execPath,['-e',childCode],{cwd,stdio:['pipe','pipe','ignore'],windowsHide:true});
      const closed=once(proc,'close');
      const output=createInterface({input:proc.stdout})[Symbol.asyncIterator]();
      const next=async()=>JSON.parse((await output.next()).value);
      return {proc,closed,next};
    });
    t.after(()=>children.forEach(({proc})=>{if(proc.exitCode==null)proc.kill();}));
    const calls=[];
    const held=Promise.withResolvers();
    const sent=Promise.withResolvers();
    let after;
    async function invoke(args) {
      const index=calls.push(args)-1;
      if(index>=children.length)return {text:'unexpected'};
      const {proc,next}=children[index];
      proc.stdin.write('start\n');
      const {pid,chunk}=await next();
      assert.equal(pid,proc.pid);
      args.onDelta(chunk);
      if(!index)held.resolve();
      const {answer,at}=await next();
      args.onDelta(answer);
      if(index===0){
        after={pid,at,aborted:args.signal.aborted};
        args.onEvent({type:'tool.start',name:'late-action'});
        sent.resolve();
      }
      return {text:answer,sessionId:'id-'+pid,artifacts:[{title:answer,html:'<p>'+answer+'</p>'}]};
    }
    const open=()=>createKernel({dbPath,timeoutMs:terminal==='timed_out'?1250:8000,invoke});
    let kernel=open();
    t.after(()=>kernel.close());
    const owner='customer';
    const command=(type,data)=>kernel.command(owner,{requestId:randomUUID(),type,...data});
    const first=command('project.create',{name:'parallel',members:['a','b','c'].map(id=>
      ({id,name:id,provider:'test',accountId:'local',carrier:'cli'}))});
    const second=command('thread.create',{projectId:first.projectId,name:'independent'});
    const topic=command('discussion.start',{threadId:first.threadId,leaderId:'a',targets:['b','c'],text:'test'});
    const sibling=command('message.send',{threadId:second.threadId,text:'continue',targets:['a']});
    await held.promise;
    const view=({threadId})=>kernel.snapshot(owner,threadId);
    assert.equal(view(first).messages.at(-1).text,'partial');
    assert.equal(view(second).turns[0].status,'running');
    if(terminal==='canceled')command('turn.stop',{threadId:first.threadId,turnId:topic.turnId});
    children[1].proc.stdin.end('healthy\n');
    await t.waitFor(()=>assert.equal(view(second).messages.at(-1).status,'completed'));
    await t.waitFor(()=>assert.equal(view(first).messages.at(-1).status,terminal),{timeout:4000});
    const before=view(first);
    const ended=before.progress[0].attempts.at(-1).ended;
    assert.ok(before.council.tasks[0].ownerId);
    assert.equal(before.council.tasks[0].status,terminal==='canceled'?'stopped':'blocked');
    const cursor=kernel.projection(owner).cursor;
    children[0].proc.stdin.end('LATE\n');
    await sent.promise;
    for(const c of children)assert.equal((await c.closed)[0],0);
    await setImmediate();
    kernel.tick();
    assert.ok(after.aborted && after.at>=ended);
    assert.equal(kernel.projection(owner).cursor,cursor);
    assert.deepEqual(view(first),before);
    assert.equal(view(first).sessions.length,0);
    assert.equal(view(first).artifacts.length,0);
    assert.equal(view(second).artifacts.length,1);
    assert.equal(view(second).messages.at(-1).sourceId,sibling.messageId);
    kernel.close();kernel=open();
    await setImmediate();
    kernel.tick();
    assert.deepEqual(view(first),before);
    assert.equal(calls.length,2);
    assert.deepEqual(calls.map(c=>c.threadId),[first.threadId,second.threadId]);
    t.diagnostic('arrival '+JSON.stringify({terminal,ended,after,owner:before.council.tasks[0].ownerType,
      otherPid:children[1].proc.pid,revisionUnchanged:true,lateEffects:0,attempts:calls.length}));
  });
}
