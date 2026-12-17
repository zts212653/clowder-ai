import { isDshLauncher } from '@cat-cafe/shared';
import { create } from 'zustand';
import type { MemberChoice } from '@/components/settings/members/MemberChoicePicker';
import type { RuntimeChoice } from '@/components/settings/members/member-runtime-draft';
import type { MemberCatalog } from '@/components/settings/members/useRuntimeCatalog';
import type { CatData } from '@/hooks/useCatData';
import { dshModelLabel } from './dsh-model-label';

// Display metadata only. Names never replace stored ACP values or start extra probes.
export const useMemberModelCatalogs = create<{
  catalogs: Record<string, MemberCatalog>;
  // Successful discovery survives remounts; prepared evidence belongs only to the active draft.
  runtimes: readonly RuntimeChoice[];
  // Issued tickets are separate from accepted facts: failures/cancellation publish nothing.
  runtimeRevision: number;
  runtimeConfirmedRevision: number;
  preparedRuntime?: RuntimeChoice;
}>(() => ({ catalogs: {}, runtimes: [], runtimeRevision: 0, runtimeConfirmedRevision: 0, preparedRuntime: undefined }));

export function memberModelCatalogKey(
  cat: Pick<CatData, 'id' | 'clientId' | 'acp' | 'agentProvider' | 'accountRef' | 'cliConfigArgs' | 'env'>,
) {
  return JSON.stringify([
    cat.id,
    cat.clientId,
    cat.acp?.command,
    cat.acp?.startupArgs,
    cat.acp?.transport ?? 'stdio',
    (cat.agentProvider !== undefined ? cat.agentProvider : cat.acp?.agentProvider) || '',
    cat.accountRef || '',
    cat.cliConfigArgs ?? [],
    Object.entries(cat.env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  ]);
}

export function memberModelValueLabel(
  value: string,
  dsh: boolean,
  models: MemberChoice[] = [],
  english = false,
  reportedLabel?: string,
) {
  const option = models.find((item) => item.value === value);
  if (option && option.label !== value) {
    const duplicate = models.some((item) => item.value !== value && item.label === option.label);
    const label = reportedLabel || option.label;
    return duplicate
      ? `${dsh ? dshModelLabel(option.label, english) : option.label} · ${dsh ? dshModelLabel(value, english) : value}`
      : dsh
        ? dshModelLabel(label, english)
        : label;
  }
  if (reportedLabel && reportedLabel !== value) return dsh ? dshModelLabel(reportedLabel, english) : reportedLabel;
  const label = dsh ? dshModelLabel(value, english) : value;
  return label !== value ? `${label} · ${english ? 'Model ID' : '模型 ID'}` : value;
}

export const DSH_DESKTOP_ADAPTER_REF = 'plugin:official.agent-dsh/dsh';

export function isDshMember(
  cat: Pick<CatData, 'clientId' | 'acp' | 'agentProvider'>,
  runtimes: readonly RuntimeChoice[] = [],
) {
  if (cat.clientId !== 'acp' || !cat.acp || (cat.acp.transport ?? 'stdio') !== 'stdio') return false;
  const acp = cat.acp;
  const agentProvider = cat.agentProvider !== undefined ? cat.agentProvider : acp.agentProvider;
  // The official DSH adapter is the only provider binding the Host exposes as a DSH Desktop member (#258). A
  // generic plugin that still carries an old dsh launch is not the DSH member; only an unbound native launch is.
  if (agentProvider) return agentProvider === DSH_DESKTOP_ADAPTER_REF;
  if (isDshLauncher(acp.command, acp.startupArgs)) return true;
  // Both profile discovery and setup support are backend-verified, including supported --patch launches.
  return runtimes.some(
    (runtime) =>
      runtime.clientId === 'acp' &&
      (runtime.id === 'dsh' ||
        (runtime.id.startsWith('acp:') &&
          (runtime.discoveryStatus !== undefined || runtime.dshSetupSupported === true))) &&
      runtime.acp &&
      !runtime.acp.agentProvider &&
      (runtime.acp.transport ?? 'stdio') === (acp.transport ?? 'stdio') &&
      runtime.acp.command === acp.command &&
      JSON.stringify(runtime.acp.startupArgs) === JSON.stringify(acp.startupArgs),
  );
}

export function useIsDshMember() {
  const runtimes = useMemberModelCatalogs((state) => state.runtimes);
  const preparedRuntime = useMemberModelCatalogs((state) => state.preparedRuntime);
  return (cat: Pick<CatData, 'clientId' | 'acp' | 'agentProvider'>) =>
    isDshMember(cat, preparedRuntime ? [...runtimes, preparedRuntime] : runtimes);
}

export function useMemberModelLabel() {
  const catalogs = useMemberModelCatalogs((state) => state.catalogs);
  const dshMember = useIsDshMember();
  return (cat: CatData, follow: string, english = false) => {
    if (!dshMember(cat)) return cat.defaultModel || follow;
    const catalog = catalogs[memberModelCatalogKey(cat)];
    const model = cat.defaultModel || catalog?.defaultModel;
    const label = model
      ? memberModelValueLabel(
          model,
          true,
          catalog?.models,
          english,
          !cat.defaultModel ? catalog?.defaultModelLabel : undefined,
        )
      : '';
    return cat.defaultModel ? label : label ? `${label} · ${follow}` : follow;
  };
}
