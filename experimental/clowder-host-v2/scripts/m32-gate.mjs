import { readdirSync,readFileSync,writeFileSync,existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';

const [version,mode='check',phase='m32']=process.argv.slice(2);
assert.ok(['m32','m33'].includes(phase));
assert.match(version,/^[a-z0-9_-]+$/);
const dir=join('reports',phase,version);
const read=path=>JSON.parse(readFileSync(path));
const sha=value=>createHash('sha256').update(value).digest('hex');
const md={};
function record(name) {
  const file=join(dir,name);
  const bytes=readFileSync(file);
  md[name]=sha(bytes);
  return JSON.parse(bytes);
}
const host=record('host-freeze-manifest.json');
const metrics=read(join('reports',phase,'metrics.json'));
const catalog=read('reports/m32/packages.json');
const baseline=read('reports/m32/baseline.json');
const results=readdirSync(join(dir,'runs')).filter(n=>n.endsWith('.json')).map(n=>record('runs/'+n));
const suites='workspace workflow six normal setup member panels server alternate context grants1 grants2 timeout slow landing delay partial bridges'.split(' ');
const runs=Object.fromEntries(suites.map(key=>[key,results.filter(r=>r.suite===key)
  .sort((a,b)=>b.finished.localeCompare(a.finished))[0]]));
const incomplete=suites.filter(name=>runs[name]?.status!=='PASS');
const progress={settled:results.length,passed:suites.length-incomplete.length,incomplete};
if(incomplete.length) {
  console.log('HOLD',progress);
  process.exitCode=2;
} else verify();

function verify() {
  for (const s of Object.values(runs)) {
    assert.equal(s.digest,host.sha256);
    assert.equal(s.released,true);
    assert.equal(s.initialDataFiles+s.initialProfileFiles,0);
    assert.equal(s.abi,host.runtime.modules);
    assert.equal(s.wal,true);
    assert.ok(s.pids.length>0 && s.tests.length>0);
    for(const phase of s.pids.length===2?['before','mid','after']:['before','after']){
      const hash=record('digest/'+s.instance+'-'+phase+'.json');
      assert.ok(hash.status==='PASS' && hash.before===host.sha256 && hash.after===host.sha256 && !hash.changed.length);
    }
  }
  const name=key=>runs[key].instance;
  const checks={};
  const pass=(ids,proof,measured={})=>{
    for(const id of ids.split(' ')){
      assert.ok(proof.length && proof.every(file=>md[file]),'Unverified path for '+id);
      checks[id]={status:'PASS',proof,measured};
    }
  };
  const entries=files=>files.map(f=>{const r=record(f);assert.equal(r.status??r.result,'PASS',f);return r});
  const six=['fresh','restart'].map(s=>'six/'+name('six')+'/'+s+'.json');
  const [fresh,restart]=entries(six);
  assert.deepEqual(runs.six.pids,[fresh.pid,restart.pid]);
  assert.notEqual(fresh.pid,restart.pid);
  assert.equal(fresh.level50+restart.level50,0);
  for(const pid of runs.six.pids){
    const streams=runs.six.console.filter(x=>x.pid===pid);
    assert.deepEqual(streams.map(x=>x.stream).sort(),['err','out']);
    assert.ok(streams.every(s=>s.level50===0 && s.sha256.length===64));
  }
  assert.ok(Object.values(fresh.before).length>=5 && Object.values(fresh.before).every(n=>n===0));
  assert.ok(fresh.cleaned && restart.cleaned && fresh.reloaded.length===7);
  assert.equal(fresh.checks.canceled,6);
  assert.equal(restart.checks.resumedAfterRestart,6);
  assert.equal(new Set(fresh.runningPids.map(x=>x.memberId)).size,6);
  const providers=['codex','claude-code','agy','dsh','kimi','opencode'];
  const sorted=[...providers].sort();
  assert.deepEqual(fresh.members.map(m=>m.id).sort(),sorted);
  const db=new DatabaseSync(join('local-data',name('six'),'ledger.sqlite'),{readOnly:true});
  db.exec('PRAGMA query_only=ON');
  const q=db.prepare('SELECT id,role,memberId,sourceId,status,text FROM messages WHERE turnId=? AND threadId=?');
  const journal=readFileSync(join('local-data',name('six'),'receipts.jsonl'),'utf8').trim().split(/\r?\n/).map(JSON.parse);
  const expected=fresh.turns[0].bindings;
  const [first,second,stop]=fresh.turns;
  assert.ok(fresh.runningPids.some(p=>p.publicChars>0));
  for(const p of fresh.runningPids) {
    const rows=journal.filter(e=>e.memberId===p.memberId&&e.turnId===stop.turnId);
    const proc=rows.filter(e=>e.pid===p.pid);
    const spawn=proc.find(e=>e.kind==='native.spawn');
    assert.ok(spawn && !/open-|check|probe/.test(spawn.role));
    assert.ok(rows.some(e=>e.kind===p.dispatch && e.pid===p.pid && e.at===p.dispatchAt && e.at>=spawn.at));
    assert.equal(p.dispatch,spawn.role==='acp'?'acp.prompt-sent':'native.prompt-sent');
    for (const kind of ['native.spawn',p.dispatch,'native.terminate','native.exit']) assert.equal(proc.filter(e=>e.kind===kind).length,1,kind);
    assert.equal(proc.find(e=>e.kind==='native.terminate')?.at,p.terminateAt);
    assert.equal(proc.find(e=>e.kind==='native.exit')?.at,p.exitAt);
    assert.ok(p.dispatchAt<=fresh.stopClickAt && p.terminateAt>=fresh.stopClickAt && p.exitAt>=p.terminateAt);
  }
  assert.equal(q.all(first.turnId,fresh.threadId).find(m=>m.role==='user').text,'@all hi');
  assert.ok(!journal.some(e=>Number(e.level)===50));
  for (const [i,t] of [first,second,stop,restart.turns[0]].entries()) {
    const rows=q.all(t.turnId,fresh.threadId);
    const users=rows.filter(m=>m.role==='user');
    assert.equal(users.length,1);
    assert.equal(t.messageId,users[0].id);
    assert.deepEqual(t.answers.map(m=>m.memberId).sort(),sorted);
    assert.deepEqual(t.bindings,expected);
    for(const a of t.answers) {
      const actual=rows.find(m=>m.memberId===a.memberId);
      assert.ok(actual && actual.sourceId===t.messageId && actual.id===a.id);
      assert.equal(sha(actual.text),a.textDigest);
      const log=journal.filter(e=>e.turnId===t.turnId && e.memberId===a.memberId);
      assert.ok(log.some(e=>e.kind==='native.spawn' && e.pid));
      if (i===2) {
        assert.equal(actual.status,'canceled');
        assert.ok(!log.some(e=>e.kind==='session.bound'));
        continue;
      }
      assert.ok(actual.status==='completed' && actual.text.trim() && !/^\s*Error:/im.test(actual.text));
      assert.ok(!/DSML|<\/?(?:AskUserQuestion|ExitPlanMode|council)\b|## Plan Workflow|You have been invoked in|Primary working directory:|(?:计划|规划)模式|plan mode|工作区(?:位于|路径|目录|[:：])|\[redacted-path\]/iu.test(actual.text),'Client control text in public round '+i+' '+a.memberId);
      if(phase==='m33'){
        const ctx=log.find(e=>e.kind==='agent.context'&&e.deliveryId===actual.id);
        assert.equal(ctx.sources.filter(s=>s.kind==='group-delivery'&&s.digest.length===64).length,1);
        if(ctx.appendSha256){
          assert.equal(log.filter(e=>e.kind==='native.prepared').length,1);
          assert.equal(log.filter(e=>e.kind==='native.prompt-sent').length,1);
          const prepared=log.find(e=>e.kind==='native.prepared');
          const sent=log.find(e=>e.kind==='native.prompt-sent');
          assert.ok(ctx.at<=prepared.at&&prepared.at<=sent.at&&log.some(e=>e.kind==='native.spawn'&&e.pid===sent.pid));
        }
      }
      const model=log.findLast(e=>e.kind==='agent.model');
      assert.equal(a.modelSource,model?.result);
      assert.ok(['served','session'].includes(a.modelSource) && a.model===model.model);
      assert.ok(a.model && a.chars>0);
      const sessions=log.filter(e=>e.kind==='session.bound');
      assert.equal(sessions.length,1);
      assert.equal(sessions[0].resumed,i>0);
      assert.equal(sha(sessions[0].nativeId),expected[a.memberId]);
      const pkg=fresh.profiles.find(p=>p.id===a.memberId);
      assert.ok(pkg.status==='ready' && sessions[0].sha256===pkg.sha256 && catalog.some(c=>c.kind==='client'&&c.sha256===pkg.sha256));
    }
  }
  db.close();
  const repair=['landing','delay','partial'].map(k=>'onboarding/'+name(k)+'/verdict.json');
  const [landing,delay,partial]=entries(repair);
  for (const entry of [landing,delay,partial]) {
    assert.ok(entry.profileIsolated && entry.scratchCleaned && !entry.browserErrors.length && entry.screens.length>=3);
    assert.ok(entry.steps.fresh.emptyTeams && entry.steps.fresh.emptyProjects);
    assert.ok(Object.values(entry.steps).every(x=>x.status==='PASS'));
  }
  assert.ok(landing.steps.continue.restored && !landing.steps.options.ids.length);
  assert.ok(delay.steps.continue.restored && delay.steps.repair.fixes.length===6);
  assert.ok(delay.steps.options.checks.every(c=>c.ui.timeoutMessage && c.ui.disabled && c.selected.timeout));
  assert.deepEqual(partial.steps.options.ready.sort(),sorted);
  assert.ok(partial.steps.pending.stillProbing && partial.steps.pending.accounts.some(x=>x.disabled) &&
    partial.steps.pending.accounts.some(x=>x.selected && !x.disabled));
  pass('J1-03',[...six,...repair]);
  pass('J1 J1-01 J1-02 M1',[...six,...repair],{initial:'@all hi',first:6,second:6,canceled:6,resumedAcrossHost:6,level50:0});
  const carrierFiles=['server','alternate'].map(k=>'carriers/'+name(k)+'/'+k+'.json');
  const [server,alternate]=entries(carrierFiles);
  assert.deepEqual(server.cases[0].rounds.map(x=>x.rpc[0].effort),['low','medium','low']);
  assert.equal(alternate.cases.length,2);
  for(const c of [...server.cases,...alternate.cases]){
    assert.ok(c.rounds.length>=2 && c.rounds.every(r=>r.status==='completed' && r.markerEchoed && r.projectedSource===r.modelEvidence));
  }
  const bridgeFiles=providers.flatMap(provider=>['first','reopen'].map(phase=>
    'bridges/'+name('bridges')+'/'+provider+'-'+phase+'.json'));
  const authenticated=entries(bridgeFiles);
  const bridgeDb=new DatabaseSync(join('local-data',name('bridges'),'ledger.sqlite'),{readOnly:true});
  bridgeDb.exec('PRAGMA query_only=ON');
  const reply=bridgeDb.prepare("SELECT text FROM messages WHERE id=? AND turnId=? AND threadId=? AND memberId=? AND role='assistant' AND status='completed'");
  providers.forEach((provider,i)=>{
    const [opened,reopened]=authenticated.slice(2*i,2*i+2);
    assert.ok(reopened.revoked && opened.pid!==reopened.pid);
    assert.equal(opened.threadId,reopened.threadId);
    assert.equal(opened.package,reopened.package);
    for (const r of [opened,reopened]) {
      assert.equal(r.provider,provider);
      const answer=r.round.answers[0];
      const row=reply.get(answer.id,r.round.turnId,r.threadId,answer.memberId);
      assert.equal(sha(row.text),answer.textDigest);
      const tokens=row.text.match(/[a-fA-F0-9]{64}/g)??[];
      assert.ok(tokens.some(token=>sha(JSON.stringify({content:[{type:'text',text:token.toLowerCase()}]}))===r.expectedFingerprintReceipt),
        provider+' missing tool fingerprint in assistant response');
      assert.ok(r.round.events.some(e=>e.kind==='skill.read' && e.name==='stamp-'+provider && e.pid && e.pid!==r.pid));
      assert.ok(r.round.events.some(e=>e.kind==='mcp.call' && e.name==='text_fingerprint' && e.ok &&
        e.pid!==r.pid && e.resultSha256 && e.resultSha256===r.expectedFingerprintReceipt));
    }
    const m=fresh.profiles.find(p=>p.id===provider);
    pass('B0'+(i+1),[...six,...bridgeFiles.slice(2*i,2*i+2),...(i===0?[carrierFiles[0]]:i>=4?[carrierFiles[1]]:[])],
      {provider,carrier:m.carrier,plugin:m.pluginId,version:m.version,sha256:m.sha256,scope:'Current stage, authorized primary client, including real Skill and read-only MCP after restart',
        modelEvents:[first,second,restart.turns[0]].map(t=>t.events.findLast(e=>e.kind==='agent.model'&&e.provider===provider)?.source)});
  });
  bridgeDb.close();
  const j3=['j3/normal/report.json','j3/setup/report.json'];
  const steps=entries(j3).flatMap(r=>{
    assert.ok(r.profileRemoved && r.isolatedProfile && !r.errors.length);
    return Object.entries(r.checks).filter(([,v])=>v.status==='PASS').map(([id])=>id);
  }).sort();
  assert.deepEqual(steps,baseline.journeys.filter(r=>r[0].startsWith('J3-')).map(r=>r[0]).sort());
  assert.equal(steps.length,12);
  pass('J3',j3,{steps});
  const ui=['ui/member/verdict.json','ui/empty/verdict.json'];
  const [member,empty]=entries(ui);
  const fb=member.checks['feedback-member'];
  assert.ok(fb.status==='PASS' && fb.observed==='real-client' && fb.options.length && fb.options.every(o=>!o.label.includes('undefined')));
  for(const key of ['B10-compose','B10-user-isolation','B10-reenable','B10-delete','C17-management',
    'same-name-projects','notes-workbench','english-workbench','feedback-focus','english-feedback']){
    assert.equal(empty.checks[key].status,'PASS',key);
  }
  assert.equal(empty.checks['empty-start'].mounted.length,4);
  pass('B10',ui,{declarations:4,feedbackMembers:fb.options.length});
  const workspace='workspace.json';
  const workflow='workflow/'+name('workflow')+'/verdict.json';
  const [work,flow]=entries([workspace,workflow]);
  const stepsUI=flow.steps;
  for(const [key,step] of Object.entries(stepsUI))assert.equal(step.result,'PASS',key);
  for(const key of ['C10','C11','C12','C13','C14','C16-storage','F04'])assert.equal(work.checks[key].status,'PASS',key);
  for(const key of ['C10-profile','C10-lifecycle','C11-second-thread','C11-primary-thread','C12-pinned',
    'C12-unread-archive','C12-proposals','C13-draft','C13-real','C14-stream','C15-ui-grant','C17-dependencies'])assert.ok(stepsUI[key],key);
  const states=stepsUI['C17-dependencies'].sequence;
  assert.deepEqual(states.slice(0,4).map(e=>e.state),['waiting','running','failed','running']);
  assert.equal(states[2].sha256,states[3].sha256);
  assert.equal(stepsUI['C14-stream'].sameElement,true);
  assert.ok(stepsUI['C14-stream'].deltaCount>0 && flow.profileIsolated && !flow.browserErrors.length);
  const pos=stepsUI['C12-position'];
  assert.ok(pos.saved>0 && pos.unreadBefore===pos.unreadAfter && [pos.onReturn,pos.afterEvent,pos.after].every(v=>Math.abs(v.y-pos.saved)<=3));
  pass('C10',[workspace,workflow,...j3]);
  pass('C11',[workspace,workflow,...carrierFiles,...six]);
  pass('C12 C13',[workspace,workflow]);
  pass('C14',[workspace,workflow,...six]);
  pass('C17',[...ui,workflow]);
  const context='context/'+name('context')+'/verdict.json';
  const [ctx]=entries([context]);
  assert.equal(ctx.turns.length,4);
  assert.ok(ctx.turns.every(t=>t.readback.found.every(Boolean) && t.readback.foreign===0));
  for(const test of ['no-inherited-grant','clipped','switch-project','new-thread-skill','resume-new-rule',
    'native-thread-identity','unchanged-account-defaults','account-swap-denies','no-revived-grant'])assert.ok(ctx.checks.includes(test));
  pass('C16',[context,workspace],{turns:ctx.turns.length});
  const controls=['grants1','grants2'].flatMap(k=>(k==='grants1'?['create','verify','custom']:['create','verify'])
    .map(action=>'tools/'+name(k)+'/codex-'+action+'.json'));
  const [a,av,custom,b,bv]=entries(controls);
  assert.notEqual(a.installRootDigest,b.installRootDigest);
  const official=catalog.find(p=>p.id===fresh.profiles.find(p=>p.id==='codex').pluginId);
  for(const [first,again] of [[a,av],[b,bv]]){
    assert.equal(first.package.sha256,official.sha256);
    assert.equal(again.package.sha256,official.sha256);
    assert.equal(first.installRootDigest,again.installRootDigest);
    assert.notEqual(first.pid,again.pid);
    assert.ok(['independent-tool-list','cross-process-skill-read','start','sign'].every(k=>first.checks.includes(k)));
    assert.ok(['restart-native-session','rehydrated-skill','rehydrated-tool','revoked-no-bridge'].every(k=>again.checks.includes(k)));
  }
  assert.ok(['collision-denied','grant-required','digest-mismatch','process-read','external-mcp','revoke','upgrade','old-grant-denied']
    .every(k=>custom.checks.includes(k)));
  for(const file of ['scripts/allow-tools.mjs','scripts/patch-cli.mjs','scripts/codex-compat.ps1'])assert.ok(!existsSync(file));
  pass('C15 R05 M2-07 M2-08',[context,...controls,...bridgeFiles,workflow],{realVersion:official.version,realSha256:official.sha256,installationRoots:2});
  const probes=['probes/'+name('timeout')+'/all-timeout.json',...['cold','restart'].map(p=>'probes/'+name('slow')+'/'+p+'.json')];
  const [timeout,cold,warm]=entries(probes);
  assert.equal(timeout.timeouts.length,6);
  assert.notEqual(cold.pid,warm.pid);
  assert.equal(cold.userHash,warm.userHash);
  for(const phase of [cold,warm]) {
    assert.equal(phase.answers.length,2);
    assert.equal(phase.timeouts.length,1);
    assert.ok(phase.answers.every(a=>a.markerEchoed && a.length && a.observedAt<phase.timeouts[0].end && a.resumed===(phase===warm)));
    assert.deepEqual(phase.answers.map(a=>a.memberId).sort(),['agy','codex']);
  }
  pass('C18 F01',[...probes,...repair],{allTimedOut:6,bothHealthyRepliedBeforeSlowCompletion:true});
  pass('C09',[...j3,...six,...probes,...ui,...repair]);
  const expectedIds=baseline.requirements.map(x=>x.id).filter(id=>!['B07','R06'].includes(id));
  for(const id of expectedIds)assert.ok(checks[id],id);
  const unit=readFileSync(join(dir,'unit.tap'),'utf8').replaceAll('\r\n','\n');
  const tests=Number(unit.match(/^# tests (\d+)$/m)?.[1]);
  assert.ok(tests>=80 && unit.includes('# pass '+tests+'\n') && unit.includes('# fail 0') && unit.includes('# skipped 0'));
  const ids=metrics.idTests.length;
  const banned=metrics.dependencies.filter(x=>/redis|packages[/]api/i.test(x.specifier));
  assert.equal(ids+banned.length,0);
  assert.equal(metrics.dbOpen.length,1);
  assert.equal(metrics.scan.candidates.length,0,'Review all candidate copies before deciding');
  assert.ok(metrics.scan.uniqueBlobs>1000);
  assert.ok(metrics.backendWithLauncher<=40000 && metrics.stats.bindings.physical<=13000 && metrics.pluginHostUpper<10000);
  const files=new Map(host.files.map(f=>[f.path,f.sha256]));
  for(const item of metrics.details.filter(f=>f.file.startsWith('src/')||f.category==='launcher')){
    assert.equal(files.get(item.file),item.sha256,item.file);
  }
  const result={phase:phase==='m32'?'M3.2':'M3.3 / M3.2 regression',at:new Date().toISOString(),baseline:'v2.1.0 / revision 3 with reviewed decision rules',
    rule:'Development failures require diagnosis and retest. Only unresolved architectural limits cause stop loss. The historical 2500-line guard is retired.',
    ...(phase==='m32'&&{replaces:'superseded/kill-switch.json'}),result:'PASS',decision:'GO',allowM33:true,allowM34:false,releaseFreeze:true,
    evidenceBase:'reports/'+phase+'/'+version,hostSHA256:host.sha256,hostFiles:host.fileCount,sourceSHA256:metrics.sourceSHA256,
    gates:{
      architecture:{status:'PASS',pluginIdBranches:ids,oldHostOrRedisDependencies:banned.length,additionalAuthoritativeWriters:0,
        evidence:['metrics.json',version+'/unit.tap',version+'/'+workspace],source:'src/kernel/index.mjs'},
      copyRate:{status:'PASS',identifiedLines:0,identifiedPercent:0,normalizedCandidates:0,reference:metrics.scan.tree,
        lines:metrics.scan.physical,blobs:metrics.scan.uniqueBlobs,provenance:'Existing M3.1 baseline plus isolated V2 changes, no legacy service code inputs. Match review cannot exclude all semantic rewrites.'},
      budget:{status:'PASS',backend:metrics.stats.backend.physical,withLauncher:metrics.backendWithLauncher,
        bindings:metrics.stats.bindings.physical,pluginHostUpper:metrics.pluginHostUpper,unchangedPDL:metrics.stats.reused.physical,
        limits:{backendInclusive:40000,bindingsInclusive:13000,pluginHostExclusive:10000}},
      realMachine:{status:'PASS',suites:Object.keys(runs).length,tests,firstRealResponses:6,resumed:6,stopped:6,restarted:6,level50:0,slowRestart:'PASS'}
    },checks,runs,evidenceHashes:md,limitations:[
       'Six supported primary transports. Claude is tested via gateway CLI only. No official OAuth was available for SDK.',
       'Antigravity uses ACP. An alternative CLI requiring an external effect runtime is not enabled.',
       'No quota or cost is imputed when clients do not report it. A requested model alone is not proof of the upstream model.',
       'DSH and OpenCode route to a shared approved model. Memory is only a passive declaration in this phase.',
       'Synthetic slow probes and dependency faults are explicit. Healthy replies use native processes.'
    ]};
  console.log('M3.2',result.decision,host.sha256,tests,'tests',expectedIds.length,'required items');
  if(mode==='record')writeFileSync(phase==='m32'?'reports/m32/kill-switch.json':join(dir,'m32-regression.json'),JSON.stringify(result,null,2)+'\n');
}
