import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
        'plugin:local.agent-codex-app-server-candidate/codex-app-server',
        'plugin:local.agent-claude-code-sdk-candidate/claude-sdk',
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
});
