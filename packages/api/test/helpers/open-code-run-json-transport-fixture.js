import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { readOpenCodeLocalSessions } from '../../dist/domains/cats/services/session/import/OpenCodeLocalSessionIndex.js';
import { createOpenCodeRunJsonTransport } from '../../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-opencode-run-json-transport.js';
import { bindWindowsProviderHostScope } from '../../dist/utils/windows-provider-host.js';
import { officialAgentArchiveFixture } from './official-agent-archive-fixture.js';

const { admission, declaration } = officialAgentArchiveFixture('official.agent-opencode', 'opencode-run-json');
const role = {
  clientId: 'opencode',
  carrier: 'cli',
  agentProvider: 'plugin:official.agent-opencode/opencode-run-json',
  configurationSource: 'native_tool',
  mcpSupport: false,
};
const invocationId = 'fixture-turn';
const catId = 'fixture-cat';
const model = 'qa/fixture';
const nativeId = 'ses_realFixture1';
const signal = new AbortController().signal;

async function fixture(
  t,
  {
    archive = admission,
    ambient = false,
    existing = true,
    nativeDefault = false,
    inspectResume = async ({ sessionId, path }) => readOpenCodeLocalSessions(path, { sessionId }),
  } = {},
) {
  const parent = await realpath(tmpdir());
  const root = await realpath(await mkdtemp(join(parent, 'opencv2-')));
  t.after(async () => {
    assert.equal(dirname(root), parent);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const cwd = join(root, 'project');
  const profile = join(root, 'profile');
  const xdg = ambient ? join(profile, '.local', 'share') : join(root, 'data');
  const database = join(xdg, 'opencode', 'opencode.db');
  const config = join(root, '.cat-cafe', 'oc-config-fixture-cat-fixture-turn', 'opencode.json');
  await Promise.all([
    mkdir(cwd),
    ...(ambient ? [mkdir(profile, { recursive: true })] : []),
    ...(existing ? [mkdir(join(xdg, 'opencode'), { recursive: true })] : []),
    mkdir(dirname(config), { recursive: true }),
  ]);
  const instructions = join(dirname(config), 'system-prompt-l0.md');
  await writeFile(instructions, 'Frozen QA role instructions.');
  await writeFile(config, JSON.stringify({ instructions: [instructions, join(root, 'OPENCODE.md')] }));
  if (existing) {
    const sqlite = new DatabaseSync(database);
    sqlite.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, time_updated INTEGER, parent_id TEXT)');
    sqlite.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, NULL)').run(nativeId, cwd, 42);
    sqlite.close();
  }
  const calls = [];
  const probes = [];
  const launches = [];
  const children = [];
  const closedJobs = [];
  const prepared = [];
  let currentRole = ambient ? { ...role, agentProvider: undefined, defaultModel: nativeDefault ? '' : model } : role;
  let probe = { standalone: true, approvalFlag: '--auto', cacheable: true };
  const env = ambient
    ? process.platform === 'win32'
      ? { HOME: cwd, USERPROFILE: profile }
      : { HOME: profile, USERPROFILE: cwd }
    : { XDG_DATA_HOME: xdg };
  const resolve = createOpenCodeRunJsonTransport({
    readEnvironment: () => env,
    readRole: () => currentRole,
    inspectResume,
    resolveExecutable: async () => ({
      path: join(root, process.platform === 'win32' ? 'opencode.exe' : 'opencode'),
      version: '2.4.4',
    }),
    probe: async (...args) => {
      probes.push(args);
      return probe;
    },
  });
  let request;
  let drive;
  const transport = resolve(archive, declaration, async (action, params, _signal, grant) => {
    calls.push({ action, params, grant });
    if (action === 'openSession')
      return {
        ok: true,
        binding: params.resume
          ? { state: 'bound', nativeSessionId: params.resume.nativeSessionId }
          : { state: 'pending_first_input' },
      };
    return drive ? drive(grant) : grant.openProcess(request, signal);
  });
  const selectedModel = nativeDefault ? '' : model;
  const member = { sessionId: invocationId, instructions: 'QA role.', cwd, model: selectedModel };
  const resumeParams = (id = nativeId) => ({ ...member, resume: { nativeSessionId: id, onUnavailable: 'fail' } });
  const launch = {
    catId,
    durableSessionId: 'fixture-session',
    projectRoot: root,
    workingDirectory: cwd,
    executionPreferences: { clientId: 'opencode', model: selectedModel },
    openCodeInstructionsConfig: config,
    beforeProviderLaunch: async (input) => {
      prepared.push(input);
    },
  };
  const openContext = (id) => ({
    action: 'openSession',
    invocationId,
    cwd,
    ...(id ? { requestedNativeSessionId: id } : {}),
    nativeLaunch: launch,
  });
  const turnContext = { action: 'startTurn', invocationId, cwd, nativeLaunch: launch };
  const turnParams = { sessionId: invocationId, invocationId, prompt: '--literal prompt' };
  const job = {
    execution: { invocationId, catId },
    async take() {
      const index = children.length;
      return {
        launch(plan) {
          launches.push(plan);
          const child = Object.assign(new EventEmitter(), {
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
          });
          children.push(child);
          return child;
        },
        async close() {
          closedJobs.push(index);
          return { verdict: 'absent' };
        },
      };
    },
  };
  const runTurn = async (context) => {
    return (
      await bindWindowsProviderHostScope(async function* () {
        yield await transport('startTurn', turnParams, signal, context);
      }, job).next()
    ).value;
  };
  const spawnTurn = (planId = 'turn', args = []) => {
    drive = undefined;
    request = { hostSessionId: invocationId, planId, args };
    return runTurn(turnContext);
  };
  const driveTurn = (context, callback) => {
    drive = callback;
    return runTurn(context);
  };
  const args = [
    'run',
    '--standalone',
    '--session',
    nativeId,
    '-m',
    model,
    '--format',
    'json',
    '--auto',
    '--',
    turnParams.prompt,
  ];
  return {
    root,
    cwd,
    config,
    database,
    resolve,
    transport,
    calls,
    probes,
    launches,
    children,
    closedJobs,
    prepared,
    env,
    member,
    resumeParams,
    openContext,
    turnContext,
    turnParams,
    spawnTurn,
    driveTurn,
    args,
    setProbe: (value) => {
      probe = value;
    },
    setRole: (value) => {
      currentRole = value;
    },
  };
}

export { admission, catId, declaration, fixture, invocationId, model, nativeId, role, signal };
