import type { AgentClientLibrary } from '@/hooks/useAgentClientLibraries';
import { isDshMember } from '@/lib/member-model-display';
import { type HubCatEditorFormState, officialFirstPartyPluginMeta, splitCommandArgs } from '../../hub-cat-editor.model';
import type { MemberText } from './MemberRuntimeFields';
import { MANUAL_RUNTIME_CHOICES } from './manual-runtime-choices';
import {
  matchesRuntime,
  type RuntimeChoice,
  type RuntimeDrafts,
  rememberedRuntimes,
  runtimeDefaults,
} from './member-runtime-draft';
import { nativeAcpProfileLabel } from './native-acp-profile-status';

export function memberRuntimeTools(
  runtimes: RuntimeChoice[],
  libraries: AgentClientLibrary[],
  runtimeDrafts?: RuntimeDrafts,
  form?: HubCatEditorFormState,
): RuntimeChoice[] {
  const libraryClients = libraries.flatMap((library) => library.clients);
  const enrichedRuntimes = runtimes.map((item): RuntimeChoice => {
    if (!item.id.startsWith('plugin:')) return item;
    const client = libraryClients.find((entry) => entry.ref === item.id);
    const meta = officialFirstPartyPluginMeta(item.id);
    const carriers = client?.carriers ?? meta?.memberCarriers ?? item.memberCarriers;
    return {
      ...item,
      installed: item.installed && (client?.available ?? true),
      clientId: client?.clientId ?? meta?.clientId ?? item.clientId,
      ...(client?.agyCarriers ? { agyCarriers: client.agyCarriers } : {}),
      memberCarriers: carriers,
      memberCarrier: carriers?.length === 1 ? carriers[0] : undefined,
      pluginProtocolVersion: client?.protocolVersion,
      isFirstParty: (client?.isFirstParty ?? meta?.isFirstParty ?? item.isFirstParty) === true ? true : undefined,
    };
  });
  const existingIds = new Set(enrichedRuntimes.map((item) => item.id));
  const pluginTools: RuntimeChoice[] = libraries.flatMap((library) =>
    library.clients
      .filter((client) => !existingIds.has(client.ref))
      .map((client) => {
        const meta = officialFirstPartyPluginMeta(client.ref);
        const carriers = client.carriers ?? meta?.memberCarriers;
        const includeAcp = !carriers || carriers.includes('acp');
        return {
          id: client.ref,
          label: client.name,
          clientId: client.clientId ?? meta?.clientId ?? 'acp',
          ...(client.agyCarriers ? { agyCarriers: client.agyCarriers } : {}),
          installed: client.available,
          pluginProtocolVersion: client.protocolVersion,
          models: [],
          ...(carriers
            ? {
                memberCarriers: [...carriers],
                ...(carriers.length === 1 ? { memberCarrier: carriers[0] } : {}),
              }
            : {}),
          ...((client.isFirstParty ?? meta?.isFirstParty) ? { isFirstParty: true } : {}),
          ...(includeAcp ? { acp: { agentProvider: client.ref, command: 'plugin-agent', startupArgs: [] } } : {}),
        };
      }),
  );
  const tools = [
    ...enrichedRuntimes,
    ...pluginTools,
    ...rememberedRuntimes(runtimeDrafts).filter(
      (old) => ![...enrichedRuntimes, ...pluginTools].some((item) => matchesRuntime(runtimeDefaults(old), item)),
    ),
    ...MANUAL_RUNTIME_CHOICES.filter(
      (item) => item.clientId === 'acp' || !runtimes.some((runtime) => runtime.clientId === item.clientId),
    ),
  ];
  const dshChoice = (item: RuntimeChoice) =>
    !item.acp?.agentProvider &&
    (!!item.dshDesktop ||
      item.dshSetupSupported === true ||
      (item.id.startsWith('acp:') && item.onboardingEligible === false) ||
      isDshMember({ clientId: item.clientId, acp: item.acp }, runtimes));
  const dshBinding = (draft: ReturnType<typeof runtimeDefaults>) =>
    draft.carrier === 'acp' &&
    isDshMember(
      {
        clientId: draft.clientId,
        agentProvider: draft.acpAgentProvider,
        acp: {
          command: draft.acpCommand,
          startupArgs: splitCommandArgs(draft.acpStartupArgs),
          transport: draft.acpTransport,
        },
      },
      runtimes,
    );
  const binding =
    form && dshBinding(form)
      ? form
      : Object.values(runtimeDrafts ?? {})
          .reverse()
          .find(dshBinding);
  const source =
    runtimes.find((item) => item.dshDesktop && !item.acp?.agentProvider) ??
    runtimes.find((item) => item.dshDesktop && item.acp?.agentProvider === 'plugin:official.agent-dsh/dsh');
  const dsh: RuntimeChoice | undefined = binding
    ? {
        id: 'dsh',
        label: 'DSH',
        clientId: 'acp',
        installed:
          source?.installed ?? runtimes.find((runtime) => runtime.id === `acp:${form?.catId}`)?.installed ?? false,
        models: [],
        env: binding.env,
        configuredModel: binding.defaultModel,
        configuredEffort: binding.cliEffort,
        acp: {
          ...(binding.acpAgentProvider ? { agentProvider: binding.acpAgentProvider } : {}),
          command: binding.acpCommand,
          startupArgs: splitCommandArgs(binding.acpStartupArgs),
          transport: binding.acpTransport,
        },
      }
    : source
      ? { ...source, id: 'dsh', label: 'DSH', discoveryStatus: undefined }
      : undefined;
  return [...tools.filter((item) => !dshChoice(item)), ...(dsh ? [dsh] : [])];
}

function runtimeStatus(item: RuntimeChoice, t: MemberText) {
  if (item.id.startsWith('plugin:'))
    return item.installed ? t('插件已启用', 'Plugin enabled') : t('插件未启用', 'Plugin disabled');
  if (item.id.startsWith('draft:')) return t('已保留的配置', 'Retained configuration');
  if (item.id.startsWith('manual:')) return t('手动配置', 'Manual configuration');
  return (
    nativeAcpProfileLabel(item.discoveryStatus, t) ??
    (item.installed ? t('已安装', 'Installed') : t('未找到', 'Not found'))
  );
}

export function memberRuntimeOptions(tools: RuntimeChoice[], t: MemberText) {
  return tools.map((item) => ({
    value: item.id,
    disabled: item.discoveryStatus === 'acp_profile_invalid' || (item.id.startsWith('plugin:') && !item.installed),
    label: `${item.agyCarrier === 'acp' ? t('AGY 官方 ACP', 'AGY official ACP') : item.label} · ${runtimeStatus(item, t)}`,
  }));
}
