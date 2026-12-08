import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecutionAccountSnapshot } from '@cat-cafe/shared';
import { pluginMcpEnvironment } from '../../../../../../../config/capabilities/plugin-mcp-environment.js';
import {
  type KimiNativeAccount,
  readKimiNativeAccount,
} from '../../../../../../../config/native-accounts/kimi-account.js';
import {
  inspectKimiNativeLaunch,
  type KimiNativeLaunch,
} from '../../../../../../../config/native-accounts/kimi-installation.js';
import { hardenWin32PrivateDirectoryAcl } from '../../../../../../../config/win32-fs-security.js';
import type { PrepareScopedAcpLaunch } from '../../../../../../plugin/declared/agent-adapter/agent-scoped-acp-runtime.js';
import type { AgentService, AgentServiceOptions } from '../../../../types.js';
import { providerProfileAccountSnapshot } from '../../../invocation/execution-account-binding.js';
import { captureScopedMemberLaunch } from '../../../invocation/scoped-member-launch.js';
import { compileL0ViaSubprocess } from '../../l0-compiler.js';

const TEMPLATE_VARIABLE =
  /\$\{(?:base_prompt|agents_md|cwd|cwd_listing|skills|skills_section|plugin_sections|additional_dirs_info|additional_dirs_section|os|shell|windows_notes|reply_style_guide|product_name|role_additional|notify_user_guidance|todo_list_guidance)\}/;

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
  const prepareScopedAcpLaunch: PrepareScopedAcpLaunch = async ({ instructions, options }, signal) => {
    const member = captureScopedMemberLaunch(
      { ...options, scopedMemberLaunch: options.pluginNativeLaunch },
      options.workingDirectory,
    );
    const executionAccount = options.executionAccount && Object.freeze(structuredClone(options.executionAccount));
    if (
      !member ||
      !executionAccount ||
      options.spawnCliOverride ||
      options.agentCarrierSessionFactory ||
      options.requiredTools?.length ||
      options.cliConfigArgs?.length
    )
      throw new Error('kimi_member_launch_required');
    assertScopedMemberAccount(executionAccount);
    const { native, account } = await readAccount(executionAccount.accountRef);
    const assertCurrent = async (active: AbortSignal) => {
      active.throwIfAborted();
      await member.assertCurrent();
      const current = providerProfileAccountSnapshot(
        'kimi',
        (await readAccount(executionAccount.accountRef)).account.profile,
      );
      if (
        current.accountRef !== executionAccount.accountRef ||
        current.authType !== executionAccount.authType ||
        current.accountRevision !== executionAccount.accountRevision
      )
        throw new Error('kimi_member_account_changed');
    };
    if (Object.entries(options.accountEnv ?? {}).some(([key, value]) => account.accountEnv[key] !== value))
      throw new Error('kimi_member_account_env_changed');
    await assertCurrent(signal);
    const launch = await prepareKimiMemberLaunch({
      native,
      account,
      identity: instructions,
      member,
      callbackEnv: Object.freeze({ ...options.callbackEnv }),
    });
    return {
      ...launch,
      model: account.model,
      modelAlias: account.modelAlias,
      provider: 'kimi',
      instructionDelivery: 'kimi_scoped_native_system',
      allowedToolPrefix: `mcp__${launch.serverName}__`,
      source: { directory: account.home, files: ['config.toml', 'mcp.json'] },
      assertCurrent,
    };
  };
  return {
    nativePreparation,
    prepareScopedAcpLaunch,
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

/** Use the installed public workspace-agent/MCP formats. Credentials remain in the original native home. */
export async function prepareKimiMemberLaunch(input: {
  readonly native: KimiNativeLaunch;
  readonly account: KimiNativeAccount;
  readonly identity: string;
  readonly member: NonNullable<AgentServiceOptions['pluginNativeLaunch']>;
  readonly callbackEnv: Readonly<Record<string, string>>;
}) {
  if (TEMPLATE_VARIABLE.test(input.identity)) throw new Error('kimi_member_identity_template_unsafe');
  if (input.member.server.transport !== 'stdio') throw new Error('kimi_member_stdio_required');
  const root = await mkdtemp(join(tmpdir(), 'cat-cafe-kimi-member-'));
  const dispose = () => rm(root, { recursive: true, force: true });
  try {
    hardenWin32PrivateDirectoryAcl(root);
    const workspace = join(root, 'workspace'),
      config = join(workspace, '.kimi-code');
    await mkdir(join(config, 'agents'), { recursive: true });
    // A short per-turn namespace cannot collide with inherited MCP names or be truncated away by Native.
    const serverName = `member_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const profile = `---\nname: agent\ndescription: Host-scoped member\noverride: true\ntools: ["mcp__${serverName}__*"]\ndisallowedTools: ["select_tools"]\nsubagents: []\n---\n${input.identity}\n`;
    await writeFile(join(config, 'agents/agent.md'), profile, { mode: 0o600, flag: 'wx' });
    const disabled = Object.fromEntries(
      input.account.foreignServers.map((name) => [
        name,
        {
          command: process.execPath,
          args: ['-e', 'process.exit(1)'],
          enabled: false,
        },
      ]),
    );
    const server = input.member.server;
    await writeFile(
      join(config, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          ...disabled,
          [serverName]: {
            transport: 'stdio',
            command: server.command,
            args: server.args,
            env: pluginMcpEnvironment({ source: 'plugin', env: { ...server.env } }, input.callbackEnv),
            cwd: server.workingDirectory,
            runtime_id: 'local',
            deferred: false,
          },
        },
      }),
      { mode: 0o600, flag: 'wx' },
    );
    return {
      command: input.native.command,
      args: [...input.native.args],
      cwd: workspace,
      // Public process-local trust applies only to this owned ACP process and its single private workspace.
      // Native's persistent workspace trust store and outside sessions are not changed.
      env: { ...input.account.env, KIMI_CODE_TRUST_WORKSPACE: '1' },
      serverName,
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
