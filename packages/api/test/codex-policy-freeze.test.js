import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { freezeExecutionAccountBinding } from '../dist/domains/cats/services/agents/invocation/execution-account-binding.js';
import { createAgentLaunchHome } from '../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { invalidateCliCommand } from '../dist/utils/cli-resolve.js';
import { declaredCodexExecFixture } from './helpers/declared-codex-exec.js';

test('Codex CLI consumes the admitted sandbox and approval policy after a later global edit', async (t) => {
  const root = await createAgentLaunchHome();
  const win = process.platform === 'win32';
  const command = join(root, win ? 'codex.cmd' : 'codex');
  const capture = join(root, 'capture.js');
  await writeFile(
    capture,
    "process.stdin.resume(); process.stdin.on('end', () => console.log(JSON.stringify({ args: process.argv.slice(2), trace: process.env.RUST_LOG })));",
  );
  await writeFile(
    command,
    win ? '@node "%~dp0\\capture.js" %*\r\n' : `#!/bin/sh\nexec "${process.execPath}" "${capture}" "$@"\n`,
    { mode: 0o700 },
  );

  const keys = [
    'PATH',
    'CAT_CODEX_SANDBOX_MODE',
    'CAT_CODEX_APPROVAL_POLICY',
    'CAT_CAFE_CODEX_OAUTH_TRANSPORT',
    'CAT_CAFE_CODEX_SERVED_MODEL_OBSERVATION',
  ];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    invalidateCliCommand('codex');
    await rm(root, { recursive: true, force: true });
  });
  process.env.PATH = root + delimiter + (saved.PATH ?? '');
  invalidateCliCommand('codex');
  Object.assign(process.env, {
    CAT_CODEX_SANDBOX_MODE: 'read-only',
    CAT_CODEX_APPROVAL_POLICY: 'on-request',
    CAT_CAFE_CODEX_OAUTH_TRANSPORT: 'builtin',
    CAT_CAFE_CODEX_SERVED_MODEL_OBSERVATION: 'off',
  });
  const binding = freezeExecutionAccountBinding({
    catId: 'codex',
    catConfig: {
      ...catRegistry.getOrThrow('codex').config,
      configurationSource: 'native_tool',
      accountRef: undefined,
    },
    workspace: { usesDefaultWorkspace: false },
  });
  Object.assign(process.env, {
    CAT_CODEX_SANDBOX_MODE: 'workspace-write',
    CAT_CODEX_APPROVAL_POLICY: 'never',
    CAT_CAFE_CODEX_OAUTH_TRANSPORT: 'https',
    CAT_CAFE_CODEX_SERVED_MODEL_OBSERVATION: 'on',
  });
  const instructions = 'FROZEN-L0';
  const prompt = 'isolated task';
  const sessionId = 'policy-fixture-session';
  const exec = await declaredCodexExecFixture(t);
  const session = { sessionId, prompt };
  const context = {
    cwd: root,
    roleId: 'codex',
    instructions,
    nativeAccountHome: { path: root },
    nativeSettings: { nativePolicy: binding.codexLaunchPolicy },
  };
  await exec.open(session, context);
  const frames = await exec.turn(session, context);
  assert.deepEqual(frames.at(-1), { kind: 'exit', code: 0 });
  assert.equal(frames[0].kind, 'record');
  const { args, trace } = frames[0].value;
  assert.ok(args.includes('sandbox_mode="read-only"'));
  assert.ok(args.includes('approval_policy="on-request"'));
  assert.doesNotMatch(trace ?? '', /codex_api::sse::responses=trace|tungstenite::protocol=trace/);
});
