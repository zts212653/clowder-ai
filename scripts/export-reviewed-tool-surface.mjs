// Release builds only. Use the Host byte verifier without starting HTTP, registering routes or reading user state.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadReviewedContributions } from '../packages/api/dist/reviewed-contributions.js';
import { CANONICAL_TOOL_REGISTRY } from '../packages/mcp-server/dist/canonical-server-tools.js';
import {
  projectReviewedTools,
  reviewedSurfaceDigest,
  verifyReviewedTools,
} from '../packages/mcp-server/dist/reviewed-tool-surface.js';

const activation = new AbortController();
const pair = await loadReviewedContributions(
  {
    activationSignal: () => activation.signal,
    isReady: () => !activation.signal.aborted,
  },
  console,
);
const contribution = pair.tools();
if (!contribution) throw new Error('Both pinned release bundles are required for an export');
const entries = projectReviewedTools(contribution.tools);
const approvals = pair.approvals();
const producerIds = JSON.parse(
  await readFile(new URL('../packages/api/governance/reviewed-approval-producers.json', import.meta.url), 'utf8'),
);
assert.deepEqual(Object.keys(approvals).sort(), producerIds);
for (const id of producerIds) assert.equal(approvals[id].available(), true);
activation.abort();
for (const id of producerIds) assert.equal(approvals[id].available(), false);
assert.equal(pair.tools(), undefined);
assert.equal(contribution.current(), false);
process.stderr.write(`Reviewed approval producers: ${producerIds.length}\n`);
process.stderr.write(`Reviewed MCP tools: ${entries.length}, digest: ${reviewedSurfaceDigest(entries)}\n`);
verifyReviewedTools(
  entries,
  CANONICAL_TOOL_REGISTRY.map((tool) => tool.name),
);
process.stdout.write(JSON.stringify(entries));
