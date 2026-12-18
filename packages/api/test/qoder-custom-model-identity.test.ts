import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import {
  listQoderModels,
  resolveQoderCustomModelIdentity,
} from '../src/domains/cats/services/agents/providers/qoder-custom-model-identity.js';

const id = 'bailian/qwen4.0-max-tp';
const name = 'Qwen-4.0-Max (Alibaba Cloud Model Studio)';

test('native model list binds a custom ID to its exact display name including nested parentheses', () => {
  assert.deepEqual(resolveQoderCustomModelIdentity(`MODEL\r\nAuto\r\n${name} (${id})\r\n`, id), {
    requestedModel: id,
    displayName: name,
  });
});

test('a model installed only in another profile cannot be substituted by its built-in counterpart', () => {
  assert.throws(() => resolveQoderCustomModelIdentity('MODEL\nAuto\nQwen4-Max\n', id), /unavailable/);
  assert.throws(() => resolveQoderCustomModelIdentity(`${name} (${id}-other)\n`, id), /unavailable/);
});

test('ambiguous display names and duplicate IDs never authorize the init model alias', () => {
  for (const output of [
    `${name} (${id})\n${name} (other/model)\n`,
    `${name} (${id})\nAnother (${id})\n`,
    `${name}\n${name} (${id})\n`,
    `Auto (${id})\n`,
  ]) {
    assert.throws(() => resolveQoderCustomModelIdentity(output, id), /unavailable|ambiguous/);
  }
});

test('a truncated native key is reported as unverifiable, never as a missing model', () => {
  const longId = `provider/${'x'.repeat(55)}`;
  const printedId = `${longId.slice(0, 39)}…`;
  assert.throws(
    () => resolveQoderCustomModelIdentity(`MODEL\nCustom (${printedId})\n`, longId),
    /identity_unverifiable/,
  );
});

const nativeInput = {
  binary: process.execPath,
  profileDir: '/tmp/member-profile-with-space and-symbols',
  workingDirectory: process.cwd(),
  env: { ...process.env },
};

test('catalog argv pins user settings and the member profile before a native read', async () => {
  let argv: string[] = [];
  const output = await listQoderModels(nativeInput, {
    spawnFn: (_command, args, options) => {
      argv = args;
      return spawn(process.execPath, ['-e', 'process.stdout.write("MODEL\\nAuto\\n")'], options);
    },
  });
  assert.deepEqual(argv, ['--config-dir', nativeInput.profileDir, '--setting-sources', 'user', '--list-models']);
  assert.match(output, /MODEL/);
});

test('a native catalog preserves a UTF-8 display name split across stdout chunks', async () => {
  const displayName = '千问测试🐾';
  const expected = `${displayName} (${id})\n`;
  const output = await listQoderModels(nativeInput, {
    spawnFn: (_command, _args, options) => {
      const child = spawn(
        process.execPath,
        [
          '-e',
          'const bytes=Buffer.from(process.argv[1]);process.stdout.write(bytes.subarray(0,1));' +
            'process.stdin.once("data",()=>{process.stdout.end(bytes.subarray(1));process.stdin.destroy();});',
          expected,
        ],
        { ...options, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      // Acknowledge the first byte only after stdout has delivered it. The
      // remaining UTF-8 bytes must arrive in a later read, not a coalesced write.
      child.stdout?.once('data', () => child.stdin?.end('continue'));
      return child;
    },
  });
  assert.equal(output, expected);
  assert.deepEqual(resolveQoderCustomModelIdentity(output, id), { requestedModel: id, displayName });
});

test('a timed out native reader cannot turn a later clean exit into catalog success', async () => {
  const started = Date.now();
  await assert.rejects(
    listQoderModels(nativeInput, {
      timeoutMs: 800,
      terminationGraces: { interruptMs: 20, terminateMs: 50 },
      spawnFn: (_command, _args, options) =>
        spawn(
          process.execPath,
          ['-e', 'process.on("SIGTERM",()=>{});process.stdout.write("MODEL\\n");setTimeout(()=>process.exit(0),3000)'],
          options,
        ),
    }),
    /catalog_timeout/,
  );
  assert.ok(Date.now() - started < 2500, 'a SIGTERM-ignoring reader must be forcefully stopped');
});

test('cancelled native lookup remains cancellation and never returns partial output', async () => {
  const controller = new AbortController();
  await assert.rejects(
    listQoderModels(
      { ...nativeInput, signal: controller.signal },
      {
        terminationGraces: { interruptMs: 20, terminateMs: 50 },
        spawnFn: (_command, _args, options) => {
          const child = spawn(
            process.execPath,
            [
              '-e',
              'process.on("SIGTERM",()=>{});process.stdout.write("MODEL\\n");setTimeout(()=>process.exit(0),3000)',
            ],
            options,
          );
          child.stdout?.once('data', () => controller.abort());
          return child;
        },
      },
    ),
    /catalog_cancelled/,
  );
});

test('an oversized catalog is stopped by the shared plain-text output limit', async () => {
  await assert.rejects(
    listQoderModels(nativeInput, {
      terminationGraces: { interruptMs: 20, terminateMs: 50 },
      spawnFn: (_command, _args, options) =>
        spawn(
          process.execPath,
          ['-e', 'process.stdout.write("x".repeat(2*1024*1024));setTimeout(()=>process.exit(0),3000)'],
          options,
        ),
    }),
    /catalog_unavailable/,
  );
});
