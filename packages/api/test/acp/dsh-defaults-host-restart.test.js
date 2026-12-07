import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectDshNativeLaunch } from '../../dist/config/native-accounts/dsh-installation.js';
import { AcpAgentService } from '../../dist/domains/cats/services/agents/providers/acp/AcpAgentService.js';
import { AcpClient } from '../../dist/domains/cats/services/agents/providers/acp/AcpClient.js';

const nativeId = 'dsh-original';
const initial = { model: 'flash', effort: 'high', history: [] };
const file = fileURLToPath(import.meta.url);
const isWindows = process.platform === 'win32';

if (process.argv[2] === '--host') {
  const root = process.cwd();
  const turns = JSON.parse(process.argv[3]);
  const { defaultModel, launchEnv, patches = [] } = JSON.parse(readFileSync('admitted-launch.json', 'utf8'));
  const nativeEntry = join(root, 'dsh-install', 'lib', 'bin.js');
  const hasNativeInstall = existsSync(nativeEntry);
  const env = launchEnv ?? (hasNativeInstall ? { DSH_HOME: join(root, 'native-home') } : undefined);
  const dshDefaultsLaunch = hasNativeInstall
    ? {
        command: process.execPath,
        args: [nativeEntry, '--profile', 'acp', ...patches.flatMap((patch) => ['--patch', join(root, patch)])],
        projectRoot: root,
      }
    : undefined;
  const nativeDsh = hasNativeInstall
    ? inspectDshNativeLaunch({
        command: process.execPath,
        args: [nativeEntry, '--profile', 'acp'],
        env,
        projectRoot: root,
      })
    : undefined;
  const client = new AcpClient({
    command: process.execPath,
    args: [join(root, 'carrier.cjs')],
    cwd: root,
    env,
  });
  try {
    await client.initialize();
    const service = new AcpAgentService({
      catId: 'opus',
      projectRoot: root,
      providerName: 'dsh',
      mcpSupport: false,
      dshDefaultModel: defaultModel,
      dshDefaultsLaunch,
      nativeDsh,
      poolKey: { projectPath: root, providerProfile: 'persisted-dsh' },
      pool: {
        async acquire() {
          return { client, release() {} };
        },
      },
    });
    const results = [];
    for (const [model, effort, sessionId] of turns) {
      const events = [];
      for await (const event of service.invoke('continue', {
        workingDirectory: root,
        sessionId,
        executionPreferences: { configurationSource: 'native_tool', model, effort },
      }))
        events.push(event);
      results.push(events);
    }
    // Host lifecycle logging can write to stdout, so keep the receipt separate.
    writeFileSync(process.argv[4], JSON.stringify({ pid: process.pid, results }), { flag: 'wx' });
  } finally {
    await client.close();
  }
} else {
  const carrier = String.raw`
const fs = require('node:fs');
const os = require('node:os');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (value) => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
const wire = (value) => fs.appendFileSync('wire.jsonl', JSON.stringify(value) + '\n');
const originalId = 'dsh-original';
const nativeProfile = fs.existsSync('dsh-install');
const modelValue = (model) => nativeProfile ? JSON.stringify(['fixture', model]) : model;
const models = ['flash', 'pro'];
if (nativeProfile) models.push('host-default', 'member-default');
let state;
let resumed = false;
const describe = (sessionId, session) => ({ sessionId, configOptions: [
  { id: 'model', category: 'model', currentValue: modelValue(session.model),
    options: models.map((model) => ({ value: modelValue(model) })) },
  { id: 'effort', category: 'thought_level', currentValue: session.effort,
    options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] }
] });
rl.on('line', (line) => {
  const { method, params, id: rpcId } = JSON.parse(line);
  if (rpcId === undefined) return;
  wire([method, params?.sessionId ?? null]);
  let result = {};
  if (method === 'initialize') {
    wire(['homedir', os.homedir()]);
    result = { protocolVersion: 1, agentInfo: { name: 'deepseek-harness-acp', version: 'fixture' },
      agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } };
  } else if (method === 'session/new') {
    // After the original session resumed, a session/new is this suite's prompt-free default probe.
    const session = { model: 'flash', effort: 'high', history: [] };
    if (resumed) {
      const probeId = 'dsh-diagnostic';
      fs.writeFileSync('diagnostic-history.json', JSON.stringify(session));
      result = describe(probeId, session);
    } else {
      state = session;
      result = describe(originalId, state);
    }
  } else if (method === 'session/resume') {
    if (params.sessionId !== originalId) {
      send({ id: rpcId, error: { code: -32602, message: 'no such session' } });
      return;
    }
    state = JSON.parse(fs.readFileSync('native.json', 'utf8'));
    resumed = true;
    result = describe(originalId, state);
  } else if (method === 'session/close') {
    result = {};
  } else if (method === 'session/set_config_option') {
    const session = state;
    if (!session) {
      send({ id: rpcId, error: { code: -32602, message: 'no current session' } });
      return;
    }
    if (params.configId === 'model') {
      session.model = nativeProfile ? JSON.parse(params.value)[1] : params.value;
      session.effort = session.model === 'pro' ? 'medium' : 'high';
    } else if (params.configId === 'effort') {
      session.effort = params.value;
    }
    result = describe(originalId, session);
  } else if (method === 'session/prompt') {
    wire(['selection', params.sessionId, state.model, state.effort]);
    const text = state.history[0] ?? 'original history';
    state.history.push(text);
    fs.writeFileSync('native.json', JSON.stringify(state));
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }
    } } });
    result = { stopReason: 'end_turn' };
  }
  send({ id: rpcId, result });
});
`;

  function writeFileAt(cwd, path, content) {
    const target = isAbsolute(path) ? path : join(cwd, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  }

  // Exercise the installed-profile reader against the package's literal configuration format.
  function writeNativeInstall(cwd) {
    writeFileAt(cwd, 'dsh-install/package.json', { name: '@deepseek-ai/dsh', version: '0.2.1-rc.2' });
    writeFileAt(cwd, 'dsh-install/lib/bin.js', '');
    const app = 'dsh-install/node_modules/@deepseek-ai/dsh-acp-app';
    writeFileAt(cwd, `${app}/package.json`, {
      name: '@deepseek-ai/dsh-acp-app',
      version: '0.2.1-rc.2',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    });
    writeFileAt(cwd, `${app}/cordis.patch.yml`, [
      { insert: [{ id: 'acp', name: '@deepseek-ai/dsh-acp', config: { provider: 'fixture', model: 'flash' } }] },
    ]);
  }

  function writeNativeProfile(cwd, home, route) {
    writeFileAt(cwd, join(home, 'profiles', 'acp', 'package.json'), {
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'] } },
    });
    writeFileAt(cwd, join(home, 'profiles', 'acp', 'cordis.patch.yml'), [
      { id: 'acp', config: { provider: 'fixture', model: route } },
    ]);
  }

  function verifyNoErrorAndHistory(receipt) {
    for (const { results } of receipt) {
      assert.equal(
        results[0].some(({ type }) => type === 'error'),
        false,
        JSON.stringify(results),
      );
      assert.match(JSON.stringify(results), /original history/);
    }
  }

  function fixtureRoot() {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-host-restart-'));
    writeFileSync(join(cwd, 'carrier.cjs'), carrier);
    let hostRun = 0;
    const readWire = () => {
      const path = join(cwd, 'wire.jsonl');
      if (!existsSync(path)) return [];
      const text = readFileSync(path, 'utf8').trim();
      return text ? text.split('\n').map(JSON.parse) : [];
    };
    return {
      cwd,
      write: (path, content) => writeFileAt(cwd, path, content),
      nativeState(value) {
        writeFileSync(join(cwd, 'native.json'), JSON.stringify(value));
      },
      admit(value) {
        writeFileSync(join(cwd, 'admitted-launch.json'), JSON.stringify(value));
      },
      run(turns, env = {}) {
        const receipt = join(cwd, `host-${++hostRun}.json`);
        execFileSync(process.execPath, [file, '--host', JSON.stringify(turns), receipt], {
          cwd,
          // Isolate the Host's own DSH home lookup from whichever real installation started the suite.
          env: { ...process.env, DSH_HOME: '', CAT_CAFE_DATA_DIR: join(cwd, 'host-data'), ...env },
        });
        return JSON.parse(readFileSync(receipt, 'utf8'));
      },
      wire: readWire,
      records() {
        const directory = join(cwd, 'host-data', 'dsh-native-overrides');
        return existsSync(directory)
          ? readdirSync(directory).map((name) => JSON.parse(readFileSync(join(directory, name), 'utf8')))
          : [];
      },
      cleanup: () => rmSync(cwd, { recursive: true, force: true }),
    };
  }

  for (const scenario of ['new', 'upgrade', 'unverified']) {
    test(`DSH original-ID defaults across Host processes (${scenario})`, () => {
      const fx = fixtureRoot();
      try {
        const verified = scenario !== 'unverified';
        const existing = scenario !== 'new';
        fx.admit(verified ? { defaultModel: 'flash' } : {});
        if (existing) fx.nativeState({ ...initial, model: 'pro', effort: 'low', history: ['original history'] });
        const first = fx.run([['pro', 'low', existing ? nativeId : undefined]]);
        // Model/effort are now persisted by the native carrier, not the closed Host.
        assert.deepEqual(JSON.parse(readFileSync(join(fx.cwd, 'native.json'), 'utf8')), {
          ...initial,
          model: 'pro',
          effort: 'low',
          history: existing ? ['original history', 'original history'] : ['original history'],
        });
        const second = fx.run(
          verified
            ? [
                ...(existing
                  ? [
                      ['', '', nativeId],
                      ['pro', 'low', nativeId],
                    ]
                  : []),
                ['pro', '', nativeId],
                ['', 'low', nativeId],
                ['pro', 'low', nativeId],
                ['', '', nativeId],
              ]
            : [
                ['', '', nativeId],
                ['', 'low', nativeId],
                ['pro', '', nativeId],
                ['', '', 'missing-id'],
              ],
        );
        assert.notEqual(first.pid, second.pid);
        const wire = fx.wire();
        const bindings = wire.filter(([method]) => ['session/new', 'session/resume'].includes(method));
        const used = wire.filter(([method]) => method === 'selection');
        if (!verified) {
          for (const result of second.results.slice(0, 3)) {
            assert.match(JSON.stringify(result), /dsh_native_defaults_unavailable/);
          }
          assert.ok(second.results[3].some(({ type }) => type === 'error'));
          assert.deepEqual(bindings, [
            ['session/resume', nativeId],
            ['session/resume', nativeId],
            ['session/resume', 'missing-id'],
          ]);
          assert.deepEqual(used, [['selection', nativeId, 'pro', 'low']]);
          return;
        }
        for (const events of [...first.results, ...second.results]) {
          assert.equal(
            events.some(({ type }) => type === 'error'),
            false,
            JSON.stringify(events),
          );
          assert.match(JSON.stringify(events), /original history/);
        }
        assert.deepEqual(used, [
          ['selection', nativeId, 'pro', 'low'],
          ...(existing
            ? [
                ['selection', nativeId, 'flash', 'high'],
                ['selection', nativeId, 'pro', 'low'],
              ]
            : []),
          ['selection', nativeId, 'pro', 'medium'],
          ['selection', nativeId, 'flash', 'low'],
          ['selection', nativeId, 'pro', 'low'],
          ['selection', nativeId, 'flash', 'high'],
        ]);
        assert.deepEqual(bindings, [
          existing ? ['session/resume', nativeId] : ['session/new', null],
          ['session/resume', nativeId],
        ]);
      } finally {
        fx.cleanup();
      }
    });
  }

  test('DSH recovers an overridden pre-upgrade session with no Host record at the tool defaults', () => {
    const fx = fixtureRoot();
    try {
      fx.admit({ patches: ['member.patch.yml'] });
      writeNativeInstall(fx.cwd);
      writeNativeProfile(fx.cwd, join(fx.cwd, 'native-home'), 'pro');
      fx.write('native-home/cordis.patch.yml', [{ id: 'acp', config: { provider: 'fixture', model: 'host-default' } }]);
      fx.write('member.patch.yml', [
        { id: 'session-persistence-jsonl', config: { root: join(fx.cwd, 'external-native-history') } },
        { id: 'acp', config: { provider: 'fixture', model: 'flash' } },
      ]);
      fx.nativeState({ model: 'pro', effort: 'low', history: ['original history'] });
      const first = fx.run([['', '', nativeId]]);
      const second = fx.run([['', '', nativeId]]);
      assert.notEqual(first.pid, second.pid);
      verifyNoErrorAndHistory([first, second]);
      const wire = fx.wire();
      // Only the original conversation receives prompts and stays the resumed binding.
      assert.deepEqual(
        wire.filter(([method]) => method === 'session/resume'),
        [
          ['session/resume', nativeId],
          ['session/resume', nativeId],
        ],
      );
      assert.deepEqual(
        wire.filter(([method]) => method === 'session/prompt'),
        [
          ['session/prompt', nativeId],
          ['session/prompt', nativeId],
        ],
      );
      assert.deepEqual(
        wire.filter(([method]) => method === 'selection'),
        [
          ['selection', nativeId, 'flash', 'high'],
          ['selection', nativeId, 'flash', 'high'],
        ],
      );
      assert.deepEqual(
        wire.filter(([method]) => method === 'session/new'),
        [],
      );
      assert.equal(existsSync(join(fx.cwd, 'diagnostic-history.json')), false);
      assert.equal(existsSync(join(fx.cwd, 'external-native-history')), false);
      assert.deepEqual(fx.records(), [{ model: false, effort: false }]);
    } finally {
      fx.cleanup();
    }
  });

  test('DSH leaves a never-overridden pre-upgrade session at the tool defaults', () => {
    const fx = fixtureRoot();
    try {
      fx.admit({});
      writeNativeInstall(fx.cwd);
      writeNativeProfile(fx.cwd, join(fx.cwd, 'native-home'), 'flash');
      fx.nativeState({ ...initial, history: ['original history'] });
      const first = fx.run([['', '', nativeId]]);
      const second = fx.run([['', '', nativeId]]);
      assert.notEqual(first.pid, second.pid);
      verifyNoErrorAndHistory([first, second]);
      const wire = fx.wire();
      assert.deepEqual(
        wire.filter(([method]) => method === 'session/resume'),
        [
          ['session/resume', nativeId],
          ['session/resume', nativeId],
        ],
      );
      assert.deepEqual(
        wire.filter(([method]) => method === 'selection'),
        [
          ['selection', nativeId, 'flash', 'high'],
          ['selection', nativeId, 'flash', 'high'],
        ],
      );
      assert.deepEqual(
        wire.filter(([method]) => method === 'session/new'),
        [],
      );
      assert.deepEqual(fx.records(), [{ model: false, effort: false }]);
    } finally {
      fx.cleanup();
    }
  });

  for (const [ambiguous, patch] of [
    ['opaque launch', undefined],
    ['dynamic route', '- id: acp\n  config:\n    provider: fixture\n    model: !!js "env.DSH_MODEL"\n'],
    [
      'mixed insertion',
      [{ id: 'acp', insert: [{ id: 'other', name: 'fixture' }], config: { provider: 'fixture', model: 'flash' } }],
    ],
    ['grouped route', [{ id: 'acp', group: true, config: { provider: 'fixture', model: 'flash' } }]],
  ]) {
    test(`DSH leaves the original session untouched when its defaults are unverified (${ambiguous})`, () => {
      const fx = fixtureRoot();
      try {
        if (patch !== undefined) {
          writeNativeInstall(fx.cwd);
          writeNativeProfile(fx.cwd, join(fx.cwd, 'native-home'), 'flash');
          fx.write('member.patch.yml', patch);
        }
        fx.admit(patch === undefined ? {} : { patches: ['member.patch.yml'] });
        const native = { model: 'pro', effort: 'low', history: ['original history'] };
        fx.nativeState(native);
        const attempt = fx.run([['', '', nativeId]]);
        assert.match(JSON.stringify(attempt.results), /dsh_native_defaults_unavailable/);
        assert.deepEqual(
          fx.wire().filter(([method]) => method.startsWith('session/')),
          [['session/resume', nativeId]],
        );
        assert.deepEqual(JSON.parse(readFileSync(join(fx.cwd, 'native.json'), 'utf8')), native);
        assert.deepEqual(fx.records(), []);
      } finally {
        fx.cleanup();
      }
    });
  }

  test('DSH records a new native session as known-not-overridden across Host restarts', () => {
    const fx = fixtureRoot();
    try {
      fx.admit({});
      const first = fx.run([['', '', undefined]]);
      const second = fx.run([['', '', nativeId]]);
      assert.notEqual(first.pid, second.pid);
      verifyNoErrorAndHistory([first, second]);
      const wire = fx.wire();
      // The cold Host resumes the recorded, never-overridden session without any new session.
      assert.deepEqual(
        wire.filter(([method]) => method === 'session/new'),
        [['session/new', null]],
      );
      assert.deepEqual(
        wire.filter(([method]) => method === 'session/close'),
        [],
      );
      assert.deepEqual(
        wire.filter(([method]) => method === 'session/set_config_option'),
        [],
      );
      assert.deepEqual(
        wire.filter(([method]) => method === 'session/resume'),
        [['session/resume', nativeId]],
      );
      assert.deepEqual(
        wire.filter(([method]) => method === 'selection'),
        [
          ['selection', nativeId, 'flash', 'high'],
          ['selection', nativeId, 'flash', 'high'],
        ],
      );
      assert.deepEqual(fx.records(), [{ model: false, effort: false }]);
    } finally {
      fx.cleanup();
    }
  });

  test('DSH restores recorded native defaults without a probe after a Host restart', () => {
    const fx = fixtureRoot();
    try {
      fx.admit({});
      const first = fx.run([['pro', 'low', undefined]]);
      const second = fx.run([
        ['pro', '', nativeId],
        ['', '', nativeId],
      ]);
      assert.notEqual(first.pid, second.pid);
      verifyNoErrorAndHistory([first, second]);
      const wire = fx.wire();
      assert.deepEqual(
        wire.filter(([method]) => method === 'session/new'),
        [['session/new', null]],
      );
      assert.deepEqual(
        wire.filter(([method]) => method === 'selection'),
        [
          ['selection', nativeId, 'pro', 'low'],
          ['selection', nativeId, 'pro', 'medium'],
          ['selection', nativeId, 'flash', 'high'],
        ],
      );
    } finally {
      fx.cleanup();
    }
  });

  test('DSH uses the verified installed profile for a pre-upgrade session without a record', () => {
    const fx = fixtureRoot();
    try {
      fx.admit({});
      writeNativeInstall(fx.cwd);
      writeNativeProfile(fx.cwd, join(fx.cwd, 'native-home'), 'flash');
      fx.nativeState({ model: 'pro', effort: 'low', history: ['original history'] });
      const first = fx.run([['', '', nativeId]]);
      const second = fx.run([['', '', nativeId]]);
      assert.notEqual(first.pid, second.pid);
      verifyNoErrorAndHistory([first, second]);
      const wire = fx.wire();
      assert.deepEqual(
        wire.filter(([method]) => method === 'session/new'),
        [],
      );
      assert.deepEqual(
        wire.filter(([method]) => method === 'session/resume'),
        [
          ['session/resume', nativeId],
          ['session/resume', nativeId],
        ],
      );
      assert.deepEqual(
        wire.filter(([method]) => method === 'selection'),
        [
          ['selection', nativeId, 'flash', 'high'],
          ['selection', nativeId, 'flash', 'high'],
        ],
      );
    } finally {
      fx.cleanup();
    }
  });

  for (const [kind, model, effort] of [
    ['model', 'unpublished-model', ''],
    ['effort', '', 'unpublished-effort'],
  ]) {
    test(`DSH does not journal a locally rejected ${kind} preference`, () => {
      const fx = fixtureRoot();
      try {
        fx.admit({ defaultModel: 'flash' });
        fx.nativeState({ ...initial, history: ['original history'] });
        const rejected = fx.run([[model, effort, nativeId]]);
        assert.ok(
          rejected.results[0].some(({ type }) => type === 'error'),
          JSON.stringify(rejected.results),
        );
        const rejectedWire = fx.wire();
        // Local validation fails before any provider write or prompt.
        assert.equal(
          rejectedWire.some(([method]) => method === 'session/set_config_option'),
          false,
        );
        assert.equal(
          rejectedWire.some(([method]) => method === 'session/prompt'),
          false,
        );
        // A rejected selection must not become a recorded override that blocks clearing.
        assert.deepEqual(fx.records(), []);
        const cleared = fx.run([['', '', nativeId]]);
        verifyNoErrorAndHistory([cleared]);
        const wire = fx.wire();
        assert.deepEqual(
          wire.filter(([method]) => method === 'selection'),
          [['selection', nativeId, 'flash', 'high']],
        );
        assert.deepEqual(
          wire.filter(([method]) => method === 'session/prompt'),
          [['session/prompt', nativeId]],
        );
        assert.deepEqual(fx.records(), [{ model: false, effort: false }]);
      } finally {
        fx.cleanup();
      }
    });
  }

  for (const { name, setup, hostEnv, launchEnv, expected, childHome } of [
    {
      name: 'member HOME without DSH_HOME',
      setup: (cwd) => {
        const hostHome = join(cwd, 'host-home');
        const memberHome = join(cwd, 'member-home');
        writeNativeInstall(cwd);
        writeNativeProfile(cwd, join(hostHome, '.dsh'), 'host-default');
        writeNativeProfile(cwd, join(memberHome, '.dsh'), 'member-default');
        return { hostHome, memberHome };
      },
      hostEnv: ({ hostHome }) => ({ HOME: hostHome, USERPROFILE: hostHome }),
      launchEnv: ({ memberHome }) => ({ HOME: memberHome, ...(isWindows ? { USERPROFILE: memberHome } : {}) }),
      expected: 'member-default',
      childHome: ({ memberHome }) => memberHome,
    },
    {
      name: 'explicit member DSH_HOME',
      setup: (cwd) => {
        const hostHome = join(cwd, 'host-home');
        const memberHome = join(cwd, 'member-home');
        writeNativeInstall(cwd);
        writeNativeProfile(cwd, join(hostHome, '.dsh'), 'host-default');
        writeNativeProfile(cwd, join(memberHome, '.dsh'), 'member-default');
        return { hostHome, memberHome };
      },
      hostEnv: ({ hostHome }) => ({ HOME: hostHome, USERPROFILE: hostHome }),
      launchEnv: ({ memberHome }) => ({ DSH_HOME: join(memberHome, '.dsh') }),
      expected: 'member-default',
      childHome: ({ hostHome }) => hostHome,
    },
    {
      name: 'inherited DSH_HOME with a different Host HOME',
      setup: (cwd) => {
        const hostHome = join(cwd, 'host-home');
        const memberHome = join(cwd, 'member-home');
        writeNativeInstall(cwd);
        writeNativeProfile(cwd, join(hostHome, '.dsh'), 'host-default');
        writeNativeProfile(cwd, join(memberHome, '.dsh'), 'member-default');
        return { hostHome, memberHome };
      },
      hostEnv: ({ hostHome, memberHome }) => ({
        HOME: hostHome,
        USERPROFILE: hostHome,
        DSH_HOME: join(memberHome, '.dsh'),
      }),
      launchEnv: () => ({}),
      expected: 'member-default',
      childHome: ({ hostHome }) => hostHome,
    },
    {
      name: 'Host and member share one HOME',
      setup: (cwd) => {
        const sharedHome = join(cwd, 'shared-home');
        writeNativeInstall(cwd);
        writeNativeProfile(cwd, join(sharedHome, '.dsh'), 'member-default');
        return { hostHome: sharedHome, memberHome: sharedHome };
      },
      hostEnv: ({ hostHome }) => ({ HOME: hostHome, USERPROFILE: hostHome }),
      launchEnv: ({ memberHome }) => ({ HOME: memberHome, ...(isWindows ? { USERPROFILE: memberHome } : {}) }),
      expected: 'member-default',
      childHome: ({ memberHome }) => memberHome,
    },
  ]) {
    test(`DSH default model follows the launch environment (${name})`, () => {
      const fx = fixtureRoot();
      try {
        const homes = setup(fx.cwd);
        fx.admit({ launchEnv: launchEnv(homes) });
        fx.nativeState({ model: 'pro', effort: 'low', history: ['original history'] });
        const receipt = fx.run([['', '', nativeId]], hostEnv(homes));
        verifyNoErrorAndHistory([receipt]);
        const wire = fx.wire();
        assert.deepEqual(
          wire.filter(([method]) => method === 'homedir'),
          [['homedir', resolve(childHome(homes))]],
        );
        assert.deepEqual(
          wire.filter(([method]) => method === 'session/new'),
          [],
        );
        assert.deepEqual(
          wire.filter(([method]) => method === 'session/resume'),
          [['session/resume', nativeId]],
        );
        assert.deepEqual(
          wire.filter(([method]) => method === 'selection'),
          [['selection', nativeId, expected, 'high']],
        );
      } finally {
        fx.cleanup();
      }
    });
  }
}
