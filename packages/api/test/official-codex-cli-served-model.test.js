import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { captureCodexCliAccount } from '../dist/config/codex-account-environment.js';
import { captureCodexLaunchPolicy } from '../dist/config/codex-cli.js';
import { estimateCostFromTokens } from '../dist/config/model-pricing.js';
import { RegisteredSessionAgentService } from '../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { createAgentLaunchHome } from '../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { bindWindowsProviderHostScope, createWindowsProviderHostScope } from '../dist/utils/windows-provider-host.js';
import { isolateAccountAuthEnvironment } from './helpers/account-auth-environment.js';
import { setupBundledOfficialAgentRuntime } from './helpers/bundled-official-agent-runtime.js';

const nativeId = '11111111-1111-4111-8111-111111111111';
const foreignId = '22222222-2222-4222-8222-222222222222';
const requestedModel = 'gpt-5.6-sol';
const differentModel = 'gpt-5.3-codex';

test('registered Codex CLI attributes only native stderr observations for the current accepted session', async (t) => {
  t.after(isolateAccountAuthEnvironment());
  const ref = { pluginId: 'official.agent-codex', contributionId: 'codex' };
  const { registry, projectRoot } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
  const home = await createAgentLaunchHome(projectRoot);
  const cmd = join(projectRoot, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  const fixture = process.platform === 'win32' ? join(projectRoot, 'fixture-codex.js') : cmd;
  const planPath = join(projectRoot, 'plan.json');
  const receipt = join(projectRoot, 'launch.json');
  if (fixture !== cmd) await writeFile(cmd, '@node "%~dp0\\fixture-codex.js" %*\r\n');
  await writeFile(
    fixture,
    [
      ...(fixture === cmd ? ['#!/usr/bin/env node'] : []),
      "const { readFileSync, writeFileSync } = await import('node:fs');",
      `const config = JSON.parse(readFileSync(${JSON.stringify(planPath)}, 'utf8'));`,
      `if (process.env.CODEX_HOME !== ${JSON.stringify(home)}) throw Error('fixture must never use an external Codex HOME');`,
      `writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({ log: process.env.RUST_LOG, args: process.argv.slice(2) }));`,
      'await Array.fromAsync(process.stdin);',
      "const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n');",
      `const threadId = ${JSON.stringify(nativeId)};`,
      "send({ type: 'thread.started', thread_id: threadId });",
      "send({ type: 'turn.started' });",
      "const frame = { type: 'response.completed', response: { id: 'resp_fixture', model: config.model, prompt_cache_key: config.threadId, input: 'protected-fixture-response', safety_buffering: false } };",
      'if (config.stderr && config.model) {',
      "  const prefix = config.websocket ? 'TRACE \\x1b[34mtungstenite::protocol\\x1b[0m: Received message ' : 'TRACE codex_api::sse::responses: SSE event: ';",
      "  if (config.websocket) process.stderr.write(prefix + JSON.stringify({type: 'codex.response.metadata', headers: {'x-codex-turn-state': 'private-cli-turn-state', 'x-codex-safety-buffering-faster-model': 'gpt-5.6-luna'}}) + '\\n');",
      '  process.stderr.write(prefix);',
      "  process.stderr.write(JSON.stringify(frame) + '\\n');",
      '}',
      "send({ type: 'response.completed', response: { id: 'resp_untrusted_stdout', model: 'untrusted-echo' } });",
      "send({ type: 'item.completed', item: { id: 'fixture-answer', type: 'agent_message', text: 'fixture answer received' } });",
      "if (config.failed) { process.stderr.write('ERROR synthetic launch failed\\n'); process.exitCode = 9; }",
      'else {',
      "  if (config.terminalCase === 'prior-failure') send({ type: 'turn.failed', error: { message: 'definitive early failure' } });",
      "  if (config.terminalCase !== 'stop') send({ type: 'turn.completed', usage: { input_tokens: 100000, output_tokens: 4000 } });",
      "  if (config.terminalCase === 'completed-nonzero') process.exitCode = 9;",
      "  if (config.terminalCase === 'late-failure') send({ type: 'turn.failed', error: { message: 'definitive late failure' } });",
      "  if (['hang', 'stop'].includes(config.terminalCase)) setInterval(() => {}, 1000);",
      '}',
    ].join('\n'),
    { mode: 0o700 },
  );
  const previous = {
    CODEX_HOME: process.env.CODEX_HOME,
    PATH: process.env.PATH,
    CAT_CAFE_DATA_DIR: process.env.CAT_CAFE_DATA_DIR,
  };
  process.env.CODEX_HOME = home;
  process.env.PATH = projectRoot + delimiter + (previous.PATH ?? '');
  process.env.CAT_CAFE_DATA_DIR = projectRoot;
  invalidateCliCommand('codex');
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    invalidateCliCommand('codex');
  });
  assert.equal(await realpath(resolveCliCommand('codex')), await realpath(cmd));
  const service = new RegisteredSessionAgentService({
    catId: 'codex',
    ref,
    registry,
    metadata: { provider: 'openai', model: requestedModel },
    resolveInstructions: async () => 'F319 fixture role',
  });
  t.after(() => service.releaseAll('fixture-close'));
  const cases = [
    { name: 'SSE reroute', stderr: true, model: differentModel, expected: differentModel },
    { name: 'native WS agrees', stderr: true, websocket: true, model: requestedModel, expected: requestedModel },
    { name: 'another thread', stderr: true, threadId: foreignId, model: differentModel },
    { name: 'previous successful turn and stdout echo', stderr: false, model: differentModel },
    { name: 'operator disabled', stderr: true, off: true, model: differentModel },
    { name: 'custom provider', stderr: true, custom: true, model: differentModel },
    { name: 'trace on a failed turn', stderr: true, failed: true, model: differentModel },
    { name: 'native completion precedes a nonzero exit', off: true, terminalCase: 'completed-nonzero' },
    {
      name: 'native failure supersedes a prior completion',
      off: true,
      terminalCase: 'late-failure',
      failedOutcome: true,
    },
    {
      name: 'a later completion cannot suppress definitive failure',
      off: true,
      terminalCase: 'prior-failure',
      failedOutcome: true,
    },
    { name: 'bounded native completion reaps a live child', off: true, terminalCase: 'hang' },
    { name: 'Stop before native completion reaps a live child', off: true, terminalCase: 'stop' },
  ];
  for (const [index, { name, expected, off, custom, ...params }] of cases.entries()) {
    await writeFile(join(home, 'config.toml'), custom ? 'model_provider="custom"\n' : '');
    await writeFile(planPath, JSON.stringify({ threadId: nativeId, ...params }));
    const codexLaunchPolicy = captureCodexLaunchPolicy({
      CAT_CAFE_CODEX_SERVED_MODEL_OBSERVATION: off ? 'off' : 'on',
    });
    const invocationId = randomUUID();
    const controller = new AbortController();
    const bounded = params.terminalCase === 'hang' || params.terminalCase === 'stop';
    const signal = bounded ? AbortSignal.any([t.signal, AbortSignal.timeout(18000), controller.signal]) : t.signal;
    const job =
      bounded && process.platform === 'win32'
        ? await createWindowsProviderHostScope({
            dataDir: projectRoot,
            execution: {
              executionId: invocationId,
              invocationId,
              catId: 'codex',
              threadId: nativeId,
              userId: 'fixture',
            },
          })
        : undefined;
    const startInvocation = () =>
      service
        .invoke('F319 fixture', {
          invocationId,
          hostSessionId: 'F319-logical-session',
          ...(index ? { sessionId: nativeId } : {}),
          signal,
          workingDirectory: projectRoot,
          executionAccountProjectRoot: projectRoot,
          executionPreferences: {
            clientId: 'openai',
            carrier: 'cli',
            model: requestedModel,
            nativeAuthentication: true,
          },
          nativeAccountHome: captureCodexCliAccount({
            account: null,
            cwd: projectRoot,
            projectRoot,
            servedModelObservation: codexLaunchPolicy.servedModelObservation,
          }),
          codexLaunchPolicy,
        })
        [Symbol.asyncIterator]();
    const messages = [];
    let startedInJob = false;
    const iterator = job
      ? bindWindowsProviderHostScope(startInvocation, {
          ...job,
          async take() {
            const host = await job.take();
            return {
              ...host,
              launch(plan) {
                startedInJob = true;
                return host.launch(plan);
              },
            };
          },
        })
      : startInvocation();
    try {
      for await (const message of { [Symbol.asyncIterator]: () => iterator }) {
        messages.push(message);
        if (params.terminalCase === 'stop' && message.type === 'text') controller.abort();
      }
    } finally {
      if (job) {
        assert.equal(await job.close(), true, name);
        job.clearEvidence();
        assert.equal(startedInJob, true, name);
      }
    }
    const done = messages.at(-1);
    assert.equal(
      done?.providerOutcome,
      params.terminalCase === 'stop' ? 'cancelled' : params.failed || params.failedOutcome ? 'failed' : 'completed',
      `${name} ${JSON.stringify(messages)}`,
    );
    assert.equal(done.metadata.model, requestedModel, name);
    assert.equal(done.metadata.servedModel, expected, name);
    assert.equal(done.metadata.modelVerified, expected === undefined ? undefined : true, name);
    assert.equal(done.metadata.servedResponseId, expected === undefined ? undefined : 'resp_fixture', name);
    assert.equal(
      done.metadata.servedModelSource,
      expected === undefined ? undefined : params.websocket ? 'ws_response_object' : 'sse_response_object',
      name,
    );
    const reroute = messages.find((msg) => msg.semanticEvent?.category === 'model_reroute');
    assert.equal(Boolean(reroute), expected === differentModel, name);
    if (params.websocket && expected) {
      assert.equal(done.metadata.upstreamTurnStateLength, 'private-cli-turn-state'.length);
      assert.equal(done.metadata.upstreamSafetyBufferingFasterModel, 'gpt-5.6-luna');
      assert.equal(done.metadata.upstreamSafetyBuffering, false);
    }
    if (expected === differentModel) {
      assert.equal(reroute.type, 'provider_signal');
      assert.equal(reroute.semanticEvent.provenance?.carrier, 'exec');
      assert.ok(messages.indexOf(reroute) < messages.indexOf(done));
      assert.match(reroute.semanticEvent.message, /gpt-5\.6-sol.*gpt-5\.3-codex.*resp_fixture/);
      assert.notEqual(
        estimateCostFromTokens(expected, 100000, 4000),
        estimateCostFromTokens(requestedModel, 100000, 4000),
      );
      assert.equal(done.metadata.usage.costUsd, estimateCostFromTokens(expected, 100000, 4000));
      assert.equal(done.metadata.usage.costEstimated, true);
    }
    const launch = JSON.parse(await readFile(receipt, 'utf8'));
    assert.equal(Boolean(launch.log?.includes('tungstenite::protocol=trace')), !off && !custom, name);
    assert.equal(Boolean(launch.log?.includes('codex_api::sse::responses=trace')), !off && !custom, name);
    assert.ok(!launch.args.includes('model_provider="openai_https"'));
    assert.doesNotMatch(JSON.stringify(messages), /protected-fixture-response|untrusted-echo|private-cli-turn-state/);
  }
});
