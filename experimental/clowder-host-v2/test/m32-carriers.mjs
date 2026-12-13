// Use a dedicated instance per flavor. Run serially against the owner-only local Host.
// node test/m32-carriers.mjs m32-carriers-a server
// node test/m32-carriers.mjs m32-alternate-a alternate
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { t as list } from 'tar';
import { directory, identity, instance, read, receipts, save, sha, until, verifyHost } from './m32-harness.mjs';

const mode = process.argv[3];
assert.ok(['server', 'alternate'].includes(mode));
const owner = identity('carrier-' + mode);
const file = join(directory('carriers/' + instance), mode + '.json');
const report = { instance, mode, started: new Date().toISOString(), declarations: [], cases: [], status: 'IN_PROGRESS' };
const persist = () => save(file, report);
const roster = ['codex', 'claude-code', 'agy', 'dsh', 'kimi', 'opencode'];
const chosen = mode === 'server' ? ['codex'] : ['kimi', 'opencode'];
const carrier = mode === 'server' ? 'app_server' : 'cli';
const accountId = mode === 'server' ? 'server' : 'native';
const key = (provider, profile = accountId) => ({ provider, accountId: profile, carrier });
const models = provider => owner.api('models?' + new URLSearchParams(key(provider)));
const accounts = async provider => (await owner.api('providers')).find(p => p.id === provider).accounts;
const find = async provider => (await accounts(provider)).find(a => a.accountId === accountId && a.carrier === carrier);

function diagnostic(error) {
  return String(error.message ?? error).replace(/[A-Z]:[\\/][^\s]+/ig, '[path]')
    .replace(/Bearer\s+\S+|(?:api[_-]?key|token|sessionId)[:=]\S+/ig, '[redacted]').slice(0, 280);
}

async function inventory() {
  const providers = await until(async () => {
    const rows = await owner.api('providers');
    return roster.every(id => rows.some(p => p.id === id && !p.probing)) && rows;
  }, 'probe completion', 95);
  const installed = (await owner.api('extensions')).installed;
  for (const provider of roster) {
    const directory = 'packages-local/m32';
    const expected = read(join(directory, 'agent-' + provider + '.json'));
    assert.match(expected.file, /^[\w.-]+\.tgz$/);
    const archive = join(directory, expected.file);
    assert.equal(sha(readFileSync(archive)), expected.sha256);
    assert.ok(installed.some(p => p.id === expected.id && p.version === expected.version &&
      p.sha256 === expected.sha256 && p.state === 'running'), provider + ' not running from the admitted archive');
    const members = new Set();
    const parts = [];
    await list({ file: archive, onReadEntry(entry) {
      if (entry.type !== 'File') return;
      members.add(entry.path);
      if (entry.path === 'package/agent-adapter-v2.json') entry.on('data', chunk => parts.push(chunk));
    } });
    const adapter = JSON.parse(Buffer.concat(parts)).adapters.find(a => a.id === provider);
    const row = providers.find(p => p.id === provider);
    assert.equal(row.sha256, expected.sha256);
    assert.equal(row.pluginId, expected.id);
    for (const plan of adapter.launchPlan.filter(p => p.executable.source === 'packageNode')) {
      assert.ok(members.has('package/' + plan.executable.command), provider + ' missing declared helper');
    }
    const offered = row.accounts.map(a => ({ carrier: a.carrier, profile: a.accountId, ready: a.available }));
    assert.ok(offered.every(a => adapter.carriers.includes(a.carrier)));
    const plans = adapter.launchPlan.filter(p => ['openSession', 'startTurn'].includes(p.action))
      .map(p => ({ id: p.id, action: p.action, carrier: p.carrier, mode: p.mode }));
    const excluded = [];
    if (provider === 'claude-code' && adapter.carriers.includes('sdk'))
      excluded.push({ carrier: 'sdk', reason: 'Official OAuth unavailable. No SDK call.' });
    if (provider === 'agy' && adapter.launchPlan.some(p => p.carrier === 'cli' &&
        p.mode === 'read_only' && p.executable.nativeInput?.effectGuard))
      excluded.push({ carrier: 'cli', reason: 'CLI requires a native effect runtime. No legacy Host attached.' });
    report.declarations.push({ provider, package: expected.id, version: expected.version, sha256: expected.sha256,
      declared: adapter.carriers, offersQuotaOperation: adapter.operations.includes('quota'), offered, plans, excluded });
  }
}

async function exercise(provider) {
  const section = { provider, carrier, profile: accountId, rounds: [], status: 'IN_PROGRESS' };
  report.cases.push(section);
  const profile = await find(provider);
  assert.ok(profile?.available, provider + ' unavailable ' + (profile?.status ?? 'profile missing'));
  const declaration = report.declarations.find(p => p.provider === provider);
  const primary = await models(provider);
  assert.ok(primary.model && primary.models.includes(primary.model));
  assert.equal(profile.model, primary.model);
  section.model = primary.model;
  section.catalogEfforts = primary.efforts;
  const wrong = { ...key(provider), accountId: 'not-a-profile' };
  await owner.api('models?' + new URLSearchParams(wrong), undefined, 404);
  await owner.api('extensions', { action: 'configure', ...wrong }, 404);
  await owner.api('extensions', { action: 'configure', ...key(provider), id: 'another.package' }, 403);
  const guest = identity('carrier-guest');
  await guest.api('projection');
  await guest.api('extensions', { action: 'configure', ...key(provider) }, 403);
  assert.equal((await find(provider)).model, primary.model);
  const saved = await owner.api('extensions');
  section.denials = ['unknown model-list profile:404', 'unknown configuration profile:404',
    'foreign package:403', 'non-operator:403'];
  const id = 'writer';
  const first = await owner.project([{ id, name: 'Writer', ...key(provider) }], '载体核验 ' + randomUUID().slice(0, 8));
  const sibling = mode === 'server' && await owner.command('thread.create', { projectId: first.projectId, name: '第二档位' });
  if (sibling) {
    await owner.command('thread.member', { threadId: first.threadId, memberId: id, effort: 'low' });
    await owner.command('thread.member', { threadId: sibling.threadId, memberId: id, effort: 'medium' });
  }
  async function send(threadId, effort, priorDigest) {
    owner.state.threadId = threadId;
    const marker = 'v' + randomUUID().slice(0, 8);
    const response = await owner.round({ text: '只回复这个标记，不调用工具：' + marker, targets: [id] });
    const { rows: [answer], turnId, messageId, trace } = response;
    const modelEvent = trace.findLast(e => e.kind === 'agent.model');
    const bound = trace.filter(e => e.kind === 'session.bound');
    const spawns = trace.filter(e => e.kind === 'native.spawn');
    const rpc = trace.filter(e => e.kind === 'native.turn');
    const record = { threadId, turnId, messageId, replyId: answer.id, status: answer.status,
      chars: answer.text.length, markerEchoed: answer.text.includes(marker), textSHA256: sha(answer.text),
      ms: response.elapsed, children: spawns.map(({ pid, role }) => ({ pid, role })),
      model: answer.model, modelEvidence: modelEvent?.result || 'not reported', projectedSource: answer.modelSource, requestedEffort: effort,
      rpc: rpc.map(({ model, effort }) => ({ model, effort })),
      resumed: bound[0]?.resumed, sessionSHA256: bound[0]?.nativeId && sha(bound[0].nativeId),
      usage: answer.usage, quotaEvents: trace.filter(e => e.kind === 'agent.quota').length,
      error: answer.error ? diagnostic(answer.error) : undefined };
    section.rounds.push(record);
    persist();
    assert.equal(answer.status, 'completed', provider + ' ' + record.error);
    assert.ok(answer.text.trim() && record.markerEchoed, provider + ' response did not echo its marker');
    assert.equal(answer.modelSource, modelEvent?.result);
    assert.ok(['served','session','requested','configured'].includes(answer.modelSource));
    assert.equal(answer.sourceId, messageId);
    assert.equal(answer.memberId, id);
    assert.equal(answer.request.accountId, accountId);
    assert.equal(answer.request.carrier, carrier);
    assert.equal(answer.request.model, primary.model);
    assert.equal(answer.request.provider, provider);
    assert.equal(spawns.length > 0, true);
    assert.ok(spawns.every(e => e.pid > 0 && e.pid !== report.pid && e.provider === provider &&
      e.accountId === accountId && e.carrier === carrier && e.sha256 === declaration.sha256));
    assert.ok(spawns.some(e => declaration.plans.some(p => p.id === e.role && p.carrier === carrier)));
    assert.equal(bound.length, 1);
    assert.equal(bound[0].accountId, accountId);
    assert.equal(bound[0].carrier, carrier);
    assert.equal(bound[0].provider, provider);
    assert.equal(bound[0].sha256, declaration.sha256);
    assert.ok(record.sessionSHA256);
    assert.equal(record.resumed, !!priorDigest);
    if (priorDigest) assert.equal(record.sessionSHA256, priorDigest);
    assert.equal(answer.model, modelEvent?.model);
    assert.equal(answer.model, primary.model);
    if (mode === 'server') {
      assert.equal(answer.request.effort, effort);
      assert.deepEqual(record.rpc, [{ model: primary.model, effort }]);
    } else {
      assert.ok(trace.some(e => e.kind === 'native.prepared'), 'Missing helper preparation');
    }
    return record.sessionSHA256;
  }
  const session = await send(first.threadId, sibling ? 'low' : undefined);
  if (sibling) assert.notEqual(await send(sibling.threadId, 'medium'), session);
  await send(first.threadId, sibling ? 'low' : undefined, session);
  const view = await owner.snapshot(first.threadId);
  if (sibling) {
    assert.equal(view.members[0].effort, 'low');
    const other = await owner.snapshot(sibling.threadId);
    assert.equal(other.members[0].effort, 'medium');
    assert.equal(view.roster[0].effort, null);
    assert.equal(other.roster[0].effort, null);
  }
  assert.deepEqual((await owner.api('extensions')).profiles, saved.profiles);
  const after = await models(provider);
  assert.equal(after.model, primary.model);
  assert.equal(after.effort, primary.effort);
  section.usage = after.usage ?? null;
  section.quota = after.quota ? 'reported' : 'not reported';
  section.level50 = receipts().filter(r => r.level === 50 && section.rounds.some(s => r.turnId === s.turnId)).length;
  assert.equal(section.level50, 0);
  section.status = 'PASS';
}

try {
  report.pid = await verifyHost(owner);
  await inventory();
  persist();
  for (const provider of chosen) {
    try { await exercise(provider); }
    catch (error) {
      Object.assign(report.cases.at(-1), { status: 'FAIL', error: diagnostic(error) });
      console.error(provider, diagnostic(error));
    }
    persist();
  }
  assert.equal(report.cases.filter(c => c.status === 'PASS').length, chosen.length);
  report.status = 'PASS';
} catch (error) {
  report.status = 'FAIL';
  report.error = diagnostic(error);
  process.exitCode = 1;
} finally {
  report.finished = new Date().toISOString();
  report.scope = 'Only selected live carrier cases. Declarations and usage counters do not attest to quota or excluded carriers.';
  persist();
  console.log(mode, report.status, file);
}
