import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WatcherTokenUsage } from '../dist/domains/cats/services/agents/providers/CodexAppServerWatcherUsage.js';
import { watcherDailyRows } from '../dist/domains/concierge/watcher/watcher-daily.js';
import { memberWorld } from './helpers/watcher-member-world.js';

const fields = [
  ['inputTokens', 'inputTokens', 'input_tokens'],
  ['outputTokens', 'outputTokens', 'output_tokens'],
  ['cachedInputTokens', 'cacheReadTokens', 'cached_input_tokens'],
];
const message = (delta, tracker, i, at) => ({
  type: 'agent_loop',
  usageObservation: {
    observationId: `turn:${i}`,
    observedAt: Date.parse(at),
    usage: {
      ...(delta.input_tokens === undefined ? {} : { inputTokens: delta.input_tokens }),
      ...(delta.output_tokens === undefined ? {} : { outputTokens: delta.output_tokens }),
      ...(delta.cached_input_tokens === undefined ? {} : { cacheReadTokens: delta.cached_input_tokens }),
      partialFields: tracker.partialFields(),
      cacheRatioEligible: tracker.ratioEligible(),
    },
  },
});
const day = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
for (const scenario of ['missing-before-midnight', 'missing-after-midnight', 'same-day']) {
  for (const [missing, metric, totalKey] of fields) {
    test(`${missing} recovery: ${scenario}, invocation totals and daily gaps stay separate`, async () => {
      const tracker = new WatcherTokenUsage();
      const updates = [110, 120, 130].map((total, i) => {
        const event = {
          total: { inputTokens: total, outputTokens: total / 10, cachedInputTokens: total / 2 },
          last: { inputTokens: 10, outputTokens: 1, cachedInputTokens: 5 },
        };
        if (i === 1) {
          delete event.total[missing];
          delete event.last[missing];
        }
        // Cache spans the previous update; the recovered input spans two updates.
        if (missing === 'inputTokens' && i === 2) event.total.cachedInputTokens = 70;
        return event;
      });
      const times =
        scenario === 'same-day'
          ? ['07:59:55', '07:59:56', '07:59:57']
          : ['07:59:58', scenario === 'missing-before-midnight' ? '07:59:59' : '08:00:00', '08:00:01'];
      const observations = updates.map((update, i) =>
        message(tracker.observe(update), tracker, i, `2026-11-23T${times[i]}Z`),
      );
      const unit = metric === 'inputTokens' ? 10 : metric === 'outputTokens' ? 1 : 5;
      assert.equal(tracker.value()[totalKey], unit * 3);
      assert.deepEqual(tracker.aggregatePartialFields(), [], 'the invocation may be fully reconstructed');
      assert.ok(
        observations[2].usageObservation.usage.partialFields.includes(metric),
        'the recovery observation still crosses a gap',
      );
      if (scenario === 'same-day') {
        const next = {
          total: { inputTokens: 140, outputTokens: 14, cachedInputTokens: missing === 'inputTokens' ? 75 : 70 },
          last: { inputTokens: 10, outputTokens: 1, cachedInputTokens: 5 },
        };
        observations.push(message(tracker.observe(next), tracker, 3, '2026-11-23T08:00:01Z'));
        assert.deepEqual(
          observations[3].usageObservation.usage.partialFields,
          [],
          'subsequent proven intervals recover normally',
        );
      }
      const world = await memberWorld(() => [...observations, { type: 'done' }]);
      const result = await world.run();
      const execution = await world.executions.get(result.invocationId);
      const [whole] = watcherDailyRows([execution]);
      assert.ok(whole.knownTotals[metric] <= tracker.value()[totalKey]);
      const days = ['2026-11-22', '2026-11-23'].map(
        (selectedDay) => watcherDailyRows([execution], (at) => day.format(at) === selectedDay)[0],
      );
      assert.equal(days[0].knownTotals[metric], unit * (scenario === 'same-day' ? 2 : 1));
      assert.equal(days[1].knownTotals[metric], unit);
      assert.equal(days[0][metric], scenario === 'missing-after-midnight' ? unit : null);
      assert.equal(
        days[1][metric],
        scenario === 'same-day' ? unit : null,
        'restoration keeps its day partial; a later clean day recovers',
      );
      if (missing === 'inputTokens' && scenario !== 'same-day') {
        assert.deepEqual(
          days[1].cacheRatio,
          { inputTokens: 0, cacheReadTokens: 0, samples: 0 },
          'different spans are not a cache cohort',
        );
      }
    });
  }
}

test('unidentified last-only updates retain the maximum proven bound rather than multiplying repeated snapshots', () => {
  const tracker = new WatcherTokenUsage();
  assert.deepEqual(tracker.observe({ last: { inputTokens: 1500, outputTokens: 60 } }), {
    input_tokens: 1500,
    output_tokens: 60,
  });
  assert.equal(tracker.observe({ last: { inputTokens: 1500, outputTokens: 60 } }), undefined);
  assert.deepEqual(tracker.observe({ last: { inputTokens: 1400, outputTokens: 80 } }), {
    input_tokens: 0,
    output_tokens: 20,
  });
  assert.deepEqual(tracker.knownValue(), { input_tokens: 1500, output_tokens: 80 });
  assert.equal(tracker.value(), undefined);
  assert.deepEqual(tracker.partialFields(), ['inputTokens', 'outputTokens', 'cacheReadTokens']);
});

test('a restored counter regression keeps previously reported bounds but never restores full billing or a cache ratio', () => {
  const tracker = new WatcherTokenUsage();
  tracker.observe({
    total: { inputTokens: 110, cachedInputTokens: 55 },
    last: { inputTokens: 10, cachedInputTokens: 5 },
  });
  tracker.observe({ total: { inputTokens: 120 }, last: { inputTokens: 10 } });
  assert.deepEqual(
    tracker.observe({
      total: { inputTokens: 130, cachedInputTokens: 50 },
      last: { inputTokens: 10, cachedInputTokens: 5 },
    }),
    {},
  );
  assert.equal(tracker.value(), undefined);
  assert.deepEqual(tracker.knownValue(), { input_tokens: 20, cached_input_tokens: 5 });
  assert.equal(tracker.ratioEligible(), false);
});
