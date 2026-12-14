import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';

const script = await readFile(new URL('../public/pdl-app/chat-owners.js', import.meta.url), 'utf8');
const cats = [
  { id: 'maker', name: 'Maker', handle: '@maker' },
  { id: 'reviewer', name: 'Reviewer', handle: '@reviewer' },
];

function setup({ send = true, connected = true } = {}) {
  const calls = [];
  const S = { popOn: {}, thread: 'thread-x' };
  const CS = { draft: { 'chat-input': '' } };
  const chat = { threadId: 'thread-x', threads: [], messages: [] };
  const A = {
    async guideEntryComplete() {
      return true;
    },
    async wsFile(args) {
      calls.push(['preview', args]);
      return true;
    },
  };
  const VM = { chatWelcome: () => ({ title: 'Welcome' }) };
  const ctx = createContext({
    A,
    VM,
    S,
    CS,
    crypto,
    INPUTS: {},
    render() {},
    toast() {},
    focusField() {},
    tc: (key) => key,
    chatDataSnapshot: { chat },
    chatDataEqual: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    projectChatData: () => chat,
    chatAction: async (name, args) => {
      calls.push([name, args]);
      if (name === 'qsCreateThread') return { id: 'thread-x' };
      if (name === 'qsWorkspace') return { project: connected ? 'G:/isolated' : '' };
      if (name === 'compose') CS.draft['chat-input'] = args.v;
      if (name === 'send') return send;
      if (name === 'qsFileSource') return { worktreeId: 'durable', path: args.path };
      return true;
    },
  });
  runInContext(script + '\nif (typeof bindQuickStartShowcase === "function") bindQuickStartShowcase();', ctx);
  return { A, VM, calls, S, inspect: (code) => runInContext(code, ctx) };
}

test('starts the real showcase only on a positive send receipt, including when the draft has not cleared', async () => {
  const h = setup();
  assert.equal(await h.A.qsEnter({ cats, from: 'guide' }), true);
  assert.equal(await h.A.qsStartCollab(), true);
  const composed = h.calls.find(([name]) => name === 'compose')[1].v;
  assert.match(composed, /@maker @reviewer/);
  assert.match(composed, /clowder-first-show.*\.html/);
  assert.equal(h.S.quickStartShowcase.launched, true);
});

test('keeps the showcase available when sending returns no receipt', async () => {
  const { A, S } = setup({ send: null });
  await A.qsEnter({ cats, from: 'guide' });
  assert.equal(await A.qsStartCollab(), false);
  assert.equal(S.quickStartShowcase.launched, false);
});

test('checks only its own workspace output after a team response and opens the verified locator once', async () => {
  const { A, calls, inspect } = setup();
  await A.qsEnter({ cats, from: 'guide' });
  await A.qsStartCollab();
  await inspect('syncQuickStartPreview([{ id: "other", type: "assistant", catId: "unrelated" }])');
  assert.equal(calls.filter(([name]) => name === 'qsFileSource').length, 0);
  await inspect('syncQuickStartPreview([{ id: "result", type: "assistant", catId: "maker" }])');
  await inspect('syncQuickStartPreview([{ id: "later", type: "assistant", catId: "maker" }])');
  const source = calls.filter(([name]) => name === 'qsFileSource');
  const preview = calls.filter(([name]) => name === 'preview');
  assert.equal(source.length, 1);
  assert.equal(source[0][1].project, 'G:/isolated');
  assert.equal(preview.length, 1);
  assert.equal(preview[0][1].w, 'durable');
  assert.equal(preview[0][1].renderHtml, true);
});

test('keeps the editable showcase in place and never sends before a workspace is connected', async () => {
  const { A, VM, calls } = setup({ connected: false });
  await A.qsEnter({ cats, from: 'guide' });
  assert.equal(await A.qsStartCollab(), false);
  assert.ok(VM.quickStartShowcase().error);
  assert.equal(
    calls.some(([name]) => name === 'send'),
    false,
  );
});

test('opens Stage 1 for a fresh eligible entry without replaying the demo and respects terminal receipts', () => {
  const status = (value) => {
    const h = setup();
    h.inspect(
      'chatDataSnapshot.project = { chatOwners: { onboarding: { entry: { autoEligible: true, status: ' +
        JSON.stringify(value) +
        ' } } } }; syncChatOwners();',
    );
    return h.S.popOn;
  };
  assert.equal(status('not_started').guide, false);
  assert.equal(status('not_started').nativeSetup, true);
  assert.equal(status('pending').nativeSetup, true);
  assert.notEqual(status('dismissed').nativeSetup, true);
  assert.notEqual(status('completed').nativeSetup, true);
});
