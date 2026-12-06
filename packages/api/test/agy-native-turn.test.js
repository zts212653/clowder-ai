import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const { summarizeAgyStreamJsonTurn } = await import(
  '../dist/domains/cats/services/agents/providers/agy-stream-json-parser.js'
);

test('recorded official CLI followups retain separate turns and non-cumulative usage', () => {
  for (const name of ['default', 'immediate']) {
    const events = readFileSync(new URL(`./fixtures/agy-stream-json/followup-${name}.ndjson`, import.meta.url), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((event) => event.event);
    const firstResult = events.findIndex((event) => event.event === 'result');
    const turns = [events.slice(0, firstResult + 1), events.slice(firstResult + 1)].map((events) =>
      summarizeAgyStreamJsonTurn(events.map(JSON.stringify)),
    );
    assert.equal(turns.length, 2);
    assert.deepEqual(
      turns.map((turn) => turn.outcome),
      ['ok', 'ok'],
    );
    assert.equal(turns[0].turnUsage.inputTokens, turns[0].usage.inputTokens);
    assert.equal(turns[1].turnUsage.inputTokens, turns[1].usage.inputTokens - turns[0].usage.inputTokens);
    assert.notEqual(turns[1].turnUsage.inputTokens, turns[1].usage.inputTokens);
    assert.match(turns[0].finalText, /A_DONE NONE/);
    assert.match(turns[1].finalText, /A_DONE PAPAYA/);
    assert.equal(turns[0].toolCalls.length, name === 'default' ? 1 : 2, 'A contains the recorded tools');
    assert.equal(turns[1].toolCalls.length, 0, 'A tool observations do not bleed into B');
  }
});
