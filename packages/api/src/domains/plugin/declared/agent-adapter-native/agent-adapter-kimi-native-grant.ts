import { open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CatId } from '@cat-cafe/shared';
import { resolveCliCommand } from '../../../../utils/cli-resolve.js';
import { resolveKimiRuntimePaths } from '../../../../utils/kimi-cli-runtime.js';
import { parseKimiModelMetadata } from '../../../../utils/kimi-model-metadata.js';
import { pathsEqual } from '../../../../utils/project-path.js';
import { captureKimiMcpConfig } from '../../../cats/services/agents/providers/kimi-mcp-config.js';
import { assertKimiMemberAccount } from '../../../cats/services/agents/providers/kimi-scoped-native.js';
import { compileL0ViaSubprocess } from '../../../cats/services/agents/providers/l0-compiler.js';
import type { AgentService, AgentServiceOptions } from '../../../cats/services/types.js';

const isKimiNativeL0ChannelAvailable = () => resolveCliCommand('kimi') !== null;

/** A verified catalog action can read only the native tool's model metadata, once. */
export function grantKimiCatalog(activation: AbortSignal) {
  let started = false;
  return {
    async readCatalog(requested: AbortSignal) {
      const signal = AbortSignal.any([activation, requested]);
      signal.throwIfAborted();
      if (started) throw new Error('catalog_request_not_approved');
      started = true;
      const home = await realpath(resolveKimiRuntimePaths({}).shareDir).catch(() => undefined);
      const path = home && join(home, 'config.toml');
      const physical = path && (await realpath(path).catch(() => undefined));
      signal.throwIfAborted();
      if (!path || !physical || !pathsEqual(path, physical)) return { models: [] };
      const file = await open(physical, 'r');
      try {
        const info = await file.stat();
        const maxCatalogBytes = 256 * 1024;
        if (!info.isFile() || info.size > maxCatalogBytes) return { models: [] };
        const buffer = Buffer.alloc(info.size + 1);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        signal.throwIfAborted();
        if (bytesRead !== info.size) return { models: [] };
        const metadata = parseKimiModelMetadata(buffer.toString('utf8', 0, bytesRead));
        return {
          defaultModel: metadata?.defaultModel,
          thinkingEnabled: metadata?.thinkingEnabled,
          models: (metadata?.models ?? []).map(({ alias, defaultEffort, efforts }) => ({
            alias,
            defaultEffort,
            efforts,
          })),
        };
      } finally {
        await file.close();
      }
    },
  };
}

export function kimiNativeMemberPreparation(catId: CatId) {
  const nativePreparation = {
    injectsL0Natively: isKimiNativeL0ChannelAvailable,
    supportsToolExecutionPolicy: (policy) =>
      policy.mode === 'plugin_native' && Boolean(policy.memberSession) && isKimiNativeL0ChannelAvailable(),
    assertScopedMemberAccount: assertKimiMemberAccount,
    async captureInvocationOptions(input) {
      return {
        frozenKimiMcpConfig: await captureKimiMcpConfig({
          callbackEnv: { CAT_CAFE_CAT_ID: catId, ...input.accountEnv },
          workingDirectory: input.workingDirectory,
          mcpServerPath: process.env.CAT_CAFE_MCP_SERVER_PATH,
          mcpSupport: input.mcpSupport,
        }),
      };
    },
    freshnessCarrierCapability: () => ({
      provider: 'kimi',
      carrier: 'kimi_stream_json',
      deliverySemantics: 'unsupported',
      activeInvocationGuidance: 'unsupported',
    }),
  } satisfies Pick<
    AgentService,
    | 'injectsL0Natively'
    | 'captureInvocationOptions'
    | 'freshnessCarrierCapability'
    | 'supportsToolExecutionPolicy'
    | 'assertScopedMemberAccount'
  >;
  return {
    nativePreparation,
    resolveInstructions: (options: AgentServiceOptions) =>
      compileL0ViaSubprocess({
        catId,
        frozenInput: options.frozenL0Input,
        requireFrozenInput: true,
        userId: options.callbackEnv?.CAT_CAFE_USER_ID,
        ...(options.pluginNativeLaunch
          ? { projection: 'scoped-member' as const, runtimeModel: options.accountEnv?.KIMI_MODEL_NAME }
          : {}),
      }),
  };
}

/** Kimi 2.6.3 needs deferred discovery to deliver the read tool schema on a fresh session. */
export function kimiWorkspaceMcpConfig(
  workspace: string,
  serverPath = fileURLToPath(new URL('./codex/codex-workspace-read-server.js', import.meta.url)),
): string {
  return JSON.stringify({
    mcpServers: {
      'clowder-workspace': {
        deferred: true,
        command: process.execPath,
        args: [serverPath, workspace],
      },
    },
  });
}
