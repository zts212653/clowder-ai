import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { freezeL0Input, L0_COMPILER_VERSION } from '@cat-cafe/shared/l0-input';
import { compileL0ViaSubprocess } from '../dist/domains/cats/services/agents/providers/l0-compiler.js';
import { AgentSessionBridgeService } from '../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { agyAcpMemberPreparation } from '../dist/domains/cats/services/agents/session-contract/agy-acp-role-instructions.js';
import { buildStaticIdentity } from '../dist/domains/cats/services/context/SystemPromptBuilder.js';
import { openSavedAgySession } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-agy-acp-grant.js';

const digest = (body) => createHash('sha256').update(body).digest('hex');

test('saved AGY ACP uses the admitted owner L0 through the session bridge and resumes the original ID', async (t) => {
  const catId = 'agy-frozen-role-fixture';
  const model = 'agy-fixture-model';
  const original = 'agy-original-fixture';
  const base = Object.values(catRegistry.getAllConfigs())[0];
  catRegistry.register(catId, { ...base, id: catId, clientId: 'google', carrier: 'acp', displayName: 'Synthetic AGY' });
  t.after(() => catRegistry.reset());
  const root = await mkdtemp(join(tmpdir(), 'agy-role-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const work = await mkdir(join(root, 'work')).then(() => realpath(join(root, 'work')));
  const home = await mkdir(join(root, 'profile')).then(() => realpath(join(root, 'profile')));
  const profile = { enabled: true, carrier: 'acp', model, autoApprove: false, trustedWorkspaces: [work] };
  const config = { profile, profileHome: home };
  const frozenL0Input = freezeL0Input({
    schemaVersion: 1,
    compilerVersion: L0_COMPILER_VERSION,
    catId,
    projection: 'owner',
    template: 'Synthetic admitted L0 {{ROLE}}\n',
    sections: {},
    variables: { ROLE: 'Saved ACP member' },
  });
  const systemPrompt = buildStaticIdentity(catId);
  const owner = 'agy-owner-fixture';
  const canonical = await compileL0ViaSubprocess({ catId, userId: owner, frozenInput: frozenL0Input });
  assert.ok(systemPrompt);
  assert.notEqual(digest(systemPrompt), digest(canonical));
  t.diagnostic(
    JSON.stringify({
      routed: { source: 'route static identity', bytes: Buffer.byteLength(systemPrompt), digest: digest(systemPrompt) },
      frozen: { source: 'admitted owner L0', bytes: Buffer.byteLength(canonical), digest: digest(canonical) },
    }),
  );
  const options = {
    invocationId: 'agy-turn-fixture',
    workingDirectory: work,
    systemPrompt,
    frozenL0Input,
    callbackEnv: { CAT_CAFE_USER_ID: owner },
    registeredAcpLaunch: { agyProfile: profile },
    nativeSessionBinding: {
      v: 1,
      carrier: 'agy_acp',
      cliSessionId: original,
      l0Hash: digest('older owner L0'),
      workspaceRoot: work,
      profileHome: home,
      model,
      agentName: `cat-cafe-${catId}`,
      permissionMode: 'request-review',
    },
  };
  const calls = [];
  const client = {
    agentCapabilities: {
      _meta: { antigravity: { systemPrompt: { append: true } } },
      sessionCapabilities: { resume: {} },
    },
    async resumeSession(id, cwd, mcp, meta) {
      calls.push({ id, cwd, mcp, roleDigest: digest(meta.antigravity.systemPrompt.append) });
      return { sessionId: id, models: { currentModelId: model } };
    },
  };
  const facts = { catId, model, cwd: work, config };
  const preparation = agyAcpMemberPreparation(catId);
  const bridge = new AgentSessionBridgeService({
    catId,
    passHostOptions: true,
    requireExactResume: true,
    resolveHostSession: () => ({ sessionId: 'host-fixture', resumeNativeSessionId: original }),
    ...preparation,
    provider: {
      capabilities: () => ({ input: 'unsupported', continuityEvidence: 'none' }),
      async openSession({ instructions, resume, hostOptions }) {
        assert.equal(resume.onUnavailable, 'fail');
        const binding = await openSavedAgySession(
          client,
          { ...facts, instructions },
          resume.nativeSessionId,
          hostOptions,
        );
        return { ok: true, binding: { state: 'bound', nativeSessionId: binding.cliSessionId } };
      },
      async startTurn(sessionId, { invocation }) {
        const turn = { invocationId: invocation.invocationId };
        return {
          ok: true,
          turn,
          events: (async function* () {
            yield { type: 'output', text: 'Synthetic continuation', turn, scope: 'turn', sessionId };
            yield { type: 'done', outcome: 'completed', turn, scope: 'turn', sessionId };
          })(),
        };
      },
      async release() {
        return { ok: true };
      },
    },
  });
  t.after(() => bridge.releaseAll('fixture-end'));
  const events = await Array.fromAsync(bridge.invoke('continue', options));
  assert.deepEqual(
    events.filter(({ type }) => type === 'error').map(({ error }) => error),
    [],
  );
  assert.equal(events.find(({ type }) => type === 'done')?.providerOutcome, 'completed');
  assert.equal(events.find(({ type }) => type === 'text')?.metadata.sessionId, original);
  assert.deepEqual(calls, [{ id: original, cwd: work, mcp: [], roleDigest: digest(canonical) }]);
  await assert.rejects(
    openSavedAgySession(client, { ...facts, instructions: systemPrompt }, original, options),
    /AGY ACP role changed before session open/,
  );
  assert.equal(calls.length, 1);
  assert.equal(digest(await preparation.resolveInstructions({ systemPrompt })), digest(systemPrompt));
  await assert.rejects(
    preparation.resolveInstructions({ ...options, frozenL0Input: undefined }),
    /Frozen L0 input is required/,
  );
});
