import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';

const script = await readFile(new URL('../public/pdl-app/chat-owners.js', import.meta.url), 'utf8');
const cats = [
  { id: 'maker', name: 'Maker', handle: '@maker' },
  { id: 'reviewer', name: 'Reviewer', handle: '@reviewer' },
  { id: 'third', name: 'Third', handle: '@third' },
  { id: 'fourth', name: 'Fourth', handle: '@fourth' },
  { id: 'fifth', name: 'Fifth', handle: '@fifth' },
  { id: 'sixth', name: 'Sixth', handle: '@sixth' },
];

function setup({ send = true, connected = true, connect = true, storage = new Map(), owner = 'user-1' } = {}) {
  const calls = [];
  const S = { popOn: {}, thread: 'thread-x' };
  const CS = { draft: { 'chat-input': '' } };
  const chat = {
    threadId: 'thread-x',
    threads: [{ id: 'thread-x', preferredCats: cats.map(({ id }) => id), projectPath: 'G:/isolated' }],
    cats: cats.map(({ id, name, handle }) => ({ id, displayName: name, mentionPatterns: [handle] })),
    messages: [],
  };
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
    setTimeout: () => 1,
    chatPort: { themeReadScope: { snapshot: () => ({ ownerUserId: owner }) } },
    sessionStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    INPUTS: {},
    render() {},
    toast() {},
    focusField() {},
    tc: (key, ...args) => [key, ...args].join(' '),
    chatDataSnapshot: { chat },
    chatDataEqual: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    projectChatData: () => chat,
    chatAction: async (name, args) => {
      calls.push([name, args]);
      if (name === 'qsCreateThread') return { id: 'thread-x' };
      if (name === 'qsWorkspace') return { project: connected ? 'G:/isolated' : '', recommended: 'G:/isolated' };
      if (name === 'qsConnectWorkspace') {
        if (!connect) return false;
        connected = true;
        return { path: args.path };
      }
      if (name === 'compose') CS.draft['chat-input'] = args.v;
      if (name === 'qsSend') return send;
      if (name === 'qsFileSource') {
        if (calls.filter(([action]) => action === name).length === 1) return null;
        return { worktreeId: 'durable', path: args.path };
      }
      return true;
    },
  });
  runInContext(script + '\nif (typeof bindQuickStartShowcase === "function") bindQuickStartShowcase();', ctx);
  return { A, VM, calls, S, chat, inspect: (code) => runInContext(code, ctx) };
}

test('reload restores the pending team in the same empty welcome thread without a write or a send', async () => {
  const storage = new Map();
  const first = setup({ storage });
  await first.A.qsEnter({ cats, from: 'guide' });
  first.inspect("INPUTS.qsPromptInput({ target: { value: 'private unsent draft' } })");
  const reloaded = setup({ storage });
  reloaded.chat.cats[0].mentionPatterns = ['@current'];
  const view = reloaded.VM.quickStartShowcase();
  assert.deepEqual(
    Array.from(view.cats, (cat) => cat.name),
    cats.map((cat) => cat.name),
  );
  assert.equal(view.workspaceConnected, true);
  assert.equal(reloaded.S.quickStartShowcase.output, first.S.quickStartShowcase.output);
  assert.deepEqual(reloaded.calls, []);
  assert.doesNotMatch([...storage.values()].join(''), /private unsent draft|isolated/);
  assert.equal(await reloaded.A.qsStartCollab(), true);
  assert.equal(reloaded.calls.find(([name]) => name === 'compose')[1].v.split('\n')[0], '@current');
  assert.equal(reloaded.calls.filter(([name]) => name === 'qsSend').length, 1);
  assert.equal(
    reloaded.calls.some(([name]) => name === 'qsCreateThread'),
    false,
  );
  assert.equal(setup({ storage }).VM.chatWelcome().showQuickStart, false);
});

test('the pending welcome cannot follow a different owner, thread, roster, populated chat or explicit skip', async () => {
  const storage = new Map();
  await setup({ storage }).A.qsEnter({ cats, from: 'guide' });
  assert.equal(setup({ storage, owner: 'another' }).VM.chatWelcome().showQuickStart, false);
  const different = setup({ storage });
  different.S.thread = different.chat.threadId = 'other';
  assert.equal(different.VM.chatWelcome().showQuickStart, false);
  const removed = setup({ storage });
  removed.chat.cats.pop();
  assert.equal(removed.VM.chatWelcome().showQuickStart, false);
  const changed = setup({ storage });
  changed.chat.threads[0].preferredCats[0] = 'other';
  assert.equal(changed.VM.chatWelcome().showQuickStart, false);
  const busy = setup({ storage });
  busy.chat.messages.push({ id: 'first' });
  assert.equal(busy.VM.chatWelcome().showQuickStart, false);
  const restored = setup({ storage });
  assert.equal(restored.VM.chatWelcome().showQuickStart, true);
  restored.A.qsSkip();
  assert.equal(setup({ storage }).VM.chatWelcome().showQuickStart, false);
});

test('denied tab storage cannot prevent team entry or a deliberate send', async () => {
  const { A, VM } = setup({ storage: null });
  assert.equal(await A.qsEnter({ cats, from: 'guide' }), true);
  assert.equal(VM.chatWelcome().showQuickStart, true);
  assert.equal(await A.qsStartCollab(), true);
});

test('launches from the default workspace with a two-member relay and a single initial target', async () => {
  const h = setup();
  assert.equal(await h.A.qsEnter({ cats, from: 'guide' }), true);
  const thread = h.calls.find(([name]) => name === 'qsCreateThread')[1];
  assert.equal(thread.projectPath, 'G:/isolated');
  assert.deepEqual(
    JSON.parse(thread.cats),
    cats.map(({ id }) => id),
  );
  assert.deepEqual(
    Array.from(h.VM.quickStartShowcase().relay, ({ id }) => id),
    ['maker', 'reviewer'],
  );
  assert.equal(await h.A.qsStartCollab(), true);
  const composed = h.calls.find(([name]) => name === 'compose')[1].v;
  assert.equal(composed.split('\n')[0], '@maker');
  assert.match(composed, /handoff @reviewer/);
  assert.doesNotMatch(composed, /@third|@fourth|@fifth|@sixth/);
  assert.match(composed, /clowder-first-show.*\.html/);
  assert.equal(h.calls.find(([name]) => name === 'qsSend')[1].target, 'maker');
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
  // Delivery starts with an immediate check before the maker has produced the file.
  assert.equal(calls.filter(([name]) => name === 'qsFileSource').length, 1);
  await inspect('syncQuickStartPreview([{ id: "other", type: "assistant", catId: "third" }])');
  assert.equal(calls.filter(([name]) => name === 'qsFileSource').length, 1);
  assert.equal(
    calls.some(([name]) => name === 'preview'),
    false,
  );
  await inspect('syncQuickStartPreview([{ id: "result", type: "assistant", catId: "maker" }])');
  await inspect('syncQuickStartPreview([{ id: "later", type: "assistant", catId: "maker" }])');
  const source = calls.filter(([name]) => name === 'qsFileSource');
  const preview = calls.filter(([name]) => name === 'preview');
  assert.equal(source.length, 2);
  assert.deepEqual(source[0], source[1]);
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
    calls.some(([name]) => name === 'qsSend'),
    false,
  );
});

test('connects the selected workspace in the browser and preserves the edited showcase through binding', async () => {
  const { A, VM, calls, inspect } = setup({ connected: false });
  await A.qsEnter({ cats, from: 'guide' });
  inspect('INPUTS.qsPromptInput({ target: { value: "Keep this task" } })');
  assert.equal(VM.quickStartShowcase().workspaceNeedsConnection, true);
  assert.equal(await A.qsSelectWorkspace({ path: 'G:/isolated' }), true);
  assert.equal(VM.quickStartShowcase().workspaceConnected, true);
  assert.equal(VM.quickStartShowcase().promptText, 'Keep this task');
  assert.equal(calls.filter(([name]) => name === 'qsCreateThread').at(-1)[1].projectPath, 'G:/isolated');
  assert.equal(await A.qsStartCollab(), true);
});

test('reports a failed connection in the card and keeps the workspace action available', async () => {
  const { A, VM, calls } = setup({ connected: false, connect: false });
  await A.qsEnter({ cats, from: 'guide' });
  assert.equal(await A.qsSelectWorkspace({ path: 'G:/isolated' }), false);
  assert.match(VM.quickStartShowcase().error, /error\.connect$/);
  assert.equal(VM.quickStartShowcase().workspaceNeedsConnection, true);
  assert.equal(VM.quickStartShowcase().busy, false);
  assert.equal(calls.filter(([name]) => name === 'qsSend').length, 0);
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
