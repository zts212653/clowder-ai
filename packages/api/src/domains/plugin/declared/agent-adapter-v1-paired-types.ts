import type { AgentAdapterV1Grant } from './agent-adapter-v1-access.js';

type PublicNativeRequest = Parameters<AgentAdapterV1Grant>[0];
export type AgentAdapterRuntimeGrant = (
  request: Omit<PublicNativeRequest, 'lifetime'> & {
    activationSignal: AbortSignal;
    packageDigest: string;
    pluginId: string;
    pluginInstanceId: string;
  },
) => ReturnType<AgentAdapterV1Grant>;

export function toPairedNativeRequest(
  { lifetime, ...request }: PublicNativeRequest,
  instance: { pluginId: string; pluginInstanceId: string; packageDigest: string },
) {
  const { pluginId, pluginInstanceId, packageDigest } = instance;
  return { ...request, activationSignal: lifetime, pluginId, pluginInstanceId, packageDigest };
}
