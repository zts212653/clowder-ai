import assert from "node:assert/strict";
import test from "node:test";
import { createTopicRefreshCoalescer } from "../src/lib/topicRefreshCoalescer.ts";

test("createTopicRefreshCoalescer: concurrent triggers share one request and collapse bursts into a single trailing refresh", async () => {
  let calls = 0;
  let releaseFirst: (() => void) | null = null;
  const coalescer = createTopicRefreshCoalescer(async () => {
    calls += 1;
    if (calls === 1) {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
    }
  });

  // Three rapid triggers while the first request is in flight.
  const p1 = coalescer();
  const p2 = coalescer();
  const p3 = coalescer();
  assert.equal(calls, 1, "only one request should be in flight");

  releaseFirst?.();
  await p1;
  await Promise.all([p2, p3]);
  assert.equal(calls, 2, "burst should collapse into exactly one trailing refresh");

  // After settling, a new trigger starts a fresh request.
  await coalescer();
  assert.equal(calls, 3);
});

test("createTopicRefreshCoalescer: settles each round's callers independently and reports failures only to that round", async () => {
  const errors: Array<[string, unknown]> = [];
  const resolvers: Array<() => void> = [];
  let round = 0;
  const coalescer = createTopicRefreshCoalescer((failures) => {
    round += 1;
    const current = round;
    return new Promise<void>((resolve) => {
      resolvers[current - 1] = () => {
        if (current === 2) {
          const err = new Error("boom-trailing");
          for (const onFailure of failures) onFailure?.(err);
        }
        resolve();
      };
    });
  });

  const a = coalescer((err) => errors.push(["a", err]));
  const b = coalescer((err) => errors.push(["b", err]));
  assert.equal(round, 1);

  // Round 1 succeeds. A must settle immediately without waiting for B's trailing refresh.
  resolvers[0]();
  await a;
  assert.deepEqual(errors, []);
  assert.equal(round, 2, "B's trailing round should now be in flight");

  // C arrives during round 2 and joins round 3; it must not delay A or B.
  const c = coalescer((err) => errors.push(["c", err]));
  resolvers[1]();
  await b;
  assert.deepEqual(
    errors.map(([who]) => who),
    ["b"],
    "only the caller of the failed round gets its failure callback",
  );
  assert.equal(round, 3, "C's round should start after round 2 settles");

  resolvers[2]();
  await c;
  assert.deepEqual(
    errors.map(([who]) => who),
    ["b"],
  );
});

test("createTopicRefreshCoalescer: a thrown runOnce is reported to that round's callers and clears in-flight state", async () => {
  const errors: unknown[] = [];
  let calls = 0;
  const coalescer = createTopicRefreshCoalescer(async () => {
    calls += 1;
    if (calls === 1) throw new Error("driver-down");
  });

  const first = coalescer((err) => errors.push(err));
  const second = coalescer();
  await Promise.all([first, second]);

  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof Error);
  assert.equal(calls, 2, "the queued caller still gets its own follow-up round");

  // A later trigger must not be stuck behind the failed round.
  await coalescer();
  assert.equal(calls, 3);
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
