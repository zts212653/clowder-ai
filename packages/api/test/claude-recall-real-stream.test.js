/**
 * Real Claude CLI stream → recall ledger, end to end.
 *
 * Fixture: `fixtures/claude-stream-json/recall-five-searches.ndjson` is the raw
 * stream of invocation 3a5ebf6d (2026-11-24, an Opus cat's birthday thread, five
 * search_evidence calls plus a Bash call between them). Envelopes are verbatim;
 * only result bodies were elided for size, and previewItems snippets cut to 40
 * characters. Every search returned a full result with a trailing recall-meta
 * (counted 5/1/5/5/5), yet the panel showed "result not recorded" for all five,
 * because the Claude parser never turned the `user` events into tool results.
 *
 * This test drives the real service → route → ToolEventLog → correlator chain.
 * It replaces the old synthetic route-parallel FIFO scenario that handed the
 * route a hand-made nameless tool_result no Claude channel produces.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ensureFakeCliOnPath } from './helpers/fake-cli-path.js';
import {
  buildFakeL0Compiler,
  collect,
  createMockProcess,
  createMockSpawnFn,
  emitEvents,
} from './helpers/provider-archive-test-helpers.js';
import { EXPECTED_RECALL_COUNTS, RECALL_FIXTURE_EVENTS, recallEventsFor } from './helpers/recall-ledger-harness.js';

ensureFakeCliOnPath('claude');

const { ClaudeAgentService } = await import('../dist/domains/cats/services/agents/providers/ClaudeAgentService.js');

async function runRealCliService() {
  const proc = createMockProcess();
  const service = new ClaudeAgentService({
    catId: 'opus',
    spawnFn: createMockSpawnFn(proc),
    model: 'claude-test-model',
    l0CompilerFn: buildFakeL0Compiler(),
  });
  const run = collect(service.invoke('hi'));
  await emitEvents(proc, RECALL_FIXTURE_EVENTS);
  return run;
}

describe('real Claude stream → recall_events', () => {
  it('the CLI service surfaces the five search results and keeps Bash results back', async () => {
    const messages = await runRealCliService();
    const results = messages.filter((m) => m.type === 'tool_result');
    assert.equal(results.length, 5, 'one tool_result per search; the Bash result stays unsurfaced');
    assert.ok(results.every((m) => m.toolName === 'mcp__cat-cafe-memory__cat_cafe_search_evidence'));
    assert.ok(results.every((m) => typeof m.toolUseId === 'string' && m.toolUseId.startsWith('toolu_')));
    assert.equal(messages.filter((m) => m.type === 'tool_use').length, 6);
  });

  for (const [name, routeModule, routeExport] of [
    ['serial', 'route-serial', 'routeSerial'],
    ['parallel', 'route-parallel', 'routeParallel'],
  ]) {
    it(`${name} route records every search as counted with its own hit count`, async () => {
      const rows = await recallEventsFor(routeModule, routeExport, await runRealCliService());

      assert.equal(rows.length, 5);
      assert.deepEqual(
        rows.map((row) => row.result_status),
        Array(5).fill('counted'),
      );
      // Pairing is by tool_use_id: each query keeps the count its own result reported,
      // not the count of whatever result happened to arrive first.
      assert.deepEqual(new Map(rows.map((row) => [row.query, row.result_count])), EXPECTED_RECALL_COUNTS);
      assert.deepEqual(rows.map((row) => row.result_count).sort(), [1, 5, 5, 5, 5]);
    });
  }
});
