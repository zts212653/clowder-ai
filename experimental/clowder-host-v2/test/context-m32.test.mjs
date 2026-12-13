import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { createKernel } from '../src/kernel/index.mjs';
import { correction } from '../src/kernel/compose.mjs';
import { prepareContext } from '../src/plugins/context.mjs';

test('C16 the current human directive is distinct from quoting a correction or an arbitrary input field',()=>{
  assert.equal(correction('@bob 星星罐子').stop,true);
  assert.equal(correction('纠偏：数学之美：回到目标').instruction,correction('第一性原理').instruction);
  for(const text of ['提到「星星罐子」','星星罐子是什么意思？','引用：脚手架','> 补锅匠','“汉弗莱喵”']){
    assert.equal(correction(text),undefined);
  }
  for(const name of ['脚手架','补锅匠','四象限','unknown-first','防弹内裤','汉弗莱喵'])assert.ok(correction(name).instruction);
});

test('C16 clipping retains the project rule and sources, optional hook has a bounded lifetime',async()=>{
  const scope={threadId:'one',projectId:'alpha',context:{rules:'project-alpha',correction:correction('补锅匠'),
    references:[{id:'r',text:'R'.repeat(30000)}]}};
  const file={name:'readme.txt',text:'F'.repeat(42000)};
  const result=await prepareContext({...scope,contextHook:async({signal})=>{
    await wait(100,null,{signal});
    return 'late output';
  }},[file],8);
  assert.equal(result.clipped,2);
  assert.match(result.preamble,/L0.*\n.*project-alpha\n.*补锅匠/);
  assert.doesNotMatch(result.preamble,/late output/);
  assert.ok(result.sources.some(s=>s.skipped==='timeout'));
  assert.ok(result.preamble.length<17000);
  assert.equal(scope.context.references[0].text.length,30000);
  const next=await prepareContext({...scope,contextHook:async({threadId})=>'focus-'+threadId},[]);
  assert.match(next.preamble,/focus-one/);
  assert.ok(next.sources.some(s=>s.kind==='hook'&&s.digest?.length===64));
  const other=await prepareContext({projectId:'beta',context:{}},[]);
  assert.doesNotMatch(other.preamble,/project-alpha|focus-one|补锅匠/);
  const controller=new AbortController();
  controller.abort();
  await assert.rejects(prepareContext({...scope,signal:controller.signal},[]),{name:'AbortError'});
});

test('C16 operator emergency phrase cancels in-flight and queued work, keeps plain quotations inert',async t=>{
  const live=[];
  const k=createKernel({dbPath:':memory:',invoke:input=>{live.push(input);return new Promise(()=>{});}});
  t.after(()=>k.close());
  const send=(args)=>k.command('one',{requestId:randomUUID(),...args});
  const {threadId}=send({type:'project.create',name:'project',members:[{id:'a',name:'a',provider:'example'}]});
  const message=text=>send({threadId,type:'message.send',text});
  message('请讨论「星星罐子」的字面含义');
  message('待发');
  assert.equal(live.length,1);
  assert.equal(live[0].context.correction,undefined);
  const stopped=message('星星罐子');
  assert.ok(stopped.halted && live[0].signal.aborted);
  assert.equal(live.length,1);
  live[0].onDelta('不得入账');
  await wait(5);
  const ready=k.snapshot('one',threadId);
  assert.equal(ready.messages.at(-1).text,'星星罐子');
  assert.ok(!ready.messages.some(r=>r.status==='running'||r.text==='不得入账'));
  message('汉弗莱喵');
  assert.equal(live[1].context.correction.word,'汉弗莱喵');
});

test('C16 the excerpt budget counts escaped text and preserves the exact source digest',async()=>{
  const sha=value=>createHash('sha256').update(value).digest('hex');
  const full='数据'+'\t\0"\n'.repeat(9000);
  const directive=correction('补锅匠');
  const doc=await prepareContext({context:{correction:directive,rules:'active'}},[{id:'f',text:full}]);
  assert.ok(doc.preamble.length<17000);
  const excerpt=JSON.parse(doc.preamble.split('参考资料 ')[1]);
  assert.equal(doc.clipped,1);
  assert.ok(excerpt.text.endsWith('[已截断]'));
  assert.equal(doc.sources.find(s=>s.kind==='file').digest,sha(full));
  assert.equal(doc.sources.find(s=>s.kind==='correction').digest,sha(directive.instruction));
  const second=await prepareContext({context:{},contextHook:async()=>''},[{text:'🧪'.repeat(9000)}]);
  assert.equal(second.sources.find(s=>s.kind==='hook').skipped,'empty');
  assert.ok(JSON.parse(second.preamble.split('参考资料 ')[1]).text.isWellFormed());
});
