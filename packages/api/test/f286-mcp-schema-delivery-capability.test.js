import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const modulePromise = import('../dist/scripts/f286-schema-delivery/probe.js');

const SHA_A = `sha256:${'a'.repeat(64)}`;
const SHA_B = `sha256:${'b'.repeat(64)}`;

function subject(overrides = {}) {
  return {
    provider: 'openai',
    carrier: 'app_server',
    modelFamily: 'gpt-5.6-sol',
    hostVersion: '0.149.1',
    configDigest: SHA_A,
    profileId: 'full',
    ...overrides,
  };
}

function attestation(overrides = {}) {
  return {
    v: 1,
    subject: subject(),
    deliveryMode: 'catalog-deferred',
    discoverySurface: 'host-catalog',
    evidence: {
      kind: 'host-probe',
      ref: 'docs/research/2026-08-29-f286-phase-d-natural-experiment.md#codex-catalog-probe',
    },
    fixtureRevision: 'f286-schema-delivery-v1',
    resultDigest: SHA_B,
    createdAt: '2026-08-29T16:00:00.000Z',
    ...overrides,
  };
}

describe('F286 MCP schema-delivery capability', () => {
  it('rejects raw schema, prompt, server inventory, and credential fields', async () => {
    const { mcpSchemaDeliveryCapabilityAttestationSchema } = await modulePromise;
    for (const forbidden of [
      { rawSchemas: [{ name: 'secret' }] },
      { prompt: 'hidden context' },
      { serverNames: ['cat-cafe-collab'] },
      { credential: 'token' },
    ]) {
      assert.throws(() => mcpSchemaDeliveryCapabilityAttestationSchema.parse({ ...attestation(), ...forbidden }));
    }
  });

  it('memoizes one bounded host-version probe per executable', async () => {
    const { createMemoizedHostVersionProbe } = await modulePromise;
    let calls = 0;
    const probe = createMemoizedHostVersionProbe((command) => {
      calls += 1;
      return command === 'codex' ? 'codex-cli 0.149.1\n' : '2.1.247 (Claude Code)\n';
    });

    assert.equal(await probe('codex'), '0.149.1');
    assert.equal(await probe('codex'), '0.149.1');
    assert.equal(await probe('claude'), '2.1.247');
    assert.equal(calls, 2);

    const runtimeVersion = createMemoizedHostVersionProbe(() => 'v22.14.0\n');
    assert.equal(
      await runtimeVersion('node-wrapper'),
      undefined,
      'must not misidentify a wrapper runtime as the provider CLI',
    );
  });

  it('persists one immutable evidence subject and refuses a conflicting overwrite', async () => {
    const { persistMcpSchemaDeliveryAttestation } = await modulePromise;
    const dir = mkdtempSync(join(tmpdir(), 'f286-attestation-'));
    const path = join(dir, 'attestation.json');
    const first = persistMcpSchemaDeliveryAttestation(path, attestation());
    const second = persistMcpSchemaDeliveryAttestation(path, attestation());

    assert.equal(first.digest, second.digest);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), attestation());
    assert.throws(
      () => persistMcpSchemaDeliveryAttestation(path, attestation({ resultDigest: SHA_A })),
      /attestation_conflicting_subject/,
    );
  });
});
