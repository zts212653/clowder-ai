import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkInterrupt, crossCheck, checkFollowup, checkQueue, checkDesk, checkExampleTable, sha } from './m33-evidence.mjs';

const [version,regression,mode='check']=process.argv.slice(2);
assert.match(version,/^[a-z0-9_-]+$/);
assert.match(regression,/^m33-[a-z0-9_-]+$/);
assert.ok(['check','record'].includes(mode));
const base=join('reports','m33',version);
const hashes={},screens=[],runs={},logs={};
const bytes=file=>{
  assert.ok(!file.includes('..') && !/^[\\\/]|[:]/.test(file));
  const data=readFileSync(join(base,file));
  hashes[file]=sha(data);
  return data;
};
const read=file=>JSON.parse(bytes(file));
const files=readdirSync(base,{recursive:true,withFileTypes:true}).filter(e=>e.isFile())
  .map(e=>join(e.parentPath,e.name).slice(base.length+1).replaceAll('\\','/')).sort();
const sealed=read('host-freeze-manifest.json');
const catalog=new Set(JSON.parse(readFileSync('reports/m32/packages.json')).filter(p=>p.kind==='client').map(p=>p.sha256));
const attempts=files.filter(f=>f.startsWith('runs/')&&f.endsWith('.json')).map(read);
const suites='handoff talk switch input fault privacy sibling queue control debate followup desk history six timeout slow normal setup panels member workflow workspace context server alternate grants1 grants2 bridges landing delay partial'.split(' ');
const latest=suite=>attempts.filter(r=>r.suite===suite).sort((a,b)=>b.finished.localeCompare(a.finished))[0];
const incomplete=suites.filter(s=>latest(s)?.status!=='PASS');
assert.deepEqual(incomplete,[],'Missing or failed suites '+incomplete.join(', '));
function verifySeal(label){
  const d=read('digest/'+label+'.json');
  assert.equal(d.label,label);
  assert.ok(d.before===sealed.sha256&&d.after===sealed.sha256&&d.status==='PASS'&&!d.changed.length,label);
}
for(const entry of attempts){
  const {instance,pids,digest,suite}=entry;
  assert.match(instance,/^m33-[a-z0-9_-]+$/);
  assert.ok(suites.includes(suite)&&instance.endsWith('-'+suite));
  assert.equal(digest,sealed.sha256);
  assert.ok(entry.wal&&entry.abi===sealed.runtime.modules&&entry.released);
  assert.equal(entry.initialDataFiles+entry.initialProfileFiles,0);
  const trace=readFileSync(join('local-data',instance,'receipts.jsonl'),'utf8').trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(trace.at(-1).kind,'stopped');
  assert.deepEqual(trace.filter(e=>e.kind==='stopped').map(e=>e.pid),pids);
  for(const tag of pids.length===2?['before','mid','after']:['before','after'])verifySeal(instance+'-'+tag);
  if(latest(suite)!==entry)continue;
  assert.ok(entry.tests.length);
  assert.equal(pids.length,['six','slow','privacy','bridges','grants1','grants2'].includes(suite)?2:1);
  assert.equal(new Set(pids).size,pids.length);
  for(const pid of pids){
    const io=entry.console.filter(o=>o.pid===pid);
    assert.deepEqual(io.map(v=>v.stream).sort(),['err','out']);
    assert.ok(io.every(v=>v.level50===0&&v.sha256.length===64));
  }
  logs[suite]=trace;
  runs[suite]=instance;
}
for(const file of files.filter(f=>f.endsWith('.png'))){
  const img=bytes(file);
  assert.equal(img.subarray(0,8).toString('hex'),'89504e470d0a1a0a',file);
  assert.ok(img.readUInt32BE(16)>0&&img.readUInt32BE(20)>0&&img.subarray(-8,-4).toString()==='IEND',file);
  screens.push(file);
}
execFileSync(process.execPath,['scripts/m32-gate.mjs',version,mode,'m33'],{stdio:'inherit'});
const m32=read('m32-regression.json');
assert.equal(m32.hostSHA256,sealed.sha256);
assert.ok(m32.result==='PASS'&&Object.values(m32.gates).every(g=>g.status==='PASS'));
for(const [path,sum] of Object.entries(m32.evidenceHashes))assert.equal(sha(bytes(path)),sum,path);
const checks={...m32.checks};
assert.equal(checks.B10.measured.feedbackMembers,6,'all six real members in Feedback');
assert.equal(checks.B02.measured.carrier,'cli');
checks.B02.measured.scope='Claude Code via the authorized gateway CLI';
checks.B02.measured.officialOAuthSDK='NOT_TESTED';
const unit=bytes('unit.tap').toString('utf8').replaceAll('\r\n','\n');
const count=Number(unit.match(/^# tests (\d+)$/m)?.[1]);
assert.ok(count>=190&&unit.includes('# pass '+count+'\n')&&['fail','cancelled','skipped','todo'].every(k=>unit.includes('# '+k+' 0')));
const terms=unit.split('\n').filter(s=>s.startsWith('ok '));
for (const q of ['F02:','F03:','F04:','F05 missing dependency','F05 a live turn','F06 rejects all nine',
  'F01/F05/F06 controls fail','negative controls: F02/F03/F04','old pulls, replayed notifications','public readers see cancellation',
  'private intent on a public edit','only honors unclaimed open','historical edit invalidates','C21 cancellation retains',
  'same-root launch may probe before listen','probe markers use the actual host lifetime','probe markers from another host'])assert.ok(terms.some(s=>s.includes(q)),q);
const late=unit.split('\n').filter(s=>s.startsWith('# arrival ')).map(s=>JSON.parse(s.slice(10)));
assert.deepEqual(late.map(l=>l.terminal).sort(),['canceled','timed_out']);
assert.ok(late.every(l=>l.after.aborted&&l.after.at>=l.ended&&l.after.pid!==l.otherPid&&l.revisionUnchanged&&!l.lateEffects&&l.attempts===2));
const pass=(names,proof,measured={})=>{
  assert.ok(proof.every(p=>hashes[p]),proof.join(','));
  for(const id of names.split(' '))checks[id]={status:'PASS',proof,measured};
};
for(const stage of ['a','b','c'])for(const point of ['before','after'])verifySeal(regression+'-'+stage+'-'+point);
const [aFile,bFile,cFile,toolsFile]=['a/transport','b/offline','c6/geometry','c6/tools'].map(n=>'regression/'+regression+'/'+n+'.json');
const [a,b,c,tools]=[aFile,bFile,cFile,toolsFile].map(read);
for (const file of [aFile,bFile,cFile]){
  const events=bytes(posix.join(posix.dirname(file),'processes.jsonl')).toString('utf8').trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(events[0].kind,'fresh');
  assert.equal(events[0].files,0);
  assert.ok(events[0].root.startsWith(regression+'-'));
  const hosts=events.filter(e=>e.kind==='host').map(e=>e.pid);
  assert.deepEqual(hosts,file===aFile?[a.before.pid,a.after.pid]:[file===bFile?b.start.pid:c.start.pid]);
  assert.equal(events.at(-1).kind,'shutdown');
  assert.equal(events.at(-1).pid,hosts.at(-1));
  if(file===aFile)assert.ok(events.some(e=>e.kind==='hard-stop'&&e.pid===a.before.pid&&e.signal==='SIGKILL'));
  else assert.ok(events.some(e=>e.kind==='chrome'&&e.pid&&e.profileVerified));
}
assert.ok([a,b,c].every(r=>r.verdict==='PASS'));
assert.ok(a.before.pid!==a.after.pid&&a.before.journalMode==='wal'&&a.after.integrity==='ok'&&a.before.abi===sealed.runtime.modules);
assert.ok(a.before.plugins===0&&a.walBytes>0&&a.writer.exit!==0&&a.writer.reason.includes('locked'));
assert.deepEqual(a.jobStores,['queue']);
assert.ok(a.commandRows===1&&a.scope.forbiddenCommands.length>=13&&a.scope.denied.denied===403);
assert.ok(Object.keys(a.F04).length>=5&&Object.values(a.F04).every(v=>v===403));
assert.ok([a.revoked,a.cliRevoked,a.restartRevoked].every(v=>v.denied===403));
assert.deepEqual(a.sse.after,a.sse.afterCrash);
assert.equal(a.sse.expired.type,'projection.reset');
assert.equal(a.sse.revokedReplay.type,'projection.reset');
assert.ok(a.scopes.length===3 && new Set(a.scopes.map(o=>o.threadId)).size===3);
assert.ok(b.pdl.welcome&&b.pdl.active==='sys:1'&&b.focus.lang==='en'&&b.focus.focus==='text'&&b.focus.draft&&b.sseInvalidation);
assert.ok([b.invalid,b.damaged].every(t=>t.visible&&t.unchanged&&t.active==='sys:1'));
assert.ok(!c.issues.length&&c.rejections.length===9&&c.rejections.every(r=>r.status>=400&&r.status<500&&r.status!==404));
assert.equal(c.rejectedFaults.length,4);
assert.ok(c.revoke.active===0&&c.revoke.history&&c.denied.length>=12&&c.denied.every(r=>r.observed===r.expected));
assert.ok(c.beside.length>=2 && c.beside.some(v=>v.w===1100)&&c.beside.some(v=>v.w===1280));
assert.deepEqual(c.sweep.map(s=>s.width),Array.from({length:80},(_,i)=>354+i));
assert.ok(c.sweep.every(s=>s.overflow===0&&s.card===0));
for(const panel of c.beside){
  assert.ok(panel.theme&&panel.card.theme==='light'&&panel.dark.theme==='dark');
  assert.equal(Math.round(panel.layout.frame.width),panel.width);
  assert.ok(panel.layout.chat.right<=panel.layout.dock.x+1&&panel.layout.composer.width>0&&!panel.layout.root);
  for(const card of [panel.card,panel.dark]){
    assert.ok(card.visible&&card.stub&&card.overflow===0&&card.cardOverflow===0&&card.avatars.length===3);
    assert.ok(card.avatars.every(a=>a.inline&&a.visible&&a.loaded)&&!card.external.length&&!card.cssExternal);
    assert.deepEqual(card.codes,c.download.offline.codes);
  }
}
assert.ok([c.center.dialog,c.center.iframe].every(f=>f.width>=560&&Math.abs(f.delta)<=32&&f.overflow===0));
assert.ok(!c.center.content.overflow&&!c.center.content.clipped.length&&c.center.content.controlCount>0);
assert.ok(c.download.event&&c.download.filename.endsWith('.html')&&!c.download.requests.length);
assert.equal(sha(bytes(posix.join(posix.dirname(cFile),c.download.filename))),c.download.sha256);
assert.deepEqual(c.download.offline.codes,[tools.credential.number,tools.credential.fingerprint]);
assert.deepEqual(c.sameCommand.fromUI,c.sameCommand.mcp.value);
assert.deepEqual(c.sameCommand.fromUI,c.sameCommand.cli.value);
assert.equal(c.sameCommand.visibleAfterReload,1);
pass('C01 C02 C03 C04 R03 M0',[aFile,cFile],{writer:a.writer.exit,jobStores:a.jobStores,abi:a.before.abi});
pass('C05 C06 R01',[bFile]);
pass('C07 C08',[cFile,toolsFile],{rightRail:c.beside.map(v=>v.width),frame:c.center.iframe.width});
pass('F05 F06',['unit.tap',cFile],{mismatches:c.rejections.length,denied:c.denied.length});
const liveFile=(suite,step)=>'live/'+runs[suite]+'/'+step+'.json';
const live=(suite,step,pid=0)=>{
  const r=read(liveFile(suite,step));
  assert.equal(r.status,'PASS',suite);
  assert.equal(r.instance,runs[suite]);
  assert.equal(r.pid,latest(suite).pids[pid]);
  // The append proof includes the original message.send receipt, whose routing mode is direct.
  assert.ok(latest(suite).tests.includes('m33-live '+r.instance+' '+step));
  assert.equal(r.mode,step==='append'?'direct':step);
  return r;
};
function browser(suite,folder=suite){
  const prefix=folder+'/'+runs[suite]+'/';
  const file=prefix+(folder==='console'?suite:'result')+'.json';
  const r=read(file);
  assert.equal(r.status,'PASS',suite);
  assert.equal(r.instance,runs[suite]);
  assert.equal(r.hostPid??r.pid,latest(suite).pids[0]);
  assert.ok(r.browserPid&&r.screens.length);
  for(const error of ['pageErrors','errors','browserErrors','external'])assert.ok(!r[error]?.length);
  for(const screen of r.screens){
    assert.ok(screens.includes(prefix+(screen.name??screen)));
    assert.ok(!screen.overflow);
  }
  return [r,file];
}
const paths=[],evidence={};
for(const [suite,step] of [['talk','discussion'],['switch','compare'],['handoff','handoff']]){
  const r=live(suite,step);
  crossCheck(r,logs[suite],catalog);
  if(suite!=='handoff'){
    const carrier=suite==='talk'?'app_server':'cli';
    const seat=r.clients.find(c=>c.provider==='codex');
    assert.equal(seat.carrier,carrier);
    const dispatch=r.edges.filter(edge=>edge.to===seat.id);
    assert.ok(dispatch.length);
    for(const edge of dispatch){
      const entries=logs[suite].filter(e=>e.deliveryId===edge.messageId&&e.turnId===r.turnId);
      assert.ok(entries.some(e=>e.kind==='session.bound'&&e.carrier===carrier&&e.accountId===seat.accountId));
      assert.ok(entries.some(e=>e.kind===(carrier==='app_server'?'native.turn':'native.prompt-sent')&&e.pid===edge.pid));
    }
  }
  paths.push(liveFile(suite,step));
  evidence[suite]={members:r.clients.map(m=>m.provider),carriers:r.clients.map(m=>m.carrier),leader:r.edges[0].provider,
    hops:r.edges.length,turnId:r.turnId,actions:r.edges.map(e=>[e.from,e.to,e.stage,e.action])};
}
assert.notEqual(evidence.talk.leader,evidence.switch.leader);
const [debate,debateFile]=browser('debate','console');
assert.ok(debate.cleaned&&new Set(debate.replies.map(h=>h.memberId)).size===3);
assert.ok(debate.history.some(h=>h.stage==='discuss'&&h.action==='question'));
assert.ok(debate.history.some(h=>h.type==='response'&&h.stage==='summary'));
function checkRecipients(record) {
  const view=record.rendered;
  assert.ok(view?.samples>1);
  assert.equal(view.leaks,0);
  assert.ok(view.history.length>=record.replies.length);
  for(const value of [view.card,view.reloaded,...view.history])assert.match(value,/^[a-f0-9]{64}$/);
  assert.deepEqual(record.names,{codex:'南星',kimi:'白露','claude-code':'青竹'});
  const dispatched=record.history.filter(e=>e.type==='dispatch');
  assert.ok(dispatched.some(e=>e.targets.length===2));
  assert.deepEqual(record.dispatches,dispatched.map(e=>({
    sourceId:e.sourceId,label:'→ '+e.targets.map(id=>record.names[id]).join('、'),visible:true,
  })));
}
checkRecipients(debate);
const [follow,followFile]=browser('followup','console');
const checkRelated=r=>checkFollowup(r,logs.followup,catalog);
const addendum=checkRelated(follow);
pass('C19-followup',[followFile,'unit.tap'],addendum);
const [workflow,workflowFile]=browser('handoff','console');
assert.ok(workflow.cleaned&&workflow.sameAfterReload&&workflow.settled==='completed');
assert.notEqual(workflow.start.turnId,evidence.handoff.turnId);
assert.ok(latest('handoff').tests.includes('m33-console '+workflow.instance+' handoff'));
assert.deepEqual(workflow.outcomes.map(r=>r.action),['handoff','handoff','pass','pass']);
assert.deepEqual(workflow.outcomes.map(r=>r.stage),['design','implement','review','test']);
assert.deepEqual(workflow.visible,workflow.refreshed);
assert.doesNotMatch(workflow.summaries.preview,/<council>/);
assert.deepEqual(workflow.summaries.progress,workflow.visible.map(r=>r.parsed));
assert.equal(workflow.visible.length,2);
for(const [i,step] of workflow.outcomes.slice(2).entries()){
  assert.equal(workflow.visible[i].responseId,step.responseId);
  assert.equal(workflow.visible[i].bodySha256.length,64);
  assert.deepEqual(workflow.visible[i].parsed,checkExampleTable(step.text,'capacity'));
}
assert.equal(new Set(workflow.providers).size,4);
const bindings=logs.handoff.filter(e=>e.kind==='session.bound'&&e.turnId===workflow.start.turnId);
assert.deepEqual(bindings.map(r=>r.provider),workflow.providers);
assert.deepEqual(bindings.map(r=>r.deliveryId),workflow.outcomes.map(r=>r.responseId));
assert.ok(bindings.every(e=>catalog.has(e.sha256)&&e.nativeId));
const prompts=logs.handoff.filter(e=>e.turnId===workflow.start.turnId&&
  ['acp.prompt-sent','native.prompt-sent','native.turn'].includes(e.kind));
assert.deepEqual(prompts.map(e=>[e.deliveryId,e.memberId]),bindings.map(e=>[e.deliveryId,e.memberId]));
assert.ok(prompts.every(p=>p.pid!==workflow.pid&&logs.handoff.some(e=>
  e.kind==='native.spawn'&&e.pid===p.pid&&e.deliveryId===p.deliveryId)));
pass('C19',[...paths,debateFile,workflowFile,followFile,'unit.tap'],{...evidence,addendum});
pass('J2-handoff',[paths[2],workflowFile],{scope:'Design to implementation, independent review and test. Full J2 excluded.',...evidence.handoff});
const [q,qFile]=browser('queue');
const [control,controlFile]=browser('control','console');
const {steer}=control;
function checkFooter(record) {
  assert.ok(record.runningLabel?.onlyStatus);
  assert.equal(record.runningLabel.label,record.runningLabel.title);
  assert.match(record.runningLabel.label,/青竹.*运行中/);
  const {from,to,withdraw}=record.steer;
  assert.equal(new Set([from.turnId,to.turnId,withdraw.turnId]).size,3);
  assert.deepEqual(record.turns,[[from.turnId,'canceled'],[to.turnId,'completed'],[withdraw.turnId,'canceled']]);
  assert.deepEqual(record.reloadedTurns,record.turns);
  assert.deepEqual(record.beforeRefresh,{turnId:record.steer.to.turnId,status:'completed',text:'青竹 · 已完成'});
  assert.deepEqual(record.refreshed,record.beforeRefresh);
  const {rendered,rawPrefixSHA256}=record.steer;
  for(const digest of [record.first.sha256,record.first.paintedSHA256,rendered.full])assert.match(digest??'',/^[a-f0-9]{64}$/);
  assert.equal(rawPrefixSHA256,record.first.sha256);
  assert.equal(rendered.match,record.first.paintedSHA256);
  assert.ok(rendered.offset>=0&&rendered.chars>=rendered.offset+record.first.painted);
  assert.deepEqual(record.renderedAfterRefresh,rendered);
}
checkFooter(control);
const {cost,visible,exact}=control.charge;
assert.equal(visible,cost==null?'未上报':Number(cost.toPrecision(12))+' USD');
assert.equal(exact,cost==null?null:cost+' USD');
assert.ok(control.cleaned&&control.private.echo&&steer.echo&&steer.distinct);
assert.ok(control.first.painted>=12&&control.first.paintedSHA256.length===64&&steer.partial>=control.first.chars);
assert.ok(steer.old==='canceled'&&steer.newStatus==='completed'&&steer.partial>0&&steer.original!==steer.child&&steer.ended>=steer.terminate);
for(const op of ['reorder','edit','withdraw','steer'])assert.equal(control.events.filter(e=>e.type==='queue.'+op).length,1);
const queue=checkQueue(q);
const siblingFile='sibling/'+runs.sibling+'/result.json';
const sibling=read(siblingFile);
assert.equal(sibling.status,'PASS');
assert.equal(sibling.pid,latest('sibling').pids[0]);
assert.notEqual(sibling.first.threadId,sibling.second.threadId);
assert.equal(sibling.prompts.length,2);
const [p1,p2]=sibling.prompts;
assert.ok(p1.provider==='codex'&&p2.provider===p1.provider&&p1.memberId===p2.memberId&&p1.pid!==p2.pid);
assert.ok(sibling.stopAt>=Math.max(p1.at,p2.at)&&sibling.details.stopPid===p1.pid&&sibling.details.exitAt>=sibling.stopAt);
for(const e of sibling.prompts){
  const events=logs.sibling.filter(t=>t.deliveryId===e.deliveryId);
  assert.equal(events.filter(x=>x.kind==='native.prompt-sent'&&x.pid===e.pid).length,1);
  assert.equal(events.filter(x=>x.kind==='session.bound').length,e===p1?0:1);
}
assert.ok(sibling.details.echo&&sibling.details.healthy===p2.deliveryId&&sibling.details.unintendedSignals===0);
assert.ok(sibling.reader.maskedOwnerReason&&sibling.reader.otherThreadDenied===403);
assert.equal(sibling.reader.replayed.filter(e=>e.type==='turn.stopped').length,1);
assert.ok(sibling.reader.revoked.some(e=>e.type==='projection.reset'&&!e.threadId));
pass('J4 J4-01 J4-02 J4-03 C20 R06',[qFile,controlFile,siblingFile,'unit.tap'],{...queue,threads:sibling.details,footer:control.refreshed});
const appended=live('input','append');
const {append}=appended;
const stop=live('input','interrupt');
const wave=live('input','wave');
assert.ok(append.echo&&['accepted','read'].includes(append.status)&&append.final.status==='completed');
assert.equal(append.rpc.filter(e=>e.kind==='native.turn').length,1);
assert.equal(append.rpc.filter(e=>e.kind==='native.input'&&e.deliveryId===append.id).length,1);
function sameProcess(r){
  const first=r.append.rpc.find(e=>e.kind==='native.turn');
  const next=r.append.rpc.find(e=>e.kind==='native.input'&&e.deliveryId===r.append.id);
  assert.ok(first.pid&&first.pid!==r.pid&&first.pid===next.pid&&first.at<=next.at);
  const trace=logs.input.filter(e=>e.turnId===r.turnId&&e.pid===first.pid);
  assert.equal(trace.filter(e=>e.kind==='native.spawn'&&e.at<=first.at).length,1);
  for(const item of [first,next])assert.equal(trace.filter(e=>e.kind===item.kind&&e.at===item.at&&e.deliveryId===item.deliveryId).length,1);
  return first.pid;
}
const appPid=sameProcess(appended);
assert.ok(stop.partial.status==='canceled'&&stop.partial.chars>=stop.first.chars&&stop.first.chars>0&&stop.noReplay);
assert.ok(stop.stopped.status==='stopped'&&stop.child.pid&&stop.child.exit>=stop.child.terminate);
checkInterrupt(stop,logs.input,'cli');
checkInterrupt(wave,logs.input,'app_server');
assert.notEqual(wave.threadId,stop.threadId);
pass('C21 F03',[controlFile,qFile,liveFile('input','append'),liveFile('input','interrupt'),liveFile('input','wave'),'unit.tap'],
  {oneInvocation:true,appPid,partial:stop.partial.chars,steer:steer.partial,late,
    cli:{chunks:stop.first.streamed,chars:stop.first.chars,visibleMs:stop.first.at-stop.watchStartedAt,stopToExitMs:stop.child.exit-stop.stopAt},
    appStream:{chunks:wave.first.streamed,chars:wave.first.chars,stopToExitMs:wave.child.exit-wave.stopAt,
      firstChars:wave.opening.chars,firstChunks:wave.opening.streamed,firstMs:wave.opening.at-wave.watchStartedAt,visibleMs:wave.first.at-wave.watchStartedAt}});
const f=live('fault','failure');
const original=f.blocked.branches.find(b=>b.ownerId==='skeptic');
const good=f.blocked.branches.find(b=>b.ownerId==='designer');
const restored=f.repaired.branches.find(b=>b.id===original.id);
assert.ok(f.originalInstructionRestored&&f.blocked.status==='blocked'&&f.repaired.status==='active');
assert.equal(f.blocked.ownerId,'lead');
assert.equal(f.repaired.ownerId,'lead');
assert.equal(original.status,'failed');
assert.equal(good.status,'completed');
assert.equal(restored.status,'completed');
assert.ok(original.sourceId===restored.sourceId&&original.responseId!==restored.responseId);
assert.deepEqual(f.repaired.branches.find(b=>b.id===good.id),good);
assert.deepEqual(f.answers.filter(m=>m.memberId==='designer').map(m=>m.id),[good.responseId]);
assert.equal(f.answers.length,3);
assert.equal(logs.fault.filter(e=>e.kind==='session.bound'&&e.memberId==='designer').length,1);
pass('F02',[liveFile('fault','failure'),'unit.tap'],{healthy:1,restored:1,failed:1});
const [desk,deskFile]=browser('desk');
const decisions=checkDesk(desk);
const before=live('privacy','private'),after=live('privacy','resume',1);
const privacyFiles=[liveFile('privacy','private'),liveFile('privacy','resume')];
assert.equal(before.hold.id,after.returned.id);
assert.deepEqual([after.returned.reason,after.returned.taken],['task.timeout','user']);
pass('C22',[...privacyFiles,deskFile,liveFile('fault','failure'),'unit.tap'],{timerReturned:true,restoredAtSource:true});
pass('C23 C27 C28 R11',[deskFile,'unit.tap'],decisions);
assert.ok(before.delegatedNote.preservedDraft&&before.delegatedNote.status===200);
assert.ok(before.public.session!==before.private.session);
assert.ok(before.blockedCommands.length>=8&&before.blockedCommands.every(c=>c.status===403));
for(const key of ['public','private'])assert.ok(after[key].echo&&!after[key].foreign&&after[key].resumed&&before[key].session===after[key].session);
const [history,hFile]=browser('history');
assert.ok(history.profileRemoved&&history.browserExited&&history.C24.isolatedSession&&history.C24.revoked);
assert.ok(history.negative.length>=20&&history.negative.every(n=>[400,403,409].includes(n.status)));
assert.ok([history.C24,history.C25,history.C26].every(v=>v.status==='PASS'));
assert.equal(history.C25.chainId,history.C25.recoveredChainId);
assert.equal(history.native.length,6);
assert.ok(history.native.every(m=>m.status==='completed'&&m.pid&&catalog.has(m.packageSHA256)));
assert.ok(history.native[4].resumed&&history.native[4].sessionDigest===history.native[0].sessionDigest);
assert.notEqual(history.native[1].sessionDigest,history.native[0].sessionDigest);
assert.deepEqual(history.C26.selectors.map(s=>s.kind),['message','cli','block']);
assert.match(history.C26.confirmedDigest,/^[a-f0-9]{64}$/);
assert.equal(history.files.length,3);
for(const record of history.files){
  const file=posix.join(posix.dirname(hFile),record.name);
  assert.equal(sha(bytes(file)),record.sha256);
  if(record.name==='selection.json')assert.equal(read(file).digest,history.C26.confirmedDigest);
}
pass('C24 F04',[followFile,...privacyFiles,siblingFile,controlFile,hFile,aFile,deskFile,'unit.tap'],{delegated:before.blockedCommands.length,history:history.negative.length});
pass('C25',[hFile,...privacyFiles,...checks.M1.proof],{historyCalls:6,resumeAfterRestart:6});
pass('C26',[hFile,'unit.tap'],{files:history.files.map(v=>v.name),selection:history.C26.confirmedDigest});
for(let i=1;i<=28;i++)assert.equal(checks['C'+String(i).padStart(2,'0')]?.status,'PASS');
for(const required of 'B01 B02 B03 B04 B05 B06 B10 J1 J3 J4 J2-handoff M1 R01 R03 R05 R06 R11 F01 F02 F03 F04 F05 F06'.split(' '))assert.equal(checks[required]?.status,'PASS',required);

function probeExits(trace){
  const stopped=trace.at(-1);
  assert.equal(stopped.kind,'stopped');
  const aborted=trace.filter(e=>e.kind==='native.terminate'&&e.role==='acp');
  assert.ok(aborted.length);
  return aborted.map(({pid,at})=>{
    const exit=trace.filter(e=>e.kind==='native.exit'&&e.pid===pid&&e.at>=at);
    assert.equal(exit.length,1);
    assert.ok(exit[0].at<=stopped.at);
    return {pid,terminate:at,exit:exit[0].at,stopped:stopped.at};
  });
}
checks.F01.measured={...checks.F01.measured,shutdown:probeExits(logs.partial)};
const controls=[];
function rejectMissing(name,original,alter,check){
  const counter=structuredClone(original);
  alter(counter);
  assert.throws(()=>check(counter),{name:'AssertionError'},name);
  controls.push(name);
}
rejectMissing('native exit omitted',logs.partial,rows=>rows.splice(rows.findIndex(e=>e.kind==='native.exit'&&e.pid===rows.find(r=>r.kind==='native.terminate'&&r.role==='acp').pid),1),probeExits);
const talk=live('talk','discussion');
const verifyDelivery=r=>crossCheck(r,logs.talk,catalog);
rejectMissing('lead choice omitted',follow,r=>r.choices=r.choices.filter(c=>c.member!==r.discussion.leader),checkRelated);
rejectMissing('missing private content',follow,r=>r.private[1].visible=false,checkRelated);
rejectMissing('session replaced before summary',logs.followup,rows=>rows.find(e=>e.kind==='session.bound'&&e.deliveryId===follow.summary).nativeId='changed',log=>checkFollowup(follow,log,catalog));
rejectMissing('one batch claimed as streaming',wave,r=>r.first.streamed=1,r=>checkInterrupt(r,logs.input,'app_server'));
rejectMissing('same excerpt reused as growth',wave,r=>r.opening.chars=r.first.chars,r=>checkInterrupt(r,logs.input,'app_server'));
rejectMissing('no new body event',wave,r=>r.opening.streamed=r.first.streamed,r=>checkInterrupt(r,logs.input,'app_server'));
rejectMissing('opening digest mismatch',wave,r=>r.opening.sha256=sha(''),r=>checkInterrupt(r,logs.input,'app_server'));
rejectMissing('body outside original window',stop,r=>r.watchStartedAt=r.first.at-75001,r=>checkInterrupt(r,logs.input,'cli'));
rejectMissing('canceled prefix changed',stop,r=>r.first.sha256=sha(''),r=>checkInterrupt(r,logs.input,'cli'));
rejectMissing('different input process',appended,r=>r.append.rpc.find(e=>e.kind==='native.input').pid++,sameProcess);
rejectMissing('group answer omitted',follow,r=>r.groups.pop(),checkRelated);
rejectMissing('group author changed',logs.followup,rows=>{
  const src=rows.find(e=>e.kind==='agent.context'&&e.deliveryId===follow.summary).sources.find(e=>e.kind==='group-reply');
  src.memberId='wrong-author';
},entries=>checkFollowup(follow,entries,catalog));
rejectMissing('stale summary reference',follow,r=>r.cited[1]=r.group.messageId,checkRelated);
rejectMissing('private binding origin omitted',follow,r=>delete r.private[0].followUpFrom,checkRelated);
rejectMissing('private recipient lost',follow,r=>r.afterRefresh='',checkRelated);
rejectMissing('missing dispatch row',debate,r=>r.dispatches.pop(),checkRecipients);
rejectMissing('visible protocol text in discussion',debate,r=>r.rendered.leaks++,checkRecipients);
rejectMissing('duplicated streaming answer',control,r=>r.runningLabel.onlyStatus=false,checkFooter);
rejectMissing('missing raw sample digests',control,r=>{delete r.first.sha256;delete r.steer.rawPrefixSHA256;},checkFooter);
rejectMissing('missing rendered body digests',control,r=>{delete r.steer.rendered.full;delete r.renderedAfterRefresh.full;},checkFooter);
rejectMissing('rendered text changed after interruption',control,r=>r.renderedAfterRefresh.match=sha(''),checkFooter);
rejectMissing('withdrawal omitted',control,r=>r.reloadedTurns.pop(),checkFooter);
rejectMissing('withdrawn status after reload',control,r=>r.refreshed.turnId=r.steer.withdraw.turnId,checkFooter);
rejectMissing('fixed relay',talk,r=>r.turn.relay=true,verifyDelivery);
rejectMissing('disconnected question',talk,r=>r.edges.find(e=>e.stage==='answer').sourceId=r.messageId,verifyDelivery);
rejectMissing('missing goal owner',talk,r=>r.task.history[0].ownerId=null,verifyDelivery);
rejectMissing('duplicate attempt',talk,r=>r.edges.push(r.edges[0]),verifyDelivery);
rejectMissing('unverified child',talk,r=>r.edges[0].pid=r.pid,verifyDelivery);
rejectMissing('premature stop observation',q,r=>r.cases['J4-03'].observedThrough=r.cases['J4-03'].stopAt,checkQueue);
rejectMissing('same id twice',q,r=>r.cases['J4-02'].deliveredIds.fill(r.cases['J4-02'].deliveredIds[0]),checkQueue);
rejectMissing('duplicate permanent delivery',q,r=>r.worker.push({message:'queue-denied:open:2'}),checkQueue);
rejectMissing('two decisions',desk,r=>r.checks['C23-approve'].outcomes.fill(200),checkDesk);
rejectMissing('stale approval',desk,r=>r.checks['C23-permission'].staleVersion=200,checkDesk);
rejectMissing('progress lost',desk,r=>r.checks['C27-three-states'].lanes.pop(),checkDesk);
rejectMissing('mute lost',desk,r=>r.checks['C28-R11-inbox'].mutedCount=1,checkDesk);

const prior=attempts.filter(a=>a!==latest(a.suite)).map(({instance,status,error})=>({instance,status,error}));
const summary={version,base:base.replaceAll('\\','/'),at:new Date().toISOString(),phase:'M3.3',status:'PASS',
  hostSHA256:sealed.sha256,files:sealed.fileCount,checks,runs,prior,regression,controls,automatedOnly:true,
  tests:count,screens,hashes};
console.log({version,count,checks:Object.keys(checks).length,attempts:attempts.length,suites:suites.length,
  prior:prior.length,images:screens.length,files:Object.keys(hashes).length,negative:controls.length,status:summary.status});
if(mode==='record')writeFileSync(join(base,'verification.json'),JSON.stringify(summary,null,2)+'\n');
