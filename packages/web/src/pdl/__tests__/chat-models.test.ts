import { createCatId, type ProviderSubexecutionSemanticEvent } from '@cat-cafe/shared';
import { describe, expect, it, vi } from 'vitest';
import type { QueueEntry } from '@/stores/chat-types';
import { chatModels, composerTrigger, evidenceMessageCards, memberRunners } from '../chat-models';
import { fixtureData, fixtureUi } from './chat-fixture';

type RunningReplyMeta = {
  elapsedSeconds: number;
  roll: { startedAt: number; s: string };
};

function isRunningReplyMeta(meta: unknown): meta is RunningReplyMeta {
  return (
    typeof meta === 'object' &&
    meta !== null &&
    'elapsedSeconds' in meta &&
    typeof meta.elapsedSeconds === 'number' &&
    'roll' in meta &&
    typeof meta.roll === 'object' &&
    meta.roll !== null &&
    'startedAt' in meta.roll &&
    typeof meta.roll.startedAt === 'number' &&
    's' in meta.roll &&
    typeof meta.roll.s === 'string'
  );
}

describe('chat contract projections', () => {
  it('keeps progress markers unchanged when only a message body changes', () => {
    const data = fixtureData();
    const ui = fixtureUi();
    const markers = () => {
      const parts = chatModels(data, ui).chatTicksParts;
      return parts.ids.map((_, i) => parts.item(i, false));
    };
    const previous = markers();
    const reply = data.messages[1];
    data.messages[1] = { ...reply, content: 'Longer streamed response' };
    expect(markers()).toEqual(previous);
    expect(chatModels(data, ui).chatTicksParts.item(1).excerpt).toBe('Longer streamed response');

    data.messages[1] = { ...data.messages[1], timestamp: reply.timestamp + 1000 };
    expect(markers()[1]).toMatchObject({ mid: reply.id, time: reply.timestamp + 1000 });
  });

  it('reads the member catalog once per marker projection and refreshes it for the next snapshot', () => {
    const data = fixtureData();
    let cats = data.cats;
    const readCatalog = vi.fn(() => cats);
    Object.defineProperty(data, 'cats', { get: readCatalog });
    const reply = data.messages[1];
    data.messages.push({ ...reply, id: 'earlier-member-reply', catId: 'earlier-member' });

    const model = chatModels(data, fixtureUi());
    const before = model.chatTicksParts;
    expect(before.item(0, false).name).toBe(data.me.name);
    expect(readCatalog).not.toHaveBeenCalled();
    expect(before.item(1, false).name).toBe('Codex');
    expect(before.item(2, false).name).toBe('earlier-member');
    expect(readCatalog).toHaveBeenCalledTimes(1);

    cats = cats.map((cat) => ({ ...cat, displayName: 'Renamed member' }));
    const timestamp = reply.timestamp + 1000;
    data.messages[1] = { ...reply, timestamp };
    data.messages.push({ ...reply, id: 'appended-reply', timestamp: timestamp + 1000 });
    const after = model.chatTicksParts;
    expect(after.ids.at(-1)).toBe('appended-reply');
    expect(after.item(1, false)).toMatchObject({ mid: reply.id, time: timestamp, name: 'Renamed member' });
    expect(after.item(3, false)).toMatchObject({ mid: 'appended-reply', name: 'Renamed member' });
    expect(readCatalog).toHaveBeenCalledTimes(2);
  });

  it('provides raw composer preferences, connection and admission state for both theme contracts', () => {
    const data = fixtureData(),
      ui = fixtureUi();
    data.forwardingBlocked = false;
    data.cats.push({ ...data.cats[0], id: 'opencode-glm', displayName: 'GLM', mentionPatterns: ['@glm'] });
    data.images = [new File(['draft'], 'draft.txt', { type: 'text/plain' })];
    ui.pop = { kind: 'plus', preferredExpanded: true };
    ui.sendScope = 'thread';
    const popup = chatModels(data, ui).chatPop;
    expect(popup).toMatchObject({
      preferredIds: ['codex'],
      preferredExpanded: true,
      sendScope: 'thread',
      homeState: null,
      members: expect.arrayContaining([expect.objectContaining({ id: 'codex', selected: true })]),
      connection: { isReadonly: false, forwardingBlocked: false, updateRequired: false, canReload: false },
      attachments: [expect.objectContaining({ name: 'draft.txt', size: 5 })],
    });
    data.threadId = 'default';
    data.readonly = true;
    data.updateRequired = true;
    const admission = {
      ready: true,
      optionsLocked: true,
      preferredCats: ['opencode-glm'],
      homeState: { busy: true, state: 'creating' },
    };
    const home = chatModels(data, ui, { admission });
    expect(home.chatPop).toMatchObject({
      preferredIds: ['opencode-glm'],
      homeState: admission.homeState,
      members: expect.arrayContaining([expect.objectContaining({ id: 'opencode-glm', selected: true })]),
      connection: { isReadonly: true, canReload: true, updateRequired: true, forwardingBlocked: false },
    });
    expect(home.runtimeConnection).toEqual(home.chatPage.connection);
    const empty = chatModels({ ...data, threads: [], images: [] }, ui).chatPop;
    expect(empty).toMatchObject({ preferredIds: [], attachments: [], members: expect.any(Array) });
  });

  it('unlocks the home composer once a refused first send settles, including after a reload', () => {
    const data = fixtureData(),
      ui = fixtureUi();
    data.threadId = 'default';
    data.messages = [];
    data.input = 'UAT_FIRST_REJECT_1';
    data.readonly = false;
    data.preparingImages = false;
    data.uploadStatus = '';
    ui.draft = { 'chat-input': data.input };
    const admission = (homeState: { busy: boolean; state: string }) => ({
      ready: true,
      optionsLocked: true,
      preferredCats: [],
      homeState,
    });
    // A 409 leaves the persisted intent with creationStarted: optionsLocked stays true, but the phase is settled.
    const refused = chatModels(data, ui, { admission: admission({ busy: false, state: 'send_failed' }) }).chatComposer;
    expect(refused).toMatchObject({
      locked: false,
      input: { locked: false },
      send: { disabled: false, reason: 'send' },
      notices: [expect.objectContaining({ text: expect.stringMatching(/发送未成功.*草稿已保留.*重试/) })],
    });
    expect(
      chatModels({ ...data, threadId: 'another' }, ui, { admission: admission({ busy: false, state: 'send_failed' }) })
        .chatComposer.notices,
    ).toEqual([]);
    // A reload re-hydrates the same intent and resets the phase: the draft must not reopen locked.
    const reloaded = chatModels(data, ui, { admission: admission({ busy: false, state: 'idle' }) }).chatComposer;
    expect(reloaded).toMatchObject({ locked: false, input: { locked: false }, send: { disabled: false }, notices: [] });
    // An admission that is genuinely creating or sending still locks the composer.
    for (const state of ['creating', 'sending'])
      expect(chatModels(data, ui, { admission: admission({ busy: true, state }) }).chatComposer.locked).toBe(true);
    // Older hosts that only send optionsLocked keep the established contract.
    expect(chatModels(data, ui, { admission: { ready: true, optionsLocked: true } }).chatComposer.locked).toBe(true);
    // Other lock reasons are untouched.
    expect(
      chatModels({ ...data, readonly: true }, ui, { admission: admission({ busy: false, state: 'idle' }) }).chatComposer
        .locked,
    ).toBe(true);
    expect(chatModels({ ...data, sending: true }, ui).chatComposer.locked).toBe(true);
  });

  it('derives execution rows once per unchanged message and keeps paired output when another source changes', () => {
    const data = fixtureData(),
      ui = fixtureUi();
    data.messages[1] = {
      ...data.messages[1],
      toolEvents: [
        {
          id: 'call',
          type: 'tool_use',
          executionRef: 'execution',
          toolUseId: 'tool',
          toolName: 'Read',
          label: 'Read file',
          timestamp: 1,
        },
        {
          id: 'result',
          type: 'tool_result',
          executionRef: 'execution',
          toolUseId: 'tool',
          label: 'Read file',
          detail: 'Read result',
          timestamp: 2,
        },
      ],
    };
    const before = chatModels(data, ui).chatStream.items[1].exec;
    const changed = {
      ...data,
      connected: false,
      messages: [{ ...data.messages[0], content: 'Changed input' }, data.messages[1]],
    };
    expect(chatModels(changed, ui).chatStream.items[1].exec).toBe(before);
    changed.messages[1] = {
      ...data.messages[1],
      toolEvents: data.messages[1].toolEvents!.map((event) =>
        event.type === 'tool_result' ? { ...event, detail: 'Changed result' } : event,
      ),
    };
    const after = chatModels(changed, ui).chatStream.items[1].exec;
    expect(after).not.toBe(before);
    expect(after!.groups[2].items).toMatchObject([
      {
        title: 'Read',
        details: [
          { part: 'call', text: 'Read file' },
          { part: 'result', tool: { part: 'result', result: 'Changed result', call: { toolName: 'Read' } } },
        ],
      },
    ]);
  });
  it('reads identity views without visiting the message or thread collections', () => {
    const data = fixtureData();
    Object.defineProperty(data, 'messages', {
      get() {
        throw new Error('Message owner was read');
      },
    });
    Object.defineProperty(data, 'threads', {
      get() {
        throw new Error('Thread owner was read');
      },
    });
    expect(chatModels(data, fixtureUi()).memberCatalog[0].id).toBe('codex');
    expect(chatModels(data, fixtureUi()).memberSettings.cats[0].id).toBe('codex');
    expect(chatModels(data, fixtureUi()).me.name).toBe('验收用户');
  });
  it('projects the project name as its chip and the full path as its copy control', () => {
    const data = fixtureData(),
      ui = fixtureUi();
    const path = '/projects/absolute/clowder-ai';
    data.threads[0] = { ...data.threads[0], projectPath: path };
    data.projectNames = new Map([[path, 'clowder-ai']]);
    data.me = { ...data.me, color: data.cats[0].color };
    ui.pop = { kind: 'projView' };
    const vm = chatModels(data, ui);
    expect(vm.chatComposer.proj).toMatchObject({ name: 'clowder-ai', path, home: false });
    expect('pathCopy' in vm.chatPop && vm.chatPop.pathCopy).toBe(path);
    expect(vm.chatPop.kind).toBe('projView');
    expect(vm.me.color).toBe(data.me.color);
  });
  it('uses backend member order and detects caret-local mentions and hash context without matching email or mid-word hash', () => {
    const data = fixtureData(),
      ui = fixtureUi();
    data.cats.unshift({ ...data.cats[0], id: 'first', displayName: 'First owner member', mentionPatterns: ['@first'] });
    ui.pop = composerTrigger('@', 1);
    const popup = chatModels(data, ui).chatPop;
    expect('mentions' in popup && popup.mentions.slice(0, 2)).toMatchObject([
      { id: 'first', ins: '@first', index: 0 },
      { id: 'codex', ins: '@codex', index: 1 },
    ]);
    expect(composerTrigger('before #doc tail', 11)).toMatchObject({ kind: 'ctx', q: 'doc', start: 7, end: 11 });
    expect(composerTrigger('a@b', 3)).toBeNull();
    expect(composerTrigger('a#b', 3)).toBeNull();
  });
  it('pairs tools only within the same execution, uses existing details and groups thinking, actual subagents and tools', () => {
    const data = fixtureData(),
      message = data.messages[1];
    message.isStreaming = true;
    message.thinking = 'Actual thinking';
    const child: ProviderSubexecutionSemanticEvent = {
      v: 1,
      kind: 'subexecution',
      id: 'child-start',
      stage: 'started',
      occurredAt: 1,
      subexecutionId: 'actual-child',
      rootExecutionId: 'root',
      parentExecutionId: 'root',
      rootTurnId: 'turn',
      parentTurnId: 'turn',
      agentPath: '/root/review-owner',
      depth: 1,
      nickname: 'Actual child',
      provenance: { provider: 'codex', carrier: 'app_server', nativeType: 'subAgentActivity' },
    };
    message.metadata = {
      provider: 'codex',
      model: 'owner-model',
      subexecutionEvents: [child, { ...child, id: 'child-message', stage: 'message', content: 'Owner child output' }],
    };
    message.toolEvents = [
      {
        id: 'use-a',
        type: 'tool_use',
        toolUseId: 'same',
        executionRef: 'turn-a',
        toolName: 'read_file',
        label: 'Read source',
        detail: '{"path":"src/a.ts"}',
        timestamp: 1,
      },
      {
        id: 'use-b',
        type: 'tool_use',
        toolUseId: 'same',
        executionRef: 'turn-b',
        toolName: 'run_tests',
        label: 'Test source',
        detail: '{"suite":"owner"}',
        timestamp: 2,
      },
      {
        id: 'result-a',
        type: 'tool_result',
        toolUseId: 'same',
        executionRef: 'turn-a',
        label: 'Result',
        detail: 'short',
        inputDetail: '{"path":"src/a.ts"}',
        resultMeta: 'Actual recall metadata',
        status: 'error',
        timestamp: 3,
      },
      {
        id: 'result-b',
        type: 'tool_result',
        toolUseId: 'same',
        executionRef: 'turn-b',
        label: 'Result',
        detail: 'Passed',
        status: 'ok',
        timestamp: 4,
      },
    ];
    const exec = chatModels(data, fixtureUi()).chatStream.items[1].exec!;
    expect(exec.live).toBe(true);
    expect(exec.groups.map((group) => group.key)).toEqual(['thinking', 'subagents', 'tools']);
    expect(exec.groups[0].items[0]).toMatchObject({ kind: 'thinking', detail: 'Actual thinking' });
    expect(exec.groups[1].items).toMatchObject([
      { title: 'Actual child', kind: 'subagent', detail: 'Owner child output' },
    ]);
    expect(exec.groups[2].items).toMatchObject([
      {
        key: 'use-a',
        title: 'read_file',
        kind: 'tool',
        status: 'error',
        details: [
          { part: 'call', text: 'Read source' },
          { part: 'input', text: '{"path":"src/a.ts"}' },
          { part: 'result', tool: { result: 'short' } },
          { part: 'meta', text: 'Actual recall metadata' },
        ],
      },
      {
        key: 'use-b',
        title: 'run_tests',
        kind: 'tool',
        status: 'ok',
        details: [
          { part: 'call', text: 'Test source' },
          { part: 'input', text: '{"suite":"owner"}' },
          { part: 'result', tool: { result: 'Passed' } },
        ],
      },
    ]);
    message.isStreaming = false;
    expect(chatModels(data, fixtureUi()).chatStream.items[1].exec!.live).toBe(false);
  });
  it('shows canonical routing recipients instead of inferring a preferred member or displaying automatic twice', () => {
    const data = fixtureData(),
      ui = fixtureUi();
    data.cats.push({ ...data.cats[0], id: 'owner-target', displayName: '实际成员', mentionPatterns: ['@owner'] });
    data.routingPreview = {
      status: 'ready',
      targetCats: [createCatId('owner-target')],
      reason: { kind: 'default_cat' },
    };
    expect(chatModels(data, ui).chatComposer.target).toMatchObject({
      who: 'owner-target',
      name: '实际成员',
      handle: '@owner',
      auto: true,
    });
    ui.target = 'codex';
    expect(chatModels(data, ui).chatComposer.target).toMatchObject({ who: 'codex', name: 'Codex', auto: false });
    ui.whisper = true;
    ui.whisperTo = ['owner-target'];
    expect(chatModels(data, ui).chatComposer.target).toMatchObject({
      who: 'owner-target',
      name: '实际成员',
      auto: false,
    });
    ui.whisper = false;
    ui.target = '';
    data.routingPreview = { status: 'loading', targetCats: [], reason: null };
    expect(chatModels(data, ui).chatComposer.target).toMatchObject({
      who: null,
      name: '',
      auto: true,
      route: { reason: 'auto', names: [] },
    });
  });
  it('keeps multiple actual routing recipients and emits no normal-state notices', () => {
    const data = fixtureData();
    data.routingPreview = {
      status: 'ready',
      targetCats: [createCatId('codex'), createCatId('unlisted-owner')],
      reason: { kind: 'default_cat' },
    };
    const vm = chatModels(data, fixtureUi());
    expect(vm.chatComposer.target).toMatchObject({
      who: null,
      name: '',
      auto: true,
      route: { reason: 'auto', names: ['Codex', 'unlisted-owner'] },
    });
    expect(vm.chatComposer.notices).toEqual([]);
    data.connected = false;
    expect(chatModels(data, fixtureUi()).cafeHome.state).toBe('disconnected');
  });
  it('offers a welcome handoff only for a committed roster with no saved conversation', () => {
    const data = fixtureData();
    const welcome = () => chatModels(data, fixtureUi()).cafeHome.showWelcome;
    expect(welcome()).toBe(false);
    data.threads = [{ ...data.threads[0], id: 'default' }];
    data.threadsLoading = true;
    expect(welcome()).toBe(false);
    data.threadsLoading = false;
    expect(welcome()).toBe(true);
    data.readonly = true;
    expect(welcome()).toBe(false);
    data.readonly = false;
    data.cats = [];
    expect(welcome()).toBe(false);
  });
  it('exposes only the current home routing receipt or its actual pending, failure and empty state', () => {
    const data = fixtureData(),
      ui = fixtureUi();
    data.threadId = 'default';
    for (const status of ['idle', 'loading', 'error'] as const) {
      data.routingPreview = { status, targetCats: [], reason: null };
      expect(chatModels(data, ui).chatComposer.target).toMatchObject({
        routingStatus: status === 'idle' ? 'loading' : status,
        name: '',
        who: null,
      });
    }
    data.routingPreview = { status: 'ready', targetCats: [], reason: { kind: 'default_cat' } };
    expect(chatModels(data, ui).chatComposer.target).toMatchObject({ routingStatus: 'ready', name: '', who: null });
    data.routingPreview = {
      status: 'ready',
      targetCats: [createCatId('codex'), createCatId('unlisted-owner')],
      reason: { kind: 'default_cat' },
    };
    expect(chatModels(data, ui).chatComposer.target).toMatchObject({ name: 'Codex、unlisted-owner', who: null });
    expect(chatModels(data, ui).chatComposer.target.routingStatus).toBeUndefined();
    data.routingPreview = {
      status: 'ready',
      targetCats: [createCatId('codex')],
      reason: { kind: 'default_cat' },
      requiresConfirmation: true,
    };
    expect(chatModels(data, ui).chatComposer.target).toMatchObject({
      routingStatus: 'confirmation',
      name: '',
      who: null,
      route: { names: [] },
    });
    ui.target = 'codex';
    data.routingPreview = { status: 'error', targetCats: [], reason: null };
    expect(chatModels(data, ui).chatComposer.target).toMatchObject({ name: 'Codex', who: 'codex' });
    expect(chatModels(data, ui).chatComposer.target.routingStatus).toBeUndefined();
  });
  it('keeps Queue previews out of History and retains the real queue entry/target identity', () => {
    const data = fixtureData();
    data.messages.push({
      id: 'preview',
      queuedEntryId: 'queue-1',
      type: 'user',
      content: '等待处理',
      timestamp: 1793664002000,
    });
    data.queue.push({
      id: 'queue-1',
      threadId: data.threadId,
      content: '等待处理',
      targetCats: ['codex'],
      intent: 'execute',
      status: 'queued',
      createdAt: 1793664002000,
    } as QueueEntry);
    const vm = chatModels(data, fixtureUi());
    expect(vm.chatStream.items.map((m) => m.mid)).toEqual(['user-1', 'reply-1']);
    expect(vm.chatComposer.queue?.items[0]).toMatchObject({
      key: 'queue-1',
      index: 0,
      to: ['codex'],
      text: '等待处理',
      queued: true,
      orderable: true,
    });
  });

  it('turns the send arrow into stop while a retry-backoff queue entry waits', () => {
    const data = fixtureData();
    data.input = '';
    data.executions = [];
    data.queue.push({
      id: 'retry-1',
      threadId: data.threadId,
      content: '@all hi',
      targetCats: ['codex'],
      intent: 'execute',
      status: 'queued',
      createdAt: 1793664002000,
      recoveryActions: [
        {
          id: 'retry-action',
          entryId: 'retry-1',
          kind: 'retry_target',
          targetCatId: 'codex',
          request: { method: 'POST', path: '/retry' },
        },
      ],
    } as QueueEntry);
    const vm = chatModels(data, fixtureUi());
    expect(vm.chatComposer.send).toMatchObject({ stop: true, disabled: false });
    expect(vm.chatComposer.queue?.items[0]).toMatchObject({ key: 'retry-1', retryWaiting: true });
  });

  it('never duplicates a queue row whose message already reached the chat stream', () => {
    const data = fixtureData();
    data.messages.push({
      id: 'sent-1',
      type: 'user',
      content: '@all hi',
      timestamp: 1793664002000,
    } as (typeof data.messages)[number]);
    data.queue.push({
      id: 'queue-sent',
      threadId: data.threadId,
      messageId: 'sent-1',
      content: '@all hi',
      targetCats: ['codex'],
      intent: 'execute',
      status: 'queued',
      createdAt: 1793664002000,
    } as QueueEntry);
    expect(chatModels(data, fixtureUi()).chatComposer.queue).toBeNull();
  });

  it('shows only the retrying input in Queue while an identical delivered input stays in History', () => {
    const data = fixtureData();
    data.executions = [];
    data.input = '';
    const delivered = data.messages[0];
    const pending = { ...delivered, id: 'pending-copy', deliveredAt: undefined, lifecycle: undefined };
    data.messages.push(pending);
    const entry = {
      id: 'retry-2',
      threadId: data.threadId,
      messageId: pending.id,
      content: delivered.content,
      targetCats: ['codex'],
      intent: 'execute',
      status: 'queued',
      retryAt: 1000,
      createdAt: 900,
    } as QueueEntry;
    data.queue.push(entry);
    const vm = chatModels(data, fixtureUi());
    expect(vm.chatStream.items.map((m) => m.mid)).toEqual(['user-1', 'reply-1']);
    expect(vm.chatComposer.queue?.items).toMatchObject([{ key: entry.id, retryWaiting: true }]);
    expect(vm.chatComposer.send).toMatchObject({ stop: true, disabled: false });
    data.input = 'another message';
    expect(vm.chatComposer.send.stop).toBe(false);
    data.input = '';
    data.queue = [];
    expect(vm.chatComposer.send.stop).toBe(false);
    expect(vm.chatStream.items.map((m) => m.mid)).toContain(pending.id);
  });

  it('uses exact message ids for streamed replacements and reply references', () => {
    const data = fixtureData();
    const before = chatModels(data, fixtureUi()).chatStream.items[1];
    data.messages[1] = { ...data.messages[1], content: '继续输出', isStreaming: true };
    const after = chatModels(data, fixtureUi()).chatStream.items[1];
    expect(after.mid).toBe(before.mid);
    expect(after.md).toBe('继续输出');
    expect(after.quote?.mid).toBe('user-1');
  });

  it("shows the active run's processing response as replying: tip before output, current action, then silence", () => {
    const data = fixtureData(),
      lifecycle = {
        kind: 'response',
        invocationId: 'inv-1',
        targetId: 'codex',
        inputEntryIds: [],
        inputMessageIds: [],
        status: 'processing',
        startedAt: 1,
      } as never;
    data.messages[1] = { ...data.messages[1], content: '', timestamp: Date.now(), lifecycle };
    expect(chatModels(data, fixtureUi()).chatStream.items[1]).toMatchObject({ kind: 'cat', md: '正在回复…' });
    data.activeRuns = [{ responseMessageId: 'reply-1', invocationId: 'inv-1' } as never];
    const pending = chatModels(data, fixtureUi()).chatStream.items[1];
    expect(pending).toMatchObject({
      kind: 'typing',
      md: '',
      // Nothing yet but a capability tip: the reply is the author row plus the tip alone, no message card.
      tip: expect.any(String),
      meta: null,
    });
    data.messages[1] = {
      ...data.messages[1],
      toolEvents: [{ id: 'call', type: 'tool_use', toolName: 'Read', label: 'Read file', timestamp: 5 }],
    };
    expect(chatModels(data, fixtureUi()).chatStream.items[1].meta).toMatchObject({
      roll: { a: 'Read file', tools: 1, subs: 0, at: 5, s: expect.stringMatching(/^\d+s$/) },
      elapsedSeconds: expect.any(Number),
    });
    data.live = { [data.threadId]: { codex: 'alive_but_silent' } };
    expect(chatModels(data, fixtureUi()).chatStream.items[1].meta).toMatchObject({ quiet: true, minutes: 0 });
  });

  it('counts the running line in seconds so a long silent turn cannot look frozen', () => {
    const data = fixtureData();
    data.messages[1] = {
      ...data.messages[1],
      content: '',
      timestamp: Date.now() - 42_000,
      lifecycle: {
        kind: 'response',
        invocationId: 'inv-1',
        targetId: 'codex',
        inputEntryIds: [],
        inputMessageIds: [],
        status: 'processing',
        startedAt: 1,
      } as never,
      toolEvents: [{ id: 'call', type: 'tool_use', toolName: 'Bash', label: 'Bash', timestamp: 5 }],
    };
    data.activeRuns = [{ responseMessageId: 'reply-1', invocationId: 'inv-1' } as never];
    const item = chatModels(data, fixtureUi()).chatStream.items[1];
    expect(item.meta).toMatchObject({ roll: { a: 'Bash', s: expect.stringMatching(/^\d+s$/) } });
    if (!isRunningReplyMeta(item.meta)) throw new Error('expected running reply metadata');
    expect(item.meta.roll.startedAt).toBeGreaterThan(0);
    expect(item.meta.elapsedSeconds).toBeGreaterThanOrEqual(41);
  });

  it('uses the active run start when stream activity refreshes the message timestamp', () => {
    const data = fixtureData();
    const runStartedAt = Date.now() - 42_000;
    data.messages[1] = {
      ...data.messages[1],
      content: '',
      // A stream chunk advances the timeline timestamp to "now"; the reply clock must not reset.
      timestamp: Date.now(),
      lifecycle: {
        kind: 'response',
        invocationId: 'inv-1',
        targetId: 'codex',
        inputEntryIds: [],
        inputMessageIds: [],
        status: 'processing',
        startedAt: 1,
      } as never,
      toolEvents: [{ id: 'call', type: 'tool_use', toolName: 'Bash', label: 'Bash', timestamp: 5 }],
    };
    data.activeRuns = [{ responseMessageId: 'reply-1', invocationId: 'inv-1', startedAt: runStartedAt } as never];
    const item = chatModels(data, fixtureUi()).chatStream.items[1];
    if (!isRunningReplyMeta(item.meta)) throw new Error('expected running reply metadata');
    expect(item.meta.elapsedSeconds).toBeGreaterThanOrEqual(41);
    expect(item.meta.roll.startedAt).toBe(runStartedAt);
    expect(Number.parseInt(String(item.meta.roll.s), 10)).toBeGreaterThanOrEqual(41);
  });

  it('keeps CLI stdout/thinking in the execution log instead of duplicating it into the body', () => {
    const data = fixtureData();
    data.messages[1] = {
      ...data.messages[1],
      origin: 'stream',
      content: '内部执行输出',
      thinking: '过程思考',
      extra: { stream: { speechContent: '最终回答', cliStdout: '内部执行输出' } },
    };
    const item = chatModels(data, fixtureUi()).chatStream.items[1];
    expect(item.md).toBe('最终回答');
    expect(JSON.stringify(item.exec)).toContain('内部执行输出');
    expect(JSON.stringify(item.exec)).toContain('过程思考');
  });

  it('names the thread a cross-posted message came from and jumps back to it', () => {
    const data = fixtureData();
    data.threads.push({ ...data.threads[0], id: 'source-thread', title: '来源对话' });
    data.messages[1] = {
      ...data.messages[1],
      extra: { crossPost: { sourceThreadId: 'source-thread', sourceInvocationId: 'inv-1' } },
    };
    const item = chatModels(data, fixtureUi()).chatStream.items[1];
    expect(item.relayed).toBe(true);
    expect(item.recv).toEqual([
      { thread: 'source-thread', title: '来源对话', mid: '', time: data.messages[1].timestamp },
    ]);
    expect(item.jump).toEqual({ thread: 'source-thread', mid: '' });
    expect(chatModels(fixtureData(), fixtureUi()).chatStream.items[1].jump).toBeNull();
  });

  it('keeps a stream-origin answer in the body when its output layout is unavailable', () => {
    const data = fixtureData(),
      content = 'Full answer. '.repeat(100);
    data.messages[1] = {
      ...data.messages[1],
      origin: 'stream',
      content,
      extra: {
        outputLayout: {
          v: 1,
          status: 'unavailable',
          reason: 'whole_body_replaced',
          owner: { threadId: data.threadId, catId: 'codex', turnInvocationId: 'turn' },
          contentRevision: { length: content.length, sha256: 'f'.repeat(64) },
        },
      },
    };
    const item = chatModels(data, fixtureUi()).chatStream.items[1];
    expect(item.md).toBe(content);
    expect(item.bodyLength).toBe(content.length);
    expect(item.relayed).toBe(false);
    expect(item.exec).toBeNull();
  });

  it('uses historical sender ids without substituting another configured member', () => {
    const data = fixtureData();
    data.messages[1].catId = 'retired-member';
    const vm = chatModels(data, fixtureUi());
    expect(vm.members.find((m) => m.id === 'retired-member')?.name).toBe('retired-member');
    expect(vm.chatStream.items[1].who).toBe('retired-member');
  });

  it('never projects recalled bodies or stale quote previews', () => {
    const data = fixtureData();
    data.messages[0].content = 'private recalled body';
    data.messages[0].extra = { recall: { version: 1, exposure: 'seen', recalledAt: 2 } };
    data.messages[1].replyPreview = { content: 'private recalled body', senderCatId: null };
    let vm = chatModels(data, fixtureUi());
    expect(JSON.stringify(vm)).not.toContain('private recalled body');
    expect(vm.chatStream.items[0]).toMatchObject({ md: '', recalled: true });
    data.messages[0].extra.recall!.exposure = 'none';
    vm = chatModels(data, fixtureUi());
    expect(vm.chatStream.items.map((m) => m.mid)).toEqual(['reply-1']);
    expect(JSON.stringify(vm)).not.toContain('private recalled body');
  });

  it('projects the existing deployment admission into the composer lock', () => {
    const data = fixtureData();
    data.input = 'ready to send';
    data.readonly = true;
    data.updateRequired = true;
    const vm = chatModels(data, fixtureUi());
    expect(vm.chatComposer.input.locked).toBe(true);
    expect(vm.chatComposer.send.disabled).toBe(true);
    expect(vm.chatPage.connection).toMatchObject({ updateRequired: true, canReload: true });
  });

  it('admits a context-only draft but blocks a whisper without recipients', () => {
    const data = fixtureData();
    data.contexts = [{ v: 1, id: 'ctx-1', kind: 'thread', threadId: 'other', title: '另一条对话' }];
    const ui = fixtureUi();
    expect(chatModels(data, ui).chatComposer.send.disabled).toBe(false);
    ui.whisper = true;
    expect(chatModels(data, ui).chatComposer.send.disabled).toBe(true);
    ui.whisperTo = ['codex'];
    expect(chatModels(data, ui).chatComposer.send.disabled).toBe(false);
  });

  it('does not send attachments alone: a message needs words or a context attachment', () => {
    const data = fixtureData();
    data.images = [new File(['x'], 'shot.png', { type: 'image/png' })];
    expect(chatModels(data, fixtureUi()).chatComposer.send).toMatchObject({ disabled: true, stop: false });
    data.executions = [{ threadId: data.threadId } as unknown as (typeof data.executions)[number]];
    expect(chatModels(data, fixtureUi()).chatComposer.send).toMatchObject({ disabled: true, stop: false });
    data.input = 'see this';
    expect(chatModels(data, fixtureUi()).chatComposer.send).toMatchObject({ disabled: false, stop: false });
    data.input = '';
    data.images = [];
    expect(chatModels(data, fixtureUi()).chatComposer.send).toMatchObject({ disabled: false, stop: true });
  });
});

it('projects proven final text and ordered commentary/tools, and ignores it after recall or a body change', async () => {
  const { createHash } = await import('node:crypto');
  const { projectReplyOutput } = await import('@/components/reply-layers/reply-output');
  const data = fixtureData(),
    ui = fixtureUi(),
    content = 'before\n\nanswer',
    hash = createHash('sha256').update(content).digest('hex');
  const message = data.messages[1];
  message.content = content;
  message.origin = 'stream';
  message.catId = 'codex';
  message.toolEvents = [{ id: 'tool', executionRef: 'turn', type: 'tool_use', label: 'read source', timestamp: 1 }];
  message.extra = {
    stream: { invocationId: 'turn' },
    outputLayout: {
      v: 1,
      status: 'available',
      owner: { threadId: data.threadId, catId: 'codex', turnInvocationId: 'turn' },
      contentRevision: { length: content.length, sha256: hash },
      runs: [
        {
          id: 'process',
          identity: { provider: 'codex', runtimeSessionId: 'native', turnId: 'turn', nativeId: 'before' },
          channel: 'commentary',
          complete: true,
          start: 0,
          end: 6,
          gluePrefixLength: 0,
        },
        {
          id: 'final',
          identity: { provider: 'codex', runtimeSessionId: 'native', turnId: 'turn', nativeId: 'answer' },
          channel: 'final',
          complete: true,
          start: 6,
          end: content.length,
          gluePrefixLength: 2,
        },
      ],
      order: [
        { kind: 'run', runId: 'process' },
        { kind: 'tool', toolEventId: 'tool', executionRef: 'turn' },
        { kind: 'run', runId: 'final' },
      ],
    },
  };
  data.outputs = { [message.id]: { content, projection: projectReplyOutput(message, data.threadId, hash) } };
  let item = chatModels(data, ui).chatStream.items[1];
  expect(item.md).toBe('answer');
  expect(item.exec?.groups.find((group) => group.key === 'tools')?.items.map((row) => row.key)).toEqual([
    'process',
    'tool',
  ]);
  message.content = 'new unverified body';
  expect(chatModels(data, ui).chatStream.items[1].md).toBe('new unverified body');
  message.extra.recall = { version: 1, exposure: 'seen', recalledAt: 3 };
  item = chatModels(data, ui).chatStream.items[1];
  expect(item).toMatchObject({ md: '', recalled: true });
  expect(JSON.stringify(item)).not.toContain('answer');
});

it('matches each mention alias and the nickname without changing the inserted handle', () => {
  const data = fixtureData(),
    ui = fixtureUi();
  data.cats[0] = { ...data.cats[0], nickname: '小太阳', mentionPatterns: ['@codex', '@reviewer', '@sunshine'] };
  for (const q of ['小太阳', 'reviewer', 'sunshine']) {
    ui.pop = { kind: 'mention', q };
    const popup = chatModels(data, ui).chatPop;
    expect('mentions' in popup && popup.mentions).toMatchObject([{ who: 'codex', ins: '@codex' }]);
  }
});
it.each(['message', 'messageId'])('puts watcher routing and the %s citation in chrome', (key) => {
  const data = fixtureData();
  data.messages[1] = {
    ...data.messages[1],
    content: `@codex\n\nNudge sentence\n\n[原话](/thread/pdl-test?${key}=original)`,
    extra: {
      targetCats: ['codex'],
      watcher: {
        kind: 'nudge',
        sourceInvocationId: 'source',
        watcherInvocationId: 'watcher',
        sourceMessageId: 'original',
      },
    },
  };
  const row = chatModels(data, fixtureUi()).chatStream.items.find((r) => r.mid === 'reply-1')!;
  expect(row.nudge).toMatchObject({ source: 'original', thread: 'pdl-test' });
  expect(row.md).toContain('Nudge sentence');
  expect(row.md).not.toContain('@codex');
  expect(row.md).not.toContain('[原话]');
});

it('retains routing warning identities and shares the canonical execution shape with composer', () => {
  const data = fixtureData(),
    ui = fixtureUi();
  data.messages[1] = {
    ...data.messages[1],
    extra: {
      routingWarnings: [
        { kind: 'handoff_blocked_by_failed_turn', targetCats: [createCatId('codex')] },
        { kind: 'cat_not_found', mention: '@missing', alternatives: [] },
      ],
    },
  };
  data.executions = [
    {
      executionId: 'parent',
      turnInvocationId: 'child',
      threadId: data.threadId,
      threadTitle: 'thread',
      catId: 'codex',
      kind: 'live_invocation',
      startedAt: Date.now(),
      cancelability: { state: 'not_cancelable', reason: 'foreign_principal' },
      inputCapabilities: {
        append: { expectedRun: { invocationId: 'child', targetId: 'codex', responseMessageId: 'older-reply' } },
      },
    } as unknown as (typeof data.executions)[number],
  ];
  const vm = chatModels(data, ui);
  expect(vm.chatStream.items.find((m) => m.mid === 'reply-1')?.routingWarnings).toEqual(
    data.messages[1].extra?.routingWarnings,
  );
  expect(vm.chatComposer.runners[0]).toMatchObject(vm.executionRows[0]);
  expect(vm.executionRows[0].actions).toMatchObject({
    id: 'parent',
    inv: 'child',
    thread: data.threadId,
    who: 'codex',
  });
});

it('shows a search answer as source rows: a picked quote, why it was picked among several, and only decided facts', () => {
  const row = (id: string, extra: object) => ({
    threadId: 't',
    threadTitle: 'Thread',
    messageId: id,
    speaker: 'codex',
    speakerLabel: 'Codex',
    snippet: { text: 'snippet ' + id },
    ...extra,
  });
  const response = {
    query: 'q',
    results: [
      row('a', {
        selection: { quote: 'quoted a', reason: 'states the rule' },
        decisionSources: [
          { status: 'decided', documentPath: 'F1.md', conclusion: 'yes' },
          { status: 'not-adopted', documentPath: 'F2.md', conclusion: 'no' },
        ],
      }),
      row('b', {}),
    ],
    meta: { answerSelection: { v: 1, catId: 'codex', requested: 2 } },
  };
  const cards = evidenceMessageCards(
    { records: { evidence: { m: { blockId: 'b', view: { response } } } } } as never,
    (id) => (id === 'codex' ? 'Codex' : id),
  );
  expect(cards.m.fields).toEqual([
    { k: 'Thread', v: 'Codex: quoted a', act: 'msgJump', args: { t: 't', mid: 'a' } },
    { k: 'Codex', v: 'states the rule' },
    { k: 'F1.md', v: 'yes' },
    { k: 'Thread', v: 'Codex: snippet b', act: 'msgJump', args: { t: 't', mid: 'b' } },
  ]);
});

it('turns a finished reply elsewhere into one notice above the composer that opens that message', () => {
  const data = fixtureData();
  data.replyNotices = [
    { threadId: 'pdl-test', catId: 'codex', messageId: 'reply-1', preview: '核对完了，结论在这里。' },
  ];
  expect(chatModels(data, fixtureUi()).chatComposer.notices).toEqual([
    {
      id: 'reply:pdl-test',
      text: '对话绑定验收 · Codex 有新回复',
      tip: '核对完了，结论在这里。',
      act: 'msgJump',
      args: { t: 'pdl-test', mid: 'reply-1' },
      dismiss: 'replyNoticeDismiss',
      dismissArgs: { t: 'pdl-test' },
    },
  ]);
});

it('holds the composer while its conversation is sending', () => {
  const data = fixtureData();
  expect(chatModels(data, fixtureUi()).chatComposer.locked).toBe(false);
  data.sending = true;
  expect(chatModels(data, fixtureUi()).chatComposer.locked).toBe(true);
});

it('lists only this conversation members when viewing as one member, and everyone when choosing a target', () => {
  const data = fixtureData(),
    ui = fixtureUi();
  data.cats.push({ ...data.cats[0], id: 'opencode-glm', displayName: 'GLM', mentionPatterns: ['@glm'] });
  ui.pop = { kind: 'people' };
  const ids = (pop: unknown) => (pop as { members: { id: string }[] }).members.map((m) => m.id);
  expect(ids(chatModels(data, ui).chatPop)).toEqual(['codex']);
  ui.pop = { kind: 'target' };
  expect(ids(chatModels(data, ui).chatPop)).toContain('opencode-glm');
});

it('excludes disabled and historical-only cats from recipient pickers while keeping them in people view', () => {
  const data = fixtureData(),
    ui = fixtureUi();
  data.cats.push(
    {
      ...data.cats[0],
      id: 'enabled-cat',
      displayName: 'Enabled',
      mentionPatterns: ['@enabled'],
      roster: { family: 'test', roles: [], lead: false, available: true, evaluation: '' },
    },
    {
      ...data.cats[0],
      id: 'disabled-cat',
      displayName: 'Disabled',
      mentionPatterns: ['@disabled'],
      roster: { family: 'test', roles: [], lead: false, available: false, evaluation: '' },
    },
  );
  data.threads[0].participants = ['codex', 'disabled-cat', 'deleted-cat'];
  data.messages.push({
    ...data.messages[0],
    id: 'hist-deleted',
    type: 'assistant',
    catId: 'deleted-cat',
    content: 'from removed cat',
  });

  const ids = (pop: unknown) => (pop as { members: { id: string }[] }).members.map((m) => m.id);

  for (const pop of [
    { kind: 'target' },
    { kind: 'whisper' },
    { kind: 'plus' },
    { kind: 'plus', page: 'whisper' },
    { kind: 'plus', page: 'prefer' },
  ]) {
    ui.pop = pop;
    expect(ids(chatModels(data, ui).chatPop)).toEqual(['codex', 'enabled-cat']);
  }

  ui.pop = { kind: 'people' };
  expect(ids(chatModels(data, ui).chatPop)).toEqual(['codex', 'disabled-cat', 'deleted-cat']);
});

it('gives one composer capsule per member, carrying every run as an entry when there are several', () => {
  const rows = [
    { who: 'sol', command: true, key: 'cmd-1' },
    { who: 'codex', command: true, key: 'cmd-2' },
    { who: 'sol', command: false, key: 'reply' },
    { who: 'sol', command: true, key: 'cmd-3' },
  ] as unknown as Parameters<typeof memberRunners>[0];
  const capsules = memberRunners(rows);
  expect(capsules.map((c) => [c.who, c.key, c.entries?.map((e) => e.key) ?? null])).toEqual([
    ['sol', 'reply', ['reply', 'cmd-1', 'cmd-3']],
    ['codex', 'cmd-2', null],
  ]);
});
