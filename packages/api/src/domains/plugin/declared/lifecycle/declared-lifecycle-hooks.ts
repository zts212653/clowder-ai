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

export class LifecycleHookRegistry {
  readonly #active = new Map<string, readonly LifecycleHookBinding<HostLifecycleHookPoint>[]>();

  register(
    instance: LifecycleHookInstance,
    declarations: readonly LifecycleHookContribution[],
    invoke: LifecycleHookInvoker,
    activation: AbortSignal,
  ): () => void {
    const { pluginInstanceId } = instance;
    const controller = new AbortController();
    const lifetime = AbortSignal.any([activation, controller.signal]);
    const bindings = declarations.map(
      (declaration): LifecycleHookBinding<HostLifecycleHookPoint> => ({
        ...instance,
        contributionId: declaration.id,
        hook: declaration.hook,
        priority: declaration.priority ?? 100,
        providerPresentation: declaration.providerPresentation,
        timeoutMs: declaration.timeoutMs,
        lifetime,
        invoke: (payload, signal) => invoke(pluginInstanceId, declaration.method, payload, signal, declaration.hook),
      }),
    );
    this.#active.set(pluginInstanceId, bindings);
    return () => {
      if (this.#active.get(pluginInstanceId) === bindings) this.#active.delete(pluginInstanceId);
      controller.abort();
    };
  }

  bindings<Hook extends HostLifecycleHookPoint>(hook: Hook): readonly LifecycleHookBinding<Hook>[] {
    return [...this.#active.values()]
      .flatMap((bindings) =>
        bindings.filter(
          (binding): binding is LifecycleHookBinding<Hook> => binding.hook === hook && !binding.lifetime.aborted,
        ),
      )
      .sort(
        (left, right) =>
          left.priority - right.priority ||
          compareId(left.pluginId, right.pluginId) ||
          compareId(left.contributionId, right.contributionId) ||
          compareId(left.pluginInstanceId, right.pluginInstanceId),
      );
  }
}

function compareId(left: string, right: string): number {
  return left < right ? -1 : Number(left > right);
}
