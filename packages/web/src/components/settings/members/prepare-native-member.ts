import { isDshLauncher } from '@cat-cafe/shared';
import type { CatData } from '@/hooks/useCatData';
import { DSH_DESKTOP_ADAPTER_REF, useMemberModelCatalogs } from '@/lib/member-model-display';
import { serializeCommandArgs } from '../../hub-cat-editor.acp';
import { type HubCatEditorFormState, initialState, splitCommandArgs } from '../../hub-cat-editor.model';
import { readAgentAccessDetection } from './agent-access-discovery';
import { type DshInspection, dshSetupError, dshSetupRequest, type PreparedDshConnection } from './dsh-setup-client';
import type { RuntimeChoice } from './member-runtime-draft';

/** Desktop intent is explicit; an installed Desktop must not adopt another DSH launcher. */
export function usesDshDesktopSetup(
  form: HubCatEditorFormState,
  editing = false,
  runtimes = useMemberModelCatalogs.getState().runtimes,
) {
  return (
    form.configurationSource === 'native_tool' &&
    !form.accountRef &&
    form.carrier === 'acp' &&
    isDshLauncher(form.acpCommand, splitCommandArgs(form.acpStartupArgs)) &&
    (form.acpAgentProvider
      ? form.acpAgentProvider === DSH_DESKTOP_ADAPTER_REF
      : /\/resources\/runtime\/cli\/bin\/dsh\.cmd$/i.test(form.acpCommand.replaceAll('\\', '/')) ||
        runtimes.some(
          (runtime) => runtime.dshDesktop && !runtime.acp?.agentProvider && runtime.acp?.command === form.acpCommand,
        ) ||
        (!editing && form.acpCommand === 'dsh' && form.acpStartupArgs === '--profile acp'))
  );
}

export function needsDshPreparation(form: HubCatEditorFormState, baseline?: CatData | null, runtime?: RuntimeChoice) {
  return (
    usesDshDesktopSetup(form, Boolean(baseline), runtime ? [runtime] : undefined) &&
    (!baseline ||
      (['acpAgentProvider', 'acpCommand', 'acpStartupArgs', 'defaultModel'] as const).some(
        (key) => form[key] !== initialState(baseline)[key],
      ))
  );
}

/** Return the actual save intent; never depend on React state updates before a write. */
export async function prepareNativeMember(
  form: HubCatEditorFormState,
  baseline?: CatData | null,
  runtime?: RuntimeChoice,
) {
  if (!needsDshPreparation(form, baseline, runtime)) return form;
  return (async () => {
    const runtimeRevision = useMemberModelCatalogs.getState().runtimeRevision + 1;
    useMemberModelCatalogs.setState({ runtimeRevision });
    const { readiness, candidates: runtimes } = await readAgentAccessDetection(false, !form.acpAgentProvider);
    if (readiness.state !== 'ready') throw Error('dsh_setup_custom_startup');
    useMemberModelCatalogs.setState((state) =>
      state.runtimeConfirmedRevision <= runtimeRevision
        ? { runtimes, runtimeConfirmedRevision: runtimeRevision }
        : state,
    );
    const sources = runtimes.filter(
      (runtime) =>
        runtime.installed &&
        runtime.dshDesktop &&
        runtime.acp &&
        (runtime.acp.agentProvider ?? null) === (form.acpAgentProvider ?? null),
    );
    const source =
      sources.find((runtime) => runtime.acp?.command === form.acpCommand) ??
      (!form.acpAgentProvider && form.acpCommand === 'dsh' && sources.length === 1 ? sources[0] : undefined);
    if (!source) throw Error(sources.length > 1 ? 'dsh_setup_desktop_ambiguous' : 'dsh_setup_custom_startup');
    const applyPreparation = (prepared: PreparedDshConnection) => ({
      ...form,
      acpCommand: prepared.command,
      acpStartupArgs: serializeCommandArgs(prepared.startupArgs),
      env: { ...form.env, ...prepared.env },
      defaultModel: JSON.stringify([prepared.provider, prepared.model]),
    });
    const quickStartDesktop =
      !baseline &&
      !form.defaultModel.startsWith('[') &&
      sources.length === 1 &&
      runtime !== undefined &&
      runtime.id === source.id &&
      runtime.isFirstParty === true &&
      runtime.pluginProtocolVersion === 2 &&
      source.id === DSH_DESKTOP_ADAPTER_REF &&
      usesDshDesktopSetup(form, false, [source]);
    if (quickStartDesktop) {
      // The default team has no selected route to confirm in a second native read.
      return applyPreparation(
        await dshSetupRequest<PreparedDshConnection>('prepare', { runtimeId: source.id, useCurrentDesktop: true }),
      );
    }
    const inspection = await dshSetupRequest<DshInspection>('inspect', { runtimeId: source.id });
    const choices = inspection.providers.flatMap((provider) =>
      provider.credential === 'missing'
        ? []
        : provider.models.map((model) => ({ provider: provider.id, model: model.id })),
    );
    const explicit = choices.find((choice) => JSON.stringify([choice.provider, choice.model]) === form.defaultModel);
    // An explicit tuple must not silently become another provider/model.
    if (form.defaultModel.startsWith('[') && !explicit) throw Error('dsh_setup_model_unavailable');
    const selected =
      explicit ??
      choices.find((choice) => choice.provider === inspection.provider && choice.model === inspection.model);
    if (!selected) throw Error('dsh_setup_credential_missing');
    const saved = baseline ? initialState(baseline) : undefined;
    const prepared = await dshSetupRequest<PreparedDshConnection>('prepare', {
      runtimeId: source.id,
      revision: inspection.revision,
      ...selected,
      ...(baseline && saved?.acpCommand === form.acpCommand && saved.acpAgentProvider === form.acpAgentProvider
        ? { memberId: baseline.id }
        : {}),
    });
    return applyPreparation(prepared);
  })().catch((error: unknown) => {
    throw Error(dshSetupError(error));
  });
}
