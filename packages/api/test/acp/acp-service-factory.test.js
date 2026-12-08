// @ts-check

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { describe, it } from 'node:test';

const { createAcpServiceForConfig } = await import(
  '../../dist/domains/cats/services/agents/providers/acp/AcpServiceFactory.js'
);

describe('ACP pool capacity defaults', () => {
  for (const { clientId, maximum, expected } of [
    { clientId: 'acp', expected: 20 },
    { clientId: 'pi', expected: 0 },
    { clientId: 'opencode', expected: 20 },
    { clientId: 'google', expected: 3 },
    { clientId: 'acp', maximum: 10, expected: 10 },
    { clientId: 'google', maximum: 8, expected: 8 },
  ]) {
    const scenario =
      expected === 0
        ? 'refuses to allocate a process for retired Pi'
        : `admits ${expected} processes for ${clientId} with ${maximum ?? 'default'} capacity`;
    it(scenario, async () => {
      const projectRoot = mkdtempSync(join(tmpdir(), 'acp-pool-capacity-'));
      const profileId = `${clientId}-pool-capacity`;
      const poolRegistry = new Map();
      const leases = [];
      try {
        const service = await createAcpServiceForConfig({
          projectRoot,
          bootstrapRoot: join(projectRoot, 'bootstrap'),
          profileId,
          effectiveModel: 'gemini-test-model',
          config: {
            id: profileId,
            name: 'Pool capacity',
            displayName: 'Pool capacity',
            clientId,
            defaultModel: 'gemini-test-model',
            color: { primary: '#111827', secondary: '#eeeeee' },
            avatar: '/avatars/default.png',
            mentionPatterns: [`@${profileId}`],
            roleDescription: 'Isolated pool capacity test',
            mcpSupport: false,
          },
          acpConfig: {
            command: 'mock-acp',
            startupArgs: ['--acp'],
            ...(maximum === undefined ? {} : { pool: { maxLiveProcesses: maximum } }),
          },
          poolRegistry,
          log: { info() {}, warn() {} },
        });
        if (expected === 0) {
          assert.equal(service, null);
          assert.equal(poolRegistry.size, 0);
          return;
        }
        assert.ok(service);
        const pool = poolRegistry.get(profileId);
        pool.clientFactory = () => ({
          isAlive: true,
          isCwdIntact: true,
          async initialize() {},
          async close() {},
        });
        const key = { projectPath: projectRoot, providerProfile: profileId };
        await Promise.all(
          Array.from({ length: expected }, async () => {
            leases.push(await pool.acquire(key));
          }),
        );
        assert.equal(pool.getMetrics().liveProcessCount, expected);
        await assert.rejects(pool.acquire(key), /Pool at capacity/);
      } finally {
        await Promise.all(leases.map((lease) => lease.release()));
        await Promise.all([...poolRegistry.values()].map((pool) => pool.closeAll()));
        rmSync(projectRoot, { recursive: true, force: true });
      }
    });
  }
});

describe('AcpServiceFactory', () => {
  it('uses one effective model for ACP bootstrap, context policy, and the concrete service binding', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'acp-effective-model-'));
    const profileId = 'acp-effective-model';
    const envKey = 'CAT_ACP_EFFECTIVE_MODEL_MODEL';
    const previousModel = process.env[envKey];
    const poolRegistry = new Map();

    try {
      process.env[envKey] = 'claude-opus-4-6';
      const service = await createAcpServiceForConfig({
        projectRoot,
        bootstrapRoot: join(projectRoot, 'bootstrap'),
        profileId,
        effectiveModel: process.env[envKey],
        config: {
          id: profileId,
          name: 'ACP Effective Model',
          displayName: 'ACP Effective Model',
          color: { primary: '#111827', secondary: '#e5e7eb' },
          avatar: '/avatars/default.png',
          mentionPatterns: [`@${profileId}`],
          roleDescription: 'ACP effective model test member',
          clientId: 'opencode',
          provider: undefined,
          defaultModel: 'anthropic/claude-haiku-4-5',
          mcpSupport: false,
        },
        acpConfig: { command: 'mock-acp', startupArgs: ['--model', '$' + '{model}', '--acp'] },
        poolRegistry,
        log: { info() {}, warn() {} },
      });

      assert.ok(service);
      assert.equal(service.sessionModel, 'anthropic/claude-opus-4-6');
      assert.deepEqual(service.contextBinding(), {
        model: 'anthropic/claude-opus-4-6',
        windowTokens: 1_000_000,
        source: 'service_spawn',
      });
      assert.deepEqual(poolRegistry.get(profileId).clientFactory().config.args, [
        '--model',
        'anthropic/claude-opus-4-6',
        '--acp',
      ]);
    } finally {
      if (previousModel === undefined) delete process.env[envKey];
      else process.env[envKey] = previousModel;
      await Promise.all([...poolRegistry.values()].map((pool) => pool.closeAll?.()));
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  for (const [clientId, provider, defaultModel] of [
    ['opencode', 'zhipu', 'zhipu/glm-5.2'],
    ['google', 'google', 'gemini-test-model'],
    ['kimi', 'kimi', 'kimi-test-model'],
  ]) {
    it(`rebuilds the ${clientId} ACP pool when the derived member context policy changes`, async () => {
      const projectRoot = mkdtempSync(join(tmpdir(), `acp-context-policy-${clientId}-`));
      const profileId = `${clientId}-context-policy`;
      const poolRegistry = new Map();
      const makeConfig = (contextWindow) => ({
        id: profileId,
        name: `${clientId} ACP`,
        displayName: `${clientId} ACP`,
        color: { primary: '#111827', secondary: '#e5e7eb' },
        avatar: '/avatars/default.png',
        mentionPatterns: [`@${profileId}`],
        roleDescription: 'ACP context policy test member',
        clientId,
        provider,
        defaultModel,
        contextWindow,
        mcpSupport: false,
      });
      const baseInput = {
        projectRoot,
        bootstrapRoot: join(projectRoot, 'bootstrap'),
        profileId,
        effectiveModel: defaultModel,
        acpConfig: { command: 'mock-acp', startupArgs: ['--acp'] },
        poolRegistry,
        log: { info() {}, warn() {} },
      };

      let closeFirstPool;
      try {
        assert.ok(await createAcpServiceForConfig({ ...baseInput, config: makeConfig(200_000) }));
        const firstPool = poolRegistry.get(profileId);
        assert.ok(firstPool);
        closeFirstPool = firstPool.closeAll.bind(firstPool);
        let retireCalls = 0;
        let forcedCloseCalls = 0;
        firstPool.retireWhenIdle = () => {
          retireCalls++;
        };
        firstPool.closeAll = async () => {
          forcedCloseCalls++;
        };
        if (clientId === 'kimi') {
          const client = firstPool.clientFactory();
          assert.equal(client.config.env.KIMI_MODEL_MAX_CONTEXT_SIZE, '200000');
        }
        assert.ok(await createAcpServiceForConfig({ ...baseInput, config: makeConfig(128_000) }));
        const secondPool = poolRegistry.get(profileId);
        assert.ok(secondPool);
        assert.notEqual(secondPool, firstPool, 'policy change must replace the old process pool');
        assert.equal(retireCalls, 1, 'the old generation must drain instead of being synchronously closed');
        assert.equal(forcedCloseCalls, 0, 'config refresh must not force-close active leases');
      } finally {
        await closeFirstPool?.();
        await Promise.all([...poolRegistry.values()].map((pool) => pool.closeAll?.()));
        rmSync(projectRoot, { recursive: true, force: true });
      }
    });
  }

  it('cold clients use the isolated root, resolve relative launch paths and recreate a lost cwd', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'acp-cold-bootstrap-'));
    const bootstrapRoot = join(projectRoot, 'bootstrap');
    const poolRegistry = new Map();
    const id = 'cold-bootstrap-acp';
    writeFileSync(join(projectRoot, 'agent.js'), '// fixture');
    writeFileSync(join(projectRoot, 'agent.json'), '{}');
    try {
      const service = await createAcpServiceForConfig({
        projectRoot,
        bootstrapRoot,
        profileId: id,
        effectiveModel: 'test-model',
        config: {
          id,
          name: id,
          displayName: id,
          color: { primary: '#111111', secondary: '#eeeeee' },
          avatar: '/fixture.png',
          mentionPatterns: ['@cold-bootstrap-acp'],
          roleDescription: 'fixture',
          clientId: 'acp',
          defaultModel: 'test-model',
          mcpSupport: false,
        },
        acpConfig: { command: './agent.js', startupArgs: ['--config=./agent.json'] },
        poolRegistry,
        log: { info() {}, warn() {} },
      });
      assert.ok(service);
      const pool = poolRegistry.get(id);
      const first = pool.clientFactory().config;
      const rel = relative(bootstrapRoot, first.cwd);
      assert.ok(rel && !rel.startsWith('..') && !isAbsolute(rel));
      assert.equal(first.command, join(projectRoot, 'agent.js'));
      assert.deepEqual(first.args, [`--config=${join(projectRoot, 'agent.json')}`]);
      rmSync(first.cwd, { recursive: true }); // test-owned path only; no process was started
      const reopened = pool.clientFactory().config;
      assert.equal(reopened.cwd, first.cwd);
      assert.ok(existsSync(reopened.cwd), 'cold start must recreate a lost cwd before spawn');
    } finally {
      await Promise.all([...poolRegistry.values()].map((pool) => pool.closeAll?.()));
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('uses the active project root when building ACP services', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'acp-service-active-root-'));
    const poolRegistry = new Map();

    try {
      const service = await createAcpServiceForConfig({
        projectRoot,
        bootstrapRoot: join(projectRoot, 'bootstrap'),
        profileId: 'active-root-acp',
        effectiveModel: 'test-model',
        config: {
          id: 'active-root-acp',
          name: 'Active Root ACP',
          displayName: 'Active Root ACP',
          color: { primary: '#111827', secondary: '#e5e7eb' },
          avatar: '/avatars/default.png',
          mentionPatterns: ['@active-root-acp'],
          roleDescription: 'ACP test member',
          clientId: 'acp',
          defaultModel: 'test-model',
          mcpSupport: false,
        },
        acpConfig: { command: 'mock-acp', startupArgs: ['--config=./agent.json'] },
        poolRegistry,
        log: { info() {}, warn() {} },
      });

      assert.ok(service, 'ACP service should be created for valid generic ACP config');
      assert.equal(service.projectRoot, projectRoot, 'service must retain the active runtime project root');
      assert.equal(service.poolKey.projectPath, projectRoot, 'pool key must be scoped to the active project root');
    } finally {
      await Promise.all([...poolRegistry.values()].map((pool) => pool.closeAll?.()));
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('skips registration and closes existing pools when bound accountRef is missing', async () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'acp-service-missing-account-'));
    let closed = 0;
    const poolRegistry = new Map([
      [
        'missing-account-acp',
        {
          async closeAll() {
            closed++;
          },
        },
      ],
    ]);

    try {
      const service = await createAcpServiceForConfig({
        projectRoot,
        bootstrapRoot: join(projectRoot, 'bootstrap'),
        profileId: 'missing-account-acp',
        effectiveModel: 'gpt-test',
        config: {
          id: 'missing-account-acp',
          name: 'Missing Account ACP',
          displayName: 'Missing Account ACP',
          color: { primary: '#111827', secondary: '#e5e7eb' },
          avatar: '/avatars/default.png',
          mentionPatterns: ['@missing-account-acp'],
          roleDescription: 'ACP test member',
          clientId: 'openai',
          provider: 'openai',
          accountRef: 'missing-acp-account',
          defaultModel: 'gpt-test',
          mcpSupport: false,
        },
        acpConfig: { command: 'mock-acp', startupArgs: ['--acp'] },
        poolRegistry,
        log: { info() {}, warn() {} },
      });

      assert.equal(service, null, 'missing bound account must skip ACP service registration');
      assert.equal(closed, 1, 'stale pool for missing account binding should be closed');
      assert.equal(poolRegistry.has('missing-account-acp'), false, 'stale pool should be removed from registry');
    } finally {
      await Promise.all([...poolRegistry.values()].map((pool) => pool.closeAll?.()));
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
