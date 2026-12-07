import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { catRegistry } from '@cat-cafe/shared';
import Database from 'better-sqlite3';
import { windowsPowerShellEnv, windowsPowerShellPath } from '../../dist/config/win32-fs-security.js';
import { AcpAgentService } from '../../dist/domains/cats/services/agents/providers/acp/AcpAgentService.js';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { AcpProcessPool } from '../../dist/domains/cats/services/agents/providers/acp/AcpProcessPool.js';
import { retainAgyAcpProfileCarrier } from '../../dist/domains/cats/services/agents/providers/acp/agy/agy-acp-profile-carrier.js';
import { validateAgyAcpRecoverySnapshot } from '../../dist/domains/cats/services/agents/providers/acp/agy/agy-acp-recovery-validation.js';
import * as agyRecovery from '../../dist/domains/cats/services/agents/providers/acp/agy/agy-acp-session-recovery.js';
import { AcpProviderJobExitTimeout } from '../../dist/domains/cats/services/agents/providers/acp/lifecycle/acp-child-shutdown.js';
import {
  pendingAcpPoolRetirement,
  trackAcpPoolRetirement,
} from '../../dist/domains/cats/services/agents/providers/acp/pool/acp-pool-retirement-registry.js';
import { acquireAgyNativeProfileTurnAsync } from '../../dist/domains/cats/services/agents/providers/agy-native/profile-turn/async.js';
import { SessionChainStore } from '../../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { powershellArgs, WINDOWS_JOB_INTEROP_SOURCE } from '../../dist/utils/windows-job-native.js';
import { queryWindowsJobStopEvidence } from '../../dist/utils/windows-job-owner.js';
import { prepareWindowsProviderHost } from '../../dist/utils/windows-provider-host.js';
import { invokeKnownHostSession } from '../helpers/known-host-session-fixture.js';

const { resolveAgyAcpLegacyDataRoot, restoreAgyAcpSessionSnapshot } = agyRecovery;
const originalId = '76717c81-70fa-417f-82fb-03964cec5b9e';
const otherId = '4f95bb52-58a7-4fbf-8aae-10ebe739ed91';

function varint(value) {
  const bytes = [];
  while (value >= 128) {
    bytes.push((value % 128) | 128);
    value = Math.floor(value / 128);
  }
  bytes.push(value);
  return Buffer.from(bytes);
}

function field(number, value) {
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
}

function multiWorkspaceMetadata(projects, workspaces = projects) {
  return Buffer.concat([
    ...projects.map((uri) => field(1, Buffer.concat([field(1, uri), field(3, '')]))),
    field(6, originalId),
    ...workspaces.map((uri) => field(7, uri)),
  ]);
}

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'agy-recovery-gate-'));
  const paths = ['workspace with spaces', 'other-workspace', 'profile'].map((part) => {
    const path = join(root, part);
    mkdirSync(path);
    return realpathSync(path);
  });
  const [workspaceRoot, otherWorkspace, profileHome] = paths;
  const db = new Database(':memory:');
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT);
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
  `);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run('trajectory', originalId);
  const metadata = ({ id = originalId, project = workspaceRoot, cwd = workspaceRoot } = {}) =>
    Buffer.concat([field(1, field(1, pathToFileURL(project).href)), field(6, id), field(7, pathToFileURL(cwd).href)]);
  const setMetadata = (data) =>
    db.prepare("INSERT OR REPLACE INTO trajectory_metadata_blob VALUES ('main', ?)").run(data);
  setMetadata(metadata());
  const binding = {
    v: 1,
    carrier: 'agy_acp',
    cliSessionId: originalId,
    workspaceRoot,
    profileHome,
    l0Hash: 'synthetic',
    model: 'model',
    permissionMode: 'request-review',
    agentName: 'cat-cafe-gemini4',
  };
  const input = {
    database: db,
    memberId: 'gemini4',
    sessionId: originalId,
    workspaceRoot,
    profileHome,
    session: { catId: 'gemini4', cliSessionId: originalId, nativeSessionBinding: binding },
  };
  return { input, db, binding, otherWorkspace, metadata, setMetadata };
}

test('AGY ACP permits recovery when the saved Host and database identities agree', (t) => {
  const { input } = fixture(t);
  assert.doesNotThrow(() => validateAgyAcpRecoverySnapshot(input));
});

test('AGY ACP accepts the legacy ordered workspace pairs with the saved workspace first', (t) => {
  const { input, otherWorkspace, setMetadata } = fixture(t);
  const primary = pathToFileURL(input.workspaceRoot).href;
  const secondary =
    process.platform === 'win32' ? 'file:///Z:/synthetic%20historic%20workspace' : pathToFileURL(otherWorkspace).href;
  setMetadata(multiWorkspaceMetadata([primary, secondary]));
  assert.doesNotThrow(() => validateAgyAcpRecoverySnapshot(input));
});

test('AGY ACP rejects a saved workspace that occurs only as a secondary entry', (t) => {
  const { input, otherWorkspace, setMetadata } = fixture(t);
  setMetadata(multiWorkspaceMetadata([pathToFileURL(otherWorkspace).href, pathToFileURL(input.workspaceRoot).href]));
  assert.throws(() => validateAgyAcpRecoverySnapshot(input), /database workspace/);
});

test('AGY ACP rejects invalid legacy primary paths before resolving them', (t) => {
  const { input, otherWorkspace, setMetadata } = fixture(t);
  const primary = pathToFileURL(input.workspaceRoot).href;
  const secondary = pathToFileURL(otherWorkspace).href;
  const resolve = fs.realpathSync;
  t.mock.method(fs, 'realpathSync', (path) => {
    assert.ok([input.workspaceRoot, input.profileHome].includes(path), 'must not resolve an untrusted metadata path');
    return resolve(path);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  for (const invalid of ['file://remote/share', `${primary}%00`]) {
    setMetadata(multiWorkspaceMetadata([invalid, secondary]));
    assert.throws(() => validateAgyAcpRecoverySnapshot(input), /database workspace/);
    setMetadata(multiWorkspaceMetadata([primary, secondary], [invalid, secondary]));
    assert.throws(() => validateAgyAcpRecoverySnapshot(input), /database workspace/);
  }
});

test('AGY ACP rejects unmatched or malformed auxiliary workspace entries', (t) => {
  const { input, otherWorkspace, setMetadata } = fixture(t);
  const primary = pathToFileURL(input.workspaceRoot).href;
  const secondary = pathToFileURL(otherWorkspace).href;
  const projects = [primary, secondary];
  for (const data of [
    multiWorkspaceMetadata(projects, [primary]),
    multiWorkspaceMetadata(projects, [primary, primary]),
    multiWorkspaceMetadata([primary, `${secondary}#fragment`]),
    multiWorkspaceMetadata([primary, `${secondary}%00`]),
    multiWorkspaceMetadata([primary, 'file://remote/share']),
    multiWorkspaceMetadata([primary, Buffer.from([0xff])]),
    Buffer.concat([multiWorkspaceMetadata(projects), Buffer.from([0x08, 0])]),
    Buffer.concat([
      multiWorkspaceMetadata(projects),
      field(1, Buffer.concat([field(1, primary), field(1, primary)])),
      field(7, primary),
    ]),
  ]) {
    setMetadata(data);
    assert.throws(() => validateAgyAcpRecoverySnapshot(input), /trajectory metadata/);
  }
});

test('AGY ACP rejects a renamed database and conflicting stored IDs', (t) => {
  const { db, input, metadata, setMetadata } = fixture(t);
  db.prepare('UPDATE trajectory_meta SET cascade_id = ?').run(otherId);
  setMetadata(metadata({ id: otherId }));
  assert.throws(() => validateAgyAcpRecoverySnapshot(input), /database identity/);
  db.prepare('UPDATE trajectory_meta SET cascade_id = ?').run(originalId);
  assert.throws(() => validateAgyAcpRecoverySnapshot(input), /database identity/);
});

test('AGY ACP rejects another member or a request departing from the saved Host binding', (t) => {
  const { input, binding, otherWorkspace } = fixture(t);
  const changes = [
    { memberId: 'other-member' },
    { sessionId: otherId },
    { workspaceRoot: otherWorkspace },
    { profileHome: otherWorkspace },
    { session: { ...input.session, catId: 'other-member' } },
    { session: { ...input.session, nativeSessionBinding: { ...binding, agentName: 'cat-cafe-other-member' } } },
    { session: { ...input.session, nativeSessionBinding: undefined } },
  ];
  for (const change of changes) {
    assert.throws(() => validateAgyAcpRecoverySnapshot({ ...input, ...change }), /Host binding/);
  }
});

test('AGY ACP rejects stored project and cwd mismatches independently', (t) => {
  const { input, otherWorkspace, metadata, setMetadata } = fixture(t);
  for (const changes of [{ cwd: otherWorkspace }, { project: otherWorkspace }]) {
    setMetadata(metadata(changes));
    assert.throws(() => validateAgyAcpRecoverySnapshot(input), /database workspace/);
  }
});

test('AGY ACP fails closed for corrupt or ambiguous trajectory metadata', (t) => {
  const { db, input, metadata, setMetadata } = fixture(t);
  for (const data of [Buffer.from([0x3a, 0x20, 0x41]), Buffer.concat([metadata(), field(6, originalId)])]) {
    setMetadata(data);
    assert.throws(() => validateAgyAcpRecoverySnapshot(input), /trajectory metadata/);
  }
  setMetadata(metadata());
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run('second', otherId);
  assert.throws(() => validateAgyAcpRecoverySnapshot(input), /database identity/);
});

async function recoveryFixture(t, { withTarget = true, withSource = true } = {}) {
  const { db, binding, input, otherWorkspace } = fixture(t);
  const store = new SessionChainStore();
  const scope = { userId: 'synthetic-owner', threadId: 'synthetic-thread', catId: input.memberId };
  const session = store.create({ ...scope, cliSessionId: originalId });
  store.update(session.id, { nativeSessionBinding: binding });
  const legacyDataRoot = join(dirname(input.profileHome), 'desktop-home', '.gemini', 'antigravity-cli');
  const source = join(legacyDataRoot, 'conversations', `${originalId}.db`);
  const destination = join(input.profileHome, '.gemini', 'antigravity-cli', 'conversations', `${originalId}.db`);
  if (withSource) {
    mkdirSync(dirname(source), { recursive: true });
    await db.backup(source);
  }
  if (withTarget) mkdirSync(dirname(destination), { recursive: true });
  const request = {
    userId: scope.userId,
    threadId: scope.threadId,
    hostSessionId: session.id,
    memberId: input.memberId,
    sessionId: originalId,
    profileHome: input.profileHome,
    workspaceRoot: input.workspaceRoot,
    legacyDataRoot,
  };
  return { store, session, binding, source, destination, request, otherWorkspace, database: db };
}

test('AGY ACP cannot publish a legacy snapshot without both workspace approvals', async (t) => {
  const { store, binding, request, destination } = await recoveryFixture(t, { withTarget: false });
  const workspaceRoot = join(request.workspaceRoot, 'child');
  mkdirSync(workspaceRoot);
  for (const approved of [request.workspaceRoot, workspaceRoot]) {
    await assert.rejects(
      agyRecovery.prepareAgyAcpResume(
        { store, legacyDataRoot: request.legacyDataRoot },
        { ...request, workspaceRoot, expectedBinding: binding },
        {
          enabled: true,
          carrier: 'acp',
          model: binding.model,
          profileId: request.memberId,
          autoApprove: false,
          trustedWorkspaces: [approved],
        },
      ),
      /workspace requires operator admission/,
    );
    assert.equal(existsSync(destination), false);
  }
});

test('AGY ACP derives its legacy root only from matching managed Desktop paths', (t) => {
  const { input } = fixture(t);
  const home = dirname(input.profileHome);
  const desktopEnv = { HOME: home, USERPROFILE: home, CAT_CAFE_DATA_DIR: join(home, '.cat-cafe') };
  assert.equal(resolveAgyAcpLegacyDataRoot(desktopEnv), join(home, '.gemini', 'antigravity-cli'));
  assert.equal(resolveAgyAcpLegacyDataRoot({ ...desktopEnv, CAT_CAFE_DATA_DIR: undefined }), undefined);
  assert.equal(resolveAgyAcpLegacyDataRoot({ ...desktopEnv, USERPROFILE: input.profileHome }), undefined);
});

for (const [outcome, expectedError, { target = 'missing', legacy = 'valid', workspace } = {}] of [
  ['resumed', null],
  ['legacy source in a trusted child workspace', null, { workspace: 'child' }],
  [
    'legacy source in a trusted unrelated workspace',
    /crosses an unrelated workspace boundary/,
    { workspace: 'unrelated' },
  ],
  ['existing profile database', null, { target: 'valid', legacy: 'wrong-id' }],
  ['existing profile database in a trusted child workspace', null, { target: 'valid', workspace: 'child' }],
  [
    'existing profile database in a trusted unrelated workspace',
    /crosses an unrelated workspace boundary/,
    { target: 'valid', workspace: 'unrelated' },
  ],
  ['existing profile database without a legacy source', null, { target: 'valid', legacy: 'missing' }],
  ['existing profile database with a redirected legacy root', null, { target: 'valid', legacy: 'redirected' }],
  ['empty profile database', /existing profile database could not be validated/, { target: 'empty' }],
  ['misbound profile database', /existing profile database could not be validated/, { target: 'wrong-id' }],
  ['invalid snapshot', /database identity/, { legacy: 'wrong-id' }],
  ['provider refusal', /refused original session/],
  ['different native ID', /restored a different session ID/],
  ['both copies missing', /original session missing/, { legacy: 'missing' }],
]) {
  test(
    `AGY ACP bound continuation preserves identity through ${outcome}`,
    { skip: process.platform !== 'win32' },
    async (t) => {
      const existingTarget = target !== 'missing';
      const missingSource = legacy === 'missing';
      const { store, session, binding, source, destination, request, otherWorkspace, database } = await recoveryFixture(
        t,
        {
          withTarget: existingTarget,
          withSource: !missingSource && legacy !== 'redirected',
        },
      );
      const marker = 'SYNTHETIC-OLD-AGY-CONTEXT';
      if (target === 'empty') writeFileSync(destination, '');
      else if (existingTarget) await database.backup(destination);
      if (legacy === 'redirected') {
        const redirected = join(dirname(request.profileHome), 'redirected-legacy');
        const conversations = join(redirected, 'conversations');
        mkdirSync(conversations, { recursive: true });
        writeFileSync(join(conversations, basename(source)), 'unreadable legacy database');
        mkdirSync(dirname(request.legacyDataRoot), { recursive: true });
        fs.symlinkSync(redirected, request.legacyDataRoot, 'junction');
      }
      for (const [file, kind] of [
        [source, legacy],
        [destination, target],
      ]) {
        if (kind !== 'valid' && kind !== 'wrong-id') continue;
        const db = new Database(file, { fileMustExist: true });
        try {
          db.exec('CREATE TABLE synthetic_history (text TEXT)');
          db.prepare('INSERT INTO synthetic_history VALUES (?)').run(marker);
          if (kind === 'wrong-id') db.prepare('UPDATE trajectory_meta SET cascade_id = ?').run(otherId);
        } finally {
          db.close();
        }
      }
      const sourceBytes = missingSource ? undefined : readFileSync(source);
      const targetBytes = existingTarget ? readFileSync(destination) : undefined;
      const calls = [];
      let loadedContext;
      let releaseCarrier;
      const client = {
        isAlive: true,
        isCwdIntact: true,
        isSafeForSingleFlightReuse: true,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
        async initialize() {
          releaseCarrier = await retainAgyAcpProfileCarrier(request.profileHome);
          calls.push(['initialize', existsSync(destination)]);
        },
        async close() {
          await releaseCarrier?.();
        },
        async newSession() {
          assert.fail('existing AGY session must never be replaced');
        },
        async resumeSession(id, cwd) {
          calls.push(['resume', id, cwd]);
          if (outcome === 'provider refusal') throw new Error('synthetic provider refused original session');
          if (missingSource && !existingTarget) throw new Error('synthetic original session missing');
          const published = new Database(destination, { readonly: true, fileMustExist: true });
          try {
            loadedContext = published.prepare('SELECT text FROM synthetic_history').get().text;
          } finally {
            published.close();
          }
          return {
            sessionId: outcome === 'different native ID' ? otherId : id,
            configOptions: [
              { id: 'model', category: 'model', currentValue: binding.model, options: [{ value: binding.model }] },
            ],
          };
        },
        setSessionPermissionHandler() {},
        onCapacity() {},
        offCapacity() {},
        clearRecentCapacitySignal() {},
        async *promptStream(id, input) {
          calls.push(['prompt', id, input]);
          yield {
            sessionId: id,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: loadedContext } },
          };
          return 'end_turn';
        },
      };
      const { profileHome, workspaceRoot, memberId, sessionId, userId, threadId, legacyDataRoot } = request;
      const invocationWorkspace =
        workspace === 'child'
          ? join(workspaceRoot, 'child')
          : workspace === 'unrelated'
            ? otherWorkspace
            : workspaceRoot;
      if (workspace === 'child') mkdirSync(invocationWorkspace);
      if (!catRegistry.has(memberId)) {
        catRegistry.register(memberId, {
          ...catRegistry.tryGet('gemini38').config,
          id: memberId,
          clientId: 'acp',
          configurationSource: 'native_tool',
          cli: {},
          defaultModel: binding.model,
        });
      }
      const { pool, key } = singleCarrierPool(() => client, workspaceRoot);
      const service = new AcpAgentService({
        catId: memberId,
        pool,
        poolKey: key,
        projectRoot: workspaceRoot,
        modelName: binding.model,
        antigravity: {
          profileHome,
          profile: {
            enabled: true,
            carrier: 'acp',
            model: binding.model,
            profileId: memberId,
            autoApprove: false,
            trustedWorkspaces: [workspaceRoot, invocationWorkspace],
          },
          l0CompilerFn: async () => 'Current synthetic identity.',
        },
      });
      const prompt = 'Read the previous synthetic marker.';
      const desktopHome = dirname(dirname(legacyDataRoot));
      const env = { HOME: desktopHome, USERPROFILE: desktopHome, CAT_CAFE_DATA_DIR: join(desktopHome, '.cat-cafe') };
      const previousEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
      Object.assign(process.env, env);
      let events;
      try {
        events = await Array.fromAsync(
          invokeKnownHostSession(
            {
              registry: {
                create: () => ({ invocationId: 'synthetic-resume', callbackToken: 'fixture-token' }),
                verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
              },
              sessionManager: {
                get: async () => sessionId,
                store: async () => {},
                delete: async () => assert.fail('bound identity must remain in the session cache'),
                resolveWorkingDirectory: () => invocationWorkspace,
              },
              sessionChainStore: store,
              threadStore: {
                get: async () => ({ projectPath: invocationWorkspace, createdBy: userId }),
                updateParticipantActivity: async () => {},
              },
              apiUrl: 'http://127.0.0.1:3102',
            },
            { catId: memberId, service, prompt, userId, threadId, isLastCat: true },
          ),
        );
      } finally {
        for (const [key, value] of Object.entries(previousEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        await pool.closeAll();
      }
      if (!expectedError) {
        assert.deepEqual(
          calls.map(([name]) => name),
          ['initialize', 'resume', 'prompt'],
        );
        assert.deepEqual(calls[0], ['initialize', true]);
        assert.deepEqual(calls[1], ['resume', sessionId, invocationWorkspace]);
        assert.equal(calls[2][1], sessionId);
        assert.ok(calls[2][2].includes(prompt));
        assert.ok(!calls[2][2].includes(marker));
        assert.equal(
          events.some((event) => event.type === 'error'),
          false,
        );
        assert.ok(events.some((event) => event.type === 'text' && event.content === marker));
        const announced = events.find((event) => event.type === 'session_init');
        assert.equal(announced.sessionId, sessionId);
        assert.deepEqual(announced.nativeSessionBinding, binding);
      } else {
        const preparationFailed =
          target === 'empty' ||
          target === 'wrong-id' ||
          (!existingTarget && (legacy === 'wrong-id' || workspace === 'unrelated'));
        const expectedCalls = preparationFailed ? [] : [['initialize', existingTarget || !missingSource]];
        if (!preparationFailed && workspace !== 'unrelated') {
          expectedCalls.push(['resume', sessionId, invocationWorkspace]);
        }
        assert.deepEqual(calls, expectedCalls);
        const error = events.find((event) => event.type === 'error');
        assert.match(error.error, expectedError);
        assert.equal(
          events.some((event) => event.type === 'session_init'),
          false,
        );
        assert.equal(existsSync(destination), existingTarget || (!preparationFailed && !missingSource));
      }
      const active = await store.getActive(memberId, threadId, userId);
      assert.equal(active.id, session.id);
      assert.equal(active.cliSessionId, sessionId);
      assert.deepEqual(active.nativeSessionBinding, binding);
      assert.equal((await store.getChain(memberId, threadId, userId)).length, 1);
      if (sourceBytes) assert.deepEqual(readFileSync(source), sourceBytes);
      else assert.equal(existsSync(source), false);
      if (targetBytes) assert.deepEqual(readFileSync(destination), targetBytes);
    },
  );
}

test('AGY recovery reads the persisted Host record and rejects a substituted request', async (t) => {
  const { store, session, binding, destination, request, otherWorkspace } = await recoveryFixture(t);
  for (const change of [
    { threadId: 'other-thread' },
    { userId: 'other-owner' },
    { memberId: 'other-cat' },
    { hostSessionId: 'missing-record' },
  ]) {
    await assert.rejects(restoreAgyAcpSessionSnapshot(store, { ...request, ...change }), /saved Host session/);
  }
  await assert.rejects(
    restoreAgyAcpSessionSnapshot(store, { ...request, expectedBinding: { ...binding, l0Hash: 'stale' } }),
    /saved Host session/,
  );
  store.update(session.id, { status: 'sealed' });
  await assert.rejects(restoreAgyAcpSessionSnapshot(store, request), /saved Host session/);
  store.update(session.id, { status: 'active' });
  for (const change of [{ sessionId: otherId }, { workspaceRoot: otherWorkspace }, { profileHome: otherWorkspace }]) {
    await assert.rejects(restoreAgyAcpSessionSnapshot(store, { ...request, ...change }), /saved Host binding/);
  }
  store.update(session.id, { nativeSessionBinding: { ...binding, agentName: 'cat-cafe-host-gemini4-readonly' } });
  await assert.rejects(restoreAgyAcpSessionSnapshot(store, request), /saved Host binding/);
  assert.deepEqual(readdirSync(dirname(destination)), []);
  store.update(session.id, { nativeSessionBinding: binding });
  assert.equal(await restoreAgyAcpSessionSnapshot(store, request), destination);
});

test('AGY recovery creates a missing target data root only after acquiring the profile preparation lease', async (t) => {
  const { store, destination, request } = await recoveryFixture(t, { withTarget: false });
  const release = await acquireAgyNativeProfileTurnAsync(request.profileHome, undefined, { preparation: true });
  try {
    await assert.rejects(restoreAgyAcpSessionSnapshot(store, request), /another native turn/i);
    assert.equal(existsSync(join(request.profileHome, '.gemini')), false);
  } finally {
    await release();
  }
  assert.equal(await restoreAgyAcpSessionSnapshot(store, request), destination);
  assert.deepEqual(readdirSync(dirname(destination)), [basename(destination)]);
});

test('AGY recovery does not create a data root through a profile junction', async (t) => {
  const { store, request, otherWorkspace } = await recoveryFixture(t, { withTarget: false });
  fs.symlinkSync(
    otherWorkspace,
    join(request.profileHome, '.gemini'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  await assert.rejects(restoreAgyAcpSessionSnapshot(store, request), /leave the expected data roots/);
  assert.deepEqual(readdirSync(otherWorkspace), []);
});

test('AGY recovery rejects a redirected legacy data root', async (t) => {
  const { store, request, destination } = await recoveryFixture(t, { withTarget: false });
  const link = join(dirname(request.profileHome), 'redirected-root');
  fs.symlinkSync(request.legacyDataRoot, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    restoreAgyAcpSessionSnapshot(store, { ...request, legacyDataRoot: link }),
    /leave the expected data roots/,
  );
  assert.equal(existsSync(dirname(destination)), false);
});

test('AGY recovery keeps the published snapshot available when staging cleanup fails', async (t) => {
  const { store, destination, request } = await recoveryFixture(t);
  const remove = fs.rmSync;
  let heldStage;
  t.mock.method(fs, 'rmSync', (path, options) => {
    if (typeof path === 'string' && basename(path).startsWith('.agy-recovery-')) {
      heldStage = path;
      throw Object.assign(new Error('simulated sharing violation'), { code: 'EPERM' });
    }
    return remove(path, options);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await restoreAgyAcpSessionSnapshot(store, request), destination);
    assert.ok(heldStage);
    const published = statSync(destination, { bigint: true });
    const staged = statSync(join(heldStage, basename(destination)), { bigint: true });
    assert.notEqual(published.ino, 0n);
    assert.equal(published.ino, staged.ino);
    assert.equal(published.dev, staged.dev);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  const release = await acquireAgyNativeProfileTurnAsync(request.profileHome, undefined, { preparation: true });
  await release();
});

test('AGY recovery publishes a backup with committed WAL and leaves the source and existing destination intact', async (t) => {
  const { store, source, destination, request } = await recoveryFixture(t);
  const writer = new Database(source);
  try {
    writer.pragma('journal_mode = WAL');
    writer.pragma('wal_autocheckpoint = 0');
    writer.exec("CREATE TABLE marker (value TEXT); INSERT INTO marker VALUES ('committed-to-wal')");
    const sourceBytes = readFileSync(source);
    const walBytes = readFileSync(`${source}-wal`);
    assert.equal(await restoreAgyAcpSessionSnapshot(store, request), destination);
    const published = new Database(destination, { readonly: true, fileMustExist: true });
    try {
      assert.deepEqual(published.prepare('SELECT value FROM marker').get(), { value: 'committed-to-wal' });
    } finally {
      published.close();
    }
    assert.deepEqual(readFileSync(source), sourceBytes);
    assert.deepEqual(readFileSync(`${source}-wal`), walBytes);
    const publishedBytes = readFileSync(destination);
    writer.exec("UPDATE marker SET value = 'second-snapshot'");
    await assert.rejects(restoreAgyAcpSessionSnapshot(store, request), { code: 'EEXIST' });
    assert.deepEqual(readFileSync(destination), publishedBytes);
    assert.deepEqual(readFileSync(source), sourceBytes);
    assert.deepEqual(readFileSync(`${source}-wal`).subarray(0, walBytes.length), walBytes);
    assert.deepEqual(readdirSync(dirname(destination)), [`${originalId}.db`]);
  } finally {
    writer.close();
  }
});

function singleCarrierPool(create, workspaceRoot) {
  return {
    pool: new AcpProcessPool({ maxLiveProcesses: 1 }, { supportsMultiplexing: false }, create),
    key: { projectPath: workspaceRoot, providerProfile: 'synthetic-agy' },
  };
}

function isSyntheticProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

function writeSyntheticJobProvider(root, descendantLifeMs = 20000) {
  const providerScript = join(root, 'synthetic-provider.cjs');
  const pidsFile = join(root, 'provider-pids.json');
  const stopFile = join(root, 'stop-provider');
  writeFileSync(
    providerScript,
    [
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      "const { createInterface } = require('node:readline');",
      `const descendant = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${descendantLifeMs})'], {`,
      "  detached: true, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true,",
      '});',
      'descendant.unref();',
      `fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify([process.pid, descendant.pid]));`,
      "createInterface({ input: process.stdin }).on('line', (line) => {",
      '  const { id } = JSON.parse(line);',
      "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } }) + '\\n');",
      '});',
      `setInterval(() => { if (fs.existsSync(${JSON.stringify(stopFile)})) process.exit(0); }, 20);`,
    ].join('\n'),
  );
  return { providerScript, pidsFile, stopFile };
}

async function holdSyntheticJobHandle(job, root) {
  const releasePath = join(root, 'release-job-handle');
  const literal = (value) => `'${value.replaceAll("'", "''")}'`;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -TypeDefinition @'",
    WINDOWS_JOB_INTEROP_SOURCE,
    "'@",
    `$handle = [ClowderJobInterop]::OpenJobObject(4, $false, ${literal(job.jobName)})`,
    "if ($handle -eq [IntPtr]::Zero) { throw 'Cannot open the synthetic Job' }",
    'try {',
    "  Write-Output 'held'",
    '  [Console]::Out.Flush()',
    '  $deadline = [DateTime]::UtcNow.AddSeconds(45)',
    `  while (!(Test-Path -LiteralPath ${literal(releasePath)}) -and [DateTime]::UtcNow -lt $deadline) {`,
    '    Start-Sleep -Milliseconds 30',
    '  }',
    '} finally {',
    '  [void][ClowderJobInterop]::CloseHandle($handle)',
    '}',
  ].join('\n');
  const holder = spawn(windowsPowerShellPath(), powershellArgs(script), {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: windowsPowerShellEnv(),
  });
  let stderr = '';
  holder.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const output = createInterface({ input: holder.stdout });
  const exited = once(holder, 'exit');
  const release = async () => {
    writeFileSync(releasePath, '');
    await exited;
    output.close();
  };
  try {
    const ready = await Promise.race([
      once(output, 'line').then(([line]) => line),
      exited.then(([code]) => {
        throw new Error(`Synthetic Job holder exited (${code}): ${stderr}`);
      }),
    ]);
    assert.equal(ready, 'held');
    return release;
  } catch (error) {
    await release();
    throw error;
  }
}

for (const failure of ['cwd verification', 'cwd capture']) {
  test(
    `AGY ACP releases its acquired carrier and unused host after failed ${failure}`,
    {
      skip: process.platform !== 'win32',
      timeout: 45_000,
    },
    async (t) => {
      const { store, destination, request } = await recoveryFixture(t, { withTarget: false });
      const { profileHome, workspaceRoot } = request;
      let acquired = false;
      let job;
      const fail = () => {
        assert.equal(acquired, true);
        assert.ok(job && isSyntheticProcessAlive(job.apiPid) && existsSync(job.path));
        throw new Error(`synthetic failed ${failure}`);
      };
      const client = new AcpClient({
        command: process.execPath,
        args: [],
        cwd: workspaceRoot,
        preparedSpawn: { command: process.execPath, args: [] },
        verifyBootstrapCwd: failure === 'cwd verification' ? fail : undefined,
        acquireCarrierLease: async () => {
          const release = await retainAgyAcpProfileCarrier(profileHome);
          acquired = true;
          return release;
        },
        prepareProviderHost: async () => {
          const host = await prepareWindowsProviderHost({ dataDir: join(dirname(profileHome), 'job-evidence') });
          job = host.job;
          return {
            ...host,
            launch: () => assert.fail('provider must not launch after directory validation failed'),
          };
        },
      });
      if (failure === 'cwd capture') t.mock.method(client.cwdIdentityTracker, 'capture', fail);
      const { pool, key } = singleCarrierPool(() => client, workspaceRoot);
      try {
        await assert.rejects(pool.acquire(key), new RegExp(`synthetic failed ${failure}`));
        assert.ok(job);
        assert.equal(isSyntheticProcessAlive(job.apiPid), false);
        assert.equal(existsSync(job.path), false);
        assert.equal(await restoreAgyAcpSessionSnapshot(store, request), destination);
      } finally {
        await pool.closeAll();
      }
    },
  );
}

test('AGY ACP keeps recovery fenced across a close error and releases after a late native exit', async (t) => {
  const { store, destination, request } = await recoveryFixture(t, { withTarget: false });
  const child = Object.assign(new EventEmitter(), {
    pid: 42000,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {
      this.emit('error', new Error('synthetic close failure'));
      return false;
    },
  });
  child.stdin.once('data', (line) => {
    const { id } = JSON.parse(line.toString());
    setImmediate(() =>
      child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } }) + '\n'),
    );
  });
  const client = new AcpClient({
    command: 'synthetic-agy',
    args: [],
    cwd: request.workspaceRoot,
    acquireCarrierLease: () => retainAgyAcpProfileCarrier(request.profileHome),
    spawnFn: () => child,
  });
  const { pool, key } = singleCarrierPool(() => client, request.workspaceRoot);
  try {
    await pool.acquire(key);
    child.emit('error', new Error('synthetic transport error'));
    assert.equal(client.isAlive, false);
    assert.equal(client.hasExited, false);
    await assert.rejects(pool.closeAll(), /ACP process shutdown failed/);
    await assert.rejects(restoreAgyAcpSessionSnapshot(store, request), /another native turn/i);
    assert.equal(existsSync(dirname(destination)), false);
    child.emit('exit', 1, null);
    assert.ok(client.releasingCarrierLease);
    await client.releasingCarrierLease;
    assert.equal(client.hasExited, true);
    assert.equal(await restoreAgyAcpSessionSnapshot(store, request), destination);
  } finally {
    if (client.pid && !client.hasExited) child.emit('exit', 1, null);
    await client.releasingCarrierLease;
    await pool.closeAll().catch(() => {});
  }
});

test('AGY ACP cancellation during host preparation closes the unused host before recovery', async (t) => {
  const { store, destination, request } = await recoveryFixture(t, { withTarget: false });
  const entered = Promise.withResolvers();
  const prepared = Promise.withResolvers();
  const cancel = new AbortController();
  const reason = new Error('synthetic cancellation during host preparation');
  let launches = 0;
  let closeCount = 0;
  const host = {
    job: { path: join(request.profileHome, 'synthetic-unlaunched-job.json') },
    launch() {
      launches++;
      throw new Error('provider must stay unlaunched');
    },
    async close() {
      closeCount++;
      return { verdict: 'absent' };
    },
  };
  const client = new AcpClient({
    command: 'synthetic-agy',
    args: [],
    cwd: request.workspaceRoot,
    acquireCarrierLease: () => retainAgyAcpProfileCarrier(request.profileHome),
    prepareProviderHost: () => {
      entered.resolve();
      return prepared.promise;
    },
  });
  const { pool, key } = singleCarrierPool(() => client, request.workspaceRoot);
  const pending = pool.acquire(key, { retirementSignal: cancel.signal });
  void pending.catch(() => {});
  try {
    await entered.promise;
    cancel.abort(reason);
    await assert.rejects(restoreAgyAcpSessionSnapshot(store, request), /another native turn/i);
    prepared.resolve(host);
    await assert.rejects(pending, (error) => error === reason);
    assert.equal(launches, 0);
    assert.equal(closeCount, 1);
    assert.equal(await restoreAgyAcpSessionSnapshot(store, request), destination);
  } finally {
    prepared.resolve(host);
    await pending.catch(() => {});
    await pool.closeAll();
  }
});

for (const phase of ['host preparation', 'cwd verification']) {
  test(
    `Windows AGY ACP cancellation during ${phase} retires the unlaunched Job before recovery`,
    { skip: process.platform !== 'win32', timeout: 45_000 },
    async (t) => {
      const { store, destination, request } = await recoveryFixture(t, { withTarget: false });
      const { profileHome, workspaceRoot } = request;
      const prepared = Promise.withResolvers();
      const finishPreparing = Promise.withResolvers();
      const cancel = new AbortController();
      const reason = new Error(`synthetic cancellation during ${phase}`);
      const launch = t.mock.fn(() => assert.fail('cancelled provider must not launch'));
      const client = new AcpClient({
        command: process.execPath,
        args: [],
        cwd: workspaceRoot,
        preparedSpawn: { command: process.execPath, args: [] },
        acquireCarrierLease: () => retainAgyAcpProfileCarrier(profileHome),
        verifyBootstrapCwd: phase === 'cwd verification' ? () => cancel.abort(reason) : undefined,
        prepareProviderHost: async () => {
          const host = await prepareWindowsProviderHost({ dataDir: join(dirname(profileHome), 'job-evidence') });
          prepared.resolve(host.job);
          await finishPreparing.promise;
          return { ...host, launch };
        },
      });
      const { pool, key } = singleCarrierPool(() => client, workspaceRoot);
      const pending = pool.acquire(key, { retirementSignal: cancel.signal });
      void pending.catch(prepared.reject);
      try {
        const job = await prepared.promise;
        assert.equal(isSyntheticProcessAlive(job.apiPid), true);
        assert.equal(existsSync(job.path), true);
        if (phase === 'host preparation') cancel.abort(reason);
        await assert.rejects(restoreAgyAcpSessionSnapshot(store, request), /another native turn/i);
        assert.equal(existsSync(dirname(destination)), false);
        finishPreparing.resolve();
        await assert.rejects(pending, (error) => error === reason);
        assert.equal(launch.mock.callCount(), 0);
        assert.equal(isSyntheticProcessAlive(job.apiPid), false);
        assert.equal((await queryWindowsJobStopEvidence(job)).verdict, 'absent');
        assert.equal(existsSync(job.path), false);
        assert.equal(await restoreAgyAcpSessionSnapshot(store, request), destination);
      } finally {
        finishPreparing.resolve();
        await pending.catch(() => {});
        await pool.closeAll();
      }
    },
  );
}

test(
  'Windows AGY ACP waits for a surviving descendant and rechecks inconclusive Job observations',
  {
    skip: process.platform !== 'win32',
    timeout: 45_000,
  },
  async (t) => {
    const { store, destination, request } = await recoveryFixture(t, { withTarget: false });
    const root = dirname(request.profileHome);
    const { providerScript, pidsFile, stopFile } = writeSyntheticJobProvider(root);
    const evidence = Promise.withResolvers();
    const returnPresent = Promise.withResolvers();
    const rechecked = Promise.withResolvers();
    const returnAbsent = Promise.withResolvers();
    let jobPath;
    let checks = 0;
    const client = new AcpClient({
      command: process.execPath,
      args: [providerScript],
      cwd: request.workspaceRoot,
      inheritParentEnv: false,
      preparedSpawn: { command: process.execPath, args: [providerScript] },
      acquireCarrierLease: () => retainAgyAcpProfileCarrier(request.profileHome),
      prepareProviderHost: async () => {
        const host = await prepareWindowsProviderHost({ dataDir: join(root, 'job-evidence') });
        jobPath = host.job.path;
        return {
          ...host,
          async close() {
            if (++checks === 1) {
              evidence.resolve(await host.close());
              await returnPresent.promise;
              // Inject interim reports at the ACP boundary; the final observation is native.
              return { verdict: 'present', activeProcesses: 1, reason: 'synthetic_job_still_present' };
            }
            if (checks === 2) return { verdict: 'unknown', reason: 'synthetic_query_unavailable' };
            if (checks === 3) throw new Error('synthetic transient Job query failure');
            const outcome = await host.close();
            rechecked.resolve(outcome);
            await returnAbsent.promise;
            return outcome;
          },
        };
      },
    });
    const { pool, key } = singleCarrierPool(() => client, request.workspaceRoot);
    try {
      await pool.acquire(key);
      assert.ok(jobPath && existsSync(jobPath));
      const [provider, descendant] = JSON.parse(readFileSync(pidsFile, 'utf8'));
      assert.ok(isSyntheticProcessAlive(provider) && isSyntheticProcessAlive(descendant));
      writeFileSync(stopFile, '');
      for (let attempt = 0; attempt < 100 && isSyntheticProcessAlive(provider); attempt++) await delay(10);
      assert.equal(isSyntheticProcessAlive(provider), false);
      assert.equal(isSyntheticProcessAlive(descendant), true);
      await assert.rejects(restoreAgyAcpSessionSnapshot(store, request), /another native turn/i);
      assert.equal(isSyntheticProcessAlive(descendant), true);
      const stopped = pool.closeAll();
      void stopped.catch(() => {});
      assert.equal((await evidence.promise).verdict, 'absent');
      assert.equal(isSyntheticProcessAlive(descendant), false);
      assert.equal(client.hasExited, false);
      await assert.rejects(restoreAgyAcpSessionSnapshot(store, request), /another native turn/i);
      returnPresent.resolve();
      const [confirmed] = await Promise.all([
        Promise.race([
          rechecked.promise,
          stopped.then(() => assert.fail('close must wait for the next Job observation')),
        ]),
        delay(400),
      ]);
      assert.equal(confirmed.verdict, 'absent');
      assert.equal(checks, 4);
      assert.equal(client.hasExited, false);
      await assert.rejects(restoreAgyAcpSessionSnapshot(store, request), /another native turn/i);
      assert.equal(existsSync(dirname(destination)), false);
      returnAbsent.resolve();
      await stopped;
      assert.equal(client.hasExited, true);
      assert.equal(existsSync(jobPath), false);
      assert.equal(await restoreAgyAcpSessionSnapshot(store, request), destination);
    } finally {
      returnPresent.resolve();
      returnAbsent.resolve();
      await pool.closeAll().catch(() => {});
    }
  },
);

async function jobRetirementFixture(t, { failRelease = false } = {}) {
  const { store, destination, request } = await recoveryFixture(t, { withTarget: false });
  const jobPath = join(request.profileHome, 'synthetic-job.json');
  writeFileSync(jobPath, '{}');
  let releaseAfterFailure;
  const child = Object.assign(new EventEmitter(), {
    pid: 43000,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  child.stdin.once('data', (line) => {
    const { id } = JSON.parse(line.toString());
    setImmediate(() =>
      child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } }) + '\n'),
    );
  });
  const client = new AcpClient({
    command: 'synthetic-agy',
    args: [],
    cwd: request.workspaceRoot,
    async acquireCarrierLease() {
      const release = await retainAgyAcpProfileCarrier(request.profileHome);
      if (!failRelease) return release;
      releaseAfterFailure = release;
      return async () => {
        throw new Error('synthetic carrier release failure');
      };
    },
    prepareProviderHost: async () => ({
      job: { path: jobPath },
      launch: () => child,
      close: async () => ({ verdict: 'absent' }),
    }),
  });
  const { pool, key } = singleCarrierPool(() => client, request.workspaceRoot);
  await pool.acquire(key);
  return { client, pool, store, request, destination, jobPath, releaseAfterFailure };
}

test(
  'a real Windows Job exceeds the close budget and fences a replacement pool until it is absent',
  { skip: process.platform !== 'win32', timeout: 50_000 },
  async (t) => {
    const { store, destination, request } = await recoveryFixture(t, { withTarget: false });
    const root = dirname(request.profileHome);
    const { providerScript, pidsFile } = writeSyntheticJobProvider(root, 60000);
    let job;
    let releaseHandle;
    let replacement;
    const client = new AcpClient({
      command: process.execPath,
      args: [providerScript],
      cwd: request.workspaceRoot,
      inheritParentEnv: false,
      preparedSpawn: { command: process.execPath, args: [providerScript] },
      acquireCarrierLease: () => retainAgyAcpProfileCarrier(request.profileHome),
      prepareProviderHost: async () => {
        const host = await prepareWindowsProviderHost({ dataDir: join(root, 'job-evidence') });
        job = host.job;
        return host;
      },
    });
    const { pool, key } = singleCarrierPool(() => client, request.workspaceRoot);
    const timer = new AbortController();
    try {
      await pool.acquire(key);
      const [, descendant] = JSON.parse(readFileSync(pidsFile, 'utf8'));
      assert.ok(isSyntheticProcessAlive(descendant));
      releaseHandle = await holdSyntheticJobHandle(job, root);
      const registry = new Map();
      const closing = pool.closeAll();
      trackAcpPoolRetirement(registry, key.providerProfile, closing);
      const fence = pendingAcpPoolRetirement(registry, key.providerProfile);
      await assert.rejects(
        Promise.race([closing, delay(12_000, undefined, { signal: timer.signal })]),
        (error) => error instanceof AcpProviderJobExitTimeout && client.ownsShutdownTimeout(error),
      );
      assert.equal(client.hasExited, false);
      assert.equal(existsSync(job.path), true);
      assert.equal((await queryWindowsJobStopEvidence(job)).verdict, 'present');
      assert.equal(pendingAcpPoolRetirement(registry, key.providerProfile), fence);
      await assert.rejects(restoreAgyAcpSessionSnapshot(store, request), /another native turn/i);

      let spawns = 0;
      replacement = new AcpProcessPool(
        { maxLiveProcesses: 1 },
        { supportsMultiplexing: false },
        () => {
          spawns++;
          return { isAlive: true, isCwdIntact: true, async initialize() {}, async close() {} };
        },
        'synthetic-successor',
        fence,
      );
      const cancel = new AbortController();
      const reason = new Error('synthetic Windows Job admission cancelled');
      const abandoned = replacement.acquire(key, { retirementSignal: cancel.signal });
      await new Promise((resolve) => setImmediate(resolve));
      cancel.abort(reason);
      await assert.rejects(Promise.race([abandoned, delay(500)]), (error) => error === reason);
      const next = replacement.acquire(key);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(spawns, 0);
      await releaseHandle();
      releaseHandle = undefined;
      const [lease] = await Promise.all([next, delay(400)]);
      assert.equal(await lease.release(), false);
      assert.equal(spawns, 1);
      assert.equal(pendingAcpPoolRetirement(registry, key.providerProfile), undefined);
      assert.equal(client.hasExited, true);
      assert.equal(isSyntheticProcessAlive(descendant), false);
      assert.equal(existsSync(job.path), false);
      assert.equal(await restoreAgyAcpSessionSnapshot(store, request), destination);
    } finally {
      timer.abort();
      await releaseHandle?.();
      await pool.closeAll().catch(() => {});
      await Promise.allSettled([client.releasingCarrierLease, replacement?.closeAll(), delay(400)]);
    }
  },
);

test('AGY ACP retains its Job record and fences recovery when releasing the profile fails', async (t) => {
  const { client, pool, store, request, jobPath, releaseAfterFailure } = await jobRetirementFixture(t, {
    failRelease: true,
  });
  const registry = new Map();
  const key = { projectPath: request.workspaceRoot, providerProfile: 'synthetic-agy' };
  const closing = pool.closeAll();
  trackAcpPoolRetirement(registry, key.providerProfile, closing);
  const fence = pendingAcpPoolRetirement(registry, key.providerProfile);
  const replacement = new AcpProcessPool(
    { maxLiveProcesses: 1 },
    { supportsMultiplexing: false },
    () => assert.fail('release failure must not admit a successor'),
    'synthetic-successor',
    fence,
  );
  try {
    await assert.rejects(closing, /synthetic carrier release failure/);
    await assert.rejects(replacement.acquire(key), /synthetic carrier release failure/);
    assert.equal(pendingAcpPoolRetirement(registry, key.providerProfile), fence);
    assert.equal(client.hasExited, false);
    assert.equal(existsSync(jobPath), true);
    await assert.rejects(restoreAgyAcpSessionSnapshot(store, request), /another native turn/i);
  } finally {
    await replacement.closeAll().catch(() => {});
    await releaseAfterFailure();
  }
});

test('AGY ACP permits recovery if only a retired Job record cannot be cleared', async (t) => {
  const { client, pool, store, destination, request, jobPath } = await jobRetirementFixture(t);
  const remove = fs.rmSync;
  let attempted = false;
  t.mock.method(fs, 'rmSync', (path, options) => {
    if (path === jobPath) {
      attempted = true;
      throw Object.assign(new Error('synthetic Job record cleanup failure'), { code: 'EPERM' });
    }
    return remove(path, options);
  });
  syncBuiltinESMExports();
  try {
    await pool.closeAll();
    assert.equal(attempted, true);
    assert.equal(client.hasExited, true);
    assert.equal(existsSync(jobPath), true);
    assert.equal(await restoreAgyAcpSessionSnapshot(store, request), destination);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('AGY ACP carriers exclude recovery through startup, warm reuse, and the last observed exit', async (t) => {
  const { store, session, destination, request } = await recoveryFixture(t, { withTarget: false });
  const key = { projectPath: request.workspaceRoot, providerProfile: 'synthetic-agy' };
  const children = [];
  const requests = [];
  let failNextSpawn = false;
  const pool = new AcpProcessPool(
    { maxLiveProcesses: 2, idleTtlMs: 60_000, healthCheckIntervalMs: 60_000 },
    { supportsMultiplexing: false, rejectActiveSessionLease: true },
    () =>
      new AcpClient({
        command: 'synthetic-agy',
        args: [],
        cwd: request.workspaceRoot,
        acquireCarrierLease: () => retainAgyAcpProfileCarrier(request.profileHome),
        spawnFn() {
          if (failNextSpawn) throw new Error('synthetic spawn failed before a child existed');
          const stop = Promise.withResolvers();
          const child = Object.assign(new EventEmitter(), {
            pid: 41000 + children.length,
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            kill() {
              stop.resolve();
              return true;
            },
            stopRequested: stop.promise,
            exit() {
              if (this.exitCode !== undefined) return;
              this.exitCode = 0;
              this.emit('exit', 0, null);
            },
          });
          child.stdin.on('data', (line) => {
            const rpc = JSON.parse(line.toString());
            requests.push(rpc);
            const result =
              rpc.method === 'initialize'
                ? { protocolVersion: 1, authMethods: [], agentCapabilities: { sessionCapabilities: { resume: {} } } }
                : { sessionId: rpc.params.sessionId };
            setImmediate(() => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + '\n'));
          });
          children.push(child);
          return child;
        },
      }),
  );
  const original = store.get(session.id);
  try {
    const finishRecovery = await acquireAgyNativeProfileTurnAsync(request.profileHome, undefined, {
      preparation: true,
    });
    try {
      await assert.rejects(pool.acquire(key), /another native turn/i);
      assert.equal(children.length, 0);
    } finally {
      await finishRecovery();
    }
    failNextSpawn = true;
    await assert.rejects(pool.acquire(key), /synthetic spawn failed/);
    failNextSpawn = false;
    const afterSpawnFailure = await acquireAgyNativeProfileTurnAsync(request.profileHome, undefined, {
      preparation: true,
    });
    await afterSpawnFailure();

    const [first, second] = await Promise.all([
      pool.acquire(key, { sessionId: originalId }),
      pool.acquire(key, { sessionId: otherId }),
    ]);
    assert.notEqual(first.client, second.client);
    const firstChild = children.find((child) => child.pid === first.client.pid);
    const secondChild = children.find((child) => child.pid === second.client.pid);
    assert.ok(firstChild && secondChild);
    const nativeMetadata = { antigravity: { systemPrompt: { append: 'synthetic L0' } } };
    assert.equal(
      (await first.client.resumeSession(originalId, request.workspaceRoot, [], nativeMetadata)).sessionId,
      originalId,
    );
    assert.deepEqual(requests.at(-1).params._meta, nativeMetadata);
    pool.rememberSession(key, originalId, first);
    await assert.rejects(restoreAgyAcpSessionSnapshot(store, request), /another native turn/i);
    assert.equal(existsSync(dirname(destination)), false);
    assert.deepEqual(store.get(session.id), original);

    assert.equal(await first.release(), false);
    assert.equal(await second.release(), false);
    const warm = await pool.acquire(key, { sessionId: originalId });
    assert.equal(warm.client, first.client);
    assert.equal(await warm.release(), false);
    firstChild.exit();
    await first.client.close();
    await assert.rejects(restoreAgyAcpSessionSnapshot(store, request), /another native turn/i);
    const closing = pool.closeAll();
    await secondChild.stopRequested;
    await assert.rejects(restoreAgyAcpSessionSnapshot(store, request), /another native turn/i);
    assert.equal(existsSync(dirname(destination)), false);
    secondChild.exit();
    await closing;

    assert.equal(await restoreAgyAcpSessionSnapshot(store, request), destination);
    assert.deepEqual(store.get(session.id), original);
  } finally {
    children.forEach((child) => {
      child.exit();
    });
    await pool.closeAll();
  }
});

test('Windows ACP launch registers every carrier Job on the shared profile before it can run', async (t) => {
  const {
    input: { profileHome, workspaceRoot },
  } = fixture(t);
  if (process.platform === 'win32') {
    const execFile = childProcess.execFile;
    t.mock.method(childProcess, 'execFile', (command, args, options, done) => {
      const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
      if (!script.includes(`ProcessId = ${process.pid}"`)) return execFile(command, args, options, done);
      done(null, JSON.stringify({ pid: process.pid, ppid: process.ppid, startedAt: '2026-01-01T01:02:03.0000000Z' }));
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
  }
  const leasePath = join(profileHome, '.cat-cafe-native-turn.sqlite');
  const readOwner = () => {
    const db = new Database(leasePath, { readonly: true });
    try {
      const row = db.prepare('SELECT owner FROM native_profile_turn WHERE slot = 1').get();
      return row ? JSON.parse(row.owner) : undefined;
    } finally {
      db.close();
    }
  };
  const jobs = [1, 2].map((sessionId) => ({
    jobName: `Local\\ClowderProviderJob-00000000-0000-4000-8000-00000000000${sessionId}`,
    sessionId,
  }));
  const attempts = [];
  const clients = jobs.map((job, index) => {
    const child = Object.assign(new EventEmitter(), {
      pid: 43000 + index,
      exitCode: 0,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    child.stdin.once('data', (line) => {
      const { id } = JSON.parse(line.toString());
      setImmediate(() => child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result: {} })}\n`));
    });
    return new AcpClient({
      command: 'synthetic-agy',
      args: [],
      cwd: workspaceRoot,
      preparedSpawn: { command: 'synthetic-agy', args: [] },
      acquireCarrierLease: () => retainAgyAcpProfileCarrier(profileHome, true),
      prepareProviderHost: async () => {
        const { identity } = readOwner();
        return {
          job: {
            ...job,
            controller: { pid: identity.pid, createdAt: identity.startedAt },
            path: join(profileHome, `synthetic-job-${index}.json`),
          },
          launch() {
            attempts.push(readOwner().windowsCarrierJobs);
            return child;
          },
          close: async () => ({ verdict: 'absent' }),
        };
      },
    });
  });
  try {
    await clients[0].initialize();
    await clients[1].initialize();
    assert.deepEqual(attempts, [[jobs[0]], jobs]);
    await clients[0].close();
    assert.deepEqual(readOwner().windowsCarrierJobs, [jobs[1]]);
    await clients[1].close();
    assert.equal(readOwner(), undefined);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
  }
});
