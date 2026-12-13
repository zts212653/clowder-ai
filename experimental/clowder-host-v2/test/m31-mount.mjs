import {runRoot,proof} from './m31-harness.mjs';
import {verify,installAndVerify,issue,denyAndRead,route} from './m31-tools.mjs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
const run=runRoot('install');
const report={start:await run.start()};
try {
  const panels=await installAndVerify(run,report);
  const sessions=await issue(run,report);
  await denyAndRead(sessions,panels,report);
  const {owner,threadId}=sessions;
  const bootstrap=()=>owner.api(route(panels.center,threadId,'feedback/panel'),{input:{op:'bootstrap',resume:true}});
  const form=await bootstrap();
  assert.ok(form.result,form.error);
  report.viewKeys=Object.keys(form.result);
  await run.manage('disable',{id:panels.side.id});
  verify('side-disabled');
  assert.ok((await bootstrap()).result);
  await owner.api(route(panels.side,threadId),null,403);
  await run.manage('enable',{id:panels.side.id});
  verify('side-enabled');
  const {result}=await owner.api(route(panels.side,threadId,'api'),{op:'snapshot',threadId});
  assert.equal(result.item.fingerprint,sessions.latest.fingerprint);
  await run.manage('disable',{id:panels.center.id});
  await run.manage('disable',{id:panels.side.id});
  verify('both-disabled');
  assert.deepEqual(await owner.api('panels'),[]);
  await run.stop();
  report.restart=await run.start();
  assert.deepEqual(await owner.api('panels'),[]);
  assert.equal((await owner.api('projection?threadId='+threadId)).thread.messages[0].id,report.tools.messageId);
  report.historyReadable=true;
  report.verdict='PASS';
  console.log(report.verdict,report.readBack,report.rejections.length,report.denied.length);
} catch (e) {report.failure=e.stack;throw e}
finally {proof(join(run.out,'report.json'),report);await run.stop();verify('after-restart');}
