import { webPort } from '../src/port.mjs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {check} from './freeze.mjs';
const [instance,portArg,dist='dist',stage='live']=process.argv.slice(2);
assert.match(instance,/^[\w-]+$/);
const port=String(webPort(portArg));
const root=process.env.SPIKE_EVIDENCE;
const read=file=>JSON.parse(readFileSync(file));
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const ui=read(join(root,'m2-browser.json'));
const owner=read(join(process.env.TEMP,'m2-state-'+port+'.json'));
assert.equal(owner.teamId,ui.teamId);
const ticket=owner.cookies.find(c=>c.name==='v2_'+port);
const base='http://127.0.0.1:'+port+'/api/';
async function get(path,foreign=false,body) {
  const response=await fetch(base+path,{headers:{...!foreign&&{cookie:ticket.name+'='+ticket.value},'content-type':'application/json'},
    ...body&&{method:'POST',body:JSON.stringify(body)}});
  if(foreign){assert.equal(response.status,403);return response.status}
  assert.equal(response.status,200);
  return response.json();
}
assert.ok(ui.pass && ui.disconnected && ui.download.offline);
const health=await get('health');
if(stage==='restart')assert.notEqual(ui.hostPid,health.pid);
const team=await get('teams/'+ui.teamId);
const logs=readFileSync('local-data/'+instance+'/receipts.jsonl','utf8').trim().split('\n').map(s=>JSON.parse(s));
const trigger=team.messages.find(m=>m.role==='user'&&m.text==='/PaaS-clowder-ai');
assert.ok(trigger);
const rows=logs.filter(row=>ui.turns.some(t=>t.id===row.turnId));
const proof=ui.providers.map(provider=>{
  const events=rows.filter(r=>r.provider===provider && r.turnId===trigger.turnId);
  const reads=events.filter(e=>e.kind==='skill.read');
  const advertised=events.filter(e=>e.kind==='mcp.list');
  const calls=events.filter(e=>e.kind==='mcp.call');
  const bound=rows.filter(e=>e.kind==='session.bound' && e.provider===provider);
  assert.equal(bound.length,ui.turns.length);
  assert.equal(new Set(bound.map(r=>r.nativeId)).size,1);
  assert.equal(bound.at(-1).resumed,true);
  assert.ok(advertised.some(r=>r.names.includes('paas_easter_egg_sign')&&!r.names.includes('plugin_call')));
  assert.ok(calls.some(r=>r.name==='paas_easter_egg_sign' && r.ok && advertised.some(a=>a.pid===r.pid)));
  assert.ok(reads.some(r=>events.some(p=>p.kind==='skill.published' && p.sha256===r.sha256 &&
    p.name===r.name && digest(readFileSync(p.path))===r.sha256) && advertised.some(a=>a.pid===r.pid)));
  return {provider,nativeId:bound[0].nativeId,readPids:reads.map(r=>r.pid),tools:calls.map(r=>({name:r.name,ok:r.ok}))};
});
assert.ok(rows.some(r=>r.kind==='acp.initialize') && rows.some(r=>r.kind==='acp.open' && r.method==='session/new'));
assert.ok(rows.some(r=>r.kind==='acp.open' && r.method==='session/load') && rows.some(r=>r.kind==='acp.prompt' && r.stopReason==='end_turn'));
const replies=team.messages.filter(m=>m.turnId===ui.turns[1].id&&m.role==='assistant');
assert.equal(replies[1].sourceId,replies[0].id);
const work=team.artifacts.find(w=>w.messageId===replies[1].id&&w.html.includes(ui.relay.code)&&w.html.includes(ui.relay.artifactMarker));
assert.ok(work);
const panel=(await get('panels')).find(p=>p.triggers.includes('/PaaS-clowder-ai'));
const path='panels/'+panel.id+'/';
const body={op:'snapshot',threadId:team.id};
const {result}=await get(path+'api',false,body);
const voucher=result.items.find(i=>i.number===ui.download.number);
assert.ok(voucher?.issued);
assert.equal(ui.download.sha256,digest(readFileSync(join(root,ui.download.filename))));
const foreign=await Promise.all([get('teams/'+team.id,true),get('teams/'+team.id+'/artifacts/'+work.id,true),
  get(path+'panel?threadId='+team.id,true),get(path+'api',true,body),get(path+'credential/'+voucher.id+'?threadId='+team.id,true)]);
const resultFile={stage,host:health.pid,team:team.id,turn:trigger.turnId,work:work.id,voucher,proof,foreign,
  freeze:check(dist,stage+' proof')};
writeFileSync(join(root,stage+'-proof.json'),JSON.stringify(resultFile,null,2));
writeFileSync(join(root,stage+'-events.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
console.log(resultFile);
