import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { captureCodexLaunchPolicy } from '../dist/config/codex-cli.js';
import { codexCliConfig } from '../dist/config/codex-launch-config.js';
import { captureCodexOrdinaryNativeProfile } from '../dist/config/native-accounts/codex-ordinary-native-profile.js';
import { projectNativeLaunch } from '../dist/domains/plugin/declared/agent-adapter/project-agent-native-launch.js';
import {
  planOrdinaryCodexProcess,
  readOrdinaryCodexScope,
} from '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-ordinary.js';
import { signedCodexAppServerArgs } from './helpers/declared-codex-exec.js';

const configSpellings = [
  (value) => ['--config', value],
  (value) => [`--config=${value}`],
  (value) => ['-c', value],
  (value) => [`-c${value}`],
  (value) => [`-c=${value}`],
];
const unsafeOverrides = [
  'apps._default.default_tools_approval_mode="approve"',
  'apps._default={default_tools_approval_mode="approve"}',
  'apps={_default={default_tools_approval_mode="approve"}}',
  'apps.connector_openai_pages.default_tools_approval_mode="approve"',
  'apps.connector_openai_pages={default_tools_approval_mode="approve"}',
  'apps.connector_openai_pages.tools={write_page={approval_mode="approve"}}',
  'apps.connector_openai_pages.tools.write_page={approval_mode="approve"}',
  'apps.connector_openai_pages.tools.write_page.approval_mode="approve"',
  'apps.connector_openai_pages.links={account={default_tools_approval_mode="approve"}}',
  'apps.connector_openai_pages.links.account={default_tools_approval_mode="approve"}',
  'apps.connector_openai_pages.links.account.default_tools_approval_mode="approve"',
];

test('ordinary Codex keeps the selected account Apps preference and installs one Host write-approval rule', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'f293-ordinary-apps-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, '.codex');
  const policy = join(root, 'policy');
  const cwd = join(root, 'workspace');
  await Promise.all([mkdir(home), mkdir(policy), mkdir(cwd)]);
  const beforeProgramData = process.env.ProgramData;
  process.env.ProgramData = policy;
  t.after(() => {
    if (beforeProgramData === undefined) delete process.env.ProgramData;
    else process.env.ProgramData = beforeProgramData;
  });
  const selectedAccount = join(home, 'config.toml');
  const accountConfig = [
    '[features]',
    'apps=true',
    '[apps._default]',
    'enabled=false',
    '[apps.connector_openai_pages]',
    'enabled=true',
    '[apps.connector_openai_pages.tools.read_page]',
    'enabled=true',
    '',
  ].join('\n');
  await writeFile(selectedAccount, accountConfig);

  const catId = 'f293-codex';
  t.mock.method(catRegistry, 'tryGet', () => ({
    config: {
      clientId: 'openai',
      carrier: 'app_server',
      configurationSource: 'native_tool',
      agentProvider: 'plugin:official.agent-codex/codex-app-server',
      mcpSupport: false,
    },
  }));
  const owner = { catId, invocationId: 'f293-turn', userId: 'fixture-user', threadId: 'fixture-thread' };
  const job = {
    execution: owner,
    async take() {
      assert.fail('the launch plan must not start a native Job');
    },
  };
  const accountEnv = { HOME: root, CODEX_HOME: home };
  const hostOptions = {
    codexOrdinaryNativeProfile: captureCodexOrdinaryNativeProfile(cwd, accountEnv),
    codexLaunchPolicy: captureCodexLaunchPolicy({}),
    hostSessionId: 'f293-session',
    executionAccountProjectRoot: root,
    workingDirectory: cwd,
  };
  const context = {
    action: 'openSession',
    invocationId: owner.invocationId,
    cwd,
    accountEnv,
    nativeLaunch: projectNativeLaunch(catId, hostOptions),
  };
  const scope = await readOrdinaryCodexScope(context, job);
  const launch = await planOrdinaryCodexProcess(scope, t.signal);
  const args = await signedCodexAppServerArgs(t, launch);
  const config = codexCliConfig(args);
  assert.deepEqual(Object.keys(config.apps), ['_default']);
  assert.deepEqual({ ...config.apps._default }, { default_tools_approval_mode: 'writes' });
  assert.equal(args.filter((arg) => arg.includes('default_tools_approval_mode=')).length, 1);
  assert.equal(config.features?.apps, undefined);
  assert.equal(args.includes('--ignore-user-config'), false);
  assert.equal(launch.env.CODEX_HOME.toLowerCase(), home.toLowerCase());
  assert.equal(await readFile(selectedAccount, 'utf8'), accountConfig);

  for (const spelling of configSpellings) {
    for (const value of unsafeOverrides) {
      const nativeLaunch = projectNativeLaunch(catId, { ...hostOptions, cliConfigArgs: spelling(value) });
      await assert.rejects(
        readOrdinaryCodexScope({ ...context, nativeLaunch }, job),
        /ordinary Codex execution coordinates unavailable/,
        value,
      );
    }
  }
});
