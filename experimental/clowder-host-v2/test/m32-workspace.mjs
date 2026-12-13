import { webPort as configuredPort } from '../src/port.mjs';
// Development evidence against an already-running clean Host. No process
// management or model call. The one dispatch targets an unregistered provider.
import assert from 'node:assert/strict';
import { evidenceRoot } from './evidence-root.mjs';
import { randomUUID } from 'node:crypto';
import { mkdirSync, statfsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
assert.equal(root, process.cwd());
for (const [path, limit] of [[process.env.SystemRoot, 15], [root, 30]]) {
  const { bavail, bsize } = statfsSync(path);
  assert.ok(bavail * bsize >= limit * 1024 ** 3, 'Low disk. Stop.');
}
const origin = 'http://127.0.0.1:'+configuredPort();
const out = evidenceRoot;
mkdirSync(out, { recursive: true });
const file = resolve(out, 'workspace.json');
const report = {
  started: new Date().toISOString(), origin, status: 'RUNNING', checks: {}, requests: [], denials: [],
  scope: 'Development HTTP checks with an unavailable synthetic provider. No real AI or CLI.',
  excluded: ['successful model answer', 'native sessions', 'live tool output', 'quota and token accounting'],
};
const save = () => writeFileSync(file, JSON.stringify(report, null, 2) + '\n');
function checked(name, facts) {
  report.checks[name] = { status: 'PASS', ...facts };
  save();
}
const threadPath = id => id ? 'projection?threadId=' + encodeURIComponent(id) : 'projection';
const input = (type, args) => ({ type, requestId: randomUUID(), ...args });

function identity(actor) {
  let cookie;
  async function api(path, body, expected = 200, grant) {
    const method = body === undefined ? 'GET' : 'POST';
    const headers = grant ? { authorization: 'Bearer ' + grant.token } : cookie ? { cookie } : {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(origin + '/api/' + path, {
      method, headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(12000),
    });
    if (!cookie && response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
    const result = await response.json();
    const record = { actor, path: path.split('?')[0], action: body?.type, status: response.status, expected };
    report.requests.push(record);
    assert.equal(response.status, expected, actor + ' ' + path + ' ' + (body?.type || '') + ' ' + (result.error || ''));
    if (expected >= 400) {
      assert.ok(result.error && typeof result.error === 'string');
      report.denials.push({ ...record, error: result.error });
    }
    return result;
  }

  async function events(last, expectedTypes, whileConnected) {
    const response = await fetch(origin + '/api/events', {
      headers: { cookie, 'Last-Event-ID': String(last) }, redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/event-stream/);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = '';
    const rows = [];
    try {
      await whileConnected?.();
      while (rows.length < expectedTypes.length) {
        const next = await reader.read();
        assert.equal(next.done, false);
        const frames = (pending + next.value).split('\n\n');
        pending = frames.pop();
        for (const frame of frames) {
          const id = frame.match(/^id: (\d+)$/m)?.[1];
          if (!id) continue; // heartbeat and plugin discovery notifications have no cursor
          const event = JSON.parse(frame.match(/^data: (.+)$/m)[1]);
          assert.equal(event.id, Number(id));
          rows.push(event);
        }
      }
    } finally {
      await reader.cancel();
    }
    assert.deepEqual(rows.map(event => event.type), expectedTypes);
    for (const [index, row] of rows.entries()) {
      if (row.type !== 'projection.reset') assert.ok(row.id > (index ? rows[index - 1].id : last));
    }
    return rows;
  }
  return {
    api, events,
    project: (id, expected) => api(threadPath(id), undefined, expected),
    view: async id => (await api(threadPath(id))).thread,
    write: (type, args = {}, expected) => api('commands', input(type, args), expected),
  };
}

async function exercise() {
  const owner = identity('owner'), guest = identity('guest');
  const health = await owner.api('health');
  assert.equal(health.journalMode, 'wal');
  assert.equal(health.integrity, 'ok');
  const initial = await owner.project();
  const outsider = await guest.project();
  assert.notEqual(initial.userId, outsider.userId);
  for (const state of [initial, outsider]) {
    assert.deepEqual(state.projects, []);
    assert.deepEqual(state.teams, []);
    assert.equal(state.thread, null);
  }
  const provider = 'absent_' + randomUUID();
  const providers = await owner.api('providers');
  assert.ok(!providers.some(row => row.id === provider));
  report.environment = { health, emptyAccounts: 2, registeredClients: providers.length, provider };
  const cat = {
    id: 'cat', name: '白猫', kind: '布偶', description: '资料整理', aliases: ['白白'], group: '编辑',
    provider, carrier: 'cli', accountId: 'workspace-first', model: 'first-model', effort: 'low',
  };
  const name = '同名空间';
  const first = await owner.write('project.create', { name, members: [cat] });
  const { teamId, projectId, threadId } = first;
  const other = await owner.write('project.create', { name, teamId });
  const next = await owner.write('thread.create', { projectId, name: '同一项目第二条' });
  assert.notEqual(projectId, other.projectId);
  assert.equal(new Set([threadId, other.threadId, next.threadId]).size, 3);
  assert.deepEqual((await owner.project()).projects.map(item => item.name), [name, name]);
  const { memberId } = await owner.write('member.add', {
    threadId, provider, carrier: 'acp', name: '黑猫', accountId: 'workspace-other', aliases: ['小黑'], group: '编辑',
  });
  await owner.write('team.update', { threadId, name: '协作小组' });
  await owner.write('member.update', { threadId, memberId, name: '新名字', description: '校订', aliases: ['校对'] });
  await owner.write('member.disable', { threadId, memberId });
  assert.deepEqual((await owner.view(other.threadId)).members.map(member => member.id), ['cat']);
  await owner.api('route-preview', { threadId, text: '@校对 请看' }, 400);
  await owner.write('member.restore', { threadId, memberId });
  const restored = await owner.view(next.threadId);
  assert.equal(restored.teamName, '协作小组');
  assert.equal(restored.members[1].id, memberId);
  assert.equal(restored.members[1].description, '校订');
  const targets = [];
  for (const [text, expected] of [['@校对 请看', [memberId]], ['@白猫 hi', ['cat']], ['@编辑 hi', ['cat',memberId]],
    ['@all hi', ['cat',memberId]]]) {
    const route = await owner.api('route-preview', { threadId, text });
    assert.deepEqual(route.targets, expected);
    targets.push({ text, route });
  }
  await owner.write('team.disable', { threadId });
  assert.equal((await owner.view(next.threadId)).teamActive, false);
  await owner.write('note.save', { threadId, text: 'blocked' }, 403);
  await guest.write('team.restore', { threadId }, 403);
  await owner.write('team.restore', { threadId });
  assert.deepEqual((await owner.view(next.threadId)).members, restored.members);
  checked('C10', { first, other, next, memberId, teamName: restored.teamName, targets });

  await owner.write('thread.member', { threadId, memberId: cat.id, model: 'thread-one', effort: 'high' });
  await owner.write('thread.member', { threadId: next.threadId, memberId: cat.id, effort: 'medium' });
  const settings = [];
  for (const [id, model, effort] of [[threadId,'thread-one','high'], [next.threadId,cat.model,'medium'],
    [other.threadId,cat.model,'low']]) {
    const view = await owner.view(id);
    const active = view.members[0];
    assert.equal(active.id, cat.id);
    assert.deepEqual([active.model, active.effort], [model, effort]);
    assert.deepEqual([view.roster[0].model, view.roster[0].effort], [cat.model, 'low']);
    settings.push({ id, model, effort, override: active.override });
  }

  // Observe a real unavailable-provider terminal event with no client invocation.
  const cursor = (await owner.project()).cursor;
  const sent = await owner.write('message.send', { threadId, text: '@白白 受控不可用样本', targets: ['cat'] });
  assert.deepEqual(sent.targets, ['cat']);
  const replay = await owner.events(cursor, ['turn.queued','turn.dispatched','response.failed']);
  assert.ok(replay.every(event => event.threadId === threadId));
  const failed = (await owner.view(threadId)).messages.find(message => message.sourceId === sent.messageId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.memberId, cat.id);
  assert.match(failed.error, /provider unavailable/i);
  assert.deepEqual(failed.events.map(event => [event.seq, event.type]), [[1, 'error']]);
  assert.equal(failed.events[0].result, failed.error);
  assert.equal(failed.request.model, 'thread-one');
  assert.equal(failed.request.accountId, cat.accountId);
  assert.equal(failed.model, null);
  assert.deepEqual(failed.usage, {});
  const unread = (await owner.view(threadId)).unread;
  assert.equal(unread, 1);
  assert.equal((await owner.view(next.threadId)).unread, 0);
  const head = replay.at(-1).id;
  const live = await owner.events(head, ['message.saved'], () => owner.write('note.save', { threadId, text: '之后的消息' }));
  assert.equal(live[0].id, (await owner.project()).cursor);
  const reset = await owner.events(live[0].id + 1, ['projection.reset']);
  assert.deepEqual(reset, [{ id: live[0].id, type: 'projection.reset' }]);
  checked('C14', { syntheticFailureOnly: true, sent, failed, replay, live, reset });

  const retry = { threadId, turnId: sent.turnId, memberId: cat.id };
  await owner.write('member.update', { threadId, memberId: cat.id, carrier: 'acp', accountId: 'workspace-new' });
  await owner.write('turn.retry', retry, 409);
  await owner.write('member.update', { threadId, memberId: cat.id, carrier: cat.carrier, accountId: cat.accountId });
  await owner.write('thread.member', { threadId, memberId: cat.id, model: null, effort: null });
  await owner.write('turn.retry', retry, 409);
  const resetDefaults = await owner.view(threadId);
  assert.equal(resetDefaults.members[0].model, cat.model);
  assert.equal(resetDefaults.members[0].effort, cat.effort);
  assert.equal((await owner.view(next.threadId)).members[0].effort, 'medium');
  assert.equal(resetDefaults.turns.filter(turn => turn.retryOf).length, 0);
  checked('C11', { settings, retryRejected: ['account/carrier drift', 'model/effort drift'], defaults: cat });

  const changes = { group: '研发', tags: ['评审','草稿'], pinned: true, following: true, archived: true };
  await owner.write('thread.update', { threadId, ...changes });
  await owner.write('thread.read', { threadId, position: 438 });
  const list = (await owner.project()).projects.find(item => item.id === projectId).threads;
  const nav = list.find(item => item.id === threadId);
  for (const [key, value] of Object.entries(changes)) assert.deepEqual(nav[key], value);
  assert.equal(nav.position, 438);
  assert.equal(nav.unread, 0);
  assert.equal(nav.preview, '之后的消息');
  assert.ok(nav.updatedAt > 0);
  assert.equal(list.find(item => item.id === next.threadId).pinned, false);
  await owner.write('thread.update', { threadId, archived: false });
  const propose = async name => (await owner.write('thread.propose', { threadId, name })).proposalId;
  const proposalId = await propose('关联工作');
  const accept = input('thread.accept', { threadId, proposalId });
  const accepted = await owner.api('commands', accept);
  assert.ok(accepted.linkedThreadId);
  assert.deepEqual(await owner.api('commands', accept), accepted);
  assert.deepEqual(await owner.write('thread.accept', { threadId, proposalId }), accepted);
  await owner.write('thread.withdraw', { threadId, proposalId }, 409);
  await owner.write('thread.reject', { threadId, proposalId: await propose('拒绝') });
  await owner.write('thread.withdraw', { threadId, proposalId: await propose('撤回') });
  const linked = await owner.view(threadId);
  assert.deepEqual(linked.proposals.map(row => row.status), ['accepted','rejected','withdrawn']);
  assert.deepEqual(linked.related.map(row => row.id), [accepted.linkedThreadId]);
  assert.deepEqual((await owner.view(accepted.linkedThreadId)).related.map(row => row.id), [threadId]);
  assert.equal((await owner.project()).projects.find(item => item.id === projectId).threads.length, 3);
  checked('C12', { initialUnread: unread, nav, accepted, attempts: 3, proposals: linked.proposals, related: linked.related });

  const note = await owner.write('note.save', { threadId, text: '仅当前线程参考条目' });
  const source = { replyTo: sent.messageId, references: [note.messageId],
    attachments: [{ name: '来源.txt', type: 'text/plain', data: 'data:text/plain;base64,SGVsbG8=' }] };
  const draft = { text: '草稿甲', mode: 'relay', relay: true, targets: [memberId,cat.id], ...source };
  await owner.write('draft.save', { threadId, ...draft });
  await owner.write('draft.save', { threadId: next.threadId, text: '草稿乙', targets: [cat.id] });
  const independent = await owner.view(next.threadId);
  assert.equal(independent.draft.text, '草稿乙');
  assert.equal(independent.draft.mode, 'direct');
  assert.deepEqual(independent.draft.attachments, []);
  assert.deepEqual((await owner.view(threadId)).draft, draft);
  assert.equal((await owner.view(other.threadId)).draft, null);
  await owner.write('draft.save', { threadId: next.threadId, ...draft }, 403);
  await owner.write('note.save', { threadId: other.threadId, text: '不允许', references: source.references }, 403);
  await owner.write('note.save', { threadId: next.threadId, text: '不允许', replyTo: source.replyTo }, 403);
  await owner.write('note.save', { threadId, text: '不允许', attachments: [{ ...source.attachments[0], name: '../bad' }] }, 400);
  const publish = input('note.save', { threadId, text: '保存消息及来源', ...source });
  const result = await owner.api('commands', publish);
  assert.deepEqual(await owner.api('commands', publish), result);
  await owner.api('commands', { ...publish, text: '不同内容' }, 409);
  const history = await owner.view(threadId);
  assert.equal(history.draft, null);
  assert.equal((await owner.view(next.threadId)).draft.text, '草稿乙');
  const message = history.messages.find(m => m.id === result.messageId);
  assert.equal(message.mode, 'note');
  assert.deepEqual(message.targets, []);
  for (const [field, value] of Object.entries(source)) assert.deepEqual(message[field], value);
  assert.equal(history.messages.filter(m => m.text === publish.text).length, 1);
  checked('C13', { draft, independent: independent.draft, source, stored: result });
  const rules = '仅项目甲的限制';
  await owner.write('project.rules', { threadId, rules });
  assert.equal((await owner.view(next.threadId)).rules, rules);
  assert.equal((await owner.view(other.threadId)).rules, '');
  checked('C16-storage', { scopedToProject: true, injectionVerified: false });

  await owner.write('draft.save', { threadId, ...draft });
  const search = 'search?' + new URLSearchParams({ threadId, q: publish.text });
  const firstDenial = report.denials.length;
  await guest.project(threadId, 403);
  await guest.api(search, undefined, 403);
  await guest.api('route-preview', { threadId, text: '@all hi' }, 403);
  await guest.write('team.update', { threadId, name: 'denied' }, 403);
  await guest.write('thread.create', { projectId, name: 'denied' }, 403);
  await guest.write('project.create', { teamId, name: 'denied' }, 403);
  await guest.write('note.save', { threadId, text: 'denied', userId: initial.userId }, 403);
  await owner.write('access.grant', { threadId, grantee: outsider.userId });
  const shared = await guest.view(threadId);
  assert.equal(shared.role, 'reader');
  assert.deepEqual((await guest.api(search)).map(item => item.id), [message.id]);
  assert.equal(shared.messages.find(m => m.id === message.id).text, publish.text);
  for (const value of [draft.text, rules, cat.accountId, source.attachments[0].data, accepted.linkedThreadId]) {
    assert.ok(!JSON.stringify(shared).includes(value), 'reader received owner-only data');
  }
  await guest.project(next.threadId, 403);
  await guest.write('draft.save', { threadId, ...draft }, 403);
  await guest.write('thread.accept', { threadId, proposalId }, 403);
  await guest.write('access.grant', { threadId, grantee: outsider.userId }, 403);
  const grant = await guest.api('delegations', { scope: 'projection' });
  assert.equal((await guest.api(threadPath(threadId), undefined, 200, grant)).thread.role, 'reader');
  await guest.api('commands', input('note.save', { threadId, text: 'denied' }), 403, grant);
  const beforeRevoke = (await guest.project()).cursor;
  await owner.write('access.revoke', { threadId, grantee: outsider.userId });
  await guest.project(threadId, 403);
  await guest.api(search, undefined, 403);
  await guest.api(threadPath(threadId), undefined, 403, grant);
  const filtered = await guest.events(beforeRevoke, ['projection.reset']);
  const after = await guest.project();
  assert.deepEqual(after.projects, []);
  assert.deepEqual(filtered, [{ id: after.cursor, type: 'projection.reset' }]);
  await guest.api('delegations', { revoke: grant.id });
  await guest.api(threadPath(), undefined, 403, grant);
  assert.deepEqual((await owner.view(threadId)).draft, draft);
  assert.ok(report.denials.slice(firstDenial).every(entry => entry.status === 403));
  checked('F04', { denied: report.denials.slice(firstDenial), sharedRole: shared.role, filtered });
  assert.equal((await owner.api('health')).pid, health.pid);
  assert.equal(report.requests.filter(item => item.action === 'message.send').length, 1);
}

try {
  await exercise();
  report.status = 'PASS';
} catch (error) {
  report.status = 'FAIL';
  report.failure = { message: error.message.slice(0, 500), at: error.stack.split('\n').find(line => line.includes('exercise (')) };
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  report.ended = new Date().toISOString();
  save();
  console.log('M3.2 workspace HTTP', report.status, file);
}
