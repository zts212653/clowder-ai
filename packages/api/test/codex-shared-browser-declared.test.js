import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { withInvocationPluginMcpView } from '../dist/config/capabilities/invocation-plugin-mcp-view.js';
import { SHARED_BROWSER_HTTP_PATH } from '../dist/domains/browser/shared-browser-descriptor.js';
import {
  codexDeclaredServerNames,
  codexNativeMcpThreadConfig,
} from '../dist/domains/cats/services/agents/providers/codex-config-overrides.js';
import { captureCodexMcpInput } from '../dist/domains/cats/services/agents/providers/codex-mcp-input.js';
import { buildCodexMcpLaunch } from '../dist/domains/cats/services/agents/providers/codex-mcp-launch.js';
import './helpers/setup-cat-registry.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'codex-shared-browser-'));
  for (const name of ['.cat-cafe', 'credentials', 'data', 'tmp', 'program-data']) mkdirSync(join(root, name));
  const env = {
    CAT_CAFE_CONFIG_ROOT: root,
    CAT_CAFE_GLOBAL_CONFIG_ROOT: root,
    CAT_CAFE_WORKSPACE_ROOT: root,
    CAT_CAFE_RUNTIME_ROOT: resolve('../..'),
    CAT_CAFE_DATA_DIR: join(root, 'data'),
    CAT_CAFE_MCP_CREDS_DIR: join(root, 'credentials'),
    ProgramData: join(root, 'program-data'),
    TMPDIR: join(root, 'tmp'),
  };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(
    join(root, '.cat-cafe/capabilities.json'),
    JSON.stringify({
      version: 2,
      capabilities: [
        {
          id: 'playwright',
          type: 'mcp',
          source: 'external',
          enabled: true,
          globalEnabled: true,
          mcpServer: { command: '', args: [], resolver: 'shared-browser' },
        },
      ],
    }),
  );
  const credentialFile = join(root, 'credentials/turn.json');
  writeFileSync(credentialFile, JSON.stringify({ invocationId: 'browser-invocation', callbackToken: 'cb' }), {
    mode: 0o600,
  });
  return {
    root,
    callback: {
      CAT_CAFE_CAT_ID: 'codex',
      CAT_CAFE_INVOCATION_ID: 'browser-invocation',
      CAT_CAFE_THREAD_ID: 'host-thread',
      CAT_CAFE_CALLBACK_TOKEN: 'cb',
      CAT_CAFE_CREDENTIAL_FILE: credentialFile,
      CAT_CAFE_MCP_TRANSPORT: 'shared',
      CAT_CAFE_API_URL: 'http://127.0.0.1:5712',
      CAT_CAFE_DATA_DIR: join(root, 'data'),
    },
  };
}

test('Codex shared-browser nomination declares the active HTTP alias and disables the original stdio table', async (t) => {
  const { root, callback } = fixture(t);
  const { launch, config } = await withInvocationPluginMcpView(
    async () => {
      const frozen = await captureCodexMcpInput('codex', root);
      assert.ok(frozen.available);
      const launch = await buildCodexMcpLaunch(callback, root, frozen);
      return { launch, config: await codexNativeMcpThreadConfig(launch.args, callback, launch.privateServers) };
    },
    { localCapabilityRoot: root, entries: [] },
    { kind: 'member', projectRoot: root, memberCatId: 'codex' },
  );
  assert.ok(launch.declaredServerNames.includes('playwright'));
  const servers = config.mcp_servers;
  assert.equal(servers.playwright.enabled, false);
  assert.equal(servers.playwright.url, undefined);
  assert.equal(new URL(servers.playwright_shared.url).pathname, SHARED_BROWSER_HTTP_PATH);

  const names = codexDeclaredServerNames(launch.declaredServerNames, config);
  assert.ok(names.includes('playwright_shared'));
  assert.ok(!names.includes('playwright'));
});
