import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CANONICAL_TOOL_REGISTRY } from '../src/canonical-server-tools.js';
import { assertReviewedTransfer, projectReviewedTools, verifyReviewedTools } from '../src/reviewed-tool-surface.js';
import type { McpSurfaceSnapshot } from '../src/tool-governance-snapshot.js';

const baseline: McpSurfaceSnapshot = JSON.parse(
  readFileSync(new URL('../governance/mcp-surface-baseline.json', import.meta.url), 'utf8'),
);
const reviewed = baseline.tools.filter((tool) => tool.implementationRef.startsWith('bundle:'));
const hostNames = CANONICAL_TOOL_REGISTRY.map((tool) => tool.name);

test('the offline contract is pinned to the reviewed bundle and has no permanent registration', () => {
  assert.ok(reviewed.length > 0);
  verifyReviewedTools(reviewed, hostNames);
  assertReviewedTransfer(reviewed, baseline.tools);
  assert.throws(() => verifyReviewedTools([], hostNames), /digest/);
  assert.throws(() => verifyReviewedTools(reviewed.slice(1), hostNames), /digest/);
  assert.throws(() => verifyReviewedTools([...reviewed, reviewed[0]], []), /Duplicate/);
  assert.throws(() => verifyReviewedTools(reviewed, [reviewed[0].name]), /Duplicate/);
  for (const patch of [{ description: 'stale' }, { protectedImplementationDigest: 'other' }, { inputSchema: {} }]) {
    assert.throws(() => verifyReviewedTools([{ ...reviewed[0], ...patch }, ...reviewed.slice(1)], []), /digest/);
  }
});

test('a bundle transfer cannot add tools, widen access, or change the protected protocol', () => {
  const [tool] = baseline.tools;
  assert.throws(() => assertReviewedTransfer([tool], []), /Unprotected/);
  for (const patch of [{ runtimeProfiles: [] }, { inputSchema: {} }, { annotations: {} }, { actions: [] }]) {
    assert.throws(() => assertReviewedTransfer([{ ...tool, ...patch } as typeof tool], [tool]), /drift/);
  }
  assertReviewedTransfer([{ ...tool, implementationRef: 'moved', description: 'updated location' }], [tool]);
});

test('a release export rejects duplicate names and handlers detached from their binding', () => {
  const [tool] = CANONICAL_TOOL_REGISTRY;
  assert.throws(() => projectReviewedTools([tool, tool]), /Duplicate/);
  assert.throws(() => projectReviewedTools([{ ...tool, handler: async () => null }]), /binding/);
});
