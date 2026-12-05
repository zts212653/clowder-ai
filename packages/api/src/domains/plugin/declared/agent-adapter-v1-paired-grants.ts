import { grantAgentAdapterClaudePrint } from './agent-adapter-native/agent-adapter-claude-native-grant.js';
import { grantAgentAdapterOpenCodeAcp } from './agent-adapter-native/agent-adapter-opencode-acp-grant.js';
import type { ResolveAgentAdapterV1Grant } from './agent-adapter-v1-access.js';
import { toPairedNativeRequest } from './agent-adapter-v1-paired-types.js';

const localGrants = [
  {
    pluginId: 'official.agent-claude-code',
    packageName: '@clowder-ai/agent-claude-code',
    contributionId: 'claude-code',
    archiveDigest: 'sha512-+eQA6quQQzKb7EACNmWBYX2eU5EzBPsnE6u5irFLVSrxc/Le3lFnezcjUbF0WL8N4Q6++rjjC8L9RX922XvzkA==',
    nativeRuntime: grantAgentAdapterClaudePrint,
  },
  {
    pluginId: 'official.agent-opencode',
    packageName: '@clowder-ai/agent-opencode',
    contributionId: 'opencode',
    archiveDigest: 'sha512-aNjrwoFJgRZhkWJsvqmtmYCBeLhChjF7/G+Z/7HCEXIgAwqJPPEvcra9SGqNrZ59MbBeGXIp4VrL/VEp5KBU6g==',
    nativeRuntime: grantAgentAdapterOpenCodeAcp,
  },
];

export const resolvePairedAgentAdapterV1Grant: ResolveAgentAdapterV1Grant = (
  { instance, packageRecord },
  declaration,
) => {
  const grant = localGrants.find(
    (entry) =>
      entry.pluginId === instance.pluginId &&
      entry.pluginId === packageRecord.pluginId &&
      entry.contributionId === declaration.id &&
      entry.archiveDigest === instance.packageDigest &&
      entry.archiveDigest === packageRecord.packageDigest &&
      packageRecord.provenance?.kind === 'local-archive' &&
      packageRecord.provenance.packageName === entry.packageName,
  );
  if (!grant) return;
  return {
    requireExactSavedResume: true,
    nativeRuntime: (request) => grant.nativeRuntime(toPairedNativeRequest(request, instance)),
  };
};
