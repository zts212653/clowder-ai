import '../../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { configStore } from '../../../dist/config/ConfigStore.js';
import { routeParallel } from '../../../dist/domains/cats/services/agents/routing/route-parallel.js';
import { routeSerial } from '../../../dist/domains/cats/services/agents/routing/route-serial.js';
import { RegisteredSessionAgentService } from '../../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { ContextEpochOwner } from '../../../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { SessionSealer } from '../../../dist/domains/cats/services/session/SessionSealer.js';
import { TranscriptReader } from '../../../dist/domains/cats/services/session/TranscriptReader.js';
import { TranscriptWriter } from '../../../dist/domains/cats/services/session/TranscriptWriter.js';
import { InMemoryContextEpochStore } from '../../../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { SessionChainStore } from '../../../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { ThreadStore } from '../../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { createAgentLaunchHome } from '../../../dist/domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { invalidateCliCommand, resolveCliCommand } from '../../../dist/utils/cli-resolve.js';
import { isolateAccountAuthEnvironment } from '../../helpers/account-auth-environment.js';
import { setupBundledOfficialAgentRuntime } from '../../helpers/bundled-official-agent-runtime.js';
import { routingJourneyDeps } from '../../helpers/routing-journey-deps.js';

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
      const keys = [
        'PATH',
        'CAT_CAFE_DATA_DIR',
        'CAT_CAFE_CONFIG_ROOT',
        'CAT_CODEX_SANDBOX_MODE',
        'CAT_CAFE_PROJECT_ALLOWED_ROOTS',
      ];
      const previous = new Map(keys.map((key) => [key, process.env[key]]));
      process.env.CAT_CAFE_CONFIG_ROOT = root;
      process.env.CAT_CAFE_DATA_DIR = join(root, 'state');
      process.env.CAT_CODEX_SANDBOX_MODE = 'read-only';
      process.env.CAT_CAFE_PROJECT_ALLOWED_ROOTS = root;
      const win = process.platform === 'win32';
      const codex = join(root, win ? 'codex.cmd' : 'codex');
      const labelPath = join(root, 'authorized-owner');
      const launchesPath = join(root, 'launches.jsonl');
      const nativeId = randomUUID();
      if (win) writeFileSync(codex, '@node "%~dp0\\fixture-codex.js" %*\r\n');
      writeFileSync(
        join(root, win ? 'fixture-codex.js' : 'codex'),
        [
          '#!/usr/bin/env node',
          'const { appendFileSync, readFileSync } = await import("node:fs");',
          `const label = readFileSync(${JSON.stringify(labelPath)}, "utf8");`,
          'const args = process.argv.slice(2);',
          `appendFileSync(${JSON.stringify(launchesPath)}, JSON.stringify({ label, args, cwd: process.cwd() }) + "\\n");`,
          'const send = (frame) => console.log(JSON.stringify(frame));',
          'process.stdin.resume();',
          'await new Promise((resolve) => process.stdin.once("end", resolve));',
          `send({ type: "thread.started", thread_id: ${JSON.stringify(nativeId)} });`,
          'send({ type: "item.completed", item: { id: "m", type: "agent_message", text: "owned-" + label + "-reply" } });',
          'send({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });',
        ].join('\n'),
        { mode: 0o700 },
      );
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
        assert.equal(dirname(root), parent);
        rmSync(root, { recursive: true, force: true });
      });
      const controller = new AbortController();
      let captures = 0;
      let deps;
      const store = new ThreadStore();
      const threadId = store.create('owner', 'Owned reparse journey').id;
      const threadChange = change.startsWith('thread-');
      const before = join(root, 'before'),
        after = join(root, 'after');
      for (const path of [before, after]) mkdirSync(path);
      const nativeHome = await createAgentLaunchHome(root);
      store.updateProjectPath(threadId, before);
      store.updateMemberEffort(threadId, catId, 'low');
      store.updateMemberSpeed(threadId, catId, 'standard');
      const { registry, setEnabled } = bundle;
      assert.ok(registry.has(ref));
      const createService = (label) => {
        const service = new RegisteredSessionAgentService({
          catId,
          ref,
          registry,
          metadata: { provider: 'openai', model: 'fixture-model' },
        }).forInvocation();
        const invoke = service.invoke.bind(service);
        service.invoke = (prompt, options) => {
          writeFileSync(labelPath, label, { mode: 0o600 });
          // This routing fixture has no MCP callback server.
          return invoke(prompt, { ...options, callbackEnv: undefined, nativeAccountHome: { path: nativeHome } });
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
      const launches = existsSync(launchesPath)
        ? readFileSync(launchesPath, 'utf8').trim().split('\n').map(JSON.parse)
        : [];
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
