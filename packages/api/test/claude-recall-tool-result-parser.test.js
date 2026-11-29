/**
 * Claude `user` events carry the tool results. Until this contract existed the
 * parser dropped every one of them, so the recall ledger never saw a result
 * from a Claude cat and every search was displayed as "result not recorded".
 *
 * Scope (deliberate): only the recall lookup tools surface a `tool_result`.
 * Other tools' results (Bash, Read, post_message...) would wake consumers that
 * have never run for Claude — callback-post confirmation, ball-to-operator signals,
 * the tool-step display — and need their own verification.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

const { transformClaudeEvent } = await import('../dist/domains/cats/services/agents/providers/claude-ndjson-parser.js');
const { deriveToolEventResultSummary } = await import(
  '../dist/domains/cats/services/tool-usage/derive-result-summary.js'
);
const { formatRecallMeta } = await import('@cat-cafe/shared');

const CAT = 'opus';
const SEARCH = 'mcp__cat-cafe-memory__cat_cafe_search_evidence';

function makeStreamState() {
  return {
    currentMessageId: undefined,
    partialTextMessageIds: new Set(),
    lastTurnInputTokens: undefined,
    thinkingBuffer: '',
  };
}

function toolUse(id, name, input = {}) {
  return { type: 'assistant', message: { id: `msg-${id}`, content: [{ type: 'tool_use', id, name, input }] } };
}

function toolResultEvent(...blocks) {
  return {
    type: 'user',
    message: { role: 'user', content: blocks },
    parent_tool_use_id: null,
    session_id: 'sess',
    uuid: 'evt-uuid',
  };
}

function resultBlock(id, content, extra = {}) {
  return { type: 'tool_result', tool_use_id: id, content, ...extra };
}

const asList = (value) => (value === null ? [] : Array.isArray(value) ? value : [value]);

test('a search result pairs with its tool_use by id and surfaces as tool_result', () => {
  const state = makeStreamState();
  transformClaudeEvent(toolUse('toolu_1', SEARCH, { query: 'harness' }), CAT, state);

  const out = asList(
    transformClaudeEvent(toolResultEvent(resultBlock('toolu_1', 'Found 2 result(s) for "harness"')), CAT, state),
  );

  assert.equal(out.length, 1);
  assert.equal(out[0].type, 'tool_result');
  assert.equal(out[0].catId, CAT);
  assert.equal(out[0].toolUseId, 'toolu_1');
  assert.equal(out[0].toolName, SEARCH);
  assert.equal(out[0].toolResultStatus, 'ok');
  assert.equal(out[0].content, 'Found 2 result(s) for "harness"');
});

test('block-array content is joined so a trailing recall-meta block still parses as counted', () => {
  const state = makeStreamState();
  transformClaudeEvent(toolUse('toolu_2', SEARCH, { query: 'q' }), CAT, state);
  const meta = formatRecallMeta({ resultStatus: 'counted', resultCount: 5 });

  const [result] = asList(
    transformClaudeEvent(
      toolResultEvent(
        resultBlock('toolu_2', [
          { type: 'text', text: '🔎 Find for "q": docs → ok (5 result(s))' },
          { type: 'image', source: { type: 'base64', data: 'AAAA' } },
          { type: 'text', text: meta },
        ]),
      ),
      CAT,
      state,
    ),
  );

  assert.equal(result.content, `🔎 Find for "q": docs → ok (5 result(s))\n${meta}`);
  const summary = deriveToolEventResultSummary('search_evidence', result);
  assert.equal(summary.resultStatus, 'counted');
  assert.equal(summary.resultCount, 5);
});

test('is_error maps to an explicit error status instead of being guessed from the text', () => {
  const state = makeStreamState();
  transformClaudeEvent(toolUse('toolu_3', SEARCH, { query: 'q' }), CAT, state);

  const [result] = asList(
    transformClaudeEvent(
      toolResultEvent(resultBlock('toolu_3', 'MCP error -32001: Request timed out', { is_error: true })),
      CAT,
      state,
    ),
  );

  assert.equal(result.toolResultStatus, 'error');
  const summary = deriveToolEventResultSummary('search_evidence', result);
  assert.equal(summary.resultStatus, 'error');
  assert.equal(summary.resultCount, null);
});

test('legacy normalized graph_resolve and list_recent remain recall lookups', () => {
  const state = makeStreamState();
  // F332 F2 retired the MCP wire tools; observability still recognizes the normalized names via isRecallLookupTool.
  transformClaudeEvent(toolUse('toolu_g', 'graph_resolve', { query: 'F1' }), CAT, state);
  transformClaudeEvent(toolUse('toolu_l', 'list_recent', {}), CAT, state);

  const out = asList(
    transformClaudeEvent(toolResultEvent(resultBlock('toolu_g', 'g'), resultBlock('toolu_l', 'l')), CAT, state),
  );

  assert.deepEqual(
    out.map((m) => m.toolUseId),
    ['toolu_g', 'toolu_l'],
  );
});

test('results of other tools stay unsurfaced (scoped release) and do not disturb pairing', () => {
  const state = makeStreamState();
  transformClaudeEvent(toolUse('toolu_bash', 'Bash', { command: 'ls' }), CAT, state);
  transformClaudeEvent(toolUse('toolu_read', 'Read', { file_path: '/x' }), CAT, state);
  transformClaudeEvent(
    toolUse('toolu_post', 'mcp__cat-cafe-collab__cat_cafe_post_message', { content: 'hi' }),
    CAT,
    state,
  );
  transformClaudeEvent(toolUse('toolu_s', SEARCH, { query: 'q' }), CAT, state);

  assert.equal(
    transformClaudeEvent(toolResultEvent(resultBlock('toolu_bash', 'out', { is_error: false })), CAT, state),
    null,
  );
  assert.equal(transformClaudeEvent(toolResultEvent(resultBlock('toolu_read', '1\tline')), CAT, state), null);
  assert.equal(transformClaudeEvent(toolResultEvent(resultBlock('toolu_post', '{"status":"ok"}')), CAT, state), null);

  const out = asList(transformClaudeEvent(toolResultEvent(resultBlock('toolu_s', 'ok')), CAT, state));
  assert.equal(out.length, 1);
  assert.equal(out[0].toolUseId, 'toolu_s');
});

test('a mixed user event surfaces only its recall results', () => {
  const state = makeStreamState();
  transformClaudeEvent(toolUse('toolu_bash', 'Bash'), CAT, state);
  transformClaudeEvent(toolUse('toolu_s', SEARCH, { query: 'q' }), CAT, state);

  const out = asList(
    transformClaudeEvent(toolResultEvent(resultBlock('toolu_bash', 'x'), resultBlock('toolu_s', 'y')), CAT, state),
  );

  assert.deepEqual(
    out.map((m) => m.toolUseId),
    ['toolu_s'],
  );
});

test('a result whose tool_use was never observed is not guessed into a recall result', () => {
  assert.equal(transformClaudeEvent(toolResultEvent(resultBlock('toolu_unknown', 'x')), CAT, makeStreamState()), null);
});

test('a replayed result for the same id is surfaced once', () => {
  const state = makeStreamState();
  transformClaudeEvent(toolUse('toolu_r', SEARCH, { query: 'q' }), CAT, state);
  const event = toolResultEvent(resultBlock('toolu_r', 'x'));

  assert.equal(asList(transformClaudeEvent(event, CAT, state)).length, 1);
  assert.equal(transformClaudeEvent(event, CAT, state), null);
});

test('user events without tool results stay silent', () => {
  const state = makeStreamState();
  assert.equal(transformClaudeEvent({ type: 'user', message: { role: 'user', content: 'hello' } }, CAT, state), null);
  assert.equal(
    transformClaudeEvent(
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } },
      CAT,
      state,
    ),
    null,
  );
});
