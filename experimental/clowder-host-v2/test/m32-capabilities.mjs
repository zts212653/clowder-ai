import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync,realpathSync } from 'node:fs';
import { directory,identity,instance,data,until,verifyHost,evidence,save,sha,read } from './m32-harness.mjs';

const [provider='codex',phase='create',tag='tools']=process.argv.slice(3);
assert.match(provider,/^[\w-]+$/);
assert.match(tag,/^[\w-]+$/);
assert.ok(['create','verify','custom'].includes(phase));
const a=identity(tag);
const pid=await verifyHost(a);
const dir=directory('tools/'+instance);
const log={instance,pid,provider,phase,checks:[],turns:[]};
const file=join(dir,provider+'-'+phase+'.json');
const entry=await until(async()=>(await a.api('providers')).find(p=>p.id===provider && p.available),'ready '+provider);
const catalog=read('reports/m32/packages.json').find(p=>p.kind==='client' && p.id===entry.pluginId);
assert.ok(catalog && entry.sha256===catalog.sha256 && entry.version===catalog.version,'not the original catalog build');
const root=join(data,'plugins');
assert.equal(realpathSync(root),root);
log.installRootDigest=sha(root);
log.package={id:entry.pluginId,version:entry.version,sha256:entry.sha256};
assert.equal(sha(readFileSync(join(root,'objects',entry.sha256+'.tgz'))),entry.sha256);
log.checks.push('official-package-bytes');
const memberId='operator-'+provider;
const records=()=>a.grants();
const update=(action,item,status=200)=>a.change(action,{memberId,kind:item.kind,name:item.name,sha256:item.sha256},status);
const project=async()=>{
  const result=await a.project([{id:memberId,name:provider,provider,carrier:entry.carrier,accountId:entry.accountId}],'受控工具验证');
  log.threadId=result.threadId;
};
const ask=async text=>{
  const value=await a.round(text);
  const proof=evidence(value);
  log.turns.push(proof);
  save(file,log);
  const answer=value.rows[0];
  console.log(provider,answer.status,answer.text.length,answer.error??'',value.trace.filter(e=>e.kind==='skill.read'||e.kind==='mcp.call').map(e=>[e.kind,e.name,e.ok]));
  assert.equal(answer.status,'completed',answer.error);
  assert.ok(answer.text.trim());
  assert.equal(answer.memberId,memberId);
  assert.equal(answer.sourceId,value.messageId);
  assert.ok(proof.events.some(e=>e.kind==='native.spawn' && e.pid && e.pid!==pid && e.sha256===entry.sha256));
  assert.equal(proof.events.filter(e=>e.kind==='session.bound').length,1);
  return proof;
};
const readPublished=async proof=>{
  const list=proof.events.find(e=>e.kind==='mcp.list'&&e.names.includes('paas_easter_egg_start'));
  const skill=proof.events.find(e=>e.kind==='skill.read'&&e.name==='paas-easter-egg');
  assert.ok(list?.pid && skill?.pid && list.pid!==pid && skill.pid!==pid,'missing real cross-process read/list');
  assert.deepEqual([...list.names].sort(),['clowder_read_skill',...log.granted.filter(g=>g.kind==='tool').map(g=>g.name)].sort());
  const {skills}=await records();
  assert.equal(skill.sha256,skills.find(s=>s.id===skill.name).contentSha256);
  assert.ok(proof.events.some(e=>e.kind==='skill.published' && e.name===skill.name && e.sha256===skill.sha256));
};
const native=async()=>{
  const proof=await ask('/PaaS-clowder-ai');
  await readPublished(proof);
  for(const name of ['paas_easter_egg_start','paas_easter_egg_sign']){
    const event=proof.events.find(e=>e.kind==='mcp.call'&&e.name===name&&e.ok);
    assert.ok(event?.pid && event.pid!==pid && event.resultSha256,'no successful call: '+name);
  }
  log.checks.push('independent-tool-list','cross-process-skill-read','start','sign');
  return proof.events.find(e=>e.kind==='session.bound');
};
try {
  if(phase==='create'){
    await project();
    const {tools,skills}=await records();
    const contributions=[...tools,...skills].filter(i=>i.pluginId && (i.name.startsWith('paas_easter_egg_')||i.name==='paas-easter-egg'));
    assert.equal(contributions.length,5);
    for(const item of contributions) await update('grant',item);
    log.granted=contributions.map(({kind,name,sha256})=>({kind,name,sha256}));
    const session=await native();
    assert.ok(!session.resumed);
    log.session=session.sessionDigest;
  }
  if(phase==='verify'){
    const prior=read(join(dir,provider+'-create.json'));
    assert.equal(prior.result,'PASS');
    assert.notEqual(prior.pid,pid);
    assert.equal(prior.installRootDigest,log.installRootDigest);
    assert.deepEqual(prior.package,log.package);
    assert.equal(prior.threadId,a.state.threadId);
    log.threadId=a.state.threadId;
    const {tools,skills,grants}=await records();
    assert.equal(grants.length,5);
    log.granted=grants.map(({kind,name,sha256})=>({kind,name,sha256}));
    assert.deepEqual(new Set(log.granted),new Set(prior.granted));
    const resume=await ask('这是重启后能力检查。请先实际调用 clowder_read_skill 读取名为 paas-easter-egg 的文档，再实际调用 paas_easter_egg_list_scenarios 列举方案，仅用一句话回答。不要开始或签名，不运行命令，不访问本机文件。');
    await readPublished(resume);
    const session=resume.events.find(e=>e.kind==='session.bound');
    assert.ok(session.resumed && session.sessionDigest===prior.session);
    assert.ok(resume.events.some(e=>e.kind==='mcp.call' && e.name==='paas_easter_egg_list_scenarios' && e.ok && e.pid && e.pid!==pid && e.resultSha256));
    log.checks.push('restart-native-session','rehydrated-skill','rehydrated-tool');
    for(const item of [...tools,...skills].filter(i=>grants.some(g=>g.name===i.name))) await update('revoke',item);
    assert.equal((await records()).grants.length,0);
    const denied=await ask('只检查本轮工具清单，不使用任何命令或文件。若不能调用 paas_easter_egg_list_scenarios，请仅回答 UNAVAILABLE。');
    const continued=denied.events.find(e=>e.kind==='session.bound');
    assert.ok(continued.resumed && continued.sessionDigest===prior.session);
    assert.ok(!denied.events.some(e=>['mcp.call','mcp.list','skill.read','skill.published','agent.tool.start'].includes(e.kind)));
    log.checks.push('revoked-no-bridge');
  }
  if(phase==='custom'){
    await project();
    const {catalog}=await records();
    assert.equal(catalog.length,2);
    const slug='project-stamp';
    const publish=async text=>a.change('publish',{name:slug,kind:'skill',description:'项目文本指纹核验',text});
    await a.change('publish',{name:'paas-easter-egg',kind:'skill',text:'same name'},409);
    const skill={...await publish('请调用 text_fingerprint，参数 text 为 clowder-sample，然后只回答指纹。'),memberId};
    const first={...await a.change('publish',catalog[0]),memberId};
    for(const item of [skill,first]){
      await update('call',item,403);
      await update('grant',item);
      await update('grant',{...item,sha256:'0'.repeat(64)},403);
    }
    assert.match((await update('call',skill)).result,/text_fingerprint/);
    const tool=await a.change('call',{...first,args:{text:'clowder-sample'}});
    assert.equal(tool.result.content[0].text,sha('clowder-sample'));
    const real=await ask('/project-stamp 请按技能执行，使用本轮提供的指纹工具，不运行命令。');
    assert.ok(real.events.some(e=>e.kind==='skill.read'&&e.name===slug&&e.sha256===skill.sha256));
    assert.ok(real.events.some(e=>e.kind==='mcp.call'&&e.name===first.name&&e.ok));
    for(const item of [first,skill]){
      await update('revoke',item);
      await update('call',item,403);
      await update('grant',item);
    }
    const v2=await a.change('publish',catalog[1]);
    const s2=await publish('新版文档，仅返回版本二。');
    assert.equal((await records()).grants.length,0);
    await update('grant',first,403);
    await update('grant',skill,403);
    for(const item of [s2,v2]) await update('grant',item);
    assert.match((await update('call',s2)).result,/版本二/);
    const called=await a.change('call',{...v2,memberId,args:{text:'clowder-sample'}});
    assert.equal(called.result.content[0].text,'sha256:'+sha('clowder-sample'));
    for(const item of [s2,v2]) await update('revoke',item);
    log.upgrade={skill:[skill.sha256,s2.sha256],tool:[first.sha256,v2.sha256]};
    log.checks.push('collision-denied','grant-required','digest-mismatch','process-read','external-mcp','revoke','upgrade','old-grant-denied');
  }
  assert.ok(log.checks.length>1);
  log.result='PASS';
} finally {save(file,log);}
