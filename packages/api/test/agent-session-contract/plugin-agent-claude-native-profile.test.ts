import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { createClaudeSdkTransport } from '../../src/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-sdk-transport.js';
import { officialAgentArchiveFixture } from '../helpers/official-agent-archive-fixture.js';

test('native profile transport requires the verified Claude SDK archive', () => {
  const { admission, declaration } = officialAgentArchiveFixture('official.agent-claude-code', 'claude-sdk');
  const invoke = async () => assert.fail('Detection must not execute the worker');
  const resolve = createClaudeSdkTransport({ owner: 'private-owner' });
  assert.equal(resolve(admission, declaration, invoke)?.windowsProviderHosts, true);
  for (const provenance of [
    { kind: 'local-directory' as const },
    { kind: 'local-archive' as const, packageName: '@clowder-ai/agent-claude-code' },
    { ...admission.packageRecord.provenance, catalogId: 'untrusted.agent-claude-code' },
  ]) {
    assert.equal(
      resolve({ ...admission, packageRecord: { ...admission.packageRecord, provenance } }, declaration, invoke),
      undefined,
    );
  }
});
