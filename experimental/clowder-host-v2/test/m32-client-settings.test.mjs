import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createKernel } from '../src/kernel/index.mjs';
import { runAgent } from '../src/plugins/agent.mjs';
import { createCliPlan } from '../src/plugins/cli.mjs';

test('alternate CLI requires a compatible plan and refuses unsupported permissions', () => {
  const guarded = { carrier: 'cli', action: 'startTurn', mode: 'read_only', executable: { nativeInput: { effectGuard: true } } };
  assert.match(createCliPlan({ plans: [guarded] }).reason, /执行环境/);
  assert.match(createCliPlan({ plans: [{ ...guarded, mode: 'normal' }] }).reason, /计划/);
});

test('alternate CLI validates the prepared prompt and delegates verified resume to the signed helper', () => {
  const plans = ['openSession', 'startTurn'].map(action => ({ action, carrier: 'cli', carrierFallback: true,
    executable: { nativeInput: { command: 'fixture', nativeConfiguration: { overrideEnvironment: 'TEST_HOME' },
      nativeSettings: true, recordPreparedInput: true } } }));
  const env = { TEST_HOME: tmpdir() };
  const payload = { memberId: 'cat', instructions: 'Answer the current question.' };
  const cli = createCliPlan({ plans, payload, env });
  assert.match(createCliPlan({ plans, payload, env: {} }).reason, /配置目录/);
  const data = {};
  cli.configure(plans[1], data);
  assert.equal(data.readOnly, true);
  assert.equal(data.nativeConfigurationHome, env.TEST_HOME);
  assert.equal(data.role, payload.memberId);
  const header = '---\nname: test\n---\n\n${base_prompt}\n\n';
  assert.ok(cli.verify(header + payload.instructions + '\n'));
  assert.ok(!cli.verify(header + payload.instructions + '\nmore\n'));
  assert.ok(!cli.verify(undefined));
  const resumed = createCliPlan({ plans, payload: { ...payload, sessionId: 'previous' }, env });
  assert.ok(resumed.verify(undefined));
  assert.ok(!resumed.verify('replacement'));
  assert.throws(() => cli.configure({ ...plans[1] }, {}), /启动计划/);
  const withTool = createCliPlan({ plans, payload: { ...payload, server: {} }, env });
  assert.throws(() => withTool.configure(plans[0], {}), /外接工具/);
});

test('read-only CLI routes only the selected model using declared credential slots', () => {
  const command = 'sample';
  const open = { carrier: 'cli', action: 'openSession', mode: 'read_only', credentialEnv: ['TEST_KEY', 'TEST_ENDPOINT'],
    executable: { nativeInput: { command } } };
  const turn = { carrier: 'cli', action: 'startTurn', mode: 'read_only',
    executable: { nativeInput: { command, recordPreparedInput: true, workspaceInstructions: 'CLIENT.md' } } };
  const slot = { carrier: 'acp', action: 'startTurn', executable: { nativeInput: {
    command, accountModels: true, accountSlots: { apiKey: 'TEST_KEY', endpoint: 'TEST_ENDPOINT' },
  } } };
  const plans = [open, turn, slot];
  const env = { TEST_KEY: 'do-not-store', TEST_ENDPOINT: 'do-not-store' };
  const payload = { accountMode: 'api_key', instructions: 'Only this instruction' };
  const cli = createCliPlan({ plans, payload, env });
  assert.equal(cli.readOnly, true);
  assert.ok(cli.verify(payload.instructions));
  assert.ok(!cli.verify(payload.instructions + ' extra'));
  assert.match(createCliPlan({ plans, payload, env: {} }).reason, /网关/);
  assert.throws(() => cli.configure(turn, { model: 'invalid' }), /标识/);
  const runHome = mkdtempSync(join(tmpdir(), 'restricted-cli-'));
  const data = { runHome, model: 'vendor/route/single' };
  cli.configure(turn, data);
  const path = join(runHome, 'restricted', command, command + '.json');
  const text = readFileSync(path, 'utf8');
  unlinkSync(path);
  rmdirSync(dirname(path));
  rmdirSync(dirname(dirname(path)));
  rmdirSync(runHome);
  assert.equal(data.readOnly, true);
  assert.doesNotMatch(text, /do-not-store/);
  const config = JSON.parse(text);
  assert.equal(config.model, data.model);
  assert.equal(config.small_model, data.model);
  assert.deepEqual(Object.keys(config.provider.vendor.models), ['route/single']);
  assert.deepEqual(config.provider.vendor.options, { apiKey: '{env:TEST_KEY}', baseURL: '{env:TEST_ENDPOINT}' });
});

test('C11 a quota fault stays scoped to the original account, with no substitute session or provider', async () => {
  const events = [];
  const calls = [];
  const actions = {
    'engine.openSession': args => { calls.push(args); return { ok: true }; },
    async *'engine.startTurn'() {
      yield { type: 'error', code: 'quota', message: 'HTTP 429 quota exceeded' };
      yield { type: 'done', outcome: 'failed' };
    },
    'engine.release': () => calls.push('released'),
  };
  await assert.rejects(runAgent({
    op: 'invoke', payload: { id: 'engine', memberId: 'writer', carrier: 'cli', accountId: 'chosen', model: 'fixed',
      effort: 'medium', instructions: 'no tools', turnId: 'turn', text: 'sample' },
    pkg: { adapters: [{ id: 'engine', launchPlan: [] }] }, actions,
    signal: new AbortController().signal, emit: event => events.push(event),
  }), /429/);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].model, 'fixed');
  assert.equal(calls[0].effort, 'medium');
  assert.equal(calls[1], 'released');
  assert.equal(events.filter(event => event.kind === 'agent.quota').length, 1);
  assert.equal(events.some(event => event.kind === 'session.bound'), false);
  assert.ok(events.every(event => event.accountId === 'chosen' && event.provider === 'engine' && event.carrier === 'cli'));
});

test('C11 retry checks resolved model and effort even when the member inherits both from defaults', async t => {
  const inherited = { model: 'original', effort: 'low' };
  const attempts = [];
  const kernel = createKernel({ dbPath: ':memory:', resolveMember(userId, member) {
    assert.equal(userId, 'owner');
    return { ...member, model: member.model || inherited.model, effort: member.effort || inherited.effort };
  }, async invoke({ member }) {
    attempts.push(member);
    if (attempts.length === 1) throw Error('quota exceeded');
    return { text: 'retry completed' };
  } });
  t.after(() => kernel.close());
  const write = (type, input) => kernel.command('owner', { type, requestId: randomUUID(), ...input });
  const memberId = 'writer';
  const { threadId } = write('project.create', { name: 'settings', members: [
    { id: memberId, name: 'writer', provider: 'engine', carrier: 'cli', accountId: 'first' },
  ] });
  const { turnId } = write('message.send', { threadId, text: 'first' });
  await setImmediate();
  const original = kernel.snapshot('owner', threadId).messages.at(-1);
  assert.equal(original.status, 'failed');
  assert.equal(original.request.model, 'original');
  assert.equal(original.request.effort, 'low');
  const retry = () => write('turn.retry', { threadId, turnId, memberId });
  inherited.effort = 'high';
  assert.throws(retry, { status: 409 });
  inherited.effort = 'low';
  inherited.model = 'other';
  assert.throws(retry, { status: 409 });
  inherited.model = 'original';
  assert.equal(attempts.length, 1);
  retry();
  await setImmediate();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].accountId, 'first');
  assert.equal(attempts[1].effort, 'low');
  assert.equal(attempts[1].model, 'original');
});
