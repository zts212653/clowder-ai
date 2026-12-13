import { webPort as configuredPort } from '../src/port.mjs';
// Run after the owning process starts the isolated Host. Never starts, restarts or stops a service.
import assert from 'node:assert/strict';
import { restartBoundary, verifyStall } from './m32-probe-marker.mjs';
import { evidenceRoot } from './evidence-root.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const [instance, phase] = process.argv.slice(2);
assert.match(instance, /^m3[23]-[a-zA-Z0-9_-]+$/);
assert.ok(['cold', 'restart', 'all-timeout'].includes(phase), 'usage: node test/m32-probes.mjs <instance> <cold|restart|all-timeout>');
const restart = phase === 'restart';
const all = phase === 'all-timeout';
const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
assert.equal(root, resolve('.'));
for (const [disk, gb] of [[process.env.SystemRoot, 15], [root, 30]]) {
  const { bavail, bsize } = statfsSync(disk);
  assert.ok(bavail * bsize >= gb * 1024 ** 3, 'Low disk. Stop.');
}
const temp = join(root, '.tmp');
assert.equal(realpathSync(process.env.TEMP), temp);
const data = join(root, 'local-data', instance);
assert.equal(realpathSync(data), data);
const receipts = join(data, 'receipts.jsonl');
const out = join(evidenceRoot, 'probes', instance);
mkdirSync(out, { recursive: true });
assert.equal(realpathSync(out), out);
const file = join(out, phase + '.json');
const owner = join(temp, instance + '-probe-owner.cookie');
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const prior = restart && read(join(out, 'cold.json'));
const sha = x => createHash('sha256').update(x).digest('hex');
const origin = 'http://127.0.0.1:'+configuredPort();
const report = {
  phase, instance, startedAt: Date.now(), status: 'RUNNING', receipts: relative(root, receipts),
  fault: all ? 'all native probes stall' : 'agy.slow stalls while agy.native and codex.native answer',
  mockSha256: sha(readFileSync(join(root, 'test', 'mock-slow-stdio.mjs'))),
};
const save = () => writeFileSync(file, JSON.stringify(report, null, 2) + '\n');
let cookie = restart ? readFileSync(owner, 'utf8') : '';
async function api(path, body) {
  const response = await fetch(origin + '/api/' + path, {
    headers: { 'content-type': 'application/json', origin, ...(cookie && { cookie }) },
    method: body ? 'POST' : 'GET', body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  const data = await response.json();
  assert.equal(response.status, 200, (body?.type ?? path.split('?')[0]) + ' HTTP ' + response.status);
  if (!cookie && response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
  return data;
}
const command = (type, args) => api('commands', { type, requestId: randomUUID(), ...args });
const view = async id => (await api('projection?threadId=' + encodeURIComponent(id))).thread;
const rows = () => readFileSync(receipts, 'utf8').split('\n').slice(0, -1).map((s, i) => ({ ...JSON.parse(s), line: i + 1 }));
const boot = () => rows().slice(report.boundary?.line ?? prior?.lastLine ?? 0);
const accounts = async () => (await api('providers')).flatMap(p => p.accounts);
const slow = row => row.id === 'agy' && row.accountId === 'slow';
const timedOut = row => row.reason === 'detect timeout' && row.available === false && !row.probing;
const names = ['codex', 'claude-code', 'agy', 'dsh', 'kimi', 'opencode'];
async function until(name, readValue, timeout = 160_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await readValue();
    if (result) return result;
    await wait(180);
  }
  throw Error('Timed out waiting for ' + name);
}
function actor(rows) {
  return rows.map(({ id, accountId, carrier, probing, available, status, reason }) =>
    ({ id, accountId, carrier, probing, available, status, timeout: reason === 'detect timeout' }));
}

async function answer(initial) {
  const clients = ['agy', 'codex'];
  const ready = await until('same-package and other-package clients while the independent probe is pending', async () => {
    const active = await accounts();
    const blocked = active.find(slow);
    if (blocked && !blocked.probing) throw Error('Slow probe ended before healthy readiness');
    const selected = clients.map(id => active.find(p => p.id === id && p.accountId === 'native'));
    const launch = boot().find(e => e.kind === 'native.spawn' && e.provider === 'agy' && e.accountId === 'slow' && !e.turnId);
    const marker = launch && join(temp, 'probe-stall-' + launch.pid + '.json');
    if (!blocked?.probing || !marker || !existsSync(marker) || !selected.every(p => p?.available)) return;
    verifyStall(read(marker), launch, report.boundary, blocked.carrier, undefined, Date.now());
    return { active, selected };
  }, 60_000);
  report.inFlight = { at: Date.now(), clients: actor(ready.active) };
  const members = ready.selected.map(({ id, carrier, accountId }) => ({ id, name: id, provider: id, carrier, accountId }));
  if (restart) {
    assert.equal(prior.status, 'PASS');
    assert.notEqual(report.pid, prior.pid);
    assert.equal(prior.userHash, report.userHash);
    report.threadId = prior.threadId;
    const previous = await view(report.threadId);
    assert.equal(previous.messages.filter(m => m.sourceId === prior.sent.messageId && m.status === 'completed').length, 2);
  } else {
    assert.equal(initial.projects.length, 0);
    assert.equal(initial.teams.length, 0);
    assert.ok(new RegExp('^v2_'+configuredPort()+'=[a-f0-9]{64}$').test(cookie), 'The host did not issue a browser cookie');
    writeFileSync(owner, cookie, { flag: 'wx', mode: 0o600 });
    const created = await command('project.create', { name: '独立探测验证', members });
    report.threadId = created.threadId;
  }
  const marker = 'PROBE-' + randomUUID().slice(0, 8);
  const sent = await command('message.send', {
    threadId: report.threadId, text: '@all 请只回复 ' + marker, targets: clients,
  });
  assert.deepEqual([...sent.targets].sort(), clients);
  report.sent = { turnId: sent.turnId, messageId: sent.messageId, at: Date.now(), marker };
  report.answers = [];
  save();
  await until('two completed native replies before timeout', async () => {
    const thread = await view(report.threadId);
    const arrivals = thread.messages.filter(m => m.role === 'assistant' && m.sourceId === sent.messageId);
    for (const row of arrivals) {
      if (row.status === 'running') continue;
      assert.equal(row.status, 'completed', row.memberId + ' did not complete');
      assert.ok(row.text.trim());
      assert.equal(row.turnId, sent.turnId);
      assert.equal(row.request.provider, row.memberId);
      assert.equal(row.request.accountId, 'native');
      if (report.answers.some(a => a.memberId === row.memberId)) continue;
      const log = boot().filter(e => e.turnId === row.turnId && e.memberId === row.memberId && e.accountId === 'native');
      const binding = log.filter(e => e.kind === 'session.bound');
      assert.equal(binding.length, 1, 'A real native binding is required for each target');
      const [{ nativeId, resumed, at, line }] = binding;
      assert.ok(nativeId);
      assert.equal(resumed, restart);
      if (restart) assert.equal(sha(nativeId), prior.answers.find(a => a.memberId === row.memberId).sessionHash);
      const launched = log.filter(e => e.kind === 'native.spawn');
      assert.ok(launched.length && launched.every(e => Number.isSafeInteger(e.pid)));
      report.answers.push({ memberId: row.memberId, messageId: row.id, observedAt: Date.now(),
        length: row.text.trim().length, markerEchoed: row.text.includes(marker), textHash: sha(row.text),
        bindingLine: line, boundAt: at, sessionHash: sha(nativeId), resumed, nativePids: launched.map(e => e.pid) });
      save();
    }
    const delayed = (await accounts()).find(slow);
    assert.ok(delayed?.probing && !delayed.available, 'Slow probe was no longer pending when answers were observed');
    if (report.answers.length !== clients.length) return false;
    assert.deepEqual(arrivals.map(row => row.memberId).sort(), clients);
    report.whilePending = { at: Date.now(), slow: actor([delayed])[0] };
    return true;
  });
  save();
}

async function confirmFaults() {
  const profiles = await until('every injected fault to time out', async () => {
    const profiles = await accounts();
    const expected = all ? profiles : profiles.filter(slow);
    if (all && !names.every(id => expected.some(p => p.id === id && p.accountId === 'native'))) return;
    if (!expected.length || expected.some(p => p.probing)) return;
    report.final = actor(profiles);
    assert.ok(expected.every(timedOut), 'Every injected fault must be a detect timeout');
    return expected;
  });
  report.timeouts = [];
  for (const p of profiles) {
    const events = () => boot().filter(r => r.accountId === p.accountId &&
      (r.kind === 'probe' ? r.id === p.id : r.provider === p.id));
    const state = events();
    const attempts = state.filter(e => e.kind === 'native.spawn' && !e.turnId);
    const results = state.filter(e => e.kind === 'probe');
    assert.equal(attempts.length, 1, p.id + ' probe did not launch exactly once');
    assert.equal(results.length, 1, p.id + ' duplicate probe result');
    const [start] = attempts;
    const [result] = results;
    assert.ok(timedOut(result));
    assert.ok(Number.isSafeInteger(start.pid) && start.at < result.at);
    assert.ok(!state.some(e => e.kind === 'session.bound'), 'Unexpected native call for the injected profile');
    const stopped = await until('precise child shutdown', () => events().find(e => e.pid === start.pid && e.kind === 'native.exit'), 12000);
    const terminate = events().find(e => e.pid === start.pid && e.kind === 'native.terminate');
    assert.ok(terminate && terminate.line < stopped.line);
    const record = join(temp, 'probe-stall-' + start.pid + '.json');
    assert.ok(existsSync(record), 'The mock process never received a probe');
    const marker = read(record);
    assert.ok(start.line > report.boundary.line);
    verifyStall(marker, start, report.boundary, p.carrier, result);
    if (!all) {
      assert.ok(marker.at <= report.inFlight.at, 'The stalled client was not waiting before healthy dispatch');
      assert.ok(report.whilePending.at < result.at);
      assert.ok(report.answers.every(answer => answer.boundAt < result.at && answer.observedAt < result.at));
    }
    report.timeouts.push({ provider: p.id, accountId: p.accountId, marker, start: start.at, end: result.at,
      elapsedMs: result.at - start.at, result: result.reason, exitCode: stopped.code,
      lines: { spawn: start.line, timeout: result.line, terminate: terminate.line, exit: stopped.line } });
  }
}

try {
  save();
  const health = await api('health');
  report.pid = health.pid;
  const launches = boot().filter(e => e.kind === 'listening' && e.port === configuredPort());
  assert.equal(launches.length, 1, 'Use a clean new instance, then restart it only once');
  assert.equal(launches[0].pid, health.pid, 'Wrong instance on configured web port');
  report.listening = { pid: health.pid, at: launches[0].at, line: launches[0].line };
  if (restart) {
    const first = readFileSync(join(temp, instance + '-preview-out.txt'), 'utf8').split(/\r?\n/, 1)[0];
    const stops = boot().filter(e => e.kind === 'stopped');
    report.boundary = restartBoundary(JSON.parse(first.trim()), instance, report.listening, prior, stops);
  } else report.boundary = report.listening;
  const initial = await api('projection');
  report.userHash = sha(initial.userId);
  report.initial = { teams: initial.teams.length, projects: initial.projects.length };
  if (all) {
    assert.deepEqual(report.initial, { teams: 0, projects: 0 });
    const roster = await until('six installed clients', async () => {
      const roster = await accounts();
      return names.every(id => roster.some(row => row.id === id)) && roster;
    }, 60_000);
    assert.ok(roster.every(row => !row.available));
    report.inFlight = { at: Date.now(), clients: actor(roster) };
  } else await answer(initial);
  await confirmFaults();
  assert.equal((await api('health')).pid, report.pid);
  const log = boot();
  report.errors = log.filter(e => Number(e.level) === 50).map(e => e.line);
  assert.equal(report.errors.length, 0);
  report.lastLine = log.at(-1).line;
  report.status = 'PASS';
  if (restart) unlinkSync(owner);
} catch (error) {
  report.status = 'FAIL';
  report.error = error.message.slice(0, 450);
  process.exitCode = 1;
} finally {
  report.finishedAt = Date.now();
  save();
  console.log(JSON.stringify({ phase, instance, status: report.status, pid: report.pid, error: report.error,
    evidence: relative(root, file), completed: report.answers?.length, timeouts: report.timeouts?.length }));
}
