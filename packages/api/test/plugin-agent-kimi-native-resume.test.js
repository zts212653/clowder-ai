import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { writeCatalogAccount } from '../dist/config/catalog-accounts.js';
import { writeCredential } from '../dist/config/credentials.js';
import { freezeExecutionAccountBinding } from '../dist/domains/cats/services/agents/invocation/execution-account-binding.js';
import { captureInvocationL0Input } from '../dist/domains/cats/services/agents/providers/l0-input-capture.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { setupBundledKimiMember } from './helpers/bundled-kimi-member-fixture.js';

test('the bundled Kimi Worker opens a known native session and rejects an unverified exact resume before launch', async (t) => {
  const { catId, projectRoot, service } = await setupBundledKimiMember(t);
  t.after(() => service.releaseAll('fixture cleanup'));
  const cwd = join(projectRoot, 'workspace');
  const nativeHome = join(projectRoot, 'native');
  const bin = join(projectRoot, 'bin');
  await Promise.all([cwd, nativeHome, bin].map((path) => mkdir(path)));

  const vars = {
    CAT_CAFE_CONFIG_ROOT: projectRoot,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: projectRoot,
    CAT_CAFE_DATA_DIR: join(projectRoot, 'data'),
    PATH: bin + delimiter + process.env.PATH,
  };
  const previous = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  const memberConfigs = catRegistry.getAllConfigs();
  Object.assign(process.env, vars);
  invalidateCliCommand('kimi');
  t.after(() => {
    catRegistry.reset();
    for (const [id, config] of Object.entries(memberConfigs)) catRegistry.register(id, config);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    invalidateCliCommand('kimi');
  });

  const nativeId = '9d2210ab-3745-471a-bca1-6eb3a2ec9349';
  const marker = 'synthetic previous Kimi reply';
  const launchLog = join(projectRoot, 'launches.ndjson');
  const script = join(bin, 'native-resume.cjs');
  await writeFile(
    script,
    [
      'const {appendFileSync}=require("node:fs");',
      `const nativeId=${JSON.stringify(nativeId)};`,
      'const args=process.argv.slice(2);',
      'const index=args.indexOf("--session");',
      'const resume=index===-1?null:args[index+1];',
      `appendFileSync(${JSON.stringify(launchLog)}, JSON.stringify({resume})+"\\n");`,
      'if (resume !== null && resume !== nativeId) process.exit(12);',
      'console.log("To resume this session: kimi -r "+nativeId);',
      `console.log(JSON.stringify({role:"assistant",content:${JSON.stringify(marker)}}));`,
    ].join('\n'),
  );
  const shim = join(bin, process.platform === 'win32' ? 'kimi.cmd' : 'kimi');
  await writeFile(
    shim,
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "%~dp0\\native-resume.cjs" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    { mode: 0o700 },
  );
  assert.equal(await realpath(resolveCliCommand('kimi')), await realpath(shim));
  const accountRef = 'fixture-kimi-resume-account';
  const role = {
    id: catId,
    clientId: 'kimi',
    carrier: 'cli',
    configurationSource: 'managed_account',
    defaultModel: 'fixture-kimi-model',
    agentProvider: 'plugin:official.agent-kimi/kimi',
    accountRef,
    mcpSupport: false,
  };
  catRegistry.register(catId, role);
  writeCatalogAccount(projectRoot, accountRef, {
    clientId: 'kimi',
    authType: 'api_key',
    baseUrl: 'http://127.0.0.1:1',
  });
  writeCredential(accountRef, { apiKey: 'synthetic-unused-key' }, projectRoot);
  const account = freezeExecutionAccountBinding({
    catId,
    catConfig: role,
    workspace: { workingDirectory: cwd, usesDefaultWorkspace: false },
  });
  const callbackEnv = { CAT_CAFE_CAT_ID: catId, KIMI_CODE_HOME: nativeHome };
  const captured = await service.forInvocation().captureInvocationOptions({
    accountEnv: callbackEnv,
    workingDirectory: cwd,
    mcpSupport: false,
  });
  const opts = {
    ...captured,
    callbackEnv,
    executionAccount: account.executionAccount,
    executionPreferences: account.executionPreferences,
    executionAccountProjectRoot: projectRoot,
    frozenL0Input: captureInvocationL0Input({ catId, projection: 'public' }),
    hostSessionId: 'bundled-kimi-fixture-session',
    signal: t.signal,
    workingDirectory: cwd,
  };
  const first = await Array.fromAsync(
    service.invoke('Initial question', { ...opts, invocationId: 'kimi-fixture-first' }),
  );
  assert.equal(first.at(-1)?.errorCode, undefined, JSON.stringify(first));
  assert.equal(first.at(-1)?.metadata?.sessionId, nativeId);
  await service.releaseAll('simulate cold Host session');

  const rejected = await Array.fromAsync(
    service.invoke('Do not start a different session', {
      ...opts,
      invocationId: 'kimi-fixture-unknown',
      requireExactResume: true,
      sessionId: '4a08b17b-c632-4e98-90da-1a89753119c2',
    }),
  );
  assert.equal(rejected.at(-1)?.errorCode, 'resume_unavailable', JSON.stringify(rejected));
  const resumed = await Array.fromAsync(
    service.invoke('Continue the saved session', {
      ...opts,
      invocationId: 'kimi-fixture-resume',
      requireExactResume: true,
      sessionId: nativeId,
    }),
  );
  assert.equal(resumed.at(-1)?.errorCode, undefined, JSON.stringify(resumed));
  assert.equal(resumed.find(({ type }) => type === 'text')?.content, marker);
  assert.equal(resumed.at(-1)?.metadata?.sessionId, nativeId);
  const launches = (await readFile(launchLog, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(launches, [{ resume: null }, { resume: nativeId }]);
});
