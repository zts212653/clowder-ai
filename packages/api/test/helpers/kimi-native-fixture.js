import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { catRegistry } from '@cat-cafe/shared';
import { resolveBinaryRoot } from '../../dist/config/capabilities/capability-orchestrator.js';
import { materializeProviderMcpConfig } from '../../dist/domains/cats/services/agents/providers/provider-mcp-config.js';
import { writeSessionCredentialFile } from '../../dist/domains/cats/services/agents/providers/session-credential-file.js';
import {
  captureDeclaredWorkspaceMcp,
  stageDeclaredWorkspaceMcp,
} from '../../dist/domains/plugin/declared/agent-adapter/agent-workspace-config-lease.js';

const declaration = {
  defaultDirectory: '.kimi-code',
  overrideEnvironment: 'KIMI_CODE_HOME',
  workspaceFile: '.kimi-code/mcp.json',
};

export function captureKimiMcpFixture(input) {
  const callbackEnv = {
    ...input.callbackEnv,
    ...(input.nativeDirectory && { KIMI_CODE_HOME: input.nativeDirectory }),
  };
  return captureDeclaredWorkspaceMcp(
    {
      ...input,
      callbackEnv,
      provider: 'kimi',
      mcpSupport: input.mcpSupport ?? catRegistry.tryGet(callbackEnv.CAT_CAFE_CAT_ID)?.config.mcpSupport,
      mcpServerPath: input.mcpServerPath ?? join(resolveBinaryRoot(), 'packages/mcp-server/dist/index.js'),
    },
    declaration,
  );
}

export function freezeKimiMcpFixture(catId, mcpServerPath) {
  return async ({ workingDirectory, accountEnv, mcpSupport }) => ({
    frozenNativeMcpConfig: await captureKimiMcpFixture({
      workingDirectory,
      callbackEnv: { CAT_CAFE_CAT_ID: catId, ...accountEnv },
      mcpServerPath: mcpServerPath ?? process.env.CAT_CAFE_MCP_SERVER_PATH,
      mcpSupport,
    }),
  });
}

export async function resolveKimiMcpFixture(input) {
  const plan = await captureKimiMcpFixture(input);
  return (await materializeProviderMcpConfig(plan, input)).servers;
}

/** Exercise the same frozen workspace renderer and credential writer as the signed transport. */
export async function prepareKimiMcpFixture(input) {
  const plan = input.frozenNativeMcpConfig ?? (await captureKimiMcpFixture(input));
  const callback = input.callbackEnv ?? {};
  const env = { KIMI_CODE_HOME: plan.workspace.nativeDirectory };
  if (!plan.workspace.enabled) return { env, async dispose() {} };
  let path = callback.CAT_CAFE_CREDENTIAL_FILE;
  const root =
    !path && (callback.CAT_CAFE_CALLBACK_TOKEN || callback.CAT_CAFE_INVOCATION_ID)
      ? await mkdtemp(join(tmpdir(), 'kimi-fixture-mcp-credential-'))
      : undefined;
  const removeCredential = async () => {
    if (root) await rm(root, { recursive: true, force: true });
  };
  try {
    if (root) {
      path = join(root, 'credential.json');
      if (!(await writeSessionCredentialFile(callback, path))) throw new Error('Agent MCP credential is unavailable');
    }
    const { CAT_CAFE_CALLBACK_TOKEN, CAT_CAFE_NATIVE_TURN_CREDENTIAL_FILE, ...source } = callback;
    const callbackEnv = path ? { ...source, CAT_CAFE_CREDENTIAL_FILE: path } : callback;
    const { servers } = await materializeProviderMcpConfig(plan, { callbackEnv, credentialFile: path });
    const release = await stageDeclaredWorkspaceMcp(
      input.workingDirectory,
      declaration.workspaceFile,
      plan.workspace,
      servers,
      new AbortController().signal,
    );
    return {
      env: { ...env, KIMI_CODE_TRUST_WORKSPACE: '1', ...(path && { CAT_CAFE_CREDENTIAL_FILE: path }) },
      async dispose() {
        try {
          await release();
        } finally {
          await removeCredential();
        }
      },
    };
  } catch (error) {
    await removeCredential();
    throw error;
  }
}

export async function kimiNativeFixture(t, { nested = true, capabilities = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'kimi-native-mcp-'));
  const project = join(root, 'project');
  const cwd = nested ? join(project, 'nested') : project;
  const native = join(root, 'native');
  const config = join(root, 'host');
  const binary = join(root, 'binary');
  const dist = join(binary, 'packages/mcp-server/dist');
  for (const dir of [cwd, native, join(config, '.cat-cafe'), dist, join(project, '.git')]) {
    await mkdir(dir, { recursive: true });
  }
  const previous = {
    CAT_CAFE_CONFIG_ROOT: process.env.CAT_CAFE_CONFIG_ROOT,
    CAT_CAFE_RUNTIME_ROOT: process.env.CAT_CAFE_RUNTIME_ROOT,
  };
  process.env.CAT_CAFE_CONFIG_ROOT = config;
  process.env.CAT_CAFE_RUNTIME_ROOT = binary;
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const put = async (file, value) => {
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, JSON.stringify(value));
  };
  const registry = join(config, '.cat-cafe/capabilities.json');
  await put(registry, { version: 2, capabilities });
  await writeFile(join(dist, 'collab.js'), '// native contract tests never spawn this');
  const file = join(cwd, '.kimi-code/mcp.json');
  return {
    root,
    project,
    cwd,
    native,
    config,
    binary,
    dist,
    file,
    put,
    registry,
    lease: () =>
      prepareKimiMcpFixture({
        workingDirectory: cwd,
        mcpServerPath: join(dist, 'index.js'),
        callbackEnv: { CAT_CAFE_CAT_ID: 'kimi', KIMI_CODE_HOME: native },
      }),
    surface: async () => JSON.parse(await readFile(file, 'utf8')).mcpServers,
    loadInput: { cwd, homeDir: native },
  };
}

export function managedCapability(overrides = {}) {
  return {
    id: 'cat-cafe-collab',
    type: 'mcp',
    source: 'cat-cafe',
    globalEnabled: true,
    mcpServer: { command: 'node', args: ['collab.js'] },
    ...overrides,
  };
}
