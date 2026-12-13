import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { receipts, sha, until } from './m32-harness.mjs';
import {gameChoice,hasTotal,waterNotice} from '../scripts/m33-evidence.mjs';

export async function followup({ page, report, q, observe, action, shot, send, state, user, persist }) {
  const leader='claude-code';
  const budget=randomInt(76,96);
  const title='小组 '+report.nonce+' 计划周六四人去公园野餐，四人合计预算 '+budget+' 元，可能下雨。'+
    '请青竹邀请南星和深海，分别讨论买什么、下雨怎么办，彼此追问后由青竹汇总。'+
    '最终给一份含四人总预算（阿拉伯数字）、甲乙丙丁具体分工、雨天预案、讨论期间追加的三人各自游戏建议（保留游戏原名）的短通知。每人尽量简短。';
  await q('#discuss').click();
  await q('#discussion-dialog [name=leaderId]').selectOption(leader);
  for(const id of ['codex','dsh'])await q('#discussion-dialog input[value="'+id+'"]').check();
  await q('#discussion-dialog [name=text]').fill(title);
  const work=await observe('discussion.start',action(q('#discussion-dialog'),'discussion.start'));
  Object.assign(report,{budget,start:work});
  await q('#live-actions [data-turn="'+work.turnId+'"][data-status=running]').waitFor();
  await q('#text').fill('再问大家一个问题。各自推荐一个零成本小游戏，只用「」括住游戏名回复，不用提问。');
  report.route=await q('#route').innerText();
  await shot('01-mixed');
  const extra=await observe('message.send',q('#send'));
  assert.deepEqual([...extra.targets].sort(),[leader,'codex','dsh']);
  report.group=extra;
  const end=await until(async()=>{
    const s=await state();
    const task=s.council.tasks.find(t=>t.id===work.taskId);
    const replies=s.messages.filter(m=>m.role==='assistant'&&m.turnId===extra.turnId);
    if(!report.alongside&&replies.filter(m=>m.status==='completed').length===3) {
      report.alongside=task.status;
      await shot('02-games');
    }
    return task.status==='running'?null:{task,s,replies};
  },'discussion and follow-up',360);
  const {task,s,replies}=end;
  report.summary=task.sourceId;
  report.discussion={stage:task.stage,status:task.status,leader:task.leaderId,responded:replies.map(m=>m.id)};
  assert.equal(task.status,'completed');
  assert.equal(task.stage,'summary');
  const summary=s.messages.find(m=>m.id===task.sourceId);
  assert.equal(summary.memberId,leader);
  assert.equal(s.messages.at(-1).id,summary.id);
  assert.ok(task.branches.length===2&&task.branches.every(b=>b.status==='completed'));
  assert.equal(replies.length,3);
  assert.ok(replies.every(m=>m.status==='completed'));
  await q('#stop').waitFor({state:'hidden'});
  await user(summary.id).waitFor();
  await shot('03-summary');
  const context=receipts().find(e=>e.deliveryId===summary.id&&e.kind==='agent.context');
  report.groups=context.sources.filter(s=>s.kind.startsWith('group-'));
  assert.deepEqual(report.groups.map(s=>s.id),[extra.messageId,...replies.map(m=>m.id)]);
  const body=async id=>(await user(id).locator(':scope > :is(p,ol,ul,pre,blockquote,h3,h4,h5,h6)').allInnerTexts()).join('\n');
  report.seen=await body(summary.id);
  const games=replies.map(r=>gameChoice(r.text).name);
  report.choices=replies.map(r=>{
    const {name,sha256,digest}=gameChoice(r.text);
    return {member:r.memberId,id:r.id,sha256,digest,chars:name.length,received:summary.text.includes(name)&&report.seen.includes(name)};
  });
  const protocol=/<\/?council>|DSML|file_path|<\|tool/iu;
  assert.doesNotMatch(await q('#messages').innerText(),protocol);
  const references=()=>q('#sources [data-reference]').evaluateAll(els=>els.map(el=>el.dataset.reference));
  const privacy=q('#private-to');
  await privacy.selectOption(leader);
  await q('#sources [data-reference]').nth(1).waitFor();
  report.cited=await references();
  assert.deepEqual(report.cited,[work.messageId,summary.id]);
  await shot('04-citations');
  await q('#sources [data-reference]').first().click();
  assert.deepEqual(await references(),[summary.id]);
  await privacy.selectOption('codex');
  assert.deepEqual(await references(),[]);
  await privacy.selectOption(leader);
  assert.deepEqual(await references(),report.cited);
  report.private=[];
  for(const text of [
    '只发我一段能复制给四人的中文通知，沿用原题总预算，写明四人合计多少元、会上提过的小游戏（至少写一个原名）、甲乙丙丁分工及雨天安排，数字用阿拉伯数字。150字内。',
    '请用一段可转发的短通知再说一次，保留原总预算（阿拉伯数字、四人合计多少元）、甲乙丙丁分工和下雨预案，加一句提醒带水。只回复中文通知。'
  ]) {
    const sent=await send(text);
    assert.deepEqual(sent.targets,[leader]);
    const {request,answer}=await until(async()=>{
      const view=await state();
      const answer=view.messages.find(m=>m.sourceId===sent.messageId);
      if(answer&&!['running','backoff'].includes(answer.status))return {answer,request:view.messages.find(m=>m.id===sent.messageId)};
    },'private notice',190);
    const n=report.private.length;
    const step={id:sent.messageId,reply:answer.id,privateTo:answer.privateTo,status:answer.status,
      references:request.references,followUpFrom:request.followUpFrom,sha256:sha(answer.text),chars:answer.text.length,
      budget:hasTotal(answer.text,budget),assigned:[...'甲乙丙丁'].every(ch=>answer.text.includes(ch)),rain:answer.text.includes('雨'),
      hasProtocol:protocol.test(answer.text),error:answer.error};
    report.private.push(step);
    persist();
    assert.equal(answer.status,'completed',answer.error??'private answer failed');
    await q('#messages [data-message="'+answer.id+'"][data-status=completed]').waitFor();
    assert.equal(answer.privateTo,leader);
    assert.deepEqual(request.references,n?[]:report.cited);
    assert.equal(request.followUpFrom,n?undefined:summary.id);
    const rendered=await body(answer.id);
    step.visible=[answer.text,rendered].every(str=>hasTotal(str,budget)&&[...'甲乙丙丁雨'].every(ch=>str.includes(ch))
      &&(n?waterNotice.test(str):games.some(name=>name&&str.includes(name))));
    assert.doesNotMatch(await user(answer.id).innerText(),protocol);
    await shot('0'+(5+n)+'-private');
  }
  const before=await state();
  await page.reload({waitUntil:'domcontentloaded'});
  await user(report.private.at(-1).reply).waitFor();
  report.afterRefresh=await privacy.inputValue();
  assert.equal(report.afterRefresh,leader);
  assert.equal(await q('#text').inputValue(),'');
  assert.deepEqual((await state()).messages,before.messages);
  await shot('07-reload');
  assert.ok(report.choices.every(r=>r.chars>0&&r.received),'Game absent in summary');
  assert.ok(report.private.every(x=>x.visible&&x.budget&&x.assigned&&x.rain&&!x.hasProtocol),'Missing private notice requirement');
  for(const str of [report.seen,summary.text])assert.ok([...'甲乙丙丁雨'].every(ch=>str.includes(ch))&&hasTotal(str,budget));
  assert.doesNotMatch(report.seen,/没有收到|没有回应|未(?:获|给出|收到)回复|分工待定/);
}
