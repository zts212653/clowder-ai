import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freezeL0Input, L0_COMPILER_VERSION } from '@cat-cafe/shared/l0-input';
import { compileL0ViaSubprocess } from '../dist/domains/cats/services/agents/providers/l0-compiler.js';

test('Codex role snapshots compile concurrently without sharing instructions across members', async () => {
  const members = ['codex', 'codex-sol'];
  const inputs = members.map((catId) =>
    freezeL0Input({
      schemaVersion: 1,
      compilerVersion: L0_COMPILER_VERSION,
      catId,
      projection: 'owner',
      template: '{{IDENTITY_BLOCK}}',
      sections: {},
      variables: { IDENTITY_BLOCK: `captured identity for ${catId}` },
    }),
  );
  const compiled = await Promise.all(
    inputs.map((frozenInput) =>
      compileL0ViaSubprocess({ catId: frozenInput.catId, frozenInput, requireFrozenInput: true }),
    ),
  );
  assert.deepEqual(
    compiled.map((value) => value.trim()),
    members.map((id) => `captured identity for ${id}`),
  );
  await assert.rejects(
    compileL0ViaSubprocess({ catId: members[0], requireFrozenInput: true }),
    /Frozen L0 input is required/,
  );
  await assert.rejects(
    compileL0ViaSubprocess({ catId: members[0], frozenInput: inputs[1], requireFrozenInput: true }),
    /does not match the invocation member/,
  );
});
