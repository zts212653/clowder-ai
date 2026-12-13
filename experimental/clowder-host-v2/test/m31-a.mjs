import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { adminUrl,build,cmd,identity,operator,proof,runRoot } from './m31-harness.mjs';

const run=runRoot('a');
const A=identity(), B=identity();
const user=await run.start();
const report={before:user};
try {
  const project=await A.command(cmd('project.create',{name:'小小工作室'}));
  const {teamId,threadId}=project;
  const next=await A.command(cmd('project.create',{name:'小小工作室',teamId}));
  const third=await A.command(cmd('thread.create',{projectId:project.projectId,name:'分支'}));
  report.scopes=[project,next,third];
  assert.equal(new Set(report.scopes.map(x=>x.threadId)).size,3);
  assert.equal(new Set(report.scopes.map(x=>x.teamId)).size,1);
  assert.equal(new Set(report.scopes.map(x=>x.projectId)).size,2);
  const before=await A.api('projection');
  const other=await B.api('projection');
  assert.notEqual(before.userId,other.userId);
  assert.deepEqual(other.projects,[]);
  assert.equal(before.projects.length,2);
  const same=cmd('message.send',{threadId,text:'一条本地记事',expectedCursor:before.cursor});
  const cli=await A.api('delegations',{scope:'command'});
  const mcp=await A.api('delegations',{scope:'command'});
  const saved=await A.command(same);
  const request={name:'clowder_command',arguments:same};
  report.transports={http:saved,cli:operator('cli',cli,same),mcp:operator('mcp',mcp,request)};
  assert.deepEqual(report.transports.cli.value,saved);
  assert.deepEqual(report.transports.mcp.value,saved);
  const read='projection?threadId='+threadId;
  assert.equal((await A.api(read)).thread.messages.length,1);
  await A.command({...same,text:'更改同号载荷'},409);
  await A.command({...same,requestId:'new-stale'},409);
  const limited=await A.api('delegations',{scope:'projection',threadId});
  const slice=operator('cli',limited,{threadId}).value;
  assert.deepEqual(slice.projects.flatMap(p=>p.threads.map(t=>t.id)),[threadId]);
  assert.equal(slice.teams.length,1);
  report.scope={denied:operator('cli',limited,{threadId:next.threadId},undefined,true),forbiddenCommands:[]};
  for(const type of ['message.trash','message.edit','message.tag','message.forward','message.withdraw',
    'message.restore','thread.branch','access.grant','inbox.read','turn.steer','turn.retry','approval.decide','task.takeover']){
    const req=cmd(type,{threadId,messageId:saved.messageId,text:'test',authorize:true});
    await A.api('commands',req,403,{authorization:'Bearer '+cli.token});
    report.scope.forbiddenCommands.push(type);
  }
  await A.api('delegations',{revoke:cli.id});
  report.cliRevoked=operator('cli',cli,same,undefined,true);
  const res=await fetch(adminUrl+'/api/plugins',{headers:{cookie:A.cookie}});
  assert.equal(res.status,403);
  report.F04={management:res.status};
  for(const path of [read,'search?threadId='+threadId+'&q=本地','teams/'+threadId,
    'teams/'+threadId+'/artifacts/unknown']) {
    await B.api(path,null,403);
    report.F04[path]=403;
  }
  await B.command(cmd('message.send',{threadId,text:'越权'}),403);
  await B.command(cmd('project.create',{name:'无权',teamId}),403);
  await B.command(cmd('message.send',{threadId,text:'伪造',userId:before.userId}),403);
  await A.command(cmd('access.grant',{threadId,grantee:other.userId}));
  assert.equal((await B.api(read)).thread.role,'reader');
  assert.equal((await B.api('search?threadId='+threadId+'&q=本地')).length,1);
  await B.command(cmd('message.send',{threadId,text:'只读'}),403);
  const reader=await B.api('delegations',{scope:'projection'});
  assert.equal(operator('cli',reader,{threadId}).value.thread.role,'reader');
  await A.command(cmd('access.revoke',{threadId,grantee:other.userId}));
  report.revoked=operator('cli',reader,{threadId},undefined,true);
  await B.api(read,null,403);
  const replay=await B.event(0);
  assert.equal(replay.type,'projection.reset');
  assert.deepEqual(Object.keys(replay).sort(),['id','type']);
  const after=await A.event(before.cursor);
  assert.equal(after.type,'message.saved');
  const at=(await A.api('projection')).cursor;
  await A.command(cmd('project.create',{name:'bad',members:[{id:'m',name:'bad',provider:'x'},{id:'m',name:'dup',provider:'x'}]}),400);
  assert.equal((await A.api('projection')).cursor,at);
  const duplicate=spawnSync(build===process.cwd()?process.execPath:join(build,'node.exe'),['src/host/index.mjs'],{cwd:build,encoding:'utf8',windowsHide:true,
    env:{...process.env,SPIKE_ROOT:process.cwd(),SPIKE_DATA:run.data},timeout:7000});
  assert.notEqual(duplicate.status,0);
  assert.match(duplicate.stderr,/database is locked|SQLITE_BUSY/i);
  report.writer={pid:duplicate.pid,exit:duplicate.status,reason:'database is locked',rollbackCursor:at};
  const path=join(run.data,'ledger.sqlite');
  const db=new DatabaseSync(path,{readOnly:true});
  report.commandRows=db.prepare('SELECT count(*) AS n FROM command_receipts WHERE requestId=?').get(same.requestId).n;
  assert.equal(report.commandRows,1);
  report.queueTables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%queue%'").all().map(r=>r.name);
  // Revision metadata serializes concurrent reorder requests. Only queue carries pending work.
  report.queueMetadata=db.prepare('PRAGMA table_info(queue_revisions)').all().map(r=>r.name);
  assert.deepEqual(report.queueMetadata,['threadId','revision']);
  assert.deepEqual(report.queueTables.sort(),['queue','queue_revisions']);
  report.jobStores=db.prepare("SELECT DISTINCT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c "+
    "WHERE m.type='table' AND c.name IN ('sourceId','targets') GROUP BY m.name HAVING COUNT(*)=2").all().map(r=>r.name);
  assert.deepEqual(report.jobStores,['queue']);
  db.close();
  report.walBytes=statSync(path+'-wal').size;
  assert.ok(report.walBytes>0);
  await run.stop(true);
  report.after=await run.start();
  assert.notEqual(report.after.pid,user.pid);
  assert.deepEqual(await A.command(same),saved);
  assert.equal((await A.api(read)).thread.messages.length,1);
  report.restartRevoked=operator('mcp',mcp,request,undefined,true);
  report.sse={after,revokedReplay:replay,afterCrash:await A.event(before.cursor)};
  assert.deepEqual(report.sse.afterCrash,after);
  for(let n=0;n<257;n++) await A.command(cmd('message.send',{threadId:third.threadId,text:'cursor-'+n}));
  report.sse.expired=await A.event(at);
  const restored=await A.api('projection?threadId='+third.threadId);
  assert.equal(report.sse.expired.type,'projection.reset');
  assert.equal(report.sse.expired.id,restored.cursor);
  assert.equal(restored.thread.messages.length,257);
  report.rebuiltCount=restored.thread.messages.length;
  assert.equal((await A.api(read)).thread.messages.length,1);
  report.verdict='PASS';
  proof(join(run.out,'transport.json'),report);
  console.log('a: PASS',report.after.pid,report.sse.expired);
} finally {await run.stop()}
