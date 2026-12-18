import { createHash } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcpAgentService } from '../../packages/api/dist/domains/cats/services/agents/providers/acp/AcpAgentService.js';
import { AcpClient } from '../../packages/api/dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { requestMcodeCompaction } from '../../packages/api/dist/domains/cats/services/agents/providers/acp/mcode-native-compaction.js';
import { AgentRegistry } from '../../packages/api/dist/domains/cats/services/agents/registry/AgentRegistry.js';
import { ContextEpochOwner } from '../../packages/api/dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { InMemoryContextEpochStore } from '../../packages/api/dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { SessionChainStore } from '../../packages/api/dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { nativeSessionControlRoutes } from '../../packages/api/dist/routes/native-session-control-routes.js';
import Fastify from '../../packages/api/node_modules/fastify/fastify.js';

// Explicit live acceptance uses isolated native data and existing subscription credentials.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mcode-compact-acceptance-')));
chmodSync(root, 0o700);
const data = join(root, 'data');
const cwd = join(root, 'workspace');
mkdirSync(data, { mode: 0o700 });
mkdirSync(cwd);
cpSync(join(homedir(), '.minimax/config.yaml'), join(data, 'config.yaml'));
chmodSync(join(data, 'config.yaml'), 0o600);
cpSync(join(homedir(), '.minimax/auth'), join(data, 'auth'), { recursive: true, filter: (p) => !p.endsWith('.lock') });
// Native file storage keys its copied credential by the auth directory's hash.
// Re-index only this private test copy; the user's profile is read-only.
const authPath = join(data, 'auth/prod/cn/mcode-public/auth.json');
const authCopy = JSON.parse(readFileSync(authPath, 'utf8'));
const account = createHash('sha256')
  .update(`${join(data, 'auth')}\0mcode-public`)
  .digest('base64url');
authCopy.records = Object.fromEntries(
  Object.entries(authCopy.records).map(([key, value]) => [`${key.split('\0')[0]}\0${account}`, value]),
);
writeFileSync(authPath, JSON.stringify(authCopy), { mode: 0o600 });
const client = new AcpClient({
  command: process.execPath,
  args: ['/opt/homebrew/lib/node_modules/@minimax-ai/code/cli.js', 'acp'],
  cwd,
  env: { MINIMAX_DATA_DIR: data, PATH: `/opt/homebrew/opt/node@24/bin:${process.env.PATH}`, LOG_LEVEL: 'error' },
});
const reports = [];
async function text(id, prompt) {
  const stream = client.promptStream(id, prompt, { timeoutMs: 120000 });
  let out = '',
    next = await stream.next();
  while (!next.done) {
    const e = next.value.update,
      c = e.content;
    if (e.sessionUpdate === 'agent_message_chunk' && c && !Array.isArray(c) && c.type === 'text') out += c.text;
    next = await stream.next();
  }
  if (next.value !== 'end_turn') throw Error(`unexpected stop ${next.value}`);
  return out;
}
try {
  const initialized = await client.initialize();
  console.log(JSON.stringify({ root, version: initialized.agentInfo, stage: 'initialized' }));
  console.log(JSON.stringify({ authMethods: initialized.authMethods?.map((m) => m.id) }));
  const auth = initialized.authMethods?.find((m) => m.id.includes('cn') && !m.id.includes('api'));
  if (auth) await client.authenticate(auth.id);
  const models = process.argv.slice(2);
  for (const model of models.length ? models : ['minimax/MiniMax-M3#none-thinking']) {
    const session = await client.newSession(cwd, []);
    const id = session.sessionId;
    const option = session.configOptions?.find((o) => o.category === 'model' || o.id === 'model');
    if (!option) throw Error('native model selector missing');
    await client.setSessionConfigOption(id, option.id, model);
    const nothing = await requestMcodeCompaction({
      client,
      sessionId: id,
      workingDirectory: cwd,
      invocationId: `empty-${model}`,
      timeoutMs: 120000,
    });
    const app = Fastify();
    const sessions = new SessionChainStore();
    const record = sessions.create({
      catId: 'mcode-acceptance',
      threadId: 'acceptance',
      userId: 'acceptance-user',
      cliSessionId: id,
      workingDirectory: cwd,
      compressionCount: 0,
    });
    const registry = new AgentRegistry();
    registry.register(
      'mcode-acceptance',
      new AcpAgentService({
        catId: 'mcode-acceptance',
        projectRoot: cwd,
        poolKey: {},
        nativeCompaction: 'minimax_code',
        pool: {
          async acquire() {
            return { client, release() {} };
          },
        },
      }),
    );
    const epoch = new ContextEpochOwner(new InMemoryContextEpochStore());
    await epoch.resolve({
      userId: 'acceptance-user',
      catId: 'mcode-acceptance',
      threadId: 'acceptance',
      disposition: { state: 'fresh', reason: 'no_prior_session', evidenceRef: 'acceptance', runtimeSessionId: id },
    });
    await app.register(nativeSessionControlRoutes, {
      enabled: true,
      agentRegistry: registry,
      contextEpochOwner: epoch,
      sessionChainStore: sessions,
      threadStore: {
        async get() {
          return { id: 'acceptance', createdBy: 'acceptance-user' };
        },
      },
      deliveryCursorStore: {
        async getCursor() {
          return 'cursor-before';
        },
        async getSeenCursor() {
          return 'seen-before';
        },
      },
    });
    const nonce = `MCodeMemory-${Math.random().toString(16).slice(2, 10)}`;
    await text(id, `Do not use tools. Remember this exact code: ${nonce}. Reply only saved.`);
    for (let n = 0; n < 3; n++)
      await text(
        id,
        `Do not use tools. Keep the code from the previous message. Reply only ok. Reference material ${n}: ${'Harmless synthetic filler for native context compaction. '.repeat(40)}`,
      );
    const response = await app.inject({
      method: 'POST',
      url: '/api/threads/acceptance/sessions/mcode-acceptance/compact-native',
      headers: { 'x-cat-cafe-user': 'acceptance-user' },
      payload: { sessionId: id },
    });
    const compact = response.json();
    if (response.statusCode !== 200 || compact.outcome !== 'observed')
      throw Error(`native API control failed: ${JSON.stringify(compact)}`);
    if (sessions.get(record.id).compressionCount !== 1) throw Error('native compaction journal missing');
    if (compact.contextUsageStatus !== 'unavailable' && !sessions.get(record.id).contextHealth?.windowTokens)
      throw Error('neither native usage nor an explicit unavailable result was reported');
    await app.close();
    const after = await text(id, 'Do not use tools. What exact code did I ask you to remember? Reply only that code.');
    if (!after.includes(nonce)) throw Error('same-session memory continuation failed');
    const report = {
      model,
      sessionId: id,
      emptyOutcome: nothing,
      compactOutcome: compact,
      continuedSameSession: true,
      nonceRetained: true,
    };
    reports.push(report);
    console.log(JSON.stringify(report));
  }
} finally {
  await client.close();
  writeFileSync(join(root, 'result.json'), JSON.stringify(reports, null, 2), { mode: 0o600 });
  console.log(JSON.stringify({ result: join(root, 'result.json') }));
}
