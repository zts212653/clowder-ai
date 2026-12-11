import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { createPromptHookSettings } from '../../../dist/config/user-preferences-store.js';
import { HostTurnLifecycleHooks } from '../../../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js';
import { LifecycleHookRegistry } from '../../../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';
import { recordPromptHookDiagnostic } from '../../../dist/domains/plugin/declared/lifecycle/prompt-hook-diagnostics.js';
import { promptInjectionManifestRoutes } from '../../../dist/routes/prompt-injection-manifest.js';

const url = '/api/prompt-injection/manifest';
const owner = 'prompt-settings-owner';
const headers = { host: 'localhost', origin: 'http://localhost', 'x-fixture-session': owner };
const pluginId = 'test.prompt';
const hooks = [
  { type: 'lifecycle-hook', id: 'opening', hook: 'session.init', method: 'open' },
  { type: 'lifecycle-hook', id: 'recall', hook: 'turn.init', method: 'recall' },
  { type: 'lifecycle-hook', id: 'done', hook: 'turn.ended', method: 'done' },
];

function register(registry, invoke = async () => undefined) {
  return registry.register({ pluginId, pluginInstanceId: 'fixture' }, hooks, invoke, new AbortController().signal);
}

test('Rules manifest lists plugin fragments and persists owner disable, abort and re-enable', async (t) => {
  const previousOwner = process.env.DEFAULT_OWNER_USER_ID;
  process.env.DEFAULT_OWNER_USER_ID = owner;
  t.after(() => {
    if (previousOwner === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
    else process.env.DEFAULT_OWNER_USER_ID = previousOwner;
  });
  const projectRoot = mkdtempSync(join(tmpdir(), 'prompt-hook-settings-'));
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }));
  const registry = new LifecycleHookRegistry(createPromptHookSettings(projectRoot));
  const unregister = register(registry);
  recordPromptHookDiagnostic(registry.bindings('session.init')[0], 'deadline', owner);
  recordPromptHookDiagnostic(registry.bindings('turn.init')[0], 'deadline', 'some-other-owner');

  const app = Fastify();
  t.after(() => app.close());
  app.addHook('onRequest', async (request) => {
    request.sessionUserId = request.headers['x-fixture-session'];
  });
  await app.register(promptInjectionManifestRoutes, { lifecycleHooks: registry });

  const manifest = async (auth = headers) => {
    const result = await app.inject({ method: 'GET', url, headers: auth });
    assert.equal(result.statusCode, 200);
    return result.json().segments.filter((segment) => segment.pluginContribution);
  };
  const setEnabled = (contributionId, enabled, auth = headers) =>
    app.inject({
      method: 'POST',
      url: `${url}/contribution`,
      headers: auth,
      payload: { pluginId, contributionId, enabled },
    });

  const [opening, recall] = await manifest();
  assert.deepEqual(
    [opening.lifecycleStage, opening.disableable, opening.pluginContribution.enabled, recall.lifecycleStage],
    ['session-init', true, true, 'per-turn'],
  );
  assert.equal(opening.pluginContribution.lastFailure.reason, 'deadline');
  assert.equal(typeof opening.pluginContribution.lastFailure.observedAt, 'number');
  assert.equal(opening.pluginContribution.canToggle, true);
  assert.equal(recall.pluginContribution.lastFailure, undefined);

  const guest = { ...headers, 'x-fixture-session': 'guest' };
  const [guestOpening] = await manifest(guest);
  assert.equal(guestOpening.pluginContribution.canToggle, false);
  assert.equal(guestOpening.pluginContribution.lastFailure, undefined);
  assert.equal((await setEnabled('opening', false, guest)).statusCode, 403);
  const { host, origin } = headers;
  assert.equal((await setEnabled('opening', false, { host, origin, 'x-cat-cafe-user': owner })).statusCode, 401);
  assert.equal((await setEnabled('opening', false, { host, 'x-fixture-session': owner })).statusCode, 403);
  assert.equal((await setEnabled('done', false)).statusCode, 404);

  const original = registry.bindings('session.init')[0];
  assert.equal((await setEnabled('opening', false)).statusCode, 200);
  assert.equal(original.lifetime.aborted, true);
  assert.deepEqual(registry.bindings('session.init'), []);
  assert.equal(registry.bindings('turn.init').length, 1);
  assert.equal((await manifest())[0].pluginContribution.enabled, false);

  const reopened = new LifecycleHookRegistry(createPromptHookSettings(projectRoot));
  register(reopened);
  assert.deepEqual(reopened.bindings('session.init'), []);

  assert.equal((await setEnabled('opening', true)).statusCode, 200);
  assert.equal(original.lifetime.aborted, true);
  assert.equal(registry.bindings('session.init')[0].lifetime.aborted, false);
  assert.equal((await manifest())[0].pluginContribution.enabled, true);
  const enabledAfterRestart = new LifecycleHookRegistry(createPromptHookSettings(projectRoot));
  register(enabledAfterRestart);
  assert.equal(enabledAfterRestart.bindings('session.init').length, 1);

  unregister();
  assert.deepEqual(await manifest(), []);
});

test('unreadable historical preferences do not block startup and a toggle does not overwrite them', (t) => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'prompt-hook-settings-invalid-'));
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }));
  const prefsDir = join(projectRoot, '.cat-cafe');
  mkdirSync(prefsDir);
  const prefs = join(prefsDir, 'user-preferences.json');
  writeFileSync(prefs, '{invalid json', 'utf8');

  const registry = new LifecycleHookRegistry(createPromptHookSettings(projectRoot));
  register(registry);
  assert.equal(registry.bindings('session.init').length, 1);
  assert.throws(() => registry.setPromptContributionEnabled(pluginId, 'opening', false), SyntaxError);
  assert.equal(registry.bindings('session.init').length, 1);
  assert.equal(readFileSync(prefs, 'utf8'), '{invalid json');
});

test('disabling a per-turn contribution aborts an admitted call before its fragment can be used', async () => {
  const registry = new LifecycleHookRegistry();
  const started = Promise.withResolvers();
  register(
    registry,
    (_instanceId, _method, _payload, signal) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ fragments: [{ id: 'late', tier: 'hint', text: 'late' }] }), {
          once: true,
        });
        started.resolve(signal);
      }),
  );
  const lifecycle = new HostTurnLifecycleHooks(registry, () => true);
  const result = lifecycle.collectTurnInit({
    invocationId: 'invocation',
    ownerUserId: owner,
    catId: 'cat',
    threadId: 'thread',
    sessionEpoch: 1,
    triggerMessage: { id: 'message', text: 'prompt', origin: 'human' },
    recentMessageRefs: [],
    presentationBudget: { maxChars: 40, maxFragments: 2 },
  });
  const signal = await started.promise;
  assert.equal(registry.setPromptContributionEnabled(pluginId, 'recall', false), true);
  assert.equal(signal.aborted, true);
  assert.deepEqual(await result, []);
});
