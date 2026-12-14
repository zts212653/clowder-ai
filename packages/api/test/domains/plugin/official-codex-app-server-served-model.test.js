import '../../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { catRegistry } from '@cat-cafe/shared';
import { captureCodexLaunchPolicy } from '../../../dist/config/codex-cli.js';
import { createCodexAppServerTransport } from '../../../dist/config/native-accounts/codex-app-server-session.js';
import { captureCodexOrdinaryNativeProfile } from '../../../dist/config/native-accounts/codex-ordinary-native-profile.js';
import { RegisteredSessionAgentService } from '../../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import {
  bindWindowsProviderHostScope,
  createWindowsProviderHostScope,
} from '../../../dist/utils/windows-provider-host.js';
import { isolateAccountAuthEnvironment } from '../../helpers/account-auth-environment.js';
import { makePrivateAgentTestDirectory } from '../../helpers/private-agent-test-directory.js';

const { setupBundledOfficialAgentRuntime } = await import('../../helpers/bundled-official-agent-runtime.js');

const nativeId = '11111111-1111-4111-8111-111111111111';
const foreignId = '22222222-2222-4222-8222-222222222222';
const requestedModel = 'gpt-5.6-sol';
const servedModel = 'gpt-5.3-codex';
const upstreamRequestId = '7ab62694-a1b3-4ef6-977e-7edb76b44640';

const testObservations = (name, groups) => {
  async function setup(t, workerStderr) {
    t.after(isolateAccountAuthEnvironment());
    const resolve = createCodexAppServerTransport();
    const resolveObserved = (admission, declaration, invoke, packageRoot) =>
      resolve(
        admission,
        declaration,
        (action, params, signal, native) =>
          invoke(
            action,
            params,
            signal,
            native?.openProcess
              ? {
                  ...native,
                  async openProcess(...args) {
                    const result = await native.openProcess(...args);
                    return {
                      ...result,
                      stderr: (async function* () {
                        for await (const chunk of result.stderr) {
                          workerStderr.push(Buffer.from(chunk).toString('utf8'));
                          yield chunk;
                        }
                      })(),
                    };
                  },
                }
              : native,
          ),
        packageRoot,
      );
    const ref = { pluginId: 'official.agent-codex', contributionId: 'codex-app-server' };
    const { registry, projectRoot } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId], {
      resolveAgentAdapterV2Transport: resolveObserved,
    });
    const home = join(projectRoot, '.codex');
    const data = makePrivateAgentTestDirectory('codex-served-model-private-');
    t.after(() => rm(data, { recursive: true, force: true }));
    const policies = join(projectRoot, 'policies');
    await Promise.all([mkdir(home), mkdir(policies)]);
    await writeFile(join(home, 'config.toml'), 'model_provider="openai"\ncli_auth_credentials_store="file"\n');
    const previous = {
      CODEX_HOME: process.env.CODEX_HOME,
      CAT_CAFE_DATA_DIR: process.env.CAT_CAFE_DATA_DIR,
      ProgramData: process.env.ProgramData,
      PATH: process.env.PATH,
    };
    Object.assign(process.env, { CODEX_HOME: home, CAT_CAFE_DATA_DIR: data, ProgramData: policies });
    const saved = catRegistry.getAllConfigs();
    const catId = 'fixture-codex-f319';
    const { accountRef: _accountRef, ...nativeCat } = saved.codex;
    catRegistry.register(catId, {
      ...nativeCat,
      id: catId,
      clientId: 'openai',
      carrier: 'app_server',
      configurationSource: 'native_tool',
      agentProvider: 'plugin:official.agent-codex/codex-app-server',
      mcpSupport: false,
      defaultModel: requestedModel,
    });
    t.after(() => {
      Object.entries(previous).forEach(([key, value]) => {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
      catRegistry.reset();
      Object.entries(saved).forEach(([id, config]) => catRegistry.register(id, config));
    });
    const profile = captureCodexOrdinaryNativeProfile(projectRoot, { HOME: projectRoot, CODEX_HOME: home });
    const script = join(projectRoot, 'fixture-app-server.js');
    await writeFile(join(projectRoot, 'codex.cmd'), '@node "%~dp0\\fixture-app-server.js" %*\r\n');
    process.env.PATH = [projectRoot, process.env.PATH].join(delimiter);
    const configPath = join(projectRoot, 'turn-plan.json');
    const proofPath = join(projectRoot, 'turn-proof.json');
    await writeFile(
      script,
      [
        "const fs = require('node:fs');",
        "const { createInterface } = require('node:readline');",
        `const plan = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, 'utf8'));`,
        `const nativeId = ${JSON.stringify(nativeId)};`,
        `const foreignId = ${JSON.stringify(foreignId)};`,
        `const proof = ${JSON.stringify(proofPath)};`,
        "const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');",
        "const log = (value) => process.stderr.write(value + '\\n');",
        'let resumeAttempts = 0;',
        'const turnInputs = [];',
        "const cacheKey = plan.mode === 'foreign' ? foreignId : nativeId;",
        "const prefix = plan.mode === 'sse' ? 'TRACE codex_api::sse::responses: SSE event: ' : 'TRACE \\x1b[34mtungstenite::protocol\\x1b[0m: Received message ';",
        "const trace = prefix + JSON.stringify({ type: 'response.completed',",
        "  response: { id: 'resp_' + plan.round, model: plan.model, prompt_cache_key: cacheKey, input: 'sensitive-response-text', safety_buffering: false } });",
        'const server = createInterface({ input: process.stdin });',
        "server.on('line', line => {",
        '  const { id, method, params } = JSON.parse(line);',
        '  const reply = result => send({ id, result });',
        '  if (id === undefined) return;',
        "  if (method === 'initialize') reply({ userAgent: 'clowder-ai/0.173.0 (fixture)' });",
        "  else if (method === 'account/read') reply({ account: { type: 'chatgpt' }, userId: 'fixture-user', workspaceRouting: { chatgptAccountId: 'fixture-workspace' } });",
        "  else if (method === 'mcpServerStatus/list') reply({ data: [], nextCursor: null });",
        "  else if (['thread/start', 'thread/read', 'thread/resume'].includes(method)) {",
        "    if (method !== 'thread/start' && params.threadId !== nativeId) throw Error('fixture native ID changed');",
        "    if (method === 'thread/resume' && ++resumeAttempts === 1 && plan.mode === 'writer') {",
        "      send({ id, error: { code: -32600, message: 'thread ' + nativeId + ' already has an active writer' } });",
        '      return;',
        '    }',
        "    if (plan.mode === 'prior' && process.env.RUST_LOG) log(trace);",
        "    reply({ thread: { id: nativeId, cwd: process.cwd(), modelProvider: 'openai' }, model: 'gpt-5.6-sol', reasoningEffort: 'medium' });",
        "  } else if (method === 'turn/start') {",
        "    if (params.threadId !== nativeId) throw Error('wrong thread start');",
        '    turnInputs.push({ input: params.input, context: params.additionalContext, role: params.collaborationMode });',
        "    const turnId = 'native-turn-' + plan.round + '-' + turnInputs.length;",
        "    reply({ turn: { id: turnId, status: 'inProgress', items: [] } });",
        '    fs.writeFileSync(proof, JSON.stringify({ round: plan.round, trace: process.env.RUST_LOG, threadId: params.threadId, args: process.argv.slice(2), resumeAttempts, turnInputs }));',
        "    if (plan.mode.startsWith('capacity') && turnInputs.length === 1) {",
        "      const error = { codexErrorInfo: 'serverOverloaded', message: 'Selected model is at capacity. Please try a different model.' };",
        "      send({ method: 'turn/completed', params: { threadId: nativeId, turn: { id: turnId, status: 'failed', error, items: [] } } });",
        '      return;',
        '    }',
        "    if (plan.mode.startsWith('diagnostics')) {",
        "      const terminalMessage = 'stream disconnected before completion';",
        "      const retry = (turn, details) => send({ method: 'error', params: { threadId: nativeId, turnId: turn, willRetry: true, error: { message: 'Reconnecting... 1/5', additionalDetails: details } } });",
        "      retry(turnId, 'We are currently experiencing high demand.');",
        "      send({ method: 'item/completed', params: { threadId: nativeId, turnId, item: { id: 'progress', type: 'agentMessage', text: 'Recovered between retries.' } } });",
        `      retry(turnId, 'An error occurred while processing your request. Please include the request ID ${upstreamRequestId}. token=private-provider-fixture');`,
        "      retry('foreign-turn', 'connect ETIMEDOUT token=wrong-turn-secret');",
        "      if (plan.mode === 'diagnostics-eof') process.stdout.write('', () => process.exit(0));",
        "      else send({ method: 'turn/completed', params: { threadId: nativeId, turn: { id: turnId, status: 'failed', error: { message: terminalMessage }, items: [] } } });",
        '      return;',
        '    }',
        "    const complete = (id, status) => send({ method: 'turn/completed', params: { threadId: nativeId, turn: { id, status } } });",
        "    if (plan.mode === 'wrong-then-current') complete('unrelated-turn', 'completed');",
        "    if (plan.mode !== 'prior' && process.env.RUST_LOG) {",
        "      if (plan.mode !== 'sse') log(prefix + JSON.stringify({type: 'codex.response.metadata', headers: {'x-codex-turn-state': 'private-app-turn-state', 'x-codex-safety-buffering-faster-model': 'gpt-5.6-luna'}}));",
        '      log(trace);',
        '    }',
        "    log('ERROR fixture-ordinary-diagnostic');",
        "    if (plan.mode === 'foreign') complete('unrelated-turn', 'completed');",
        "    setTimeout(() => complete(turnId, plan.mode === 'fail' ? 'failed' : 'completed'), plan.mode === 'abort' ? 600 : 30);",
        "  } else if (method === 'turn/interrupt') reply({});",
        "  else send({ id, error: { code: -32601, message: 'Unknown synthetic RPC' } });",
        '});',
      ].join('\n'),
    );
    const service = new RegisteredSessionAgentService({
      catId,
      ref,
      registry,
      metadata: { provider: 'openai', model: requestedModel },
      resolveInstructions: async () => 'F319 App Server fixture instructions',
    });
    t.after(() => service.releaseAll('fixture-close'));
    const threadId = randomUUID();
    return async (testSignal, round, plan) => {
      await writeFile(configPath, JSON.stringify({ ...plan, round }));
      const invocationId = randomUUID();
      const execution = { executionId: invocationId, invocationId, threadId, catId, userId: 'fixture' };
      const realScope = await createWindowsProviderHostScope({ dataDir: data, execution });
      let launches = 0;
      const job = {
        ...realScope,
        async take() {
          const host = await realScope.take();
          return {
            ...host,
            launch(plan) {
              launches++;
              assert.equal(plan.command, process.execPath, 'fixture must never run the installed Codex binary');
              return host.launch(plan);
            },
          };
        },
      };
      const controller = new AbortController();
      const signal = AbortSignal.any([t.signal, testSignal, controller.signal]);
      const recordedRequests = [];
      const iterator = bindWindowsProviderHostScope(
        () =>
          service
            .invoke('fixture', {
              invocationId,
              hostSessionId: 'fixture-F319-App-Server',
              ...(round ? { sessionId: nativeId } : {}),
              workingDirectory: projectRoot,
              executionAccountProjectRoot: projectRoot,
              executionPreferences: {
                clientId: 'openai',
                carrier: 'app_server',
                model: requestedModel,
                nativeAuthentication: true,
              },
              codexOrdinaryNativeProfile: profile,
              codexLaunchPolicy: captureCodexLaunchPolicy({
                CAT_CAFE_CODEX_SERVED_MODEL_OBSERVATION: plan.mode === 'off' ? 'off' : 'on',
              }),
              ...(plan.mode === 'recorder-rejects' || plan.mode.startsWith('capacity')
                ? {
                    ...(plan.mode.startsWith('capacity') && plan.mode !== 'capacity-no-anchor'
                      ? {
                          recoveryAnchor: { threadId, invocationId, promptMessageIds: ['fixture-prompt-message'] },
                          assertSessionBindingCurrent() {
                            signal.throwIfAborted();
                          },
                        }
                      : {}),
                    async beforeProviderLaunch(request) {
                      if (plan.mode === 'recorder-rejects') {
                        assert.equal(request.message.body, 'fixture');
                        assert.equal(request.runtime.carrier, 'app_server');
                        throw new Error('fixture durable recorder rejected');
                      }
                      recordedRequests.push(request);
                      if (
                        plan.mode === 'capacity-recorder-rejects' &&
                        request.boundaryReason === 'provider_capacity_recovery'
                      )
                        throw new Error('fixture capacity recorder rejected');
                    },
                  }
                : {}),
              signal,
            })
            [Symbol.asyncIterator](),
        job,
      );
      const messages = [];
      try {
        const consume = (async () => {
          for await (const msg of { [Symbol.asyncIterator]: () => iterator }) messages.push(msg);
        })();
        if (plan.mode === 'abort') {
          for (let attempt = 0; attempt < 100; attempt++) {
            const contents = await readFile(proofPath, 'utf8').catch(() => '');
            if (contents && JSON.parse(contents).round === round) break;
            await delay(10);
          }
          controller.abort();
          await consume.catch((error) => assert.equal(error.name, 'AbortError'));
        } else if (plan.mode === 'recorder-rejects') {
          await consume;
          assert.equal(messages.find(({ type }) => type === 'error')?.error, 'fixture durable recorder rejected');
          const lastProof = JSON.parse(await readFile(proofPath, 'utf8'));
          assert.equal(lastProof.round, round - 1, 'a rejected recorder must prevent turn/start');
          return;
        } else await consume;
        const proofText = await readFile(proofPath, 'utf8').catch(() => '');
        assert.ok(proofText, `${plan.mode} never reached turn/start: ${JSON.stringify(messages)}`);
        const proof = JSON.parse(proofText);
        assert.equal(proof.round, round, JSON.stringify(messages));
        assert.equal(proof.threadId, nativeId);
        if (plan.mode === 'writer') {
          assert.equal(launches, 1);
          assert.equal(proof.resumeAttempts, 2);
        }
        if (plan.mode.startsWith('capacity')) {
          const continued = plan.mode === 'capacity';
          assert.equal(launches, 1);
          assert.equal(proof.resumeAttempts, 1);
          assert.equal(proof.turnInputs.length, continued ? 2 : 1, JSON.stringify(messages));
          assert.equal(proof.turnInputs[0].input[0].text, 'fixture');
          assert.equal(recordedRequests.length, plan.mode === 'capacity-no-anchor' ? 1 : 2);
          if (recordedRequests.length === 2) {
            const [original, recovery] = recordedRequests;
            assert.equal(recovery.boundaryReason, 'provider_capacity_recovery');
            assert.deepEqual(recovery.message, { body: '' });
            assert.deepEqual(recovery.runtime, original.runtime);
            assert.deepEqual(recovery.tools, original.tools);
            assert.deepEqual(recovery.nativeInstructions[0].sourceRefs, [
              { owner: 'runtime_context', ref: 'capacity-recovery:' + invocationId },
            ]);
            if (continued)
              assert.deepEqual(proof.turnInputs[1], {
                input: [],
                context: {
                  'cat-cafe.capacity-recovery': { kind: 'application', value: recovery.nativeInstructions[0].body },
                },
                role: proof.turnInputs[0].role,
              });
          }
        }
        const done = messages.find((msg) => msg.type === 'done');
        if (plan.mode !== 'abort') {
          const failed = [
            'fail',
            'capacity-no-anchor',
            'capacity-recorder-rejects',
            'diagnostics',
            'diagnostics-eof',
          ].includes(plan.mode);
          assert.equal(done?.providerOutcome, failed ? 'failed' : 'completed', JSON.stringify(messages));
          assert.equal(done.metadata.sessionId, nativeId, plan.mode);
          assert.equal(done.metadata.servedModel, plan.expected, plan.mode);
          assert.equal(done.metadata.modelVerified, plan.expected ? true : undefined, plan.mode);
          assert.equal(done.metadata.servedResponseId, plan.expected ? 'resp_' + round : undefined, plan.mode);
          assert.equal(
            done.metadata.servedModelSource,
            plan.expected ? (plan.mode === 'sse' ? 'sse_response_object' : 'ws_response_object') : undefined,
            plan.mode,
          );
          if (plan.expected && plan.mode !== 'sse') {
            assert.equal(done.metadata.upstreamTurnStateLength, 'private-app-turn-state'.length);
            assert.equal(done.metadata.upstreamSafetyBufferingFasterModel, 'gpt-5.6-luna');
            assert.equal(done.metadata.upstreamSafetyBuffering, false);
          }
        }
        if (plan.mode.startsWith('diagnostics')) {
          const errors = messages.filter(({ type }) => type === 'error');
          assert.equal(launches, 1);
          assert.equal(errors.length, 1);
          const diagnostics = errors[0].metadata.cliDiagnostics;
          assert.equal(diagnostics?.reasonCode, 'upstream_service_error', JSON.stringify(messages));
          assert.equal(diagnostics.debugRef.upstreamRequestId, upstreamRequestId);
          assert.equal(diagnostics.debugRef.invocationId, invocationId);
          assert.equal(errors[0].error, diagnostics.publicSummary);
          assert.equal(done.metadata.cliDiagnostics, undefined);
          assert.doesNotMatch(JSON.stringify(messages), /private-provider-fixture|wrong-turn-secret|high demand/);
        }
        assert.equal(Boolean(proof.trace?.includes('tungstenite::protocol=trace')), plan.mode !== 'off', plan.mode);
        assert.equal(Boolean(proof.trace?.includes('codex_api::sse::responses=trace')), plan.mode !== 'off', plan.mode);
        assert.ok(proof.args.includes('model_provider="openai"'));
        assert.ok(!proof.args.includes('model_provider="openai_https"'));
        const reroute = messages.find((msg) => msg.semanticEvent?.category === 'model_reroute');
        assert.equal(Boolean(reroute), plan.expected === servedModel);
        if (reroute) {
          assert.equal(reroute.semanticEvent.provenance?.carrier, 'app_server');
          assert.ok(messages.indexOf(reroute) < messages.indexOf(done));
        }
        assert.doesNotMatch(JSON.stringify(messages), /sensitive-response-text|private-app-turn-state/);
      } finally {
        await iterator.return?.();
        await service.releaseAll('fixture-turn-end');
        assert.equal(await realScope.close(), true);
        realScope.clearEvidence();
      }
    };
  }

  return describe(name, { skip: process.platform !== 'win32', concurrency: false }, () => {
    const cleanups = [];
    const workerStderr = [];
    let runCase;
    before(async ({ signal }) => {
      runCase = await setup({ signal, after: (cleanup) => cleanups.push(cleanup) }, workerStderr);
    });
    after(async () => {
      const errors = [];
      for (const cleanup of cleanups) {
        await Promise.resolve()
          .then(cleanup)
          .catch((error) => errors.push(error));
      }
      if (errors.length) throw new AggregateError(errors, 'F319 fixture cleanup failed');
    });

    // Keep each suite's original native owner and resume sequence across the independently timed groups.
    let round = 0;
    for (const { name: groupName, cases } of groups) {
      const scheduled = cases.map((plan) => ({ plan, round: round++ }));
      test(groupName, { timeout: 60_000 }, async (t) => {
        const stderrOffset = workerStderr.length;
        for (const { plan, round } of scheduled) await runCase(t.signal, round, plan);
        const stderr = workerStderr.slice(stderrOffset).join('');
        assert.doesNotMatch(stderr, /sensitive-response-text|private-app-turn-state|tungstenite/);
        if (cases.some(({ mode }) => !mode.startsWith('diagnostics'))) {
          assert.match(stderr, /fixture-ordinary-diagnostic/);
        }
      });
    }
  });
};

testObservations('registered Codex App Server reports accepted RPC models and attributed recovery diagnostics', [
  {
    name: 'accepted RPC models and same-wire writer recovery',
    cases: [
      { mode: 'on', model: servedModel, expected: servedModel },
      { mode: 'writer', model: servedModel, expected: servedModel },
    ],
  },
  {
    name: 'capacity recovery and its recorder gates',
    cases: [
      { mode: 'capacity', model: servedModel, expected: servedModel },
      { mode: 'capacity-no-anchor', model: servedModel },
      { mode: 'capacity-recorder-rejects', model: servedModel },
    ],
  },
  {
    name: 'redacted diagnostics for terminal failure and EOF',
    cases: [
      { mode: 'diagnostics', model: servedModel },
      { mode: 'diagnostics-eof', model: servedModel },
    ],
  },
]);

testObservations('registered Codex App Server fences observed models to the exact accepted turn', [
  {
    name: 'exact turn attribution across WebSocket and SSE',
    cases: [
      { mode: 'on', model: requestedModel, expected: requestedModel },
      { mode: 'sse', model: servedModel, expected: servedModel },
      { mode: 'wrong-then-current', model: servedModel, expected: servedModel },
    ],
  },
  {
    name: 'foreign and prior turns and disabled observation',
    cases: [
      { mode: 'foreign', model: servedModel },
      { mode: 'prior', model: servedModel },
      { mode: 'off', model: servedModel },
    ],
  },
  {
    name: 'failed, aborted, and rejected turns',
    cases: [
      { mode: 'fail', model: servedModel },
      { mode: 'abort', model: servedModel },
      { mode: 'recorder-rejects', model: servedModel },
    ],
  },
]);
