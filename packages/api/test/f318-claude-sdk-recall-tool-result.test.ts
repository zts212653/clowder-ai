/**
 * The SDK channel shares the Claude parser with the CLI, but it feeds it from
 * its own query loop. This runs the same real five-search stream through
 * ClaudeSdkAgentService and the real route + recall ledger, so the second
 * channel is covered by its own entry point rather than by inference.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import { ClaudeSdkAgentService } from '../src/domains/cats/services/agents/providers/ClaudeSdkAgentService.js';
import { claudeSdkRuntimeFixture } from './helpers/claude-sdk-runtime-fixture.js';
import { EXPECTED_RECALL_COUNTS, RECALL_FIXTURE_EVENTS, recallEventsFor } from './helpers/recall-ledger-harness.js';

type RawEvent = { type?: string; subtype?: string } & Record<string, unknown>;
type RecallRow = { query: string; result_status: string; result_count: number | null };

async function runSdkService() {
  const raw = RECALL_FIXTURE_EVENTS as RawEvent[];
  let input: AsyncIterator<unknown>;
  const queryFn = ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    input = prompt[Symbol.asyncIterator]();
    return {
      async *[Symbol.asyncIterator]() {
        const first = (await input.next()).value as { uuid: string };
        for (const event of raw) {
          if (event.type === 'result') {
            yield { ...event, terminal_reason: 'completed', user_message_uuids: [first.uuid], queued_turn_count: 0 };
          } else {
            yield event;
          }
        }
        yield { type: 'system', subtype: 'session_state_changed', state: 'idle' };
      },
      close() {},
    };
  };
  const service = new ClaudeSdkAgentService({
    runtimeResolver: claudeSdkRuntimeFixture,
    catId: createCatId('opus'),
    model: 'claude-opus-4-6',
    queryFn,
    l0CompilerFn: async () => 'identity',
    mcpServerPath: '',
  });
  const output: Array<Record<string, unknown>> = [];
  for await (const event of service.invoke('develop', { workingDirectory: '/tmp' })) {
    output.push(event as unknown as Record<string, unknown>);
  }
  return output;
}

test('SDK channel surfaces the five search results from the real stream', async () => {
  const output = await runSdkService();
  const results = output.filter((m) => m.type === 'tool_result');
  assert.equal(results.length, 5);
  assert.ok(results.every((m) => m.toolName === 'mcp__cat-cafe-memory__cat_cafe_search_evidence'));
  assert.equal(output.filter((m) => m.type === 'error').length, 0);
});

for (const [name, routeModule, routeExport] of [
  ['serial', 'route-serial', 'routeSerial'],
  ['parallel', 'route-parallel', 'routeParallel'],
] as const) {
  test(`SDK channel through the ${name} route records every search as counted`, async () => {
    const rows = (await recallEventsFor(routeModule, routeExport, await runSdkService())) as RecallRow[];

    assert.deepEqual(
      rows.map((row) => row.result_status),
      Array(5).fill('counted'),
    );
    assert.deepEqual(new Map(rows.map((row) => [row.query, row.result_count])), EXPECTED_RECALL_COUNTS);
  });
}
