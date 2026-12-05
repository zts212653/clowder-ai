import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentAdapterDeclaration } from '@clowder-ai/agent-contract';
import { resolveAgyNativeV1Grant } from '../src/domains/plugin/declared/agent-adapter-native/agent-adapter-agy-native-grant.js';
import { resolveCodexScopedV1Grant } from '../src/domains/plugin/declared/agent-adapter-native/agent-adapter-codex-native-grant.js';
import { resolveKimiV1Grant } from '../src/domains/plugin/declared/agent-adapter-native/agent-adapter-kimi-native-grant.js';
import { agyMcpAdapterDigest } from '../src/domains/plugin/declared/agent-adapter-official-clients.js';
import type { ResolveAgentAdapterV1Grant } from '../src/domains/plugin/declared/agent-adapter-v1-access.js';
import { resolvePairedAgentAdapterV1Grant } from '../src/domains/plugin/declared/agent-adapter-v1-paired-grants.js';

const ops = [
  'describe',
  'detect',
  'openSession',
  'startTurn',
  'cancel',
  'release',
] as AgentAdapterDeclaration['operations'];

const cases = [
  [
    'agent-claude-code',
    'claude-code',
    'sha512-+eQA6quQQzKb7EACNmWBYX2eU5EzBPsnE6u5irFLVSrxc/Le3lFnezcjUbF0WL8N4Q6++rjjC8L9RX922XvzkA==',
    resolvePairedAgentAdapterV1Grant,
  ],
  [
    'agent-codex',
    'codex',
    'sha512-/YBb6y2khZ2y8I/v7iMH4iDND0jd6+nImOLBwLdaamTVIerOOLxMtSxAajgam6sYhE4xw9wL//YsarATXfZ5vg==',
    resolveCodexScopedV1Grant,
  ],
  [
    'agent-opencode',
    'opencode',
    'sha512-aNjrwoFJgRZhkWJsvqmtmYCBeLhChjF7/G+Z/7HCEXIgAwqJPPEvcra9SGqNrZ59MbBeGXIp4VrL/VEp5KBU6g==',
    resolvePairedAgentAdapterV1Grant,
  ],
  [
    'agent-kimi',
    'kimi',
    'sha512-QIdp2St30y/uCDD+leBAE7D/Wzw74WsDVMThM8CuaJ0FY0ConhFjC7eeWqFsNNUryqizo+WSXYHWZzZLUPDgTA==',
    resolveKimiV1Grant,
  ],
  ['agent-agy', 'agy', agyMcpAdapterDigest, resolveAgyNativeV1Grant],
] as const;

test('native V1 providers resolve only their paired identities', () => {
  for (const [name, id, digest, resolve] of cases) {
    const pluginId = 'official.' + name;
    const packageName = '@clowder-ai/' + name;
    const instance = { pluginId, pluginInstanceId: id, packageDigest: digest };
    const record = {
      pluginId,
      packageDigest: digest,
      provenance: { kind: 'local-archive' as const, packageName },
    };
    const admission = { instance, packageRecord: record } as Parameters<ResolveAgentAdapterV1Grant>[0];
    const declaration = { id, protocolVersion: 1 as const, operations: ops };
    const resolved = resolve(admission, declaration);
    assert.ok(resolved, name);
    assert.equal(
      resolve(
        {
          ...admission,
          instance: { ...instance, packageDigest: 'unknown' },
          packageRecord: { ...admission.packageRecord, packageDigest: 'unknown' },
        },
        declaration,
      ),
      undefined,
      name,
    );
    assert.equal(resolve(admission, { ...declaration, id: 'unrelated' }), undefined, name);
    if (id === 'agy') assert.equal(resolved.sessionLifetime, 'turn');
  }
});
