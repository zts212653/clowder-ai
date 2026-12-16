import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { getRoster } from '../../../src/config/cat-config-loader.js';
import { MessageStore } from '../../../src/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../../src/domains/cats/services/stores/ports/ThreadStore.js';
import { MemoryConciergeConfigStore } from '../../../src/domains/concierge/ConciergeConfigStore.js';
import { MemoryConciergeConfirmationStore } from '../../../src/domains/concierge/ConciergeConfirmationStore.js';
import { MemoryConciergeRelayStore } from '../../../src/domains/concierge/ConciergeRelayStore.js';
import { ConciergeThreadService } from '../../../src/domains/concierge/ConciergeThreadService.js';
import { readCompanionSettings } from '../../../src/domains/concierge/companion-settings.js';
import { MemoryPluginInventoryStore } from '../../../src/domains/plugin/host-inventory/stores.js';
import { HostPluginConfigurationService } from '../../../src/domains/plugin/manager/plugin-manager-configuration.js';
import { conciergeRoutes } from '../../../src/routes/concierge.js';

function registerMembers() {
  getRoster({
    version: 2,
    breeds: [],
    roster: {},
    reviewPolicy: {
      requireDifferentFamily: true,
      preferActiveInThread: true,
      preferLead: true,
      excludeUnavailable: true,
    },
  });
  for (const id of ['first', 'live']) {
    catRegistry.register(id, {
      id: createCatId(id),
      name: id,
      displayName: id,
      avatar: '',
      color: { primary: '', secondary: '' },
      mentionPatterns: [],
      clientId: 'acp',
      carrier: 'acp',
      defaultModel: '',
      mcpSupport: false,
      roleDescription: '',
      personality: '',
    });
  }
}

test('concierge thread works without a companion installation and tracks the available roster', async (t) => {
  catRegistry.reset();
  t.after(() => catRegistry.reset());
  const app = Fastify();
  t.after(() => app.close());
  const threadStore = new ThreadStore();
  const inventory = new MemoryPluginInventoryStore();
  const configuration = new HostPluginConfigurationService({ projectRoot: '.', inventory, threads: threadStore });
  const supportsLiveCarrier = (id: string) => id === 'live';
  const companionSettings = () => readCompanionSettings(configuration, supportsLiveCarrier);
  await app.register(conciergeRoutes, {
    companionSettings,
    supportsLiveCarrier,
    conciergeConfigStore: new MemoryConciergeConfigStore(),
    conciergeThreadService: new ConciergeThreadService({ threadStore, companionSettings }),
    conciergeRelayStore: new MemoryConciergeRelayStore(),
    conciergeConfirmationStore: new MemoryConciergeConfirmationStore(),
    messageStore: new MessageStore(),
  });
  const url = '/api/concierge/thread';
  assert.equal((await app.inject({ method: 'POST', url })).statusCode, 401);
  const open = async (owner: string) => {
    const response = await app.inject({ method: 'POST', url, headers: { 'x-cat-cafe-user': owner } });
    assert.equal(response.statusCode, 200, response.body);
    return response.json<{ threadId: string }>().threadId;
  };
  const threadId = await open('owner');
  assert.equal(threadStore.get(threadId)?.threadKind, 'concierge');
  assert.equal(threadStore.get(threadId)?.preferredCats, undefined);
  assert.deepEqual(await companionSettings(), {
    dutyCatProfileId: '',
    displayName: '猫猫球',
    personaTone: '温暖、简短、不啰嗦',
    proactivePolicy: 'quiet-badge',
    behaviorEnabled: true,
    skin: 'xianxian-codex',
    ballSize: 72,
  });
  registerMembers();
  assert.equal(await open('owner'), threadId);
  assert.deepEqual(threadStore.get(threadId)?.preferredCats, ['live']);
  assert.notEqual(await open('other'), threadId);
  catRegistry.reset();
  assert.equal(await open('owner'), threadId);
  assert.equal(threadStore.get(threadId)?.preferredCats, undefined);
  assert.equal(await inventory.hasRecords(), false);
});

test('partial settings keep explicit member and owner choices, prompt bounds and size limits', async (t) => {
  t.after(() => catRegistry.reset());
  registerMembers();
  const read = (values: Record<string, string>) =>
    readCompanionSettings({ readActionInput: async () => values }, (id) => id === 'live');
  assert.deepEqual(
    await read({
      dutyCatProfileId: 'first',
      displayName: '  前台\r\n 猫  ',
      behaviorEnabled: 'false',
      ballSize: '500',
    }),
    {
      dutyCatProfileId: 'first',
      displayName: '前台 猫',
      personaTone: '温暖、简短、不啰嗦',
      proactivePolicy: 'quiet-badge',
      behaviorEnabled: false,
      skin: 'xianxian-codex',
      ballSize: 192,
    },
  );
  const settings = await read({
    dutyCatProfileId: 'removed',
    personaTone: `${'a'.repeat(199)}🐈`,
    proactivePolicy: 'ambient',
    skin: 'yarn-ball',
    ballSize: '1',
  });
  assert.equal(settings.dutyCatProfileId, 'live');
  assert.equal(settings.displayName, '猫猫球');
  assert.equal(settings.personaTone, 'a'.repeat(199));
  assert.equal(settings.proactivePolicy, 'ambient');
  assert.equal(settings.skin, 'yarn-ball');
  assert.equal(settings.ballSize, 43);
});

test('configuration read failures are not converted into absent companion defaults', async () => {
  const failure = new Error('CONFIGURATION_UNAVAILABLE');
  await assert.rejects(
    readCompanionSettings({ readActionInput: () => Promise.reject(failure) }, () => false),
    failure,
  );
});
