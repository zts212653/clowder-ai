import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  projectRawTranscriptPage,
  SESSION_EVENT_RESPONSE_MAX_CHARS,
  sliceTranscriptEvent,
} from '../dist/routes/session-transcript-response.js';

function event(eventNo, content = '') {
  return {
    v: 1,
    t: 1000 + eventNo,
    threadId: 'replay-budget-thread',
    catId: 'codex',
    sessionId: 'replay-budget-session',
    cliSessionId: 'cli-fixture',
    eventNo,
    event: { type: 'text', content },
  };
}

test('raw page budgets the continuation cursor when truncating the final reader page', () => {
  const first = event(224);
  const second = event(225);
  const envelope = JSON.stringify({ events: [first, second], total: 227 }).length;
  second.event.content = 'x'.repeat(SESSION_EVENT_RESPONSE_MAX_CHARS - envelope - 8);
  const events = [first, second, event(226, 'following event')];

  const page = projectRawTranscriptPage({ events, total: 227 }, 'replay-budget-session');
  assert.ok(JSON.stringify(page).length <= SESSION_EVENT_RESPONSE_MAX_CHARS);
  assert.equal(page.events[0].eventNo, 224);
  assert.equal(page.nextCursor.eventNo, 225);
});

test('budgeted pagination preserves exact event numbers with no gaps or duplicates', () => {
  const events = [event(224, 'x'.repeat(14_000)), event(225, 'y'.repeat(14_000)), event(226, 'end')];
  const received = [];
  let cursor = 224;
  do {
    const page = projectRawTranscriptPage(
      { events: events.filter((entry) => entry.eventNo >= cursor), total: events.length },
      'replay-budget-session',
    );
    assert.ok(JSON.stringify(page).length <= SESSION_EVENT_RESPONSE_MAX_CHARS);
    received.push(...page.events);
    cursor = page.nextCursor?.eventNo;
  } while (cursor !== undefined);
  assert.deepEqual(received, events);
});

test('oversized events retain an exact source drill and upstream continuation', () => {
  const oversized = event(99, 'x'.repeat(40_000));
  const page = projectRawTranscriptPage(
    { events: [oversized], total: 101, nextCursor: { eventNo: 100 } },
    'replay-budget-session',
  );
  assert.ok(JSON.stringify(page).length <= SESSION_EVENT_RESPONSE_MAX_CHARS);
  assert.equal(page.events[0].oversized, true);
  assert.deepEqual(page.events[0].drillDown.args, {
    sessionId: 'replay-budget-session',
    cursor: 99,
    limit: 1,
    view: 'raw',
    charOffset: 0,
  });
  assert.deepEqual(page.nextCursor, { eventNo: 100 });
  let content = '';
  let offset = 0;
  do {
    const slice = sliceTranscriptEvent(oversized, offset);
    content += slice.eventSlice;
    offset = slice.nextCharOffset;
  } while (offset !== undefined);
  assert.equal(content, JSON.stringify(oversized.event));
});
