import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { transformOpenCodeEvent } from '../dist/domains/cats/services/agents/providers/opencode-event-transform.js';

function makeText(ts, text, sessionID = 'ses_ralph') {
  return {
    type: 'text',
    timestamp: ts,
    sessionID,
    part: { type: 'text', text, time: { start: ts, end: ts } },
  };
}

function makeStepFinish(ts, tokens = 5000, sessionID = 'ses_ralph') {
  return {
    type: 'step_finish',
    timestamp: ts,
    sessionID,
    part: { type: 'step-finish', reason: 'stop', cost: 0.01, tokens: { total: tokens } },
  };
}

describe('OpenCode legacy telemetry projection', () => {
  test('OMOC context management: high token counts surface in step_finish telemetry (clowder#915)', () => {
    // OMOC adds ~12K system prompt tokens, so step_finish often shows 36K+ total.
    // Pre-clowder#915 this was discarded; post-fix it must surface so handoff fires.
    const highTokenFinish = makeStepFinish(5000, 36937);
    const result = transformOpenCodeEvent(highTokenFinish, 'opencode');

    assert.ok(result, 'step_finish with token data must emit a message (clowder#915)');
    assert.strictEqual(result.type, 'agent_loop');
    assert.ok(result.metadata?.usage);
    // makeStepFinish helper only sets tokens.total — assert on totalTokens (Gemini-style fallback path)
    assert.strictEqual(result.metadata.usage.totalTokens, 36937);
    assert.strictEqual(result.metadata.usage.costUsd, 0.01);
  });

  // ── Context warning: if opencode emits a text warning, it passes through ──

  test('context warning text passes through as regular text message', () => {
    // OMOC Context management may emit warnings at 70% usage
    const warningText = makeText(6000, '⚠️ Context usage at 72%. Consider compacting soon.');
    const result = transformOpenCodeEvent(warningText, 'opencode');

    assert.ok(result);
    assert.strictEqual(result.type, 'text');
    assert.ok(result.content.includes('Context usage'));
  });
});
