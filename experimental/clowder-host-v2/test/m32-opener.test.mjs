import assert from 'node:assert/strict';
import { mkdtempSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import processes from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { createNativePort } from '../src/plugins/native.mjs';

// One-shot openSession helpers report a complete identity and exit. A descendant
// keeping an inherited stream must not delay the first real turn.
test('C18 native session check delivers all records on direct exit with inherited streams', async t=>{
  const folder=mkdtempSync(join(process.env.TEMP,'client-open-'));
  writeFileSync(join(folder,'identity.mjs'),[
    "process.stdout.write('{\"kind\":\"identity\",\"status\":\"ready\"}\\n');",
    "process.stdout.write('{\"kind\":\"second\"}\\n',()=>process.exit(0));",
  ].join('\n'));
  // Keep only piped output handles open after a genuine, successful child exit.
  // Windows handle inheritance is non-deterministic, so simulate the missing EOF too.
  const spawn=processes.spawn;
  const injector=t.mock.method(processes,'spawn',(command,args,options)=>{
    const child=spawn(command,args,options);
    if (!child.stdout) return child;
    const held=new PassThrough();
    child.stdout.pipe(held,{end:false});
    child.stdout=held;
    const emit=child.emit.bind(child);
    child.emit=(name,...data)=>{
      if (name!=='close') return emit(name,...data);
      setTimeout(()=>{held.end();emit(name,...data);},2600);
      return true;
    };
    return child;
  });
  syncBuiltinESMExports();
  t.after(()=>{injector.mock.restore();syncBuiltinESMExports();});
  const old=process.env.SPIKE_EXEC_JSON;
  t.after(()=>{
    if (old) process.env.SPIKE_EXEC_JSON=old;
    else delete process.env.SPIKE_EXEC_JSON;
  });
  process.env.SPIKE_EXEC_JSON=JSON.stringify({fixture:[process.execPath]});
  const declaration={carrier:'cli',mode:'normal',args:[],
    executable:{source:'packageNode',command:'identity.mjs',nativeInput:{command:'fixture'}}};
  const adapter={contextCarrier:'print_sdk',launchPlan:[
    {...declaration,id:'verify',action:'openSession'},
    {...declaration,id:'turn',action:'startTurn'},
  ]};
  const events=[];
  const port=createNativePort({pkg:{folder},adapter,signal:AbortSignal.timeout(8000),
    payload:{workspace:folder,carrier:'cli'},event:e=>events.push({...e,at:performance.now()})});
  const child=await port.openProcess({planId:'verify'});
  await child.endInput();
  const [frames,exit]=await Promise.all([Array.fromAsync(child.stdout),Array.fromAsync(child.exit),Array.fromAsync(child.stderr)]);
  await child.terminate();
  assert.equal(exit[0].code,0);
  assert.deepEqual(Buffer.concat(frames).toString().trim().split('\n').map(line=>JSON.parse(line).kind),['identity','second']);
  const elapsed=Math.round(performance.now()-events.find(e=>e.kind==='native.exit').at);
  t.diagnostic('native.exit to verified complete response in '+elapsed+' ms');
  assert.ok(elapsed<1600,'OpenSession blocked on inherited pipe EOF');
});
