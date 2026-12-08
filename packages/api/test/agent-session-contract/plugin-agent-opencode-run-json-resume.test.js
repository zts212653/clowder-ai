import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AgentSessionBridgeService } from '../../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { readOpenCodeLocalSessionOperation } from '../../dist/domains/cats/services/session/import/OpenCodeLocalSessionWorker.js';
import { createAgentAdapterSessionProvider } from '../../dist/domains/plugin/declared/agent-adapter-session-provider.js';
import {
  catId,
  fixture,
  invocationId,
  model,
  nativeId,
  signal,
} from '../helpers/open-code-run-json-transport-fixture.js';

test(
  'strict resume inspects the exact XDG database read-only before any Worker or Windows Job',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t);
    const before = await readFile(f.database);
    const missing = 'ses_missing';
    assert.equal(
      (await f.transport('openSession', f.resumeParams(missing), signal, f.openContext(missing))).code,
      'resume_unavailable',
    );
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.probes, []);
    assert.deepEqual(f.launches, []);
    const otherCwd = join(f.root, 'other');
    await mkdir(otherCwd);
    const context = f.openContext(nativeId);
    context.cwd = otherCwd;
    context.nativeLaunch = { ...context.nativeLaunch, workingDirectory: otherCwd };
    assert.equal(
      (await f.transport('openSession', { ...f.resumeParams(), cwd: otherCwd }, signal, context)).code,
      'resume_unavailable',
    );
    assert.deepEqual(f.calls, []);
    assert.equal(
      (await f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId))).binding.nativeSessionId,
      nativeId,
    );
    assert.deepEqual(
      f.calls.map(({ action, grant }) => [action, grant]),
      [['openSession', undefined]],
    );
    assert.deepEqual(await readFile(f.database), before);
  },
);

test(
  'OpenCode busy resume fails before prompt or replacement and can retry the same ID after idle',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t, {
      inspectResume: async (input) => {
        const result = await readOpenCodeLocalSessionOperation(input);
        if (!result.ok) throw Object.assign(new Error('fixture read refused'), { code: result.code });
        return result.listing;
      },
    });
    const updateDatabase = (write) => {
      const db = new DatabaseSync(f.database);
      try {
        write(db);
      } finally {
        db.close();
      }
    };
    updateDatabase((db) => {
      db.exec(
        'ALTER TABLE session_v2 ADD COLUMN time_busy INTEGER; ALTER TABLE session_v2 ADD COLUMN time_idle INTEGER;',
      );
      db.prepare('UPDATE session_v2 SET time_busy = ?').run(Date.now());
    });
    const before = await readFile(f.database);
    const provider = createAgentAdapterSessionProvider(
      {
        invoke: async (action, ...args) =>
          action === 'describe' ? { title: 'Fixture OpenCode' } : f.transport(action, ...args),
        catId,
      },
      signal,
    );
    const launch = f.openContext(nativeId).nativeLaunch;
    const bridge = new AgentSessionBridgeService({
      catId,
      provider,
      requireExactResume: true,
      passHostOptions: true,
      resolveHostSession: () => ({ sessionId: invocationId, resumeNativeSessionId: nativeId }),
    });
    const events = await Array.fromAsync(
      bridge.invoke('fixture prompt', {
        invocationId,
        workingDirectory: f.cwd,
        hostSessionId: launch.durableSessionId,
        executionAccountProjectRoot: launch.projectRoot,
        executionPreferences: launch.executionPreferences,
        callbackEnv: { CAT_CAFE_OC_INSTRUCTIONS_ONLY: '1', OPENCODE_CONFIG: f.config },
      }),
    );
    assert.deepEqual(
      events.map(({ type, errorCode }) => [type, errorCode]),
      [
        ['error', 'session_busy'],
        ['done', 'session_busy'],
      ],
    );
    assert.match(events[0].error, /OpenCode.*重试/u);

    const other = join(f.root, 'other');
    await mkdir(other);
    const context = f.openContext(nativeId);
    context.cwd = other;
    context.nativeLaunch = { ...context.nativeLaunch, workingDirectory: other };
    assert.equal(
      (await f.transport('openSession', { ...f.resumeParams(), cwd: other }, signal, context)).code,
      'resume_unavailable',
    );
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.launches, []);
    assert.deepEqual(f.probes, []);
    assert.deepEqual(await readFile(f.database), before);

    updateDatabase((db) => db.exec('UPDATE session_v2 SET time_idle = time_busy'));
    assert.equal(
      (await f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId))).binding.nativeSessionId,
      nativeId,
    );
    updateDatabase((db) => db.exec('UPDATE session_v2 SET time_busy = time_idle + 1'));
    await assert.rejects(f.spawnTurn(), { code: 'session_busy' });
    assert.deepEqual(f.launches, []);

    updateDatabase((db) => db.exec('UPDATE session_v2 SET time_idle = time_busy'));
    await f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId));
    updateDatabase((db) => db.prepare('UPDATE session_v2 SET id = ?').run('ses_lateChangedFixture'));
    await assert.rejects(f.spawnTurn(), { code: 'resume_unavailable' });
    assert.deepEqual(f.launches, []);

    updateDatabase((db) => db.prepare('UPDATE session_v2 SET id = ?').run(nativeId));
    assert.deepEqual(await f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId)), {
      ok: true,
      binding: { state: 'bound', nativeSessionId: nativeId },
    });
    await f.spawnTurn();
    assert.equal(f.launches.length, 1);
    assert.ok(f.launches[0].args.includes(nativeId));
  },
);

test('the implicit role uses its platform profile when XDG is absent on the first turn and on exact resume', async (t) => {
  const first = await fixture(t, { ambient: true, existing: false });
  const newBinding = await first.transport('openSession', first.member, signal, first.openContext());
  assert.deepEqual(newBinding, { ok: true, binding: { state: 'pending_first_input' } });
  const freshArguments = [
    'run',
    '--standalone',
    '-m',
    model,
    '--format',
    'json',
    '--auto',
    '--',
    first.turnParams.prompt,
  ];
  await first.spawnTurn();
  const homeVariable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  assert.equal(first.launches[0].env.XDG_DATA_HOME, join(first.env[homeVariable], '.local', 'share'));
  assert.deepEqual(first.launches[0].args, freshArguments);

  const old = await fixture(t, { ambient: true });
  const oldBinding = await old.transport('openSession', old.resumeParams(), signal, old.openContext(nativeId));
  assert.deepEqual(oldBinding, { ok: true, binding: { state: 'bound', nativeSessionId: nativeId } });
  await old.spawnTurn();
  assert.equal(old.launches[0].env.XDG_DATA_HOME, join(old.env[homeVariable], '.local', 'share'));
  assert.ok(old.launches[0].args.includes(nativeId));
});

test(
  'an explicitly bound OpenCode profile owns exact resume even when global XDG points elsewhere',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await fixture(t);
    const data = f.env.XDG_DATA_HOME;
    const unrelated = join(f.root, 'other-data');
    await mkdir(unrelated);
    f.env.CAT_CAFE_OPENCODE_DATA_HOME = unrelated;
    assert.equal(
      (await f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId))).code,
      'resume_unavailable',
    );
    assert.deepEqual(f.calls, []);
    f.env.CAT_CAFE_OPENCODE_DATA_HOME = 'relative-profile';
    await assert.rejects(
      f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId)),
      /data authority is ambiguous/,
    );
    f.env.XDG_DATA_HOME = unrelated;
    f.env.CAT_CAFE_OPENCODE_DATA_HOME = data;
    assert.equal(
      (await f.transport('openSession', f.resumeParams(), signal, f.openContext(nativeId))).binding.nativeSessionId,
      nativeId,
    );
    await f.spawnTurn();
    assert.equal(f.probes[0][2].XDG_DATA_HOME, data);
    assert.equal(f.launches[0].env.XDG_DATA_HOME, data);
    assert.equal(f.launches[0].env.CAT_CAFE_OPENCODE_DATA_HOME, undefined);
  },
);
