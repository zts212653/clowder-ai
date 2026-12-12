import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import './helpers/setup-cat-registry.js';
import { selectFakeCodexHome } from './helpers/fake-codex-home.js';
import { readMemberRequestRevision } from './helpers/member-request-revision.js';

const tempDirs = [];

function createTempProjectRoot() {
  const dir = mkdtempSync(join(tmpdir(), 'cats-plugin-autobind-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, '.cat-cafe'), { recursive: true });
  writeFileSync(join(dir, '.cat-cafe', 'cat-catalog.json'), JSON.stringify({ version: 2, breeds: [] }), 'utf-8');
  selectFakeCodexHome(dir);
  const claudeDir = join(dir, '.claude');
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(
    join(claudeDir, '.claude.json'),
    JSON.stringify({ oauthAccount: { accountUuid: 'test-uuid', emailAddress: 'test@example.com' } }),
    'utf-8',
  );
  return { dir, codexHome: process.env.CODEX_HOME, claudeDir };
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 3B member plugin autobind on switch & create', () => {
  it('PATCH /api/cats/:id rebinds canonical official plugin on client/carrier switch and preserves opt-outs/3rd-party', async (t) => {
    const prevProjectRoot = process.env.PROJECT_ROOT;
    const prevCodexHome = process.env.CODEX_HOME;
    const prevCodexSqliteHome = process.env.CODEX_SQLITE_HOME;
    const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    const { dir: projectRoot, claudeDir } = createTempProjectRoot();
    process.env.PROJECT_ROOT = projectRoot;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    t.after(() => {
      if (prevProjectRoot === undefined) delete process.env.PROJECT_ROOT;
      else process.env.PROJECT_ROOT = prevProjectRoot;
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      if (prevCodexSqliteHome === undefined) delete process.env.CODEX_SQLITE_HOME;
      else process.env.CODEX_SQLITE_HOME = prevCodexSqliteHome;
      if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
    });

    const { default: Fastify } = await import('fastify');
    const { catsRoutes } = await import('../dist/routes/cats.js');
    const app = Fastify();
    t.after(() => app.close());
    let allowKimi = true;
    const available = (ref) =>
      (allowKimi || ref !== 'plugin:official.agent-kimi/kimi') &&
      [
        'plugin:official.agent-kimi/kimi',
        'plugin:official.agent-codex/codex-app-server',
        'plugin:official.agent-claude-code/claude-sdk',
        'plugin:official.agent-claude-code/claude-code',
      ].includes(ref);
    await app.register(catsRoutes, { isAgentProviderRegistered: available });
    const headers = { 'content-type': 'application/json', 'x-cat-cafe-user': 'codex' };

    // 1. Create a Kimi CLI member bound to official.agent-kimi/kimi
    const createRequest = {
      method: 'POST',
      url: '/api/cats',
      headers: {
        ...headers,
        'x-cat-cafe-onboarding-journey': 'autobind',
        'idempotency-key': 'onboarding:autobind:cat:switch-test-cat',
      },
      body: JSON.stringify({
        catId: 'switch-test-cat',
        name: 'Switch Test',
        displayName: 'Switch Test',
        avatar: '/avatars/kimi.png',
        color: { primary: '#112233', secondary: '#eef2f6' },
        clientId: 'kimi',
        carrier: 'cli',
        configurationSource: 'native_tool',
        defaultModel: 'kimi-k2',
        mentionPatterns: ['@switch-test-cat'],
        roleDescription: 'Tester',
        personality: 'Direct',
      }),
    };
    const createRes = await app.inject(createRequest);
    assert.equal(createRes.statusCode, 201, createRes.body);
    assert.equal(createRes.json().cat.agentProvider, 'plugin:official.agent-kimi/kimi');

    allowKimi = false;
    const replay = await app.inject(createRequest);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().idempotent, true);
    assert.equal(replay.json().cat.agentProvider, 'plugin:official.agent-kimi/kimi');
    if (process.platform === 'win32') {
      const unavailable = await app.inject({
        ...createRequest,
        headers: { ...createRequest.headers, 'idempotency-key': 'onboarding:autobind:cat:other-member' },
      });
      assert.equal(unavailable.statusCode, 409, unavailable.body);
    }
    allowKimi = true;

    // 2. Switch clientId/carrier to openai/app_server without specifying agentProvider -> auto-rebinds to codex-app-server
    let rev = await readMemberRequestRevision(app, '/api/cats/switch-test-cat', headers);
    const toCodexAppServer = await app.inject({
      method: 'PATCH',
      url: '/api/cats/switch-test-cat',
      headers,
      body: JSON.stringify({
        expectedRevision: rev,
        clientId: 'openai',
        carrier: 'app_server',
        defaultModel: 'gpt-5.4',
      }),
    });
    assert.equal(toCodexAppServer.statusCode, 200, toCodexAppServer.body);
    assert.equal(toCodexAppServer.json().cat.agentProvider, 'plugin:official.agent-codex/codex-app-server');

    // 3. Switch to anthropic/sdk then to anthropic/cli -> rebinds to official.agent-claude-code/claude-code
    rev = toCodexAppServer.json().cat.configurationRevision;
    const toClaudeSdk = await app.inject({
      method: 'PATCH',
      url: '/api/cats/switch-test-cat',
      headers,
      body: JSON.stringify({
        expectedRevision: rev,
        clientId: 'anthropic',
        carrier: 'sdk',
        defaultModel: 'claude-sonnet-4-5',
        agentProvider: 'plugin:local.agent-claude-code-sdk-candidate/claude-sdk',
      }),
    });
    assert.equal(toClaudeSdk.statusCode, 200, toClaudeSdk.body);
    assert.equal(toClaudeSdk.json().cat.agentProvider, 'plugin:official.agent-claude-code/claude-sdk');

    rev = toClaudeSdk.json().cat.configurationRevision;
    const toClaudeCli = await app.inject({
      method: 'PATCH',
      url: '/api/cats/switch-test-cat',
      headers,
      body: JSON.stringify({
        expectedRevision: rev,
        carrier: 'cli',
      }),
    });
    assert.equal(toClaudeCli.statusCode, 200, toClaudeCli.body);
    assert.equal(toClaudeCli.json().cat.agentProvider, 'plugin:official.agent-claude-code/claude-code');

    // 4. Switch to generic ACP -> clears stale first-party agentProvider to null
    rev = toClaudeCli.json().cat.configurationRevision;
    const toGenericAcp = await app.inject({
      method: 'PATCH',
      url: '/api/cats/switch-test-cat',
      headers,
      body: JSON.stringify({
        expectedRevision: rev,
        clientId: 'acp',
        carrier: 'acp',
        acp: { command: 'custom-agent', startupArgs: [] },
        defaultModel: 'custom-model',
      }),
    });
    assert.equal(toGenericAcp.statusCode, 200, toGenericAcp.body);
    assert.equal(toGenericAcp.json().cat.agentProvider, null);

    // 5. Third-party plugin on ACP is preserved on unrelated updates; explicit null opt-out is preserved
    rev = toGenericAcp.json().cat.configurationRevision;
    const bindThirdParty = await app.inject({
      method: 'PATCH',
      url: '/api/cats/switch-test-cat',
      headers,
      body: JSON.stringify({
        expectedRevision: rev,
        agentProvider: 'plugin:third.party/agent',
      }),
    });
    assert.equal(bindThirdParty.statusCode, 200, bindThirdParty.body);
    assert.equal(bindThirdParty.json().cat.agentProvider, 'plugin:third.party/agent');

    rev = bindThirdParty.json().cat.configurationRevision;
    const explicitOptOut = await app.inject({
      method: 'PATCH',
      url: '/api/cats/switch-test-cat',
      headers,
      body: JSON.stringify({
        expectedRevision: rev,
        clientId: 'kimi',
        carrier: 'cli',
        agentProvider: null,
        defaultModel: 'kimi-k2',
      }),
    });
    assert.equal(explicitOptOut.statusCode, 200, explicitOptOut.body);
    assert.equal(
      explicitOptOut.json().cat.agentProvider,
      process.platform === 'win32' ? 'plugin:official.agent-kimi/kimi' : null,
    );
  });

  it('migrates pre-V2 agentProvider: null on non-ACP members to official plugins and surfaces AGENT_PLUGIN_BINDING_REQUIRED when unbound (#2380)', async (t) => {
    const prevConfigRoot = process.env.CAT_CAFE_CONFIG_ROOT;
    const prevTemplatePath = process.env.CAT_TEMPLATE_PATH;
    const prevCodexHome = process.env.CODEX_HOME;
    const prevCodexSqliteHome = process.env.CODEX_SQLITE_HOME;
    const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    const { dir: projectRoot, claudeDir } = createTempProjectRoot();
    copyFileSync(new URL('../../../cat-template.json', import.meta.url), join(projectRoot, 'cat-template.json'));
    process.env.CAT_CAFE_CONFIG_ROOT = projectRoot;
    process.env.CAT_TEMPLATE_PATH = join(projectRoot, 'cat-template.json');
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    t.after(() => {
      if (prevConfigRoot === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
      else process.env.CAT_CAFE_CONFIG_ROOT = prevConfigRoot;
      if (prevTemplatePath === undefined) delete process.env.CAT_TEMPLATE_PATH;
      else process.env.CAT_TEMPLATE_PATH = prevTemplatePath;
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      if (prevCodexSqliteHome === undefined) delete process.env.CODEX_SQLITE_HOME;
      else process.env.CODEX_SQLITE_HOME = prevCodexSqliteHome;
      if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
    });

    // Simulate a pre-#2267 cat-catalog.json where built-in non-ACP members stored agentProvider: null
    writeFileSync(
      join(projectRoot, '.cat-cafe', 'cat-catalog.json'),
      JSON.stringify(
        {
          version: 1,
          memberInitialization: 'user_selected_v1',
          breeds: [
            {
              id: 'legacy-claude',
              catId: 'legacy-claude',
              name: '布偶猫',
              displayName: '布偶猫',
              nickname: '宪宪',
              avatar: '/avatars/ragdoll.png',
              color: { primary: '#6366f1', secondary: '#eef2ff' },
              mentionPatterns: ['@legacy-claude'],
              roleDescription: 'Developer',
              defaultVariantId: 'legacy-claude-default',
              variants: [
                {
                  id: 'legacy-claude-default',
                  clientId: 'anthropic',
                  carrier: 'cli',
                  configurationSource: 'native_tool',
                  agentProvider: null,
                  defaultModel: 'claude-sonnet-4-5',
                  mcpSupport: true,
                  personality: 'Direct',
                  cli: { command: 'claude', outputFormat: 'stream-json' },
                },
              ],
            },
            {
              id: 'legacy-codex',
              catId: 'legacy-codex',
              name: '缅因猫',
              displayName: '缅因猫',
              nickname: '砚砚',
              avatar: '/avatars/maine-coon.png',
              color: { primary: '#0f172a', secondary: '#f1f5f9' },
              mentionPatterns: ['@legacy-codex'],
              roleDescription: 'Reviewer',
              defaultVariantId: 'legacy-codex-default',
              variants: [
                {
                  id: 'legacy-codex-default',
                  clientId: 'openai',
                  carrier: 'app_server',
                  configurationSource: 'native_tool',
                  agentProvider: null,
                  defaultModel: 'gpt-5.4',
                  mcpSupport: true,
                  personality: 'Direct',
                },
              ],
            },
          ],
        },
        null,
        2,
      ),
      'utf-8',
    );

    const { default: Fastify } = await import('fastify');
    const { catsRoutes } = await import('../dist/routes/cats.js');
    const app = Fastify();
    t.after(() => app.close());
    let registered = new Set([
      'plugin:official.agent-claude-code/claude-code',
      'plugin:official.agent-codex/codex-app-server',
    ]);
    await app.register(catsRoutes, { isAgentProviderRegistered: (ref) => registered.has(ref) });
    const headers = { 'content-type': 'application/json', 'x-cat-cafe-user': 'codex' };

    const listRes = await app.inject({ method: 'GET', url: '/api/cats', headers });
    assert.equal(listRes.statusCode, 200, listRes.body);
    const byId = new Map(listRes.json().cats.map((c) => [c.id, c]));
    assert.equal(byId.get('legacy-claude').agentProvider, 'plugin:official.agent-claude-code/claude-code');
    assert.equal(byId.get('legacy-codex').agentProvider, 'plugin:official.agent-codex/codex-app-server');
    assert.equal(byId.get('legacy-claude').unavailableReason, undefined);

    // When the official plugin is disabled/unregistered, unavailableReason explains AGENT_PLUGIN_BINDING_REQUIRED
    registered = new Set();
    const disabledRes = await app.inject({ method: 'GET', url: '/api/cats', headers });
    assert.equal(disabledRes.statusCode, 200, disabledRes.body);
    const disabledClaude = disabledRes.json().cats.find((c) => c.id === 'legacy-claude');
    assert.equal(disabledClaude.unavailableReason?.code, 'AGENT_PLUGIN_BINDING_REQUIRED');
    assert.match(disabledClaude.unavailableReason?.message ?? '', /Agent 插件/);
  });
});
