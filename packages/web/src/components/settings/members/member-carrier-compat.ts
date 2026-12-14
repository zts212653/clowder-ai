import { getCatCarrierOptions } from '@cat-cafe/shared';
import type { CatData } from '@/hooks/useCatData';
import { usesAgyNative } from '../../hub-cat-editor.agy';
import type { HubCatEditorFormState } from '../../hub-cat-editor.model';

type LegacyCarrierFields = {
  clientId: string;
  configurationSource?: HubCatEditorFormState['configurationSource'];
  carrier?: HubCatEditorFormState['carrier'];
  acpEnabled?: boolean;
  codexCarrier?: '' | 'exec_json' | 'app_server';
};

/** Both sides of a draft diff must use the same carrier coordinate system. */
export function normalizeMemberDraftBaseline(cat: CatData | null): CatData | null {
  if (!cat || cat.carrier) return cat;
  const legacyCli = cat.cli as (CatData['cli'] & { carrier?: LegacyCarrierFields['codexCarrier'] }) | undefined;
  return {
    ...cat,
    carrier: resolveDraftCarrier({
      clientId: cat.clientId,
      configurationSource: cat.configurationSource,
      acpEnabled: Boolean(cat.acp),
      codexCarrier: legacyCli?.carrier,
    }),
  };
}

/** Read-only compatibility for drafts saved before main introduced canonical carrier. */
export function resolveDraftCarrier(form: LegacyCarrierFields): HubCatEditorFormState['carrier'] {
  if (form.carrier) return form.carrier;
  if (form.acpEnabled || form.clientId === 'acp') return 'acp';
  if (form.clientId === 'openai') {
    if (form.codexCarrier) return form.codexCarrier === 'app_server' ? 'app_server' : 'cli';
    if (form.configurationSource === 'native_tool') return 'app_server';
  }
  return getCatCarrierOptions(form.clientId)[0] ?? 'cli';
}

export function normalizeMemberDraftForm(
  form: HubCatEditorFormState,
  baseline?: CatData | null,
): HubCatEditorFormState {
  const canonical = { ...form };
  Reflect.deleteProperty(canonical, 'acpEnabled');
  Reflect.deleteProperty(canonical, 'codexCarrier');
  Reflect.deleteProperty(canonical, 'agyTrustedWorkspaces');
  canonical.carrier = resolveDraftCarrier(form);
  // Drafts written before the explicit MCP provenance existed must not look
  // dirty against the new baseline key; absence means "no recorded decision".
  canonical.mcpSupportExplicit = form.mcpSupportExplicit === true;
  if (baseline?.agyProfile?.carrier === 'native' && usesAgyNative(canonical)) {
    canonical.agyLoginMode ??= 'isolated';
  }
  return canonical;
}
