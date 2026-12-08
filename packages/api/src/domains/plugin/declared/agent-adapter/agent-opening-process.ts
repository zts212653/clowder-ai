import { dirname } from 'node:path';
import { secretRuntimeScript } from '@cat-cafe/mcp-server/dist/secret-runtime.js';
import {
  type AgentAdapterLaunchPlan,
  type AgentAdapterNativeRuntime,
  type AgentAdapterProcess,
  agentAdapterOpenResultSchema,
} from '@clowder-ai/agent-contract';
import type { CliExecutionOwnerRef } from '../../../../utils/cli-process-ownership.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import type { AuditContext } from '../../../cats/services/types.js';
import type { AgentAdapterV2HostContext } from '../agent-adapter-session-provider.js';
import { createAgentLaunchProcess, readAgentAssetPaths } from './agent-launch-gatekeeper.js';

export type RetainedAgentSessions<State> = Map<
  string,
  State & { nativeId: string; onFailure?: (detail: { code?: string; message: string }) => void }
>;

export function retainedAgentInvocation(
  action: 'openSession' | 'startTurn',
  params: Record<string, unknown>,
  context: AgentAdapterV2HostContext | undefined,
) {
  const invocation = context?.invocationId;
  if (
    context?.action !== action ||
    !invocation ||
    params.sessionId !== invocation ||
    (action === 'startTurn' && params.invocationId !== invocation)
  )
    throw new HostProviderLaunchRejected('Native invocation mismatch');
  return invocation;
}

export function matchesAgentCallbackOwner(
  owner: CliExecutionOwnerRef,
  invocationId: string | undefined,
  audit: AuditContext | undefined,
  callback: Readonly<Record<string, string>> | undefined,
) {
  return (
    owner.invocationId === invocationId &&
    audit?.executionId === owner.executionId &&
    audit.invocationId === owner.invocationId &&
    audit.catId === owner.catId &&
    audit.threadId === owner.threadId &&
    audit.userId === owner.userId &&
    callback?.CAT_CAFE_INVOCATION_ID === owner.invocationId &&
    callback.CAT_CAFE_CAT_ID === owner.catId &&
    callback.CAT_CAFE_THREAD_ID === owner.threadId &&
    callback.CAT_CAFE_USER_ID === owner.userId
  );
}

export function createAgentOpeningProcess({
  signal,
  launch,
  mayReplace,
}: {
  signal: AbortSignal;
  launch: (signal: AbortSignal) => Promise<AgentAdapterProcess>;
  mayReplace?: () => boolean;
}) {
  const grant = new AbortController();
  let opened = false;
  let replaced = false;
  let admitted: Awaited<ReturnType<typeof launch>> | undefined;
  const lifetime = (requested: AbortSignal) => AbortSignal.any([signal, requested, grant.signal]);
  const ports: AgentAdapterNativeRuntime = {
    async openProcess(_legacy, requested) {
      // The action already selected its launch. The legacy request cannot alter it.
      if (opened) throw new HostProviderLaunchRejected('Native process request exceeds its opening grant');
      opened = true;
      const active = lifetime(requested);
      active.throwIfAborted();
      admitted = await launch(active);
      return admitted;
    },
  };
  if (mayReplace) {
    ports.replaceProcess = async (requested) => {
      const active = lifetime(requested);
      active.throwIfAborted();
      if (!admitted || replaced || !mayReplace())
        throw new HostProviderLaunchRejected('Native process replacement exceeds its opening grant');
      replaced = true;
      await admitted.terminate();
      active.throwIfAborted();
      if (!mayReplace()) throw new HostProviderLaunchRejected('Native process replacement lost its opening grant');
      admitted = await launch(active);
      return admitted;
    };
  }
  return { ports, opened: () => admitted !== undefined, seal: () => grant.abort() };
}

/** A retained process and its first native ID belong to the same opening action. */
export async function finishAgentOpening(
  opening: ReturnType<typeof createAgentOpeningProcess>,
  invoke: () => Promise<unknown>,
  requestedNativeId?: string,
) {
  const result = agentAdapterOpenResultSchema.parse(await Promise.resolve().then(invoke).finally(opening.seal));
  if (!result.ok) return result;
  const { binding } = result;
  if (
    !opening.opened() ||
    binding.state !== 'bound' ||
    (requestedNativeId && requestedNativeId !== binding.nativeSessionId)
  )
    throw new HostProviderLaunchRejected('Native process did not open the admitted session');
  return { ...result, binding };
}

export function openDeclaredAgentConnection(
  declaration: { plan: AgentAdapterLaunchPlan; packageRoot: string },
  {
    invocationId,
    cwd,
    home,
    args,
    recipe,
    env,
    credentials,
    secretEnvironment,
    signal,
    assertCurrent,
    onFailure,
  }: {
    invocationId: string;
    cwd: string;
    home?: string;
    args: readonly string[];
    recipe?: Readonly<Record<string, unknown>>;
    credentials?: readonly string[];
    env: Readonly<Record<string, string | null | undefined>>;
    secretEnvironment?: readonly string[];
    signal: AbortSignal;
    assertCurrent: () => Promise<void>;
    onFailure?: (detail: { code?: string; message: string }) => void;
  },
) {
  const open = createAgentLaunchProcess({
    plans: [declaration.plan],
    action: declaration.plan.action,
    packageRoot: declaration.packageRoot,
    workspace: cwd,
    sessionId: invocationId,
    invocationId,
    sessionHome: home,
    activation: signal,
    assertCurrent,
    onFailure,
    async prepareHelperInput({ secretHookAsset }) {
      const options: Record<string, string> = {};
      const credentialSlots: Record<string, string> = {};
      const credentialNames: Record<string, string> = {};
      for (const [name, value] of Object.entries(env)) {
        if (value === undefined || value === null) continue;
        if (
          value &&
          (secretEnvironment?.includes(name) ||
            /(?:TOKEN|SECRET|PASSWORD|(?:API|GATEWAY)_KEY|AUTHORIZATION|_PROXY)/i.test(name))
        ) {
          const slot = 'AGENT_ADAPTER_SLOT_' + String(Object.keys(credentialSlots).length);
          credentialSlots[slot] = value;
          credentialNames[name] = slot;
        } else options[name] = value;
      }
      const assets = secretHookAsset
        ? await readAgentAssetPaths(
            [{ id: 'secretHook', path: secretHookAsset }],
            dirname(secretRuntimeScript(secretHookAsset)),
          )
        : undefined;
      return { metadata: { ...assets, startup: { args, recipe, env: options, credentialNames } }, credentialSlots, credentials };
    },
  });
  return open({ hostSessionId: invocationId, planId: declaration.plan.id, args: [] }, signal);
}
