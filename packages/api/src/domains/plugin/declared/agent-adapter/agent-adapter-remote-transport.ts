import { isDeepStrictEqual } from 'node:util';
import { type AgentAdapterNativeRuntime, buildAgentAccessA2ARequest } from '@clowder-ai/agent-contract';
import {
  type SessionImplementationRef,
  sessionImplementationKey,
} from '../../../cats/services/agents/session-contract/implementation-registry.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import type { ResolveAgentAdapterV2Transport } from './agent-adapter-access.js';
import { isVerifiedAgentArchive } from './verified-agent-archive.js';

type RemoteTransportOptions = {
  endpoint: string;
  bearerToken?: string;
  signal: AbortSignal;
  expectedRequest(requestId: string): Record<string, unknown>;
  beforeDispatch?(): Promise<void>;
  onDispatched?(requestId: string): void;
  fetchFn?: typeof fetch;
};

/** Bind an admitted turn to one JSON POST. The Worker never receives request credentials or the endpoint. */
export function createAgentAdapterRemoteTransport({
  endpoint,
  bearerToken,
  signal: lifetime,
  expectedRequest,
  beforeDispatch,
  onDispatched,
  fetchFn = globalThis.fetch,
}: RemoteTransportOptions): NonNullable<AgentAdapterNativeRuntime['requestJson']> {
  const url = new URL(endpoint);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
    throw new TypeError('Agent adapter requires an HTTP(S) endpoint with separate credentials');
  }
  const headers = new Headers({ 'content-type': 'application/json' });
  if (bearerToken) headers.set('authorization', `Bearer ${bearerToken}`);

  let claimed = false;
  return async ({ requestId, body }, callerSignal) => {
    const signal = AbortSignal.any([lifetime, callerSignal]);
    signal.throwIfAborted();
    if (claimed) throw new Error('Agent adapter remote request was already dispatched');
    if (typeof requestId !== 'string' || !/^[\w.:-]{1,128}$/.test(requestId)) {
      throw new TypeError('Agent adapter remote request ID is invalid');
    }
    const admitted = expectedRequest(requestId);
    if (!isDeepStrictEqual(body, admitted)) {
      throw new Error('Agent adapter remote request does not match the admitted turn');
    }
    const payload = JSON.stringify(admitted);
    claimed = true;
    if (beforeDispatch) await beforeDispatch();
    signal.throwIfAborted();
    onDispatched?.(requestId);
    const response = await fetchFn(url, {
      method: 'POST',
      headers,
      body: payload,
      redirect: 'error',
      signal,
    });
    const result = {
      status: response.status,
      statusText: response.statusText,
      ...(response.ok ? { payload: await response.json() } : {}),
    };
    signal.throwIfAborted();
    return result;
  };
}

export function createAgentAdapterRemoteTransportResolver({
  resolveRoleBinding,
  resolveRoleEndpoint,
  fetchFn,
}: {
  resolveRoleBinding(roleId: string): SessionImplementationRef | undefined;
  resolveRoleEndpoint(roleId: string): { url: string; apiKey?: string } | undefined;
  fetchFn?: typeof fetch;
}): ResolveAgentAdapterV2Transport {
  return (admission, entry, invokeModule) => {
    if (!('capabilities' in entry) || !entry.capabilities?.remoteHttp || !isVerifiedAgentArchive(admission, entry)) {
      return;
    }
    const provider = sessionImplementationKey({
      pluginId: admission.instance.pluginId,
      contributionId: entry.id,
    });
    return async (action, params, signal, context) => {
      if (action !== 'startTurn') return invokeModule(action, params, signal);
      const prompt = params.prompt;
      if (context?.action !== 'startTurn' || !context.roleId || typeof prompt !== 'string') {
        throw new HostProviderLaunchRejected('HTTP Agent requires an admitted role and frozen prompt');
      }
      signal.throwIfAborted();
      const binding = resolveRoleBinding(context.roleId);
      if (!binding || sessionImplementationKey(binding) !== provider) {
        throw new HostProviderLaunchRejected('HTTP Agent role binding is unavailable');
      }
      const config = resolveRoleEndpoint(context.roleId);
      if (!config) throw new HostProviderLaunchRejected('HTTP Agent role endpoint is unavailable');
      const prepared = Object.freeze({
        v: 1 as const,
        message: Object.freeze({ body: prompt }),
        nativeInstructions: Object.freeze([]),
        runtime: Object.freeze({ provider, carrier: 'remote', protocol: 'json_rpc' }),
        tools: Object.freeze({ finalSurface: 'unsupported' as const }),
        providerNativeVisibility: 'unsupported' as const,
      });
      const requestJson = createAgentAdapterRemoteTransport({
        endpoint: config.url,
        bearerToken: config.apiKey,
        signal,
        expectedRequest: (requestId) => buildAgentAccessA2ARequest({ taskId: requestId, prompt }),
        onDispatched: (id) => context.onRemoteExecutionDispatched?.({ kind: 'a2a_task', id }),
        beforeDispatch: async () => {
          await context.beforeRemoteLaunch?.(prepared);
        },
        fetchFn,
      });
      return invokeModule(action, params, signal, { requestJson });
    };
  };
}
