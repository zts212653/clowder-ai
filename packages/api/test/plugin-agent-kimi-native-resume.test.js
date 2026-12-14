import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { writeCatalogAccount } from '../dist/config/catalog-accounts.js';
import { writeCredential } from '../dist/config/credentials.js';
import { freezeExecutionAccountBinding } from '../dist/domains/cats/services/agents/invocation/execution-account-binding.js';
import { createRequestGenerationRecorder } from '../dist/domains/cats/services/agents/invocation/request-generation-recorder.js';
import { captureInvocationL0Input } from '../dist/domains/cats/services/agents/providers/l0-input-capture.js';
import { TranscriptWriter } from '../dist/domains/cats/services/session/TranscriptWriter.js';
import { SessionChainStore } from '../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { setupBundledKimiMember } from './helpers/bundled-kimi-member-fixture.js';

test('the bundled Kimi Worker opens a known native session and rejects an unverified exact resume before launch', async (t) => {
  const { catId, projectRoot, runtime, service } = await setupBundledKimiMember(t);
  t.after(() => service.releaseAll('fixture cleanup'));
  const cwd = join(projectRoot, 'workspace');
  const nativeHome = join(projectRoot, 'native');
  const bin = join(projectRoot, 'bin');
  await Promise.all([cwd, nativeHome, bin].map((path) => mkdir(path)));

  const vars = {
    CAT_CAFE_CONFIG_ROOT: projectRoot,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: projectRoot,
    CAT_CAFE_DATA_DIR: join(projectRoot, 'data'),
    KIMI_CODE_HOME: nativeHome,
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
  const freshId = 'e4d412b2-fe41-448c-9dfd-585165de3a18';
  const launchLog = join(projectRoot, 'launches.ndjson');
  const script = join(bin, 'native-resume.js');
  await writeFile(
    script,
    [
      'const {appendFileSync,existsSync}=require("node:fs");',
      `const nativeId=${JSON.stringify(nativeId)};`,
      'const args=process.argv.slice(2);',
      'const index=args.indexOf("--session");',
      'const resume=index===-1?null:args[index+1];',
      `const opening=resume===null && existsSync(${JSON.stringify(launchLog)}) ? ${JSON.stringify(freshId)} : nativeId;`,
      `appendFileSync(${JSON.stringify(launchLog)}, JSON.stringify({resume})+"\\n");`,
      'if (resume !== null && resume !== nativeId) process.exit(12);',
      'console.log("To resume this session: kimi -r "+opening);',
      `console.log(JSON.stringify({role:"assistant",content:${JSON.stringify(marker)}}));`,
    ].join('\n'),
  );
  const shim = join(bin, process.platform === 'win32' ? 'kimi.cmd' : 'kimi');
  await writeFile(
    shim,
    process.platform === 'win32'
      ? '@node "%~dp0\\native-resume.js" %*\r\n'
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
    name: 'Kimi fixture',
    displayName: 'Kimi fixture',
    roleDescription: 'Original synthetic identity',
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
  const captured = await service.forInvocation().captureInvocationOptions({
    workingDirectory: cwd,
    mcpSupport: false,
  });
  const owner = { catId, threadId: 'kimi-resume-thread', userId: 'fixture-owner' };
  const sessionChainStore = new SessionChainStore();
  const session = sessionChainStore.create(owner);
  const transcriptWriter = new TranscriptWriter({ dataDir: vars.CAT_CAFE_DATA_DIR });
  const preparedInvocations = [];
  const invoke = (prompt, { invocationId, ...options }) => {
    const recorder = createRequestGenerationRecorder({
      ...owner,
      invocationId,
      transcriptWriter,
      sessionChainStore,
      snapshot: () => ({
        continuity: { capability: 'unknown', compactionRefs: [] },
        messageSourceRefs: [],
        nativeInstructionSourceRefs: [],
        presentations: [],
      }),
    });
    return Array.fromAsync(
      service.invoke(prompt, {
        ...options,
        invocationId,
        async beforeProviderLaunch(request) {
          assert.equal(request.message.body, prompt);
          await recorder.recordPrepared(request, { attempt: 1 });
          preparedInvocations.push(invocationId);
        },
      }),
    );
  };
  const opts = {
    ...captured,
    executionAccount: account.executionAccount,
    executionPreferences: account.executionPreferences,
    executionAccountProjectRoot: projectRoot,
    frozenL0Input: captureInvocationL0Input({
      catId,
      projection: 'scoped-member',
      catConfig: role,
      model: role.defaultModel,
    }),
    hostSessionId: session.id,
    signal: t.signal,
    workingDirectory: cwd,
  };
  const first = await invoke('Initial question', { ...opts, invocationId: 'kimi-fixture-first' });
  assert.equal(first.at(-1)?.errorCode, undefined, JSON.stringify(first));
  assert.equal(first.at(-1)?.metadata?.sessionId, nativeId);
  await service.releaseAll('simulate cold Host session');

  const rejected = await invoke('Do not start a different session', {
    ...opts,
    invocationId: 'kimi-fixture-unknown',
    requireExactResume: true,
    sessionId: '4a08b17b-c632-4e98-90da-1a89753119c2',
  });
  assert.equal(rejected.at(-1)?.errorCode, 'resume_unavailable', JSON.stringify(rejected));
  const resumed = await invoke('Continue the saved session', {
    ...opts,
    invocationId: 'kimi-fixture-resume',
    requireExactResume: true,
    sessionId: nativeId,
  });
  assert.equal(resumed.at(-1)?.errorCode, undefined, JSON.stringify(resumed));
  assert.equal(resumed.find(({ type }) => type === 'text')?.content, marker);
  assert.equal(resumed.at(-1)?.metadata?.sessionId, nativeId);
  await service.releaseAll('simulate role edit and a cold Host session');
  catRegistry.reset();
  for (const [id, config] of Object.entries(memberConfigs)) catRegistry.register(id, config);
  const editedRole = { ...role, roleDescription: 'Updated synthetic identity' };
  catRegistry.register(catId, editedRole);
  const editedOptions = {
    ...opts,
    frozenL0Input: captureInvocationL0Input({
      catId,
      projection: 'scoped-member',
      catConfig: editedRole,
      model: editedRole.defaultModel,
    }),
    sessionId: nativeId,
  };
  assert.notEqual(editedOptions.frozenL0Input.inputDigest, opts.frozenL0Input.inputDigest);
  const exactAfterEdit = await invoke('Do not send to a different identity', {
    ...editedOptions,
    invocationId: 'kimi-fixture-edited-exact',
    requireExactResume: true,
  });
  assert.equal(exactAfterEdit.at(-1)?.errorCode, 'resume_unavailable');
  const needsHistory = await invoke('A normal turn needs the prior history', {
    ...editedOptions,
    invocationId: 'kimi-fixture-edited-history',
  });
  assert.equal(needsHistory.at(-1)?.errorCode, 'resume_requires_history');
  assert.equal((await readFile(launchLog, 'utf8')).trim().split('\n').length, 2);
  const freshAfterEdit = await invoke('Continue with the reconstructed history', {
    ...editedOptions,
    sessionId: undefined,
    hostSessionId: sessionChainStore.create(owner).id,
    invocationId: 'kimi-fixture-edited-fresh',
  });
  assert.equal(freshAfterEdit.at(-1)?.errorCode, undefined, JSON.stringify(freshAfterEdit));
  assert.equal(freshAfterEdit.at(-1)?.metadata?.sessionId, freshId);
  const launches = (await readFile(launchLog, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(launches, [{ resume: null }, { resume: nativeId }, { resume: null }]);

  await service.releaseAll('check missing native program');
  await rm(shim);
  process.env.PATH =
    process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32') : '/usr/bin:/bin';
  invalidateCliCommand('kimi');
  assert.equal(resolveCliCommand('kimi'), null);
  const detection = await runtime.agentAdaptersV2.detectWithBinding(
    {
      pluginId: 'official.agent-kimi',
      contributionId: 'kimi',
    },
    { refresh: true },
  );
  assert.equal(detection?.status, 'not-installed');
  const unavailable = await invoke('Do not run any native process', {
    ...editedOptions,
    sessionId: undefined,
    invocationId: 'kimi-fixture-not-installed',
  });
  assert.ok(
    unavailable.some(({ type }) => type === 'error'),
    JSON.stringify(unavailable),
  );
  assert.equal(unavailable.at(-1)?.type, 'done');
  assert.ok(unavailable.at(-1)?.errorCode);
  assert.equal(
    unavailable.some(({ type }) => type === 'session_init' || type === 'text'),
    false,
  );
  assert.equal((await readFile(launchLog, 'utf8')).trim().split('\n').length, launches.length);
  assert.deepEqual(preparedInvocations, ['kimi-fixture-first', 'kimi-fixture-resume', 'kimi-fixture-edited-fresh']);
});
