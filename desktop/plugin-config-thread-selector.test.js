/* Regression coverage for the thread-kind selector in packages/web/public/pdl-app/plugin-config.js.
   The codex review of the original expansion hook showed that a failed sidebarLoadEarlier
   resolution re-fired on every passive re-render; these cases pin the retry discipline and the
   successful-completion behavior through the real file evaluated in a vm sandbox. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const FILE = path.join(__dirname, '../packages/web/public/pdl-app/plugin-config.js');

function harness({ threads, hasOlderThreads }) {
  const state = {
    requests: 0,
    renders: 0,
    resolveAs: true,
    rejects: false,
  };
  const api = { post: async () => ({}) };
  const sandbox = {
    S: {},
    api,
    sidebarData: () => ({ threads, hasOlderThreads }),
    chatAction: () => {
      state.requests += 1;
      return state.rejects ? Promise.reject(new Error('boom')) : Promise.resolve(state.resolveAs);
    },
    render: () => {
      state.renders += 1;
    },
    pdlReads: () => ({ members: () => [] }),
    chatPort: { action: async () => undefined },
    toast: () => {},
    INPUTS: {},
    CHANGES: {},
    ACTIONS: {},
    FORMS: {},
    formDraft: () => {},
    focusField: () => {},
    A: {},
    widget: () => '',
    t: (x) => x,
    console,
    Promise,
    JSON,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(FILE, 'utf8'), sandbox, { filename: 'plugin-config.js' });
  return { sandbox, state };
}

test('thread selector expansion discipline (issue #2124 / review P2)', async (t) => {
  const recent = Array.from({ length: 32 }, (_, i) => ({ id: `t-${i}`, title: `T${i}` }));

  await t.test('complete snapshot never requests an expansion', async () => {
    const h = harness({ threads: recent, hasOlderThreads: false });
    const row = vm.runInContext(
      `pcfModel('i1', { plugin:'plug', installed:true, revision:'r1', fields:[{key:'t1',kind:'thread',label:'T1'}] })`,
      h.sandbox,
    );
    assert.equal(h.state.requests, 0);
    assert.equal(row.rows.find((r) => r.kind === 'thread').options.length, 32);
  });

  await t.test('two thread fields share one expansion request', async () => {
    const h = harness({ threads: recent, hasOlderThreads: true });
    vm.runInContext(
      `pcfModel('i1', { plugin:'plug', installed:true, revision:'r1', fields:[{key:'t1',kind:'thread',label:'T1'},{key:'t2',kind:'thread',label:'T2'}] })`,
      h.sandbox,
    );
    assert.equal(h.state.requests, 1);
  });

  await t.test('failed expansion does not re-render nor re-fire on passive re-renders', async () => {
    const h = harness({ threads: recent, hasOlderThreads: true });
    h.state.rejects = true;
    vm.runInContext(
      `pcfModel('i1', { plugin:'plug', installed:true, revision:'r1', fields:[{key:'t1',kind:'thread',label:'T1'}] })`,
      h.sandbox,
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.state.requests, 1);
    assert.equal(h.state.renders, 0);
    for (let i = 0; i < 3; i += 1) {
      vm.runInContext(`pcfModel('i1', PCF_SRC['i1'])`, h.sandbox);
    }
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.state.requests, 1, 'passive re-renders must not re-fire after failure');
    assert.equal(h.state.renders, 0);
  });

  await t.test('user interaction after failure is an explicit retry', async () => {
    const h = harness({ threads: recent, hasOlderThreads: true });
    h.state.rejects = true;
    vm.runInContext(
      `pcfModel('i1', { plugin:'plug', installed:true, revision:'r1', fields:[{key:'t1',kind:'thread',label:'T1'}] })`,
      h.sandbox,
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.state.requests, 1);
    h.state.rejects = false;
    vm.runInContext(`pcfSet('i1', 't1', 't-3')`, h.sandbox);
    vm.runInContext(`pcfModel('i1', PCF_SRC['i1'])`, h.sandbox);
    assert.equal(h.state.requests, 2, 'user edit must unlock one retry');
  });

  await t.test('closing and reopening the form after failure retries exactly once', async () => {
    const h = harness({ threads: recent, hasOlderThreads: true });
    h.state.rejects = true;
    vm.runInContext(
      `pcfModel('i1', { plugin:'plug', installed:true, revision:'r1', fields:[{key:'t1',kind:'thread',label:'T1'}] })`,
      h.sandbox,
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.state.requests, 1);
    assert.equal(h.state.renders, 0);
    // A passive re-render of the still-open form must not retry.
    vm.runInContext(`pcfModel('i1', PCF_SRC['i1'])`, h.sandbox);
    assert.equal(h.state.requests, 1);
    // Leaving the form (draft drop) ends the opening lifecycle; reopening retries once.
    h.state.rejects = false;
    vm.runInContext(`S.pcf = {}; Object.keys(pcfThreadExpandFailed).forEach(function(k){ delete pcfThreadExpandFailed[k]; })`, h.sandbox);
    vm.runInContext(`pcfModel('i1', PCF_SRC['i1'])`, h.sandbox);
    assert.equal(h.state.requests, 2, 'reopening after drop unlocks exactly one retry');
  });

  await t.test('failure marks are per-instance: another plugin form is unaffected', async () => {
    const h = harness({ threads: recent, hasOlderThreads: true });
    h.state.rejects = true;
    vm.runInContext(
      `pcfModel('i1', { plugin:'plug', installed:true, revision:'r1', fields:[{key:'t1',kind:'thread',label:'T1'}] })`,
      h.sandbox,
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.state.requests, 1);
    // i1 failed; opening another plugin's form must still attempt its own expansion.
    vm.runInContext(
      `pcfModel('plug2', { plugin:'plug2', installed:true, revision:'r1', fields:[{key:'t1',kind:'thread',label:'T1'}] })`,
      h.sandbox,
    );
    assert.equal(h.state.requests, 2, 'another plugin form is not blocked by i1 failure');
    await new Promise((r) => setTimeout(r, 20));
    // Both are now failed; neither passive re-render fires.
    vm.runInContext(`pcfModel('i1', PCF_SRC['i1']); pcfModel('plug2', PCF_SRC['plug2'])`, h.sandbox);
    assert.equal(h.state.requests, 2, 'passive re-renders of failed instances add no requests');
  });

  await t.test('failure marks are per-instance: edit on other instance does not unblock the failed one', async () => {
    const h = harness({ threads: recent, hasOlderThreads: true });
    h.state.rejects = true;
    vm.runInContext(
      `pcfModel('i1', { plugin:'plug', installed:true, revision:'r1', fields:[{key:'t1',kind:'thread',label:'T1'}] })`,
      h.sandbox,
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.state.requests, 1);
    // Edit on a different instance must not unlock i1's failed mark.
    h.state.rejects = false;
    vm.runInContext(`pcfSet('other', 't1', 't-3')`, h.sandbox);
    vm.runInContext(`pcfModel('i1', PCF_SRC['i1'])`, h.sandbox);
    assert.equal(h.state.requests, 1, 'edits on another instance must not unlock i1');
    // Edit on i1 itself unlocks exactly one retry.
    vm.runInContext(`pcfSet('i1', 't1', 't-3')`, h.sandbox);
    vm.runInContext(`pcfModel('i1', PCF_SRC['i1'])`, h.sandbox);
    assert.equal(h.state.requests, 2, 'edit on the failed instance unlocks one retry');
  });

  await t.test('successful expansion re-renders once and options expose older threads', async () => {
    const h = harness({ threads: recent, hasOlderThreads: true });
    vm.runInContext(
      `pcfModel('i1', { plugin:'plug', installed:true, revision:'r1', fields:[{key:'t1',kind:'thread',label:'T1'}] })`,
      h.sandbox,
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.state.renders, 1, 'success triggers exactly one re-render');
    // Host now serves the full list (load-earlier landed); simulate the updated projection.
    h.sandbox.sidebarData = () => ({
      threads: recent.concat([{ id: 'old-33', title: 'Old33' }]),
      hasOlderThreads: false,
    });
    vm.runInContext(`pcfSet('i1', 't1', 'old-33')`, h.sandbox);
    const row = vm.runInContext(`pcfModel('i1', PCF_SRC['i1'])`, h.sandbox);
    const threadRow = row.rows.find((r) => r.kind === 'thread');
    assert.ok(
      threadRow.options.some((o) => o.value === 'old-33'),
      'expanded list exposes old-33',
    );
    assert.equal(threadRow.value, 'old-33', 'draft selection made during the request survives');
    assert.equal(h.state.requests, 1, 'complete snapshot no longer requests');
  });
});
