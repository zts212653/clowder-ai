import { webPort } from '../src/port.mjs';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {appendFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {check} from './freeze.mjs';
import {setTimeout as wait} from 'node:timers/promises';

const [instance,portArg,dist='dist',stage='install']=process.argv.slice(2);
const port=String(webPort(portArg));
assert.ok(['install','retire','verify'].includes(stage));
const acp=process.env.SPIKE_ACP??'kimi';
const root=process.env.SPIKE_EVIDENCE??'reports/evidence/frozen';
const receipt=name=>JSON.parse(readFileSync('packages-local/'+name+'.json'));
function manage(action,arg){
  const row=JSON.parse(execFileSync(process.execPath,['scripts/admin.mjs',action,arg,instance,port],{encoding:'utf8',windowsHide:true}));
  const step=action+' '+arg;
  if(action!=='list'){
    if(action==='install')assert.equal(row.sha256,receipt(arg).sha256);
    assert.equal(row.state,action==='disable'?'disabled':'running');
    const freeze=check(dist,step);
    appendFileSync(join(root,'lifecycle.jsonl'),JSON.stringify({step,freeze,row})+'\n');
  }
  return row;
}
const list=()=>manage('list','all');
const provider=id=>list().providers.some(p=>p.id===id&&p.available);
const codex=receipt('agent-codex').id;
const extension=receipt('paas-easter-egg').id;
check(dist,stage+' before');
if(stage==='install'){
  assert.equal(list().plugins.length,0);
  execFileSync(process.execPath,['scripts/allow-tools.mjs',instance],{windowsHide:true,stdio:'inherit'});
  check(dist,'isolated account prepared');
  const before=manage('install','agent-codex-previous');
  assert.ok(provider('codex'));
  const after=manage('install','agent-codex');
  assert.ok(provider('codex'));
  assert.notEqual(before.version,after.version);
  manage('disable',codex);
  assert.equal(provider('codex'),false);
  assert.equal(manage('rollback',codex).sha256,before.sha256);
  assert.ok(provider('codex'));
  manage('install','agent-codex');
  manage('install','agent-codex-compat');
  assert.ok(provider('codex'));
  manage('install','agent-'+acp);
  manage('install','paas-easter-egg');
}
if(stage==='retire'){
  manage('disable',extension);
  const down=list();
  assert.deepEqual([down.tools,down.skills,down.panels],[[],[],[]]);
  assert.ok(provider('codex')&&provider(acp));
  manage('enable',extension);
}
let state=list();
const deadline=Date.now()+25000;
while(state.providers.some(p=>p.probing) && Date.now()<deadline){
  await wait(300);
  state=list();
}
appendFileSync(join(root,'inventory.jsonl'),JSON.stringify({stage,state})+'\n');
console.log(state.providers);
assert.ok(state.providers.some(p=>p.id===acp && p.carrier==='acp' && p.available));
const permissions=JSON.parse(readFileSync(join(process.env.TEMP,'clients-'+instance,'.codex','local-mcp-tools.json')));
assert.deepEqual(permissions,['clowder_read_skill',...state.tools.map(tool=>tool.name)].sort());
assert.equal(state.tools.length,4);
assert.equal(state.skills.length,1);
assert.equal(state.panels.length,1);
assert.ok(provider('codex'));
check(dist,stage+' after');
