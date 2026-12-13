import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { createKernel } from '../src/kernel/index.mjs';
import { directive } from '../src/kernel/council-protocol.mjs';
const plain='依据是否充分？';
const suffix='<council>{"action":"question","targets":["b"],"text":"追问"}</council>';
const inline=plain+suffix;
const legal=plain+'\n'+suffix;
const ask='请核对\n<council>{"action":"ask","targets":["b","c"],"text":"分别核验"}</council>';
function room(t){
  const calls=[];
  const kernel=createKernel({dbPath:':memory:',invoke(input){
    const {promise,resolve}=Promise.withResolvers();
    calls.push({...input,resolve});
    return promise;
  }});
  t.after(()=>kernel.close());
  const owner='operator';
  const members=['a','b','c','d'].map(id=>({id,name:'成员'+id,provider:'test',carrier:'cli',accountId:id}));
  const {threadId}=kernel.command(owner,{type:'project.create',requestId:randomUUID(),name:'诊断',members});
  const write=(type,body={})=>kernel.command(owner,{requestId:randomUUID(),threadId,type,...body});
  const read=()=>kernel.snapshot(owner,threadId);
  const task=()=>read().council.tasks[0];
  const inbox=()=>kernel.projection(owner).inbox.items;
  const archive=input=>kernel.archive(owner,threadId,input);
  const reply=async(i,text)=>{assert.ok(calls[i]);calls[i].resolve({text});await setImmediate();};
  const start=async()=>{
    write('discussion.start',{leaderId:'a',targets:['b','c'],text:'验证讨论'});
    await reply(0,ask);
    assert.deepEqual(calls.map(q=>q.member.id),['a','b','c']);
  };
  return {calls,write,read,task,inbox,archive,reply,start};
}

test('an inline question is prose for task, branch and summary, and raw in evidence',async t=>{
  const f=room(t);await f.start();
  const id=f.calls[2].deliveryId;
  await f.reply(2,inline);
  const step=f.read();
  const event=f.task().history.find(e=>e.responseId===id);
  const branch=f.task().branches.find(b=>b.responseId===id);
  assert.equal(event.action,undefined);
  assert.equal(event.targets,undefined);
  assert.equal(branch.status,'completed');
  assert.equal(f.calls.length,3);
  assert.equal(step.messages.find(m=>m.id===id).text,inline);
  await f.reply(1,'我的依据');
  assert.match(f.calls[3].text,/协作阶段 summary/);
  const facts=JSON.parse(f.calls[3].text.split('\n\n').find(line=>line.startsWith('[{')));
  await f.reply(3,'完成汇总');
  assert.equal(f.task().status,'completed');
  assert.equal(f.read().queue.items.length,0);
  assert.equal(f.task().history.filter(e=>e.type==='dispatch'&&e.stage==='answer').length,0);
  assert.equal(f.read().council.tasks.length,1);
  assert.equal(f.calls.length,4);
  assert.ok(!f.inbox().some(e=>e.text.includes(suffix)));
  assert.equal(f.archive({type:'replay'}).messages.find(r=>r.id===id).text,inline);
  assert.equal(f.archive({type:'search',query:'追问'}).messages.find(r=>r.id===id).text,inline);
  assert.equal(f.archive({type:'export'}).items.find(r=>r.messageId===id).text,inline);
  assert.equal(f.archive({type:'selection',items:[{kind:'cli',messageId:id,start:plain.length,end:inline.length}]}).items[0].text,suffix);
  assert.deepEqual([branch.text,event.text,step.preview,step.progress.find(m=>m.id===id).text,facts.find(r=>r.id===id).text],
    Array(5).fill(plain));
});
test('a malformed command in a final summary cannot enter a receipt or trigger a question',async t=>{
  const f=room(t);await f.start();
  await f.reply(1,'一');await f.reply(2,'二');await f.reply(3,inline);
  assert.equal(f.calls.length,4);
  assert.equal(f.task().status,'completed');
  assert.equal(f.task().history.findLast(e=>e.type==='response').action,undefined);
  assert.deepEqual([f.inbox().find(i=>i.type==='receipt').text,f.task().history.at(-1).text,f.read().preview],[plain,plain,plain]);
});
test('progress and preview mask every partial tag, and keep the underlying stream intact',async t=>{
  const f=room(t);await f.start();
  const {deliveryId:id,onDelta}=f.calls[2];
  onDelta(plain);
  for(const ch of suffix){
    onDelta(ch);
    const state=f.read();
    assert.equal(state.preview,plain);
    assert.equal(state.progress.find(p=>p.id===id).text,plain);
  }
  assert.equal(f.read().messages.find(m=>m.id===id).text,inline);
});
test('compressed history, resume and explicit references use readable assistant replies, never rewriting user input',async t=>{
  const f=room(t);await f.start();
  const id=f.calls[2].deliveryId;
  await f.reply(2,inline);await f.reply(1,'完成');await f.reply(3,'汇总');
  f.write('session.compress',{memberId:'c'});
  const compressed=f.read().summaries.at(-1).text;
  const {messageId}=f.write('message.send',{text:inline,targets:['c'],references:[id],replyTo:id});
  const packet=f.calls[4];
  assert.equal(packet.text,inline);
  await f.reply(4,'收到');
  f.write('message.send',{text:'下一步',targets:['c'],references:[messageId],replyTo:messageId});
  assert.equal(f.calls[5].context.references[0].text,inline);
  assert.equal(f.calls[5].context.replyTo.text,inline);
  assert.deepEqual([packet.context.references[0].text,packet.context.replyTo.text], [plain,plain]);
  assert.ok(compressed.includes(plain)&&!compressed.includes(suffix));
  assert.equal(packet.context.resume,compressed);
});
test('stripping precedes preview and summary limits, including unpunctuated headings',async t=>{
  for(const lead of ['问题是否会超支','### **是否会超支**','甲'.repeat(115)+'？','乙'.repeat(211)+'！']){
    const f=room(t);
    f.write('message.send',{text:'生成答复',targets:['a']});
    await f.reply(0,lead+suffix);
    f.write('session.compress',{memberId:'a'});
    assert.equal(f.read().preview,lead.slice(0,120));
    assert.equal(f.read().progress.at(-1).text,lead);
    assert.ok(f.read().summaries.at(-1).text.endsWith(lead));
  }
});
test('ordinary Unicode previews and compressed summaries preserve code points around angle brackets',async t=>{
  const f=room(t);
  const raw='范围 < 100，'+ '🌳'.repeat(226);
  f.write('message.send',{text:'截断检查',targets:['a']});
  await f.reply(0,raw);
  f.write('session.compress',{memberId:'a'});
  assert.equal(f.read().preview,Array.from(raw).slice(0,120).join(''));
  assert.ok(f.read().summaries.at(-1).text.endsWith(Array.from(raw).slice(0,220).join('')));
});
test('quoted examples, fenced code and ordinary text remain literal',async t=>{
  const f=room(t);
  for(const text of ['> '+inline,'示例\n    '+inline,'\x60'+inline+'\x60','~~~\n'+inline+'\n~~~','~~~\n'+inline,
    '“'+inline+'”','如下：'+suffix,inline+' 后面有文字','如何理解<council>标签？','这里是示例。<council>{"key":1}</council>',
    'The tag is '+suffix,'一段普通文字。<c','直接写出 <council>','正常文字',legal,
    '定义<council>{"key":"value"}\n请保留下文。','定义<council>{"action":"example"}\n还有说明。']){
    f.write('message.send',{text:'显示引用',targets:['a']});
    await f.reply(f.calls.length-1,text);
    assert.equal(f.read().preview,text);
    assert.equal(f.read().progress.at(-1).text,text);
  }
});
test('completed comparisons carry their status through previews and the trash view',async t=>{
  const f=room(t);
  f.write('message.send',{text:'比较',targets:['a']});
  const text='比较条件 x<c';
  await f.reply(0,text);
  const answer=f.read().messages.at(-1);
  assert.equal(f.read().previewStatus,'completed');
  f.write('message.trash',{messageId:answer.id});
  const item=f.read().trash.find(m=>m.id===answer.id);
  assert.deepEqual([item.status,item.text],['completed',text]);
});
test('a relay and mentions receive prose only, never a synthetic mention from a tail',async t=>{
  const f=room(t);
  f.write('message.send',{targets:['b','c'],relay:true,text:'接力'});
  await f.reply(0,inline.replace('追问','请 @我 核验'));
  assert.equal(f.calls.length,2);
  assert.ok(f.calls[1].text.endsWith(plain));
  assert.equal(f.inbox().filter(e=>e.type==='mention').length,0);
  await f.reply(1,'请 @我 核验。'+suffix);
  assert.deepEqual(f.inbox().filter(e=>e.type==='mention').map(e=>e.text),['请 @我 核验。']);
});
test('a concurrent group reply loses only its attached control suffix in summary context',async t=>{
  const f=room(t);await f.start();
  f.write('message.send',{targets:['a','b'],text:inline});
  await f.reply(3,inline);
  await f.reply(1,'分支一');
  await f.reply(4,inline);
  await f.reply(2,'分支二');
  assert.deepEqual(f.calls[5].groupReplies.map(r=>r.text),[inline,plain,plain]);
  assert.equal(f.calls[5].member.id,'a');
});
test('only valid separate final line launches the question, not quotes, fences or echoed source',async t=>{
 assert.equal(directive(inline),undefined);
 assert.equal(directive(legal,suffix),undefined);
 assert.equal(directive('> '+suffix),undefined);
 assert.equal(directive('~~~\n'+suffix+'\n~~~'),undefined);
 assert.equal(directive(legal+'\n只是举例'),undefined);
 assert.equal(directive(legal).action,'question');
 const f=room(t);await f.start();
 await f.reply(1,'一');await f.reply(2,legal);
 assert.equal(f.calls.length,4);
 assert.equal(f.calls[3].member.id,'b');
 assert.match(f.calls[3].text,/协作阶段 answer/);
 assert.equal(f.task().history.filter(e=>e.type==='dispatch'&&e.stage==='answer').length,1);
 await f.reply(3,'答复');await f.reply(4,'最终结论');await f.reply(5,'已汇总');
 assert.equal(f.calls.length,6);
 assert.equal(f.task().status,'completed');
});
test('inline handoff cannot advance workflow and an inline lead cannot invite a member',async t=>{
 const f=room(t);
 f.write('workflow.start',{designerId:'a',implementerId:'b',reviewerId:'c',testerId:'d',text:'设计算法'});
 await f.reply(0,'完成设计？<council>{"action":"handoff","text":"执行设计"}</council>');
 assert.equal(f.task().status,'blocked');assert.equal(f.calls.length,1);
 const g=room(t);
 g.write('discussion.start',{leaderId:'a',targets:['b','c'],text:'比较'});
 await g.reply(0,ask.replace('\n','？'));
 assert.equal(g.task().status,'blocked');assert.equal(g.calls.length,1);
});
test('a final inline branch triggers summary only, even when copied from user input',async t=>{
 for(const [goal,answer] of [['按要求核验',inline],['这里是原样引用 '+suffix,legal]]){
   const f=room(t);
   f.write('discussion.start',{leaderId:'a',targets:['b','c'],text:goal});
   await f.reply(0,ask);
   await f.reply(1,'先回答');
   const id=f.calls[2].deliveryId;
   await f.reply(2,answer);
   const related=f.task().history.filter(e=>e.sourceId===id&&e.type==='dispatch');
   assert.deepEqual(related.map(e=>[e.stage,e.targets]),[['summary',['a']]]);
   assert.equal(f.task().history.find(e=>e.responseId===id).action,undefined);
   await f.reply(3,'已完成汇总');
   assert.equal(f.calls.length,4);
   assert.equal(f.task().status,'completed');
   assert.equal(f.read().queue.items.length,0);
 }
});
