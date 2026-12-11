import type {
  HostLifecycleHookPoint,
  InvocationObservedPayload,
  LifecycleHookContribution,
  MessageAdmittedPayload,
  SessionInitPayload,
  SessionSealedPayload,
  StaticContribution,
  TurnEndedPayload,
  TurnInitExecutionPayload,
} from '@clowder-ai/plugin-contract';
import { ExternalPluginRuntimeError } from '../../external-runtime/types.js';
import type { DeclaredActionSurface } from '../declared-cloud-conversation-hosts.js';

export type LifecycleHookPayload = SessionInitPayload | TurnInitExecutionPayload | TurnEndedPayload;
export interface LifecycleNotificationPayloads {
  readonly 'session.sealed': SessionSealedPayload;
  readonly 'message.admitted': MessageAdmittedPayload;
  readonly 'invocation.observed': InvocationObservedPayload;
}
type TurnLifecycleHookPoint = Exclude<HostLifecycleHookPoint, keyof LifecycleNotificationPayloads>;
export type LifecyclePayloadFor<Hook> = Hook extends keyof LifecycleNotificationPayloads
  ? LifecycleNotificationPayloads[Hook]
  : LifecycleHookPayload;

export type LifecycleHookInvoker = (
  pluginInstanceId: string,
  method: string,
  payload: LifecyclePayloadFor<HostLifecycleHookPoint>,
  signal: AbortSignal,
  hook: HostLifecycleHookPoint,
) => Promise<unknown>;

type LifecycleHookInstance = { readonly pluginId: string; readonly pluginInstanceId: string };

export interface LifecycleHookBinding<Hook extends HostLifecycleHookPoint = TurnLifecycleHookPoint>
  extends LifecycleHookInstance {
  readonly contributionId: string;
  readonly catalogVerified: boolean;
  readonly sessionIdentityWrite: boolean;
  readonly hook: Hook;
  readonly priority: number;
  readonly providerPresentation?: true;
  readonly timeoutMs?: number;
  readonly lifetime: AbortSignal;
  invoke(payload: LifecyclePayloadFor<Hook>, signal: AbortSignal): Promise<unknown>;
}

export function isLifecycleHook(value: StaticContribution): value is LifecycleHookContribution {
  return value.type === 'lifecycle-hook';
}

export async function admitLifecycleHooks(
  pluginInstanceId: string,
  contributions: readonly LifecycleHookContribution[],
  registry: LifecycleHookRegistry | undefined,
  actions?: Pick<DeclaredActionSurface, 'exposes' | 'invokeLifecycleHook'>,
): Promise<LifecycleHookInvoker | undefined> {
  if (contributions.length === 0) return;
  const invoke = actions?.invokeLifecycleHook;
  if (!registry || !actions || !invoke) {
    throw new ExternalPluginRuntimeError('UNSUPPORTED_TRANSPORT', 'Host lifecycle hook invocation is unavailable');
  }
  for (const contribution of contributions) {
    if (!(await actions.exposes(pluginInstanceId, contribution.method))) {
      throw new ExternalPluginRuntimeError(
        'PROTOCOL_VIOLATION',
        `Plugin instance ${pluginInstanceId} does not expose lifecycle hook ${contribution.id}`,
      );
    }
  }
  return invoke;
}

type PromptHookPoint = 'session.init' | 'turn.init';

interface RegisteredLifecycleHook {
  binding: LifecycleHookBinding<HostLifecycleHookPoint>;
  controller: AbortController;
  readonly activation: AbortSignal;
}

interface PromptHookSettings {
  readonly disabled: readonly string[];
  setDisabled(key: string, disabled: boolean): void;
}

function isPromptBinding(
  binding: LifecycleHookBinding<HostLifecycleHookPoint>,
): binding is LifecycleHookBinding<PromptHookPoint> {
  return binding.hook === 'session.init' || binding.hook === 'turn.init';
}

function promptHookKey(pluginId: string, contributionId: string): string {
  return JSON.stringify([pluginId, contributionId]);
}

export class LifecycleHookRegistry {
  readonly #active = new Map<string, readonly RegisteredLifecycleHook[]>();
  readonly #disabled: Set<string>;

  constructor(private readonly promptSettings?: PromptHookSettings) {
    this.#disabled = new Set(promptSettings?.disabled);
  }

  register(
    instance: LifecycleHookInstance,
    declarations: readonly LifecycleHookContribution[],
    invoke: LifecycleHookInvoker,
    activation: AbortSignal,
    authority: { readonly catalogVerified: boolean; readonly sessionIdentityWrite: boolean } = {
      catalogVerified: false,
      sessionIdentityWrite: false,
    },
  ): () => void {
    const { pluginInstanceId } = instance;
    const controller = new AbortController();
    const instanceLifetime = AbortSignal.any([activation, controller.signal]);
    const hooks = declarations.map((declaration): RegisteredLifecycleHook => {
      const hookController = new AbortController();
      const binding: LifecycleHookBinding<HostLifecycleHookPoint> = {
        ...instance,
        contributionId: declaration.id,
        hook: declaration.hook,
        priority: declaration.priority ?? 100,
        providerPresentation: declaration.providerPresentation,
        timeoutMs: declaration.timeoutMs,
        ...authority,
        lifetime: AbortSignal.any([instanceLifetime, hookController.signal]),
        invoke: (payload, signal) => invoke(pluginInstanceId, declaration.method, payload, signal, declaration.hook),
      };
      if (isPromptBinding(binding) && this.#disabled.has(promptHookKey(instance.pluginId, declaration.id))) {
        hookController.abort();
      }
      return { binding, controller: hookController, activation: instanceLifetime };
    });
    this.#active.set(pluginInstanceId, hooks);
    return () => {
      if (this.#active.get(pluginInstanceId) === hooks) this.#active.delete(pluginInstanceId);
      controller.abort();
    };
  }

  listPromptContributions(): readonly LifecycleHookBinding<PromptHookPoint>[] {
    return [...this.#active.values()]
      .flat()
      .filter(({ activation }) => !activation.aborted)
      .map(({ binding }) => binding)
      .filter(isPromptBinding)
      .sort(compareBindings);
  }

  setPromptContributionEnabled(pluginId: string, contributionId: string, enabled: boolean): boolean {
    const activeHooks = [...this.#active.values()]
      .flat()
      .filter(
        ({ binding, activation }) =>
          !activation.aborted &&
          isPromptBinding(binding) &&
          binding.pluginId === pluginId &&
          binding.contributionId === contributionId,
      );
    if (activeHooks.length === 0) return false;

    const key = promptHookKey(pluginId, contributionId);
    if (this.#disabled.has(key) === !enabled) return true;
    this.promptSettings?.setDisabled(key, !enabled);
    if (enabled) this.#disabled.delete(key);
    else this.#disabled.add(key);

    for (const hook of activeHooks) {
      if (enabled && hook.controller.signal.aborted) {
        hook.controller = new AbortController();
        hook.binding = { ...hook.binding, lifetime: AbortSignal.any([hook.activation, hook.controller.signal]) };
      } else if (!enabled) {
        hook.controller.abort();
      }
    }
    return true;
  }

  ownsActiveLifetime(binding: LifecycleHookBinding, lifetime: AbortSignal): boolean {
    return (
      !binding.lifetime.aborted &&
      !lifetime.aborted &&
      this.#active.get(binding.pluginInstanceId)?.some((hook) => hook.binding.lifetime === lifetime) === true
    );
  }

  bindings<Hook extends HostLifecycleHookPoint>(hook: Hook): readonly LifecycleHookBinding<Hook>[] {
    return [...this.#active.values()]
      .flat()
      .map(({ binding }) => binding)
      .filter((binding): binding is LifecycleHookBinding<Hook> => binding.hook === hook && !binding.lifetime.aborted)
      .sort(compareBindings);
  }
}

function compareBindings(
  left: LifecycleHookBinding<HostLifecycleHookPoint>,
  right: LifecycleHookBinding<HostLifecycleHookPoint>,
): number {
  return (
    compareId(left.pluginId, right.pluginId) ||
    left.priority - right.priority ||
    compareId(left.contributionId, right.contributionId) ||
    compareId(left.pluginInstanceId, right.pluginInstanceId)
  );
}

function compareId(left: string, right: string): number {
  return left < right ? -1 : Number(left > right);
}
