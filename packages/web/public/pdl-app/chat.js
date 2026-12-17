/* Application bindings. Engine, library and theme live unchanged under /pdl/. */
'use strict';
let chatPort;
let projectChat;
let CS;
let chatDataSnapshot;
let chatDataDiff;
let projectDataDiff;
let chatMessageIndex = new Map();
const chatEvents = {};
let chatConfirm;
let projectionNeeded = null;
const projectionPasses = [];
let heldNeeded = new Set();
let chatDataFrame = null;
const STREAM_REDRAW_DEADLINE_MS = 100;
// One frame collects every push before it; the engine works out what changed itself (state and view-model values).
function chatDataRender(streamOnly = false) {
  if (chatDataFrame) {
    const frame = chatDataFrame;
    if (!streamOnly && frame.streamOnly) {
      frame.streamOnly = false;
      if (frame.deadline !== undefined) frame.id = requestAnimationFrame(frame.draw);
    }
    return frame.work;
  }
  const frame = { streamOnly };
  chatDataFrame = frame;
  frame.work = settleHold(
    new Promise(function (resolve) {
      frame.done = resolve;
      frame.draw = function () {
        if (chatDataFrame !== frame) return;
        chatDataFrame = null;
        clearTimeout(frame.deadline);
        render(true);
        resolve();
      };
      frame.id = requestAnimationFrame(function () {
        if (!frame.streamOnly || !window.scheduler?.postTask) {
          frame.draw();
          return;
        }
        // Let Chromium process input and paint before rebuilding the stream, with a bounded wait.
        frame.deadline = setTimeout(frame.draw, STREAM_REDRAW_DEADLINE_MS);
        void window.scheduler.postTask(frame.draw, { priority: 'background' });
      });
    }),
  );
  return frame.work;
}
const projectionViews = new WeakMap();
// Chat arrays whose rows carry an id: a row is read and pushed as its own source, the key set ('.*') as the list
const CHAT_ROW_KEYS = ['messages', 'cats', 'queue', 'contexts', 'executions', 'activeRuns'];
function chatRowId(key, row) {
  return key === 'executions' ? row.executionId : key === 'activeRuns' ? row.responseMessageId : row.id;
}
function projectionRowKey(value, path) {
  return Array.isArray(value) && path.indexOf('chat.') === 0 && CHAT_ROW_KEYS.includes(path.slice(5))
    ? path.slice(5)
    : null;
}
function projectionRows(rows, path, key) {
  let view = projectionViews.get(rows);
  if (view) return view;
  view = new Proxy(rows, {
    get: function (source, k) {
      if (typeof k === 'string' && /^\d+$/.test(k)) {
        const row = source[k];
        return row && projectionNeeded ? projectionSource(row, path + '.' + chatRowId(key, row)) : row;
      }
      if (k === 'length' && projectionNeeded) projectionNeeded.add(path + '.*');
      return source[k];
    },
  });
  projectionViews.set(rows, view);
  return view;
}
function projectionSource(value, path) {
  const rowKey = projectionRowKey(value, path);
  if (rowKey) return projectionRows(value, path, rowKey);
  if (!value || Object.prototype.toString.call(value) !== '[object Object]') return value;
  let paths = projectionViews.get(value);
  if (!paths) projectionViews.set(value, (paths = new Map()));
  if (paths.has(path)) return paths.get(path);
  const view = new Proxy(value, {
    ownKeys: function (source) {
      if (projectionNeeded) projectionNeeded.add(path + '.*'); // the key set: only a list change (added, removed, order) reaches it
      return Reflect.ownKeys(source);
    },
    get: function (source, key) {
      const next = source[key],
        name = (path ? path + '.' : '') + String(key);
      if (
        projectionNeeded &&
        typeof key === 'string' &&
        (!next || Object.prototype.toString.call(next) !== '[object Object]') &&
        !projectionRowKey(next, name)
      )
        projectionNeeded.add(name);
      return projectionNeeded ? projectionSource(next, name) : next;
    },
  });
  paths.set(path, view);
  return view;
}
function chatDataKeys(value) {
  return Object.keys(value).filter(function (key) {
    return value[key] !== undefined;
  });
}
function chatDataEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const tag = Object.prototype.toString.call(a);
  if (tag !== Object.prototype.toString.call(b)) return false;
  if (tag === '[object Error]') return a.name === b.name && a.message === b.message;
  if (tag !== '[object Object]' && tag !== '[object Array]') return false;
  if (tag === '[object Array]' && a.length !== b.length) return false;
  const ak = chatDataKeys(a),
    bk = chatDataKeys(b);
  return (
    ak.length === bk.length &&
    ak.every(function (key) {
      return chatDataEqual(a[key], b[key]);
    })
  );
}
function chatDataCopy(value) {
  if (value == null || typeof value !== 'object') return value;
  const tag = Object.prototype.toString.call(value);
  if (tag === '[object Error]') return Object.assign(new Error(value.message), { name: value.name });
  if (tag === '[object Array]') return value.map(chatDataCopy);
  // File/Blob inputs are immutable; commands stay on the port, outside the data snapshot.
  if (tag !== '[object Object]') return value;
  return Object.fromEntries(
    chatDataKeys(value).map(function (key) {
      return [key, chatDataCopy(value[key])];
    }),
  );
}
function receiveChat(next) {
  const previous = chatDataSnapshot && chatDataSnapshot.chat,
    value = Object.assign({}, previous),
    diff = { collections: {}, fields: [] };
  if (previous === next) return { value: previous, diff: diff };
  Object.keys(Object.assign({}, previous, next)).forEach(function (key) {
    if (previous && previous[key] === next[key]) return;
    const array = CHAT_ROW_KEYS.includes(key),
      record = [
        'questions',
        'proposals',
        'schedules',
        'memoryProposals',
        'cloudRecoveries',
        'outputs',
        'live',
        'drafts',
      ].includes(key);
    if ((array || record) && next[key]) {
      const idFor = function (row) {
        return chatRowId(key, row);
      };
      const before = new Map(
          previous && previous[key]
            ? array
              ? previous[key].map(function (row) {
                  return [idFor(row), row];
                })
              : Object.entries(previous[key])
            : [],
        ),
        incoming = array
          ? next[key].map(function (row) {
              return [idFor(row), row];
            })
          : Object.entries(next[key]),
        ids = new Set(
          incoming.map(function (entry) {
            return entry[0];
          }),
        ),
        delta = { added: [], changed: [], removed: [], orderChanged: false };
      const entries = incoming.map(function (entry) {
        const id = entry[0],
          row = entry[1],
          old = before.get(id);
        if (before.has(id) && (old === row || chatDataEqual(old, row))) return [id, old];
        (before.has(id) ? delta.changed : delta.added).push(id);
        return entry;
      });
      before.forEach(function (_, id) {
        if (!ids.has(id)) delta.removed.push(id);
      });
      const previousIds = Array.from(before.keys());
      delta.orderChanged =
        array &&
        (before.size !== incoming.length ||
          incoming.some(function (entry, i) {
            return previousIds[i] !== entry[0];
          }));
      if (delta.added.length || delta.changed.length || delta.removed.length || delta.orderChanged) {
        value[key] = array
          ? entries.map(function (entry) {
              return entry[1];
            })
          : Object.fromEntries(entries);
        diff.collections[key] = delta;
      } else if (!previous || !(key in previous)) value[key] = array ? [] : {};
    } else if (!previous || previous[key] !== next[key]) {
      value[key] = next[key];
      diff.fields.push(key);
    }
  });
  return { value: value, diff: diff };
}
function pushChat(next) {
  const previousMessages = chatMessageIndex;
  const changed = receiveChatData({ chat: next });
  if (changed.length) chatDataRender(streamTextAppend(previousMessages));
  return chatDataDiff;
}
function streamTextAppend(previousMessages) {
  const { collections, fields } = chatDataDiff;
  const delta = collections.messages;
  if (
    !delta ||
    fields.length ||
    Object.keys(collections).length !== 1 ||
    delta.added.length ||
    delta.removed.length ||
    delta.orderChanged ||
    delta.changed.length !== 1
  )
    return false;
  const id = delta.changed[0];
  const before = previousMessages.get(id),
    after = chatMessageIndex.get(id);
  if (
    !before?.isStreaming ||
    !after?.isStreaming ||
    after.content.length <= before.content.length ||
    !after.content.startsWith(before.content)
  )
    return false;
  const {
    content: priorText,
    contentBlocks: priorBlocks,
    timestamp: priorAt,
    timelineOrderAt: priorOrder,
    ...prior
  } = before;
  const {
    content: nextText,
    contentBlocks: nextBlocks,
    timestamp: nextAt,
    timelineOrderAt: nextOrder,
    ...next
  } = after;
  const plainBlocks =
    priorBlocks?.length === 1 &&
    nextBlocks?.length === 1 &&
    priorBlocks[0].type === 'text' &&
    priorBlocks[0].text === priorText &&
    nextBlocks[0].type === 'text' &&
    nextBlocks[0].text === nextText;
  return (plainBlocks || chatDataEqual(priorBlocks, nextBlocks)) && chatDataEqual(prior, next);
}
function receiveChatData(next) {
  // Compare pushed source data; VM reads project from this held snapshot.
  const received = next.chat && receiveChat(next.chat);
  if (received) chatDataDiff = received.diff;
  const beforeProject = chatDataSnapshot && chatDataSnapshot.project;
  const project = next.project && receiveProjectData(next.project);
  if (project) {
    projectDataDiff = { added: [], changed: [], removed: [] };
    Object.keys(project).forEach(function (owner) {
      const d = project[owner];
      if (d.added.length || d.changed.length || d.removed.length || d.orderChanged || d.fields.length)
        (beforeProject && owner in beforeProject ? projectDataDiff.changed : projectDataDiff.added).push(owner);
    });
  }
  const changed = Object.keys(next).filter(function (key) {
    return key === 'chat'
      ? Object.keys(received.diff.collections).length || received.diff.fields.length
      : key === 'project' && project
        ? projectDataDiff.added.length || projectDataDiff.changed.length || projectDataDiff.removed.length
        : !chatDataSnapshot || chatDataSnapshot[key] !== next[key];
  });
  if (changed.length) {
    navStale();
    chatDataSnapshot = projectionSource(Object.assign({}, chatDataSnapshot), '');
    changed.forEach(function (key) {
      if (key !== 'project') chatDataSnapshot[key] = key === 'chat' ? received.value : next[key];
    });
    if (received && received.diff.collections.messages) {
      chatMessageIndex = new Map(
        received.value.messages.map(function (m) {
          return [m.id, m];
        }),
      );
    }
    const messages = received?.diff.collections.messages;
    if (messages && S.quickStartShowcase?.launched && S.quickStartShowcase.threadId === received.value.threadId)
      queueMicrotask(
        () => void syncQuickStartPreview(messages.added.concat(messages.changed).map((id) => chatMessageIndex.get(id))),
      );
    if (changed.includes('playback')) {
      const playback = chatDataSnapshot.playback;
      CS.speaking = playback.state === 'loading' || playback.state === 'playing' ? playback.messageId : null;
    }
  }
  return changed;
}
function chatHeldMessages() {
  return chatDataSnapshot.chat.messages
    .filter(function (m) {
      return !m.extra || !m.extra.recall || m.extra.recall.exposure !== 'none';
    })
    .map(function (m) {
      return m.extra && m.extra.recall ? { id: m.id, type: m.type, timestamp: m.timestamp, content: '' } : m;
    })
    .filter(function (m) {
      return !m.queuedEntryId && (!CS.viewCat || m.type === 'user' || m.catId === CS.viewCat);
    });
}
function chatFindResults() {
  const data = chatDataSnapshot.chat,
    q = CS.find.q.trim().toLowerCase();
  if (data.search && data.search.query.toLowerCase() === q)
    return data.search.results.map(function (m) {
      return { mid: m.messageId, thread: m.threadId };
    });
  return chatHeldMessages()
    .filter(function (m) {
      return q && m.content.toLowerCase().includes(q);
    })
    .sort(function (a, b) {
      return CS.find.sort === 'rel'
        ? b.content.toLowerCase().split(q).length - a.content.toLowerCase().split(q).length
        : b.timestamp - a.timestamp;
    })
    .map(function (m) {
      return { mid: m.id, thread: data.threadId };
    });
}
function memoryGroupVM(block, read, threadId, key) {
  const group = block.meta.memoryGroup;
  return {
    key: key,
    load: read ? (read.error ? 'error' : '') : 'loading',
    rows: read
      ? read.rows.map(function (entry) {
          // A row with a write ref shows that write's receipt (fixed content); an older row shows the current page.
          const row = entry.row,
            ref = row.matterWriteRef,
            write =
              entry.write &&
              !entry.write.error &&
              entry.write.matter.revision === ref.revision &&
              entry.write.operation === ref.operation
                ? entry.write
                : null,
            matter = (entry.matter && entry.matter.matter) || (write && write.matter),
            person = entry.person;
          const claim =
              person &&
              person.claims.find(function (claim) {
                return claim.claimId === row.resultRef;
              }),
            event =
              person &&
              person.interactions.find(function (event) {
                return event.eventId === row.resultRef;
              });
          const original = entry.original,
            redacted =
              (claim && (claim.status === 'redacted' || claim.payload.kind === 'redacted')) ||
              (event && event.status === 'redacted');
          return {
            key: row.itemId,
            target: row.target,
            title: matter ? matter.title : person ? person.displayName : original ? original.block.title : '',
            state: row.statusCode >= 400 || row.error || entry.error ? 'refused' : row.status || 'completed',
            error: row.error || entry.error,
            unreadable:
              (!!row.proposalId && !original) ||
              (row.target === 'person_revision' && !!person && !claim && !event) ||
              (!!entry.write && !write),
            redacted: !!redacted,
            body:
              redacted || write
                ? ''
                : matter
                  ? matter.description
                  : original
                    ? original.block.bodyMarkdown
                    : claim
                      ? claim.approvedText ||
                        claim.payload.statement ||
                        (claim.payload.value === undefined ? '' : JSON.stringify(claim.payload.value))
                      : event
                        ? event.headline
                        : '',
            sources: (write ? write.entries : entry.matter ? entry.matter.entries : []).map(function (e) {
              return matterEntryVM(e, false);
            }),
            legacy: !!entry.matter,
            write: write && {
              op: write.operation,
              revision: write.matter.revision,
              at: write.recordedAt,
              sourcesChanged: !!write.sourcesChanged,
              title: write.titleChange ? matterDiff(write.titleChange.before, write.titleChange.after) : null,
              description: write.descriptionChange
                ? matterDiff(write.descriptionChange.before, write.descriptionChange.after)
                : null,
              previous: (write.previousEntries || []).map(function (e) {
                return matterEntryVM(e, false);
              }),
              joined: write.operation === 'append' && !write.entries.length && !write.descriptionChange,
            },
            original: original && original.coordinate,
            canChange: !!original,
            canOpen: !!original || !!matter || !!person,
            open: {
              target: row.target,
              id: matter ? matter.matterId : person ? person.personId : '',
              thread: original ? original.coordinate.threadId : threadId,
              mid: original && original.coordinate.messageId,
            },
            groupKey: key,
            itemId: row.itemId,
          };
        })
      : [],
    count: read ? read.rows.length : 0,
  };
}
// A hold notice keeps its actions while the hold is live: a timer wait in the held waits, a managed command in the
// active executions. Once it ends the notice is only a notice.
function holdLive(taskId) {
  const wait = projectData('home').heldWaits.find(function (w) {
    return w.cancelability.target && w.cancelability.target.taskId === taskId;
  });
  if (wait) return { k: wait.waitId, wait: true, cancelable: wait.cancelability.state === 'cancelable' };
  const run = projectChatData().executions.find(function (e) {
    return e.executionId === taskId;
  });
  return run ? { k: run.executionId, wait: false, cancelable: run.cancelability.state === 'cancelable' } : null;
}
function chatMessageVM(x) {
  const message = chatMessageIndex.get(x.mid),
    locator = message && message.source;
  const taskId = locator && locator.connector === 'hold-ball' && locator.meta && locator.meta.taskId;
  if (taskId) {
    const source = projectData('sources');
    x = Object.assign({}, x, {
      recovery: recoveryModel(
        [],
        source && source.records.holds && source.records.holds[taskId],
        taskId,
        source && source.holdBusy && source.holdBusy[taskId],
      ),
      hold: holdLive(taskId),
    });
  }
  if (x.embeds)
    x = Object.assign({}, x, {
      embeds: x.embeds.map(function (entry) {
        const rich = entry.rich,
          block = rich && rich.block;
        if (!block || block.kind !== 'card' || !block.meta || block.meta.kind !== 'memory_group') return entry;
        const source = projectData('sources'),
          key = x.mid + ':' + block.id;
        return Object.assign({}, entry, {
          rich: Object.assign({}, rich, {
            group: memoryGroupVM(
              block,
              source && source.records.memoryGroups && source.records.memoryGroups[key],
              chatDataSnapshot.chat.threadId,
              key,
            ),
          }),
        });
      }),
    });
  const view = chatOwnerMessageVM(
    Object.assign({}, x, {
      suggestions: x.watcher ? watcherSuggestions(chatDataSnapshot.chat.threadId, x.mid) : [],
      embeds: x.embeds && x.embeds.concat(watcherRoundEmbed(x)),
    }),
  );
  // Installed themes can bind @html directly or copy rows with Object.assign / spread.
  // Keep @html enumerable for row clones, memoized per renderer/source, and excluded from JSON projection snapshots.
  let htmlRenderer;
  let htmlSrc;
  let htmlOut;
  Object.defineProperty(view, 'html', {
    enumerable: true,
    configurable: true,
    get: function () {
      const md = this.md;
      if (md == null) return undefined;
      const renderer = ENGINE_PARTS.md;
      if (htmlRenderer === renderer && htmlSrc === md) return htmlOut;
      htmlRenderer = renderer;
      htmlSrc = md;
      htmlOut = mdHtml(md);
      return htmlOut;
    },
  });
  Object.defineProperty(view, 'toJSON', {
    configurable: true,
    value: function () {
      const copy = {};
      for (const key of Object.keys(this)) {
        if (key !== 'html') copy[key] = this[key];
      }
      return copy;
    },
  });
  return view;
}
function cafeTypedItems() {
  const model = chatRead('chatPop');
  return CS.pop.kind === 'mention'
    ? model.mentions
    : CS.pop.kind === 'ctx'
      ? model.contexts
      : CS.pop.kind === 'slash'
        ? model.commands
        : model.paths;
}
let chatCatalogSource, chatCatalogValue, chatMeSource, chatMeValue, chatMentionSource, chatMentionValue;
let chatServiceItems,
  chatSpeechAvailable = false;
function chatRead(name) {
  if (name === 'mentionables') {
    const chat = chatDataSnapshot.chat,
      source = [chat.cats, chat.me, chat.pluginTargets];
    if (
      !chatMentionSource ||
      source.some(function (x, i) {
        return x !== chatMentionSource[i];
      })
    ) {
      chatMentionSource = source;
      chatMentionValue = projectChat(projectChatData(), CS, chatDataSnapshot).mentionables;
    }
    return chatMentionValue;
  }
  if (name === 'memberCatalog') {
    const cats = chatDataSnapshot.chat.cats;
    if (chatCatalogSource !== cats) {
      chatCatalogSource = cats;
      chatCatalogValue = projectChat(projectChatData(), CS, chatDataSnapshot).memberCatalog;
    }
    return chatCatalogValue;
  }
  if (name === 'me') {
    const me = chatDataSnapshot.chat.me;
    if (projectionNeeded) projectionNeeded.add('chat.me');
    if (chatMeSource !== me) {
      chatMeSource = me;
      chatMeValue = projectChat(projectChatData(), CS, chatDataSnapshot).me;
    }
    return chatMeValue;
  }
  if (name === 'speechAvailable') {
    const voice = projectData('voice'),
      services = voice && voice.services,
      items = services && services.items;
    if (chatServiceItems !== items) {
      chatServiceItems = items;
      chatSpeechAvailable = projectChat(projectChatData(), CS, chatDataSnapshot).speechAvailable;
    }
    return chatSpeechAvailable;
  }
  CS.lang = S.lang === 'en' ? 'en' : 'zh';
  return projectChat(projectChatData(), CS, chatDataSnapshot, name)[name];
}
/* A reply still in progress: streaming, or the response an active run is writing (before its first output) */
function chatReplying(mid) {
  const message = chatMessageIndex.get(mid);
  return (
    !!message &&
    (message.isStreaming ||
      chatDataSnapshot.chat.activeRuns.some(function (run) {
        return run.responseMessageId === mid;
      }))
  );
}
/* Time as data: a half-minute clock in UI state. What reads it (the replying line: tip every 30 s, silent minutes) redraws when it moves */
RUN_TICK.push(function () {
  const at = Math.floor(Date.now() / 30000) * 30000;
  if (CS.clock === at) return;
  CS.clock = at;
  chatDataRender();
});
/* While a run is active the running line counts seconds. Only a live run pays for the 1s redraw. */
RUN_TICK.push(function () {
  const runs = chatDataSnapshot.chat.activeRuns;
  const executions = chatDataSnapshot.chat.executions;
  if ((!runs || !runs.length) && (!executions || !executions.length)) {
    CS.liveSecond = undefined;
    return;
  }
  const second = Math.floor(Date.now() / 1000);
  if (CS.liveSecond === second) return;
  CS.liveSecond = second;
  chatDataRender();
});
/* Ticking clock text: the frame diff intentionally treats [data-tick] content as volatile, so the
   per-second update must be local (data-since carries the run's stable start time). */
if (typeof TICK_TEXT === 'object' && TICK_TEXT) {
  TICK_TEXT.run = function (el) {
    const since = Number(el && el.dataset && el.dataset.since) || 0;
    const sec = since > 0 ? Math.max(0, Math.floor((Date.now() - since) / 1000)) : 0;
    return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
  };
}
function chatLive(id, turn, threadId) {
  const source = chatDataSnapshot.chat.live && chatDataSnapshot.chat.live[threadId];
  if (!source || (turn != null && !chatReplying(turn))) return '';
  return source[id] === 'done' ? '' : source[id] || '';
}
function chatAction(name, d, el) {
  let previousThread;
  return Promise.resolve()
    .then(function () {
      if (name === 'thread' && S.route === 'chat') previousThread = S.thread;
      return chatPort.action(name, d || {}, el);
    })
    .then(function (value) {
      // A switch committed by chatUpdate already drew the new chat synchronously.
      if (previousThread !== undefined && S.route === 'chat' && previousThread !== S.thread && d?.id === S.thread) {
        return value;
      }
      // A host action's effects arrive as data pushes or as changes to CS; the engine works out what changed.
      return chatDataRender().then(function () {
        return value;
      });
    })
    .catch(function (error) {
      if (name === 'fileOpenPath') return { code: error.code };
      if (error.name !== 'PdlReadError') toast(error.message);
      return false;
    });
}
const THREAD_ROUTE_EVENT = 'catcafe:thread-route-change';
let newConversationRequested = false;
let sidebarThreadTiming = null;
function notifyThreadRoute() {
  window.dispatchEvent(new Event(THREAD_ROUTE_EVENT));
}
function sidebarThreadRouteChanged(event) {
  const timing = sidebarThreadTiming;
  if (!timing) return null;
  const historyTraversal = event?.type === 'popstate';
  if (historyTraversal || window.location.pathname !== timing.path) {
    // An older sidebar choice can still publish before the latest choice reaches the address.
    if (historyTraversal || timing.addressSeen) sidebarThreadTiming = null;
    return null;
  }
  timing.addressSeen = true;
  return timing;
}
window.addEventListener(THREAD_ROUTE_EVENT, sidebarThreadRouteChanged);
window.addEventListener('popstate', sidebarThreadRouteChanged);
/* The engine scripts may already be in the document (server-rendered tags), so React can publish
   data during start(). Until the boot phase can draw, only remember that the live port changed:
   start() and the boot flush read it once instead of diffing every intermediate snapshot. */
let CHAT_STARTED = false;
let bootDataPending = false;
function chatUpdate(port) {
  if (!chatPort) return;
  let streamOnly = false;
  if (port) {
    chatPort = port;
    CS = pdlTrack(port.state, 'CS');
    if (!CHAT_STARTED) {
      bootDataPending = true;
      return;
    }
    const previousMessages = chatMessageIndex;
    const sidebar = receiveSidebar(port.sidebarData),
      changed = receiveChatData(port.data),
      sidebarChanged =
        sidebar.added.length ||
        sidebar.changed.length ||
        sidebar.removed.length ||
        sidebar.orderChanged ||
        sidebar.fields.length;
    if (!(sidebarChanged || changed.length)) return;
    if (sidebarChanged) navStale();
    streamOnly = !sidebarChanged && changed.length === 1 && changed[0] === 'chat' && streamTextAppend(previousMessages);
  }
  if (!CHAT_STARTED) return;
  const changed = S.thread !== chatPort.threadId;
  S.thread = chatPort.threadId;
  S.navW = chatPort.navResize.width();
  if (changed) {
    jumpDrop();
    // The old composer may never receive compositionend after a conversation switch.
    const composer = document.getElementById('chat-input');
    if (composer && COMPOSING_FIELDS.has(composer)) composer.remove();
    S.ws.recallFor = null;
    S.ws.recallPages = 0;
    navStale();
    const target = chatPort.threadId === 'default' ? 'home' : 'chat';
    const openNewConversation = newConversationRequested && target === 'home';
    newConversationRequested = false;
    // A global page moving to the site root clears the host thread coordinate.
    if (target === 'home' && !openNewConversation && S.route !== 'chat' && ENGINE_PARTS.mainPage(S.route)) {
      chatDataRender();
      return;
    }
    go(target, openNewConversation ? { address: true } : undefined);
    const timing = sidebarThreadRouteChanged();
    if (timing && timing.id === S.thread && S.route === target) {
      requestAnimationFrame(function () {
        if (sidebarThreadTiming !== timing) return;
        sidebarThreadTiming = null;
        if (S.thread !== timing.id || S.route !== target || window.location.pathname !== timing.path) return;
        const name = 'clowder:thread:sidebar-to-route-frame';
        performance.clearMeasures(name);
        performance.measure(name, { start: timing.start, end: performance.now() });
      });
    }
    return;
  }
  chatDataRender(streamOnly);
}
function flushBootData() {
  if (!bootDataPending) return;
  bootDataPending = false;
  receiveSidebar(chatPort.sidebarData);
  receiveChatData(chatPort.data);
}
window.clowderChat = {
  get messageJumpPending() {
    return JUMP_WAIT !== null || !!CS?.pendingMid;
  },
  get messageJumpTarget() {
    return JUMP_LANDED;
  },
  update: chatUpdate,
  pushSidebar: pushSidebar,
  pushProject: pushProjectData,
  pushChat: pushChat,
  emit: function (event, data) {
    let result;
    (chatEvents[event] || []).forEach(function (fn) {
      result = fn(data);
    });
    return result;
  },
  confirm: function (kind, args) {
    return new Promise(function (resolve) {
      chatConfirm = resolve;
      dialog({
        kind: kind,
        args: args,
        on: function () {
          chatConfirm = null;
          resolve(true);
          render(true);
        },
      });
    });
  },
  start: async function (port, projections, readDefaultTheme) {
    // The preloaded engine can run before React commits the chat host.
    root = document.getElementById('app');
    if (!root) throw new Error('Chat host is not mounted');
    projectChat = projections;
    chatPort = port;
    THEME_PACKS.readDefault = readDefaultTheme;
    THEME_PACKS.readScope = port.themeReadScope;
    CS = pdlTrack(port.state, 'CS');
    if (!CS.draft) CS.draft = { 'chat-input': '' };
    receiveSidebar(port.sidebarData);
    receiveChatData(port.data);
    bootDataPending = false;
    // A thread can open with an empty shell. Defer the first history batch even if it arrives after navigation.
    let paintedHistoryThread;
    ENGINE_PARTS.deferUnitsFill = function (id) {
      return (
        (id === 'stream:chat' || id === 'stream:theater') &&
        paintedHistoryThread !== chatPort.threadId &&
        !window.clowderChat.messageJumpPending
      );
    };
    // Register first: beforeRender runs last, onRender runs first, so only the
    // projection is recorded, not the other bindings' post-render effects.
    beforeRender(function () {
      if (chatDataFrame) {
        const frame = chatDataFrame;
        chatDataFrame = null;
        cancelAnimationFrame(frame.id);
        clearTimeout(frame.deadline);
        frame.done();
      }
      projectionNeeded = pdlReadSet();
      projectionPasses.push(projectionNeeded);
    });
    onRender(function () {
      const next = projectionPasses.pop();
      projectionNeeded = projectionPasses.length ? projectionPasses[projectionPasses.length - 1] : null;
      if (projectionNeeded) {
        next.forEach(function (key) {
          projectionNeeded.add(key);
        });
        return;
      }
      paintedHistoryThread = chatMessageIndex.size ? chatPort.threadId : undefined;
      const added = Array.from(next).filter(function (key) {
          return !heldNeeded.has(key);
        }),
        removed = Array.from(heldNeeded).filter(function (key) {
          return !next.has(key);
        });
      heldNeeded = next;
      if (!added.length && !removed.length) return;
      queueMicrotask(function () {
        chatPort.needed({ added: added, removed: removed });
        (chatEvents['sources:needed'] || []).forEach(function (fn) {
          fn({ added: added, removed: removed });
        });
      });
    });
    const workspaceTreeReads = new Set();
    apiProvide({
      get: port.get,
      post: port.post,
      file: port.file,
      on: function (name, fn) {
        (chatEvents[name] || (chatEvents[name] = [])).push(fn);
      },
      send: function (name, data) {
        if (name.indexOf('terminal:') === 0) {
          return Promise.resolve(chatPort.action(name, data)).catch(function (error) {
            toast(error.message);
          });
        }
        if (name === 'tree:open') {
          if (data.l === 'wcFiles') {
            const threadId = port.threadId;
            const worktreeId = S.ws.wt;
            const scope = JSON.stringify([threadId, worktreeId, data.p]);
            if (workspaceTreeReads.has(scope)) return;
            workspaceTreeReads.add(scope);
            return chatAction('fileChildren', { p: data.p })
              .then(function (result) {
                if (result?.loaded || port.threadId !== threadId || S.ws.wt !== worktreeId) return;
                const open = S.folds[FOLD_TREE + data.l];
                if (!open?.[data.p]) return;
                open[data.p] = false;
                toast(tc('frame.loadError'));
              })
              .finally(function () {
                workspaceTreeReads.delete(scope);
              });
          }
          chatAction('fileChildren', { p: data.p }).then(function () {
            (chatEvents['tree:loaded'] || []).forEach(function (fn) {
              fn(data);
            });
          });
          return;
        }
        Promise.resolve(chatAction(name, data)).then(function () {
          (chatEvents.refreshed || []).forEach(function (fn) {
            fn(data);
          });
        });
      },
    });
    ioConnect(api);
    platformProvide({
      richRender: port.richRender,
      terminal: port.terminal,
    });
    api.on('composer:changed', function () {
      render(true); // the host changed composer state (a restored draft): the composer shows it now
    });
    STATE_ROOTS.cs = function () {
      return CS;
    };
    SET_AFTER['s.dialog'] = function (value) {
      if (!value && chatConfirm) {
        const resolve = chatConfirm;
        chatConfirm = null;
        resolve(false);
      }
      A.pluginFrameDialogChanged(value);
    };
    Object.assign(S, {
      navW: port.navResize.width(),
      thread: port.threadId,
      ws: {},
      running: false,
      runSecs: 0,
      panel: null,
    });
    CS.runtime = { drafts: {} };
    KEY_FNS.push(function (e) {
      if ((e.metaKey || e.ctrlKey) && (e.key || '').toLowerCase() === 'k') {
        e.preventDefault();
        A.searchOpen({ stay: 1 });
        return true;
      }
    });
    A.scheduleDecide = function (d) {
      return A.cardDecide({ mid: d.mid, v: d.decision === 'approve' ? 'ok' : 'no' });
    };
    ['chatHeader', 'chatPage', 'chatComposer', 'chatPop', 'chatWelcome', 'runtimeConnection'].forEach(function (name) {
      VM[name] = function () {
        return chatRead(name);
      };
    });
    VM.threadExport = function () {
      return {
        items: chatRead('threadExport')
          .items.filter(function (x) {
            return S.exportMids == null || S.exportMids.indexOf(x.mid) >= 0;
          })
          .map(chatMessageVM),
      };
    };
    VM.chatHeader = function () {
      const held = {};
      const layout = pdlLayout();
      const shellToggle =
        (layout.panelToggles === 'integrated' || layout.shellHeader === 'panels.topbar') && VM.panelToggles().shown;
      return chatThreadHeader({
        ...chatRead('chatHeader'),
        editing: !!S.renaming,
        panelOpen: !!S.panel,
        showWorkbenchButton: !S.panel && !shellToggle,
        get tasksOpen() {
          if (!('tasksOpen' in held)) {
            const source = projectData('workbench');
            held.tasksOpen =
              source && source.tasks
                ? source.tasks.filter(function (t) {
                    return t.status !== 'done';
                  }).length
                : undefined;
          }
          return held.tasksOpen;
        },
        get worksCount() {
          if (!('worksCount' in held)) {
            const source = projectData('reviews');
            held.worksCount = source && source.artifacts.complete ? source.artifacts.total : undefined;
          }
          return held.worksCount;
        },
        // Someone runs in this conversation: the header's more menu offers stopping the whole conversation.
        get running() {
          if (!('running' in held)) {
            held.running = chatDataSnapshot.chat.executions.some(function (e) {
              return e.threadId === chatPort.threadId;
            });
          }
          return held.running;
        },
      });
    };
    VM.chatComposer = function () {
      const base = chatRead('chatComposer');
      if (chatPort.threadId !== 'default') {
        CS.homePin = null;
        CS.homeTitle = null;
      }
      return Object.assign({}, base, {
        homePin: CS.homePin != null ? !!CS.homePin : !!base.homePin,
        input: Object.assign({}, base.input, {
          title: CS.homeTitle != null ? CS.homeTitle : (base.input && base.input.title) || '',
        }),
      });
    };
    VM.chatPop = function () {
      return chatRead('chatPop');
    };
    // a list the model hands over as ids + a builder: each item is built on its own
    function chatList(name, map) {
      const parts = chatRead(name);
      return {
        parts: parts,
        items: parts.ids.map(function (_, i) {
          return map(parts.item(i));
        }),
      };
    }
    // The model retains only standalone settled rows. Dynamic owner cards get a fresh item and still execute
    // chatMessageVM's source reads; cached text rows can retain the final markdown projection as well.
    const chatStreamViews = new WeakMap();
    VM.chatStream = function () {
      return {
        items: chatList('chatStreamParts', function (item) {
          let value = chatStreamViews.get(item);
          if (!value) {
            value = chatMessageVM(item);
            chatStreamViews.set(item, value);
          }
          return value;
        }).items,
      };
    };
    function chatTicks(includeExcerpt) {
      const parts = chatRead('chatTicksParts');
      return {
        older: parts.older,
        ticks: parts.ids.map(function (_, i) {
          return parts.item(i, includeExcerpt);
        }),
      };
    }
    VM.chatTicks = function () {
      return chatTicks(true);
    };
    VM.chatTickMarkers = function () {
      return chatTicks(false);
    };
    pdlReads('who', {
      members: function () {
        return chatRead('memberCatalog');
      },
      member: function (id, name) {
        return (
          chatRead('memberCatalog').find(function (m) {
            return m.id === id;
          }) || { id: id, name: name || id, handle: '' }
        );
      },
      me: function () {
        return chatRead('me');
      },
      live: function (id, turn) {
        return chatLive(id, turn, sidebarData().threadId);
      },
      threadLive: function (tid, id) {
        return chatLive(id, undefined, tid);
      },
      // who a valid @ is: the one in the @-mentionable list (members, you, plugin instances) that has this handle
      handleWho: function (handle) {
        const k = handle.toLowerCase(),
          m = chatRead('mentionables').find(function (x) {
            return x.handles.some(function (h) {
              return h.toLowerCase() === k;
            });
          });
        return m ? m.who : null;
      },
    });
    ENGINE_PARTS.navState = function () {
      return { thread: S.thread };
    };
    ENGINE_PARTS.navRestore = function (x) {
      if (x.thread) chatAction('thread', { id: x.thread });
    };
    // Settings release the host's current thread. Retain only the return target for this signed-in session.
    let settingsThread;
    ENGINE_PARTS.switchSpace = function (next, target) {
      const session = chatPort.themeReadScope?.snapshot();
      const previous = settingsThread;
      settingsThread = undefined;
      if (next === 'settings' && S.route === 'chat' && chatPort.threadId !== 'default' && session?.ownerUserId) {
        settingsThread = { id: chatPort.threadId, session };
      } else if (
        S.space === 'settings' &&
        target === 'chat' &&
        chatPort.threadId === 'default' &&
        previous &&
        previous.session === session &&
        sidebarData().threads.some((thread) => thread.id === previous.id && !thread.deletedAt)
      ) {
        void A.thread({ id: previous.id });
        return true;
      }
    };
    ENGINE_PARTS.normalizePage = function (route, id) {
      return route === 'chat' && (id ?? chatPort.threadId) === 'default' ? 'home' : route;
    };
    ENGINE_PARTS.mainPage = function (route) {
      return ['home', 'works', 'memory'].includes(route) || (!!PAGES[route] && routeSpace(route) === 'settings');
    };
    ENGINE_PARTS.addressParam = function (route, args) {
      return route === 'chat' ? S.thread : args.p;
    };
    ENGINE_PARTS.addressTarget = function (route, hash) {
      return route !== 'chat' && ENGINE_PARTS.mainPage(route) ? '/' + hash : hash;
    };
    ENGINE_PARTS.pathnameChanged = notifyThreadRoute;
    PAGES.chat = function () {
      return pdlView('page.chat');
    };

    NAV_TITLE = function () {
      return chatRead('chatHeader').title;
    };
    ENT.title = {
      get: function () {
        return chatRead('chatHeader');
      },
      name: 'title',
      inline: 'title-edit',
      rename: function (x, value) {
        return chatAction('rename', { v: value });
      },
    };
    A.renameCommit = function (d, el) {
      A.rename({ entity: 'title', v: el.value });
    };
    INPUTS.cafeHomeTitle = function (e) {
      CS.homeTitle = e.target.value;
      return chatPort.action('homeTitle', { v: e.target.value });
    };
    SET_AFTER['cs.homePin'] = function (value) {
      return chatPort.action('homePin', { pinned: String(!!value) });
    };
    INPUTS.cafeCompose = function (e) {
      const ta = e.target,
        before = CS.draft[ta.id] || '',
        previousPop = CS.pop,
        composing = e.isComposing === true;
      CS.draft[ta.id] = ta.value;
      return Promise.resolve(
        chatPort.action('compose', {
          v: ta.value,
          pos: String(ta.selectionStart),
          composing: composing ? '1' : '0',
        }),
      ).then(function () {
        if (CS.pop && CS.pop.typed) {
          const pop = CS.pop,
            same = previousPop && previousPop.typed && previousPop.kind === pop.kind;
          spotOpen('caret', ta.parentElement, caretRect(ta), function (spot) {
            popAnchor('chat.pop', spot);
            CS.pop = Object.assign(pop, {
              typed: true,
              input: ta.id,
              i: same ? Math.min(previousPop.i, 30) : 0,
              up: true,
              span: 5,
            });
            const count = cafeTypedItems().length;
            if (CS.pop.i >= count) CS.pop.i = 0;
            render(true);
          });
        } else if ((previousPop && previousPop.typed) || !before.trim() !== !ta.value.trim()) {
          render(true);
        }
      });
    };
    /* Some IMEs end composition without a following input event. Hand the final text to the host
       without scheduling another render; the input that normally follows still owns the redraw. */
    document.addEventListener('compositionend', function (e) {
      const ta = e.target;
      if (!ta || !ta.dataset || ta.dataset.input !== 'cafeCompose') return;
      CS.draft[ta.id] = ta.value;
      void Promise.resolve(
        chatPort.action('compose', {
          v: ta.value,
          pos: String(ta.selectionStart),
          composing: '0',
        }),
      ).catch(function () {});
    });
    KEY_FNS.push(function (e) {
      if (!CS.pop || !CS.pop.typed || e.target.id !== CS.pop.input || e.isComposing) return false;
      const items = cafeTypedItems();
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const next = keyStep(e, CS.pop.i, items.length, { wrap: true, flip: true });
        if (next != null) {
          e.preventDefault();
          CS.pop.i = next;
          render(true);
          return true;
        }
      }
      if (((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') && items.length) {
        e.preventDefault();
        const row = document.querySelector('.pop-host[data-pop="chat.pop"] [aria-selected="true"][data-act]');
        if (row) row.click();
        return true;
      }
      return false;
    });
    [
      'send',
      'stop',
      'cafeRunStop',
      'cafeQueue',
      'cafeLegacyDraftRecover',
      'cafeReadAll',
      'cafeWhisper',
      'cafePick',
      'cafeTypedPick',
      'cloudRecoveryRead',
      'bindRetry',
      'reply',
    ].forEach(function (name) {
      A[name] = function (d, el) {
        if (name === 'send') {
          const input = d.for || 'chat-input',
            vote = /^\/vote(?:\s+(.*))?$/.exec(CS.draft[input].trim());
          if (vote && !/^(?:status|cast)(?:\s|$)/.test(vote[1] || ''))
            return vote[1] === 'end' ? A.cafeVoteEnd({}) : A.dialog({ kind: 'vote', question: vote[1] || '' });
        }
        if (name === 'cafeTypedPick') {
          const p = CS.pop,
            item = cafeTypedItems()[+d.i];
          if (p.kind === 'mention') d = { insert: d.text + ' ' };
          else if (item.kind === 'THREAD') d = { kind: 'thread', id: item.id };
          else if (item.kind === 'FILE') d = { kind: 'file', id: item.path, path: item.path };
          else if (item.kind === 'work')
            d = { kind: 'work', id: item.attachment.workId, path: String(item.attachment.version) };
        }
        if (name === 'cafeQueue') {
          const entry = chatRead('chatComposer').queue.items[+d.i];
          d = { id: entry.key, v: d.v === 'edit' ? 'recall' : 'remove' };
        }
        if (name === 'cafeTypedPick' && CS.pop && CS.pop.typed) {
          const pop = CS.pop,
            id = pop.input || 'chat-input',
            current = val(id, true),
            before = current.slice(0, pop.start),
            after = current.slice(pop.end);
          const apply = function (text) {
            CS.pop = null;
            A.insert({ into: id, mode: 'replace', text: before + text + after });
            focusField(id, before.length + text.length);
          };
          if (d.insert !== undefined) return apply(d.insert);
          return chatAction(name, d, el).then(function (value) {
            if (value !== false) apply('');
          });
        }
        if (d.i != null && d.mid == null) d = Object.assign({}, d, { mid: chatRead('chatStream').items[+d.i].mid });
        return chatAction(name, d, el);
      };
    });
    ['cafeExport', 'cafeMultiExport'].forEach(function (name) {
      A[name] = function (d) {
        toast(tc('composer.exporting'));
        return chatAction(name, d).then(
          function (file) {
            if (file) {
              A.download(file);
              file.release();
            }
          },
          function (error) {
            toast(error.message, null, 'danger');
          },
        );
      };
    });
    A.cafeQueueSend = function (d) {
      const entry = chatRead('chatComposer').queue.items[+d.i];
      if (entry.taskHandoff) return chatAction('cafeQueueSend', { id: entry.key, mode: 'handoff_check' });
      return dialog({
        kind: 'queueSend',
        args: {
          text: entry.text,
          names: entry.to.map(function (id) {
            return pdlReads('who').member(id).name;
          }),
        },
        on: function () {
          return chatPort.action('cafeQueueSend', {
            id: entry.key,
            mode: picked('steer'),
          });
        },
      });
    };
    A.cafeMic = function () {
      return chatAction('cafeMic');
    };
    A.cafeHistOpen = function (d, el) {
      return A.popOpen({ pop: 'history' }, el);
    };
    WHEN['voice.output'] = function () {
      return !!chatRead('speechAvailable');
    };
    SET_AFTER['cs.viewCat'] = function () {
      return chatAction('conversationView', { v: CS.viewCat || '' });
    };
    SET_AFTER['cs.prefer'] = function (value, d) {
      CS.prefer = [];
      return chatAction('preferredCats', d.none != null ? { none: '1' } : { id: d.id });
    };
    SET_AFTER['cs.speaking'] = function () {
      return chatAction('speak', { mid: CS.speaking || '' });
    };
    WHEN['voice.input'] = function () {
      return chatRead('chatComposer').voiceAvailable;
    };
    /* DEF-023: the shell must show the chosen conversation before the heavy read starts. These helpers only move the
       sidebar's selected id, its row and the header's title; the message list still arrives through the host push. */
    function chatThreadSelection(id) {
      const data = typeof sidebarData === 'function' ? sidebarData() : null;
      if (!data || !id || !Array.isArray(data.threads) || data.threadId === id) return null;
      const thread = data.threads.find(function (t) {
        return t.id === id;
      });
      return thread ? { id: id, thread: thread, previous: data.threadId } : null;
    }
    let threadSelectionVersion = 0;
    function chatSelectThread(pending) {
      const data = typeof sidebarData === 'function' ? sidebarData() : null;
      if (!data || !pending || data.threadId !== pending.previous) return false;
      pending.version = ++threadSelectionVersion;
      data.threadId = pending.id;
      return true;
    }
    function chatRestoreThread(pending) {
      const data = typeof sidebarData === 'function' ? sidebarData() : null;
      if (!data || !pending || pending.version !== threadSelectionVersion || data.threadId !== pending.id) return false;
      data.threadId = pending.previous;
      return true;
    }
    /* The shell is two existing nodes: the row that carries aria-current and the header title button. Move only those
       (the next host push redraws them from the same held state), so showing the choice costs no full render. */
    function chatShowThreadShell(pending, el) {
      if (!pending) return;
      const rows = document.querySelectorAll('#cafe-nav-scroll [data-act="thread"]');
      let row = el && el.closest ? el.closest('[data-act="thread"]') : null;
      if (!row)
        row =
          Array.from(rows).find(function (x) {
            return x.dataset.id === pending.id;
          }) || null;
      pending.row = row;
      pending.selected =
        Array.from(rows).find(function (x) {
          const current = x.getAttribute('aria-current');
          return !!current && current !== 'false';
        }) || null;
      Array.from(rows).forEach(function (x) {
        const current = x.getAttribute('aria-current');
        if (current && current !== 'false') x.removeAttribute('aria-current');
      });
      if (row) row.setAttribute('aria-current', 'page');
      const title = document.querySelector('[data-act="rename"][data-entity="title"]');
      pending.title = title ? title.querySelector('.cafe-ellip') || title : null;
      pending.titleText = pending.title ? pending.title.textContent : null;
      if (pending.title) pending.title.textContent = pending.thread.title || '';
    }
    function chatRestoreThreadShell(pending) {
      if (!pending) return;
      const rows = document.querySelectorAll('#cafe-nav-scroll [data-act="thread"]');
      Array.from(rows).forEach(function (x) {
        const current = x.getAttribute('aria-current');
        if (current && current !== 'false') x.removeAttribute('aria-current');
      });
      if (pending.selected?.isConnected) pending.selected.setAttribute('aria-current', 'page');
      if (pending.title?.isConnected && pending.titleText != null) pending.title.textContent = pending.titleText;
    }
    function chatThreadHeader(base) {
      const data = typeof sidebarData === 'function' ? sidebarData() : null;
      if (!base || !data || !Array.isArray(data.threads) || data.threadId === base.id) return base;
      const thread = data.threads.find(function (t) {
        return t.id === data.threadId;
      });
      if (!thread) return base;
      base.id = thread.id;
      base.title = thread.title;
      base.pinned = !!thread.pinned;
      base.fav = !!thread.favorited;
      base.people = thread.participants || [];
      base.peopleCount = base.people.length;
      return base;
    }
    A.thread = function (d, el) {
      const id = d?.id;
      if (id && id !== S.thread && el?.isConnected && el.closest('#cafe-nav-scroll')) {
        sidebarThreadTiming = {
          id,
          path: id === 'default' ? '/' : '/thread/' + id,
          start: performance.now(),
          addressSeen: false,
        };
      } else if (sidebarThreadTiming?.id !== id) {
        sidebarThreadTiming = null;
      }
      const pending = chatThreadSelection(id);
      if (!pending || !chatSelectThread(pending)) return chatAction('thread', d);
      chatShowThreadShell(pending, el);
      const run = function () {
        return Promise.resolve(chatAction('thread', d)).then(
          function (result) {
            if (result === false && chatRestoreThread(pending)) chatRestoreThreadShell(pending);
            return result;
          },
          function (error) {
            if (chatRestoreThread(pending)) chatRestoreThreadShell(pending);
            throw error;
          },
        );
      };
      // The selected row and title are already in place. Notify the host before the next frame can be busy painting history.
      return Promise.resolve().then(run);
    };
    A.threadOpen = A.thread;
    A.newConversation = function () {
      if (chatPort.threadId === 'default') return go('home', { address: true });
      newConversationRequested = true;
      // The host's thread action does not push again when the pathname is already root.
      if (location.pathname === '/') return notifyThreadRoute();
      return A.thread({ id: 'default' }).then(function (result) {
        if (result === false) newConversationRequested = false;
        return result;
      });
    };
    ['cardDecide', 'cardAskToggle', 'cardAsk', 'proposalReadback', 'entityResolve'].forEach(function (name) {
      A[name] = function (d) {
        return chatAction(name, d);
      };
    });
    A.entityAction = function (d) {
      CS.f['entity-action-' + d.mid] = d.v;
      const c = chatRead('chatStream').items.find(function (x) {
        return x.mid === d.mid;
      }).card.conflict;
      c.replacements.forEach(function (row) {
        CS.f[row.id] = '';
      });
      if (c.replacements.length) {
        render(true);
        return;
      }
      return A.entityResolve({
        mid: d.mid,
        fingerprint: c.fingerprint,
        action: d.v,
      });
    };
    A.entityName = function (d) {
      const c = chatRead('chatStream').items.find(function (x) {
          return x.mid === d.mid;
        }).card.conflict,
        names = {};
      for (const row of c.replacements) {
        const value = row.value.trim();
        if (!value) {
          fieldErr(row.id, tc('pcf.fill', row.label));
          return false;
        }
        names[row.key] = value;
      }
      return A.entityResolve({
        mid: d.mid,
        fingerprint: c.fingerprint,
        action: c.selected,
        replacementCanonicalNames: JSON.stringify(names),
      });
    };
    A.draftAttachment = function (d) {
      CS.lb = { mid: '', block: '', i: +d.i, target: { kind: 'draftAttachment', i: +d.i } };
      render(true);
    };
    A.memoryGroupRefresh = function (d) {
      return chatAction('memoryGroupRefresh', d);
    };
    A.memoryGroupOpen = function (d) {
      if (d.mid) return A.msgJump({ t: d.thread, mid: d.mid });
      if (d.target === 'matter') {
        A.matterOpen({ id: d.id });
        return go('memory');
      }
      return A.memOpen({ family: 'person', id: d.id });
    };
    A.memoryGroupChange = function (d) {
      return chatAction('memoryGroupChange', d).then(function (origin) {
        if (origin) return A.msgJump({ t: origin.threadId, mid: origin.messageId });
      });
    };
    A.msgJump = function (d) {
      S.inboxOpen = false;
      return chatAction('jump', d.t ? Object.assign({}, d, { thread: d.t }) : d);
    };
    A.findOpen = function (d) {
      const list = chatFindResults();
      CS.findNav = {
        q: CS.find.q,
        list: list,
        i: +d.i,
        back: streamTop(),
        backThread: chatDataSnapshot.chat.threadId,
      };
      return chatAction('jump', list[+d.i]);
    };
    A.findStep = function (d) {
      const n = CS.findNav;
      n.i = (n.i + Number(d.v) + n.list.length) % n.list.length;
      return chatAction('jump', n.list[n.i]);
    };
    let findReturn = null;
    A.findBack = function () {
      const n = CS.findNav;
      CS.findNav = null;
      if (n.backThread !== chatDataSnapshot.chat.threadId) {
        findReturn = { threadId: n.backThread, at: n.back };
        return chatAction('thread', { id: n.backThread });
      }
      render(true);
      streamScrollTo(n.back);
    };
    onRender(function () {
      if (findReturn && chatDataSnapshot.chat.threadId === findReturn.threadId && !chatDataSnapshot.chat.loading) {
        streamScrollTo(findReturn.at);
        findReturn = null;
      }
    });
    VM.chatPage = function () {
      const n = CS.findNav,
        owner = chatOwnerData(),
        reading = owner && owner.vote,
        vote = reading && reading.threadId === chatPort.threadId && reading.value;
      return Object.assign({}, chatRead('chatPage'), {
        updateNoticeDismissed: !!S.runtimeUpdateDismissed,
        find: n ? { q: n.q, index: n.i + 1, count: n.list.length } : null,
        vote:
          vote && vote.status === 'active'
            ? {
                question: vote.question,
                count: vote.voteCount == null ? Object.keys(vote.votes).length : vote.voteCount,
              }
            : null,
      });
    };
    A.histOpen = function () {
      CS.f['hs-q'] = '';
      CS.modal = { kind: 'hist' };
      render(true);
    };
    A.histPick = function (d) {
      CS.modal = null;
      render(true);
      return A.insert({ into: 'chat-input', text: d.v, mode: 'replace' });
    };
    A.popPage = function (d) {
      const stack = CS.pop.stack || (CS.pop.stack = []),
        page = CS.pop.page || 'main';
      if (stack.length && stack[stack.length - 1] === d.v) stack.pop();
      else if (d.v === 'main') stack.length = 0;
      else stack.push(page);
      CS.pop.page = d.v;
      render(true);
    };
    A.popBack = function () {
      const stack = CS.pop.stack || [];
      CS.pop.page = stack.pop() || 'main';
      render(true);
    };
    A.memberOpen = function (d) {
      return go('member-' + (d.p || d.who || d.id), { ask: true });
    };
    A.pluginOpen = function (d) {
      return go(d.to, { ask: true });
    };
    A.cbAuthOpen = function () {
      S.ws.opsView = 'obs';
      S.ws.obsV = 'auth';
      ENGINE_PARTS.openTab('panel', 'ops');
      return chatAction('opsBrowse');
    };
    A.traceOpen = function (d) {
      const m = chatHeldMessages()[+d.i],
        stream = m.extra && m.extra.stream,
        id = stream && (stream.turnInvocationId || stream.invocationId);
      if (id) return A.runOpen({ k: id });
      S.folds['row:exec'] = m.catId;
      return ENGINE_PARTS.openTab('panel', 'exec');
    };
    A.streamLatest = function () {
      streamScrollTo(null);
    };
    STREAM_OLDER.loading = function () {
      return chatRead('chatPage').older === 'loading';
    };
    STREAM_OLDER.load = function (done) {
      if (chatRead('chatPage').older !== 'idle') return false;
      chatAction('older').then(done);
    };
    A.streamOlder = function () {
      return STREAM_OLDER.load(function () {});
    };
    SET_AFTER['cs.reply'] = function () {
      chatAction('reply', { mid: CS.reply || '' });
    };
    A.cafeAttach = A.attachOpen = function () {
      PLATFORM.pickFile('', function (file) {
        chatPort.attach([file]);
        CS.pop = null;
        render(true);
      });
    };
    A.ctxPop = function (d, el) {
      return A.popOpen({ pop: 'ctx' }, el);
    };
    A.popOpen = function (d, el) {
      CS.pop = {
        kind: d.pop,
        page: d.page,
        i: d.i === undefined ? undefined : +d.i,
        mode: d.mode,
        up: !!d.up,
        span: d.span ? +d.span : undefined,
        fit: !!d.fit,
      };
      popAnchor('chat.pop', el);
      render(true);
    };
    A.popClose = function () {
      // The popup frame closing it: drop only this popup, no whole-page render (the composer island).
      CS.pop = null;
      popRefresh('chat.pop');
    };
    A.mediaOpen = function (d) {
      CS.lb = { mid: d.mid, block: d.block, i: +d.i };
      render(true);
    };
    VM.mediaPreview = function () {
      return chatRead('mediaPreview');
    };
    VM.work = function () {
      return chatRead('mediaPreview');
    };
    A.workDownload = function () {
      const preview = chatRead('mediaPreview');
      return A.download({ source: preview.source, name: preview.title });
    };

    A.modal = function (d) {
      if (d.v === 'tset') return A.threadSettings(d);
      if (d.v === 'import') return A.importOpen(d);
      if (['org', 'tags', 'classify'].indexOf(d.v) >= 0) return sidebarModalOpen(d);
      if (MODALS[d.v]) {
        CS.modal = { kind: d.v, id: d.id };
        const initialized = MODAL_INIT[d.v] ? MODAL_INIT[d.v](CS.modal) : undefined;
        render(true);
        return initialized;
      }
      if (d.v === 'branch') {
        const message =
          chatRead('chatStream').items.find(function (m) {
            return m.mid === d.mid;
          }) || chatRead('chatStream').items[+d.i];
        CS.modal = { kind: 'branch', id: message.mid, cats: [], messageIds: [message.mid] };
        CS.f['br-text'] = message.md;
        render(true);
        return;
      }
      if (d.v !== 'forward') return;
      const items = chatRead('chatStream').items;
      const mids =
        d.id === 'multi'
          ? items
              .filter(function (x) {
                return CS.picked[x.mid];
              })
              .map(function (x) {
                return x.mid;
              })
          : [d.mid || items[+d.i].mid];
      CS.modal = {
        kind: 'forward',
        id: d.id,
        messageIds: mids,
        cats: [],
        selectionItems: d.selection ? [d.selection] : undefined,
      };
      render(true);
    };
    SET_AFTER['cs.modal.to'] = function () {
      CS.modal.cats = sidebarData()
        .threads.find(function (t) {
          return t.id === CS.modal.to;
        })
        .participants.slice();
    };
    VM.chatModal = function () {
      const m = CS.modal;
      if (!m) return null;
      let d;
      if (MODALS[m.kind]) d = MODALS[m.kind](m);
      else if (m.kind === 'hist') {
        const q = (CS.f['hs-q'] || '').toLowerCase();
        d = {
          vm: {
            q: CS.f['hs-q'],
            items: chatDataSnapshot.chat.historyEntries
              .filter(function (t) {
                return !q || t.toLowerCase().includes(q);
              })
              .map(function (t) {
                return { t: t };
              }),
          },
        };
      } else if (m.kind === 'branch')
        d = {
          vm: {
            edited: CS.f['br-text'] !== undefined,
            value: CS.f['br-text'],
            quote: chatMessageIndex.get(m.id).content,
          },
          submit: true,
        };
      else {
        const model = chatRead('chatModal');
        if (!model) return null;
        d = { vm: model.data, submit: true, submitDisabled: model.submission.disabled };
      }
      const frame = modalFrame(m.kind, d.vm);
      return {
        kind: m.kind,
        title: frame.title,
        help: frame.help,
        wide: !!frame.wide,
        view: d.view || 'modal.' + m.kind,
        data: d.vm,
        form: d.submit ? 'cafeModal' : '',
        submission: d.submit ? { label: frame.submitLabel, disabled: !!m.busy || !!d.submitDisabled } : null,
        scanLabel: frame.scanLabel,
        busy: !!m.busy,
        error: m.error || d.error || '',
      };
    };
    MODALS.anno = function (m) {
      return {
        vm: { quote: m.quote, value: CS.f['an-text'], rows: 4 },
        submit: function () {
          return m.onSubmit();
        },
      };
    };
    FORMS.cafeModal = async function () {
      const m = CS.modal;
      if (!m || m.busy || (m.kind === 'forward' ? !m.to : VM.chatModal().submission.disabled)) return;
      m.busy = true;
      m.error = '';
      render(true);
      try {
        if (MODALS[m.kind]) {
          if ((await MODALS[m.kind](m).submit(m)) === false) return false;
        } else if (m.kind === 'branch')
          await chatPort.action('threadBranch', { mid: m.id, text: CS.f['br-text'] || '' });
        else if (m.kind === 'org') await sidebarSubmit(m);
        else
          await chatPort.action('forward', {
            to: m.to,
            cats: JSON.stringify(m.cats),
            mids: JSON.stringify(m.messageIds),
            partial: String(m.id === 'multi'),
          });
        if (CS.modal === m) {
          CS.modal = null;
          if (m.kind === 'forward') {
            CS.multi = false;
            CS.picked = {};
          }
        }
        return true;
      } catch (error) {
        m.error = error.message;
      } finally {
        m.busy = false;
        render(true);
      }
    };

    A.fieldFocus = function (d) {
      focusField(d.id);
    };
    VM.memberCard = function () {
      return chatRead('memberCard');
    };
    A.memberCard = function (d) {
      const who = d.who || chatRead('chatComposer').target.who;
      if (CS.memberCard && CS.memberCard !== who) {
        CS.memberCard = null;
        render(true);
      }
      CS.memberCard = who;
      render(true);
    };
    A.mention = function (d) {
      const member = pdlReads('who').member(d.who);
      CS.memberCard = null;
      render(true);
      A.insert({ into: 'chat-input', text: member.handle + ' ' });
    };

    A.multi = function (d) {
      CS.multi = true;
      CS.picked = {};
      const x = chatRead('chatStream').items[+d.i];
      if (x) return chatAction('cafePick', { mid: x.mid });
      render(true);
    };

    ENT.proj = {
      get: function (id) {
        const section = VM.navThreads().sections.find(function (section) {
          return section.head.id === id;
        });
        return section ? { id: id, name: section.head.name, pinned: section.head.fixed } : null;
      },
      title: function () {
        return { kind: 'cafeProjRename' };
      },
      set: function (project, field, value) {
        return chatAction('projectPin', { id: project.id, v: String(value) });
      },
      rename: function (project, value) {
        return chatAction('projectRename', { id: project.id, v: value });
      },
      undo: ['false'],
      undoText: function () {
        return tc('chat.project.pin.unpinned');
      },
    };

    SET_AFTER['cs.projAll'] = function (value) {
      VM.navThreads().sections.forEach(function (section) {
        CS.projOpen[section.head.id] = value === '1';
      });
      CS.projAll = null;
    };
    const threads = function () {
      return sidebarData().threads;
    };
    ENT.thread = {
      coll: threads,
      name: 'title',
      rename: function (x, v) {
        return chatAction('rename', { id: x.id, v: v });
      },
      set: function (x, field, v) {
        return chatAction('threadStatus', { id: x.id, field: field, v: String(v) });
      },
      remove: function (x) {
        return chatAction('threadDelete', { id: x.id });
      },
    };
    ENT.pin = {
      get: function (id) {
        return threads().find(function (t) {
          return t.id === id;
        });
      },
      status: 'pinned',
      set: ENT.thread.set,
    };

    ['richPick', 'richRandom', 'richSubmit'].forEach(function (name) {
      A[name] = function (d) {
        return chatAction(name, d);
      };
    });
    ENT.msgDel = {
      get: function (id) {
        return chatRead('chatStream').items[+id];
      },
      set: function (x, field, v) {
        return chatAction('messageDelete', { mid: x.mid, v: String(v) });
      },
    };
    ['ctx', 'att'].forEach(function (kind) {
      ENT[kind] = {
        get: function (id) {
          return { id: id };
        },
        remove: function (x) {
          return chatAction(kind === 'ctx' ? 'removeContext' : 'removeImage', {
            id: x.id,
          });
        },
      };
    });
    A.cafeExecOpen = function (d) {
      return chatAction('cafeExecOpen', { mid: chatRead('chatStream').items[+d.i].mid });
    };
    A.cafePaste = function (d, el, event) {
      const files = Array.from(event.clipboardData.files).filter(function (f) {
        return f.type.indexOf('image/') === 0;
      });
      if (!files.length) return false;
      chatPort.attach(files);
      return true;
    };
    INPUTS.cafeField = function (e) {
      const before = CS.f[e.target.id] || '';
      CS.f[e.target.id] = e.target.value;
      if (e.target.id.indexOf('pick-') === 0 && !before.trim() !== !e.target.value.trim()) render(true);
    };
    A.cafeAskSubmit = function (d) {
      return chatAction('runtimeRespond', d);
    };
    ['runtimePick', 'runtimeRespond', 'runtimeConversationInsert', 'runtimeReload'].forEach(function (name) {
      A[name] = function (d) {
        return chatAction(name, d);
      };
    });
    INPUTS.runtimeValue = function (e) {
      const id = e.target.dataset.id,
        key = e.target.dataset.key;
      const draft = CS.runtime.drafts[id] || (CS.runtime.drafts[id] = { values: {} });
      draft.values[key] = e.target.value;
    };
    INPUTS.runtimeCustom = function (e) {
      return chatPort.action('runtimeCustom', { id: e.target.dataset.id, v: e.target.value });
    };
    CHANGES.runtimeSet = function (e) {
      const id = e.target.dataset.id,
        key = e.target.dataset.key;
      const draft = CS.runtime.drafts[id] || (CS.runtime.drafts[id] = { values: {} });
      draft.values[key] = e.target.value;
      render(true);
    };
    INPUTS.cafeLive = function (e) {
      if (e.target.id === 'ctx-q') return chatAction('contextSearch', { q: e.target.value });
    };
    // redraw on every keystroke: the works / memory handoff carries the current query
    INPUTS.cafeFindQ = function (e) {
      CS.find.q = e.target.value;
      CS.find.active = false;
      render(true);
    };
    FORMS.cafeFind = function () {
      CS.find.active = true;
      return chatAction('cafeFind');
    };
    // Dragging only moves the column variable; letting go stores the width (one store update, not one per move).
    RESIZERS.nav = Object.assign({}, port.navResize, {
      preview: function (w) {
        S.navW = w;
        document.querySelector('.app').style.setProperty('--nav-w', w + 'px');
      },
    });
    rtBind('panel', {
      view: function (key) {
        const draw = PANELS[key.indexOf('work:') === 0 ? 'work' : key];
        return draw ? draw(key) : PDL_VIEWS[key] ? pdlView(key) : '';
      },
      exists: function (key) {
        return !!PANEL_VIEWS[key];
      },
      visible: function (key) {
        return !!PANEL_VIEWS[key];
      },
      title: function (key) {
        return PANEL_VIEWS[key][0];
      },
      icon: function (key) {
        return PANEL_VIEWS[key][1];
      },
      menu: function () {
        const inThread = S.route === threadView();
        return Object.keys(PANEL_VIEWS).filter(function (key) {
          return !!PANEL_VIEWS[key][3] && (!panelScoped(key) || inThread);
        });
      },
      badge: function (key) {
        return BADGES[key] ? BADGES[key]() : null;
      },
    });
    onRender(function () {
      if (CS.pendingMid && document.getElementById('stream')) {
        const mid = CS.pendingMid,
          block = CS.pendingBlock;
        delete CS.pendingMid;
        delete CS.pendingBlock;
        // Start after the draw restores the previous reading anchor.
        queueMicrotask(function () {
          // A jump that names a card lands on that card part of the message.
          scrollToMessage(mid, function (ok) {
            if (ok && block) locateNode('key', mid + ':' + block);
          });
        });
      }
    });
    bindAppearance();
    const openWhenPluginReady = bindPluginSpaces();
    bindPluginRequests();
    bindOwnerProjections();
    bindProject();
    bindHome();
    bindSidebar();
    bindInbox();
    bindMembers();
    bindAccounts();
    bindProfiles();
    bindCapabilities();
    bindRules();
    bindThreadSettings();
    bindNotifications();
    bindSetup();
    bindChatOwners();
    bindPlacement();
    // Startup snapshots are coalesced until the boot flush, but plugin fragments register in the PDL phase and
    // resolve their row from the held projection. Receive the newest snapshot at the phase boundary so the
    // inventory this boot already read is present when those fragments register; the boot flush stays for later
    // pushes, and the plugin bind keeps the inventory it read directly for a row that is still in flight.
    onStart('early', function () {
      flushBootData();
    });
    onStart('pdl', pdlNodeSlots);
    onStart('boot', async function () {
      flushBootData();
      settleHold(chatPort.exportReady);
      S.exportMids = chatPort.exportMids;
      applyThemeVals();
      applyAssets();
      // the address after # reopens the page it names (settings, member, plugin…); the thread itself is in the path
      const address = (location.hash || '').replace('#', '');
      const threadPage = chatPort.threadId === 'default' ? 'home' : 'chat';
      if (chatPort.exportMids !== undefined) go('export-' + chatPort.threadId);
      else if (address && !/^(chat|home|export)(-|$)/.test(address)) {
        const options = { address: true, deferMissing: true };
        if (go(address, options) === false) {
          go(threadPage);
          const fallbackUrl = location.href;
          const fallbackHash = location.hash;
          let moved = false;
          ENGINE_PARTS.addressChanged = function (hash) {
            if (hash !== fallbackHash) moved = true;
          };
          // A round trip may restore the fallback URL. Keep the navigation the user chose meanwhile.
          openWhenPluginReady(function () {
            if (!moved && location.href === fallbackUrl && go(address, options) === false) return false;
            delete ENGINE_PARTS.addressChanged;
            return true;
          });
        }
      } else go(threadPage);
    });
    await pdlStart();
    CHAT_STARTED = true;
  },
};
