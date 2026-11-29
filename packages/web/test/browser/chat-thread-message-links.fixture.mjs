import { createHash } from 'node:crypto';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import '../../../api/test/helpers/setup-cat-registry.js';
import { InvocationRegistry } from '../../../api/dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { MessageStore } from '../../../api/dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../../api/dist/domains/cats/services/stores/ports/ThreadStore.js';
import { watcherPanelDeliveryContent } from '../../../api/dist/domains/concierge/watcher/panel/watcher-panel-delivery.js';
import { sessionAuthPlugin, sessionRoute } from '../../../api/dist/infrastructure/session-auth.js';
import { messagesRoutes } from '../../../api/dist/routes/messages.js';
import { threadsRoutes } from '../../../api/dist/routes/threads.js';
import { createCalendarFixture } from './f310-work-calendar.fixture.mjs';

/** Disposable owner/session and real message/history routes. No model, Redis or desktop dispatch. */
export async function createThreadLinkFixture() {
  const original = await createCalendarFixture();
  const app = Fastify();
  const owner = 'default-user';
  const messages = new MessageStore();
  const threads = new ThreadStore();
  const reads = [];
  const attempts = [];
  const socketManager = { emitToUser() {}, broadcastToRoom() {} };
  try {
    const source = threads.create(owner, '依据所在的对话', 'default');
    const other = threads.create(owner, '跨对话的原话', 'default');
    const lobby = threads.ensureThread('default', '受控大厅');
    const start = Date.now() - 200000;
    const append = (thread, content, timestamp) =>
      messages.append({
        userId: owner,
        threadId: thread.id,
        from: { kind: 'agent', catId: 'codex' },
        content,
        timestamp,
      });
    const sameTarget = append(source, '同对话旧原话：精确定位到这一条。', start);
    const crossTarget = append(other, '跨对话旧原话：不能只打开对话底部。', start);
    const lobbyTarget = append(lobby, '大厅旧原话：守望依据也能精确定位。', start);
    for (let i = 1; i <= 80; i++) {
      append(source, `同对话受控阅读样本 ${i}。\n\n${'保留真实历史分页和阅读定位。\n\n'.repeat(2)}`, start + i * 1000);
      append(other, `跨对话受控阅读样本 ${i}。\n\n${'这一条不是目标原话。\n\n'.repeat(2)}`, start + i * 1000);
      append(lobby, `大厅受控阅读样本 ${i}。\n\n${'大厅仍使用原有身份与历史读取。\n\n'.repeat(2)}`, start + i * 1000);
    }
    const sameHref = `/thread/${source.id}?message=${sameTarget.id}`;
    const crossHref = `/thread/${other.id.replace(/^t/, '%74')}?message=${crossTarget.id.replaceAll('-', '%2D')}`;
    const watcherContent = watcherPanelDeliveryContent({
      threadId: lobby.id,
      workerCatId: 'codex61-sol',
      members: [{ status: 'spoke', label: '甲', sentence: '受控大厅依据样例。', citationMessageId: lobbyTarget.id }],
    });
    const watcher = messages.append({
      userId: owner,
      threadId: lobby.id,
      from: { kind: 'system', service: 'watcher-panel' },
      content: watcherContent,
      timestamp: start + 90000,
      source: { connector: 'watcher-panel', label: '守望猫', icon: 'watcher' },
    });
    const link = append(
      source,
      `受控站内依据样例。\n\n[同对话原话](${sameHref}) · [跨对话原话](${crossHref})\n\n[大厅原话](/thread/default?message=${lobbyTarget.id})\n\n[打开对话](/thread/${other.id}) · [新对话入口](/thread/default)`,
      start + 90000,
    );
    const workReference = { contentRef: `work:${'a'.repeat(64)}`, ownerRevision: 1 };
    const widgetHtml = `<!doctype html><html><body><h1>Source navigation</h1>
      <button data-source="same" data-href="${sameHref}">同对话原消息</button>
      <button data-source="cross" data-href="/thread/${other.id}?messageId=${crossTarget.id}">跨对话原消息</button>
      <script>for (const button of document.querySelectorAll('button')) {
        button.addEventListener('click', () => parent.postMessage({type:'cat-cafe:html-widget-navigation',v:1,href:button.dataset.href}, '*'));
      }</script></body></html>`;
    const widgetMessage = messages.append({
      userId: owner,
      threadId: source.id,
      from: { kind: 'agent', catId: 'codex' },
      content: 'HTML 作品出处导航样本',
      timestamp: start + 91000,
      extra: {
        rich: {
          v: 1,
          blocks: [
            { id: 'source-widget', kind: 'html_widget', v: 1, title: '出处导航', html: widgetHtml, height: 180 },
            {
              id: 'source-work',
              kind: 'card',
              v: 1,
              title: '出处导航作品',
              bodyMarkdown: '用于验证作品里的原消息导航。',
              meta: { kind: 'work_reference', reference: workReference, mediaType: 'text/html' },
            },
          ],
        },
      },
    });
    const widgetDigest = `sha256:${createHash('sha256').update(widgetHtml).digest('hex')}`;
    app.addHook('onRequest', async (request, reply) => {
      reply
        .header('Access-Control-Allow-Origin', request.headers.origin ?? '*')
        .header('Access-Control-Allow-Credentials', 'true')
        .header('Access-Control-Allow-Headers', request.headers['access-control-request-headers'] ?? 'content-type')
        .header('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      if (request.method === 'OPTIONS') return reply.send();
    });
    app.addHook('preHandler', async (request, reply) => {
      if (request.method !== 'GET' && request.method !== 'OPTIONS') {
        attempts.push({ method: request.method, path: request.url });
        if (!request.url.startsWith('/api/session') && request.url !== '/api/works/command')
          return reply.code(405).send({ error: 'read_only_fixture' });
      }
    });
    app.addHook('onSend', async (request, reply, payload) => {
      if (request.method === 'GET' && request.url.startsWith('/api/messages?')) {
        const body = JSON.parse(String(payload));
        reads.push({
          url: request.url,
          status: reply.statusCode,
          ids: body.messages?.map((m) => m.id),
          hasMore: body.hasMore,
        });
      }
      return payload;
    });
    await app.register(cookie);
    await app.register(sessionAuthPlugin);
    await app.register(sessionRoute, { ownerUserId: owner });
    await app.register(messagesRoutes, {
      registry: new InvocationRegistry(),
      messageStore: messages,
      threadStore: threads,
      socketManager,
      router: {
        route() {
          throw new Error('No model dispatch in a navigation fixture');
        },
      },
    });
    await app.register(threadsRoutes, { threadStore: threads, messageStore: messages, socketManager });
    // This fixture has no watcher owner; an empty 200 is not a valid watcher state.
    app.get('/api/threads/:threadId/watcher', async (_request, reply) =>
      reply.code(404).send({ error: 'watcher_not_configured' }),
    );
    app.post('/api/works/command', async (request, reply) => {
      const { command } = request.body;
      if (JSON.stringify(command.reference) !== JSON.stringify(workReference)) return reply.code(404).send({});
      if (command.action === 'read-body') return { reference: workReference, mediaType: 'text/html', html: widgetHtml };
      if (command.action === 'read')
        return {
          reference: workReference,
          currentOwnerRevision: 1,
          description: { mediaType: 'text/html', blobDigest: widgetDigest },
          version: { title: '出处导航作品' },
        };
      return reply.code(405).send({ error: 'read_only_fixture' });
    });
    app.all('/*', async (request, reply) => {
      const headers = { ...request.headers };
      delete headers.host;
      delete headers['content-length'];
      const response = await fetch(`http://127.0.0.1:${original.apiPort}${request.url}`, {
        method: request.method,
        headers,
      });
      reply.code(response.status);
      for (const [key, value] of response.headers)
        if (!['transfer-encoding', 'connection', 'content-length', 'content-encoding'].includes(key))
          reply.header(key, value);
      return reply.send(Buffer.from(await response.arrayBuffer()));
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    return {
      apiPort: app.server.address().port,
      source,
      other,
      sameTarget,
      crossTarget,
      link,
      widgetMessage,
      sameHref,
      crossHref,
      lobby,
      lobbyTarget,
      watcher,
      reads,
      attempts,
      async close() {
        await Promise.all([app.close(), original.close()]);
      },
    };
  } catch (error) {
    await Promise.all([app.close(), original.close()]);
    throw error;
  }
}
