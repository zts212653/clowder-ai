import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { ApprovalDecisionReceiptOutbox } from '../../dist/domains/approval-hub/ApprovalDecisionReceiptOutbox.js';
import { ApprovalDecisionReceiptService } from '../../dist/domains/approval-hub/ApprovalDecisionReceiptService.js';
import { ApprovalIngress } from '../../dist/domains/approval-hub/ApprovalIngress.js';
import {
  ApprovalProducerRegistry,
  bindLegacyApprovalProducer,
} from '../../dist/domains/approval-hub/ApprovalProducerRegistry.js';
import { F221ApprovalAdapter } from '../../dist/domains/approval-hub/adapters/F221ApprovalAdapter.js';
import { F231ApprovalAdapter } from '../../dist/domains/approval-hub/adapters/F231ApprovalAdapter.js';
import { installApprovalDecisionReceiptHooks } from '../../dist/domains/approval-hub/approval-decision-receipt-hooks.js';
import { InvocationRegistry } from '../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { SessionMutex } from '../../dist/domains/cats/services/agents/invocation/SessionMutex.js';
import { FileProfileRepository } from '../../dist/domains/cats/services/profile/ProfileRepository.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { InMemoryProfileUpdateProposalStore } from '../../dist/domains/cats/services/stores/ports/ProfileUpdateProposalStore.js';
import { watcherPanelToolPolicy } from '../../dist/domains/concierge/watcher/panel/watcher-panel-policy.js';
import { InMemoryTasteProposalStore } from '../../dist/domains/taste/stores/InMemoryTasteProposalStore.js';
import { sessionAuthPlugin, sessionRoute } from '../../dist/infrastructure/session-auth.js';
import { approvalHubRoutes } from '../../dist/routes/approval-hub-routes.js';
import { registerCallbackAuthHook } from '../../dist/routes/callback-auth-prehandler.js';
import { registerCallbackProposeProfileUpdateRoutes } from '../../dist/routes/callback-propose-profile-update-routes.js';
import { callbackProposeTasteRoutes } from '../../dist/routes/callback-propose-taste-routes.js';
import { registerCallbackRememberRoutes } from '../../dist/routes/callback-remember-routes.js';
import { companionDecisionRoutes } from '../../dist/routes/companion-decision-routes.js';
import { registerCompanionWorkReadRoutes } from '../../dist/routes/companion-work-read.js';
import { registerProfileUpdateDecisionRoutes } from '../../dist/routes/profile-update-decision-routes.js';
import { registerTasteProposalDecisionRoutes } from '../../dist/routes/taste-proposal-decision-routes.js';

export async function watcherMemoryOriginFixture(t, { ordinary = false, humanOrigin = false } = {}) {
  const app = Fastify();
  const registry = new InvocationRegistry();
  const messages = new MessageStore();
  const profiles = new InMemoryProfileUpdateProposalStore();
  const tastes = new InMemoryTasteProposalStore();
  const directory = mkdtempSync(join(tmpdir(), 'watcher-memory-origin-'));
  const db = new Database(join(directory, 'decision-receipts.sqlite'));
  t.after(async () => {
    await app.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const repository = new FileProfileRepository({ dataDir: directory, relationshipKeyForCat: () => 'maine-coon' });
  const broadcasts = [];
  const socketManager = { emitToUser() {}, broadcastToRoom: (...args) => broadcasts.push(args) };
  const ingress = new ApprovalIngress({ messageStore: messages, socketManager });
  const writes = [];
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute, { ownerUserId: 'alice' });
  const approvalRegistry = new ApprovalProducerRegistry({
    F231: bindLegacyApprovalProducer(new F231ApprovalAdapter(profiles)),
    F221: bindLegacyApprovalProducer(new F221ApprovalAdapter(tastes)),
  });
  await app.register(approvalHubRoutes, { registry: approvalRegistry });
  await app.register(companionDecisionRoutes, { ownerUserId: 'alice', messageStore: messages });
  registerCompanionWorkReadRoutes(app, directory, undefined, messages);
  const receiptOutbox = new ApprovalDecisionReceiptOutbox(db);
  const receiptWarnings = [];
  const receiptService = new ApprovalDecisionReceiptService({
    registry: approvalRegistry,
    messageStore: messages,
    outbox: receiptOutbox,
    logger: { warn: (...args) => receiptWarnings.push(args) },
  });
  installApprovalDecisionReceiptHooks(app, () => receiptService);
  registerProfileUpdateDecisionRoutes(app, {
    store: profiles,
    lock: new SessionMutex(),
    repository,
    socketManager,
    clearL0Cache() {},
    clearL0CacheOwner() {},
  });
  registerTasteProposalDecisionRoutes(app, {
    tasteProposalStore: tastes,
    socketManager,
    messageStore: messages,
    writeVignette: async (proposal) => {
      writes.push(proposal);
      return { slug: 'watcher-test', path: 'watcher-test.md' };
    },
  });
  const source = (overrides = {}) =>
    messages.append({
      from: { kind: 'user', userId: 'alice' },
      userId: 'alice',
      threadId: 'thread',
      content: 'Keep replies understandable',
      mentions: [],
      timestamp: 100,
      ...overrides,
    });
  const human = await source();
  const origin = humanOrigin ? human : await source({ from: { kind: 'agent', catId: 'opus55' }, timestamp: 900 });
  const policy = ordinary ? undefined : watcherPanelToolPolicy();
  const parent = ordinary ? undefined : 'watcher-panel:wpr:source-turn:codex62-sol';
  let auth = await registry.create('alice', 'codex62-sol', 'thread', parent, undefined, policy, origin.id);
  const executionRows = new Map([
    [
      'source-turn',
      {
        invocationId: 'source-turn',
        userId: 'alice',
        threadId: 'thread',
        catId: 'opus55',
        executionKind: 'ordinary',
        status: 'succeeded',
        responseSettlement: { kind: 'message', messageId: origin.id, settledAt: 1000 },
      },
    ],
    [
      auth.invocationId,
      {
        invocationId: auth.invocationId,
        parentInvocationId: parent,
        userId: 'alice',
        threadId: 'thread',
        catId: 'codex62-sol',
        executionKind: 'watcher',
        status: 'running',
        outputFence: 'open',
        causal: { watcherSourceInvocationId: 'source-turn', watcherPanelRoundId: 'wpr:source-turn' },
      },
    ],
  ]);
  registerCallbackAuthHook(app, registry);
  registerCallbackRememberRoutes(app, {
    registry,
    messageStore: messages,
    socketManager,
    turnExecutionStore: { get: async (id) => executionRows.get(id) ?? null },
  });
  registerCallbackProposeProfileUpdateRoutes(app, {
    registry,
    proposalStore: profiles,
    messageStore: messages,
    socketManager,
    repository,
    approvalIngress: ingress,
  });
  await app.register(callbackProposeTasteRoutes, {
    registry,
    tasteProposalStore: tastes,
    messageStore: messages,
    socketManager,
    approvalIngress: ingress,
  });
  await app.ready();
  let sequence = 0;
  const draft = (target, sourceMessageId, id = `request-${++sequence}`) => ({
    clientRequestId: id,
    items: [
      {
        itemId: 'memory',
        target,
        payload: {
          ...(target === 'profile'
            ? {
                afterContent: 'Keep replies understandable',
                rationale: 'An owner correction',
                signalKind: 'cat-declared',
              }
            : {
                scene: 'An owner correction',
                quote: 'Keep replies understandable',
                takeaway: 'Write plainly',
                tags: ['clarity'],
                dimension: 'authentic-expression',
                privacy: 'sensitive',
              }),
          sourceMessageId,
        },
      },
    ],
  });
  const post = (payload, direct = false) =>
    app.inject({
      method: 'POST',
      url: direct
        ? `/api/callbacks/${payload.items[0].target === 'profile' ? 'propose-profile-update' : 'propose-taste'}`
        : '/api/callbacks/remember',
      headers: { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken },
      payload: direct ? payload.items[0].payload : payload,
    });
  const pending = (target) => (target === 'profile' ? profiles.listPending('alice') : tastes.listPending('alice'));
  const laterOrdinary = async () => {
    auth = await registry.create('alice', 'codex62-sol', 'thread', undefined, undefined, undefined, origin.id);
  };
  return {
    app,
    registry,
    messages,
    profiles,
    tastes,
    repository,
    broadcasts,
    source,
    human,
    origin,
    executionRows,
    draft,
    post,
    pending,
    laterOrdinary,
    writes,
    approvalRegistry,
    receiptOutbox,
    receiptService,
    receiptWarnings,
    get auth() {
      return auth;
    },
  };
}
