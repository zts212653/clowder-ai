import { isDeepStrictEqual } from 'node:util';
import type { InvocationRecord } from '../domains/cats/services/agents/invocation/InvocationRegistry.js';
import { toolExecutionPolicyDenial } from '../domains/cats/services/agents/invocation/tool-execution-policy.js';
import type { PluginNativeActionTarget } from '../domains/cats/services/types.js';
import { snapshotPluginProtocolData } from '../domains/plugin/carrier/plugin-protocol-data.js';
import { NativePluginActionError } from '../domains/plugin/declared/native-plugin-actions.js';
import { getDeletedCallbackThreadGuard } from './callback-scope-helpers.js';
import type { PluginNativeActionRouteOptions } from './plugin-native-action-routes.js';

/** Why a call's fence closed early. Without it a plugin's next check after the Host gave up reads as an
 * authority change ("Invocation is no longer current"), which sent the 11-16 GitHub registration
 * diagnosis down the permissions path. */
export type NativeCallbackCloseReason = 'deadline' | 'cancelled';

/** Pins presence as well as contents before source capture; public identity never comes from the source. */
export function captureNativeCallbackCurrentness(
  record: InvocationRecord,
  callbackToken: string,
  target: PluginNativeActionTarget | undefined,
  options: Pick<PluginNativeActionRouteOptions, 'threadStore' | 'assertMemberSessionCurrent'> & {
    readonly registry: Pick<PluginNativeActionRouteOptions['registry'], 'verifyLatest'>;
  },
  policyTool = 'POST /api/plugin-runtime/action',
) {
  const expired = () => new NativePluginActionError(409, 'Invocation is no longer current');
  const captured = record;
  const ownerAuthProvenance = captured.ownerAuthProvenance;
  const toolExecutionPolicy =
    captured.toolExecutionPolicy === undefined
      ? undefined
      : (snapshotPluginProtocolData(captured.toolExecutionPolicy) as typeof captured.toolExecutionPolicy);
  const identity = Object.freeze({
    catId: captured.catId,
    userId: captured.userId,
    threadId: captured.threadId,
    invocationId: captured.invocationId,
    originTriggerMessageId: captured.originTriggerMessageId,
    a2aTriggerMessageId: captured.a2aTriggerMessageId,
    ownerAuthProvenance: ownerAuthProvenance ?? 'unknown',
    ...(toolExecutionPolicy === undefined ? {} : { toolExecutionPolicy }),
  });
  const lifetime = new AbortController();
  let closedBy: NativeCallbackCloseReason | undefined;
  const closed = () =>
    closedBy === 'deadline'
      ? new NativePluginActionError(504, 'Plugin action exceeded the Host time limit; result may be unknown')
      : closedBy === 'cancelled'
        ? new NativePluginActionError(409, 'Plugin action was cancelled by its caller; result may be unknown')
        : expired();
  const assertLive = () => {
    if (lifetime.signal.aborted) throw closed();
  };
  const close = (reason?: NativeCallbackCloseReason) => {
    if (!lifetime.signal.aborted) closedBy = reason;
    lifetime.abort();
  };
  const assertIdentityCurrent = (latest: InvocationRecord) => {
    const keys = [
      'userId',
      'threadId',
      'catId',
      'invocationId',
      'originTriggerMessageId',
      'a2aTriggerMessageId',
    ] as const;
    if (keys.some((key) => latest[key] !== identity[key])) throw expired();
    if (
      latest.ownerAuthProvenance !== ownerAuthProvenance ||
      !isDeepStrictEqual(latest.toolExecutionPolicy, toolExecutionPolicy)
    )
      throw expired();
  };
  const verifyIdentityCurrent = async () => {
    assertLive();
    const current = await options.registry.verifyLatest(identity.invocationId, callbackToken);
    assertLive();
    if (!current.ok) throw expired();
    assertIdentityCurrent(current.record);
    return current.record;
  };
  const assertRegistryCurrent = async () => {
    try {
      assertLive();
      if (await getDeletedCallbackThreadGuard(options.threadStore, identity.threadId))
        throw new NativePluginActionError(410, 'Thread is deleted');
      const current = await verifyIdentityCurrent();
      if (toolExecutionPolicyDenial(current.toolExecutionPolicy, policyTool, target))
        throw new NativePluginActionError(403, 'Invocation policy denies plugin action');
      if (toolExecutionPolicy?.mode === 'plugin_native' && toolExecutionPolicy.memberSession) {
        if (!options.assertMemberSessionCurrent)
          throw new NativePluginActionError(503, 'Member execution guard is unavailable');
        await options.assertMemberSessionCurrent(identity);
        await verifyIdentityCurrent();
      }
    } catch (error) {
      close();
      if (error instanceof NativePluginActionError) throw error;
      throw expired();
    }
  };
  return {
    identity,
    assertCurrent: assertRegistryCurrent,
    assertInvocationCurrent: assertRegistryCurrent,
    assertWriteCurrent: assertLive,
    close,
  };
}
