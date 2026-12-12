import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import {
  childProcessEnvironment,
  sanitizeChildExecArgv,
  sanitizeChildNodeOptions,
} from '../../dist/utils/child-env/child-node-environment.js';
import { buildChildEnv } from '../../dist/utils/cli-spawn.js';
import { excerptSanitizedStderr, sanitizeCliStderr } from '../../dist/utils/sanitize-cli-stderr.js';

test('Host permission flags are stripped from child NODE_OPTIONS while other options survive', () => {
  const sanitized = sanitizeChildNodeOptions(
    '--require="C:/uat/isolate-real.cjs" --permission --allow-fs-read=* --allow-child-process --max-old-space-size=4096',
  );
  assert.equal(sanitized, '--require="C:/uat/isolate-real.cjs" --max-old-space-size=4096');
});

test('buildChildEnv never forwards Host permission flags to an external agent CLI', () => {
  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS =
    '--require="C:/uat/isolate-real.cjs" --permission --allow-fs-read=* --allow-addons --allow-worker';
  try {
    const env = buildChildEnv(undefined, { workingDirectory: process.cwd() });
    assert.equal(env.NODE_OPTIONS, '--require="C:/uat/isolate-real.cjs"');
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
  }
});

test('an override that only contains Host permission flags removes NODE_OPTIONS entirely', () => {
  const env = buildChildEnv(
    { NODE_OPTIONS: '--permission --allow-inspector' },
    { workingDirectory: process.cwd(), inheritParentEnv: false },
  );
  assert.equal(env.NODE_OPTIONS, undefined);
});

test('a fork child never inherits Host permission flags from process.execArgv', () => {
  const sanitized = sanitizeChildExecArgv([
    '--permission',
    '--allow-addons',
    '--allow-child-process',
    '--allow-inspector',
    '--allow-worker',
    '--max-old-space-size=256',
  ]);
  assert.deepEqual(sanitized, ['--max-old-space-size=256']);
});

test('a surrogate process environment keeps operator options but drops the Host fence', () => {
  const env = childProcessEnvironment({
    PATH: 'C:/Windows',
    NODE_OPTIONS: '--require="C:/uat/isolate-real.cjs" --permission --allow-addons --max-old-space-size=4096',
  });
  assert.equal(env.PATH, 'C:/Windows');
  assert.equal(env.NODE_OPTIONS, '--require="C:/uat/isolate-real.cjs" --max-old-space-size=4096');
  assert.equal(childProcessEnvironment({ NODE_OPTIONS: '--permission --allow-addons' }).NODE_OPTIONS, undefined);
});

test('a forked helper starts without the Host fence and emits no SecurityWarning', async () => {
  const child = fork(new URL('../helpers/node-fence-probe.mjs', import.meta.url), [], {
    execArgv: sanitizeChildExecArgv(['--permission', '--allow-addons', '--allow-child-process']),
    env: childProcessEnvironment({
      ...process.env,
      NODE_OPTIONS: '--max-old-space-size=4096 --permission --allow-addons --allow-worker',
    }),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  assert.equal(stderr.includes('SecurityWarning'), false, stderr);
  const probe = JSON.parse(stdout.trim());
  assert.equal(
    probe.execArgv.some((arg: string) => /^--(?:permission|allow-)/.test(arg)),
    false,
    JSON.stringify(probe.execArgv),
  );
  assert.equal(probe.nodeOptions, '--max-old-space-size=4096');
});

test('Node SecurityWarning noise is stripped before the failure excerpt reaches the bubble', () => {
  const warning = (flag: string) =>
    `(node:40800) SecurityWarning: The flag ${flag} must be used with extreme caution. It could invalidate the permission model.`;
  const stderr = [
    warning('--allow-addons'),
    '(Use `node --trace-warnings ...` to show where the warning was created)',
    warning('--allow-child-process'),
    warning('--allow-inspector'),
    warning('--allow-worker'),
    'Error: Kimi account is not signed in. Run `kimi login` and retry.',
  ].join('\n');
  const excerpt = excerptSanitizedStderr(stderr, { edge: 'tail', maxLength: 600 });
  assert.equal(excerpt.includes('SecurityWarning'), false);
  assert.match(excerpt, /Kimi account is not signed in/);
  assert.match(sanitizeCliStderr(stderr), /Run `kimi login` and retry\./);
});
