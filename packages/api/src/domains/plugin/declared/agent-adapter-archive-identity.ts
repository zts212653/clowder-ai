import type { PluginRuntimeAdmission } from '../carrier/runtime-carrier.js';
import { canonicalPackageContentDigestSync } from './agent-adapter-native/agent-adapter-platform-process.js';
import { nativeSessionPluginIds } from './agent-adapter-official-clients.js';

// Canonical unpacked content identifies the same reviewed archive across gzip encoders.
export const approvedLocalContentArchives = new Map<string, { pluginId: string; archiveDigest: string }>([
  [
    'sha512-QyHzemW1GHLq5GDZa3YcImhHdOu+DQI6CyG7AaolvPfT3ZtkWJU5Qxcbr2Sqwa4VvJ083XmL6FqcIhQ5h9cDJA==',
    {
      pluginId: 'official.agent-agy',
      archiveDigest: 'sha512-Ee62SZuU2w8ZpFWHa2rpYU7KlWwXq9GNzrsTz5A7C6e/gS1ImEDYdnrnMbycYXjlnuiJT3j/nZ7KW9K4/nvT3Q==',
    },
  ],
  [
    'sha512-7kKnTk/dvf/moNKRQ1YP9X8zykF4FV09yp6y15wD9aieGfFS97VSA4J6J7/TNgrU4IqKutJ9qJ2QX+xMmKit+g==',
    {
      pluginId: 'official.agent-claude-code',
      archiveDigest: 'sha512-+eQA6quQQzKb7EACNmWBYX2eU5EzBPsnE6u5irFLVSrxc/Le3lFnezcjUbF0WL8N4Q6++rjjC8L9RX922XvzkA==',
    },
  ],
  [
    'sha512-ownaVrIafB9FCFQo3RvTTaM85raHEZtSeGri4IY6OzEseLAT6VpT+pj0G2BNFpa99yI1sP7YLK5htmj0UoQkjw==',
    {
      pluginId: 'local.agent-claude-code-sdk-candidate',
      archiveDigest: 'sha512-/aNqlUA4MJ895vWmT1gKyTtOkgcZUPtov1fJMorkQ14/kfejJVlQStoq3cfDT6BaSg+Ed5xlF0ynRCux0ytimA==',
    },
  ],
  [
    'sha512-pLsN3cwEFESc1frId9D3OMJ6Lb3J0lvdPgViwUqIFs0GgJUmpuGFlc7gY4K76zwl85Ku7UnkqLuEAUc3LsyVuA==',
    {
      pluginId: 'official.agent-codex',
      archiveDigest: 'sha512-/YBb6y2khZ2y8I/v7iMH4iDND0jd6+nImOLBwLdaamTVIerOOLxMtSxAajgam6sYhE4xw9wL//YsarATXfZ5vg==',
    },
  ],
  [
    'sha512-6cLpss8vd/Awm6KkSLOS9yr9in8sB1UFa7l5FPDaguVDUcnA8wK64nJ4kUlQIZsInAnFlOWYL5pPYz0uy+BJGg==',
    {
      pluginId: 'local.agent-codex-app-server-candidate',
      archiveDigest: 'sha512-VDZFDSVStuuDI3Ar4qTjpGKM6IcqhWcB73d/3cSUJoCi6NpK4YgtRjyqBeJcRCrE0ypxIuvXOLvSzcICMwTPgQ==',
    },
  ],
  [
    'sha512-l8f1bjsGOmye2J0T57ynRo1x19ToY3HilHV/3WXlojH+covbC8YN2qZlA24VCG27hoQR0Q7x5Ft9oLmIbWT8SA==',
    {
      pluginId: 'official.agent-dsh',
      archiveDigest: 'sha512-dROZMu05ftYVoNOX06z07V2ETZ26XjWvmLoAQocyk2Vpu5/VLXJkmiLrEN7bpg+u04VyDnn0KAR92tir2HOhsw==',
    },
  ],
  [
    'sha512-56FnpqZGDgsSCWiHlE83Icu1FFoZ3f54O5Ke/gVcTmN7bhbWRiOnqEWWbCUWXY90Mf39Jre3if/llKGYpT6RwQ==',
    {
      pluginId: 'official.agent-kimi',
      archiveDigest: 'sha512-QIdp2St30y/uCDD+leBAE7D/Wzw74WsDVMThM8CuaJ0FY0ConhFjC7eeWqFsNNUryqizo+WSXYHWZzZLUPDgTA==',
    },
  ],
  [
    'sha512-++WP1HAzmPcuvwhmH0BefyFsdptWEDbkaRHgdwxuke/V0F6AhaZtedvK0CXBXEBDqSMEjVeY/cF2JB6Po2aW2w==',
    {
      pluginId: 'official.agent-opencode',
      archiveDigest: 'sha512-nKd+vl2Dous/vWlUF7GSB1JgEoLwkmkB4ZoWdfEA/HldHOSJjP4LfCUhksxEc8EA+YPCuCK1r+XpvfubNf3qYg==',
    },
  ],
  [
    'sha512-09k86EyxSFIGX8kwOcQrzCa3sJM2+wkTQ032TiQm1WHGZK0aO4iYZUxsHabMmI+vrfftaQ/CLn0cpI6vzRcNEA==',
    {
      pluginId: 'local.agent-opencode-run-json-candidate',
      archiveDigest: 'sha512-YM4uLtK1WGflKWbR2TnaAT+QsZDzQtFR4Ktzqe60wHzq42k/T9OFsu0n6lCzwnCpOtK/BMbeQyDia/kbBNyZJg==',
    },
  ],
  [
    'sha512-WGRD0jn5yrFm1+7FxnUZHYphjvDbs1nlBY0tp0gKV1P4n9sRuSJhZyAjCRw3IX6FM5CDxtxtMHH10quxP4mIWQ==',
    {
      pluginId: 'official.agent-agy',
      archiveDigest: 'sha512-DYQtrZuirXlde2L/T6hB981ckpSrYPkFalZzZXDHgcjMkakvgRV9Mkqc/O/s6wCHWGRMzX3UwBjUyiSnrH35YQ==',
    },
  ],
  [
    'sha512-9AMW6M1rs5Dbt3ZBsEM4dGHWUEhIKnMQ8Pqb/qF+FlfVTYuRRnGpIG7/3/bxTMjtJjY0tqH+sPwp1x5h292GNg==',
    {
      pluginId: 'official.agent-dsh',
      archiveDigest: 'sha512-85yFe1vPDWdeMMwt4WSk1lENfQ0Yao0rIjL4VLtyrxxMQq82sKFvqkvsN9d73YWoxl9S/yCMeKIWbDTn+LzvMg==',
    },
  ],
  [
    'sha512-p7ITCLyrcgF11Va1f3ekUadSpWeLqsU4gkaBacqAz5TKj9BQRloT+CxOoiX+V+gMDFNAWtJx5XWtMlXJF7q8jg==',
    {
      pluginId: 'official.agent-kimi',
      archiveDigest: 'sha512-CrAXkXE/aGzFsPKwKeiFtAXU5otQytJfbzTXveMBMrmceuhUHmpNQNbfnPGscgAINdsTlicroCBtSJSfrqm6Ug==',
    },
  ],
  [
    'sha512-X/lqprt10DB6fmdkdd3YvuOWCSKEnLnvGPqCJmEdLY0bSeoVQNgJur6daknKRIrUvEnNNC6xmBKTIUEVlhmpQA==',
    {
      pluginId: 'local.agent-opencode-run-json-candidate',
      archiveDigest: 'sha512-TL49D8APoD4fGpUW21dXrP37S9THNCbCikYNLnNm0nlrj6CU/jKAbnGNmbjv8eNXuPi7WfsGW35L6yQrk1hqYg==',
    },
  ],
  [
    'sha512-S0tY9ETr/U7/IPX8RJHrfHCnNHOj2DMRdlb8lRB1uyuogq31BxP4HtnN+RMAFFqsmB0KA5EhlM2TylbOUHn6Uw==',
    {
      pluginId: 'official.agent-opencode',
      archiveDigest: 'sha512-aNjrwoFJgRZhkWJsvqmtmYCBeLhChjF7/G+Z/7HCEXIgAwqJPPEvcra9SGqNrZ59MbBeGXIp4VrL/VEp5KBU6g==',
    },
  ],
  [
    'sha512-puzfP5CgK9ylEftzQZSZwVg2lrUG2jnNe+Qwcbfldteutzcb93ACvmJtrTOO9x2W1Z8ekszHuDaWFLtL8jHbGw==',
    {
      pluginId: 'official.agent-agy',
      archiveDigest: 'sha512-lzv3Fq0jx4oAvViU3bUiAGEztGMHMkHWnSZsNc8vOFQkVC549RVnBvhYDhnoBNvNGNZtREdn1tE7ayrivVeRyQ==',
    },
  ],
  [
    'sha512-sLuY5Z85E75/aJMKechAA8tUDPHrEibQKXM+n1O7eqIJ64EdxrAla07i5Kq4aRUxF45L11GTVDwC/RPLTaQWZQ==',
    {
      pluginId: 'official.agent-dsh',
      archiveDigest: 'sha512-N/VpR/scCscT1ezJ61yQ3LF1K0k7F36AW892BQFnpD1cXNiEN9bMiWslX4DacVh/B9LniUWzS1eRacXj03wkwA==',
    },
  ],
]);

export function resolveApprovedAgentArchive(pluginId: string, archiveDigest: string, contentDigest?: string) {
  const approved = contentDigest === undefined ? undefined : approvedLocalContentArchives.get(contentDigest);
  return approved?.pluginId === pluginId ? approved.archiveDigest : archiveDigest;
}

/** Map reviewed unpacked contents only inside the native transport authorization check. */
export function readApprovedAgentArchive(
  admission: {
    instance: Pick<PluginRuntimeAdmission['instance'], 'pluginId' | 'packageDigest'>;
    packageRecord: Pick<PluginRuntimeAdmission['packageRecord'], 'pluginId' | 'packageDigest' | 'provenance'>;
  },
  packageRoot: string | undefined,
) {
  const { instance, packageRecord } = admission;
  if (
    !packageRoot ||
    !nativeSessionPluginIds.has(instance.pluginId) ||
    packageRecord.provenance?.kind !== 'local-archive' ||
    packageRecord.pluginId !== instance.pluginId ||
    packageRecord.packageDigest !== instance.packageDigest
  )
    return instance.packageDigest;
  return resolveApprovedAgentArchive(
    instance.pluginId,
    instance.packageDigest,
    canonicalPackageContentDigestSync(packageRoot),
  );
}
