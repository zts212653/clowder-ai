import { webPort } from '../src/port.mjs';
import {randomBytes} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {readFileSync, writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';

const [instance='dev1',provider='codex',mode='start',portArg]=process.argv.slice(2);
const port=String(webPort(portArg));
assert.match(instance,/^[\w-]+$/);
assert.match(provider,/^[\w-]+$/);
const prefix='http://127.0.0.1:'+port+'/api/';
const evidence=process.env.SPIKE_EVIDENCE??'reports/evidence/'+instance;
mkdirSync(evidence,{recursive:true});
const stateFile=join(process.env.TEMP,instance+'-'+provider+'.local.json');
const state=mode==='start'?{marker:'V2-'+randomBytes(5).toString('hex')}:JSON.parse(readFileSync(stateFile));
async function request(path,body,foreign=false){
  const res=await fetch(prefix+path,{headers:{'content-type':'application/json',...!foreign&&state.cookie&&{cookie:state.cookie}},
    ...body&&{method:'POST',body:JSON.stringify(body)},signal:AbortSignal.timeout(15000)});
  state.cookie??=res.headers.get('set-cookie').split(';')[0];
  if(foreign) {assert.equal(res.status,403);return res.status}
  const result=await res.json();
  assert.equal(res.ok,true,result.error);
  return result;
}
const providers=await request('providers');
console.log(providers);
assert.ok(providers.some(p=>p.id===provider&&p.available));
if(mode==='start'){
  state.teamId=(await request('teams',{name:'本机客户端验证',members:[{id:'alice',name:'阿黎',provider}]})).id;
  writeFileSync(stateFile,JSON.stringify(state));
}
const path='teams/'+state.teamId;
const denied=await Promise.all(['','/send','/stop','/retry'].map(endpoint=>request(path+endpoint,endpoint?{}:undefined,true)));
const text=mode==='start'?'本次会话的专属核验码是 '+state.marker+'。请只回答核验码，记住它，不用工具。':
  mode==='stop'?'请连续输出一个有三千字的故事，详细讲解春夏秋冬，每一季单独一节。':'请只回复本次会话第一条消息中的完整专属核验码，不要访问文件。';
let team=await request(path+'/send',{text,targets:['alice']});
const id=team.turns.at(-1).id;
console.log('sent',state.teamId,id,mode);
const deadline=Date.now()+225000;
if(mode==='stop'){
  await wait(2500);
  const before=await request(path);
  assert.equal(before.turns.at(-1).status,'running');
  await request(path+'/stop',{});
  await wait(2000);
}
do {
  await wait(500);
  team=await request(path);
} while(['queued','running'].includes(team.turns.at(-1).status) && Date.now()<deadline);
const db=new DatabaseSync('local-data/'+instance+'/ledger.sqlite',{readOnly:true});
const {sessionId}=db.prepare('SELECT sessionId FROM native_sessions WHERE threadId=? AND memberId=?').get(team.id,'alice');
db.close();
const turn=team.turns.at(-1);
const answer=team.messages.filter(m=>m.role==='assistant').at(-1);
console.log({id,turn:JSON.stringify(turn),reply:answer?.text.slice(0,150),error:answer?.error,sessionId});
const report={provider,mode,team,sessionId,denied};
writeFileSync(join(evidence,provider+'-'+mode+'.json'),JSON.stringify(report,null,2));
assert.equal(turn.status,mode==='stop'?'canceled':'completed');
assert.ok(sessionId);
if(mode!=='stop')assert.ok(answer.text.includes(state.marker));
if(mode==='start'){
  state.nativeId=sessionId;
  writeFileSync(stateFile,JSON.stringify(state));
}else assert.equal(state.nativeId,sessionId);
