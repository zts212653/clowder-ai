import { webPort as configuredPort } from '../src/port.mjs';
import assert from 'node:assert/strict';
import { evidenceRoot } from './evidence-root.mjs';
import { createHash,randomUUID } from 'node:crypto';
import { join,resolve } from 'node:path';
import { existsSync,mkdirSync,readFileSync,writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

export const sha=data=>createHash('sha256').update(data).digest('hex');
export const read=file=>JSON.parse(readFileSync(file,'utf8'));
export const save=(file,obj)=>writeFileSync(file,JSON.stringify(obj,null,2)+'\n');
export const base='http://127.0.0.1:'+configuredPort();
export const instance=process.argv[2];
assert.match(instance,/^m3[23]-[\w-]+$/);
export const data=resolve('local-data',instance);
export const receipts=()=>readFileSync(join(data,'receipts.jsonl'),'utf8').trim().split(/\r?\n/).map(line=>JSON.parse(line));
export const directory=name=>{
  const folder=resolve(evidenceRoot,name);
  mkdirSync(folder,{recursive:true});
  return folder;
};
export async function until(operation,reason='condition',seconds=90) {
  const expires=Date.now()+seconds*1000;
  do {
    const value=await operation();
    if(value) return value;
    await wait(300);
  }while(Date.now()<expires);
  throw Error('Timed out: '+reason);
}
export function identity(tag) {
  const file=join(process.env.TEMP,instance+'-'+tag+'.json');
  const state=existsSync(file)?read(file):{};
  const persist=()=>save(file,state);
  async function api(name,payload,status=200) {
    const response=await fetch(base+'/api/'+name,{method:payload?'POST':'GET',signal:AbortSignal.timeout(90000),
      headers:{'content-type':'application/json',...(state.cookie?{Cookie:state.cookie}:{})},
      body:payload?JSON.stringify(payload):undefined});
    const cookie=response.headers.get('set-cookie');
    if(cookie){state.cookie=cookie.split(';')[0];persist();}
    const result=await response.json();
    assert.equal(response.status,status,name+' '+response.status+' '+(result.error??''));
    return result;
  }
  const command=(type,input={},status)=>api('commands',{requestId:randomUUID(),type,threadId:state.threadId,...input},status);
  const snapshot=async(threadId=state.threadId)=>(await api('projection?threadId='+encodeURIComponent(threadId))).thread;
  async function project(members,name='隔离验收') {
    const result=await command('project.create',{threadId:undefined,name,threadName:'会话一',members});
    Object.assign(state,{projectId:result.projectId,threadId:result.threadId,teamId:result.teamId});
    persist();
    return result;
  }
  const grants=()=>api('grants?threadId='+state.threadId);
  const change=(action,item,status)=>api('grants',{action,threadId:state.threadId,...item},status);
  async function round(input,n=1) {
    const start=Date.now();
    const {turnId,messageId}=await command('message.send',typeof input==='string'?{text:input}:input);
    const rows=await until(async()=>{
      const thread=await snapshot();
      const messages=thread.messages.filter(m=>m.role==='assistant'&&m.turnId===turnId);
      if(messages.length===n && messages.every(m=>!['queued','running','pending'].includes(m.status)))return messages;
    },'turn '+turnId,200);
    const trace=receipts().filter(r=>r.turnId===turnId);
    return {turnId,messageId,elapsed:Date.now()-start,rows,trace};
  }
  return {state,persist,api,command,snapshot,project,grants,change,round};
}
export async function verifyHost(actor) {
  const h=await actor.api('health');
  assert.equal(h.pid,receipts().findLast(r=>r.kind==='listening').pid);
  assert.equal(h.journalMode,'wal');
  assert.equal(h.integrity,'ok');
  await actor.api('projection');
  return h.pid;
}
export function evidence({turnId,messageId,elapsed,rows,trace}) {
  const events=trace.map(({kind,pid,provider,name,names,sha256,memberId,ok,resumed,nativeId,method,
    resultSha256,model,result,at,code,owner,role})=>({kind,pid,provider,name,names,sha256,memberId,ok,
      resumed,sessionDigest:nativeId?sha(nativeId):undefined,method,resultSha256,model,
      source:kind==='agent.model'?result:undefined,at,code,owner,role}));
  return {turnId,messageId,elapsed,events,answers:rows.map(({id,memberId,status,text,error,model,modelSource,usage})=>
    ({id,memberId,status,chars:text.length,textDigest:sha(text),error,model,modelSource,usage}))};
}
