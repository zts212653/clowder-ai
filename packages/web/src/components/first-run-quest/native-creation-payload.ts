import type { HubCatEditorFormState } from '../hub-cat-editor.model';
import { buildCatPayload, type CatPayloadContext } from '../hub-cat-editor.payload';
import { normalizeMemberDraftForm } from '../settings/members/member-carrier-compat';

/** Preserve the exact pre-canonical request body until its original creation key is acknowledged. */
export function buildNativeCreationPayload(
  form: HubCatEditorFormState,
  context?: CatPayloadContext,
): Record<string, unknown> {
  const draft = normalizeMemberDraftForm(form);
  const adapter =
    draft.carrier === 'acp' && draft.acpCommand === 'plugin-agent' && draft.acpAgentProvider?.startsWith('plugin:')
      ? draft.acpAgentProvider
      : undefined;
  // A declared adapter owns its launcher. The manual form still serializes the member's other fields.
  const payload: Record<string, unknown> = buildCatPayload(
    adapter ? { ...draft, acpAgentProvider: null } : draft,
    null,
    context,
  );
  if (adapter) {
    payload.agentProvider = adapter;
    payload.acp = { command: 'plugin-agent', startupArgs: [] };
  }
  if (form.carrier !== undefined) return payload;
  delete payload.carrier;
  const legacy = form as HubCatEditorFormState & { acpEnabled?: boolean; codexCarrier?: string };
  if (form.clientId === 'openai' && !legacy.acpEnabled && legacy.codexCarrier) {
    payload.cli = { ...(payload.cli as Record<string, unknown> | undefined), carrier: legacy.codexCarrier };
  }
  return payload;
}
