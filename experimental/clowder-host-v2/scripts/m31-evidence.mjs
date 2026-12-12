// Offline integrity check for the M3.1 review package. No network or service startup.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const dir=process.env.SPIKE_EVIDENCE || 'reports/m31';
const bytes=path=>readFileSync(join(dir,path));
const read=path=>JSON.parse(bytes(path));
const sha=data=>createHash('sha256').update(data).digest('hex');
const label=bytes('current.txt').toString().trim();
const seal=read(label+'/host-freeze-manifest.json');
const summary=read('code.json');
const footprint=read('footprint.json');
const manifest=read('pdl-assets.json');
const checks=bytes(label+'/host-checks.jsonl').toString().trim().split('\n').map(line=>JSON.parse(line));
assert.equal(read('baseline.json').revision,'v2.1.0');
assert.equal(read('baseline.json').version,3);
assert.equal(sha(JSON.stringify({files:seal.files,locksByPath:seal.locksByPath})),seal.sha256);
assert.equal(footprint.sha256,seal.sha256);
assert.equal(checks[0].step,'pre-mount');
assert.ok(checks.every(x=>x.sha256===seal.sha256&&x.match&&!x.changed.length));
assert.equal(Object.keys(seal.files).length,footprint.inventory.length);
assert.equal(manifest.files.length,summary.stats.reused.files);
for(const item of manifest.files) {
  const path=manifest.out+'/'+item.path;
  assert.equal(sha(readFileSync(join(process.env.SPIKE_AUDIT_ROOT || '.',path))),item.sha256,path);
  assert.equal(seal.files[path],item.sha256,path);
}
const tap=bytes(label+'/clean.tap').toString();
assert.match(tap,/^# fail 0\r?$/m);
assert.match(tap,/^# pass 51\r?$/m);
const m=read('m0/recovery.json');
assert.ok(m.walBytes>0&&m.first.pid!==m.second.pid);
for(const run of [m.first,m.second]){
  assert.equal(run.abi,m.abi.modules);
  assert.equal(run.sqliteVersion,m.abi.sqlite);
  assert.equal(run.integrity,'ok');
  assert.equal(run.journalMode,'wal');
  assert.equal(run.plugins,0);
}
const a=read('a/transport.json'), b=read('b/offline.json'), c=read('c6/geometry.json');
const setup=read('install/report.json');
for (const r of [a,b,c,setup]) assert.equal(r.verdict,'PASS');
assert.equal(a.writer.exit,1);
assert.equal(a.commandRows,1);
assert.deepEqual(a.queueTables,['queue']);
assert.equal(a.rebuiltCount,257);
assert.equal(a.sse.expired.type,'projection.reset');
assert.deepEqual(a.sse.after,a.sse.afterCrash);
assert.equal(b.start.plugins,0);
assert.equal(b.pdl.active,'sys:1');
for (const r of [b.damaged,b.retired,b.invalid]) assert.ok(r.active==='sys:1'&&r.unchanged);
assert.ok(b.sseInvalidation);
assert.deepEqual(c.sameCommand.cli.value,c.sameCommand.fromUI);
assert.deepEqual(c.sameCommand.mcp.value,c.sameCommand.fromUI);
assert.equal(c.sameCommand.visibleAfterReload,1);
assert.equal(c.sameCommand.mcpDenied.denied,403);
const metadata=read('plugins.json');
assert.equal(metadata.length,2);
for (const entry of metadata) {
  assert.equal(sha(bytes('packages/'+entry.file)),entry.sha256);
  const panel=c.packages.find(x=>x.id===entry.id);
  for (const name of ['sha256','version','pdlSha256']) assert.equal(panel[name],entry[name]);
}
for(const attempt of [setup,c]){
  assert.equal(new Set(attempt.rejections.map(x=>x.file+'/'+x.field)).size,9);
  assert.ok(attempt.rejections.every(x=>x.status===422&&/Receipt (digest|identity) mismatch/.test(x.error)));
  assert.equal(attempt.denied.length,12);
  assert.ok(attempt.denied.every(x=>x.expected===x.observed&&x.observed>=400&&x.observed<500));
  assert.equal(attempt.tools.credential.status,'issued');
  assert.equal(attempt.tools.calls.length,6);
  assert.equal(attempt.readBack.status,200);
  for (const key of ['id','number','fingerprint','issuedAt','createdAt'])
    assert.equal(attempt.tools.credential[key],attempt.readBack[key]);
}
for(const run of [b,c]){
  for(const key of ['errors','bad','external']) assert.deepEqual(run.browser[key],[]);
}
assert.deepEqual(c.beside.map(r=>r.card.rootWidth),[354,394,433]);
assert.equal(c.sweep.length,80);
assert.ok(c.sweep.every((x,i)=>x.width===354+i&&!x.card&&!x.overflow));
for(const row of [c.download.offline,...c.beside.map(r=>r.card)]) {
  assert.deepEqual(row.codes,[c.readBack.number,c.readBack.fingerprint]);
  assert.equal(row.avatars.length,3);
  assert.ok(row.avatars.every(x=>x.inline&&x.visible&&x.loaded));
  assert.ok(row.visible&&!row.overflow&&!row.cardOverflow&&!row.external.length&&!row.cssExternal);
}
assert.equal(c.download.event,true);
assert.equal(c.download.requests.length,0);
assert.equal(sha(bytes('c6/'+c.download.filename)),c.download.sha256);
assert.equal(c.rejectedFaults.length,4);
for (const rect of [c.center.dialog,c.center.iframe]) assert.ok(rect.width>=560&&rect.delta<=32&&!rect.overflow);
assert.deepEqual(c.center.content.clipped,[]);
assert.equal(c.center.content.overflow,0);
assert.equal(c.center.returnFocus,'inbox');
assert.equal(c.revoke.active,0);
assert.ok(c.revoke.history&&setup.historyReadable);
assert.deepEqual(c.afterRevoke,{page:403,snapshot:403});
for(const client of ['native-ui','native-acp']){
  const r=read(client+'-'+label+'/sessions.json');
  assert.equal(r.verdict,'PASS');
  assert.equal(r.checkBefore.sha256,seal.sha256);
  assert.equal(r.checkAfter.sha256,seal.sha256);
  assert.equal(r.panelCount,0);
  assert.notEqual(r.before.pid,r.after.pid);
  assert.deepEqual(r.mappings[0],r.mappings[1]);
  const mapping=r.mappings[0];
  for (const [field,n] of Object.entries({userId:1,teamId:1,projectId:2,threadId:3,memberId:1,provider:1,carrier:1,accountId:1,sessionId:3}))
    assert.equal(new Set(mapping.map(row=>row[field])).size,n,field);
  assert.deepEqual(r.access,{beforeGrant:403,readGrant:200,afterRevoke:403});
  assert.equal(r.rounds.length,2);
  for(const [i,round] of r.rounds.entries()){
    const live=r.concurrency[i].simultaneous;
    assert.equal(round.length,3);
    assert.equal(live.length,3);
    for(const row of round) {
      assert.ok(live.some(x=>x.threadId===row.threadId&&x.turnId===row.turnId));
      assert.ok(row.answer.includes(row.marker)&&row.status==='completed');
      assert.equal(row.marker,r.rounds[0].find(x=>x.threadId===row.threadId).marker);
      assert.ok(round.every(x=>x===row||!row.answer.includes(x.marker)));
    }
  }
}
const reader=read('native-ui-'+label+'/viewer.json');
assert.equal(reader.verdict,'PASS');
assert.ok(reader.before===403&&reader.grant==='reader'&&reader.write===403&&reader.revoked===403&&reader.workClosed);
const qa=read('qa/verdict.json');
assert.equal(qa.sha256,seal.sha256);
assert.equal(qa.verdict,'PASS');
assert.equal(Object.keys(qa.checks).length,14);
for (const check of Object.values(qa.checks)) assert.equal(check.verdict,'PASS');
for (const [path,item] of Object.entries(qa.evidence)) {
  // Windows Git cannot check out the reserved name AUX. The original QA receipt stays intact.
  const file=path.startsWith('aux/')?'qa-original-aux/'+path.slice(4):'qa/'+path;
  assert.equal(sha(bytes(file)),item.sha256,path);
}
for(const name of ['backend','bindings','reused'])
  assert.deepEqual(summary.stats[name],read('qa/metrics-recheck.json').stats[name],name);
const eyes='blind-eyes/';
const screens=bytes(eyes+'screen.jsonl').toString().trim().split('\n').map(row=>JSON.parse(row));
const shots=screens.filter(row=>row.name);
assert.equal(shots.length,28);
assert.ok(screens.at(-1).closed&&screens.at(-1).count===shots.length);
for(const [i,{name}] of shots.entries()) {
  assert.equal(name,String(i+1).padStart(2,'0')+'.png');
  assert.ok(bytes(eyes+name).length>1000);
}
const account=read('ledger.json');
assert.equal(sha(bytes(eyes+'report.md')),account.independent.eyes.sha256);
assert.equal(sha(bytes('qa/verdict.json')),account.independent.qa.sha256);
assert.equal(account.freeze.sha256,seal.sha256);
assert.equal(account.freeze.checkpoints,checks.length);
assert.equal(read('release.json').listeners.length,0);
assert.equal(read('release.json').browserProfiles.length,0);
assert.equal(read('native-ui-'+label+'/cleanup.json').exit,0);
assert.equal(read('native-acp-'+label+'/cleanup.json').exit,0);
const indexFile='evidence-index.json';
const names=readdirSync(dir,{recursive:true,withFileTypes:true}).filter(d=>d.isFile())
  .map(d=>relative(dir, join(d.parentPath,d.name)).replaceAll('\\','/')).filter(x=>x!==indexFile&&!x.startsWith('qa/aux/')).sort();
const files=Object.fromEntries(names.map(path=>{
  const data=bytes(path);
  if(path.endsWith('.png')) assert.equal(data.subarray(0,8).toString('hex'),'89504e470d0a1a0a',path);
  return [path,{bytes:data.length,sha256:sha(data)}];
}));
for(const link of bytes('M31-FINAL-REPORT.md').toString().matchAll(/\]\(([^)]+)\)/g)) {
  const path=link[1].split('#')[0];
  if(path!==indexFile&&!/^https?:/.test(path)) assert.ok(files[path],path);
}
const receipt={host:seal.sha256,hashChecks:checks.length,images:names.filter(n=>n.endsWith('.png')).length,files};
if(process.argv[2]==='--index')writeFileSync(join(dir,indexFile),JSON.stringify(receipt,null,2)+'\n');
else assert.deepEqual(receipt,read(indexFile));
console.log('Verified',names.length,'files,',receipt.images,'screens,',checks.length,'freeze checks. Independent decisions remain in their original reports.');
