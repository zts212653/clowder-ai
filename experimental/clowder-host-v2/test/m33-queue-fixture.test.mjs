import assert from 'node:assert/strict';
import test from 'node:test';
import plugin, { seats } from './m33-queue-plugin.mjs';
import { runAgent } from '../src/plugins/agent.mjs';

test('J4 isolated package speaks the declared pre-handoff contract and counts genuine startTurn calls separately', async () => {
  const logs = [];
  const { actions } = plugin.create().start({ log: (_, message) => logs.push(message) });
  for (const { id } of seats) {
    assert.equal(actions[id + '.detect']().status, 'ready');
    const open = actions[id + '.openSession'];
    const first = open({ sessionId: 'first' });
    assert.equal(first.ok, false);
    assert.equal(first.delivery, 'not_sent');
    assert.equal(first.disposition, id === 'queue-denied' ? 'permanent' : 'retryable');
    const next = open({ sessionId: 'second' });
    assert.equal(next.ok, id === 'queue-recover');
    if (!next.ok) continue;
    const follow = open({ sessionId: 'third', resume: next.binding });
    assert.deepEqual(follow.binding, next.binding);
    const result = await Array.fromAsync(actions[id + '.startTurn']({ initialDeliveryId: 'target' }));
    assert.deepEqual(result.map(row => row.type), ['output', 'done']);
    assert.match(result[0].text, /target/);
  }
  assert.deepEqual(logs.filter(row => row.includes(':start:')), ['queue-recover:start:target']);
});

test('the real adapter boundary retries only the unclaimed open and binds the successful response ID', async () => {
  const { actions } = plugin.create().start({ log() {} });
  const events = [], text = [];
  const invoke = id => runAgent({
    op: 'invoke', actions, signal: AbortSignal.timeout(2000),
    pkg: { adapters: [{ id, launchPlan: [{ action: 'startTurn', carrier: 'cli', executable: { nativeInput: { command: id } } }] }] },
    payload: { id, carrier: 'cli', memberId: id, turnId: 'turn', deliveryId: 'response', text: 'fixture' },
    emit: event => events.push(event), delta: piece => text.push(piece),
  });
  await assert.rejects(invoke('queue-denied'), error => error.message === 'J4 永久拒绝' && !error.retryable);
  for (const id of ['queue-cancel', 'queue-recover']) {
    await assert.rejects(invoke(id), { delivery: 'not_sent', retryable: true });
  }
  assert.deepEqual(events, []);
  assert.deepEqual(text, []);
  assert.equal((await invoke('queue-recover')).text, 'J4 已接收 · response');
  assert.deepEqual(text, ['J4 已接收 · response']);
  assert.deepEqual(events.map(row => [row.kind, row.deliveryId]), [['session.bound', 'response']]);
});

test('C21 stopping while a session opens releases the binding without sending the prompt',async()=>{
  const controller=new AbortController();
  const opening=Promise.withResolvers();
  const calls=[];
  const actions={
    'lane.openSession':()=>{calls.push('open');return opening.promise;},
    'lane.startTurn':async function*(){calls.push('prompt');yield {type:'output',text:'no'};},
    'lane.release':()=>calls.push('release')
  };
  const pending=runAgent({op:'invoke',signal:controller.signal,actions,
    pkg:{adapters:[{id:'lane',launchPlan:[]}]},payload:{id:'lane',carrier:'cli',text:'test'},
    emit(){},delta(){}});
  assert.deepEqual(calls,['open']);
  controller.abort();
  opening.resolve({ok:true,binding:{nativeSessionId:'session'}});
  await assert.rejects(pending,{name:'AbortError'});
  assert.deepEqual(calls,['open','release']);
});
