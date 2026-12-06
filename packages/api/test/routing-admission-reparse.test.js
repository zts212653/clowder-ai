import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { configStore } from '../dist/config/ConfigStore.js';
import { RegisteredSessionAgentService } from '../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { ContextEpochOwner } from '../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { SessionSealer } from '../dist/domains/cats/services/session/SessionSealer.js';
import { TranscriptReader } from '../dist/domains/cats/services/session/TranscriptReader.js';
import { TranscriptWriter } from '../dist/domains/cats/services/session/TranscriptWriter.js';
import { InMemoryContextEpochStore } from '../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { SessionChainStore } from '../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { isolateAccountAuthEnvironment } from './helpers/account-auth-environment.js';
import { routingJourneyDeps } from './helpers/routing-journey-deps.js';

const spawnUrl = import.meta.resolve('../dist/utils/cli-spawn.js');
const spawnFixture = Symbol.for('fixture.reparse.codex-spawn');
const witnessUrl =
  'data:text/javascript,' +
  encodeURIComponent(
    'export * from ' +
      JSON.stringify(spawnUrl) +
      ';' +
      'export function spawnCli(options) { return globalThis[Symbol.for("fixture.reparse.codex-spawn")](options); }',
  );
const witness = registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    return resolved.url === spawnUrl && context.parentURL?.endsWith('/agent-adapter-native-process.js')
      ? { url: witnessUrl, shortCircuit: true }
      : resolved;
  },
});
const { setWindowsJobScope } = await import('./helpers/windows-provider-invocation-fixture.js');
const { routeParallel } = await import('../dist/domains/cats/services/agents/routing/route-parallel.js');
const { routeSerial } = await import('../dist/domains/cats/services/agents/routing/route-serial.js');
const { setupBundledOfficialAgentRuntime } = await import('./helpers/bundled-official-agent-runtime.js');
witness.deregister();

const ref = { pluginId: 'official.agent-codex', contributionId: 'codex' };
let bundle;
let closeBundle;
after(async () => {
  await closeBundle?.();
});
before(async () => {
  bundle = await setupBundledOfficialAgentRuntime(
    {
      after: (cleanup) => {
        closeBundle = cleanup;
      },
    },
    [ref.pluginId],
  );
  assert.ok(bundle.registry.has(ref));
});

for (const [strategy, route] of [
  ['serial', routeSerial],
  ['parallel', routeParallel],
]) {
  for (const change of [
    'once',
    'continuous',
    'replacement',
    'removed',
    'opaque-error',
    'cancel',
    'thread-workspace',
    'thread-effort',
  ]) {
    test(`${strategy} admission reparses ${change} without resending a model turn`, async (t) => {
      t.after(isolateAccountAuthEnvironment());
      const parent = realpathSync(tmpdir());
      const root = mkdtempSync(join(parent, 'reparse-'));
      mkdirSync(join(root, '.cat-cafe'));
      copyFileSync(process.env.CAT_TEMPLATE_PATH, join(root, 'cat-template.json'));
      writeFileSync(join(root, '.cat-cafe/capabilities.json'), JSON.stringify({ version: 2, capabilities: [] }));
      const keys = ['PATH', 'CAT_CAFE_CONFIG_ROOT', 'CAT_CODEX_SANDBOX_MODE', 'CAT_CAFE_PROJECT_ALLOWED_ROOTS'];
      const previous = new Map(keys.map((key) => [key, process.env[key]]));
      process.env.CAT_CAFE_CONFIG_ROOT = root;
      process.env.CAT_CODEX_SANDBOX_MODE = 'read-only';
      process.env.CAT_CAFE_PROJECT_ALLOWED_ROOTS = root;
      const win = process.platform === 'win32';
      const codex = join(root, win ? 'codex.cmd' : 'codex');
      writeFileSync(codex, win ? '@exit /b 1\r\n' : '#!/bin/sh\nexit 1\n', { mode: 0o700 });
      process.env.PATH = root + delimiter + (previous.get('PATH') ?? '');
      invalidateCliCommand('codex');
      const executable = realpathSync(resolveCliCommand('codex'));
      assert.equal(win ? executable.toLowerCase() : executable, win ? codex.toLowerCase() : codex);
      const all = catRegistry.getAllConfigs(),
        catId = 'admission-reparse';
      catRegistry.register(catId, {
        ...all.codex,
        id: catId,
        mcpSupport: false,
        configurationSource: 'native_tool',
        accountRef: undefined,
        defaultModel: 'fixture-model',
      });
      t.after(() => {
        configStore.reset();
        previous.forEach((value, key) => {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        });
        catRegistry.reset();
        Object.entries(all).forEach(([id, config]) => catRegistry.register(id, config));
        invalidateCliCommand('codex');
        delete globalThis[spawnFixture];
        assert.equal(dirname(root), parent);
        rmSync(root, { recursive: true, force: true });
      });
      const controller = new AbortController();
      let captures = 0;
      const launches = [];
      let deps;
      const store = new ThreadStore();
      const threadId = store.create('owner', 'Owned reparse journey').id;
      const threadChange = change.startsWith('thread-');
      const before = join(root, 'before'),
        after = join(root, 'after');
      for (const path of [before, after]) mkdirSync(path);
      store.updateProjectPath(threadId, before);
      store.updateMemberEffort(threadId, catId, 'low');
      store.updateMemberSpeed(threadId, catId, 'standard');
      const { registry, setEnabled } = bundle;
      assert.ok(registry.has(ref));
      setWindowsJobScope(({ execution }) => ({
        execution,
        async close() {
          return true;
        },
        clearEvidence() {},
      }));
      const owners = new Map();
      const nativeId = randomUUID();
      globalThis[spawnFixture] = async function* (options) {
        const label = owners.get(options.invocationId);
        assert.ok(label, 'the launched process must belong to an admitted service');
        launches.push({ label, args: options.args, cwd: options.cwd });
        yield { type: 'thread.started', thread_id: nativeId };
        yield { type: 'item.completed', item: { id: 'm', type: 'agent_message', text: 'owned-' + label + '-reply' } };
        yield { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } };
      };
      const createService = (label) => {
        const service = new RegisteredSessionAgentService({
          catId,
          ref,
          registry,
          metadata: { provider: 'openai', model: 'fixture-model' },
        }).forInvocation();
        const invoke = service.invoke.bind(service);
        service.invoke = (prompt, options) => {
          owners.set(options.invocationId, label);
          return invoke(prompt, options);
        };
        const capture = service.captureInvocationOptions.bind(service);
        service.captureInvocationOptions = async (input) => {
          captures++;
          if (change === 'opaque-error') throw Object.assign(new Error('owned unknown discovery'), { statusCode: 409 });
          if (!threadChange && (change === 'continuous' || captures === 1))
            configStore.set(
              'cli.codexSandboxMode',
              process.env.CAT_CODEX_SANDBOX_MODE === 'read-only' ? 'workspace-write' : 'read-only',
            );
          if (threadChange && captures === 1) {
            const store = deps.invocationDeps.threadStore;
            if (change === 'thread-workspace') store.updateProjectPath(threadId, after);
            else store.updateMemberEffort(threadId, catId, 'high');
          }
          if (change === 'replacement' && captures === 1) {
            await setEnabled(ref.pluginId, false);
            await setEnabled(ref.pluginId, true);
            deps.services[catId] = createService('new');
          }
          if (change === 'removed' && captures === 1) {
            delete deps.services[catId];
            deps.unavailableServices.set(catId, {
              code: 'rejected-account-binding',
              message: 'owned updated unavailability',
            });
          }
          if (change === 'cancel') controller.abort();
          return capture(input);
        };
        return service;
      };
      const service = createService('old');
      ({ deps } = routingJourneyDeps(undefined, undefined, service));
      deps.services = { [catId]: service };
      deps.unavailableServices = new Map();
      let invocation = 0;
      deps.invocationDeps.registry.create = () => ({
        invocationId: `${strategy}-${change}-${++invocation}`,
        callbackToken: 'fixture-token',
      });
      deps.invocationDeps.contextEpochOwner = new ContextEpochOwner(new InMemoryContextEpochStore());
      deps.invocationDeps.threadStore = store;
      const sessionChainStore = new SessionChainStore();
      const dataDir = join(root, 'transcripts');
      const transcriptWriter = new TranscriptWriter({ dataDir });
      Object.assign(deps.invocationDeps, {
        sessionChainStore,
        transcriptWriter,
        transcriptReader: new TranscriptReader({ dataDir }),
        sessionSealer: new SessionSealer(sessionChainStore, transcriptWriter),
      });
      const messages = await Array.fromAsync(
        route(deps, [catId], 'isolated admission task', 'owner', threadId, {
          thinkingMode: 'play',
          signal: controller.signal,
        }),
      );
      assert.equal(captures, threadChange || ['once', 'continuous', 'replacement'].includes(change) ? 2 : 1);
      const success = threadChange || ['once', 'replacement'].includes(change);
      assert.equal(
        launches.length,
        success ? 1 : 0,
        JSON.stringify(
          messages.filter(({ type }) => type === 'error').map(({ error, errorCode }) => ({ error, errorCode })),
        ),
      );
      if (success) {
        const label = change === 'replacement' ? 'new' : 'old';
        assert.deepEqual(
          messages.filter((message) => message.type === 'error'),
          [],
        );
        assert.ok(messages.some((message) => message.type === 'text' && message.content === `owned-${label}-reply`));
        assert.equal(launches[0].label, label);
        assert.ok(
          launches[0].args.includes(threadChange ? 'sandbox_mode="read-only"' : 'sandbox_mode="workspace-write"'),
        );
        if (change === 'thread-workspace') assert.equal(launches[0].cwd, after);
        if (change === 'thread-effort') assert.ok(launches[0].args.includes('model_reasoning_effort="high"'));
      } else if (change !== 'cancel') assert.ok(messages.some((message) => message.type === 'error'));
      if (change === 'continuous')
        assert.ok(messages.some((message) => message.errorCode === 'execution_binding_conflict'));
      if (change === 'opaque-error')
        assert.ok(messages.some((message) => message.errorCode === 'execution_binding_unavailable'));
      if (change === 'removed')
        assert.ok(
          messages.some(
            (message) => message.type === 'error' && message.error.includes('owned updated unavailability'),
          ),
        );
    });
  }
}
