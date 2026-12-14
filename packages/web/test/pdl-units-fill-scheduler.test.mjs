import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';

const source = await readFile(new URL('../public/pdl/library/stream.js', import.meta.url), 'utf8');
const units = source.slice(source.indexOf('const UNITS_FIRST'), source.indexOf('function unitsHtml('));

function fixture(hasScheduler = true) {
  const frames = [],
    tasks = [],
    timers = new Map(),
    renders = [];
  let timerId = 0;
  const context = createContext({
    window: hasScheduler ? { scheduler: { postTask: (run, { priority }) => tasks.push({ run, priority }) } } : {},
    ENGINE_PARTS: { deferUnitsFill: () => true },
    pdlTrack: (value) => value,
    settleHold: (promise) => promise,
    requestAnimationFrame: (run) => frames.push(run),
    setTimeout: (run, delay) => {
      const id = ++timerId;
      timers.set(id, { run, delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    render: () => renders.push(held()),
  });
  const run = (code) => runInContext(code, context);
  const held = () => run('UNITS_HELD.chat?.keys.size || 0');
  const start = (prefix) =>
    run(`unitsHeld('chat', Array.from({length:45}, (_, i) => '${prefix}' + i), (id) => id, {})`);
  run(units);
  return { frames, tasks, timers, renders, held, start, run };
}

test('the first history viewport stays ready while every deferred batch yields after paint', () => {
  const { frames, tasks, timers, renders, held, start } = fixture();
  assert.equal(start('first-').size, 39);
  assert.deepEqual(renders, []);

  frames.shift()();
  assert.equal(held(), 39);
  assert.equal(tasks[0]?.priority, 'background');
  assert.equal([...timers.values()][0]?.delay, 100);
  tasks.shift().run();
  assert.deepEqual(renders, [27]);
  assert.equal(timers.size, 0);

  frames.shift()();
  assert.equal(held(), 27, 'the next frame is available before the second batch starts');
  assert.equal(tasks[0]?.priority, 'background');
  [...timers.values()][0].run();
  tasks.shift().run();
  assert.deepEqual(renders, [27, 15], 'the deadline and background task never both render');
  assert.equal(timers.size, 0);

  frames.shift()();
  tasks.shift().run();
  frames.shift()();
  tasks.shift().run();
  assert.deepEqual(renders, [27, 15, 3, 0]);
});

test('an old deferred batch does not replace a newer owner or interrupt a jump', () => {
  const { frames, tasks, renders, held, start, run } = fixture();
  start('old-');
  frames.shift()();
  start('new-');
  tasks.shift().run();
  assert.equal(held(), 39);
  assert.deepEqual(renders, []);

  frames.shift()();
  assert.equal(run('ENGINE_PARTS.unitsAll()'), true);
  tasks.shift().run();
  assert.deepEqual(renders, [0], 'an explicit message jump fills immediately');
});

test('browsers without scheduler.postTask still defer subsequent frames', () => {
  const { frames, timers, renders, held, start } = fixture(false);
  start('first-');
  for (const remaining of [27, 15, 3, 0]) {
    frames.shift()();
    const [timerId, timer] = [...timers.entries()][0];
    assert.equal(timer.delay, 0);
    timers.delete(timerId);
    timer.run();
    assert.equal(held(), remaining);
  }
  assert.deepEqual(renders, [27, 15, 3, 0]);
});
