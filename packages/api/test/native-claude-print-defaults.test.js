import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { resolveByAccountRef } from '../dist/config/account-resolver.js';
import { writeCatalogAccount } from '../dist/config/catalog-accounts.js';
import { claudeExecutionAccountSnapshot } from '../dist/config/claude-token-account.js';
import { writeCredential } from '../dist/config/credentials.js';
import { buildClaudeCompactionLaunchPlan } from '../dist/domains/cats/services/agents/providers/claude-compaction-launch-plan.js';
import { grantAgentAdapterClaudePrint } from '../dist/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-native-grant.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';

const resumeId = '11111111-1111-4111-8111-111111111111';
const digest = (value) => createHash('sha256').update(value).digest('hex');

async function printFixture(t) {
  assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1');
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, 'official-claude-print-'));
  const previous = process.env;
  const activation = new AbortController();
  t.after(async () => {
    activation.abort();
    invalidateCliCommand('claude');
    process.env = previous;
    assert.equal(dirname(root), parent);
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  });
  process.env = {
    ...previous,
    CAT_CAFE_CONFIG_ROOT: root,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: root,
    CAT_CAFE_DATA_DIR: join(root, 'data'),
    PATH: root + delimiter + (previous.PATH ?? ''),
  };
  const script = join(root, 'fixture.cjs');
  await writeFile(
    script,
    [
      "const { createHash } = require('node:crypto');",
      "const { readFileSync } = require('node:fs');",
      'const args = process.argv.slice(2);',
      "const token = process.env.CLAUDE_CODE_OAUTH_TOKEN || '';",
      'const callbackToken = process.env.CAT_CAFE_CALLBACK_TOKEN;',
      'const send = (value) => console.log(JSON.stringify(value));',
      "const bindingFlag = args.includes('--resume') ? '--resume' : '--session-id';",
      "send({ type: 'system', subtype: 'init', session_id: args[args.indexOf(bindingFlag) + 1] });",
      "const l0 = readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8');",
      "send({ type: 'fixture_launch', args, l0, tokenDigest: createHash('sha256').update(token).digest('hex'), callbackToken });",
      "const prompt = readFileSync(0, 'utf8');",
      "if (prompt === 'terminal result from a different session') {",
      "  send({ type: 'result', subtype: 'success', result: 'foreign', session_id: '99999999-9999-4999-8999-999999999999' });",
      "} else if (prompt === 'simulate authentication rejection') {",
      "  send({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['authentication rejected ' + token] });",
      "  console.error('fixture authentication rejected ' + token);",
      '  process.exitCode = 1;',
      '} else {',
      "  send({ type: 'assistant', message: { content: [{ type: 'text', text: 'native reply' }] } });",
      "  send({ type: 'result', subtype: 'success', result: 'native reply' });",
      '}',
    ].join('\n'),
  );
  const windows = process.platform === 'win32';
  const shim = join(root, windows ? 'claude.cmd' : 'claude');
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(
    shim,
    windows
      ? '@"' + process.execPath + '" "' + script + '" %*\r\n'
      : '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(script) + ' "$@"\n',
    { mode: 0o700 },
  );
  invalidateCliCommand('claude');
  const selected = resolveCliCommand('claude');
  assert.ok(selected);
  assert.equal(await realpath(selected), await realpath(shim));

  return {
    root,
    async invoke({
      executionAccount,
      nativeSessionId,
      instructions = 'current identity',
      prompt = 'small goal',
      cliConfigArgs,
      callbackEnv,
      compactionLaunchPlan,
      toolExecutionPolicy = executionAccount ? { mode: 'read_only', replayDeniedToolNames: [] } : undefined,
      rejectSnapshotOverride = false,
      expectResumeRejected = false,
      parentSpan,
    } = {}) {
      const scope = { sessionId: 'print-fixture', cwd: root, instructions, prompt };
      let recorded;
      const diagnostics = [];
      const request = {
        pluginId: 'official.agent-claude-code',
        contributionId: 'claude-code',
        packageDigest: 'fixture-digest',
        pluginInstanceId: 'fixture-instance',
        catId: 'opus',
        activationSignal: activation.signal,
        hostSession: {
          ...scope,
          nativeSessionId,
          resumeNativeSessionId: nativeSessionId,
          executionAccount,
          recordNativeExitDetail: (detail) => diagnostics.push(detail),
          hostOptions: {
            executionAccountProjectRoot: root,
            parentSpan,
            executionPreferences: {
              clientId: 'anthropic',
              carrier: 'cli',
              configurationSource: executionAccount ? 'managed_account' : 'native_tool',
              model: '',
              effort: '',
              nativeAuthentication: !executionAccount,
            },
            cliConfigArgs,
            callbackEnv,
            compactionLaunchPlan,
            toolExecutionPolicy,
            async beforeProviderLaunch(prepared) {
              recorded = prepared;
              return { requestGenerationId: 'print-fixture', generationOrdinal: 1, sessionId: scope.sessionId };
            },
          },
        },
      };
      const prepare = grantAgentAdapterClaudePrint({ ...request, action: 'openSession' })?.prepare;
      assert.ok(prepare);
      const { agentFile, sessionFingerprint } = await prepare(
        { hostSessionId: scope.sessionId, instructions: scope.instructions, resumeNativeSessionId: nativeSessionId },
        activation.signal,
      );
      if (expectResumeRejected) {
        assert.equal(agentFile, undefined);
        assert.match(sessionFingerprint, /^[a-f0-9]{64}$/u);
        assert.equal(recorded, undefined);
        return { rejected: true, sessionFingerprint };
      }
      assert.ok(agentFile);
      const run = grantAgentAdapterClaudePrint({ ...request, action: 'startTurn' })?.run;
      assert.ok(run);
      const args = [
        '--print',
        '--verbose',
        '--output-format',
        'stream-json',
        '--system-prompt-file',
        agentFile,
        '--tools',
        '',
        '--strict-mcp-config',
        '--setting-sources',
        '',
        ...(nativeSessionId ? ['--resume', nativeSessionId] : []),
      ];
      const input = { hostSessionId: scope.sessionId, stdin: scope.prompt, args };
      if (rejectSnapshotOverride) {
        await assert.rejects(
          run({ ...input, args: [...args, '--system-prompt-snapshot', 'on'] }, activation.signal),
          /outside the Host grant/,
        );
        assert.equal(recorded, undefined);
      }
      const frames = await Array.fromAsync(await run(input, activation.signal));
      const launch = frames.find((frame) => frame.kind === 'record' && frame.value.type === 'fixture_launch')?.value;
      assert.ok(launch);
      return { frames, launch, recorded, diagnostics };
    },
  };
}

test('ordinary Claude Print registers Host compaction hooks and read-only launches omit them', async (t) => {
  const fixture = await printFixture(t);
  const plan = buildClaudeCompactionLaunchPlan({ installRoot: resolve(import.meta.dirname, '../../..') });
  assert.equal(plan.ready, true, JSON.stringify(plan));
  const ordinary = await fixture.invoke({ compactionLaunchPlan: plan });
  const path = ordinary.launch.args[ordinary.launch.args.indexOf('--settings') + 1];
  assert.equal(ordinary.launch.args.filter((arg) => arg === '--settings').length, 1);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), JSON.parse(plan.settingsDocument));
  const restricted = await fixture.invoke({ compactionLaunchPlan: plan, toolExecutionPolicy: { mode: 'read_only' } });
  const restrictedPath = restricted.launch.args[restricted.launch.args.indexOf('--settings') + 1];
  assert.deepEqual(JSON.parse(await readFile(restrictedPath, 'utf8')), { disableAllHooks: true });
});

test('official native Claude Print inherits model and effort and resumes with prompt recording off', async (t) => {
  const fixture = await printFixture(t);
  for (const nativeSessionId of [undefined, resumeId]) {
    const instructions = nativeSessionId ? 'identity for resumed session' : 'initial identity';
    const { frames, launch, recorded } = await fixture.invoke({
      nativeSessionId,
      instructions,
      cliConfigArgs: ['--system-prompt-snapshot on'],
      rejectSnapshotOverride: true,
    });
    assert.ok(!launch.args.includes('--model'));
    assert.ok(!launch.args.includes('--effort'));
    assert.ok(launch.args.includes('--include-partial-messages'));
    assert.deepEqual(
      launch.args.flatMap((arg, index) => (arg === '--system-prompt-snapshot' ? [launch.args[index + 1]] : [])),
      ['off'],
    );
    assert.equal(launch.args.includes('--resume'), nativeSessionId !== undefined);
    if (nativeSessionId) assert.equal(launch.args[launch.args.indexOf('--resume') + 1], nativeSessionId);
    assert.equal(launch.l0, instructions);
    assert.equal(recorded.runtime.model, undefined);
    assert.equal(recorded.tools.finalSurface, 'declared_only');
    assert.ok(frames.some((frame) => frame.kind === 'record' && frame.value.result === 'native reply'));
    assert.deepEqual(frames.at(-1), { kind: 'exit', code: 0 });
  }
});

test('official native Claude Print exports cli_session under the invocation span', async (t) => {
  const exporter = new InMemorySpanExporter();
  const otel = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  otel.register();
  t.after(() => otel.shutdown());
  const parentSpan = otel.getTracer('claude-print-fixture').startSpan('cat_cafe.invocation');
  t.after(() => parentSpan.end());
  const fixture = await printFixture(t);
  const { frames } = await fixture.invoke({ parentSpan });
  assert.deepEqual(frames.at(-1), { kind: 'exit', code: 0 });
  const cliSpan = exporter.getFinishedSpans().find((span) => span.name === 'cat_cafe.cli_session');
  assert.ok(cliSpan, 'the real Claude Print launch must emit a cli_session span');
  assert.equal(cliSpan.parentSpanContext.spanId, parentSpan.spanContext().spanId);
  assert.equal(cliSpan.spanContext().traceId, parentSpan.spanContext().traceId);
});

test('official managed Claude Print freezes selected OAuth and redacts the Worker record and failure detail', async (t) => {
  const fixture = await printFixture(t);
  const tokens = ['sk-ant-oat01-fixture-account-A', 'sk-ant-oat01-fixture-account-B'];
  for (const [index, token] of tokens.entries()) {
    const ref = 'fixture-subscription-' + index;
    writeCatalogAccount(fixture.root, ref, {
      clientId: 'anthropic',
      authType: 'oauth',
      claude: { kind: 'long_lived_token' },
    });
    writeCredential(ref, { accessToken: token }, fixture.root);
    const profile = resolveByAccountRef(fixture.root, ref);
    assert.ok(profile);
    const executionAccount = claudeExecutionAccountSnapshot(profile);
    const { frames, launch, recorded } = await fixture.invoke({
      executionAccount,
      nativeSessionId: resumeId,
      callbackEnv: { CAT_CAFE_CALLBACK_TOKEN: 'fixture-callback' },
    });
    assert.equal(launch.tokenDigest, digest(token));
    assert.equal(launch.callbackToken, undefined);
    assert.equal(launch.args[launch.args.indexOf('--resume') + 1], resumeId);
    for (const privateToken of tokens) assert.ok(!JSON.stringify({ frames, recorded }).includes(privateToken));
    assert.deepEqual(frames.at(-1), { kind: 'exit', code: 0 });

    const failure = await fixture.invoke({
      executionAccount,
      nativeSessionId: resumeId,
      prompt: 'simulate authentication rejection',
      callbackEnv: { CAT_CAFE_CALLBACK_TOKEN: 'fixture-callback' },
    });
    assert.match(JSON.stringify(failure.frames), /authentication rejected \[TOKEN_REDACTED\]/);
    assert.equal(failure.diagnostics.length, 1);
    assert.ok(!JSON.stringify({ frames: failure.frames, diagnostics: failure.diagnostics }).includes(token));
    assert.equal(failure.frames.at(-1)?.kind, 'exit');
    assert.notEqual(failure.frames.at(-1)?.code, 0);
  }
});

test('official Claude Print records the new native identity and rejects strict resume after an identity edit', async (t) => {
  const fixture = await printFixture(t);
  const { launch } = await fixture.invoke({ instructions: 'role-at-birth' });
  const nativeSessionId = launch.args[launch.args.indexOf('--session-id') + 1];
  assert.match(nativeSessionId, /^[0-9a-f-]{36}$/i);
  const resumed = await fixture.invoke({ nativeSessionId, instructions: 'role-at-birth' });
  assert.equal(resumed.launch.args[resumed.launch.args.indexOf('--resume') + 1], nativeSessionId);
  const changed = await fixture.invoke({ nativeSessionId, instructions: 'edited-role', expectResumeRejected: true });
  assert.equal(changed.rejected, true);
  assert.equal(changed.sessionFingerprint, digest('role-at-birth'));
});

test('a confirmed Claude Print birth remains fenced after a later failed turn', async (t) => {
  const fixture = await printFixture(t);
  const { launch, frames } = await fixture.invoke({
    instructions: 'original-role-failed-later',
    prompt: 'simulate authentication rejection',
  });
  assert.equal(frames.at(-1)?.code, 1);
  const nativeSessionId = launch.args[launch.args.indexOf('--session-id') + 1];
  const changed = await fixture.invoke({ nativeSessionId, instructions: 'edited-role', expectResumeRejected: true });
  assert.equal(changed.sessionFingerprint, digest('original-role-failed-later'));
});

test('official Claude Print keeps legacy resume available and learns only after a successful same-ID turn', async (t) => {
  const fixture = await printFixture(t);
  const failed = await fixture.invoke({
    nativeSessionId: resumeId,
    instructions: 'failed-attempt',
    prompt: 'simulate authentication rejection',
  });
  assert.equal(failed.frames.at(-1)?.code, 1);
  await fixture.invoke({
    nativeSessionId: resumeId,
    instructions: 'must-not-adopt-foreign-result',
    prompt: 'terminal result from a different session',
  });
  const resumed = await fixture.invoke({ nativeSessionId: resumeId, instructions: 'first-successful-resume' });
  assert.equal(resumed.launch.args[resumed.launch.args.indexOf('--resume') + 1], resumeId);
  assert.equal(resumed.frames.at(-1)?.code, 0);
  const changed = await fixture.invoke({
    nativeSessionId: resumeId,
    instructions: 'edited-role',
    expectResumeRejected: true,
  });
  assert.equal(changed.rejected, true);
  assert.equal(changed.sessionFingerprint, digest('first-successful-resume'));
});
