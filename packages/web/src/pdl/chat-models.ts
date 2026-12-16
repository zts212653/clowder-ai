import {
  type ActiveExecutionProjection,
  type CapabilityTip,
  CORE_COMMANDS,
  type ContextAttachment,
  type LifecycleActiveRun,
  type MessageSearchResponse,
  projectThreadWorks,
  selectCapabilityTip,
  validateCapabilityTipInventory,
} from '@cat-cafe/shared';
import { hasAssistantBody, projectEmptyResponseLifecycleNotice } from '@/components/assistant-message-renderability';
import { initialState } from '@/components/hub-cat-editor.model';
import { pluginDeliveryReceipt } from '@/components/message-dispatch-projection';
import { projectMessagePartsForImage } from '@/components/message-export-parts';
import { selectMessagesForExport } from '@/components/message-export-selection';
import type { ReplyOutputProjection } from '@/components/reply-layers/reply-output';
import { projectReplySubexecutions, type ReplySubexecution } from '@/components/reply-layers/reply-subexecution';
import { formatScheduleFields, scheduleEffect, scheduleTask } from '@/components/rich/read-schedule-approval';
import { adaptServiceState } from '@/components/settings/service-ui-adapter';
import { projectDisplayName } from '@/components/ThreadSidebar/thread-utils';
import { projectTargetReply } from '@/components/target-response-projection';
import { deduplicateRecallEvents, groupRecallEvents, recallReplyInvocationId } from '@/hooks/recall-feed-model';
import { filterRecallEvents } from '@/hooks/recall-tool-events';
import type { CatData } from '@/hooks/useCatData';
import type { RoutingPreviewState } from '@/hooks/useRoutingPreview';
import rawTips from '@/lib/capability-tips.seed.json';
import { dshModelLabel } from '@/lib/dsh-model-label';
import type { ChatMessage, QueueEntry, Thread, ToolEvent } from '@/stores/chat-types';
import { type CloudRecoveryBinding, cloudRecoveryView } from './cloud-models';
import { deliveryView, supplementView } from './delivery-models';
import { memberFullName } from './member-display';
import { type MemoryMessageBinding, memoryMessageView } from './memory-message-proposals';
import { guessAndRenderCardType, type MessageCard } from './message-cards';
import { wholeSelected } from './message-selection';
import { type ProposalBinding, proposalView, type ScheduleBinding } from './proposal-models';
import { messageRichBlocks, richBlockView } from './rich-models';
import { type QuestionBinding, runtimeAskView } from './runtime-questions';
import type { ChatUiState } from './types';

function watcherSentence(content: string, target: string | undefined, threadId: string, sourceId: string | undefined) {
  const prefix = target ? '@' + target + '\n\n' : '';
  if (prefix && content.indexOf(prefix) === 0) content = content.slice(prefix.length);
  if (sourceId)
    ['message', 'messageId'].forEach((key) => {
      const suffix =
        '\n\n[原话](/thread/' + encodeURIComponent(threadId) + '?' + key + '=' + encodeURIComponent(sourceId) + ')';
      if (content.endsWith(suffix)) content = content.slice(0, -suffix.length);
    });
  return content;
}

export interface ChatData {
  threadId: string;
  newProjectId?: string;
  defaultWorkspace?: { name: string; path: string };
  threads: Thread[];
  /** The thread list's first read is still running. */
  threadsLoading?: boolean;
  projectPins?: ReadonlySet<string>;
  projectNames?: ReadonlyMap<string, string>;
  messages: ChatMessage[];
  drafts: Record<string, boolean>;
  legacyDraft?: boolean;
  cats: CatData[];
  routingPreview: RoutingPreviewState;
  me: {
    name: string;
    mentionPatterns: string[];
    timeZone?: string;
    aliases?: string[];
    avatar?: string;
    color?: { primary: string; secondary: string };
  };
  input: string;
  images: File[];
  contexts: ContextAttachment[];
  reply: { id: string; content: string; senderCatId: string | null } | null;
  loading: boolean;
  hasMore: boolean;
  connected: boolean | null;
  forwardingBlocked?: boolean;
  readonly?: boolean;
  composerOwnerPending?: boolean;
  updateRequired?: boolean;
  uploadStatus: string;
  uploadError: string | null;
  /** Finished replies in conversations that are not open, newest first, one per conversation. */
  replyNotices: { threadId: string; catId: string; messageId: string; preview: string }[];
  /** This conversation's send is with the server: the input is held until it is taken or refused. */
  sending?: boolean;
  queue: QueueEntry[];
  executions: ActiveExecutionProjection[];
  activeRuns?: readonly LifecycleActiveRun[];
  /** Addressed plugin instances: the @ candidates. */
  pluginTargets?: import('@/hooks/usePluginMentionTargets').PluginTargets;
  live?: Record<string, Record<string, string>>;
  preparingImages: boolean;
  search?: MessageSearchResponse;
  historyEntries: string[];
  questions: Record<string, QuestionBinding>;
  outputs?: Record<string, { content: string; projection?: ReplyOutputProjection }>;
  proposals?: Record<string, ProposalBinding>;
  schedules?: Record<string, ScheduleBinding>;
  cloudRecoveries?: Record<string, CloudRecoveryBinding>;
  memoryProposals?: Record<string, MemoryMessageBinding>;
  fileUrl?: (url: string) => string;
  contextSearch?: { query: string; files: { path: string }[]; worktreeId: string | null };
  voice?: { state: string; duration: number; text: string; available: boolean };
}

const tipInventory = validateCapabilityTipInventory(rawTips);
if (!tipInventory.success) throw new Error(`Invalid capability tips inventory:\n${tipInventory.errors.join('\n')}`);
const replyTips: readonly CapabilityTip[] = tipInventory.tips ?? [];
/* The replying line: one place, content by priority — silent (status says no activity) > current action > capability tip (no output yet, one per 30 s) */
function replySlot(
  message: ChatMessage,
  status: string | undefined,
  toolCount: number,
  subagents: number,
  bodyless: boolean,
  now: number,
  startedAt: number = message.timestamp,
) {
  const events = message.toolEvents ?? [];
  // Elapsed time is data for the running line: a 70s turn with no body otherwise looks frozen.
  // `message.timestamp` advances with stream chunks (timeline activity), so the reply clock must
  // use the run's stable start time instead of the latest activity time.
  const elapsedSeconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (status === 'alive_but_silent' || status === 'suspected_stall')
    return {
      quiet: true,
      elapsedSeconds,
      minutes: Math.floor((now - Math.max(startedAt, ...events.map((e) => e.timestamp))) / 60_000),
    };
  const act = events.findLast((e) => e.type === 'tool_use');
  if (act)
    return {
      elapsedSeconds,
      roll: {
        a: act.label || act.toolName,
        tools: toolCount,
        subs: subagents,
        at: act.timestamp,
        startedAt,
        s: `${elapsedSeconds}s`,
      },
    };
  if (!bodyless) return { elapsedSeconds };
  const tip = selectCapabilityTip(replyTips, {
    contexts: ['thinking', 'long_running'],
    audience: 'cvo',
    rotationKey: Math.floor((now - startedAt) / 30_000),
  });
  return tip
    ? { tip: { tipId: tip.id, context: 'thinking', surface: 'pending_bubble' }, tipText: tip.body, elapsedSeconds }
    : { elapsedSeconds };
}

const executionViews = new WeakMap<
  ChatMessage,
  {
    output: ReplyOutputProjection | undefined;
    stdout: string;
    threadId: string;
    events: ChatMessage['toolEvents'];
    thinking: string | undefined;
    subevents: ChatMessage['metadata'];
    streaming: boolean | undefined;
    value: ReturnType<typeof buildExecutionVM>;
  }
>();
// Only settled, standalone text rows use this cache. Cards and cross-message/owner projections keep reading
// their sources each pass; a hit must not remove their subscriptions or retain a stale disposition.
const messageViews = new WeakMap<ChatMessage, { inputs: readonly unknown[]; value: unknown }>();
function executionVM(
  message: ChatMessage,
  output: ReplyOutputProjection | undefined,
  stdout: string,
  threadId: string,
) {
  const old = executionViews.get(message);
  if (
    old &&
    old.output === output &&
    old.stdout === stdout &&
    old.threadId === threadId &&
    old.events === message.toolEvents &&
    old.thinking === message.thinking &&
    old.subevents === message.metadata &&
    old.streaming === message.isStreaming
  )
    return old.value;
  const value = buildExecutionVM(message, output, stdout, threadId);
  executionViews.set(message, {
    output,
    stdout,
    threadId,
    events: message.toolEvents,
    thinking: message.thinking,
    subevents: message.metadata,
    streaming: message.isStreaming,
    value,
  });
  return value;
}
function buildExecutionVM(
  message: ChatMessage,
  output: ReplyOutputProjection | undefined,
  stdout: string,
  dataThreadId: string,
) {
  const events = message.toolEvents ?? [],
    seen = new Set<string>();
  const pairKey = (event: ToolEvent) =>
    event.toolUseId && event.executionRef ? JSON.stringify([event.executionRef, event.toolUseId]) : event.id;
  const byId = new Map<string, ToolEvent>(),
    keys = new Map<ToolEvent, string>(),
    pairs = new Map<string, { call?: ToolEvent; result?: ToolEvent }>();
  for (const event of events) {
    if (!byId.has(event.id)) byId.set(event.id, event);
    const key = pairKey(event),
      pair = pairs.get(key) ?? {};
    keys.set(event, key);
    if (event.type === 'tool_use' && !pair.call) pair.call = event;
    if (event.type === 'tool_result' && !pair.result) pair.result = event;
    pairs.set(key, pair);
  }
  const order = output ? output.record : events.map((event) => ({ kind: 'tool' as const, id: event.id }));
  type Row = {
    key: string;
    title?: string;
    kind: 'tool' | 'commentary' | 'subagent' | 'thinking';
    status?: string;
    detail?: string;
    details?: {
      key: string;
      source: {
        kind: 'cli_output';
        threadId: string;
        messageId: string;
        toolUseId: string;
        executionRef: string;
        part: 'call' | 'input' | 'result' | 'meta';
      } | null;
      part: string;
      tool?: { call: ToolEvent | undefined; label: string; input: string | undefined; part: string; result: string };
      text?: string;
    }[];
  };
  const tools = order.flatMap<Row>((entry) => {
    if (entry.kind === 'text')
      return [
        {
          key: entry.id,
          title: entry.text,
          kind: 'commentary',
          detail: entry.text,
        },
      ];
    const event = byId.get(entry.id)!;
    const key = keys.get(event)!;
    if (seen.has(key)) return [];
    seen.add(key);
    const { call, result } = pairs.get(key)!;
    const name = call?.toolName;
    const input = result?.inputDetail ?? call?.inputDetail ?? call?.detail;
    const body = result?.detail;
    const parts = [
      { part: 'call' as const, text: call?.label ?? name },
      { part: 'input' as const, text: input },
      { part: 'result' as const, text: body },
      { part: 'meta' as const, text: result?.resultMeta },
    ];
    return [
      {
        key: call?.id ?? event.id,
        kind: 'tool',
        title: call ? call.toolName || call.label : event.label, // the tool's name; its label (who → tool) is in the details
        status: result?.status,
        details: parts
          .filter((p) => p.text !== undefined && p.text !== '')
          .map((p) => ({
            key: JSON.stringify([message.id, event.executionRef, event.toolUseId, p.part]),
            source:
              event.toolUseId && event.executionRef
                ? {
                    kind: 'cli_output' as const,
                    threadId: dataThreadId,
                    messageId: message.id,
                    toolUseId: event.toolUseId,
                    executionRef: event.executionRef,
                    part: p.part,
                  }
                : null,
            part: p.part,
            ...(p.part === 'result' && name
              ? { tool: { call, label: event.label, input, part: p.part, result: p.text! } }
              : { text: p.text! }),
          })),
      },
    ];
  });
  if (!output && stdout)
    tools.unshift({
      key: message.id + '-stdout',
      title: stdout,
      kind: 'commentary',
    });
  const subagents = (items: ReplySubexecution[]): Row[] =>
    items.flatMap((item) => [
      {
        key: item.key,
        title: item.nickname || item.taskId,
        kind: 'subagent',
        status: item.status,
        detail: item.messages.map((message) => message.content).join('\n\n'),
      },
      ...subagents(item.children),
    ]);
  const subs: Row[] = subagents(projectReplySubexecutions(message.metadata?.subexecutionEvents ?? []).roots);
  if (!tools.length && !message.thinking && !subs.length) return null;
  const thinking: Row[] = message.thinking
    ? [{ key: message.id + '-thinking', kind: 'thinking', title: message.thinking, detail: message.thinking }]
    : [];
  return {
    id: `exec-${message.id}`,
    live: !!message.isStreaming,
    groups: [
      {
        key: 'thinking',
        kind: 'thinking',
        items: thinking,
      },
      { key: 'subagents', kind: 'subagents', items: subs },
      { key: 'tools', kind: 'tools', items: tools },
    ],
  };
}

export function composerTrigger(text: string, caret: number): ChatUiState['pop'] {
  const mention = /(^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
  if (mention)
    return { kind: 'mention', typed: true, q: mention[2], start: caret - mention[2].length - 1, end: caret, i: 0 };
  const match = /(^|\s)#([^\s#]*)$/.exec(text.slice(0, caret));
  if (match) return { kind: 'ctx', typed: true, q: match[2], start: caret - match[2].length - 1, end: caret, i: 0 };
  return null;
}

export interface ChatProjectionInput {
  project?: {
    general?: ReturnType<typeof import('./useGeneralBindings').useGeneralBindings>['data'];
    sources?: ReturnType<typeof import('./useMessageSourceBindings').useMessageSourceBindings>['data'];
    reviews?: ReturnType<typeof import('./useReviewBindings').useReviewBindings>['data'];
    voice?: ReturnType<typeof import('./useVoiceBindings').useVoiceBindings>['data'];
    workbench?: ReturnType<typeof import('./useWorkbenchBindings').useWorkbenchBindings>['data'];
  };
  outputPreference?: { mode: string; status: string; error: unknown };
  admission?: {
    ready?: boolean;
    optionsLocked?: boolean;
    preferredCats?: string[];
    title?: string;
    pinned?: boolean;
    homeState?: { busy: boolean; state: string };
  };
  export?: {
    mids: readonly string[] | null;
    items?: readonly import('@cat-cafe/shared').ResolvedMessageSelectionItem[];
  };
}
/** A search answer: each source row opens its message; a member's pick shows the quoted passage and, among several, why it was picked. */
export function evidenceMessageCards(
  source: NonNullable<ChatProjectionInput['project']>['sources'],
  name: (catId: string) => string,
) {
  if (source?.error) return {};
  return Object.fromEntries(
    Object.entries(source?.records.evidence ?? {}).map(([mid, { blockId, view }]) => {
      const { results, meta } = view.response,
        picker = meta.answerSelection && results.length > 1 ? name(meta.answerSelection.catId) : '';
      return [
        mid,
        {
          blockId,
          title: view.response.query,
          foldStyle: 'middle',
          fields: results.flatMap((row) => [
            {
              k: row.threadTitle,
              v: `${row.speakerLabel ?? row.speaker}: ${row.selection?.quote ?? row.snippet.text}`,
              act: 'msgJump',
              args: { t: row.threadId, mid: row.messageId },
            },
            ...(picker && row.selection ? [{ k: picker, v: row.selection.reason }] : []),
            ...(row.decisionSources ?? [])
              .filter((decision) => decision.status === 'decided')
              .map((decision) => ({ k: decision.documentPath, v: decision.conclusion })),
          ]),
        },
      ];
    }),
  );
}
function messageRecallCounts(data: ChatData, source: NonNullable<ChatProjectionInput['project']>['workbench']) {
  const live = data.messages.flatMap((message) =>
      message.extra?.crossPost || message.lifecycle?.kind === 'input'
        ? []
        : filterRecallEvents(message.toolEvents ?? []).map((event) => ({
            ...event,
            catId: message.catId,
            invocationId: recallReplyInvocationId(message),
            messageId: message.id,
            replyTimestamp: message.timestamp,
          })),
    ),
    events = deduplicateRecallEvents(
      live,
      source?.recall.events.map((event) => ({
        ...event,
        messageId: event.reply?.id ?? event.messageId,
        replyTimestamp: event.reply?.timestamp ?? event.replyTimestamp,
      })) ?? [],
    );
  return Object.fromEntries(
    groupRecallEvents(events, data.messages).flatMap((group) =>
      group.messageId ? [[group.messageId, group.events.length]] : [],
    ),
  );
}

function isPluginReplying(message: ChatMessage, timeline: readonly ChatMessage[]) {
  const reply = projectTargetReply(message, timeline);
  return !!reply?.showFrame && !reply.terminal;
}
function messageSender(message: ChatMessage) {
  return (
    message.from ??
    (message.type === 'user'
      ? { kind: 'user' as const, userId: 'me' }
      : message.catId
        ? { kind: 'agent' as const, catId: message.catId }
        : { kind: 'system' as const, service: 'clowder' })
  );
}

/** Console projection: its caller supplies the held raw snapshot, never a React model reader. */
/** A draft image's preview address: one object URL per picked File, reused across renders. */
const draftSources = new WeakMap<File, string>();
function draftSource(file: File): string {
  let url = draftSources.get(file);
  if (!url) {
    url = URL.createObjectURL(file);
    draftSources.set(file, url);
  }
  return url;
}

export function activeExecutionRows(data: ChatData, ui: ChatUiState) {
  return data.executions.map((x) => {
    const cat = data.cats.find((cat) => cat.id === x.catId),
      command = x.kind === 'managed_command';
    const preparing = x.phase === 'preparing';
    const status = preparing ? undefined : data.live?.[x.threadId]?.[x.catId],
      seconds = Math.floor((Date.now() - x.startedAt) / 1000);
    return {
      key: x.executionId,
      who: x.catId,
      name: cat?.displayName ?? x.catId,
      handle: cat?.mentionPatterns[0] ?? '',
      command,
      kind: x.executionKind === 'watcher' ? 'watch' : command ? 'command' : 'reply',
      activity: x.activity,
      what: x.activity,
      preparing,
      preparationExecutionId: preparing ? x.executionId : undefined,
      cur: ui.target === x.catId,
      thread: x.threadTitle || x.threadId,
      here: x.threadId === data.threadId,
      startedAt: x.startedAt,
      seconds,
      time: seconds,
      ticking: true,
      error: status === 'error',
      quiet: status === 'alive_but_silent' || status === 'suspected_stall',
      actions: {
        id: x.executionId,
        inv: x.turnInvocationId,
        thread: x.threadId,
        who: x.catId,
        startedAt: x.startedAt,
        cmd: command,
        name: cat?.displayName ?? x.catId,
        activity: x.activity,
        cancel: x.cancelability,
      },
    };
  });
}
/** One composer capsule per member: the reply when there is one; with several runs (a reply and background
 * commands) the capsule carries them all as entries, one row each when it expands. */
export function memberRunners(rows: ReturnType<typeof activeExecutionRows>) {
  const byMember = new Map<string, typeof rows>();
  for (const row of rows) byMember.set(row.who, [...(byMember.get(row.who) ?? []), row]);
  return [...byMember.values()].map((runs) => {
    const ordered = [...runs.filter((r) => !r.command), ...runs.filter((r) => r.command)];
    return { ...ordered[0], entries: ordered.length > 1 ? ordered : null };
  });
}
export function isQueueRetryWaiting(entry: QueueEntry) {
  return (
    entry.status === 'queued' &&
    (entry.retryAt !== undefined || !!entry.recoveryActions?.some((action) => action.kind === 'retry_target'))
  );
}

export function chatModels(data: ChatData, ui: ChatUiState, input?: ChatProjectionInput) {
  const raw = data,
    project = input?.project;
  const viewCat = () => {
    const bound = project?.general?.view;
    return bound?.threadId === data.threadId
      ? bound.value.effective.mode === 'cat'
        ? bound.value.effective.catId
        : null
      : ui.viewCat;
  };
  const related = {
    get evidenceCards() {
      return evidenceMessageCards(project?.sources, (id) => {
        const cat = data.cats.find((c) => c.id === id);
        return cat?.nickname || cat?.displayName || id;
      });
    },
    get messageWorks() {
      return project?.sources?.records.works;
    },
    get generations() {
      return project?.sources?.records.generations;
    },
    get contextWorks() {
      return project?.reviews
        ? projectThreadWorks(project.reviews.global.artifacts, project.reviews.global.workLineage === 'resolved')
            .filter((work) => work.work)
            .map((work) => ({ workId: work.work!.contentRef, version: work.work!.ownerRevision, title: work.name }))
        : [];
    },
    get recallCounts() {
      return messageRecallCounts(raw, project?.workbench);
    },
  };
  const services = () => project?.voice?.services,
    available = (feature: string) => {
      const value = services();
      return value
        ? value.items.map(adaptServiceState).some((service) => service.features.includes(feature) && service.running)
        : false;
    };

  const messages = () =>
    data.messages
      .filter((m) => m.extra?.recall?.exposure !== 'none')
      .map((m) =>
        m.extra?.recall
          ? ({
              id: m.id,
              type: m.type,
              from: m.from,
              timestamp: m.timestamp,
              content: '',
              extra: { recall: m.extra.recall },
            } as ChatMessage)
          : m,
      );
  const safePreview = (mid: string | undefined, text: string) =>
    mid && data.messages.find((m) => m.id === mid)?.extra?.recall ? '' : text;
  // One list of who can be @-mentioned: members, you and plugin instances, each with every handle that names it.
  // The composer's candidates and the recognition (and colour) of an @ in a message both come from it.
  const mentionables = () => [
    ...data.cats.map((cat) => ({
      who: { kind: 'agent' as const, catId: cat.id },
      name: cat.nickname || cat.displayName,
      handles: cat.mentionPatterns,
    })),
    { who: { kind: 'user' as const }, name: data.me.name, handles: data.me.mentionPatterns },
    ...(data.pluginTargets?.targets ?? []).map((target) => ({
      who: { kind: 'plugin' as const, instanceId: target.id },
      name: target.displayName,
      handles: [`@${target.alias}`],
    })),
  ];
  const memberCatalog = () => {
    const followDefault = ui.lang === 'en' ? 'Use local default' : '跟随本机默认';
    const followSuffix = ui.lang === 'en' ? 'follows local' : '跟随本机';
    return data.cats.map((cat) => {
      const modelLabel = dshModelLabel(cat.defaultModel);
      const followsLocal = cat.configurationSource === 'native_tool' && !cat.defaultModel;
      const effort = cat.cli?.effort ?? '';
      const name = cat.nickname || cat.displayName;
      const breed = (cat.breedDisplayName === name ? cat.name : cat.breedDisplayName) ?? '';
      return {
        id: cat.id,
        name,
        handle: cat.mentionPatterns[0] ?? '',
        avatarPath: cat.avatar,
        color: cat.color,
        model: cat.defaultModel,
        // A DSH member stores an opaque [provider, model] ACP route; the card must not print that tuple.
        modelLabel,
        effort,
        followsLocal,
        full: memberFullName({
          breed,
          name,
          model: cat.defaultModel,
          modelLabel,
          effort,
          followsLocal,
          followDefault,
          followSuffix,
        }),
        role: cat.roleDescription,
        breed,
      };
    });
  };
  const members = () => {
    const rows = [...memberCatalog()];
    for (const id of new Set(messages().flatMap((m) => (m.catId ? [m.catId] : []))))
      if (!rows.some((m) => m.id === id))
        rows.push({
          id,
          name: id,
          handle: '',
          avatarPath: '',
          color: { primary: '', secondary: '' },
          model: '',
          modelLabel: '',
          effort: '',
          followsLocal: false,
          full: id,
          role: '',
          breed: '',
        });
    return rows;
  };
  const thread = () => data.threads.find((item) => item.id === data.threadId);
  // This conversation's members: its participants, or the members who have spoken in it.
  const conversationMembers = () => {
    const participants = thread()?.participants ?? [];
    if (participants.length) return participants;
    return [...new Set(data.messages.flatMap((m) => (m.type === 'assistant' && m.catId ? [m.catId] : [])))];
  };
  const recipients = () =>
    ui.whisper
      ? ui.whisperTo
      : ui.target
        ? [ui.target]
        : data.routingPreview.status === 'ready'
          ? data.routingPreview.targetCats
          : [];
  const target = () => recipients()[0] || '';
  const recipientMembers = () =>
    recipients().map((id) => members().find((m) => m.id === id) ?? { name: id, handle: '' });
  const preferredIds = () =>
    data.threadId === 'default' ? (input?.admission?.preferredCats ?? []) : (thread()?.preferredCats ?? []);
  const connection = () => ({
    updateRequired: !!data.updateRequired,
    canReload: !!data.updateRequired,
    isReadonly: !!data.readonly,
    forwardingBlocked: data.forwardingBlocked !== false,
  });
  const availableMemberIds = () => data.cats.filter((cat) => cat.roster?.available !== false).map((cat) => cat.id);
  const memberItems = (selected: readonly string[], among?: readonly string[]) =>
    members()
      .filter((member) => !among || among.includes(member.id))
      .map((member) => {
        const execution = data.executions.find((e) => e.catId === member.id && e.threadId === data.threadId);
        return {
          id: member.id,
          name: member.name,
          full: member.full,
          handle: member.handle,
          executing: !!execution,
          state: execution ? (execution.kind === 'live_invocation' ? 'reply' : 'command') : 'idle',
          selected: selected.includes(member.id),
        };
      });
  // A restored input can already be in local History. Only the same undelivered source belongs in Queue.
  const pendingRetry = (message: ChatMessage) =>
    message.type === 'user' &&
    !message.lifecycle?.dispatchRefs?.length &&
    data.queue.some(
      (q) =>
        q.threadId === data.threadId && q.messageId === message.id && q.status === 'queued' && q.retryAt !== undefined,
    );
  // A plugin's reply carrier is the reply's typing row until the reply arrives; a result without content shows nothing.
  const sourceMessages = (timeline = messages()) =>
    timeline
      .filter((m) => !m.queuedEntryId && !pendingRetry(m) && m.extra?.systemKind !== 'context_briefing')
      .filter((m) => !(m.from?.kind === 'plugin' && m.extra?.targetResponseResult && !hasAssistantBody(m)))
      .filter((m) => !pluginDeliveryReceipt(m) || isPluginReplying(m, timeline))
      .filter((m) => !viewCat() || m.type === 'user' || m.catId === viewCat());
  /** Still replying: streaming, or the processing response the active run is writing (before its first output). */
  const replying = (message: ChatMessage) => {
    const lifecycle = message.lifecycle;
    return (
      !!message.isStreaming ||
      (lifecycle?.kind === 'response' &&
        lifecycle.status === 'processing' &&
        !!data.activeRuns?.some(
          (run) => run.responseMessageId === message.id && run.invocationId === lifecycle.invocationId,
        ))
    );
  };
  const text = (message: ChatMessage) => {
    const verified = data.outputs?.[message.id],
      output = message.extra?.outputLayout && verified?.content === message.content ? verified.projection : undefined,
      stream =
        message.origin === 'stream' &&
        !(message.lifecycle?.kind === 'response' && message.lifecycle.status === 'failed'),
      body = message.extra?.watcher
        ? watcherSentence(
            message.content,
            message.extra.targetCats?.[0],
            data.threadId,
            message.extra.watcher.sourceMessageId,
          )
        : output
          ? output.answers.map((run) => run.text).join('\n\n')
          : stream
            ? (message.extra?.stream?.speechContent ??
              (message.extra?.stream?.cliStdout === '' && message.content
                ? message.content
                : message.extra?.stream?.cliStdout) ??
              message.content)
            : message.content,
      stdout = stream && message.extra?.stream?.cliStdout !== body ? (message.extra?.stream?.cliStdout ?? '') : '';
    const md = output
      ? body
      : body ||
        (message.contentBlocks ?? [])
          .flatMap((b) =>
            b.type === 'text'
              ? [b.text]
              : b.type === 'code'
                ? ['```' + (b.language ?? '') + '\n' + b.code + '\n```']
                : [],
          )
          .join('\n\n') ||
        (replying(message) ? '' : projectEmptyResponseLifecycleNotice(message)?.label) ||
        '';
    return { output, body, stdout, md };
  };
  // Records that belong to a message, by its id: each message reads only its own
  const byMessage = <T>(records: Record<string, T> | undefined, mid: (record: T) => string | undefined) => {
    const out = new Map<string, string[]>();
    Object.entries(records ?? {}).forEach(([key, record]) => {
      const id = mid(record);
      if (id) out.set(id, [...(out.get(id) ?? []), key]);
    });
    return out;
  };
  // The stream's rows and how one row becomes an item: a list can build (and keep) each item on its own
  const streamParts = () => {
    const evidenceCards = related.evidenceCards,
      recallCounts = related.recallCounts,
      timeline = messages(),
      rows = sourceMessages(timeline),
      proposalsOf = byMessage(data.proposals, (p) => p.target.mid),
      schedulesOf = byMessage(data.schedules, (s) => s.mid),
      memoryOf = byMessage(data.memoryProposals, (binding) => binding.target.mid),
      recalledIds = new Set(data.messages.filter((m) => m.extra?.recall).map((m) => m.id));
    const item = (message: (typeof rows)[number], i: number) => {
      const from = messageSender(message),
        { output, body, stdout, md } = text(message);
      const frame = pluginDeliveryReceipt(message) ? projectTargetReply(message, timeline) : undefined;
      const usage =
        message.type === 'assistant' && !message.isStreaming && !frame ? message.metadata?.usage : undefined;
      const execution = executionVM(message, output, stdout, data.threadId);
      const toolCount = execution?.groups[2].items.filter((row) => row.kind === 'tool').length ?? 0;
      const replyStartedAt =
        data.activeRuns?.find((run) => run.responseMessageId === message.id)?.startedAt ?? message.timestamp;
      const slot = replying(message)
        ? replySlot(
            message,
            data.live?.[data.threadId]?.[message.catId ?? ''],
            toolCount,
            execution?.groups[1].items.length ?? 0,
            !body,
            Date.now(),
            replyStartedAt,
          )
        : null;
      // A reply is the author row plus either the tip or the message card: with nothing yet but a tip, only the tip.
      const tipOnly = !!slot?.tip && !body && !execution?.groups.some((group) => group.items.length);
      const cards = guessAndRenderCardType(message, data.threadId),
        ask = cards.find((c): c is Extract<MessageCard, { type: 'ask' }> => c.type === 'ask'),
        work = cards.find(
          (c): c is Extract<MessageCard, { type: 'work' }> =>
            c.type === 'work' && !!related.messageWorks?.[message.id + ':' + c.blockId],
        );
      const record = ask ? data.questions[ask.interactionId] : undefined;
      const bound =
        record?.record?.cardRef?.messageId === message.id &&
        record.record.cardRef.blockId === ask?.blockId &&
        record.record.cardRef.threadId === data.threadId;
      const interactive = bound && record?.current && record.record?.request.kind ? record.record : undefined;
      const proposal = (proposalsOf.get(message.id) ?? []).map((key) => data.proposals![key]).find((p) => p.record);
      const schedule = (schedulesOf.get(message.id) ?? []).map((key) => data.schedules![key]).find((s) => s.proposal);
      const scheduleRecord = schedule?.proposal;
      const scheduleSettled = scheduleRecord?.status === 'approved' || scheduleRecord?.status === 'rejected';
      const cloud = data.cloudRecoveries?.[message.id];
      const memory = (memoryOf.get(message.id) ?? []).map((key) => data.memoryProposals![key])[0];
      return {
        kind: evidenceCards?.[message.id]
          ? 'evidence'
          : work
            ? 'workref'
            : cloud
              ? 'cloudRecovery'
              : memory
                ? memory.target.feature === 'F276'
                  ? 'memprop'
                  : 'proposal'
                : scheduleRecord
                  ? 'proposal'
                  : proposal
                    ? 'proposal'
                    : ask
                      ? 'ask'
                      : message.summary
                        ? 'summary'
                        : message.type === 'user'
                          ? 'user'
                          : frame
                            ? 'typing'
                            : message.type === 'system'
                              ? 'sys'
                              : replying(message) && !body
                                ? 'typing'
                                : 'cat',
        picking: ui.multi,
        picked: ui.picked[message.id] ? (wholeSelected(message, ui.picked[message.id]) ? true : 'mixed') : false,
        key: message.id,
        mid: message.id,
        i,
        who: frame ? frame.targetId : message.catId,
        from: frame ? ({ kind: 'plugin', instanceId: frame.targetId } as typeof from) : from,
        source: message.source,
        time: message.timestamp,
        chips: (message.contentBlocks ?? []).flatMap((b) =>
          b.type === 'context_attachment' && b.attachment.kind === 'work' ? [b.attachment] : [],
        ),
        md: frame ? '' : md,
        bodyLength: frame ? 0 : md.length,
        relayed: !!message.extra?.crossPost,
        ...(() => {
          // A message another thread posted here: the capsule names that thread and the message jumps back to it.
          const source = message.extra?.crossPost?.sourceThreadId;
          if (!source || source === data.threadId) return { recv: [], jump: null };
          const title = data.threads.find((t) => t.id === source)?.title || source;
          return {
            recv: [{ thread: source, title, mid: '', time: message.timestamp }],
            jump: { thread: source, mid: '' },
          };
        })(),
        recalled: !!message.extra?.recall,
        card:
          evidenceCards?.[message.id] ??
          (() => {
            const artifact = work && related.messageWorks?.[message.id + ':' + work.blockId];
            const ref = artifact?.work;
            return ref
              ? {
                  title: artifact.name,
                  wi: { contentRef: ref.contentRef, threadId: data.threadId },
                  rev: ref.ownerRevision,
                  latest: ref.currentOwnerRevision > ref.ownerRevision ? { rev: ref.currentOwnerRevision } : null,
                }
              : null;
          })() ??
          (cloud
            ? cloudRecoveryView(cloud)
            : memory
              ? memoryMessageView(memory, ui.f)
              : scheduleRecord
                ? (() => {
                    const task = scheduleTask(scheduleRecord);
                    const language = ui.lang === 'en' ? 'en' : 'zh';
                    const threadTitle = task.deliveryThreadId
                      ? (data.threads.find((entry) => entry.id === task.deliveryThreadId)?.title ?? undefined)
                      : undefined;
                    const fields = formatScheduleFields(scheduleRecord, {
                      language,
                      threadTitle,
                    });
                    return {
                      title: task.display.label,
                      schedule: scheduleRecord,
                      task,
                      ...(fields ? { fields } : {}),
                      load: schedule!.current || scheduleSettled ? '' : 'loading',
                      canApproveSchedule: !scheduleSettled && !schedule!.blocked && !schedule!.drifted,
                      changes: (() => {
                        const mutation = scheduleRecord.mutation;
                        if (mutation.kind !== 'update') return [];
                        const template = schedule!.templates?.find(
                          (entry) => entry.templateId === mutation.taskSnapshot.templateId,
                        );
                        return Object.keys({ ...mutation.taskSnapshot.params, ...mutation.params })
                          .filter(
                            (key) =>
                              JSON.stringify(mutation.taskSnapshot.params[key]) !==
                              JSON.stringify(mutation.params[key]),
                          )
                          .map((key) => ({
                            key,
                            description: template?.paramSchema[key]?.description,
                            before: mutation.taskSnapshot.params[key],
                            after: mutation.params[key],
                          }));
                      })(),
                      effect: scheduleEffect(scheduleRecord) !== null,
                      scheduleError: schedule!.error || schedule!.templateError,
                      canEditInPlace: false,
                      canRequestChange: false,
                      decided: scheduleSettled,
                      result: scheduleSettled
                        ? {
                            key: scheduleRecord.proposalId,
                            status: scheduleRecord.status,
                            reason: scheduleRecord.status,
                          }
                        : null,
                    };
                  })()
                : proposal
                  ? proposalView(
                      proposal,
                      !!ui.editing?.[message.id],
                      !!ui.asking?.[message.id],
                      ui.f,
                      messageRichBlocks(message).find((b) => b.id === proposal.target.blockId),
                    )
                  : ask
                    ? runtimeAskView(
                        bound
                          ? record
                          : record
                            ? { ...record, record: undefined, failed: record.failed || !!record.record }
                            : undefined,
                        message.id,
                        ui.f,
                        ui.runtime?.drafts[ask.interactionId]?.values,
                      )
                    : message.summary
                      ? {
                          title: message.summary.topic,
                          conclusions: message.summary.conclusions,
                          openQuestions: message.summary.openQuestions,
                        }
                      : null),
        quote:
          message.replyTo && message.replyPreview
            ? {
                mid: message.replyTo,
                text: recalledIds.has(message.replyTo) ? '' : message.replyPreview.content,
                markdown: true,
                from: message.replyPreview.senderCatId
                  ? { kind: 'agent', catId: message.replyPreview.senderCatId }
                  : { kind: 'user', userId: 'me' },
              }
            : null,
        rich: message.extra?.rich?.blocks ?? [],
        request: interactive?.request,
        terminal: interactive?.terminal,
        q: interactive
          ? [
              interactive.request.title,
              ...(interactive.request.kind === 'question' ? interactive.request.questions.map((q) => q.question) : []),
            ].join(' ')
          : body,
        error: message.variant === 'error',
        routingWarnings: message.extra?.routingWarnings ?? [],
        watcher: message.extra?.watcher,
        nudge: message.extra?.watcher
          ? {
              target:
                members().find((m) => m.id === message.extra?.targetCats?.[0])?.name ??
                message.extra.targetCats?.[0] ??
                '',
              source: message.extra.watcher.sourceMessageId,
              thread: data.threadId,
            }
          : null,
        actsCtx: {
          mid: message.id,
          threadId: data.threadId,
          messageId: message.id,
          blockId: work?.blockId,
          i,
          copy: message.content,
          fromMember: from.kind === 'agent',
          isCat: from.kind === 'agent',
          // 相关处置 only on a finished member message carrying a [爪感差 signal in its own thread
          paw:
            !message.isStreaming &&
            !!message.catId &&
            message.content.includes('[爪感差') &&
            !(message.extra?.crossPost?.sourceThreadId && message.extra.crossPost.sourceThreadId !== data.threadId),
          speaking: ui.speaking === message.id,
        },
        delivery: deliveryView(message, timeline, data.activeRuns ?? [], data.threadId).map((item) => {
          // The delivery moves with the member's run in this thread while delivered, being read, or its reply to this
          // message is still running; nothing after that or when delivery failed. Its text is separate.
          const member = data.live?.[data.threadId]?.[item.who];
          return {
            ...item,
            live:
              (item.state === 'busy' || item.state === 'delivered' || item.processing) &&
              !item.cloud &&
              !item.responseState &&
              member !== 'done'
                ? (member ?? '')
                : '',
          };
        }),
        supp: supplementView(
          message,
          timeline,
          (id) => members().find((m) => m.id === id)?.name ?? id,
          data.me.name,
          related.generations?.[message.id],
          ui.lang,
        ),
        tip: tipOnly ? slot!.tipText : null,
        usage: usage
          ? [
              { kind: 'input', value: usage.inputTokens },
              { kind: 'output', value: usage.outputTokens },
              {
                kind: 'total',
                value:
                  usage.inputTokens != null &&
                  usage.outputTokens != null &&
                  usage.totalTokens === usage.inputTokens + usage.outputTokens
                    ? undefined
                    : usage.totalTokens,
              },
              { kind: 'cacheRead', value: usage.cacheReadTokens },
              { kind: usage.costEstimated ? 'estimatedCost' : 'cost', value: usage.costUsd },
              { kind: 'duration', value: usage.durationMs },
            ].filter(({ value }) => value != null)
          : null,
        meta: frame
          ? { kind: 'typing' }
          : !tipOnly && (execution || replying(message) || recallCounts?.[message.id])
            ? {
                ...slot,
                open: ui.execOpen[message.id] ?? !!ui.recordExpanded,
                kind: replying(message) ? 'typing' : 'cat',
                toolCount,
                totalTools: toolCount,
                errors: execution?.groups[2].items.filter((row) => row.status === 'error').length ?? 0,
                subagents: execution?.groups[1].items.length ?? 0,
                processCount: output?.processCount ?? 0,
                model: message.metadata?.model,
                recall: recallCounts ? (recallCounts[message.id] ?? 0) : null,
              }
            : null,
        exec: execution,
        ownerCard: (() => {
          const c = cards.find((x) => x.type === 'frustration' || x.type === 'custody' || x.type === 'cbauth');
          return c ? { type: c.type, blockId: c.type === 'custody' ? '' : c.blockId } : null;
        })(),
        embeds: messageRichBlocks(message)
          .filter(
            (block) =>
              !cards.some((c) => (c.type === 'evidence' || c.type === 'work') && c.blockId === block.id) &&
              block.id !== proposal?.target.blockId &&
              block.id !== memory?.target.block.id &&
              block.id !== schedule?.blockId &&
              block.id !== ask?.blockId,
          )
          .flatMap((block) => {
            const rich = richBlockView(
              block,
              message.id,
              data.fileUrl ?? ((url) => url),
              ui.f,
              messageRichBlocks(message),
            );
            const registered = related.messageWorks?.[message.id + ':' + block.id]?.work;
            if (rich?.file && registered)
              rich.file.work = JSON.stringify({
                threadId: data.threadId,
                contentRef: registered.contentRef,
                ownerRevision: registered.ownerRevision,
              });
            if (rich && ui.multi && message.extra?.rich?.blocks.some((b) => b.id === block.id))
              Object.assign(rich, {
                sel: { on: !!ui.picked[message.id]?.blocks[block.id], mid: message.id, b: block.id },
              });
            // A card names the conversation it is drawn in: a plugin card template reads it with the card.
            return rich
              ? [{ key: `${message.id}:${block.id}`, blockId: block.id, rich: { ...rich, threadId: data.threadId } }]
              : [];
          }),
        sel: ui.multi ? { on: !!ui.picked[message.id]?.text, mid: message.id } : null,
      };
    };
    // only ids and a builder leave the model: rows stay inside (a recalled body is never exposed)
    return {
      ids: rows.map((message) => message.id),
      item: (i: number) => {
        const message = rows[i],
          extra = message.extra;
        const standalone =
          !message.isStreaming &&
          !(message.lifecycle?.kind === 'response' && message.lifecycle.status === 'processing') &&
          !message.lifecycle?.dispatchRefs?.length &&
          !(message.lifecycle?.kind === 'response' && message.lifecycle.inputMessageIds.length > 1) &&
          !extra?.recall &&
          !extra?.crossPost &&
          !extra?.watcher &&
          !extra?.rich?.blocks?.length &&
          !extra?.messageBundle &&
          !extra?.outputLayout &&
          !message.summary &&
          !message.contentBlocks?.length &&
          message.source?.connector !== 'hold-ball' &&
          message.source?.connector !== 'watcher-panel' &&
          !message.content.includes('[爪感差') &&
          !pluginDeliveryReceipt(message) &&
          !guessAndRenderCardType(message, data.threadId).length &&
          !evidenceCards?.[message.id] &&
          !data.cloudRecoveries?.[message.id] &&
          !proposalsOf.has(message.id) &&
          !schedulesOf.has(message.id) &&
          !memoryOf.has(message.id) &&
          !related.generations?.[message.id];
        if (!standalone) return item(message, i);
        const picked = ui.picked[message.id];
        const inputs = [
          i,
          data.threadId,
          data.outputs?.[message.id],
          recallCounts?.[message.id],
          !!message.replyTo && recalledIds.has(message.replyTo),
          ui.multi,
          picked ? (wholeSelected(message, picked) ? true : 'mixed') : false,
          !!picked?.text,
          ui.execOpen[message.id] ?? !!ui.recordExpanded,
          ui.speaking === message.id,
        ];
        const old = messageViews.get(message);
        if (old && inputs.every((value, index) => value === old.inputs[index]))
          return old.value as ReturnType<typeof item>;
        const value = item(message, i);
        messageViews.set(message, { inputs, value });
        return value;
      },
    };
  };
  const items = () => {
    const parts = streamParts();
    return parts.ids.map((_, i) => parts.item(i));
  };
  const chosen = () => sourceMessages().filter((item) => ui.picked[item.id]);
  const notices = () => [
    ...(data.threadId === 'default' && input?.admission?.homeState?.state === 'send_failed'
      ? [{ id: 'first-send', text: '发送未成功，草稿已保留。请手动重试。' }]
      : []),
    ...(data.legacyDraft &&
    !locked() &&
    !data.input.trim() &&
    !data.images.length &&
    !data.contexts.length &&
    !data.reply
      ? [
          {
            id: 'legacy-draft',
            text: '检查本机旧草稿',
            act: 'cafeLegacyDraftRecover',
            args: { threadId: data.threadId },
          },
        ]
      : []),
    ...(data.uploadError ? [{ id: 'upload', text: data.uploadError }] : []),
    // Another conversation's new reply: its name opens that message, hovering shows what was said.
    ...data.replyNotices.map((n) => {
      const thread = data.threads.find((t) => t.id === n.threadId);
      const cat = data.cats.find((c) => c.id === n.catId);
      return {
        id: `reply:${n.threadId}`,
        text: `${thread?.title || n.threadId} · ${cat?.displayName ?? n.catId} 有新回复`,
        tip: n.preview.length > 280 ? `${n.preview.slice(0, 280)}…` : n.preview,
        act: 'msgJump',
        args: { t: n.threadId, mid: n.messageId },
        dismiss: 'replyNoticeDismiss',
        dismissArgs: { t: n.threadId },
      };
    }),
  ];
  // The first-message admission keeps `creationStarted` on its persisted intent after the thread exists, so a refused
  // first send (409) used to leave `optionsLocked` true for good, including after a reload. What actually locks the
  // composer is the admission being busy, not the history of that intent: once creating/sending settles the input is
  // usable again and the stable idempotency key makes the retry safe.
  const admissionBusy = () =>
    input?.admission?.homeState
      ? !!input.admission.homeState.busy ||
        input.admission.homeState.state === 'creating' ||
        input.admission.homeState.state === 'sending'
      : !!input?.admission?.optionsLocked;
  const locked = () =>
    !!data.readonly ||
    !!data.composerOwnerPending ||
    !!data.sending ||
    data.preparingImages ||
    data.uploadStatus === 'uploading' ||
    (data.threadId === 'default' && !!input?.admission && (!input.admission.ready || admissionBusy()));
  const reply = () =>
    data.reply
      ? {
          mid: data.reply.id,
          text: safePreview(data.reply.id, data.reply.content),
          markdown: true,
          from: data.reply.senderCatId
            ? { kind: 'agent', catId: data.reply.senderCatId }
            : { kind: 'user', userId: 'me' },
        }
      : null;
  const ctx = () =>
    data.contexts.map((attachment, index) => ({
      ...attachment,
      quote: attachment.kind === 'quote',
      index,
      label:
        attachment.kind === 'thread' ? attachment.title : attachment.kind === 'workspace_file' ? attachment.path : '',
    }));
  const attachments = () =>
    data.images.map((file, index) => ({
      index,
      name: file.name,
      kind: file.type.startsWith('image/') ? 'image' : 'file',
      clipboard: false,
      size: file.size,
      state: data.uploadStatus === 'uploading' ? 'up' : '',
      source: draftSource(file),
      preview: { kind: 'draftAttachment', i: index },
    }));
  const matches = () => {
    const recalled = new Set(data.messages.filter((m) => m.extra?.recall).map((m) => m.id));
    return sourceMessages()
      .filter(
        (m) =>
          !recalled.has(m.id) && ui.find.q && m.content.toLocaleLowerCase().includes(ui.find.q.toLocaleLowerCase()),
      )
      .sort((a, b) =>
        ui.find.sort === 'rel'
          ? b.content.toLowerCase().split(ui.find.q.toLowerCase()).length -
            a.content.toLowerCase().split(ui.find.q.toLowerCase()).length
          : b.timestamp - a.timestamp,
      );
  };
  const pop = () => ui.pop; // read where it is used: a model built for another view does not depend on it
  const mentionItems = () => {
    const catalog = memberCatalog().filter((member, i) => data.cats[i].roster?.available !== false && !!member.handle),
      breeds = new Map<string, number>();
    for (const member of catalog) if (member.breed) breeds.set(member.breed, (breeds.get(member.breed) ?? 0) + 1);
    return [
      ...catalog.map((member) => ({
        ...member,
        who: member.id,
        kind: 'member',
        meta: [member.breed, member.model],
        full: member.full,
        ins: member.handle,
        key: `${member.name}${member.breed}${mentionables()
          .find((m) => m.who.kind === 'agent' && m.who.catId === member.id)!
          .handles.join(' ')}`.toLowerCase(),
      })),
      // a plugin instance is a candidate like a member; its avatar resolves from the instance id
      ...mentionables()
        .filter((m) => m.who.kind === 'plugin')
        .map((m) => ({
          who: (m.who as { instanceId: string }).instanceId,
          kind: 'member',
          meta: [],
          name: m.name,
          full: m.name,
          handle: m.handles[0],
          ins: m.handles[0],
          key: `${m.name}${m.handles[0]}`.toLowerCase(),
        })),
      { kind: 'thread', ins: '@thread', key: 'thread' },
      { kind: 'all', ins: '@all', key: 'all' },
      ...[...breeds]
        .filter(([, count]) => count >= 2)
        .map(([breed, count]) => ({
          kind: 'breed',
          breed,
          count,
          key: breed.toLowerCase(),
        })),
    ]
      .filter((row) => row.key.includes((pop()?.q ?? '').toLowerCase()))
      .map((row, index) => ({ ...row, index, selected: index === pop()?.i }));
  };
  const contextItems = () => {
    const query = (pop()?.typed ? pop()!.q : data.contextSearch?.query) ?? '',
      matches = (value: string) => value.toLowerCase().includes(query.toLowerCase());
    const threads = data.threads
      .filter((t) => !t.deletedAt && t.id !== data.threadId && t.id !== 'default' && matches(`${t.title} ${t.id}`))
      .map((t) => ({ kind: 'THREAD', id: t.id, title: t.title, label: t.title, sub: t.id, thread: true }));
    const files = (data.contextSearch?.files ?? [])
      .filter((f) => matches(f.path))
      .map((f) => ({
        kind: 'FILE',
        path: f.path,
        title: f.path.split('/').at(-1),
        label: f.path.split('/').at(-1),
        sub: f.path,
      }));
    const works = related.contextWorks
      .filter((w) => matches(w.title))
      .map((w) => ({
        kind: 'work',
        title: w.title,
        label: w.title,
        version: w.version,
        attachment: { v: 1, kind: 'work', ...w },
      }));
    return {
      threads,
      files,
      works,
      items: [...threads, ...files, ...works].map((row, index, rows) => ({
        ...row,
        index,
        selected: index === pop()?.i,
        section: index === 0 || rows[index - 1].kind !== row.kind ? row.kind : '',
      })),
    };
  };
  const mediaPreview = () => {
    const draft = ui.lb?.target?.kind === 'draftAttachment' ? data.images[ui.lb.target.i] : undefined;
    if (draft)
      return {
        target: ui.lb!.target,
        title: draft.name,
        media: {
          id: `draft:${ui.lb!.target!.i}`,
          kind: 'image',
          src: draftSource(draft),
          label: draft.name,
          marks: [],
        },
      };
    const previewSource = ui.lb
      ? data.messages.find((message) => message.id === ui.lb!.mid && !message.extra?.recall)
      : undefined;
    const previewBlock = previewSource
      ? messageRichBlocks(previewSource).find((block) => block.id === ui.lb!.block)
      : undefined;
    const gallery = previewBlock?.kind === 'media_gallery' ? previewBlock : undefined;
    const previewIndex = gallery?.items.length
      ? ((ui.lb!.i % gallery.items.length) + gallery.items.length) % gallery.items.length
      : 0;
    const image = gallery?.items[previewIndex];
    const previewFile = image ? (data.fileUrl ? data.fileUrl(image.url) : image.url) : '';
    return image
      ? {
          id: `${previewSource!.id}:${previewBlock!.id}:${previewIndex}`,
          title: image.alt || gallery?.title,
          at: previewSource!.timestamp,
          author: previewSource!.catId
            ? members().find((member) => member.id === previewSource!.catId)!.name
            : data.me.name,
          index: previewIndex + 1,
          total: gallery!.items.length,
          many: gallery!.items.length > 1,
          source: previewFile,
          media: {
            id: `${previewSource!.id}:${previewBlock!.id}:${previewIndex}`,
            kind: 'image',
            src: previewFile,
            label: image.alt ?? '',
          },
        }
      : null;
  };
  const modal = ui.modal?.kind === 'forward' ? ui.modal : null;
  return {
    get chatModal() {
      return modal
        ? {
            data: {
              source: data.threadId,
              n: modal.messageIds?.length ?? 0,
              threads: data.threads
                .filter((t) => t.id !== data.threadId && !t.deletedAt)
                .map((t) => ({ id: t.id, title: t.title, selected: modal.to === t.id })),
            },
            submission: { disabled: !modal.to || !!modal.busy || data.forwardingBlocked !== false },
          }
        : null;
    },
    get members() {
      return members();
    },
    get memberCatalog() {
      return memberCatalog();
    },
    get mentionables() {
      return mentionables();
    },
    get memberSettings() {
      return { cats: data.cats.map((cat) => ({ ...cat, form: initialState(cat) })), owner: data.me };
    },
    get speechAvailable() {
      return available('voice-output');
    },
    get memberCard() {
      if (!ui.memberCard) return null;
      return (() => {
        const member = members().find((m) => m.id === ui.memberCard);
        return member
          ? {
              who: member.id,
              rows: [{ who: member.id, name: member.name, breed: member.breed, handle: member.handle }],
              model: member.model,
              modelLabel: member.modelLabel,
              role: member.role,
            }
          : null;
      })();
    },
    get mediaPreview() {
      return mediaPreview();
    },
    get threads() {
      return data.threads;
    },
    get me() {
      return {
        name: data.me.name,
        handle: data.me.mentionPatterns[0] ?? '',
        color: data.me.color,
        avatar: data.me.avatar ?? '',
      };
    },
    get chatStream() {
      return { items: items() };
    },
    get chatStreamParts() {
      return streamParts();
    },
    get threadExport() {
      const selected = input?.export
        ? selectMessagesForExport(raw.messages, input.export.mids ?? []).messages
        : raw.messages;
      return {
        items: input?.export
          ? chatModels(
              {
                ...raw,
                messages: input.export.items
                  ? selected.map((message) => projectMessagePartsForImage(message, input.export!.items!))
                  : selected,
              },
              { ...ui, viewCat: null },
              { ...input, export: undefined },
            ).chatStream.items
          : items(),
      };
    },
    get chatHeader() {
      return {
        navHidden: ui.navHidden,
        title: thread()?.title,
        id: data.threadId,
        pinned: !!thread()?.pinned,
        fav: !!thread()?.favorited,
        editing: ui.renaming,
        people: thread()?.participants ?? [],
        peopleCount: thread()?.participants.length ?? 0,
        viewCatName: viewCat() ? members().find((m) => m.id === viewCat())?.name : undefined,
        findOpen: pop()?.kind === 'find',
      };
    },
    get runtimeConnection() {
      return connection();
    },
    get chatPage() {
      const pageItems = sourceMessages();
      return {
        connection: connection(),
        messages: pageItems.map((m) => ({ mid: m.id })),
        lobby: data.threadId === 'default',
        title: thread()?.title,
        older: data.loading ? 'loading' : !data.hasMore ? 'done' : 'idle',
        viewCat: viewCat() ? members().find((m) => m.id === viewCat()) : null,
        find: ui.find.active ? { q: ui.find.q, index: pop()?.i ?? 0, count: matches().length } : null,
      };
    },
    get chatTicksParts() {
      const rows = sourceMessages();
      let catalog: ReturnType<typeof members> | undefined;
      return {
        older: data.loading ? 'loading' : !data.hasMore ? 'done' : 'idle',
        ids: rows.map((item) => item.id),
        item: (i: number, includeExcerpt = true) => {
          const item = rows[i];
          return {
            mid: item.id,
            from: messageSender(item),
            source: item.source,
            kind: item.type === 'user' ? 'user' : 'cat',
            time: item.timestamp,
            name: item.catId ? (catalog ??= members()).find((m) => m.id === item.catId)?.name : data.me.name,
            ...(includeExcerpt ? { excerpt: text(item).md, markdown: true } : {}),
          };
        },
      };
    },
    get executionRows() {
      return activeExecutionRows(data, ui);
    },
    get cafeHome() {
      return {
        navHidden: ui.navHidden,
        showWelcome:
          !data.readonly &&
          !data.threadsLoading &&
          data.cats.some((cat) => cat.roster?.available !== false) &&
          !data.threads.some((thread) => thread.id !== 'default'),
        state: data.connected === false ? 'disconnected' : '',
      };
    },
    get chatWelcome() {
      return {};
    },
    get chatComposer() {
      const draftReply = reply();
      const home = data.threadId === 'default';
      const project = home ? data.newProjectId : thread()?.projectPath;
      const bound = project && project !== 'default' ? project : '';
      const auto = !ui.target && !ui.whisper;
      const preview = data.routingPreview;
      const requiresConfirmation = home && auto && preview.status === 'ready' && preview.requiresConfirmation;
      const targets = requiresConfirmation ? [] : recipientMembers();
      const names = targets.map((member) => member.name);
      const single = targets.length === 1 ? targets[0] : undefined;
      const status = preview.status === 'idle' ? 'loading' : preview.status;
      const queueDelivery = (q: QueueEntry) => {
        const source = data.messages.find((message) => message.id === q.messageId);
        const lifecycle = source?.lifecycle?.kind === 'input' ? source.lifecycle : null;
        const refs = lifecycle?.dispatchRefs ?? [],
          failures = lifecycle?.appendFailures ?? [];
        return [
          ...new Set([
            ...q.targetCats,
            ...refs.map((ref) => ref.targetId),
            ...failures.map((failure) => failure.targetId),
          ]),
        ].map((id) => {
          const ref = refs.find((entry) => entry.targetId === id),
            response = ref && data.messages.find((message) => message.id === ref.statusMessageId);
          const delivered =
            response?.lifecycle?.kind === 'response' &&
            response.lifecycle.targetId === id &&
            response.lifecycle.inputMessageIds.includes(q.messageId!);
          return {
            id,
            queued: q.targetCats.includes(id),
            dispatch: delivered ? ref : null,
            failure: failures.find(
              (entry) => entry.targetId === id && (!ref || entry.responseMessageId === ref.statusMessageId),
            ),
          };
        });
      };
      // A queue row must never double an already-rendered stream message, and a terminal failure leaves
      // the queue (its error card owns retry). Only a transient retry wait stays visible, labelled.
      const queueItems = data.queue
        .filter((q) => {
          const source = q.messageId ? data.messages.find((message) => message.id === q.messageId) : undefined;
          if (source && !source.queuedEntryId && !pendingRetry(source)) return false;
          const lifecycle = source?.lifecycle as { kind?: string; status?: string } | undefined;
          const retrying = isQueueRetryWaiting(q);
          const terminal = !retrying && (lifecycle?.kind === 'delivery_failure' || lifecycle?.status === 'failed');
          return !terminal;
        })
        .map((q, index) => ({
          key: q.id,
          index,
          text: q.content,
          to: q.targetCats,
          taskHandoff: q.taskHandoff,
          taskHandoffWait: q.taskHandoffWait
            ? {
                ...q.taskHandoffWait,
                ownerName:
                  members().find((m) => m.id === q.taskHandoffWait?.ownerCatId)?.name ?? q.taskHandoffWait.ownerCatId,
              }
            : undefined,
          delivery: queueDelivery(q),
          processing: q.status === 'processing',
          retryWaiting: isQueueRetryWaiting(q),
          queued: q.status === 'queued',
          recallable: q.status === 'queued' && (!q.from || q.from.kind === 'user'),
          orderable: q.status === 'queued',
        }));
      return {
        spot: false,
        home,
        homePin: !!(input?.admission?.pinned ?? ui.homePin),
        multi: ui.multi,
        picked: chosen().length,
        locked: locked(),
        top: true,
        notices: notices(),
        runners: memberRunners(activeExecutionRows(data, ui).filter((x) => x.actions.thread === data.threadId)),
        queue: queueItems.length
          ? {
              key: data.threadId,
              items: queueItems,
            }
          : null,
        input: {
          rec:
            data.voice && data.voice.state !== 'idle'
              ? {
                  secs: data.voice.duration,
                  busy: data.voice.state === 'transcribing',
                  text: data.voice.text,
                }
              : null,
          id: 'chat-input',
          home: data.threadId === 'default',
          title: input?.admission?.title ?? ui.homeTitle ?? '',
          whisper: ui.whisper,
          history: data.historyEntries,
          value: data.input,
          locked: locked(),
          draft: {
            any: !!(draftReply || ctx().length || attachments().length || ui.whisper),
            reply: draftReply,
            ctx: ctx(),
            att: attachments(),
            chips: ctx(),
            whisper: ui.whisper
              ? {
                  none: !ui.whisperTo.length,
                  to: ui.whisperTo.map((id) => ({
                    id,
                    name: members().find((m) => m.id === id)?.name ?? id,
                    handle: members().find((m) => m.id === id)?.handle,
                  })),
                }
              : null,
          },
        },
        proj: {
          home,
          isDefault: !bound && !!data.defaultWorkspace,
          name: bound
            ? (data.projectNames?.get(bound) ?? projectDisplayName(bound))
            : (data.defaultWorkspace?.name ?? ''),
          path: bound || data.defaultWorkspace?.path || '',
        },
        target: {
          who: single ? target() : null,
          name: home && auto ? names.join('、') : (single?.name ?? ''),
          handle: single?.handle ?? '',
          auto,
          routingStatus:
            home && auto && targets.length === 0 ? (requiresConfirmation ? 'confirmation' : status) : undefined,
          route: {
            reason: ui.whisper ? 'whisper' : !ui.target ? 'auto' : 'recent',
            names,
            name: names[0],
            handle: single?.handle ?? '',
          },
        },
        toolsCtx: { inputId: 'chat-input', rec: data.voice?.state === 'recording' },
        voiceAvailable: services() ? available('voice-input') : (data.voice?.available ?? false),
        send: (() => {
          const empty = !data.input.trim() && !ctx().length,
            stop =
              empty &&
              !attachments().length &&
              (data.executions.some((e) => e.threadId === data.threadId) ||
                data.queue.some(
                  (q) => q.threadId === data.threadId && (q.status === 'processing' || isQueueRetryWaiting(q)),
                ));
          return {
            stop,
            stopping: false,
            // A message needs words or a context attachment; attachments alone are not one (the server refuses them).
            disabled: locked() || (ui.whisper && !ui.whisperTo.length) || (empty && !stop),
            reason: data.readonly
              ? 'readonly'
              : data.preparingImages || data.uploadStatus === 'uploading'
                ? 'uploading'
                : ui.whisper && !ui.whisperTo.length
                  ? 'whisper'
                  : 'send',
            home: data.threadId === 'default',
          };
        })(),
      };
    },
    get chatPop() {
      const kind = pop()?.kind ?? '',
        subpage = pop()?.page ?? 'main';
      const base = {
        kind,
        pos: { up: !!pop()?.up, span: pop()?.span ?? 3, fit: !!pop()?.fit },
        typed: !!pop()?.typed,
        up: !!pop()?.up,
        subpage,
        page: `${kind}/${pop()?.page ?? ''}`,
        query: pop()?.q ?? '',
        mode: pop()?.mode ?? '',
        contextFilter: pop()?.q ?? '',
      };
      if (kind === 'slash') {
        const commands = CORE_COMMANDS.filter(
          (c) => c.surface !== 'connector' && c.name.slice(1).startsWith(pop()?.q ?? ''),
        );
        return {
          ...base,
          commands: commands.map((c, index) => ({
            section: index === 0 || commands[index - 1].category !== c.category ? c.category : '',
            command: c.name,
            index,
            selected: index === pop()?.i,
          })),
        };
      }
      if (kind === 'path')
        return {
          ...base,
          paths: (project?.workbench?.projectPicker.completions.entries ?? []).map((entry, index) => ({
            path: entry.path,
            index,
            selected: index === pop()?.i,
          })),
        };
      if (kind === 'ref') {
        const reference = data.contexts[pop()!.i!];
        return {
          ...base,
          source: reference.kind === 'quote' ? reference.source : reference.kind,
          selectionSource: reference.kind === 'quote' && reference.source.kind === 'message',
          quote: reference.kind === 'quote' ? reference.text : '',
          comment: reference.kind === 'quote' ? reference.comment : '',
          ref: { i: pop()!.i },
        };
      }
      if (kind === 'mention') {
        // `mention` is what a picker registered in the chat.pop.list slot reads: the query, the selected row, the rows.
        const mentions = mentionItems();
        return { ...base, mentions, mention: { q: pop()?.q ?? '', i: pop()?.i ?? 0, items: mentions } };
      }
      if (kind === 'ctx') {
        const contexts = contextItems();
        return {
          ...base,
          ctxSearch: pop()?.typed ? null : { q: data.contextSearch?.query ?? '' },
          contextQuery: pop()?.typed ? pop()!.q : (data.contextSearch?.query ?? ''),
          contexts: contexts.items,
          threads: contexts.threads.length,
          files: contexts.files.length,
          works: contexts.works.length,
        };
      }
      if (
        ['target', 'people', 'whisper'].includes(kind) ||
        (kind === 'plus' && ['whisper', 'prefer'].includes(subpage))
      )
        return {
          ...base,
          groupSelected: !viewCat(),
          systemSelected: preferredIds().length === 0,
          members: memberItems(
            kind === 'people'
              ? viewCat()
                ? [viewCat()!]
                : []
              : kind === 'whisper' || subpage === 'whisper'
                ? ui.whisperTo
                : subpage === 'prefer'
                  ? preferredIds()
                  : recipients(),
            // "View as" lists this conversation's members (its participants, or who has spoken here), not everyone.
            // Recipient pickers ("target", "whisper", "prefer") only offer currently enabled cats.
            kind === 'people' ? conversationMembers() : availableMemberIds(),
          ),
        };
      if (kind === 'plus' && subpage === 'mode') return { ...base, sendScope: ui.sendScope, sendMode: ui.sendMode };
      if (kind === 'plus')
        return {
          ...base,
          sendMode: ui.sendMode,
          attachmentFull: data.images.length >= 5,
          whisperOn: ui.whisper,
          preferNames: preferredIds().map((id) => members().find((member) => member.id === id)?.name ?? id),
          preferredIds: preferredIds(),
          preferredExpanded: !!pop()?.preferredExpanded,
          members: memberItems(preferredIds(), availableMemberIds()),
          connection: connection(),
          homeState: data.threadId === 'default' ? (input?.admission?.homeState ?? null) : null,
          attachments: attachments(),
          sendScope: ui.sendScope,
        };
      if (kind === 'projView') {
        const project = thread()?.projectPath;
        const path = project && project !== 'default' ? project : data.defaultWorkspace?.path;
        return { ...base, noProject: !path, pathCopy: path ?? '' };
      }
      if (kind === 'projPick')
        return {
          ...base,
          noHomeProject: !data.newProjectId,
          workspace: data.defaultWorkspace,
          projects: [
            ...new Set([...data.threads.map((t) => t.projectPath), ...(data.newProjectId ? [data.newProjectId] : [])]),
          ]
            .filter((path) => !!path && path !== 'default')
            .map((path) => ({
              id: path,
              path,
              name: data.projectNames?.get(path) ?? projectDisplayName(path),
              selected: path === data.newProjectId,
            })),
        };
      if (kind === 'find') {
        const results =
          data.search?.query === ui.find.q.trim()
            ? data.search.results.map((r) => ({
                name: r.speakerLabel ?? r.speaker,
                time: r.timestamp,
                threadTitle: r.threadTitle,
                text: r.snippet.text,
              }))
            : matches().map((m) => ({
                name: m.catId ? members().find((c) => c.id === m.catId)?.name : data.me.name,
                time: m.timestamp,
                threadTitle: thread()?.title,
                text: m.content,
              }));
        return {
          ...base,
          find: { ...ui.find, done: !data.loading, count: results.length },
          results: results.map((r, index) => {
            const hitAt = r.text.toLowerCase().indexOf(ui.find.q.toLowerCase());
            return {
              index,
              name: r.name,
              time: r.time,
              threadTitle: r.threadTitle,
              allThreads: ui.find.scope === 'all',
              pre: r.text.slice(0, hitAt),
              hit: r.text.slice(hitAt, hitAt + ui.find.q.length),
              post: r.text.slice(hitAt + ui.find.q.length),
              hitAt,
            };
          }),
        };
      }
      return base;
    },
    get system() {
      const preference = input?.outputPreference;
      return {
        processTalk: {
          mode: preference?.mode,
          load: preference?.status === 'loading' ? 'loading' : preference?.error ? 'error' : '',
        },
      };
    },
  };
}
