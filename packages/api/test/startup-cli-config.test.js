import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const { migrateStartupCodexMcpConfig, regenerateStartupCliConfigs, resolveStartupCliConfigContext } = await import(
  '../dist/config/capabilities/startup-cli-config.js'
);
const { readCapabilitiesConfig, resolveServersForCat, withCapabilityLock } = await import(
  '../dist/config/capabilities/capability-orchestrator.js'
);

for (const discoveryVersion of [1, undefined]) {
  it(`upgrades legacy discovery before launch (version ${discoveryVersion ?? 'absent'})`, async (t) => {
    assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1', 'use the isolated test home');
    const root = await mkdtemp(join(tmpdir(), 'mcp-discovery-v1-'));
    const home = join(root, 'home');
    const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
    const previousHome = process.env[homeKey];
    process.env[homeKey] = home;
    t.after(async () => {
      if (previousHome === undefined) delete process.env[homeKey];
      else process.env[homeKey] = previousHome;
      await rm(root, { recursive: true, force: true });
    });
    await mkdir(join(root, '.cat-cafe'));
    await mkdir(join(root, '.codex'));
    await mkdir(join(home, '.codex'), { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages: []\n');
    const registry = join(root, '.cat-cafe', 'capabilities.json');
    await writeFile(
      registry,
      JSON.stringify({
        version: 2,
        discoveryVersion,
        capabilities: [
          {
            id: 'legacy-shared',
            type: 'mcp',
            source: 'external',
            enabled: true,
            discoveredFrom: 'claude',
            mcpServer: { command: 'node', args: ['existing-claude.js'] },
          },
          {
            id: 'legacy-saved',
            type: 'mcp',
            source: 'external',
            enabled: true,
            discoveredFrom: 'codex',
            mcpServer: { command: 'node', args: ['saved-setting.js'], env: { TOKEN: 'saved-token' } },
          },
          {
            id: 'legacy-disabled',
            type: 'mcp',
            source: 'external',
            enabled: false,
            globalEnabled: false,
            discoveredFrom: 'claude',
            mcpServer: { command: 'node', args: ['disabled-claude.js'] },
          },
        ],
      }),
    );
    await writeFile(
      join(home, '.codex', 'config.toml'),
      '[mcp_servers.legacy-shared]\ncommand = "node"\nargs = ["home.js"]\nenabled = false\n',
    );
    await writeFile(
      join(root, '.codex', 'config.toml'),
      '[mcp_servers.legacy-shared]\ncommand = "node"\nargs = ["project.js"]\n' +
        '[mcp_servers.legacy-saved]\ncommand = "node"\nargs = ["old.js"]\nenv = { TOKEN = "old-token" }\n' +
        '[mcp_servers.legacy-disabled]\ncommand = "node"\nargs = ["disabled-codex.js"]\n',
    );

    const env = { CAT_CAFE_CONFIG_ROOT: root };
    await migrateStartupCodexMcpConfig(root, env);
    const config = await readCapabilitiesConfig(root);
    assert.equal(config.discoveryVersion, 2);
    for (const [catId, script] of [
      ['opus', 'existing-claude.js'],
      ['codex', 'project.js'],
    ]) {
      const server = resolveServersForCat(config, catId).find(({ name }) => name === 'legacy-shared');
      assert.equal(server?.enabled, true);
      assert.deepEqual(server.args, [script]);
    }
    const codex = resolveServersForCat(config, 'codex');
    const saved = codex.find(({ name }) => name === 'legacy-saved');
    assert.deepEqual(saved?.args, ['saved-setting.js']);
    assert.equal(saved?.env?.TOKEN, 'saved-token');
    assert.equal(config.capabilities.find(({ id }) => id === 'legacy-disabled')?.globalEnabled, false);
    assert.equal(codex.find(({ name }) => name === 'legacy-disabled')?.enabled, false);

    const migrated = await readFile(registry, 'utf8');
    await migrateStartupCodexMcpConfig(root, env);
    assert.equal(await readFile(registry, 'utf8'), migrated);

    // A reset to an empty registry remains authoritative even with CLI declarations present.
    const empty = JSON.stringify({ version: 2, capabilities: [] });
    await writeFile(registry, empty);
    await migrateStartupCodexMcpConfig(root, env);
    assert.equal(await readFile(registry, 'utf8'), empty);
  });
}

describe('resolveStartupCliConfigContext', () => {
  it('uses the monorepo root when the API process cwd is packages/api', async () => {
    const root = join(tmpdir(), `cat-cafe-startup-config-${Date.now()}`);
    const apiCwd = join(root, 'packages', 'api');
    await mkdir(apiCwd, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');

    try {
      const context = resolveStartupCliConfigContext(apiCwd);

      assert.equal(context.projectRoot, root);
      assert.equal(context.paths.anthropic, undefined, 'claude uses invoke-time --mcp-config');
      assert.equal(context.paths.openai, undefined, 'codex uses invoke-time --config overrides');
      assert.equal(context.paths.google, join(root, '.gemini', 'settings.json'));
      assert.equal(context.paths.kimi, undefined, 'kimi uses invoke-time temp files');
      assert.equal(context.paths.antigravity, join(homedir(), '.gemini', 'antigravity', 'mcp_config.json'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('uses CAT_CAFE_WORKSPACE_ROOT for CLI config targets during runtime-worktree startup', async () => {
    const root = join(tmpdir(), `cat-cafe-startup-config-workspace-${Date.now()}`);
    const runtime = join(tmpdir(), `cat-cafe-startup-config-runtime-${Date.now()}`);
    const apiCwd = join(runtime, 'packages', 'api');
    await mkdir(root, { recursive: true });
    await mkdir(apiCwd, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
    await writeFile(join(runtime, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');

    try {
      const context = resolveStartupCliConfigContext(apiCwd, { CAT_CAFE_WORKSPACE_ROOT: root });

      assert.equal(context.projectRoot, root);
      assert.equal(context.paths.anthropic, undefined, 'claude uses invoke-time --mcp-config');
      assert.equal(context.paths.openai, undefined, 'codex uses invoke-time --config overrides');
      assert.equal(context.paths.google, join(root, '.gemini', 'settings.json'));
      assert.equal(context.paths.kimi, undefined, 'kimi uses invoke-time temp files');
      assert.equal(context.paths.antigravity, join(homedir(), '.gemini', 'antigravity', 'mcp_config.json'));
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(runtime, { recursive: true, force: true });
    }
  });

  it('reconciles runtime MCP binaries without recreating retired Gemini execution config', async () => {
    const root = join(tmpdir(), `cat-cafe-startup-regenerate-workspace-${Date.now()}`);
    const runtime = join(tmpdir(), `cat-cafe-startup-regenerate-runtime-${Date.now()}`);
    const apiCwd = join(runtime, 'packages', 'api');
    await mkdir(join(root, '.cat-cafe'), { recursive: true });
    await mkdir(apiCwd, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
    await writeFile(join(runtime, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
    await writeFile(
      join(root, '.cat-cafe', 'capabilities.json'),
      JSON.stringify({
        version: 1,
        capabilities: [
          {
            id: 'cat-cafe-memory',
            type: 'mcp',
            enabled: true,
            source: 'cat-cafe',
            mcpServer: {
              command: 'node',
              args: ['/old-main/packages/mcp-server/dist/memory.js'],
            },
          },
        ],
      }),
    );

    const originalAwd = process.env.ALLOWED_WORKSPACE_DIRS;
    const originalWorkspace = process.env.CAT_CAFE_WORKSPACE_ROOT;
    const originalRuntime = process.env.CAT_CAFE_RUNTIME_ROOT;
    try {
      delete process.env.ALLOWED_WORKSPACE_DIRS;
      process.env.CAT_CAFE_WORKSPACE_ROOT = root;
      process.env.CAT_CAFE_RUNTIME_ROOT = runtime;

      const result = await regenerateStartupCliConfigs(apiCwd, { ...process.env, CAT_CAFE_DEPLOYMENT_ID: 'runtime' });

      assert.deepEqual(result, { projectRoot: root, generated: true, healed: true });
      const capabilities = JSON.parse(await readFile(join(root, '.cat-cafe', 'capabilities.json'), 'utf-8'));
      assert.equal(
        capabilities.capabilities[0].mcpServer.args[0],
        join(runtime, 'packages', 'mcp-server', 'dist', 'memory.js'),
      );

      await assert.rejects(readFile(join(root, '.gemini', 'settings.json')), { code: 'ENOENT' });
    } finally {
      if (originalAwd === undefined) delete process.env.ALLOWED_WORKSPACE_DIRS;
      else process.env.ALLOWED_WORKSPACE_DIRS = originalAwd;
      if (originalWorkspace === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
      else process.env.CAT_CAFE_WORKSPACE_ROOT = originalWorkspace;
      if (originalRuntime === undefined) delete process.env.CAT_CAFE_RUNTIME_ROOT;
      else process.env.CAT_CAFE_RUNTIME_ROOT = originalRuntime;
      await rm(root, { recursive: true, force: true });
      await rm(runtime, { recursive: true, force: true });
    }
  });

  for (const [deployment, withRuntimeRoot] of [
    ['alpha', true],
    [undefined, true],
    ['runtime', true],
    ['runtime', false],
  ]) {
    const label =
      deployment === 'runtime'
        ? `linked worktree with an inherited runtime identity${withRuntimeRoot ? '' : ' and no runtime root'}`
        : deployment;
    it(`${label ?? 'unlabelled linked worktree'} startup leaves shared workspace and HOME CLI configuration byte-for-byte unchanged`, async () => {
      assert.equal(process.env.CAT_CAFE_TEST_SANDBOX, '1', 'run through scripts/with-test-home.sh');
      const root = join(tmpdir(), `cat-cafe-alpha-startup-workspace-${Date.now()}`);
      const runtime = join(tmpdir(), `cat-cafe-alpha-startup-runtime-${Date.now()}`);
      const apiCwd = join(runtime, 'packages', 'api');
      const workspaceConfig = join(root, '.cat-cafe', 'capabilities.json');
      const geminiConfig = join(root, '.gemini', 'settings.json');
      const agyConfig = join(homedir(), '.gemini', 'antigravity', 'mcp_config.json');
      await mkdir(join(root, '.cat-cafe'), { recursive: true });
      await mkdir(join(root, '.gemini'), { recursive: true });
      await mkdir(join(homedir(), '.gemini', 'antigravity'), { recursive: true });
      await mkdir(apiCwd, { recursive: true });
      await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
      await writeFile(join(runtime, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
      await writeFile(join(runtime, '.git'), 'gitdir: ../workspace/.git/worktrees/preview\n');
      const originalAgy = await readFile(agyConfig).catch((err) => {
        if (err.code === 'ENOENT') return null;
        throw err;
      });
      const capability = {
        id: 'cat-cafe-memory',
        type: 'mcp',
        enabled: true,
        source: 'cat-cafe',
        mcpServer: { command: 'node', args: ['/existing-owner/memory.js'] },
      };
      await writeFile(workspaceConfig, JSON.stringify({ version: 1, capabilities: [capability] }));
      const sentinel = JSON.stringify({ mcpServers: { 'cat-cafe-memory': capability.mcpServer } });
      await writeFile(geminiConfig, sentinel);
      await writeFile(agyConfig, sentinel);
      const paths = [workspaceConfig, geminiConfig, agyConfig];
      const before = await Promise.all(paths.map((path) => readFile(path)));
      try {
        const result = await regenerateStartupCliConfigs(apiCwd, {
          ...(deployment ? { CAT_CAFE_DEPLOYMENT_ID: deployment } : {}),
          CAT_CAFE_WORKSPACE_ROOT: root,
          ...(withRuntimeRoot ? { CAT_CAFE_RUNTIME_ROOT: deployment === 'runtime' ? root : runtime } : {}),
        });
        const after = await Promise.all(paths.map((path) => readFile(path)));
        for (let index = 0; index < paths.length; index++) {
          assert.equal(after[index].equals(before[index]), true, `Alpha overwrote config ${index}`);
        }
        assert.deepEqual(result, { projectRoot: root, generated: false, healed: false });
      } finally {
        if (originalAgy === null) await rm(agyConfig, { force: true });
        else await writeFile(agyConfig, originalAgy);
        await rm(root, { recursive: true, force: true });
        await rm(runtime, { recursive: true, force: true });
      }
    });
  }

  it('waits for the capability lock before healing and generating startup configs', async () => {
    const root = join(tmpdir(), `cat-cafe-startup-lock-${Date.now()}`);
    const runtime = join(tmpdir(), `cat-cafe-startup-lock-runtime-${Date.now()}`);
    const apiCwd = join(runtime, 'packages', 'api');
    await mkdir(join(root, '.cat-cafe'), { recursive: true });
    await mkdir(apiCwd, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
    await writeFile(join(runtime, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
    await writeFile(
      join(root, '.cat-cafe', 'capabilities.json'),
      JSON.stringify({
        version: 1,
        capabilities: [
          {
            id: 'cat-cafe-memory',
            type: 'mcp',
            enabled: true,
            source: 'cat-cafe',
            mcpServer: {
              command: 'node',
              args: ['/old-main/packages/mcp-server/dist/memory.js'],
            },
          },
        ],
      }),
    );

    let releaseLock;
    let enteredLock;
    const enteredPromise = new Promise((resolve) => {
      enteredLock = resolve;
    });
    const releasePromise = new Promise((resolve) => {
      releaseLock = resolve;
    });
    const lockPromise = withCapabilityLock(root, async () => {
      enteredLock();
      await releasePromise;
    });

    const originalWorkspace = process.env.CAT_CAFE_WORKSPACE_ROOT;
    const originalRuntime = process.env.CAT_CAFE_RUNTIME_ROOT;
    try {
      process.env.CAT_CAFE_WORKSPACE_ROOT = root;
      process.env.CAT_CAFE_RUNTIME_ROOT = runtime;
      await enteredPromise;

      let settled = false;
      const startupPromise = regenerateStartupCliConfigs(apiCwd, {
        ...process.env,
        CAT_CAFE_DEPLOYMENT_ID: 'runtime',
      }).then((result) => {
        settled = true;
        return result;
      });

      await sleep(50);
      assert.equal(settled, false, 'startup regeneration must wait for in-flight capability writes');

      releaseLock();
      const result = await startupPromise;
      await lockPromise;
      assert.deepEqual(result, { projectRoot: root, generated: true, healed: true });
    } finally {
      releaseLock?.();
      if (originalWorkspace === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
      else process.env.CAT_CAFE_WORKSPACE_ROOT = originalWorkspace;
      if (originalRuntime === undefined) delete process.env.CAT_CAFE_RUNTIME_ROOT;
      else process.env.CAT_CAFE_RUNTIME_ROOT = originalRuntime;
      await rm(root, { recursive: true, force: true });
      await rm(runtime, { recursive: true, force: true });
    }
  });
});
