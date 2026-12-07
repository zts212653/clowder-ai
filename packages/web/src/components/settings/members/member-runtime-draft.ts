import type { ProfileItem } from '../../hub-accounts.types';
import { serializeCommandArgs } from '../../hub-cat-editor.acp';
import { defaultAgyNativeAccountRef, usesAgyAcp, usesAgyNative } from '../../hub-cat-editor.agy';
import { type HubCatEditorFormState, initialState, splitCommandArgs } from '../../hub-cat-editor.model';
import { resolveDraftCarrier } from './member-carrier-compat';
import type { MemberDraft } from './member-editor-state';
import type { NativeLoginState } from './native-login-state';

export interface RuntimeChoice {
  id: string;
  label: string;
  clientId: HubCatEditorFormState['clientId'];
  installed: boolean;
  memberCarrier?: 'sdk' | 'app_server' | 'cli';
  agyCarrier?: 'native' | 'acp';
  readiness?: NativeLoginState;
  discoveryStatus?: 'configured' | 'acp_profile_missing' | 'acp_profile_invalid' | 'adapter_missing' | 'not_installed';
  /** Existing backend setup validator accepted this exact native descriptor; display only. */
  dshSetupSupported?: boolean;
  dshDesktop?: boolean;
  onboardingEligible?: boolean;
  env?: Record<string, string>;
  models: string[];
  configuredModel?: string;
  modelSource?: 'tool_config' | 'tool_recent';
  defaultsStatus?: 'configured_only' | 'unconfigured' | 'session_only';
  configuredEffort?: string;
  acp?: { agentProvider?: string; command: string; startupArgs: string[]; transport?: 'stdio' | 'httpstream' };
}

const runtimeFields = [
  'clientId',
  'configurationSource',
  'accountRef',
  'defaultModel',
  'cliEffort',
  'cliConfigArgs',
  'commandArgs',
  'carrier',
  'codexSpeed',
  'provider',
  'mcpSupport',
  'acpCommand',
  'acpAgentProvider',
  'acpStartupArgs',
  'env',
  'acpTransport',
  'acpMaxLiveProcesses',
  'acpIdleTtlMinutes',
  'agyNativeEnabled',
  'agyAcpEnabled',
  'agyProfileEnabled',
  'agyLoginMode',
  'agyAutoApprove',
  'agyProfileId',
  'agyHomeRoot',
] as const;
type RuntimeFields = Pick<HubCatEditorFormState, (typeof runtimeFields)[number]>;
export type RuntimeDrafts = Record<string, RuntimeFields>;

function runtimeKey(form: RuntimeFields): string {
  return JSON.stringify([
    form.clientId,
    resolveDraftCarrier(form) === 'acp'
      ? [
          form.acpAgentProvider ?? '',
          form.acpCommand,
          splitCommandArgs(form.acpStartupArgs),
          form.acpTransport,
          Object.entries(form.env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
        ]
      : (form.acpAgentProvider ?? null),
  ]);
}

export function matchesRuntime(form: RuntimeFields, choice: RuntimeChoice): boolean {
  if (choice.agyCarrier && !(choice.agyCarrier === 'native' ? usesAgyNative(form) : usesAgyAcp(form))) return false;
  return runtimeKey(form) === runtimeKey(runtimeDefaults(choice));
}

/** Keep undiscovered/custom tools selectable while the user compares tools in this draft. */
export function rememberedRuntimes(drafts: RuntimeDrafts = {}): RuntimeChoice[] {
  return Object.entries(drafts).map(([key, form]) => ({
    id: `draft:${key}`,
    label: usesAgyNative(form)
      ? 'AGY Native'
      : usesAgyAcp(form)
        ? 'AGY 官方 ACP'
        : resolveDraftCarrier(form) === 'acp'
          ? form.acpCommand
          : form.clientId,
    clientId: form.clientId,
    installed: false,
    models: [],
    env: form.env,
    ...(usesAgyNative(form)
      ? { agyCarrier: 'native' as const }
      : usesAgyAcp(form)
        ? { agyCarrier: 'acp' as const }
        : {}),
    ...(resolveDraftCarrier(form) === 'acp'
      ? {
          acp: {
            ...(form.acpAgentProvider ? { agentProvider: form.acpAgentProvider } : {}),
            command: form.acpCommand,
            startupArgs: splitCommandArgs(form.acpStartupArgs),
            transport: form.acpTransport,
          },
        }
      : {}),
  }));
}

export function runtimeDefaults(next: RuntimeChoice, accounts: ProfileItem[] = []): RuntimeFields {
  const defaults = initialState();
  const agyNative = next.agyCarrier === 'native';
  return {
    ...pickRuntime(defaults),
    clientId: next.clientId,
    configurationSource: next.agyCarrier === 'acp' ? 'managed_account' : 'native_tool',
    accountRef: next.agyCarrier === 'acp' ? defaultAgyNativeAccountRef(accounts) : '',
    defaultModel: '',
    cliEffort: '',
    cliConfigArgs: [],
    commandArgs: '',
    codexSpeed: '',
    provider: '',
    carrier: next.memberCarrier ?? (next.acp ? 'acp' : next.clientId === 'openai' ? 'app_server' : 'cli'),
    acpCommand: next.acp?.command ?? '',
    env: next.env,
    acpAgentProvider: next.memberCarrier ? next.id : (next.acp?.agentProvider ?? null),
    acpStartupArgs: next.acp ? serializeCommandArgs(next.acp.startupArgs) : '',
    acpTransport: next.acp?.transport ?? 'stdio',
    acpMaxLiveProcesses: '',
    acpIdleTtlMinutes: '',
    agyNativeEnabled: agyNative,
    agyLoginMode: agyNative ? 'local' : undefined,
    agyAcpEnabled: next.agyCarrier === 'acp',
  };
}

export function pickRuntime(form: RuntimeFields): RuntimeFields {
  return {
    ...Object.fromEntries(runtimeFields.map((key) => [key, form[key]])),
    carrier: resolveDraftCarrier(form),
  } as RuntimeFields;
}

/** Advanced adapter changes share the tool picker's existing draft history. */
export function patchMemberRuntime(draft: MemberDraft, change: Partial<HubCatEditorFormState>): MemberDraft {
  const form = { ...draft.form, ...change };
  if (resolveDraftCarrier(form) === resolveDraftCarrier(draft.form)) return { ...draft, form };
  const runtimeDrafts = { ...draft.runtimeDrafts, [runtimeKey(draft.form)]: pickRuntime(draft.form) };
  // The adapter picker supplies startup defaults. Prefer the exact binding
  // already carried by this draft when returning to its previous protocol.
  const restored =
    runtimeDrafts[runtimeKey({ ...draft.form, carrier: form.carrier })] ?? runtimeDrafts[runtimeKey(form)];
  return {
    ...draft,
    runtimeDrafts,
    form: {
      ...form,
      ...(restored ? pickRuntime(restored) : {}),
      carrier: form.carrier,
      agyNativeEnabled: form.agyNativeEnabled,
      agyAcpEnabled: form.agyAcpEnabled,
    },
  };
}

/** Switching changes only the draft. Returning to a tool restores its exact binding and overrides. */
export function switchMemberRuntime(draft: MemberDraft, next: RuntimeChoice): MemberDraft {
  if (next.memberCarrier && draft.form.clientId === next.clientId && draft.form.carrier === next.memberCarrier)
    return { ...draft, form: { ...draft.form, acpAgentProvider: next.id } };
  const defaults = runtimeDefaults(next);
  const nextKey = runtimeKey({ ...draft.form, ...defaults });
  const currentKey = runtimeKey(draft.form);
  if (nextKey === currentKey) {
    if (matchesRuntime(draft.form, next)) return draft;
    // An explicit choice activates a retired Google binding without replacing
    // its existing model, account or profile fields, or changing draft keys.
    return {
      ...draft,
      form: { ...draft.form, agyNativeEnabled: defaults.agyNativeEnabled, agyAcpEnabled: defaults.agyAcpEnabled },
    };
  }
  const runtimeDrafts = { ...draft.runtimeDrafts, [currentKey]: pickRuntime(draft.form) };
  const restored = runtimeDrafts[nextKey];
  // Fill every key, including optional undefined values omitted by JSON draft storage.
  const fields = restored ? pickRuntime(restored) : defaults;
  return { ...draft, runtimeDrafts, form: { ...draft.form, ...fields } };
}
