import type { CatId, ExecutionAccountSnapshot } from '@cat-cafe/shared';
import { readKimiNativeAccount } from '../../../../../config/native-accounts/kimi-account.js';
import {
  inspectKimiNativeLaunch,
  type KimiNativeLaunch,
} from '../../../../../config/native-accounts/kimi-installation.js';
import { resolveCliCommand } from '../../../../../utils/cli-resolve.js';
import type { AgentService, AgentServiceOptions } from '../../types.js';
import { captureKimiMcpConfig } from '../providers/kimi-mcp-config.js';
import { assertKimiMemberAccount } from '../providers/kimi-scoped-native.js';
import { compileL0ViaSubprocess } from '../providers/l0-compiler.js';

const isKimiNativeL0ChannelAvailable = () => resolveCliCommand('kimi') !== null;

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

export function kimiScopedAcpMemberPreparation(
  catId: string,
  readSaved: () => (Omit<KimiNativeLaunch, 'packagePath'> & { model: string }) | undefined,
) {
  function resolveSaved() {
    const saved = readSaved();
    const native = saved && inspectKimiNativeLaunch(saved);
    if (!native || !saved) throw new Error('kimi_native_account_unavailable');
    return { native, model: saved.model };
  }
  async function readAccount(accountRef?: string) {
    const current = resolveSaved();
    return { ...current, account: await readKimiNativeAccount(current.native, current.model, accountRef) };
  }
  function assertScopedMemberAccount(account: ExecutionAccountSnapshot) {
    if (account.authType !== 'oauth') throw new Error('kimi_scoped_native_account_unavailable');
  }
  const nativePreparation = {
    injectsL0Natively: () => false,
    async resolveScopedNativeAccount({ accountRef }) {
      return (await readAccount(accountRef)).account.profile;
    },
    assertScopedMemberAccount,
    freshnessCarrierCapability: () => ({
      provider: 'kimi',
      carrier: 'other',
      deliverySemantics: 'unsupported',
      activeInvocationGuidance: 'unsupported',
    }),
  } satisfies Pick<
    AgentService,
    'injectsL0Natively' | 'resolveScopedNativeAccount' | 'assertScopedMemberAccount' | 'freshnessCarrierCapability'
  >;
  return {
    nativePreparation,
    authorizeScopedMemberTools() {
      try {
        resolveSaved();
        return true;
      } catch {
        return false;
      }
    },
    async resolveInstructions(options: AgentServiceOptions) {
      if (!options.pluginNativeLaunch) return options.systemPrompt ?? '';
      const { account } = await readAccount(options.executionAccount?.accountRef);
      return compileL0ViaSubprocess({
        catId,
        userId: options.callbackEnv?.CAT_CAFE_USER_ID,
        projection: 'scoped-member',
        runtimeModel: account.model,
        frozenInput: options.frozenL0Input,
        requireFrozenInput: true,
      });
    },
  };
}
