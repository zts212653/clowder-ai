import '../../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { catRegistry } from '@cat-cafe/shared';
import sharp from 'sharp';
import { areWin32DirectoriesAclPrivate } from '../../../dist/config/win32-fs-security.js';
import { RegisteredSessionAgentService } from '../../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { RemoteValues } from '../../../dist/domains/plugin/execution-worker/remote-values.js';
import { saveUploadedImages } from '../../../dist/routes/image-upload.js';
import { invalidateCliCommand, resolveCliCommand } from '../../../dist/utils/cli-resolve.js';
import { readWindowsJobNamesLinkedTo } from '../../../dist/utils/windows-job-execution-links.js';
import { queryWindowsJobStopEvidence } from '../../../dist/utils/windows-job-queries.js';
import {
  bindWindowsProviderHostScope,
  createWindowsProviderHostScope,
} from '../../../dist/utils/windows-provider-host.js';
import { isolateAccountAuthEnvironment } from '../../helpers/account-auth-environment.js';
import { setupBundledOfficialAgentRuntime } from '../../helpers/bundled-official-agent-runtime.js';

async function createClaudeImageFixture(t, hold = false) {
  t.after(isolateAccountAuthEnvironment());
  const ref = { pluginId: 'official.agent-claude-code', contributionId: 'claude-code' };
  const { registry, projectRoot, setEnabled } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
  const scratch = await realpath(tmpdir());
  assert.ok(registry.has(ref));

  const windows = process.platform === 'win32';
  const cli = join(projectRoot, windows ? 'claude.cmd' : 'claude');
  const fixture = join(projectRoot, windows ? 'fixture-claude.js' : 'claude');
  const receipt = join(projectRoot, 'image-launch.json');
  if (windows) await writeFile(cli, '@node "%~dp0\\fixture-claude.js" %*\r\n');
  await writeFile(
    fixture,
    [
      ...(windows ? [] : ['#!/usr/bin/env node']),
      "const { createHash } = await import('node:crypto');",
      "const { readFile, realpath, rename, writeFile } = await import('node:fs/promises');",
      "const { dirname, isAbsolute, relative } = await import('node:path');",
      'const args = process.argv.slice(2);',
      'const value = (flag) => args[args.indexOf(flag) + 1];',
      "const dirs = args.flatMap((arg, index) => arg === '--add-dir' ? [args[index + 1]] : []);",
      "if (dirs.length !== 1 || args.includes('--images')) throw new Error('unexpected image flags');",
      "if (args.includes('--effort')) throw new Error('native Claude effort must remain inherited');",
      "const identity = await realpath(value('--system-prompt-file'));",
      'const addDir = await realpath(dirs[0]);',
      `const imagePathFromScratch = relative(${JSON.stringify(scratch)}, addDir);`,
      "if (!imagePathFromScratch || imagePathFromScratch.startsWith('..') || isAbsolute(imagePathFromScratch)) throw new Error('unexpected fixture image directory');",
      "const stdin = Buffer.concat(await Array.fromAsync(process.stdin)).toString('utf8');",
      'const match = stdin.match(/\\[Local image path: ([^\\r\\n]+)\\]$/);',
      "if (!match) throw new Error('expected a staged image hint');",
      'const imageHint = match[1];',
      'const image = await realpath(imageHint);',
      "if (dirname(image) !== addDir) throw new Error('image is outside the granted directory');",
      "const digest = createHash('sha256').update(await readFile(image)).digest('hex');",
      `const receipt = ${JSON.stringify(receipt)};`,
      "await writeFile(receipt + '.tmp', JSON.stringify({ image, imageHint, digest, stdin, addDir, identity, pid: process.pid }), { mode: 0o600 });",
      "await rename(receipt + '.tmp', receipt);",
      "const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n');",
      "send({ type: 'system', subtype: 'init', session_id: value('--session-id') });",
      ...(hold ? ['await new Promise((resolve) => setTimeout(resolve, 12_000));', 'process.exit(71);'] : []),
      "send({ type: 'assistant', message: { id: 'message', content: [{ type: 'text', text: 'fixture reply' }] } });",
      "send({ type: 'result', subtype: 'success', result: 'fixture reply' });",
    ].join('\n'),
    { mode: 0o700 },
  );
  const path = process.env.PATH;
  process.env.PATH = projectRoot + delimiter + (path ?? '');
  invalidateCliCommand('claude');
  t.after(() => {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    invalidateCliCommand('claude');
  });
  assert.equal(await realpath(resolveCliCommand('claude')), await realpath(cli));

  const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: 'red' } })
    .png()
    .toBuffer();
  const uploadDir = join(projectRoot, 'uploads');
  const [upload] = await saveUploadedImages(
    [{ filename: 'screenshot.png', mimetype: 'image/png', toBuffer: async () => png }],
    uploadDir,
  );
  const model = 'claude-sonnet-4-6';
  const catId = 'fixture-claude-print-image';
  const original = catRegistry.getAllConfigs();
  catRegistry.register(catId, {
    ...original.opus,
    id: catId,
    clientId: 'anthropic',
    carrier: 'cli',
    agentProvider: 'plugin:official.agent-claude-code/claude-code',
  });
  t.after(() => {
    catRegistry.reset();
    for (const [id, config] of Object.entries(original)) catRegistry.register(id, config);
  });
  const service = new RegisteredSessionAgentService({
    catId,
    ref,
    registry,
    metadata: { provider: 'anthropic', model },
    resolveInstructions: async () => 'fixture instructions',
  });
  t.after(() => service.releaseAll('fixture-close'));
  const prompt = 'Review this screenshot.';
  const requests = [];
  const options = {
    hostSessionId: 'claude-image-fixture',
    invocationId: 'image-turn',
    signal: t.signal,
    workingDirectory: projectRoot,
    executionAccountProjectRoot: projectRoot,
    executionPreferences: { clientId: 'anthropic', carrier: 'cli', model, nativeAuthentication: true },
    contentBlocks: [upload.content],
    uploadDir,
    async beforeProviderLaunch(request) {
      requests.push(request.message);
    },
  };
  return {
    prompt,
    options,
    service,
    projectRoot,
    receipt,
    png,
    requests,
    uploadDir,
    scratch,
    disable: () => setEnabled(ref.pluginId, false),
  };
}

function imageDirectoryIsTurnOwned(launch, scratch) {
  if (process.platform === 'win32') {
    const privateParent = dirname(launch.addDir);
    assert.equal(dirname(privateParent), scratch);
    assert.match(
      basename(privateParent),
      /^cat-cafe-agent-launch-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    assert.match(
      basename(launch.addDir),
      /^agent-launch-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  } else {
    assert.equal(dirname(launch.addDir), scratch);
    assert.ok(basename(launch.addDir).startsWith('agent-launch-'));
  }
  assert.equal(dirname(launch.identity), launch.addDir);
}

test('official Claude Print confines uploaded image access to its turn-owned copy', async (t) => {
  const { prompt, options, service, receipt, png, requests, uploadDir, scratch } = await createClaudeImageFixture(t);
  const messages = await Array.fromAsync(service.invoke(prompt, options));
  assert.deepEqual(
    messages.filter(({ type }) => type === 'error'),
    [],
  );
  assert.ok(messages.some(({ type, content }) => type === 'text' && content === 'fixture reply'));
  assert.equal(messages.at(-1)?.providerOutcome, 'completed');
  const originalReceipt = await readFile(receipt, 'utf8');
  const launch = JSON.parse(originalReceipt);
  assert.equal(launch.digest, createHash('sha256').update(png).digest('hex'));
  imageDirectoryIsTurnOwned(launch, scratch);
  assert.notEqual(launch.addDir, await realpath(uploadDir));
  assert.equal(launch.stdin, `${prompt}\n\n[Local image path: ${launch.imageHint}]`);
  assert.deepEqual(requests, [{ body: launch.stdin }]);
  await until(
    () =>
      readdir(launch.addDir).then(
        () => false,
        (error) => {
          if (error.code !== 'ENOENT') throw error;
          return true;
        },
      ),
    AbortSignal.timeout(2_000),
  );

  await service.releaseAll('fixture-close');
  const deadline = AbortSignal.timeout(2_000);
  while (
    await realpath(dirname(launch.identity)).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    })
  ) {
    await delay(20, undefined, { signal: deadline });
  }

  const readOnly = { mode: 'read_only', replayDeniedToolNames: [] };
  assert.equal(service.supportsToolExecutionPolicy?.(readOnly), true);
  const restricted = await Array.fromAsync(
    service.invoke(prompt, {
      ...options,
      hostSessionId: 'claude-read-only-image-fixture',
      invocationId: 'read-only-image-turn',
      toolExecutionPolicy: readOnly,
    }),
  );
  assert.ok(
    restricted.some(
      ({ type, error }) => type === 'error' && /原生会话授权|attachments|accepts only text/i.test(error ?? ''),
    ),
  );
  assert.deepEqual(requests, [{ body: launch.stdin }]);
  assert.equal(await readFile(receipt, 'utf8'), originalReceipt);
});

function processExists(pid) {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    assert.equal(error.code, 'ESRCH');
    return false;
  }
}

async function until(check, deadline) {
  while (!(await check())) await delay(15, undefined, { signal: deadline });
}

for (const endFirst of [false, true]) {
  test(`returns a Host iterator between Worker pulls when ${endFirst ? 'its scope ends' : 'its port closes'}`, async () => {
    const remote = new RemoteValues({});
    let disposed = 0;
    const source = (async function* () {
      try {
        yield 'native frame';
      } finally {
        await delay(1);
        disposed++;
      }
    })();
    const { value } = remote.encodeResponse(source, 'turn', () => remote.end('turn'));
    assert.deepEqual(await remote.invoke(value.next.id, []), { value: 'native frame', done: false });
    if (endFirst) {
      remote.end('turn');
      remote.end('turn');
    }
    const closing = remote.close();
    assert.equal(remote.close(), closing);
    assert.equal(disposed, 0);
    await closing;
    assert.equal(disposed, 1);
  });
}

test('disabling the official Claude worker drains the physical image reader before removing its copy', async (t) => {
  const { prompt, options, service, projectRoot, receipt, png, scratch, disable } = await createClaudeImageFixture(
    t,
    true,
  );
  let scope;
  const jobs = [];
  const state = join(projectRoot, 'job-proof');
  if (process.platform === 'win32') {
    assert.equal(service.windowsProviderHosts, true);
    assert.equal(service.forInvocation().windowsProviderHosts, true);
    const owned = await createWindowsProviderHostScope({
      dataDir: state,
      execution: {
        invocationId: options.invocationId,
        executionId: options.invocationId,
        catId: 'fixture-claude-print-image',
        threadId: 'fixture-image-thread',
        userId: 'fixture-user',
      },
    });
    t.after(async () => {
      assert.equal(await owned.close(), true);
      owned.clearEvidence();
    });
    scope = {
      ...owned,
      async take() {
        const host = await owned.take();
        jobs.push(host.job);
        return host;
      },
    };
  }
  const iterator = bindWindowsProviderHostScope(() => service.invoke(prompt, options)[Symbol.asyncIterator](), scope);
  const messages = Array.fromAsync({ [Symbol.asyncIterator]: () => iterator });
  const deadline = AbortSignal.timeout(8_000);
  let launch;
  await until(async () => {
    const ready = await readFile(receipt, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (!ready) return false;
    launch = JSON.parse(ready);
    return true;
  }, deadline);
  assert.ok(Number.isSafeInteger(launch.pid) && launch.pid > 1 && launch.pid !== process.pid);
  assert.equal(processExists(launch.pid), true);
  if (process.platform === 'win32') {
    const job = jobs.at(-1);
    assert.ok(job, 'the declared launch must acquire the invocation-owned Windows host');
    const linkedJobs = await readWindowsJobNamesLinkedTo(options.invocationId, state);
    assert.deepEqual(linkedJobs?.sort(), jobs.map(({ jobName }) => jobName).sort());
    for (const probe of jobs.slice(0, -1)) assert.equal((await queryWindowsJobStopEvidence(probe)).verdict, 'absent');
    const evidence = await queryWindowsJobStopEvidence(job);
    assert.equal(evidence.verdict, 'present');
    assert.ok(evidence.activeProcesses >= 2);
    assert.equal(areWin32DirectoriesAclPrivate([launch.addDir]), true);
  } else {
    assert.equal((await stat(launch.addDir)).mode & 0o077, 0);
    assert.equal((await stat(launch.image)).mode & 0o077, 0);
  }
  assert.deepEqual(await readFile(launch.image), png);

  let removedBeforeExit = false;
  const stopping = disable();
  try {
    await until(async () => {
      if (!processExists(launch.pid)) return true;
      try {
        await realpath(launch.image);
      } catch (error) {
        assert.equal(error.code, 'ENOENT');
        removedBeforeExit ||= processExists(launch.pid);
      }
      return false;
    }, deadline);
  } finally {
    await stopping;
    await messages;
  }
  assert.equal(removedBeforeExit, false, 'the staged image was removed while its Node child was alive');
  for (const job of jobs) assert.equal((await queryWindowsJobStopEvidence(job)).verdict, 'absent');
  await assert.rejects(readdir(launch.addDir), { code: 'ENOENT' });
  imageDirectoryIsTurnOwned(launch, scratch);
});
