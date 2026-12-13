import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {syncBuiltinESMExports} from 'node:module';
import {Worker} from 'node:worker_threads';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import processes from 'node:child_process';
import {createNativePort} from '../src/plugins/native.mjs';

for(const broken of [false,true])test('worker shutdown waits for native exit, throwing stop hook='+broken, {timeout:12000}, async t=>{
  const dataPath=mkdtempSync(join(process.env.TEMP,'probe-exit-'));
  const entry=join(dataPath,'probe.mjs');
  writeFileSync(entry,`export default {create:()=>({start:()=>({stop(){if(${broken})throw Error('stop refused')},actions:{
    'demo.detect':(_,ctx)=>ctx.nativeRuntime.inspect(),
    'demo.openSession'(){},'demo.startTurn'(){},'demo.cancel'(){},'demo.release'(){}
  }})})}`);
  const pkg={entry,tools:[],routes:[],adapters:[{id:'demo',contextCarrier:'print_sdk',
    launchPlan:[{action:'startTurn',carrier:'cli',executable:{nativeInput:{command:'demo'}}}]}]};
  const env={HOME:dataPath,TEMP:dataPath,TMP:dataPath,TMPDIR:dataPath,SystemRoot:process.env.SystemRoot,
    SPIKE_EXEC_JSON:JSON.stringify({demo:[process.execPath,'-e','setTimeout(()=>{},5000)','--']})};
  const worker=new Worker(new URL('../src/plugins/worker.mjs',import.meta.url),{workerData:{pkg,dataPath},env,execArgv:[]});
  t.after(()=>worker.terminate());
  const events=[];
  const done=Promise.withResolvers();
  worker.on('error',done.reject);
  worker.on('message',({id,event,error})=>{
    if(event)events.push(event);
    if(id==='load'){
      if(error)return done.reject(Error(error));
      worker.postMessage({op:'detect',id:'job',payload:{id:'demo',carrier:'cli'}});
    }
    if(event?.kind==='native.spawn'){
      worker.postMessage({op:'abort',id:'job'});
      worker.postMessage({op:'stop',id:'stop'});
    }
    if(id==='stop')done.resolve({receipts:events.slice(),error});
  });
  worker.postMessage({op:'start',id:'load'});
  const {receipts,error}=await done.promise;
  assert.equal(error,broken?'stop refused':undefined);
  assert.deepEqual(receipts.filter(e=>e.pid).map(e=>e.kind),['native.spawn','native.terminate','native.exit']);
  assert.ok(receipts[0].pid>0&&receipts[0].pid!==process.pid);
  assert.equal(new Set(receipts.filter(e=>e.pid).map(e=>e.pid)).size,1);
});

test('app_server writes report the exact helper PID for the primary turn and its one live input',async t=>{
  const folder=mkdtempSync(join(process.env.TEMP,'pid-'));
  const old=process.env.SPIKE_EXEC_JSON;
  t.after(()=>{ if(old)process.env.SPIKE_EXEC_JSON=old; else delete process.env.SPIKE_EXEC_JSON; });
  process.env.SPIKE_EXEC_JSON=JSON.stringify({demo:[process.execPath]});
  writeFileSync(join(folder,'helper.mjs'),"process.stdout.write(process.pid+'\\n');process.stdin.pipe(process.stdout)");
  const signal=AbortSignal.timeout(6000);
  const events=[];
  const adapter={contextCarrier:'exec_json',launchPlan:[{action:'openSession',id:'demo-helper',carrier:'app_server',args:[],
    executable:{source:'packageNode',command:'helper.mjs',nativeInput:{command:'demo'}}}]};
  const port=createNativePort({pkg:{folder},adapter,signal,event:e=>events.push(e),payload:{workspace:folder,carrier:'app_server'}});
  const child=await port.openProcess({});
  const read=Array.fromAsync(child.stdout);
  const calls=[{method:'turn/start',params:{model:'fixture'}},{method:'turn/steer',params:{clientUserMessageId:'extra'}}];
  for(const call of calls)await child.write(Buffer.from(JSON.stringify(call)+'\n'));
  await child.endInput();
  const [pid,...sent]=Buffer.concat(await read).toString().trim().split('\n');
  assert.deepEqual(sent.map(s=>JSON.parse(s)),calls);
  assert.notEqual(Number(pid),process.pid);
  const transmitted=events.filter(e=>['native.turn','native.input'].includes(e.kind));
  assert.deepEqual(transmitted.map(e=>[e.kind,e.pid]),[['native.turn',Number(pid)],['native.input',Number(pid)]]);
  assert.equal(transmitted[1].deliveryId,'extra');
});

test('One active process gets one termination even when abort and adapter release arrive together',async t=>{
  const folder=mkdtempSync(join(process.env.TEMP,'once-'));
  const old=process.env.SPIKE_EXEC_JSON;
  const events=[];
  let stopped=0;
  // Both process APIs are simulated, so no actual OS signal is sent.
  const child=Object.assign(new EventEmitter(),{pid:321,exitCode:null,signalCode:null,stdin:new PassThrough(),
    stderr:new PassThrough(),stdout:new PassThrough(),kill(){stopped++;}});
  const start=t.mock.method(processes,'spawn',()=>child);
  const end=t.mock.method(processes,'spawnSync',()=>{stopped++;return {status:0};});
  syncBuiltinESMExports();
  t.after(()=>{
    start.mock.restore();end.mock.restore();syncBuiltinESMExports();
    if(old)process.env.SPIKE_EXEC_JSON=old;
    else delete process.env.SPIKE_EXEC_JSON;
  });
  process.env.SPIKE_EXEC_JSON=JSON.stringify({fixture:[process.execPath]});
  const controller=new AbortController();
  const adapter={contextCarrier:'print_sdk',launchPlan:[{action:'startTurn',id:'test',carrier:'cli',args:[],
    executable:{source:'packageNode',command:'client.mjs',nativeInput:{command:'fixture'}}}]};
  const api=createNativePort({pkg:{folder},adapter,signal:controller.signal,event:e=>events.push(e),
    payload:{workspace:folder,carrier:'cli'}});
  const running=await api.openProcess({planId:'test'});
  controller.abort();
  const release=running.terminate();
  child.emit('exit',1);
  child.emit('close',1);
  await release;
  assert.equal(stopped,1);
  assert.equal(events.filter(e=>e.kind==='native.terminate').length,1);
});
test('C11 preparation alone does not prove a session or upstream model',async()=>{
  const plan={action:'startTurn',id:'setup',carrier:'cli',executable:{source:'packageNode',nativeInput:{command:'x'}}};
  for(const model of [undefined,'requested']){
    const observed=[];
    const port=createNativePort({pkg:{},adapter:{contextCarrier:'print_sdk',launchPlan:[plan]},event(){},
      observed:e=>observed.push(e),payload:{carrier:'cli',model,instructions:'scope'}});
    await port.recordPreparedInput({nativeInstructions:'scope',nativeModel:model??'default'});
    assert.equal(observed[0].result,model?'requested':'configured');
  }
});
