import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { directory,identity,instance,until,verifyHost,evidence,save,sha,read } from './m32-harness.mjs';

const phase=process.argv[3];
assert.ok(['first','reopen'].includes(phase));
const providers=process.argv.slice(4);
if (!providers.length) providers.push('codex','claude-code','agy','dsh','kimi','opencode');
assert.ok(providers.every(p=>/^[a-z-]+$/.test(p)));
const dir=directory('bridges/'+instance);
const catalog=read('reports/m32/packages.json').filter(p=>p.kind==='client');
const operator=identity('bridge-owner');
await verifyHost(operator);
const check=async provider=>{
  const a=identity('bridge-'+provider);
  if (phase==='first') {
    a.state.cookie=operator.state.cookie;
    a.persist();
  }
  const pid=await verifyHost(a);
  const p=await until(async()=>(await a.api('providers')).find(p=>p.id===provider && p.available),'ready '+provider);
  assert.ok(catalog.some(c=>c.id===p.pluginId && p.sha256===c.sha256));
  const memberId='agent-'+p.id;
  const report={provider,carrier:p.carrier,pid,plugin:p.pluginId,package:p.sha256,phase,status:'FAIL'};
  const slug='stamp-'+provider;
  const saveReport=()=>save(join(dir,provider+'-'+phase+'.json'),report);
  try {
    if(phase==='first'){
      await a.project([{id:memberId,name:p.id,provider,carrier:p.carrier,accountId:p.accountId}],'成员授权 '+provider);
      const {catalog}=await a.grants();
      const nonce=randomBytes(6).toString('hex');
      a.state.result=sha(JSON.stringify({content:[{type:'text',text:sha(nonce)}]}));
      const text='Please call the supplied text_fingerprint tool now with this exact argument: '+JSON.stringify({text:nonce})+'. Only answer with its output.';
      const skill=await a.change('publish',{kind:'skill',name:slug,description:'一条仅本成员可见的文本指纹任务',text});
      const tool=await a.change('publish',catalog[0]);
      a.state.tools=[skill,tool].map(({kind,name,sha256})=>({memberId,kind,name,sha256}));
      a.persist();
      for(const item of a.state.tools) {
        await a.change('call',item,403);
        await a.change('grant',item);
      }
    }
    report.expectedFingerprintReceipt=a.state.result;
    const {grants}=await a.grants();
    assert.equal(grants.length,2);
    report.threadId=a.state.threadId;
    const turn=await a.round('Use the two connected clowder MCP tools in order. First call clowder_read_skill with '+JSON.stringify({name:slug})+'. Then call text_fingerprint using the text provided by that tool. Repeat both calls even if made earlier. Do not use built-in skills, files or shell commands. Return only the resulting fingerprint.');
    report.round=evidence(turn);
    const {events,answers}=report.round;
    const used=events.filter(e=>['mcp.list','skill.read','mcp.call'].includes(e.kind));
    const session=events.find(e=>e.kind==='session.bound');
    const saved=phase==='first'?null:read(join(dir,provider+'-first.json'));
    assert.equal(answers[0].status,'completed');
    assert.ok(answers[0].chars>0 && answers[0].memberId===memberId);
    assert.ok(events.some(e=>e.kind==='native.spawn' && e.pid && e.pid!==pid && e.sha256===p.sha256));
    assert.ok(session && session.resumed===!!saved,'wrong native session');
    if(saved) {
      assert.equal(saved.status,'PASS');
      assert.notEqual(pid,saved.pid);
      assert.equal(saved.threadId,report.threadId);
      assert.equal(saved.round.events.find(e=>e.kind==='session.bound').sessionDigest,session.sessionDigest);
    }
    assert.ok(used.some(e=>e.kind==='mcp.list' && e.names.sort().join(',')==='clowder_read_skill,text_fingerprint'),'absent or incorrect tool list');
    assert.ok(used.some(e=>e.kind==='skill.read' && e.name===slug && e.sha256===a.state.tools[0].sha256),'client did not read the exact skill');
    assert.ok(used.some(e=>e.kind==='mcp.call' && e.ok && e.name==='text_fingerprint' && e.resultSha256===a.state.result),'client did not complete tool call');
    assert.ok(used.every(e=>e.pid&&e.pid!==pid&&e.memberId===memberId));
    if(saved) {
      for(const item of a.state.tools) {
        await a.change('revoke',item);
        await a.change('call',item,403);
      }
      assert.equal((await a.grants()).grants.length,0);
      report.revoked=true;
    }
    report.status='PASS';
  } finally {
    saveReport();
    console.log(phase,provider,report.status,report.round?.events.filter(e=>/^(mcp\.|skill\.|acp\.permission|native\.failure)/.test(e.kind)).map(e=>e.kind).join(','));
  }
};
const answers=await Promise.allSettled(providers.map(check));
const failed=answers.flatMap((r,i)=>r.status==='rejected'?[[providers[i],String(r.reason).slice(0,150)]]:[]);
assert.deepEqual(failed,[]);
