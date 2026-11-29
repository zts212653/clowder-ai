import {
  type CatConfig,
  CONCIERGE_CONFIG_DEFAULTS,
  type ConciergeConfig,
  catRegistry,
  createCatId,
} from '@cat-cafe/shared';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { MessageStore } from '../../src/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../src/domains/cats/services/stores/ports/ThreadStore.js';
import { MemoryConciergeConfigStore } from '../../src/domains/concierge/ConciergeConfigStore.js';
import { MemoryConciergeConfirmationStore } from '../../src/domains/concierge/ConciergeConfirmationStore.js';
import { MemoryConciergeRelayStore } from '../../src/domains/concierge/ConciergeRelayStore.js';
import { ConciergeThreadService } from '../../src/domains/concierge/ConciergeThreadService.js';
import { LiveCompanionSessions } from '../../src/domains/concierge/live/LiveCompanionSessions.js';
import { createLiveConfigChange } from '../../src/domains/concierge/live/live-config-transition.js';
import { sessionAuthPlugin, sessionRoute } from '../../src/infrastructure/session-auth.js';
import { conciergeRoutes } from '../../src/routes/concierge.js';

/** Real config owner and authentication, with a disposable U9 registry and store. */
export async function createWebPreferencesFixture(initial: Partial<ConciergeConfig> = {}) {
  const ownerId = 'fixture-owner';
  const previousOwner = process.env.DEFAULT_OWNER_USER_ID;
  const previousCats = catRegistry.getAllConfigs();
  process.env.DEFAULT_OWNER_USER_ID = ownerId;
  const member: CatConfig = {
    id: createCatId('only-member'),
    name: 'fixture-companion',
    displayName: '测试陪伴者',
    avatar: '/avatars/codex.png',
    color: { primary: '#6b8f34', secondary: '#c8d8b5' },
    mentionPatterns: ['only-member'],
    clientId: 'openai',
    carrier: 'cli',
    defaultModel: 'gpt-6.1-sol',
    mcpSupport: true,
    roleDescription: '陪伴者',
    personality: 'warm',
    isDefaultVariant: true,
  };
  catRegistry.reset();
  catRegistry.register(member.id, member);
  const app = Fastify();
  const config = new MemoryConciergeConfigStore();
  const sessions = new LiveCompanionSessions();
  const threadStore = new ThreadStore();
  const threads = new ConciergeThreadService({ conciergeConfigStore: config, threadStore });
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute, { ownerUserId: ownerId });
  await config.put(ownerId, { ...CONCIERGE_CONFIG_DEFAULTS, ...initial, dutyCatProfileId: 'sonnet' });
  await app.register(conciergeRoutes, {
    conciergeConfigStore: config,
    conciergeThreadService: threads,
    conciergeRelayStore: new MemoryConciergeRelayStore(),
    conciergeConfirmationStore: new MemoryConciergeConfirmationStore(),
    messageStore: new MessageStore(),
    withLiveConfigChange: createLiveConfigChange({
      store: config,
      sessions,
      ownerUserId: ownerId,
      revokeMedia: async () => {},
    }),
  });
  app.get('/api/cats', async () => ({ cats: Object.values(catRegistry.getAllConfigs()) }));
  await app.ready();
  return {
    app,
    config,
    member,
    threadStore,
    threads,
    ownerId,
    async close() {
      sessions.close();
      await app.close();
      catRegistry.reset();
      for (const [id, saved] of Object.entries(previousCats)) catRegistry.register(id, saved);
      if (previousOwner === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
      else process.env.DEFAULT_OWNER_USER_ID = previousOwner;
    },
  };
}
