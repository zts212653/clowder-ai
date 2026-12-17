import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { RegisteredSessionAgentService } from '../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { createAgentLaunchHome } from '../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { saveUploadedImages } from '../dist/routes/image-upload.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { isolateAccountAuthEnvironment } from './helpers/account-auth-environment.js';
import { setupBundledOfficialAgentRuntime } from './helpers/bundled-official-agent-runtime.js';

test('official Codex CLI sends an uploaded image as --image and preserves stdin', async (t) => {
  t.after(isolateAccountAuthEnvironment());
  const ref = { pluginId: 'official.agent-codex', contributionId: 'codex' };
  const { registry, projectRoot } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
  assert.ok(registry.has(ref));

  const windows = process.platform === 'win32';
  const cli = join(projectRoot, windows ? 'codex.cmd' : 'codex');
  const fixture = join(projectRoot, windows ? 'fixture-codex.js' : 'codex');
  const receipt = join(projectRoot, 'image-launch.json');
  const scratch = await realpath(tmpdir());
  const imageDirectoryGuard = windows
    ? [
        `if (dirname(dirname(dirname(image))) !== ${JSON.stringify(scratch)} ||`,
        '    !/^cat-cafe-agent-launch-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(basename(dirname(dirname(image)))) ||',
        "    !/^agent-launch-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(basename(dirname(image)))) throw new Error('unexpected image directory');",
      ]
    : [
        `if (dirname(dirname(image)) !== ${JSON.stringify(scratch)} ||`,
        "    !basename(dirname(image)).startsWith('agent-launch-')) throw new Error('unexpected image directory');",
      ];
  if (windows) await writeFile(cli, '@node "%~dp0\\fixture-codex.js" %*\r\n');
  await writeFile(
    fixture,
    [
      ...(windows ? [] : ['#!/usr/bin/env node']),
      "const { createHash } = await import('node:crypto');",
      "const { readFile, realpath, writeFile } = await import('node:fs/promises');",
      "const { basename, dirname } = await import('node:path');",
      'const args = process.argv.slice(2);',
      "const paths = args.flatMap((value, index) => value === '--image' ? [args[index + 1]] : []);",
      "if (paths.length !== 1) throw new Error('expected one image');",
      'const image = await realpath(paths[0]);',
      ...imageDirectoryGuard,
      "const digest = createHash('sha256').update(await readFile(image)).digest('hex');",
      "const stdin = Buffer.concat(await Array.fromAsync(process.stdin)).toString('utf8');",
      `await writeFile(${JSON.stringify(receipt)}, JSON.stringify({ image, digest, stdin, tail: args.slice(-2) }), { mode: 0o600 });`,
      "const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n');",
      "send({ type: 'thread.started', thread_id: '11111111-1111-4111-8111-111111111111' });",
      "send({ type: 'turn.started' });",
      "send({ type: 'item.completed', item: { id: 'message', type: 'agent_message', text: 'fixture reply' } });",
      "send({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });",
    ].join('\n'),
    { mode: 0o700 },
  );
  const path = process.env.PATH;
  process.env.PATH = projectRoot + delimiter + (path ?? '');
  invalidateCliCommand('codex');
  t.after(() => {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    invalidateCliCommand('codex');
  });
  assert.equal(await realpath(resolveCliCommand('codex')), await realpath(cli));

  const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: 'red' } })
    .png()
    .toBuffer();
  const uploadDir = join(projectRoot, 'uploads');
  const [upload] = await saveUploadedImages(
    [{ filename: 'screenshot.png', mimetype: 'image/png', toBuffer: async () => png }],
    uploadDir,
  );
  const model = 'gpt-6.1-sol';
  const nativeAccountHome = { path: await createAgentLaunchHome(projectRoot) };
  const service = new RegisteredSessionAgentService({
    catId: 'codex',
    ref,
    registry,
    metadata: { provider: 'openai', model },
    resolveInstructions: async () => 'fixture instructions',
  });
  t.after(() => service.releaseAll('fixture-close'));
  const prompt = 'Review this screenshot.';
  const messages = await Array.fromAsync(
    service.invoke(prompt, {
      hostSessionId: 'codex-image-fixture',
      invocationId: 'image-turn',
      signal: t.signal,
      workingDirectory: projectRoot,
      executionAccountProjectRoot: projectRoot,
      nativeAccountHome,
      executionPreferences: { clientId: 'openai', carrier: 'cli', model, nativeAuthentication: true },
      contentBlocks: [upload.content],
      uploadDir,
    }),
  );
  assert.deepEqual(
    messages.filter(({ type }) => type === 'error'),
    [],
  );
  assert.ok(messages.some(({ type, content }) => type === 'text' && content === 'fixture reply'));
  assert.equal(messages.at(-1)?.providerOutcome, 'completed');
  const launch = JSON.parse(await readFile(receipt, 'utf8'));
  assert.deepEqual(launch.tail, ['--', '-']);
  assert.equal(launch.digest, createHash('sha256').update(png).digest('hex'));
  assert.equal(launch.stdin, prompt);
  await assert.rejects(readdir(dirname(launch.image)), { code: 'ENOENT' });
});
