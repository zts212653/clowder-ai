import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { checkHost } from '../scripts/m31-freeze.mjs';
import { build,cmd,identity,operator,proof,read } from './m31-harness.mjs';
export const label=readFileSync('reports/m31/current.txt','utf8').trim();
export const packages=read('reports/m31/plugins.json');
export function verify(step) {
  const suite=process.env.SPIKE_REGRESSION;
  if(!suite) return checkHost(build,label,'check',step);
  const name=suite+'-'+step.replace(/[^a-zA-Z0-9_-]+/g,'-');
  execFileSync(process.execPath,['scripts/v2-freeze.mjs','verify',build,process.env.SPIKE_SEAL,name],{windowsHide:true});
}
export const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
export async function installAndVerify(run,report) {
  verify('before-rejection-controls');
  assert.equal((await run.manage()).plugins.length,0);
  report.rejections=[];
  // The third archive is only an F06 control. It must never reach activation.
  for(const original of [...packages,read('packages-local/agent-codex.json')]) {
    for (const [field,value] of Object.entries({id:'other.id',version:'0.0.0-wrong',sha256:'0'.repeat(64)})) {
      const item=await run.manage('install',{file:original.file,expected:{...original,[field]:value}},422);
      assert.match(item.error, /Receipt .* mismatch/);
      report.rejections.push({file:original.file,field,status:422,error:item.error});
    }
  }
  assert.equal((await run.manage()).plugins.length,0);
  assert.equal(report.rejections.length,9);
  verify('after-nine-refusals');
  report.packages=[];
  for (const expected of packages) {
    const item=await run.manage('install',{file:expected.file,expected});
    const source=join(run.data,'plugins/objects',item.sha256,'console/pdl.yaml');
    const pdlSha256=sha(readFileSync(source));
    assert.equal(item.version,expected.version);
    assert.equal(item.sha256,expected.sha256);
    assert.equal(pdlSha256,expected.pdlSha256);
    report.packages.push({...item,pdlSha256});
    verify('installed-'+expected.id);
  }
  const result=await run.manage();
  assert.equal(result.plugins.length,2);
  assert.equal(result.providers.length,0);
  const side=result.panels.filter(p=>p.placement==='beside');
  const center=result.panels.find(p=>p.placement==='center');
  assert.deepEqual(side.map(x=>x.anchor).sort(),['chat.composer.tools','panel.tools']);
  assert.equal(center.anchor,'inbox');
  assert.equal(result.panels.length,3);
  return {side:side[0],center};
}

export async function issue(run,report,cookie) {
  const owner=identity(cookie);
  const other=identity();
  const members=['布偶猫','缅因猫','暹罗猫'].map((name,i)=>({id:'seat-'+i,name,carrier:'mcp',provider:'local-tool',accountId:'operator-'+i}));
  const {threadId}=await owner.command(cmd('project.create',{name:'协作工作台',members}));
  const passkey='/PaaS-clowder-ai';
  const {messageId}=await owner.command(cmd('message.send',{threadId,text:passkey,targets:[]}));
  const log={mode:'three explicitly delegated local MCP seats; no model generation',threadId,messageId,calls:[]};
  report.tools=log;
  const otherThread=(await other.command(cmd('project.create',{name:'协作工作台'}))).threadId;
  await other.api('delegations',{scope:'tools.call',threadId,memberId:members[0].id},403);
  let catId=members[0].id,latest;
  const visited=new Set();
  for (let index=0;index<3;index++) {
    assert.ok(!visited.has(catId));
    visited.add(catId);
    const grant=await owner.api('delegations',{scope:'tools.call',threadId,memberId:catId});
    const inventory=await owner.api('grants?threadId='+threadId);
    assert.equal(inventory.grants.filter(g=>g.memberId===catId).length,0);
    const capabilities=inventory.tools.filter(t=>['paas_easter_egg_start','paas_easter_egg_sign'].includes(t.name));
    assert.equal(capabilities.length,2);
    for(const {name,sha256} of capabilities) await owner.api('grants',{threadId,memberId:catId,kind:'tool',name,sha256,action:'grant'});
    const call=(name,args)=>{
      const {value,pid,discovered}=operator('mcp',grant,{name,arguments:args},messageId);
      log.calls.push({pid,name,discovered,catId,role:value.myRole,status:value.status,pending:value.pendingCount,id:value.id});
      return value;
    };
    const pending=call('paas_easter_egg_start',{passkey});
    assert.ok(pending.myRole);
    latest=call('paas_easter_egg_sign',{voucherId:pending.id,roleKey:pending.myRole,
      blessing:['欢迎一起创造','愿合作顺利','让灵感留下印记'][index]});
    assert.equal(latest.pendingCount,2-index);
    for(const {name,sha256} of capabilities) await owner.api('grants',{threadId,memberId:catId,kind:'tool',name,sha256,action:'revoke'});
    await owner.api('delegations',{revoke:grant.id});
    catId=latest.next?.catId;
  }
  assert.equal(latest.status,'issued');
  assert.equal(latest.seats.length,3);
  assert.ok(latest.fingerprint);
  log.credential=latest;
  proof(join(run.out,'tools.json'),log);
  return {owner,other,threadId,otherThread,latest};
}

export function route(item,threadId,resource=item.path) {
  return 'panels/'+item.id+'/'+resource+'?'+new URLSearchParams({threadId,mount:item.insertId,v:item.sha256});
}
export async function denyAndRead(sessions,panels,report) {
  const {owner,other,threadId,otherThread,latest}=sessions;
  const {side,center}=panels;
  const bad=[];
  const deny=async(caller,path,body,expected=403)=>{
    const result=await caller.api(path,body,expected);
    bad.push({path:path.split('?')[0],op:body?.op??body?.input?.op,expected,observed:expected,error:result.error});
  };
  const api=route(side,threadId,'api');
  const retrieve=route(side,threadId,'credential/'+latest.id);
  for (const path of [route(side,threadId),route(center,threadId),retrieve]) await deny(other,path);
  await deny(other,api,{op:'snapshot',threadId});
  await deny(owner,api,{op:'snapshot',threadId:otherThread});
  await deny(owner,api,{op:'arbitrary',threadId});
  await deny(owner,route(center,threadId,'feedback/panel'),{input:{op:'submit'}});
  await deny(owner,route(center,threadId,'feedback/panel'),{input:{op:'thread-context',threadId:otherThread}});
  await deny(owner,route(side,threadId,'undeclared'),null,404);
  await deny(owner,route(side,threadId).replace(side.sha256,'a'.repeat(64)));
  await deny(owner,route(side,threadId)+'&threadId='+otherThread,null,400);
  await deny(other,route(side,otherThread,'credential/'+latest.id),null,404);
  const {result}=await owner.api(api,{op:'snapshot',threadId});
  for (const k of ['id','number','fingerprint','issuedAt','createdAt'])assert.equal(result.item[k],latest[k]);
  report.readBack={status:200,number:result.item.number,fingerprint:result.item.fingerprint,id:result.item.id,
    issuedAt:result.item.issuedAt,createdAt:result.item.createdAt};
  report.denied=bad;
}
