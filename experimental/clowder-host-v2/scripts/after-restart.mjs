import { webPort } from '../src/port.mjs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';

const [instance,portArg]=process.argv.slice(2);
assert.match(instance,/^[\w-]+$/);
const port=String(webPort(portArg));
const root=process.env.SPIKE_EVIDENCE;
const read=name=>JSON.parse(readFileSync(join(root,name+'.json')));
const ui=read('m2-browser');
const before=read('live-proof');
const after=read('restart-proof');
assert.notEqual(before.host,after.host);
assert.deepEqual(before.proof,after.proof);
assert.equal(before.team,after.team);
assert.deepEqual(before.voucher,after.voucher);
const state=JSON.parse(readFileSync(join(process.env.TEMP,'m2-state-'+port+'.json')));
assert.equal(state.teamId,after.team);
const ticket=state.cookies.find(c=>c.name==='v2_'+port);
async function request(path,body) {
  const response=await fetch('http://127.0.0.1:'+port+'/api/'+path,{
    headers:{cookie:ticket.name+'='+ticket.value,'content-type':'application/json'},
    ...body&&{method:'POST',body:JSON.stringify(body)}});
  assert.equal(response.status,200);
  return response.headers.get('content-type').includes('application/json')?response.json():Buffer.from(await response.arrayBuffer());
}
assert.equal((await request('health')).pid,after.host);
const panel=(await request('panels')).find(p=>p.triggers.includes('/PaaS-clowder-ai'));
const document=await request('panels/'+panel.id+'/credential/'+after.voucher.id+'?threadId='+after.team);
const sha256=createHash('sha256').update(document).digest('hex');
assert.equal(sha256,ui.download.sha256);
const path='teams/'+after.team;
const text='请回忆本会话第一条消息让你原样回复的校验短语，只回复那条完整短语，不使用工具。';
const turn=(await request(path+'/send',{text,targets:ui.turns[0].targets})).turns.at(-1);
let team;
const deadline=Date.now()+225000;
do {
  await wait(600);
  team=await request(path);
} while(['queued','running'].includes(team.turns.at(-1).status) && Date.now()<deadline);
const responses=team.messages.filter(m=>m.turnId===turn.id && m.role==='assistant');
const events=readFileSync('local-data/'+instance+'/receipts.jsonl','utf8').trim().split('\n')
  .map(line=>JSON.parse(line)).filter(e=>e.turnId===turn.id);
const result={oldPid:before.host,newPid:after.host,sha256,turn:turn.id,text,responses,events};
writeFileSync(join(root,'recalled-pair.json'),JSON.stringify(result,null,2)+'\n');
assert.equal(team.turns.at(-1).status,'completed');
assert.equal(responses.length,2);
assert.ok(responses.every(m=>m.text.includes('GROUP-'+ui.marker)));
assert.ok(after.proof.every(p=>events.some(e=>e.provider===p.provider && e.kind==='session.bound'
  && e.nativeId===p.nativeId && e.resumed)));
assert.ok(events.some(e=>e.kind==='acp.open' && e.method==='session/load'));
console.log('Recalled',responses.map(m=>m.text),'using the same native sessions. Credential SHA-256',sha256);
