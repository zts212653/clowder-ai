import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createKernel } from '../src/kernel/index.mjs';
import * as ui from '../src/web/message-info.js';

const cases=[
  ['served','服务端报告'],['session','会话确认'],['requested','仅请求'],['configured','仅配置'],['other','来源未知'],
];
test('C11/C14 model evidence survives both streaming and settlement, then a ledger restart', async t=>{
  const dbPath=join(mkdtempSync(join(process.env.TEMP,'m32-model-')),'ledger.sqlite');
  let invokeIndex=0;
  const invoke=async({onEvent})=>{
    const [modelSource]=cases[invokeIndex++];
    const model='test-'+modelSource;
    onEvent({type:'model',model,result:modelSource});
    return {text:'ok',model,modelSource};
  };
  let kernel=createKernel({dbPath,invoke});
  t.after(()=>kernel.close());
  const write=(type,item)=>kernel.command('actor',{requestId:randomUUID(),type,...item});
  const {threadId}=write('project.create',{name:'来源核验',members:[
    {id:'member',name:'member',provider:'test',accountId:'test',carrier:'cli'}]});
  for (const [text] of cases){
    write('message.send',{text,threadId});
    await setImmediate();
  }
  kernel.close();
  kernel=createKernel({dbPath,invoke});
  const rows=kernel.snapshot('actor',threadId).messages.filter(m=>m.role==='assistant');
  assert.equal(rows.length,cases.length);
  for (const [i,[source]] of cases.entries()) {
    const row=rows[i];
    assert.equal(row.status,'completed');
    assert.equal(row.model,'test-'+source);
    const expected=source==='other'?'unknown':source;
    assert.equal(row.modelSource,expected);
    const modelEvents=row.events.filter(e=>e.type==='model');
    assert.ok(modelEvents.length>0 && modelEvents.every(e=>e.modelSource===expected));
  }
});
test('C11/C14 UI labels distinguish provider, session, request, config and missing evidence',()=>{
  for(const [source,label] of cases){
    assert.equal(ui.modelLabel(source),label);
  }
  assert.equal(ui.modelLabel(undefined),'来源未知');
});
