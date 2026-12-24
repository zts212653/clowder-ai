import assert from "node:assert/strict";
import test from "node:test";
import { createTopicRefreshCoalescer } from "../src/lib/topicRefreshCoalescer.ts";

test("createTopicRefreshCoalescer: concurrent triggers share one request and collapse bursts into a single trailing refresh", async () => {
  let calls = 0;
  let releaseFirst: (() => void) | null = null;
  let releaseFirstFailure: ((err: unknown) => void) | null = null;
  const coalescer = createTopicRefreshCoalescer(async (failures) => {
    calls += 1;
    if (calls === 1) {
      await new Promise<void>((resolve, reject) => {
        releaseFirst = resolve;
        releaseFirstFailure = reject;
      }).catch((err) => {
        for (const onFailure of failures) onFailure?.(err);
      });
    }
  });

  // Three rapid triggers while the first request is in flight.
  const p1 = coalescer();
  const p2 = coalescer();
  const p3 = coalescer();
  assert.equal(calls, 1, "only one request should be in flight");

  releaseFirst?.();
  await Promise.all([p1, p2, p3]);
  assert.equal(calls, 2, "burst should collapse into exactly one trailing refresh");

  // After settling, a new trigger starts a fresh request.
  await coalescer();
  assert.equal(calls, 3);
});

test("createTopicRefreshCoalescer: preserves each caller's onFailure callback when the joined refresh fails", async () => {
  const errors: unknown[] = [];
  let attempts = 0;
  const coalescer = createTopicRefreshCoalescer(async (failures) => {
    attempts += 1;
    if (attempts <= 2) {
      const err = new Error(`boom-${attempts}`);
      for (const onFailure of failures) onFailure?.(err);
    }
  });

  const first = coalescer((e) => errors.push(["first", e]));
  const second = coalescer((e) => errors.push(["second", e]));
  await Promise.all([first, second]);

  // Attempt 1 (original request) failed -> first's callback. Attempt 2 (trailing refresh) also
  // failed -> both first's and second's callbacks fire for the refresh they joined.
  assert.equal(attempts, 2);
  assert.deepEqual(
    errors.map(([who]) => who),
    ["first", "first", "second"],
  );
  assert.ok((errors[0] as [string, Error])[1] instanceof Error);
});

test("createTopicRefreshCoalescer: sequential awaits do not coalesce", async () => {
  let calls = 0;
  const coalescer = createTopicRefreshCoalescer(async () => {
    calls += 1;
  });
  await coalescer();
  await coalescer();
  assert.equal(calls, 2);
});
