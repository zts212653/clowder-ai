// Isolate bundled theme bindings so an imported revision can load in the same document.
(function () {
'use strict';

// A frozen imported revision may wrap these same host functions later, including
// after degraded boot. Only the current component instance may add behavior.
let bundledTools;
function bundledThemeOwnsHooks() {
  return !bundledTools || VM.ynTools === bundledTools;
}

// Message projections can expose lazy fields for older theme declarations.
function copyMessageProjection(item, changes) {
  return Object.assign(Object.defineProperties({}, Object.getOwnPropertyDescriptors(item)), changes);
}

/* Auto-built; edit modular theme sources in their own directories. */
(function () {
  /* --- 01-theme-editable.js --- */
  /* ==========================================================================
   * Yuki's Nest · Shim 01: Base Theme Package Deduplication
   * @layer: transitional-shim
   * @shim-until: P6 — 上游 engine/pdl-doc.js 在 THEME_PACKS.install 后同步过滤 PACK_BASE ('default')
   * 说明：已按 T4 / P8 撤除对用户主题存储（pdlThemesSave）的静默写入与包条目隐藏，
   *      完全遵循引擎原生只读包规则（首次调参时自动派生可一键撤销的自定义主题副本）。
   * ========================================================================== */

  const tr = function (zh, en) {
    return typeof S !== 'undefined' && S.lang === 'en' ? en : zh;
  };

  if (typeof THEME_PACKS === 'object' && THEME_PACKS && typeof THEME_PACKS.list === 'function') {
    const origPackList = THEME_PACKS.list;
    const baseId = typeof PACK_BASE === 'string' ? PACK_BASE : 'default';
    THEME_PACKS.list = function () {
      if (!bundledThemeOwnsHooks()) return origPackList.apply(this, arguments);
      return origPackList.apply(this, arguments).then(function (list) {
        return Array.isArray(list) ? list.filter(function (p) { return p && p.id !== baseId; }) : list;
      });
    };
    if (typeof PACK_LIST !== 'undefined' && Array.isArray(PACK_LIST)) {
      PACK_LIST = PACK_LIST.filter(function (p) { return p && p.id !== baseId; });
    }
  }

  if (typeof VM === 'object' && VM && typeof VM.themeThemes === 'function') {
    const origThemeThemes = VM.themeThemes;
    VM.themeThemes = function () {
      if (!bundledThemeOwnsHooks()) return origThemeThemes.apply(this, arguments);
      const res = origThemeThemes.apply(this, arguments);
      if (!res || !Array.isArray(res.items)) return res;
      const filtered = res.items.filter(function (it) {
        return Boolean(it && it.id !== 'pkg:default');
      });
      return filtered.length === res.items.length ? res : Object.assign({}, res, { items: filtered });
    };
  }

  /* --- 02-pending-decisions.js --- */
  /* ==========================================================================
   * Yuki's Nest · Shim 02: Pending Decisions Bar, Tick & Cross-Page Jump
   * @layer: transitional-shim
   * @direct-api: GET /api/concierge/work/decisions
   * @shim-until: T6 — 待 PR #2131 (V1) 与 C8 (.cafe-tick.wait 默认样式) 随运行宿主就位并实测通过后，
   *              与 skins/05-composer.css (.yn-pending-*) 一并退役删除。
   * ========================================================================== */

  let decisionsByThread = Object.create(null);
  let cursorByThread = Object.create(null);
  let jumpedByThread = Object.create(null);
  let fetchInFlight = null;

  function bumpRevision() {
    if (!bundledThemeOwnsHooks()) return;
    if (typeof S === 'object' && S) {
      S.ynDecisionsRev = (S.ynDecisionsRev || 0) + 1;
    }
    if (typeof navStale === 'function') navStale();
  }

  function extractThreadId(r) {
    if (!r || r.userMention) return '';
    if (r.approval && r.approval.resolution && r.approval.resolution !== 'open') return '';
    const nav = r.approval && r.approval.navigation;
    return (
      (r.originalApprovalCard && r.originalApprovalCard.cardRef && r.originalApprovalCard.cardRef.threadId) ||
      (r.runtimeInteraction && r.runtimeInteraction.cardRef && r.runtimeInteraction.cardRef.threadId) ||
      (r.choiceRequest && r.choiceRequest.cardRef && r.choiceRequest.cardRef.threadId) ||
      (nav && nav.state === 'anchored'
        ? (nav.approvalCardRef && nav.approvalCardRef.threadId) || (nav.originRef && nav.originRef.threadId) || ''
        : nav && nav.state === 'legacy_unanchored'
          ? nav.legacyThreadId || ''
          : '')
    );
  }

  function decisionCardRef(r) {
    if (!r) return null;
    const nav = r.approval && r.approval.navigation;
    return (
      (r.originalApprovalCard && r.originalApprovalCard.cardRef) ||
      (r.runtimeInteraction && r.runtimeInteraction.cardRef) ||
      (r.choiceRequest && r.choiceRequest.cardRef) ||
      (nav && nav.state === 'anchored' ? nav.approvalCardRef || nav.originRef : null)
    );
  }

  function formatShortDate(ms) {
    if (!ms || !Number.isFinite(ms)) return '';
    const d = new Date(ms);
    return (d.getMonth() + 1) + '/' + d.getDate();
  }

  function normalizeItem(r, tid) {
    const ref = decisionCardRef(r);
    const blockTitle = r.originalApprovalCard && r.originalApprovalCard.block && r.originalApprovalCard.block.title;
    const rawSummary = (r.summary || (r.runtimeInteraction && r.runtimeInteraction.title) || '').replace(/^Taste\s*\[[^\]]+\]:\s*/i, '');
    const title = blockTitle
      ? (rawSummary ? blockTitle + '：' + rawSummary : blockTitle)
      : (rawSummary || tr('有一项待你确认的提议', 'A proposal is waiting for your decision'));
    const createdAt = (r.approval && r.approval.createdAt) || (r.runtimeInteraction && r.runtimeInteraction.createdAt) || 0;
    const expiresAt = (r.approval && r.approval.expiresAt) || 0;
    const now = typeof api !== 'undefined' && typeof api.now === 'function' ? api.now() : Date.now();
    return {
      decisionRef: r.decisionRef || (ref && ref.messageId) || '',
      threadId: tid,
      mid: (ref && ref.messageId) || '',
      block: (ref && ref.blockId) || '',
      title: title,
      createdAt: createdAt,
      expiresAt: expiresAt,
      stale: Boolean(expiresAt && expiresAt < now),
      dateLabel: formatShortDate(createdAt),
    };
  }

  function recordDecisionRow(map, r, tid) {
    if (!tid || !r) return;
    const list = map[tid] || (map[tid] = []);
    const item = normalizeItem(r, tid);
    const existingIdx = list.findIndex(function (x) {
      return (x.decisionRef && x.decisionRef === item.decisionRef) || (x.mid && x.mid === item.mid && x.block === item.block);
    });
    if (existingIdx >= 0) {
      list[existingIdx] = item;
    } else {
      list.push(item);
      list.sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
    }
  }

  if (typeof inboxDecisionThreadId === 'function') {
    const origDecisionThreadId = inboxDecisionThreadId;
    inboxDecisionThreadId = function (r) {
      if (!bundledThemeOwnsHooks()) return origDecisionThreadId.apply(this, arguments);
      const tid = origDecisionThreadId(r);
      if (tid && r) {
        const before = JSON.stringify(decisionsByThread[tid] || []);
        recordDecisionRow(decisionsByThread, r, tid);
        const after = JSON.stringify(decisionsByThread[tid] || []);
        if (before !== after) bumpRevision();
      }
      return tid;
    };
  }

  async function fetchAllDecisions() {
    if (!bundledThemeOwnsHooks()) return decisionsByThread;
    if (fetchInFlight) return fetchInFlight;
    if (typeof api !== 'object' || !api || typeof api.get !== 'function') return decisionsByThread;
    fetchInFlight = (async function () {
      try {
        const nextMap = Object.create(null);
        for (let offset = 0; offset < 200; offset += 20) {
          const pageData = await api.get('/api/concierge/work/decisions', {
            view: 'unified',
            includeUserMentions: 'true',
            mentionPeriod: 'week',
            limit: 20,
            offset: offset,
          });
          if (!bundledThemeOwnsHooks()) return decisionsByThread;
          if (!pageData || !Array.isArray(pageData.items)) break;
          pageData.items.forEach(function (r) {
            const tid = typeof inboxDecisionThreadId === 'function' ? inboxDecisionThreadId(r) : extractThreadId(r);
            if (tid) recordDecisionRow(nextMap, r, tid);
          });
          if (!pageData.page || !pageData.page.hasMore || !pageData.items.length) break;
        }
        const changed = JSON.stringify(decisionsByThread) !== JSON.stringify(nextMap);
        decisionsByThread = nextMap;
        if (changed) {
          bumpRevision();
          if (typeof chatDataRender === 'function') chatDataRender();
          else if (typeof render === 'function') render(true);
        }
      } catch (e) {
        /* 忽略网络瞬断，保留已有缓存 */
      } finally {
        fetchInFlight = null;
      }
      return decisionsByThread;
    })();
    return fetchInFlight;
  }

  if (typeof onStart === 'function') {
    onStart('boot', function () {
      fetchAllDecisions();
    });
  }
  if (typeof START_BOOT !== 'undefined' && START_BOOT) {
    fetchAllDecisions();
  }
  if (typeof api === 'object' && api && typeof api.on === 'function') {
    [
      'session:changed',
      'cat-cafe:entrusted-work-projection-invalidated',
      'cat-cafe:ignored-item-preferences-updated',
      'cat-cafe:collective-attention-invalidated',
      'cat-cafe:proposal-created',
      'cat-cafe:proposal-updated',
      'cat-cafe:runtime-interaction-updated',
      'cat-cafe:custody-offer-updated',
    ].forEach(function (ev) {
      api.on(ev, function () {
        fetchAllDecisions();
      });
    });
  }

  function getThreadDecisions(threadId) {
    if (!threadId) return [];
    const list = decisionsByThread[threadId] || [];
    const count = typeof inboxPendingCount === 'function' ? inboxPendingCount(threadId) : list.length;
    if (count <= 0 && !list.length) return [];
    if (!list.length && count > 0) {
      fetchAllDecisions();
    }
    return list;
  }

  function currentDecision(threadId) {
    const list = getThreadDecisions(threadId);
    if (!list.length) return { list: [], index: 0, item: null };
    const rawIndex = cursorByThread[threadId] || 0;
    const index = ((rawIndex % list.length) + list.length) % list.length;
    cursorByThread[threadId] = index;
    return { list: list, index: index, item: list[index] };
  }

  /* T1: 仅在宿主尚未具备 #2157 并发翻页等待契约（STREAM_OLDER.loading 函数）时挂载垫片；
     含 #2157 的宿主直接走 engine/core.js + pdl-app/chat.js 原生等待链路。 */
  if (typeof STREAM_OLDER === 'object' && STREAM_OLDER && typeof STREAM_OLDER.loading !== 'function') {
    let olderWaitTimer = 0;
    STREAM_OLDER.load = function (done) {
      const page = typeof chatRead === 'function' ? chatRead('chatPage') : null;
      const st = page && page.older;
      if (st === 'done') return false;
      if (st === 'loading') {
        clearTimeout(olderWaitTimer);
        let polls = 0;
        const waitIdle = function () {
          const cur = typeof chatRead === 'function' ? chatRead('chatPage') : null;
          const curSt = cur && cur.older;
          if (curSt !== 'loading' || ++polls > 60) {
            if (typeof chatDataRender === 'function') {
              chatDataRender().then(function () { done(curSt !== 'done'); });
            } else {
              done(curSt !== 'done');
            }
            return;
          }
          olderWaitTimer = setTimeout(waitIdle, 60);
        };
        olderWaitTimer = setTimeout(waitIdle, 60);
        return true;
      }
      if (typeof chatAction === 'function') {
        chatAction('older').then(function (loaded) {
          setTimeout(function () {
            if (typeof chatDataRender === 'function') {
              chatDataRender().then(function () { done(loaded); });
            } else {
              done(loaded);
            }
          }, 35);
        });
        return true;
      }
      return false;
    };
  }

  async function jumpToThreadDecision(tid, el, stepDelta) {
    if (!tid) return;
    let list = decisionsByThread[tid] || [];
    if (!list.length) {
      await fetchAllDecisions();
      list = decisionsByThread[tid] || [];
    }
    if (list.length) {
      if (typeof stepDelta === 'number' && stepDelta !== 0 && list.length > 1) {
        const cur = cursorByThread[tid] || 0;
        cursorByThread[tid] = ((cur + stepDelta) % list.length + list.length) % list.length;
      }
      const state = currentDecision(tid);
      if (state.item && state.item.mid && typeof A.msgJump === 'function') {
        jumpedByThread[tid] = true;
        bumpRevision();
        const streamEl = typeof document !== 'undefined' ? document.getElementById('stream') : null;
        const inDom = streamEl && streamEl.querySelector('[data-stream] > [data-mid="' + state.item.mid + '"]');
        if (!inDom && typeof toast === 'function') {
          const dateHint = state.item.dateLabel ? ' (' + state.item.dateLabel + ')' : '';
          toast(tr('正在向前翻阅历史消息，定位待决定卡片' + dateHint + '…', 'Locating pending decision card' + dateHint + ' in history...'));
        }
        return A.msgJump({
          t: tid,
          mid: state.item.mid,
          ...(state.item.block ? { block: state.item.block } : {}),
        });
      }
    }
    const curTid = chatDataSnapshot && chatDataSnapshot.chat && chatDataSnapshot.chat.threadId;
    if (curTid !== tid && typeof A.thread === 'function') {
      await A.thread({ id: tid });
    }
    if (typeof A.inboxToggle === 'function') return A.inboxToggle({}, el);
  }

  if (typeof A === 'object' && A) {
    A.ynPendingStep = function (d, el) {
      const tid = (d && d.t) || (chatDataSnapshot && chatDataSnapshot.chat && chatDataSnapshot.chat.threadId);
      const step = Number(d && d.v) || 1;
      return jumpToThreadDecision(tid, el, step);
    };
    A.ynPendingGo = function (d, el) {
      const tid = (d && d.t) || (chatDataSnapshot && chatDataSnapshot.chat && chatDataSnapshot.chat.threadId);
      return jumpToThreadDecision(tid, el, 0);
    };
    A.ynPendingJump = function (d, el) {
      const tid = (d && d.id) || (d && d.t);
      return jumpToThreadDecision(tid, el, 0);
    };
    A.ynBackLatest = function (d) {
      const tid = (d && d.t) || (chatDataSnapshot && chatDataSnapshot.chat && chatDataSnapshot.chat.threadId);
      if (tid) jumpedByThread[tid] = false;
      bumpRevision();
      if (typeof A.streamLatest === 'function') return A.streamLatest();
    };
  }

  if (typeof VM === 'object' && VM && typeof VM.chatComposer === 'function') {
    const origChatComposer = VM.chatComposer;
    VM.chatComposer = function () {
      if (!bundledThemeOwnsHooks()) return origChatComposer.apply(this, arguments);
      const res = origChatComposer.apply(this, arguments);
      if (!res || typeof res !== 'object') return res;
      const rev = typeof S === 'object' && S ? S.ynDecisionsRev || 0 : 0;
      const tid = chatDataSnapshot && chatDataSnapshot.chat && chatDataSnapshot.chat.threadId;
      const count = tid && typeof inboxPendingCount === 'function' ? inboxPendingCount(tid) : 0;
      const state = tid ? currentDecision(tid) : { list: [], index: 0, item: null };
      return Object.assign({}, res, {
        _ynPending: {
          rev: rev,
          tid: tid || '',
          count: count || state.list.length,
          index: state.index,
          mid: (state.item && state.item.mid) || '',
          title: (state.item && state.item.title) || '',
          jumped: Boolean(tid && jumpedByThread[tid]),
        },
      });
    };
  }

  if (typeof VM === 'object' && VM && typeof VM.navThreads === 'function') {
    const origNavThreads = VM.navThreads;
    VM.navThreads = function () {
      if (!bundledThemeOwnsHooks()) return origNavThreads.apply(this, arguments);
      const res = origNavThreads.apply(this, arguments);
      if (!res || typeof res !== 'object') return res;
      const rev = typeof S === 'object' && S ? S.ynDecisionsRev || 0 : 0;
      return Object.assign({}, res, { _ynRev: rev });
    };
  }

  if (typeof VM === 'object' && VM && typeof VM.chatTicks === 'function') {
    const origChatTicks = VM.chatTicks;
    VM.chatTicks = function () {
      if (!bundledThemeOwnsHooks()) return origChatTicks.apply(this, arguments);
      const res = origChatTicks.apply(this, arguments);
      const tid = chatDataSnapshot && chatDataSnapshot.chat && chatDataSnapshot.chat.threadId;
      const list = getThreadDecisions(tid);
      if (!res || !Array.isArray(res.ticks) || !list.length) return res;
      const waitMids = new Set(list.map(function (x) { return x.mid; }).filter(Boolean));
      if (!waitMids.size) return res;
      return Object.assign({}, res, {
        ticks: res.ticks.map(function (tick) {
          return waitMids.has(tick.mid) ? Object.assign({}, tick, { wait: true }) : tick;
        }),
      });
    };
  }

  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener(
      'click',
      function (e) {
        if (!bundledThemeOwnsHooks()) return;
        const t = e.target;
        if (!t || !t.closest) return;
        const errSpan = t.closest('.cafe-trow .cafe-err');
        if (errSpan && errSpan.querySelector('.dot[data-tone="warn"]')) {
          const rowEl = errSpan.closest('.cafe-trow[data-tid]');
          const tid = (errSpan.dataset && errSpan.dataset.id) || (rowEl && rowEl.dataset && rowEl.dataset.tid);
          if (tid && A && typeof A.ynPendingJump === 'function') {
            e.preventDefault();
            e.stopPropagation();
            A.ynPendingJump({ id: tid }, errSpan);
          }
        }
      },
      true
    );
  }

  if (typeof PDL_BLOCKS === 'object' && PDL_BLOCKS && typeof PDL_BLOCKS.box === 'function') {
    const origBox = PDL_BLOCKS.box;
    PDL_BLOCKS.box = function (block, scope, root) {
      if (!bundledThemeOwnsHooks()) return origBox.apply(this, arguments);
      const html = origBox.apply(this, arguments);
      if (!block || block.variant !== 'composer') return html;
      const tid = chatDataSnapshot && chatDataSnapshot.chat && chatDataSnapshot.chat.threadId;
      if (!tid || tid === 'default') return html;
      const state = currentDecision(tid);
      const count = (typeof inboxPendingCount === 'function' ? inboxPendingCount(tid) : 0) || state.list.length;
      if (count <= 0) return html;

      const item = state.item;
      const total = state.list.length || count;
      const label = tr('等你决定', 'To decide');
      const summary = item
        ? item.title
        : tr('本会话有 ' + count + ' 项历史待决定卡片', count + ' pending decision(s) in this thread');
      const staleHtml =
        item && item.stale
          ? '<span class="yn-stale-tag">' +
            h((item.dateLabel ? item.dateLabel + ' · ' : '') + tr('已陈旧', 'Stale')) +
            '</span>'
          : item && item.dateLabel
            ? '<span class="yn-stale-tag">' + h(item.dateLabel) + '</span>'
            : '';
      const stepperHtml =
        total > 1
          ? '<span class="yn-stepper">' +
            '<button type="button" class="yn-step-btn"' +
            actAttrs('ynPendingStep', { t: tid, v: '-1' }) +
            ' aria-label="' + h(tr('上一项待决定', 'Previous pending decision')) + '">‹</button>' +
            '<span>' + (state.index + 1) + '/' + total + '</span>' +
            '<button type="button" class="yn-step-btn"' +
            actAttrs('ynPendingStep', { t: tid, v: '1' }) +
            ' aria-label="' + h(tr('下一项待决定', 'Next pending decision')) + '">›</button>' +
            '</span>'
          : '';
      const goLabel = item && item.mid ? tr('去决定 ↑', 'Locate ↑') : tr('查看待决 ›', 'Open inbox ›');
      const backHtml = jumpedByThread[tid]
        ? '<button type="button" class="yn-back-latest"' +
          actAttrs('ynBackLatest', { t: tid }) +
          '>' +
          h(tr('↓ 回到最新消息', '↓ Latest message')) +
          '</button>'
        : '';

      const barHtml =
        '<div class="yn-pending-bar" role="region" aria-label="' + h(label) + '">' +
        '<div class="yn-pending-pill" data-tip="' + h(summary) + '">' +
        '<span class="dot" data-tone="warn"></span>' +
        '<span class="yn-pending-summary"><b>' + h(label) + '</b> · ' + h(summary) + '</span>' +
        staleHtml +
        stepperHtml +
        '<button type="button" class="yn-decide-btn"' +
        actAttrs('ynPendingGo', { t: tid }) +
        '>' +
        h(goLabel) +
        '</button>' +
        '</div>' +
        backHtml +
        '</div>';

      return barHtml + html;
    };
  }

  /* --- 03-roster-and-stream.js --- */
  /* ==========================================================================
   * Yuki's Nest · Shim 03: Thread Cat Roster & Stream Replying Lifecycle Guard
   * @layer: transitional-shim
   * Participants come from the Host sidebar owner; do not pull conversation history here.
   * @shim-until: C5（默认会话行开放可声明 signals 副行）+ V2（chatHeader 暴露只读执行中成员列表）
   *              + V4/V5（chatReplying 生命周期判断一致且终态清理残留 activeRun）
   * ========================================================================== */

  function collectThreadRoster(tid, rowOpt) {
    const runningByCat = Object.create(null);
    const chat = typeof chatDataSnapshot === 'object' && chatDataSnapshot && chatDataSnapshot.chat;
    const liveMap = (chat && chat.live && tid && chat.live[tid]) || null;
    const executions = (chat && Array.isArray(chat.executions) && chat.executions) || [];
    const sData = typeof sidebarData === 'function' ? sidebarData() : null;
    const sThread =
      sData && Array.isArray(sData.threads)
        ? sData.threads.find(function (t) {
            return t && t.id === tid;
          })
        : null;
    const sAtt =
      sData && Array.isArray(sData.attention)
        ? sData.attention.find(function (a) {
            return a && a.id === tid;
          })
        : null;

    if (rowOpt && Array.isArray(rowOpt.runs)) {
      rowOpt.runs.forEach(function (r) {
        const cid = r && (r.who || r.catId);
        if (!cid) return;
        runningByCat[cid] = {
          who: cid,
          secs: r.secs || 0,
          status: r.status || '',
          finalizing: !!r.finalizing,
          activity: '',
        };
      });
    }
    executions.forEach(function (e) {
      if (!e || e.threadId !== tid || !e.catId) return;
      const prev = runningByCat[e.catId] || { who: e.catId, secs: 0, status: '', activity: '' };
      if (e.startedAt && !prev.secs) {
        prev.secs = Math.max(0, Math.floor((Date.now() - e.startedAt) / 1000));
      }
      if (e.activity) prev.activity = e.activity;
      prev.finalizing = e.phase ? e.phase === 'finalizing' : !!prev.finalizing;
      runningByCat[e.catId] = prev;
    });
    if (sAtt && sAtt.presence && sAtt.presence.status === 'working' && Array.isArray(sAtt.presence.cats)) {
      sAtt.presence.cats.forEach(function (cid) {
        if (!cid || runningByCat[cid]) return;
        runningByCat[cid] = {
          who: cid,
          secs: sAtt.presence.activeSince ? Math.max(0, Math.floor((Date.now() - sAtt.presence.activeSince) / 1000)) : 0,
          status: '',
          finalizing: (sAtt.presence.finalizingCats || []).indexOf(cid) >= 0,
          activity: '',
        };
      });
    }
    if (liveMap) {
      Object.keys(liveMap).forEach(function (cid) {
        const st = liveMap[cid];
        if (!st || st === 'done' || st === 'error') return;
        if (!runningByCat[cid]) {
          runningByCat[cid] = { who: cid, secs: 0, status: st, activity: '' };
        } else {
          runningByCat[cid].status = st;
        }
      });
    }
    if (rowOpt && rowOpt.running && rowOpt.who && !runningByCat[rowOpt.who]) {
      runningByCat[rowOpt.who] = { who: rowOpt.who, secs: 0, status: 'streaming', activity: '' };
    }
    Object.keys(runningByCat).forEach(function (cid) {
      const st =
        (liveMap && liveMap[cid] && liveMap[cid] !== 'done' && liveMap[cid] !== 'error' ? liveMap[cid] : '') ||
        runningByCat[cid].status ||
        'streaming';
      runningByCat[cid].status = st;
    });

    const allCats = [];
    const seen = Object.create(null);
    const addCat = function (id) {
      const cid = typeof id === 'string' ? id : id && (id.catId || id.id);
      if (!cid || cid === 'user' || cid === 'me' || cid === 'system' || seen[cid]) return;
      seen[cid] = true;
      allCats.push(cid);
    };

    Object.keys(runningByCat).forEach(addCat);
    if (rowOpt && Array.isArray(rowOpt.participants)) rowOpt.participants.forEach(addCat);
    if (sThread) {
      if (Array.isArray(sThread.participants)) sThread.participants.forEach(addCat);
      if (Array.isArray(sThread.preferredCats)) sThread.preferredCats.forEach(addCat);
    }
    if (sAtt) {
      if (sAtt.presence && Array.isArray(sAtt.presence.cats)) sAtt.presence.cats.forEach(addCat);
      if (sAtt.lastWho) addCat(sAtt.lastWho);
    }
    if (rowOpt && rowOpt.who) addCat(rowOpt.who);
    if (rowOpt && rowOpt.lastWho) addCat(rowOpt.lastWho);

    return { allCats: allCats, runningByCat: runningByCat };
  }

  if (typeof VM === 'object' && VM && typeof VM.chatStream === 'function') {
    const origChatStream = VM.chatStream;
    VM.chatStream = function () {
      if (!bundledThemeOwnsHooks()) return origChatStream.apply(this, arguments);
      const res = origChatStream.apply(this, arguments);
      if (!res || !Array.isArray(res.items)) return res;
      const chat = typeof chatDataSnapshot === 'object' && chatDataSnapshot && chatDataSnapshot.chat;
      const tid = chat && chat.threadId;
      const executions = (chat && Array.isArray(chat.executions) && chat.executions) || [];
      const liveByCat = (chat && chat.live && tid && chat.live[tid]) || null;
      let touched = false;
      const items = res.items.map(function (it) {
        if (!it || typeof it !== 'object') return it;
        const modelSaysTyping = it.kind === 'typing' || !!(it.meta && it.meta.kind === 'typing');
        if (!modelSaysTyping) return it;

        const run = executions.find(function (e) {
          return e && e.catId === it.who && (!tid || e.threadId === tid);
        });
        const msgObj =
          typeof chatMessageIndex !== 'undefined' &&
          chatMessageIndex &&
          typeof chatMessageIndex.get === 'function' &&
          it.mid
            ? chatMessageIndex.get(it.mid)
            : null;
        const isPluginReply = !!(it.from && it.from.kind === 'plugin');
        const catLive = it.who && liveByCat ? liveByCat[it.who] : '';
        const catRunning =
          isPluginReply ||
          !!(msgObj && msgObj.isStreaming) ||
          !!run ||
          (!!catLive && catLive !== 'done' && catLive !== 'error');
        const lifecycleDone = !!(
          msgObj &&
          msgObj.lifecycle &&
          msgObj.lifecycle.kind === 'response' &&
          msgObj.lifecycle.status !== 'processing'
        );
        const isFinished =
          lifecycleDone ||
          catLive === 'done' ||
          catLive === 'error' ||
          (!catRunning && !!(msgObj && msgObj.isStreaming === false));

        if (isFinished) {
          if (it.meta && it.meta.kind === 'typing') {
            touched = true;
            const hasStats = !!(it.exec || it.meta.toolCount || it.meta.recall);
            return copyMessageProjection(it, {
              kind: it.kind === 'typing' ? 'cat' : it.kind,
              meta: hasStats ? Object.assign({}, it.meta, { kind: 'cat' }) : null,
            });
          }
          return it;
        }

        const liveAct = (run && run.activity) || tr('正在回复…', 'Replying…');
        if (!it.meta) {
          touched = true;
          return copyMessageProjection(it, {
            tip: null,
            meta: {
              open: false,
              kind: 'typing',
              activity: it.tip ? liveAct + ' · ' + tr('提示：', 'Tip: ') + it.tip : liveAct,
              recall: 0,
            },
          });
        }
        if (!it.meta.roll && !it.meta.quiet && !it.meta.stopping && !it.meta.activity && !it.meta.tip) {
          touched = true;
          return copyMessageProjection(it, {
            meta: Object.assign({}, it.meta, {
              activity: liveAct,
            }),
          });
        }
        return it;
      });
      return touched ? Object.assign({}, res, { items: items }) : res;
    };
  }

  if (typeof VM === 'object' && VM && typeof VM.chatHeader === 'function') {
    const origChatHeader = VM.chatHeader;
    VM.chatHeader = function () {
      if (!bundledThemeOwnsHooks()) return origChatHeader.apply(this, arguments);
      const res = origChatHeader.apply(this, arguments);
      if (!res || typeof res !== 'object') return res;
      const tid = res.id || (chatDataSnapshot && chatDataSnapshot.chat && chatDataSnapshot.chat.threadId);
      if (!tid || tid === 'default') return res;
      const roster = collectThreadRoster(tid, { participants: res.people });
      const people = roster.allCats.length ? roster.allCats : res.people || [];
      const runIds = Object.keys(roster.runningByCat);
      let label = res.viewCatName;
      if (!label && people.length) {
        const nameOf = function (cid) {
          const w = typeof whoInfo === 'function' ? whoInfo(cid) : { name: cid };
          return (w && w.name) || cid;
        };
        if (runIds.length) {
          const runText = runIds
            .map(function (cid) {
              return nameOf(cid) + ' ' + tr('执行中', 'Running');
            })
            .join('、');
          const idleIds = people.filter(function (cid) {
            return !roster.runningByCat[cid];
          });
          label = idleIds.length ? runText + ' · ' + idleIds.map(nameOf).join('、') : runText;
        } else {
          label = people.map(nameOf).join(' · ');
        }
      }
      return Object.assign({}, res, {
        people: people,
        peopleCount: people.length,
        viewCatName: label,
      });
    };
  }

  if (typeof threadRow === 'function') {
    const origThreadRow = threadRow;
    threadRow = function (row, declaration, root, movable) {
      if (!bundledThemeOwnsHooks()) return origThreadRow.apply(this, arguments);
      const html = origThreadRow.apply(this, arguments);
      if (!row || !row.id || row.renaming) return html;

      const roster = collectThreadRoster(row.id, row);
      const allCats = roster.allCats;
      const runningByCat = roster.runningByCat;
      const runIds = Object.keys(runningByCat);
      const segments = [];

      if (row.fav) {
        segments.push(
          '<span class="cafe-star" data-tip="' +
            h(typeof tc === 'function' ? tc('threadRow.starred') : tr('已收藏', 'Starred')) +
            '">' +
            (typeof icon === 'function' ? icon('star', 12) : '★') +
            '</span>'
        );
      }
      if (row.hub) {
        segments.push('<span>' + h(typeof tc === 'function' ? tc('threadRow.meta.hub') : 'Hub') + '</span>');
      }
      if (row.bedroom) {
        segments.push('<span>' + h(typeof tc === 'function' ? tc('threadRow.meta.bedroom') : 'Bedroom') + '</span>');
      }

      if (allCats.length) {
        const nameOf = function (cid) {
          const w = typeof whoInfo === 'function' ? whoInfo(cid) : { name: cid };
          return (w && w.name) || cid;
        };
        const activeIds = [];
        const finalizingIds = [];
        const stallIds = [];
        const idleIds = [];
        let maxRunMins = 0;

        allCats.forEach(function (cid) {
          const info = runningByCat[cid];
          if (!info) {
            idleIds.push(cid);
            return;
          }
          const st = info.status || 'streaming';
          if (info.finalizing) {
            finalizingIds.push(cid);
          } else if (st === 'alive_but_silent' || st === 'suspected_stall') {
            stallIds.push(cid);
          } else {
            activeIds.push(cid);
            const m = info.secs >= 60 ? Math.round(info.secs / 60) : 0;
            if (m > maxRunMins) maxRunMins = m;
          }
        });

        const allTip = tr('参与猫猫：', 'Participants: ') + allCats.map(nameOf).join('、');

        [
          { ids: activeIds, verb: tr('正在执行', 'Running') + (maxRunMins > 0 ? ' ' + maxRunMins + tr('分', 'm') : '') },
          { ids: finalizingIds, verb: tr('正在收尾', 'Finalizing') },
        ].forEach(function (group) {
          if (!group.ids.length) return;
          const firstId = group.ids[0];
          const firstSt = (runningByCat[firstId] && runningByCat[firstId].status) || 'streaming';
          const actNames = group.ids.map(nameOf).join('、');
          segments.push(
            '<span class="yn-run-phrase run" data-k="' +
              h(firstId) +
              '" data-tip="' +
              h(allTip) +
              '">' +
              '<span class="dot" data-tone="run" data-live="' +
              h(firstId) +
              '" data-status="' +
              h(firstSt) +
              '"></span>' +
              '<b class="yn-run-names">' +
              h(actNames) +
              '</b>' +
              '<span class="yn-run-verb">' +
              h(group.verb) +
              '</span>' +
              '</span>'
          );
        });

        if (stallIds.length) {
          const firstStall = stallIds[0];
          const stallSt = (runningByCat[firstStall] && runningByCat[firstStall].status) || 'suspected_stall';
          const stallNames = stallIds.map(nameOf).join('、');
          segments.push(
            '<span class="yn-run-phrase is-stall" data-k="' +
              h(firstStall) +
              '" data-tip="' +
              h(allTip) +
              '">' +
              '<span class="dot" data-tone="warn" data-live="' +
              h(firstStall) +
              '" data-status="' +
              h(stallSt) +
              '"></span>' +
              '<b class="yn-run-names">' +
              h(stallNames) +
              '</b>' +
              '<span class="yn-stall-verb">' +
              h(tr('久未动静', 'Inactive')) +
              '</span>' +
              '</span>'
          );
        }

        if (idleIds.length) {
          const idleSep = activeIds.length || stallIds.length ? '、' : ' · ';
          segments.push(
            '<span class="yn-idle-names" data-tip="' +
              h(allTip) +
              '">' +
              h(idleIds.map(nameOf).join(idleSep)) +
              '</span>'
          );
        }
      }

      if (row.failed && !runIds.length) {
        segments.push(
          '<span class="cafe-err"><span class="dot" data-tone="danger"></span>' +
            h((typeof tc === 'function' && tc('common.status.error')) || tr('出错', 'Error')) +
            '</span>'
        );
      }

      if (row.pending) {
        const pendingText =
          row.pendingLabel ||
          (typeof tc === 'function' ? tc('threadRow.pending', row.pending) || tc('threadRow.meta.pending') : '') ||
          tr('等你决定', 'To decide');
        segments.push(
          '<span class="cafe-err yn-trow-pending" role="button" tabindex="0"' +
            actAttrs('ynPendingJump', { id: row.id }) +
            ' data-tip="' +
            h(tr('点击直接定位到会话内的待决定卡片', 'Jump directly to the pending decision card')) +
            '">' +
            '<span class="dot" data-tone="warn"></span>' +
            h(pendingText) +
            '<span class="yn-trow-pending-arrow">›</span></span>'
        );
      }

      if (!segments.length) return html;
      return html.replace(
        /<span class="lr-sub">[\s\S]*?<\/span>(?=<\/span><span class="lr-(?:aside|end)")/,
        '<span class="lr-sub yn-lr-sub">' + segments.join('<span class="yn-sub-dot" aria-hidden="true">·</span>') + '</span>'
      );
    };
  }

  /* --- 04-fold-mask-expand.js --- */
  /* ==========================================================================
   * Yuki's Nest · Shim 04: Fold Masked Zone Click-to-Expand
   * @layer: transitional-shim (同时可在独立组件参考站中无依赖运行)
   * @shim-until: C6 — 上游 library/fold.js 原生支持点击渐隐遮罩带展开（不吞链接点击与拖选文本）
   * 说明：不采用纯 CSS 拉宽 <button class="fold-tg">::before 铺满正文列的方案，因为 <button> 会拦截
   *      跨折线拖选文本并吞掉渐隐行内链接；保留 [data-fold]::before + window.getSelection 守卫以确保文本可正常拖选。
   * ========================================================================== */

  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener(
      'click',
      function (e) {
        if (!bundledThemeOwnsHooks()) return;
        const t = e.target;
        if (!t || !t.closest) return;
        if (t.closest('.fold-tg')) return;

        const foldEl = t.closest('.fold[data-foldable="1"][data-open="false"]');
        if (!foldEl) return;

        const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
        if (sel && !sel.isCollapsed && String(sel).trim().length > 0) return;

        const tg = foldEl.querySelector(':scope > .fold-tg');
        if (!tg) return;

        const y = e.clientY;
        const rect = foldEl.getBoundingClientRect();
        const cs = typeof getComputedStyle === 'function' ? getComputedStyle(foldEl) : null;
        const shape = foldEl.dataset && foldEl.dataset.fold;
        let inMaskedZone = false;

        if (shape === 'middle') {
          const fh = cs ? parseFloat(cs.getPropertyValue('--fh')) : NaN;
          const flh = (cs ? parseFloat(cs.getPropertyValue('--flh')) : 0) || 26;
          const fgap = (cs ? parseFloat(cs.getPropertyValue('--fgap')) : 0) || 4;
          if (Number.isFinite(fh)) {
            const bandTop = rect.top + fh - flh - 2;
            const bandBottom = rect.top + fh + fgap + flh + 2;
            inMaskedZone = y >= bandTop && y <= bandBottom;
          }
          if (!inMaskedZone && t.closest('a, button, input, summary')) return;
        } else if (shape === 'bottom') {
          const inner = foldEl.querySelector(':scope > .fold-in');
          const inRect = inner ? inner.getBoundingClientRect() : rect;
          const inCs = inner && typeof getComputedStyle === 'function' ? getComputedStyle(inner) : cs;
          const lh = (inCs ? parseFloat(inCs.lineHeight) : 0) || 24;
          const tgRect = tg.getBoundingClientRect();
          const icH = tgRect.height || 18;
          const bandTop = Math.min(inRect.bottom - lh * 1.4, rect.bottom - (icH + 2 + lh * 1.35)) - 2;
          inMaskedZone = y >= bandTop && y <= rect.bottom + 2;
          if (!inMaskedZone && t.closest('a, button, input, summary')) return;
        }

        if (!inMaskedZone) return;
        e.preventDefault();
        e.stopPropagation();
        tg.click();
      },
      true
    );
  }

  /* --- 05-mission-hub.js --- */
  /* ==========================================================================
   * Yuki's Nest · Shim 05: Mission Hub Dependency Case Normalization & Empty CTA
   * @layer: transitional-shim
   * @direct-api: none（纯前端内存投影归一 + 复用宿主原生 wsImportBacklog / dialog / set 动作）
   * @shim-until: H-MH1（planning-data.js 或 backlog-doc-import 统一依赖 Feature ID 大写）
   *              + H-MH2（ws.board 空态原生暴露 wsImportBacklog 主召回按钮与仅有依赖筛选提示）
   * ========================================================================== */

  const ynNormalizedBoardItems = typeof WeakMap === 'function' ? new WeakMap() : null;

  function ynNormFeatureId(raw) {
    if (typeof raw !== 'string') return raw;
    const trimmed = raw.trim();
    return /^f\d+$/i.test(trimmed) ? trimmed.toUpperCase() : trimmed;
  }

  function ynNormDepArray(arr) {
    if (!Array.isArray(arr) || !arr.length) return arr || [];
    let changed = false;
    const next = arr.map(function (id) {
      const norm = ynNormFeatureId(id);
      if (norm !== id) changed = true;
      return norm;
    });
    return changed ? next : arr;
  }

  function ynNormalizeBoardItem(item) {
    if (!item || typeof item !== 'object' || !item.dependencies) return item;
    if (ynNormalizedBoardItems && ynNormalizedBoardItems.has(item)) {
      return ynNormalizedBoardItems.get(item);
    }
    const deps = item.dependencies;
    const evolvedFrom = ynNormDepArray(deps.evolvedFrom);
    const blockedBy = ynNormDepArray(deps.blockedBy);
    const related = ynNormDepArray(deps.related);
    const out =
      evolvedFrom === deps.evolvedFrom && blockedBy === deps.blockedBy && related === deps.related
        ? item
        : Object.assign({}, item, {
            dependencies: Object.assign({}, deps, {
              evolvedFrom: evolvedFrom,
              blockedBy: blockedBy,
              related: related,
            }),
          });
    if (ynNormalizedBoardItems) ynNormalizedBoardItems.set(item, out);
    return out;
  }

  function ynEscapeHtml(s) {
    if (typeof h === 'function') return h(s);
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function ynText(zh, en) {
    if (typeof tr === 'function') return tr(zh, en);
    return typeof S === 'object' && S && S.lang === 'en' ? en : zh;
  }

  function ynActionAttrs(actName, args) {
    if (typeof actAttrs === 'function') return actAttrs(actName, args);
    let out = ' data-act="' + ynEscapeHtml(actName) + '"';
    if (args && typeof args === 'object') {
      Object.keys(args).forEach(function (k) {
        if (args[k] != null) out += ' data-' + k + '="' + ynEscapeHtml(args[k]) + '"';
      });
    }
    return out;
  }

  function ynRenderMissionHubEmptyCard(mode, totalCount) {
    const plusIcon = typeof icon === 'function' ? icon('plus', 14) : '+';
    const docIcon = typeof icon === 'function' ? icon('file', 14) : '';
    if (mode === 'filtered-deps') {
      const countNum = Number(totalCount) || 0;
      return (
        '<div class="yn-hub-empty" data-yn-hub-empty="filtered">' +
        '<span class="yn-hub-empty-badge">' +
        ynEscapeHtml(ynText('筛选提示 · 仅有依赖', 'Filter · Connected Only')) +
        '</span>' +
        '<b class="yn-hub-empty-title">' +
        ynEscapeHtml(
          ynText(
            '当前「仅有依赖」筛选下暂无关联连线',
            'No dependency edges under the "Connected" filter'
          )
        ) +
        '</b>' +
        '<p class="yn-hub-empty-desc">' +
        ynEscapeHtml(
          ynText(
            '规划库内已有 ' + countNum + ' 个 Feature，切换至「全部」即可查看完整节点卡片。',
            countNum + ' features are loaded in the backlog. Switch to "All" to inspect every node.'
          )
        ) +
        '</p>' +
        '<div class="yn-hub-empty-actions">' +
        '<button type="button" class="btn" data-spec-id="wb-hub-import-cta"' +
        ynActionAttrs('set', { path: 'ws.depScope', v: 'all' }) +
        '>' +
        ynEscapeHtml(ynText('查看全部 ' + countNum + ' 个 Feature', 'Show All ' + countNum + ' Features')) +
        '</button>' +
        '</div></div>'
      );
    }
    return (
      '<div class="yn-hub-empty" data-yn-hub-empty="empty">' +
      '<span class="yn-hub-empty-badge">' +
      ynEscapeHtml(ynText('Mission Hub · 待初始化', 'Mission Hub · Ready to Import')) +
      '</span>' +
      '<b class="yn-hub-empty-title">' +
      ynEscapeHtml(ynText('当前规划库尚未导入事项', 'No Features in Mission Hub Yet')) +
      '</b>' +
      '<p class="yn-hub-empty-desc">' +
      ynEscapeHtml(
        ynText(
          '服务端启动默认不会自动扫描本地文档；可一键从项目活跃 Feature 文档导入（含依赖关系图谱），或直接新建事项。',
          'Active feature docs are not auto-imported on startup. Import active features from docs in one click, or create a new item.'
        )
      ) +
      '</p>' +
      '<div class="yn-hub-empty-actions">' +
      '<button type="button" class="btn" data-primary="1" data-spec-id="wb-hub-import-cta"' +
      ynActionAttrs('wsImportBacklog') +
      '>' +
      (docIcon ? '<span class="yn-btn-ic" aria-hidden="true">' + docIcon + '</span>' : '') +
      '<span>' +
      ynEscapeHtml(ynText('从文档导入活跃 Feature', 'Import Active Features')) +
      '</span></button>' +
      '<button type="button" class="btn" data-spec-id="wb-hub-create-btn"' +
      ynActionAttrs('dialog', { kind: 'feat' }) +
      '>' +
      '<span class="yn-btn-ic" aria-hidden="true">' +
      plusIcon +
      '</span><span>' +
      ynEscapeHtml(ynText('新建事项', 'New Item')) +
      '</span></button>' +
      '</div></div>'
    );
  }

  // 1. 宿主运行态钩子 A：归一 projectData('board') 中小写依赖 ID（f049 -> F049），修复依赖全景 0 连线
  if (typeof projectData === 'function') {
    const origProjectData = projectData;
    projectData = function (owner) {
      if (!bundledThemeOwnsHooks()) return origProjectData.apply(this, arguments);
      const res = origProjectData.apply(this, arguments);
      if (owner !== 'board' || !res || !Array.isArray(res.items) || !res.items.length) {
        return res;
      }
      let anyChanged = false;
      const normItems = res.items.map(function (it) {
        const next = ynNormalizeBoardItem(it);
        if (next !== it) anyChanged = true;
        return next;
      });
      return anyChanged ? Object.assign(Object.create(Object.getPrototypeOf(res)), res, { items: normItems }) : res;
    };
  }

  // 2. 宿主运行态钩子 B：为 ws.board 空规划库补齐显式「从文档导入活跃 Feature」主召回卡（无需翻找 ··· 菜单）
  if (typeof pdlView === 'function') {
    const origPdlView = pdlView;
    pdlView = function (id) {
      if (!bundledThemeOwnsHooks()) return origPdlView.apply(this, arguments);
      const html = origPdlView.apply(this, arguments);
      if (id !== 'ws.board' || !html || typeof VM !== 'object' || !VM || typeof VM.hubPanel !== 'function') {
        return html;
      }
      let hub = null;
      try {
        hub = VM.hubPanel();
      } catch (_e) {
        return html;
      }
      if (!hub || hub.load) return html;

      const activeCount = Array.isArray(hub.feats) ? hub.feats.length : 0;
      const doneCount = Array.isArray(hub.done) ? hub.done.length : 0;
      const totalCount = activeCount + doneCount;

      if (totalCount === 0 && (hub.view === 'list' || hub.view === 'deps')) {
        const card = ynRenderMissionHubEmptyCard('empty', 0);
        if (/<div class="empty">[\s\S]*?<\/div>/.test(html)) {
          return html.replace(/<div class="empty">[\s\S]*?<\/div>/, card);
        }
        return html.replace(/<\/div>\s*$/, card + '</div>');
      }

      if (
        totalCount > 0 &&
        hub.view === 'deps' &&
        hub.deps &&
        hub.deps.nodes === 0 &&
        hub.deps.scope === 'connected' &&
        /<div class="empty">[\s\S]*?<\/div>/.test(html)
      ) {
        return html.replace(
          /<div class="empty">[\s\S]*?<\/div>/,
          ynRenderMissionHubEmptyCard('filtered-deps', totalCount)
        );
      }

      return html;
    };
  }

  if (typeof window === 'object' && window) {
    window.__ynMissionHub = {
      normFeatureId: ynNormFeatureId,
      normalizeItem: ynNormalizeBoardItem,
      renderEmptyCard: ynRenderMissionHubEmptyCard,
    };
  }

  /* --- 07-eval-degradation.js --- */
  /*
   * @shim-until: the host eval projection exposes semantic degradation separately from read failure.
   * Presentation only. Requires the host's readable-degraded inbox fix in useEvaluationBindings.
   * No API calls, source-data mutation, configuration changes or automatic evaluation runs.
   */
  (function () {
    if (typeof VM !== 'object' || typeof VM.eval !== 'function') return;
    const originalEval = VM.eval;
    VM.eval = function () {
      if (!bundledThemeOwnsHooks()) return originalEval.apply(this, arguments);
      const model = originalEval.apply(this, arguments);
      const read = typeof projectData === 'function' ? projectData('evaluation') : null;
      const paw = read && read.value && read.value.paw;
      if (!model || model.load || !paw || paw.projectionStatus !== 'available' || !paw.degraded) return model;
      const warning = S.lang === 'en'
        ? 'Semantic capability is degraded. Readable reports and evaluation results remain available; semantic grouping may be incomplete.'
        : '语义能力降级：可读的问题上报与评估结果仍可查看，语义归并能力可能不完整。';
      return Object.assign({}, model, {
        paw: Object.assign({}, model.paw, {
          error: [model.paw && model.paw.error, warning].filter(Boolean).join(' '),
        }),
      });
    };
  })();
})();
/* tool behavior: 01-tools.js */
/* Theme-owned display preferences and tab commands. Existing host actions are never wrapped. */
const ynTools = (function () {
  let visible = store.get('yukis-nest.tools.v1', {});
  if (!visible || typeof visible !== 'object' || Array.isArray(visible)) visible = {};
  // This module loads during package boot, before the host rebases a legacy personal document.
  // Copy its visibility choices into our own preference key, without changing the document.
  const legacy = pdlThemeActive();
  let imported = false;
  if (legacy && legacy.theme === 'yukis-nest') {
    Object.keys(legacy.full && legacy.full.slots || {}).forEach(function (slot) {
      ((legacy.full.slots[slot] || {}).kids || []).forEach(function (n) {
        const id = n.id || n.ref;
        if (id && typeof visible[id] !== 'boolean') { visible = Object.assign({}, visible, { [id]: !n.hidden }); imported = true; }
      });
    });
  }
  if (imported) store.set('yukis-nest.tools.v1', visible);
  function entryId(key) {
    if (key === 'mem') return 'memory';
    if (key === 'team') return 'members';
    return rtEntryOf('panel', key);
  }
  function shown(id) {
    const n = id && pdlNode(id);
    if (!n) return true;
    if (n.essential || id === 'memory' || id === 'members') return true;
    if (typeof visible[id] === 'boolean') return visible[id];
    if (Object.prototype.hasOwnProperty.call(n, 'hidden')) return !pdlNodeHidden(id);
    return ['ws.voice', 'ws.schedule', 'ws.signals', 'ws.clips', 'ws.evolution'].indexOf(id) < 0;
  }
  function toggle(d) {
    const n = pdlNodeFind(d.k);
    if (!n || n.essential || d.k === 'memory' || d.k === 'members') return;
    const on = !shown(d.k), key = rtPageKey('panel', d.k), tab = rtTab('panel', key);
    const save = function () {
      if (!on && tab) rtClose('panel', key);
      visible = Object.assign({}, visible, { [d.k]: on });
      store.set('yukis-nest.tools.v1', visible);
      render(true);
    };
    // Hiding an open tab follows the same unsaved-content guard as closing it.
    if (!on && tab) navLeave(navStack(navTabKey('panel', key)).map(function (l) { return l.id; }), save);
    else save();
  }
  function batch(d) {
    const r = 'panel', all = d.op === 'all';
    const keys = rtTabs(r).filter(function (t) { return all || t.k !== d.k && !tabPinned(r, t.k); }).map(function (t) { return t.k; });
    const ids = [].concat.apply([], keys.map(function (k) { return navStack(navTabKey(r, k)).map(function (l) { return l.id; }); }));
    navLeave(ids, function () { rtCloseMany(r, function (t) { return keys.indexOf(t.k) >= 0; }, all ? '已关闭所有页签' : '已关闭其他页签'); if (!all && rtHas(r, d.k)) A.tab({ op: 'show', r: r, k: d.k }); render(true); });
  }
  function split(d) {
    if (!navTabs('panel').split && d.k !== navTabCur('panel')) A.tab({ op: 'show', r: 'panel', k: d.k });
    A.tab({ op: 'split', r: 'panel' });
  }
  let pickingFolder = false;
  async function pickFolder(d) {
    if (pickingFolder) return false;
    const model = VM.chatPop(), browse = model && model.browse;
    if (!browse) return false;
    // Enter navigates to a root without selecting it. Preserve picks from completion or mkdir.
    const target = d && d.path || (!CS.ppPick && browse.root);
    if (target) pathSet('cs.ppPick', target);
    const selected = VM.chatPop().browse;
    if (!selected || selected.noPick) { render(true); return false; }
    const use = actFn('cafeUseFolder');
    if (!use) return false;
    pickingFolder = true;
    try { return await use(d); }
    finally { pickingFolder = false; }
  }
  function searchMaterials(d) {
    const query = String(d.v || '').trim();
    if (!query) return false;
    // The native memory page shares its query state with this panel. Choose the
    // document reader explicitly, then submit through its unchanged native form.
    pathSet('cs.m.q', query);
    pathSet('cs.m.type', 'documents');
    pathSet('cs.m.depth', 'raw');
    return FORMS.cafeMemQ();
  }
  // Transient feedback belongs to this control, keyed by the project being updated.
  const indexUpdates = {};
  function indexState(path) { return indexUpdates[path] || { pending: false, notice: '', error: '' }; }
  async function updateIndex() {
    const model = VM.ynProjectIndex();
    if (!model.canUpdate || indexState(model.path).pending) return false;
    const state = { pending: true, notice: '', error: '' };
    indexUpdates[model.path] = state;
    render(true);
    try {
      const run = actFn(model.canBuild ? 'cafeProjectPrepare' : 'cafeMemRebuild');
      const args = model.canBuild ? { path: model.path, op: 'start' } : { v: model.collection };
      if (!run || await run(args) === false) throw new Error('更新未完成，请重试；若有错误提示，请按提示处理。');
      state.notice = model.canBuild ? '已开始收录项目资料。' : '项目资料索引已更新。';
      toast(state.notice);
      return true;
    } catch (error) {
      state.error = error.message || '更新未完成，请重试。';
      toast(state.error, null, 'danger');
      return false;
    } finally {
      state.pending = false;
      render(true);
    }
  }
  return { entryId: entryId, shown: shown, toggle: toggle, batch: batch, split: split, pickFolder: pickFolder, searchMaterials: searchMaterials, indexState: indexState, updateIndex: updateIndex };
})();
A.ynToolToggle = ynTools.toggle;
A.ynTabBatch = ynTools.batch;
A.ynTabSplit = ynTools.split;
A.ynPickFolder = ynTools.pickFolder;
A.ynMaterialsSearch = ynTools.searchMaterials;
A.ynProjectIndex = ynTools.updateIndex;
// Completion repaints the popup. Echo the host's input state instead of resetting to the root.
VM.ynBrowsePop = function () {
  const model = VM.chatPop();
  if (!model.browse) return model;
  return Object.assign({}, model, { browse: Object.assign({}, model.browse, {
    input: CS.f['pp-path'] == null ? model.browse.root : CS.f['pp-path']
  }) });
};

/* draw: 01-workbench.js */
/* Draw overrides only. Controls dispatch declared host or theme-owned actions. */
(function () {
  const codeTools = ['files', 'ynMaterials', 'preview', 'terminal', 'git'];
  const threadTools = ['tasks', 'works-t', 'exec', 'replay', 'recall', 'voice', 'eval'];
  function title(k) { return PANEL_VIEWS[k][0]; }
  function entry(k) { return ynTools.entryId(k); }
  function available(k) {
    const id = entry(k), e = id && pdlEntry(id);
    const space = PDL_SPACES[routeSpace(S.route)];
    return !!PANEL_VIEWS[k] && (PANEL_VIEWS[k][2] !== 'thread' || !!space && S.route === space.threadView) && !!e && ynTools.shown(id) && pdlWhen(e.when);
  }
  function visitArgs(k, r) {
    const region = r || 'panel', id = rtEntryOf(region, k);
    // An entry ref retains its real trigger; openTab intentionally clears it for external opens.
    return id ? { ref: id, k: k } : { node: k, anchor: region, k: k };
  }
  // Only change the native tab selection markup. Pin, close, drag and badges remain host-drawn.
  function visitMarkup(html) {
    return html.replace(/data-act="tab" data-op="show" data-r="([^"]*)" data-k="([^"]*)"/g, function (_, region, key) {
      const raw = rtKeys(region).find(function (k) { return h(k) === key; });
      return 'data-act="open" data-op="show" data-r="' + region + '"' + argAttrs(visitArgs(raw, region));
    });
  }
  const originalOverflow = rtOverflow;
  rtOverflow = function (r) {
    if (!bundledThemeOwnsHooks()) return originalOverflow.apply(this, arguments);
    if (r !== 'panel') return originalOverflow(r);
    const b = REGION_TABS[r], c = rtCfg(r);
    return floatHtml({ cls: 'ws-pop ws-pop-sm', role: 'menu', label: tc('frame.overflowTabs'), attrs: rtToolsAttr(r) + ' data-lc="' + h(navTabKey(r, navTabCur(r))) + '"', body: rtShownTabs(r).map(function (t) {
      return lrow({ layout: 'record', hook: 'ws-res', act: 'open', data: ' data-op="show"' + argAttrs(visitArgs(t.k, r)), lead: icon(b.icon(t.k), 14), title: h(b.title(t.k)), inline: b.badge(t.k) ? badge(true) : '', cols: [{ w: 'ctl', v: rtTabActs(r, c, t, b.title(t.k)) }] });
    }).join('') });
  };
  const originalChrome = rtChrome;
  rtChrome = function (r) {
    if (!bundledThemeOwnsHooks()) return originalChrome.apply(this, arguments);
    if (r !== 'panel') return originalChrome(r);
    const binding = REGION_TABS[r], current = navTabCur(r), model = rtVM(r), config = rtCfg(r), state = navTabs(r);
    const tabs = rtShownTabs(r);
    const atHome = current === rtHome(r), home = config.home;
    // Host layer IDs are monotonic (navId): the newer top is the most recent visit.
    // Revisiting an existing detail therefore returns to the last tab before unwinding that detail.
    const sk = navTabKey(r, current), detail = navBackOf(sk), visit = navBackOf(r);
    const back = detail && (!visit || Number(navTop(sk).id.slice(1)) > Number(navTop(r).id.slice(1))) ? detail : visit;
    const backButton = btn('返回上一个停留页面', { iconOnly: true, icon: 'back', cls: 'yn-back', disabled: !back, act: 'back', data: back ? back.data : '' });
    const pickerOpen = !!(S.menu && Array.isArray(S.menu.items) && S.menu.items.some(function (item) { return item.data && item.data.k === 'ynTools'; }));
    const picker = btn('打开或切换工具', { iconOnly: true, icon: 'plus', cls: 'yn-plus', act: 'menu', data: ' data-menu="ynLens"' + MENU_DECL + ' aria-haspopup="menu" aria-expanded="' + pickerOpen + '"' });
    const homeChip = '<span class="ws-chip" role="tab" aria-selected="' + atHome + '"><button type="button" class="ws-chip-t" data-act="tab" data-op="show" data-r="' + r + '" data-k="' + home.key + '" aria-label="' + h(home.label) + '" data-tip="' + h(home.label) + '">' + icon(home.icon, 14) + '</button></span>';
    const strip = '<div class="ws-strip scroll-x" data-ocontainer="tabs.' + r + '" data-order-act="tab" data-op="order" data-r="' + r + '">' + visitMarkup(homeChip) + tabs.map(function (t) { return visitMarkup(rtChip(r, t)).replace(' data-okey=', ' data-menu="ynTab" data-k="' + h(t.k) + '" data-pin-label="' + (rtItemPinned(r, t.k) ? '取消固定' : '固定页签') + '"' + MENU_DECL + ' data-okey='); }).join('') + '</div>';
    const overflow = '<span class="ws-more">' + btn(tc('frame.overflowTabs'), { iconOnly: true, sm: true, icon: 'down', act: 'tab', data: ' data-op="menu" data-r="' + r + '" aria-expanded="' + !!state.menu + '"' }) + (tabs.some(function (t) { return binding.badge(t.k); }) ? badge(true, { corner: true }) : '') + '</span>';
    const heading = tabs.length ? '<div class="ws-tabs" role="tablist" aria-label="' + h(tc('frame.openTabs')) + '">' + strip + overflow + '</div>' : '<span class="yn-head-title"><span class="yn-head-title-t">工作台</span></span><span class="grow"></span>';
    const actions = pvControls((rtCfg(r).actions || []).filter(function (action) { return action.act === 'toggle' && action.args && action.args.path === 's.panelWide' || action.act === 'close' && action.args && action.args.path === 's.panel'; }), model, model);
    return '<div class="panel-head ws-head yn-head" data-lc="' + h(sk) + '"' + rtToolsAttr(r) + '>' + backButton + heading + '<span class="ws-headacts">' + picker + actions + '</span></div>';
  };
  MENU_FNS.ynLens = function () {
    const current = navTabCur('panel');
    const item = function (k) { return { label: title(k), lead: icon(PANEL_VIEWS[k][1], 15), act: 'open', data: visitArgs(k), cur: current === k }; };
    const manage = { label: '管理工具…', lead: icon('sliders', 15), act: 'open', data: visitArgs('ynTools'), cur: current === 'ynTools' };
    const keys = threadTools.concat(codeTools, ['board'], Object.keys(PANEL_VIEWS).filter(function (k) { return PANEL_VIEWS[k][3] && threadTools.indexOf(k) < 0 && codeTools.indexOf(k) < 0 && k !== 'board'; }));
    return keys.filter(available).map(item).concat([manage]);
  };

  VM.ynTab = function () { return { split: !!navTabs('panel').split }; };

  VM.ynTools = function () {
    return { tools: Object.keys(PANEL_VIEWS).filter(function (k) { return PANEL_VIEWS[k][3] && available(k); }).map(function (k) {
      const d = PANEL_VIEWS[k];
      return { key: k, title: title(k), icon: d[1], desc: d[4] };
    }) };
  };
  const originalRecent = rtHomeRecent;
  rtHomeRecent = function (r) {
    if (!bundledThemeOwnsHooks()) return originalRecent.apply(this, arguments);
    if (r !== 'panel') return originalRecent(r);
    const group = function (label, keys) {
      const shown = keys.filter(available);
      return shown.length ? '<div class="yn-empty-sec"><div class="yn-empty-label">' + h(label) + '</div><div class="yn-empty-list">' + shown.map(function (k) {
        return '<button type="button" class="yn-empty-item" data-act="open"' + argAttrs(visitArgs(k)) + '><span class="yn-empty-ic">' + icon(PANEL_VIEWS[k][1], 15) + '</span><span class="yn-empty-main"><span class="yn-empty-title">' + h(title(k)) + '</span><span class="yn-empty-desc">' + h(PANEL_VIEWS[k][4]) + '</span></span></button>';
      }).join('') + '</div></div>' : '';
    };
    const extra = Object.keys(PANEL_VIEWS).filter(function (k) { return PANEL_VIEWS[k][3] && threadTools.indexOf(k) < 0 && codeTools.indexOf(k) < 0 && k !== 'board'; });
    return '<div class="yn-empty">' + group('本对话', threadTools) + group('本项目', codeTools.concat(['board'])) + group('全家与其他工具', extra) + '<div class="yn-empty-foot"><button type="button" class="yn-empty-manage" data-act="open"' + argAttrs(visitArgs('ynTools')) + '>' + icon('sliders', 13) + '管理工具…</button></div></div>';

  };
})();

/* draw: 02-tools.js */
/* Tool manager drawing. All changes use native declared actions. */
(function () {
  const entryId = ynTools.entryId;
  const originalMenu = rtMenuItems;
  rtMenuItems = function (r) {
    if (!bundledThemeOwnsHooks()) return originalMenu.apply(this, arguments);
    const items = originalMenu(r);
    if (r !== 'panel') return items;
    return items.filter(function (key) {
      const id = rtPageEntry(r, key), e = id && pdlEntry(id);
      return !!e && ynTools.shown(id) && pdlWhen(e.when);
    });
  };
  const originalShownTabs = rtShownTabs;
  rtShownTabs = function (r) {
    if (!bundledThemeOwnsHooks()) return originalShownTabs.apply(this, arguments);
    const tabs = originalShownTabs(r);
    return r !== 'panel' ? tabs : tabs.filter(function (t) { return ynTools.shown(entryId(t.k)); });
  };
  VM.ynTools = function () {
    const rows = Object.keys(PANEL_VIEWS).filter(function (key) { return PANEL_VIEWS[key][3] && entryId(key); }).map(function (key) {
      const d = PANEL_VIEWS[key], id = entryId(key);
      return { id: id, key: key, title: d[0], icon: d[1], desc: d[4], group: d[3], on: ynTools.shown(id), core: !!pdlNode(id).essential || key === 'mem' || key === 'team', openOnly: false };
    });
    // Hidden plugin pages are pruned from PANEL_VIEWS; their native entries still own the visibility switch.
    pdlEntryIds().forEach(function (id) {
      const e = pdlEntry(id), open = e && e.open, target = open && pdlOpenOf(id);
      if (!open || open.ref || !(open.node || open.page) || !target || target.target !== 'panel' || e.plugin && !plugOn(e.plugin) || !pdlNodeHidden(id) || !pdlWhen(e.when) || rows.some(function (row) { return row.id === id; })) return;
      rows.push({ id: id, key: rtPageKey('panel', id), title: e.title, icon: e.icon, desc: tc('frame.openInWorkbench', e.title), group: e.group || rtCfg('panel').pageGroup, on: ynTools.shown(id), core: !!pdlNode(id).essential, openOnly: false });
    });
    // Keep plugin switches in the same order when their views are registered or pruned.
    const ids = pdlEntryIds();
    rows.sort(function (a, b) {
      const ap = !!pdlEntry(a.id).plugin, bp = !!pdlEntry(b.id).plugin;
      return ap && bp ? ids.indexOf(a.id) - ids.indexOf(b.id) : ap === bp ? 0 : ap ? 1 : -1;
    });
    const of = function (group) { return rows.filter(function (row) { return row.group === group; }); };
    const other = rows.filter(function (row) { return ['yn-thread', 'yn-project', 'yn-home'].indexOf(row.group) < 0; });
    return { thread: of('yn-thread'), project: of('yn-project'), home: of('yn-home'), other: other, hasOther: other.length > 0 };
  };
})();

/* draw: 03-team-ledger.js */
/* Draw overrides and read-only view models only. Zero state or storage mutation. */
(function () {
  const PAGE_SIZE = 10;
  const REASON_LABELS = {
    dispatch_success_probe: '派活探测正常',
    provider_timeout: '服务响应超时',
    quota_exhausted: '服务配额耗尽',
    'owner-maintenance': '手动登记维护',
    'owner-confirmed-recovery': '手动确认恢复',
    'owner-retracted-assertion': '手动撤回标记',
    auth_rejected: '鉴权被拒绝',
    rate_limited: '请求速率受限',
  };
  const SOURCE_LABELS = {
    dispatch_success: '派活成功',
    provider_error: '服务报错',
    quota_probe: '额度探测',
    health_probe: '健康探测',
    manual_cvo: '手动登记',
  };
  const EVENT_LABELS = {
    asserted: '标记受限',
    recovered: '已恢复',
    retracted: '已撤回',
  };

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }
  function formatClock(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (isNaN(d.getTime())) return '';
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function formatStamp(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (isNaN(d.getTime())) return '';
    return pad2(d.getMonth() + 1) + '/' + pad2(d.getDate()) + ' ' + formatClock(ts);
  }
  function formatDateHeading(ts, nowTs) {
    if (!ts) return '派活信号记录';
    const d = new Date(ts);
    if (isNaN(d.getTime())) return '派活信号记录';
    const now = new Date(nowTs || Date.now());
    const dayKey = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
    const todayKey = now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate());
    const yest = new Date(now);
    yest.setDate(yest.getDate() - 1);
    const yestKey = yest.getFullYear() + '-' + pad2(yest.getMonth() + 1) + '-' + pad2(yest.getDate());
    const md = pad2(d.getMonth() + 1) + '月' + pad2(d.getDate()) + '日';
    if (dayKey === todayKey) return '今天 · ' + md;
    if (dayKey === yestKey) return '昨天 · ' + md;
    return (d.getFullYear() !== now.getFullYear() ? d.getFullYear() + '年' : '') + md;
  }
  function dateKey(ts) {
    const d = new Date(ts);
    return ts && !isNaN(d.getTime()) ? d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate() : '';
  }
  function preferenceSubject(s) {
    return s.type === 'provider' ? '服务 ' + s.providerId : s.type === 'quota_pool' ? '额度池 ' + s.poolId : s.catId;
  }
  function subjectKeyOf(e) {
    if (e.subjectRef && e.subjectRef.type === 'provider') return 'provider:' + e.subjectRef.providerId;
    const cid = (e.subjectRef && e.subjectRef.catId) || e.catId || e.name || 'unknown';
    return 'cat:' + cid;
  }
  function subjectTitleOf(e) {
    if (e.provider) return '服务 · ' + (e.name || (e.subjectRef && e.subjectRef.providerId) || '');
    const nm = e.name || (e.subjectRef && e.subjectRef.catId) || '';
    const hd = e.handle ? (String(e.handle).indexOf('@') === 0 ? e.handle : '@' + e.handle) : '';
    return hd && hd !== '@' + nm ? nm + ' ' + hd : nm;
  }
  function humanReason(code) {
    if (!code) return '未注明原因';
    return REASON_LABELS[code] || code;
  }
  function humanSource(src) {
    if (!src) return '系统记录';
    return SOURCE_LABELS[src] || src;
  }

  VM.ynTeamLedger = function () {
    const team = VM.cafeWsTeam ? VM.cafeWsTeam() : null;
    const ledger = (team && team.ledger) || { events: [], versions: [], eventCount: 0, versionCount: 0 };
    const rawEvents = Array.isArray(ledger.events) ? ledger.events.slice().sort(function (a, b) { return (Number(b.observedAt) || 0) - (Number(a.observedAt) || 0); }) : [];
    const rawVersions = Array.isArray(ledger.versions) ? ledger.versions.slice().sort(function (a, b) { return (Number(b.retiredAt || b.validFrom || b.updatedAt) || 0) - (Number(a.retiredAt || a.validFrom || a.updatedAt) || 0); }) : [];
    const s = S || {};
    const tab = ['all', 'alert', 'recovered', 'versions'].indexOf(s.ynLedgerF) >= 0 ? s.ynLedgerF : 'all';
    const subjFilter = s.ynLedgerSubj || 'all';
    const foldProbes = !s.ynLedgerRaw;
    const nowTs = Date.now();

    // Collect distinct subjects from all events for member/service selector
    const subjMap = Object.create(null);
    const subjectOpts = [{ v: 'all|1', label: '全部成员与服务' }];
    rawEvents.forEach(function (e) {
      const sk = subjectKeyOf(e);
      if (!subjMap[sk]) {
        subjMap[sk] = true;
        subjectOpts.push({ v: sk + '|1', label: subjectTitleOf(e) });
      }
    });
    const activeSubjOpt = subjMap[subjFilter] ? subjFilter + '|1' : 'all|1';

    // Filter by subject first so tab counts reflect the selected member/service!
    const subjMatched = subjFilter === 'all' || !subjMap[subjFilter]
      ? rawEvents
      : rawEvents.filter(function (e) { return subjectKeyOf(e) === subjFilter; });

    // Optional consecutive routine probe folding: merge back-to-back recovered events of the same subject + reason + source
    const normalized = [];
    subjMatched.forEach(function (e) {
      const sk = subjectKeyOf(e);
      const prev = normalized.length ? normalized[normalized.length - 1] : null;
      const isRoutineRecovery = e.event === 'recovered' && (e.by === 'dispatch_success' || e.reason === 'dispatch_success_probe');
      if (foldProbes && isRoutineRecovery && prev && prev._canMerge && prev._sk === sk && prev.reason === e.reason && prev.by === e.by && dateKey(e.observedAt) && dateKey(prev._latestAt) === dateKey(e.observedAt)) {
        prev._count += 1;
        prev._oldestAt = e.observedAt || prev._oldestAt;
        if (prev._ids.length < 6) prev._ids.push(e.id);
      } else {
        normalized.push({
          raw: e,
          _sk: sk,
          _canMerge: isRoutineRecovery,
          _count: 1,
          _latestAt: e.observedAt || 0,
          _oldestAt: e.observedAt || 0,
          _ids: [e.id],
          event: e.event,
          reason: e.reason,
          by: e.by,
        });
      }
    });

    const alertItems = normalized.filter(function (it) { return it.event === 'asserted'; });
    const recoveredItems = normalized.filter(function (it) { return it.event === 'recovered' || it.event === 'retracted'; });
    const activeItems = tab === 'alert' ? alertItems : tab === 'recovered' ? recoveredItems : normalized;

    const isVersions = tab === 'versions';
    const totalListCount = isVersions ? rawVersions.length : activeItems.length;
    const totalPages = Math.max(1, Math.ceil(totalListCount / PAGE_SIZE));
    const rawPage = parseInt(s.ynLedgerP, 10);
    const page = !isNaN(rawPage) && rawPage >= 1 ? Math.min(rawPage, totalPages) : 1;
    const startIdx = (page - 1) * PAGE_SIZE;

    // Project paged event groups by date
    const pageSlice = isVersions ? [] : activeItems.slice(startIdx, startIdx + PAGE_SIZE);
    const groups = [];
    pageSlice.forEach(function (it) {
      const e = it.raw;
      const dateTitle = formatDateHeading(it._latestAt, nowTs);
      let grp = groups.length && groups[groups.length - 1].title === dateTitle ? groups[groups.length - 1] : null;
      if (!grp) {
        grp = { title: dateTitle, count: 0, items: [] };
        groups.push(grp);
      }
      const isAlert = it.event === 'asserted';
      const isMerged = it._count > 1;
      const badgeText = isMerged
        ? '连续 ' + it._count + ' 次正常'
        : (EVENT_LABELS[it.event] || it.event);
      const reasonText = humanReason(it.reason);
      const sourceText = '来源：' + humanSource(it.by);
      const untilText = e.duration && e.until ? '持续至 ' + formatStamp(e.until) : '';
      const mergedHint = isMerged ? '已合并 ' + it._count + ' 条连续探测' : '';
      const subParts = [reasonText, sourceText, untilText, mergedHint].filter(Boolean).join(' · ');

      const timeCol = isMerged && it._oldestAt && it._latestAt && formatClock(it._oldestAt) !== formatClock(it._latestAt)
        ? formatClock(it._oldestAt) + '–' + formatClock(it._latestAt)
        : (formatClock(it._latestAt) || '时间未知');

      const techRows = [
        { k: '事件状态', v: badgeText },
        { k: '触发原因', v: reasonText + (it.reason && REASON_LABELS[it.reason] ? ' (' + it.reason + ')' : '') },
        { k: '信号来源', v: humanSource(it.by) + (it.by && SOURCE_LABELS[it.by] ? ' (' + it.by + ')' : '') },
      ];
      if (it._latestAt) {
        techRows.push({ k: '记录时间', v: isMerged ? formatStamp(it._oldestAt) + ' 至 ' + formatStamp(it._latestAt) : formatStamp(it._latestAt) });
      }
      if (untilText) techRows.push({ k: '有效截止', v: formatStamp(e.until) });
      techRows.push({
        k: isMerged ? '关联事件 ID' : '事件 ID',
        v: it._ids.join(' , ') + (it._count > it._ids.length ? ' 等 ' + it._count + ' 条' : ''),
      });

      const catId = !e.provider && e.subjectRef && e.subjectRef.catId ? e.subjectRef.catId : '';
      grp.items.push({
        key: e.id || ('ev-' + grp.items.length),
        isProvider: !!e.provider,
        hasCatId: !!catId,
        useCatGlyph: !e.provider && !catId,
        catId: catId,
        title: subjectTitleOf(e),
        badge: {
          tone: isAlert ? 'warn' : (it.event === 'recovered' ? 'ok' : 'muted'),
          text: badgeText,
        },
        rowTone: isAlert ? 'here' : '',
        sub: subParts,
        timeText: timeCol,
        timeTip: formatStamp(it._latestAt),
        techRows: techRows,
      });
      grp.count = grp.items.length;
    });

    // Project paged preference versions when on 'versions' tab
    const versionSlice = isVersions ? rawVersions.slice(startIdx, startIdx + PAGE_SIZE) : [];
    const versionItems = versionSlice.map(function (v, idx) {
      const lifeLabel = v.initial ? '初始版本' : v.life === 'active' || v.lifecycle === 'active' ? '生效中' : '已退休';
      const intent = v.appliesWhen && v.appliesWhen.intent || v.intent || '';
      const intentLabel = { review: '代码审查', architecture: '架构讨论' }[intent] || intent;
      const preferred = Array.isArray(v.prefer) ? v.prefer.map(preferenceSubject).join('、') : v.preferred || v.a || '偏好修订';
      const over = Array.isArray(v.over) ? v.over.map(preferenceSubject).join('、') : v.b || '';
      const changedAt = v.retiredAt || v.validFrom || v.updatedAt;
      return {
        key: v.revision || v.revisionId || ('ver-' + idx),
        title: (intentLabel ? intentLabel + ' · ' : '') + preferred + (over ? ' 优先于 ' + over : '') + ' (v' + (v.version || v.ver || 1) + ')',
        badge: {
          tone: lifeLabel === '生效中' ? 'ok' : 'muted',
          text: lifeLabel,
        },
        sub: [v.rationale || v.why || '', v.revision || v.revisionId || ''].filter(Boolean).join(' · '),
        timeText: changedAt ? formatStamp(changedAt) : '时间未知',
      };
    });

    const summaryText = isVersions
      ? '已载入 ' + rawVersions.length + ' 条协作偏好版本记录'
      : foldProbes && subjMatched.length > normalized.length
        ? '已载入 ' + subjMatched.length + ' 条信号已折叠为 ' + normalized.length + ' 项 · 异常 ' + alertItems.length + ' 项'
        : '已载入 ' + normalized.length + ' 条信号 · 异常 ' + alertItems.length + ' 条';

    return {
      tab: tab,
      isEvents: !isVersions,
      isVersions: isVersions,
      foldProbes: foldProbes,
      toggleRawVal: (foldProbes ? '1' : '') + '|1',
      subjectOpts: subjectOpts.map(function (o) { return { v: o.v, label: o.label, cur: o.v === activeSubjOpt }; }),
      activeSubjectLabel: subjectOpts.filter(function (o) { return o.v === activeSubjOpt; })[0].label,
      activeSubjOpt: activeSubjOpt,
      tabOpts: [
        { v: 'all|1', label: '全部 ' + normalized.length },
        { v: 'alert|1', label: '仅看异常 ' + alertItems.length },
        { v: 'recovered|1', label: '恢复与撤回 ' + recoveredItems.length },
        { v: 'versions|1', label: '偏好版本 ' + rawVersions.length },
      ],
      activeTabOpt: tab + '|1',
      summaryText: summaryText,
      groups: groups,
      versionItems: versionItems,
      emptyText: tab === 'alert'
        ? '当前筛选下没有异常或受限记录。'
        : isVersions
          ? '还没有协作偏好版本记录。'
          : '当前筛选条件下没有派活信号记录。',
      hasResetFilter: tab !== 'all' || (subjFilter !== 'all' && !!subjMap[subjFilter]),
      showPager: totalPages > 1,
      pageText: '第 ' + page + ' / ' + totalPages + ' 页',
      prevDisabled: page <= 1,
      nextDisabled: page >= totalPages,
      prevPage: String(Math.max(1, page - 1)),
      nextPage: String(Math.min(totalPages, page + 1)),
    };
  };
})();

/* draw: 04-ops-dashboard.js */
/* Read-only view model for Ops Quota & Usage Dashboard. Zero state or storage mutation. */
(function () {
  const DAILY_PAGE_SIZE = 10;

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }
  function numeric(n) {
    if (typeof n === 'number') return isFinite(n) ? n : 0;
    const match = String(n == null ? '' : n).replace(/[,\s$]/g, '').match(/^(-?\d+(?:\.\d+)?)([KMB])?$/i);
    return match ? Number(match[1]) * ({ K: 1000, M: 1000000, B: 1000000000 }[(match[2] || '').toUpperCase()] || 1) : 0;
  }
  function compactNum(n) {
    const v = numeric(n);
    if (v >= 1000000) return (v / 1000000).toFixed(v >= 10000000 ? 1 : 2).replace(/\.0+$/, '') + 'M';
    if (v >= 1000) return (v / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(Math.round(v));
  }
  function formatCost(c) {
    if (c == null || c === '') return '$0.00';
    if (typeof c === 'string') return c.indexOf('$') === 0 ? c : '$' + c;
    return '$' + Number(c).toFixed(2);
  }
  function formatRefreshTime(raw) {
    if (!raw) return '同步时间未提供';
    if (typeof raw === 'string' && /^\d{2}:\d{2}$/.test(raw.trim())) return '更新于 ' + raw.trim();
    const d = new Date(raw);
    if (isNaN(d.getTime())) return '更新于 ' + String(raw).slice(0, 16);
    return '更新于 ' + pad2(d.getMonth() + 1) + '/' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function shortDate(str) {
    const s = String(str || '');
    const m = s.match(/(\d{2})-(\d{2})$/);
    return m ? m[1] + '/' + m[2] : s.slice(-5);
  }
  function memberText(members) {
    if (!members) return '';
    if (typeof members === 'string') return members;
    if (Array.isArray(members)) return members.length ? members.length + ' 位成员绑定' : '';
    return '';
  }

  VM.ynOpsQuota = function () {
    const ops = VM.cafeWsOps ? VM.cafeWsOps() : null;
    const q = (ops && ops.quota) || {};
    const facts = (ops && ops.facts) || {};
    const usageFacts = facts.usage || { calls: 0, total: 0, input: 0, output: 0, cost: 0 };
    const s = S || {};
    const tab = ['overview', 'daily', 'tools', 'rules'].indexOf(s.ynOpsTab) >= 0 ? s.ynOpsTab : 'overview';

    // 1. Separate live-monitored quota items vs standby/unreported pools (prevents stacked empty boxes!)
    const rawPools = Array.isArray(q.pools) ? q.pools : [];
    const monitoredItems = [];
    const standbyItems = [];

    rawPools.forEach(function (pool, pIdx) {
      const pItems = Array.isArray(pool.items) ? pool.items : [];
      if (!pItems.length) {
        standbyItems.push({
          key: 'pool-empty-' + (pool.id || pIdx),
          title: pool.title || '未命名账号组',
          stateText: '未回传',
        });
        return;
      }
      pItems.forEach(function (it, iIdx) {
        const hasPct = typeof it.percent === 'number' && !isNaN(it.percent);
        if (hasPct) {
          const pct = Math.max(0, Math.min(100, Math.round(it.percent)));
          const isTight = pct >= 75;
          const mTxt = memberText(it.members);
          const subParts = [pool.title && pool.title !== it.name ? pool.title : '', mTxt, it.source || ''].filter(Boolean).join(' · ');
          monitoredItems.push({
            key: 'mon-' + pIdx + '-' + iIdx,
            title: it.name || pool.title || '账号池',
            sub: subParts || '实时额度正常',
            pct: pct,
            pctText: pct + '%',
            barTone: isTight ? 'warn' : 'ok',
            badge: {
              tone: isTight ? 'warn' : 'info',
              text: pct + '%',
            },
          });
        } else {
          standbyItems.push({
            key: 'stby-' + pIdx + '-' + iIdx,
            title: it.name || pool.title || '账号',
            stateText: it.source || '按需',
          });
        }
      });
    });

    const tightCount = monitoredItems.filter(function (x) { return x.pct >= 75; }).length;
    const totalPoolUnits = monitoredItems.length + standbyItems.length;
    const constrained = !!q.constrained;

    // 2. Editorial Hairline Summary Strip (calm neutral figures, zero rainbow card borders)
    const toolStats = q.toolStats || { total: 0, native: 0, mcp: 0, skill: 0, nativeShare: 0, mcpShare: 0, skillShare: 0 };
    const extShare = Math.max(0, (toolStats.mcpShare || 0) + (toolStats.skillShare || 0));
    const kpiCards = [
      {
        v: numeric(usageFacts.calls).toLocaleString(),
        l: '7 日调用 · ' + formatCost(usageFacts.cost),
        tip: '近 7 日总调用次数与估算费用',
      },
      {
        v: compactNum(usageFacts.total || 0),
        l: 'Token · 入 ' + compactNum(usageFacts.input) + ' / 出 ' + compactNum(usageFacts.output),
        tip: '近 7 日输入与输出 Token 总计',
      },
      {
        v: monitoredItems.length + ' / ' + totalPoolUnits,
        l: !monitoredItems.length ? '实时额度 · 未回传' : tightCount > 0
          ? '实时额度 · ' + tightCount + ' 组偏紧'
          : (constrained ? '实时额度 · 路由受限' : '实时额度 · 运行平稳'),
        tone: tightCount > 0 ? 'amber' : '',
        tip: '已回传实时额度的账号池数 / 总配置账号池数',
      },
      {
        v: Number(toolStats.total || 0).toLocaleString(),
        l: '工具调用 · 原生 ' + (toolStats.nativeShare || 0) + '% / 扩展 ' + extShare + '%',
        tip: '原生工具 ' + (toolStats.native || 0) + ' · MCP ' + (toolStats.mcp || 0) + ' · 技能 ' + (toolStats.skill || 0),
      },
    ];

    // 3. Build 7-day stacked column charts (chronological left -> right)
    const rawDays = Array.isArray(q.days) ? q.days : [];
    const chronoDays = rawDays.slice().reverse();
    const usageBars = chronoDays.map(function (d) {
      const items = Array.isArray(d.items) ? d.items : [];
      const inSum = items.reduce(function (a, c) { return a + (Number(c.input) || 0); }, 0);
      const outSum = items.reduce(function (a, c) { return a + (Number(c.output) || 0); }, 0);
      const tot = inSum + outSum;
      const dt = shortDate(d.date);
      return {
        label: dt,
        value: tot,
        part: outSum,
        tip: dt + ' · 调用 ' + (d.invocations || 0) + ' 次 · 输入 ' + compactNum(inSum) + ' / 输出 ' + compactNum(outSum),
      };
    });

    const rawToolBars = Array.isArray(q.bars) ? q.bars : [];
    const toolBars = rawToolBars.map(function (b) {
      const dt = shortDate(b.date);
      const ext = (Number(b.mcp) || 0) + (Number(b.skill) || 0);
      return {
        label: dt,
        value: Number(b.value) || 0,
        part: b.mcp != null || b.skill != null ? ext : Number(b.part) || 0,
        tip: dt + ' · 总计 ' + (b.value || 0) + ' 次（原生 ' + (b.native || 0) + ' · MCP ' + (b.mcp || 0) + ' · 技能 ' + (b.skill || 0) + '）',
      };
    });

    // 4. Daily per-cat breakdown (paged so it never waterfalls!)
    const flatDailyRows = [];
    rawDays.forEach(function (d) {
      const items = Array.isArray(d.items) ? d.items : [];
      const dayMax = Math.max.apply(null, items.map(function (c) { return (Number(c.input) || 0) + (Number(c.output) || 0); }).concat([1]));
      items.forEach(function (c, idx) {
        const inp = Number(c.input) || 0;
        const outp = Number(c.output) || 0;
        const sum = inp + outp;
        const outRatio = sum > 0 ? Math.round(outp / sum * 100) : 0;
        flatDailyRows.push({
          dateTitle: shortDate(d.date) + ' · 共 ' + (d.invocations || 0) + ' 次调用',
          key: d.date + '-' + (c.who || idx),
          who: c.who || '',
          title: c.who || '成员',
          modelText: c.currentModel || c.model || '',
          sub: '参与 ' + (c.count || 0) + ' 次 · 输入 ' + compactNum(inp) + ' · 输出 ' + compactNum(outp),
          totalText: compactNum(sum),
          pct: Math.max(0, Math.min(100, Math.round(sum / dayMax * 100))),
          barTone: outRatio >= 35 ? 'warn' : 'ok',
        });
      });
    });

    const totalDailyPages = Math.max(1, Math.ceil(flatDailyRows.length / DAILY_PAGE_SIZE));
    const rawPage = parseInt(s.ynOpsPage, 10);
    const dailyPage = !isNaN(rawPage) && rawPage >= 1 ? Math.min(rawPage, totalDailyPages) : 1;
    const dailySlice = flatDailyRows.slice((dailyPage - 1) * DAILY_PAGE_SIZE, dailyPage * DAILY_PAGE_SIZE);
    const dailyGroups = [];
    dailySlice.forEach(function (r) {
      let g = dailyGroups.length && dailyGroups[dailyGroups.length - 1].title === r.dateTitle ? dailyGroups[dailyGroups.length - 1] : null;
      if (!g) {
        g = { title: r.dateTitle, count: '', items: [] };
        dailyGroups.push(g);
      }
      g.items.push(r);
    });

    // 5. Tools breakdown (Top tools + per-cat bars with Blue / Ochre-Yellow / Grey semantics)
    const rawTopTools = Array.isArray(q.tools) ? q.tools : [];
    const topMax = Math.max.apply(null, rawTopTools.map(function (t) { return Number(t.count) || 0; }).concat([1]));
    const catLabels = { native: '原生', mcp: 'MCP', skill: '技能' };
    const topToolItems = rawTopTools.slice(0, 12).map(function (t, i) {
      const isExt = t.category === 'mcp' || t.category === 'skill';
      const cnt = Number(t.count) || 0;
      return {
        key: 'tool-' + i + '-' + t.name,
        title: t.name || '工具',
        badge: {
          tone: isExt ? 'warn' : 'info',
          text: catLabels[t.category] || t.category || '工具',
        },
        sub: '排名 #' + (t.rank || (i + 1)),
        countText: Number(cnt).toLocaleString(),
        pct: Math.max(0, Math.min(100, Math.round(cnt / topMax * 100))),
        barTone: isExt ? 'warn' : 'ok',
      };
    });

    const rawToolCats = Array.isArray(q.toolCats) ? q.toolCats : [];
    const catToolItems = rawToolCats.map(function (c, i) {
      const ext = (Number(c.mcp) || 0) + (Number(c.skill) || 0);
      const tot = Number(c.count) || ((Number(c.native) || 0) + ext);
      const extPct = tot > 0 ? Math.round(ext / tot * 100) : 0;
      return {
        key: 'tcat-' + (c.who || i),
        who: c.who || '',
        title: c.who || '成员',
        sub: '原生 ' + (c.native || 0) + ' · MCP ' + (c.mcp || 0) + ' · 技能 ' + (c.skill || 0),
        countText: Number(tot).toLocaleString(),
        pct: Math.max(0, Math.min(100, Math.round(Number(c.percent) || 0))),
        barTone: extPct >= 40 ? 'warn' : 'ok',
      };
    });

    return {
      refreshLabel: formatRefreshTime(facts.refreshedAt),
      kpiCards: kpiCards,
      tab: tab,
      activeTabOpt: tab + '|1',
      tabOpts: [
        { v: 'overview|1', label: '总览' },
        { v: 'daily|1', label: '7 日明细' },
        { v: 'tools|1', label: '工具画像' },
        { v: 'rules|1', label: constrained ? '路由约束 · 已开' : '路由约束' },
      ],
      isOverview: tab === 'overview',
      isDaily: tab === 'daily',
      isTools: tab === 'tools',
      isRules: tab === 'rules',
      hasMonitored: monitoredItems.length > 0,
      monitoredItems: monitoredItems,
      hasStandby: standbyItems.length > 0,
      standbyItems: standbyItems,
      hasUsageBars: usageBars.length > 0,
      usageBars: usageBars,
      hasToolBars: toolBars.length > 0,
      toolBars: toolBars,
      dailyGroups: dailyGroups,
      showDailyPager: totalDailyPages > 1,
      dailyPageText: '第 ' + dailyPage + ' / ' + totalDailyPages + ' 页',
      dailyPrevDisabled: dailyPage <= 1,
      dailyNextDisabled: dailyPage >= totalDailyPages,
      dailyPrevPage: String(Math.max(1, dailyPage - 1)),
      dailyNextPage: String(Math.min(totalDailyPages, dailyPage + 1)),
      topToolItems: topToolItems,
      catToolItems: catToolItems,
      cats: Array.isArray(q.cats) ? q.cats : [],
      hasToolcat: !!q.hasToolcat,
      hasTooltype: !!q.hasTooltype,
      hasToolrange: !!q.hasToolrange,
      tf: q.tf || '',
      tt: q.tt || '',
      tr: q.tr == null || q.tr === '' ? '7' : String(q.tr),
      review: !!q.review,
      archive: !!q.archive,
      constrained: constrained,
      ruleStatusText: constrained
        ? '当前对话已启用自定义路由硬约束（显式 @ 提及始终优先）。'
        : '当前采用默认自由路由，猫猫按专长与可用性自主协同。',
    };
  };
})();

/* draw: 05-recall.js */
/* Recall ledger: presentation of the host's accepted snapshot only; no fetch or state mutation. */
(function () {
  function text(value) { return typeof value === 'string' ? value.trim() : ''; }
  function list(value) { return Array.isArray(value) ? value : []; }
  function count(value) { return typeof value === 'number' && isFinite(value) && value >= 0 ? value : null; }
  function dayTime(value) {
    if (!value) return '时间未记录';
    const d = new Date(value);
    if (isNaN(d.getTime())) return '时间未记录';
    const now = new Date(), pad = function (n) { return String(n).padStart(2, '0'); };
    const today = now.getFullYear() === d.getFullYear() && now.getMonth() === d.getMonth() && now.getDate() === d.getDate();
    return (today ? '今天' : (now.getFullYear() === d.getFullYear() ? '' : d.getFullYear() + '/') + (d.getMonth() + 1) + '/' + d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  const reasons = {
    no_results: '本次查询未找到匹配的记录。',
    error: '查询工具发生错误，未能完整返回结果。',
    timeout: '等待查询结果超时。',
    cancelled: '本次查询已中止。',
    parser_miss: '工具已返回数据，但未能解析成可读条目。',
    source_corrected: '原文已更正，此处无法直达旧版内容。',
    source_forgotten: '原记忆已被移除，无法查看。',
    scope_revoked: '来源访问范围已收回，当前不可查看。',
  };
  const statuses = {
    read: ['已读取', 'info'], drilled: ['已翻看详情', 'info'], applied: ['已采用', 'ok'],
    dismissed: ['明确未采用', ''], presented_unreported: ['已送入上下文 · 未回报使用', ''],
    invalidated: ['递送已失效', 'warn'], no_results: ['未找到相关记录', ''],
    error: ['查询失败', 'danger'], timeout: ['查询超时', 'warn'], cancelled: ['查询已取消', ''],
    parser_miss: ['结果解析失败', 'warn'],
  };
  function resultRow(result, raw, index) {
    const unavailable = text(raw.sourceUnavailableReason);
    const act = !unavailable && ['recallSource', 'memOpen', 'msgJump', 'threadOpen'].indexOf(result.act) >= 0 ? result.act : '';
    const args = act && result.args && typeof result.args === 'object' ? result.args : null;
    const source = act === 'recallSource' ? '记忆文档' : act === 'msgJump' ? '对话消息' : act === 'threadOpen' ? '相关对话'
      : args && args.family === 'profile' ? '人物画像' : raw.sourceType === 'matter' ? '事情页' : '参考资料';
    return {
      key: result.key || String(index), title: text(result.title) || '未命名资料',
      canOpen: !!(act && args), act: act, args: args,
      sourceMeta: source + (raw.consumed === true ? ' · 已翻看' : ''),
      unavailableReason: act && args ? '' : reasons[unavailable] || '该条目未附带可打开的来源链接。',
      snippet: unavailable ? '' : text(result.sub),
    };
  }
  function entry(item, raw) {
    const matter = item.matter, mk = matter && matter.kind;
    const isCurrent = ['both', 'summaries', 'messages'].indexOf(mk) >= 0;
    const kind = isCurrent ? 'matter_current' : mk === 'changed' ? 'matter_changed' : matter ? 'matter_gone' : list(item.results).length ? 'hits' : 'empty';
    // A changed/gone matter intentionally has no historical title or excerpt. Never borrow result text.
    const rows = matter ? [] : list(item.results).map(function (r, i) { return resultRow(r, list(raw.results)[i] || {}, i); });
    const method = matter ? '翻阅记事本' : item.push ? '系统递送' : item.graph ? '关系查询' : '记忆检索';
    const query = text(item.title);
    let headline = (item.push ? '系统递送' : item.graph ? '关系查询' : '检索') + (query ? '「' + query + '」' : item.push ? '（背景资料）' : '（未记录查询词）');
    let meta = method + ' · ' + dayTime(item.date), reason = '', status = statuses[item.resultStatus];
    const hits = count(item.resultCount), reads = count(item.readCount);
    if (!status) status = hits != null && hits > 0
      ? ['找到 ' + hits + ' 条 · ' + (reads > 0 ? '翻看了 ' + reads + ' 条' : '未记录后续翻看'), reads > 0 ? 'info' : '']
      : ['结果详情未提供', ''];
    if (isCurrent) {
      headline = '翻阅事情页' + (text(matter.title) ? '「' + matter.title + '」' : '（未提供标题）');
      const parts = [];
      if (count(matter.summaries) > 0) parts.push('读了 ' + matter.summaries + ' 条归纳');
      if (count(matter.excerpts) > 0) parts.push('参考了 ' + matter.excerpts + ' 条原话摘录');
      if (parts.length) meta += ' · ' + parts.join('、');
      status = item.resultStatus === 'applied' ? statuses.applied : ['已读取', 'info'];
    } else if (kind === 'matter_changed') {
      headline = '翻阅了记事本事情页（事后已修订）' + (query ? ' · 查询「' + query + '」' : '');
      status = ['已读取 · 旧版内容未提供', ''];
      reason = '该页面在此次查阅后有过修订，此记录未提供当时的旧版标题与摘录。下方打开的是现行版本。';
    } else if (kind === 'matter_gone') {
      headline = '翻阅的记事本事情页已不可用'; status = ['资料已失效', ''];
      reason = '原页面已移除或无法访问，此处无法查看内容。';
    } else if (!rows.length) {
      reason = reasons[item.emptyReason] || (hits > 0 ? '记录显示找到 ' + hits + ' 条，但未提供具体条目详情。' : '本次查询的结果详情未随记录提供。');
    } else if (['error', 'timeout', 'cancelled', 'parser_miss'].indexOf(item.resultStatus) >= 0) {
      reason = reasons[item.resultStatus];
    }
    const canOpenMatter = !!(text(matter && matter.id) && (isCurrent || mk === 'changed'));
    return {
      key: item.key, kind: kind, muted: kind === 'empty' || kind === 'matter_gone' || kind === 'matter_changed',
      headline: headline, statusText: status[0], statusTone: status[1], metaLine: meta, reasonText: reason,
      hasResults: rows.length > 0, visibleResults: rows.slice(0, 3), hasExtraResults: rows.length > 3,
      extraKey: 'yn-recall-extra-' + item.key, extraTitle: '展开其余 ' + Math.max(0, rows.length - 3) + ' 条结果', extraResults: rows.slice(3),
      canOpenMatter: canOpenMatter, matterId: canOpenMatter ? matter.id : '',
      matterBtnLabel: mk === 'changed' ? '查看现行事情页（可能已更新）' : '打开事情页',
      matterBtnTip: mk === 'changed' ? '打开当前最新版本，内容可能与当时读取时不同' : '查看该事情页的当前内容',
      actionable: canOpenMatter || rows.some(function (r) { return r.canOpen || !!r.snippet; }),
      issue: kind === 'empty' || kind === 'matter_gone', date: item.date,
    };
  }
  VM.ynRecall = function () {
    const model = (VM.cafeWsRecall && VM.cafeWsRecall()) || {};
    const raw = new Map(list(model.raw && model.raw.events).map(function (e) { return [e.id, e]; }));
    const filtered = !!model.filtered;
    const selected = text(model.filterFor);
    const groups = list(model.groups).filter(function (g) { return !filtered || !selected || g.key === selected; }).map(function (g) {
      const items = list(g.items).map(function (it) { return entry(it, raw.get(it.key) || {}); });
      const who = text(g.who && g.who.name) || '猫猫';
      const thread = text(model.threadId) || text(g.items && g.items[0] && g.items[0].thread);
      return { key: g.key, reply: !!g.reply && g.key !== 'unlocated', title: who + ' · ' + dayTime(g.at) + ' 的回答',
        canLocate: !!(g.reply && g.key && thread), mid: g.key, thread: thread, items: items };
    });
    const entries = groups.flatMap(function (g) { return g.items; });
    const total = entries.length, actionable = entries.filter(function (e) { return e.actionable; }).length;
    const issues = entries.filter(function (e) { return e.issue; }).length;
    const quiet = entries.filter(function (e) { return e.issue || e.kind === 'matter_changed'; }).length;
    const tab = !filtered && ['all', 'actionable', 'empty'].indexOf(S.ynRecallTab) >= 0 ? S.ynRecallTab : 'all';
    const accept = function (e) { return tab === 'actionable' ? e.actionable : tab === 'empty' ? e.issue : true; };
    const replyGroups = groups.filter(function (g) { return g.reply; }).map(function (g) {
      const items = g.items.filter(accept), n = items.filter(function (e) { return e.actionable; }).length;
      return Object.assign({}, g, { items: items, sub: items.length + ' 次召回' + (n ? ' · ' + n + ' 条可查' : '') });
    }).filter(function (g) { return g.items.length > 0; });
    const unlocated = groups.filter(function (g) { return !g.reply; }).flatMap(function (g) { return g.items.filter(accept); });
    const dates = unlocated.map(function (e) { return e.date; }).filter(Boolean).sort(function (a, b) { return Number(a) - Number(b); });
    const loading = model.load === 'loading' && total === 0, error = model.load === 'error' && total === 0;
    return {
      totalCount: total, isLoading: loading, isError: error, isEmpty: !loading && !error && !filtered && total === 0,
      showReadError: model.load === 'error' && total > 0, showRefreshing: model.load === 'loading' && total > 0,
      isFilterEmpty: filtered && !loading && !error && !replyGroups.length && !unlocated.length,
      isTabEmpty: !filtered && total > 0 && !replyGroups.length && !unlocated.length,
      tabEmptyText: tab === 'actionable' ? '当前已加载记录中暂无可查看的资料。' : '当前已加载记录中暂无未命中或异常条目。',
      filtered: filtered, filterBannerText: replyGroups.length ? '正在查看 ' + replyGroups[0].title + '的召回' : '正在按单条回答筛选召回',
      partial: !!model.partial, showStats: !filtered && total > 0, showTabs: !filtered && total > 0,
      stats: [{ v: String(groups.filter(function (g) { return g.reply; }).length), l: '涉及回答', tip: '当前已加载记录关联的回答数' },
        { v: String(actionable), l: '可查记录', tip: '能查看摘要或打开来源、现行事情页的召回记录数' },
        { v: String(quiet), l: '修订 / 异常', tip: '已修订、未命中、无详情或异常的召回记录数；可能与可查记录重叠' }],
      activeTab: tab, tabOpts: [{ v: 'all', label: '全部 (' + total + ')' }, { v: 'actionable', label: '有资料 (' + actionable + ')' }, { v: 'empty', label: '未命中与异常 (' + issues + ')' }],
      hasReplyGroups: replyGroups.length > 0, replyGroups: replyGroups,
      hasUnlocated: unlocated.length > 0, unlocatedTitle: '未关联到具体回答的历史查阅（' + unlocated.length + ' 条）',
      unlocatedSub: (dates.length ? dayTime(dates[0]) + (dates.length > 1 ? ' – ' + dayTime(dates[dates.length - 1]) : '') + ' · ' : '') + '展开查看来源与现行事情页',
      unlocatedOpen: !replyGroups.length, unlocatedKey: 'yn-recall-history-' + text(model.threadId) + (replyGroups.length ? '-with-answers' : '-only'), unlocatedItems: unlocated,
      hasMore: !!(model.events && model.events.next && !filtered), nextCursor: model.events && model.events.next || '',
    };
  };
})();

/* draw: 06-chat-feedback.js */
/* Chat feedback projection: read-only presentation of VM.chatStream() for Host/connector notices.
 * Zero network, zero DOM, zero state mutation, zero storage writes; passes checkDrawSource(). */
(function () {
  var BUILTIN_CONNECTORS = Object.assign(Object.create(null), {
    'hold-ball': { label: '持球通知', icon: 'clock' },
    scheduler: { label: '定时任务', icon: 'clock' },
    'worktree-lifecycle': { label: '工位通知', icon: 'git' },
    'development-return': { label: '开发回流', icon: 'branch' },
    'content-review': { label: '产物审阅', icon: 'review' },
    'deployment-wait': { label: '部署等待', icon: 'refresh' },
    'vote-result': { label: '投票结果', icon: 'check' },
    'multi-mention-result': { label: '多猫汇总', icon: 'users' },
    'callback-auth': { label: '认证回调', icon: 'key' },
    'system-command': { label: '系统响应', icon: 'terminal' }
  });

  function str(v) {
    return typeof v === 'string' ? v : '';
  }

  function stripLeadEmoji(s) {
    return s.replace(/^(?:🏓|📣|🔔|⏰|✅|❌|⚠️)\s*/u, '').trim();
  }

  function stripScheduleTag(s) {
    return s.replace(/^\[定时任务\]\s*/, '').trim();
  }

  function clipPreview(s, max) {
    var oneLine = s.replace(/\s+/g, ' ').trim();
    if (oneLine.length <= max) return oneLine;
    return oneLine.slice(0, max) + '…';
  }

  function resolveMeta(it) {
    var src = it.source;
    var connId = src && typeof src.connector === 'string' ? src.connector : '';
    var preset = BUILTIN_CONNECTORS[connId];
    var label = '系统通知';
    if (src && typeof src.label === 'string' && src.label.trim()) {
      label = src.label.trim();
    } else if (preset) {
      label = preset.label;
    } else if (it.from && typeof it.from.name === 'string' && it.from.name.trim()) {
      label = it.from.name.trim();
    }
    var icon = preset ? preset.icon : 'info';
    return { connector: connId, label: label, icon: icon, tone: src && src.meta && src.meta.noticeTone === 'warning' ? 'warn' : '' };
  }

  function isHostNoticeCandidate(it) {
    if (!it || it.kind !== 'cat') return false;
    if (it.card || it.watcher || it.exec) return false;
    if (Array.isArray(it.embeds) && it.embeds.length > 0) return false;
    if (Array.isArray(it.rich) && it.rich.length > 0) return false;
    var fromKind = it.from && it.from.kind;
    var connId = it.source && it.source.connector;
    if (fromKind === 'agent' || fromKind === 'user') return false;
    if (connId && BUILTIN_CONNECTORS[connId]) return true;
    return fromKind === 'system';
  }

  function parseWakeStatus(rawLine) {
    var clean = stripLeadEmoji(rawLine);
    var durMatch = /（耗时\s*([^）]+)）/.exec(clean);
    var dur = durMatch ? durMatch[1].trim() : '';
    var core = clean.replace(/（耗时\s*[^）]+）/, '').trim();
    core = stripLeadEmoji(core);

    var tone = 'info';
    if (rawLine.indexOf('✅') >= 0 || /^成功/.test(core) || /退出码\s*0\b/.test(core)) {
      tone = 'ok';
    }
    if (rawLine.indexOf('⏰') >= 0 || rawLine.indexOf('⚠️') >= 0 || /超时|未验证/.test(core)) {
      tone = 'warn';
    }
    if (rawLine.indexOf('❌') >= 0 || (/退出码\s*-?[1-9]\d*/.test(core) && tone !== 'warn')) {
      tone = 'danger';
    }
    var badge = dur ? core + ' · ' + dur : core;
    return { badge: badge, tone: tone };
  }

  function extractTailAndRest(bodyAfterHeader) {
    var text = str(bodyAfterHeader);
    var tailText = '';
    var nextStep = '';
    var extraLines = '';

    var fenceRe = /输出尾部：\s*\n```[^\n]*\n([\s\S]*?)```\s*\n?/;
    var fenceMatch = fenceRe.exec(text);
    if (fenceMatch) {
      tailText = fenceMatch[1].replace(/^\n+|\n+$/g, '');
      if (!tailText.trim()) tailText = '';
      text = (text.slice(0, fenceMatch.index) + '\n' + text.slice(fenceMatch.index + fenceMatch[0].length)).trim();
    } else {
      var emptyLabelRe = /(?:^|\n)输出尾部：\s*(?=\n|$)/;
      if (emptyLabelRe.test(text)) {
        text = text.replace(emptyLabelRe, '\n').trim();
      }
    }

    var nextRe = /(?:^|\n)(?:下一步|之后)：([\s\S]*)$/;
    var nextMatch = nextRe.exec(text);
    if (nextMatch) {
      nextStep = nextMatch[1].trim();
      text = text.slice(0, nextMatch.index).trim();
    }
    extraLines = text.trim();
    return { tailText: tailText, nextStep: nextStep, extraLines: extraLines };
  }

  function buildHoldWaiting(it, meta, rawMd) {
    var mCmd = /^等待中：([\s\S]*?)\n条件：命令「([\s\S]*?)」完成(?:\n之后：([\s\S]*))?$/.exec(rawMd);
    var mTimer = !mCmd ? /^等待中：([\s\S]*?)\n预计\s*([^\n]+?)\s*唤醒(?:\n之后：([\s\S]*))?$/.exec(rawMd) : null;
    if (!mCmd && !mTimer) return null;

    var live = Boolean(it.hold);
    var reason = (mCmd ? mCmd[1] : mTimer[1]).trim();
    var condText = mCmd ? mCmd[2].trim() : ('预计 ' + mTimer[2].trim() + ' 唤醒');
    var nextStep = str(mCmd ? mCmd[3] : mTimer[3]).trim();
    var kv = [{ k: '事项', v: reason }];
    if (mCmd) {
      kv.push({ k: '命令', v: [{ text: condText, mono: true }] });
    } else {
      kv.push({ k: '唤醒', v: condText });
    }

    return Object.assign({}, it, {
      kind: 'ynNotice',
      ynWhisper: false,
      ynTone: live ? 'warn' : '',
      ynHasDot: live,
      ynDotTone: live ? 'warn' : '',
      ynIcon: 'clock',
      ynSourceLabel: meta.label,
      ynHeadline: live ? '持球等待中' : '持球记录',
      ynBadge: live ? '等待完成' : '已结束',
      ynBadgeTone: live ? 'warn' : '',
      ynKv: kv,
      ynFallbackHtml: '',
      ynTailText: '',
      ynTailKey: '',
      ynTailOpen: false,
      ynTailTitle: '',
      ynTailMeta: '',
      ynNextStep: nextStep,
      ynPlanKey: 'yn-plan-' + it.mid,
      ynPlanTitle: '唤醒后计划',
      ynNextPreview: nextStep ? clipPreview(nextStep, 46) : ''
    });
  }

  function buildHoldWakeCommand(it, meta, cleanMd) {
    var fullRe = /^持球唤醒（命令完成）：你之前因为「([\s\S]*?)」持球，运行了「([\s\S]*?)」。\s*\n结果：([^\n]+)\n?([\s\S]*)$/;
    var mFull = fullRe.exec(cleanMd);
    if (mFull) {
      var reason = mFull[1].trim();
      var cmd = mFull[2].trim();
      var st = parseWakeStatus(mFull[3]);
      var parts = extractTailAndRest(mFull[4]);
      var kv = [
        { k: '事项', v: reason },
        { k: '命令', v: [{ text: cmd, mono: true }] }
      ];
      if (parts.extraLines) {
        kv.push({ k: '附注', v: parts.extraLines });
      }
      var lineCount = parts.tailText ? parts.tailText.split('\n').length : 0;
      return Object.assign({}, it, {
        kind: 'ynNotice',
        ynWhisper: false,
        ynTone: st.tone,
        ynHasDot: true,
        ynDotTone: st.tone,
        ynIcon: 'terminal',
        ynSourceLabel: meta.label,
        ynHeadline: '持球唤醒 · 命令完成',
        ynBadge: st.badge,
        ynBadgeTone: st.tone,
        ynKv: kv,
        ynFallbackHtml: '',
        ynTailText: parts.tailText,
        ynTailKey: 'yn-tail-' + it.mid,
        ynTailOpen: false,
        ynTailTitle: '输出尾部',
        ynTailMeta: lineCount ? lineCount + ' 行' : '',
        ynNextStep: parts.nextStep,
        ynPlanKey: 'yn-plan-' + it.mid,
        ynPlanTitle: '唤醒后计划',
        ynNextPreview: parts.nextStep ? clipPreview(parts.nextStep, 46) : ''
      });
    }

    var shortRe = /^持球唤醒（命令完成）：(退出码\s*-?\d+(?:（超时）)?)(?:\n([\s\S]*))?$/;
    var mShort = shortRe.exec(cleanMd);
    if (!mShort) return null;
    var stShort = parseWakeStatus(mShort[1]);
    var rawTail = str(mShort[2]).replace(/^\n+|\n+$/g, '');
    if (!rawTail.trim()) rawTail = '';
    var shortLines = rawTail ? rawTail.split('\n').length : 0;
    return Object.assign({}, it, {
      kind: 'ynNotice',
      ynWhisper: !rawTail && !it.recovery && !it.hold && !(Array.isArray(it.routingWarnings) && it.routingWarnings.length),
      ynSummary: '命令已完成 · ' + stShort.badge,
      ynTone: stShort.tone,
      ynHasDot: true,
      ynDotTone: stShort.tone,
      ynIcon: 'terminal',
      ynSourceLabel: meta.label,
      ynHeadline: '持球唤醒 · 命令完成',
      ynBadge: stShort.badge,
      ynBadgeTone: stShort.tone,
      ynKv: [],
      ynFallbackHtml: '',
      ynTailText: rawTail,
      ynTailKey: 'yn-tail-' + it.mid,
      ynTailOpen: false,
      ynTailTitle: '输出尾部',
      ynTailMeta: shortLines ? shortLines + ' 行' : '',
      ynNextStep: '',
      ynPlanKey: '',
      ynPlanTitle: '',
      ynNextPreview: ''
    });
  }

  function buildHoldWakeTimer(it, meta, cleanMd) {
    var timerRe = /^持球唤醒：你之前因为「([\s\S]*?)」持球。先重新评估当前是否还需要等——若条件已满足，继续：([\s\S]*?)；若仍未满足，可再持一次或升级（禁止无限持球）。?$/;
    var m = timerRe.exec(cleanMd);
    if (!m) return null;
    var reason = m[1].trim();
    var nextStep = m[2].trim();
    return Object.assign({}, it, {
      kind: 'ynNotice',
      ynWhisper: false,
      ynTone: '',
      ynHasDot: false,
      ynDotTone: '',
      ynIcon: 'clock',
      ynSourceLabel: meta.label,
      ynHeadline: '持球唤醒 · 定时重评',
      ynBadge: '已到点唤醒',
      ynBadgeTone: '',
      ynKv: [{ k: '事项', v: reason }],
      ynFallbackHtml: '',
      ynTailText: '',
      ynTailKey: '',
      ynTailOpen: false,
      ynTailTitle: '',
      ynTailMeta: '',
      ynNextStep: nextStep,
      ynPlanKey: 'yn-plan-' + it.mid,
      ynPlanTitle: '条件满足后计划',
      ynNextPreview: nextStep ? clipPreview(nextStep, 46) : ''
    });
  }

  function transformNotice(it) {
    var rawMd = str(it.md).trim();
    if (!rawMd) return it;
    var meta = resolveMeta(it);
    var cleanMd = stripScheduleTag(rawMd);

    var waiting = buildHoldWaiting(it, meta, cleanMd);
    if (waiting) return waiting;

    var wakeCmd = buildHoldWakeCommand(it, meta, cleanMd);
    if (wakeCmd) return wakeCmd;

    var wakeTimer = buildHoldWakeTimer(it, meta, cleanMd);
    if (wakeTimer) return wakeTimer;

    var hasCodeOrBlocks = /```|\n\s*(?:[-*]|\d+\.|#{1,6}|\|)\s/.test(cleanMd);
    var lines = cleanMd.split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
    var hasInlineMarkup = /<(?!\/?(?:p|div)(?:\s|>))\/?[a-z][^>]*>/i.test(str(it.html));
    var canWhisper = !meta.tone && !hasInlineMarkup && !it.hold && !it.recovery && !(Array.isArray(it.routingWarnings) && it.routingWarnings.length) && !hasCodeOrBlocks && lines.length === 1 && cleanMd.length <= 140;

    if (canWhisper) {
      var summary = stripLeadEmoji(lines[0]).replace(/；/g, ' · ');
      return Object.assign({}, it, {
        kind: 'ynNotice',
        ynWhisper: true,
        ynTone: '',
        ynHasDot: false,
        ynDotTone: '',
        ynIcon: meta.icon,
        ynSourceLabel: meta.label,
        ynSummary: summary
      });
    }

    return Object.assign({}, it, {
      kind: 'ynNotice',
      ynWhisper: false,
      ynTone: it.hold ? 'warn' : meta.tone,
      ynHasDot: Boolean(it.hold) || !!meta.tone,
      ynDotTone: it.hold ? 'warn' : meta.tone,
      ynIcon: meta.icon,
      ynSourceLabel: meta.label,
      ynHeadline: meta.label,
      ynBadge: it.hold ? '进行中' : '',
      ynBadgeTone: it.hold ? 'warn' : '',
      ynKv: [],
      ynFallbackHtml: str(it.html),
      ynTailText: '',
      ynTailKey: '',
      ynTailOpen: false,
      ynTailTitle: '',
      ynTailMeta: '',
      ynNextStep: '',
      ynPlanKey: '',
      ynPlanTitle: '',
      ynNextPreview: ''
    });
  }

  VM.ynChatStream = function () {
    var base = VM.chatStream ? VM.chatStream() : { items: [] };
    if (!base || !Array.isArray(base.items)) return { items: [] };
    var changed = false;
    var mapped = base.items.map(function (it) {
      var next = ynMemoryReceiptNode(it);
      if (isHostNoticeCandidate(next)) next = transformNotice(next);
      if (next !== it) changed = true;
      return next;
    });
    return changed ? Object.assign({}, base, { items: mapped }) : base;
  };
})();

/* draw: 07-project-materials.js */
/* Read the host's project receipts and library snapshots. No requests, subscriptions or stored state. */
(function () {
  const labels = {
    missing: ['未收录', '尚未收录项目资料', '收录资料', ''],
    building: ['收录中', '正在收录项目资料', '', 'info'],
    stale: ['可更新', '项目资料有更新', '更新资料', ''],
    failed: ['收录失败', '项目资料收录失败', '重试', 'danger'],
    ready: ['已收录', '项目资料已收录', '', ''],
  };
  const list = function (v) { return Array.isArray(v) ? v : []; };
  const count = function (v) { return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null; };
  const text = function (v) { return typeof v === 'string' ? v : ''; };
  function time(value) {
    const d = new Date(value);
    if (!value || isNaN(d.getTime())) return '';
    const now = new Date(), pad = function (n) { return String(n).padStart(2, '0'); };
    const same = d.toDateString() === now.toDateString();
    return (same ? '今天' : (d.getFullYear() === now.getFullYear() ? '' : d.getFullYear() + '年') + (d.getMonth() + 1) + '月' + d.getDate() + '日') + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function failure(message) {
    if (/project_collection_owner_(mismatch|unbound)/.test(message)) return '当前账号不能收录这个项目的资料，请核对资料库所属账号。';
    if (/project_collection_archived/.test(message)) return '这个项目的资料库已归档，请先在记忆页处理归档状态。';
    if (/secret\(s\).*purged/i.test(message)) return '发现疑似密钥，已停止收录并清空这个项目已收录的内容。处理敏感内容后再重试。';
    return message ? '收录没有完成。请检查项目目录是否可读，再重试。' : '';
  }
  // Pure SHA-256 projects the existing bootstrap collection ID. It grants no access;
  // the collection must also be present in the host's authorized catalog.
  const primes = [], initial = [], constants = [];
  for (let n = 2; constants.length < 64; n++) {
    if (primes.some(function (p) { return p * p <= n && n % p === 0; })) continue;
    primes.push(n);
    if (initial.length < 8) initial.push((Math.sqrt(n) * 4294967296) | 0);
    constants.push((Math.cbrt(n) * 4294967296) | 0);
  }
  function digest(value) {
    const bytes = new TextEncoder().encode(value), length = Math.ceil((bytes.length + 9) / 64) * 64;
    const buffer = new Uint8Array(length); buffer.set(bytes); buffer[bytes.length] = 128;
    const view = new DataView(buffer.buffer); view.setUint32(length - 4, bytes.length * 8);
    const result = initial.slice(), words = new Int32Array(64);
    const rotate = function (x, n) { return x >>> n | x << 32 - n; };
    for (let offset = 0; offset < length; offset += 64) {
      for (let i = 0; i < 64; i++) {
        if (i < 16) words[i] = view.getInt32(offset + i * 4);
        else {
          const x = words[i - 15], y = words[i - 2];
          words[i] = words[i - 16] + (rotate(x, 7) ^ rotate(x, 18) ^ x >>> 3) + words[i - 7] + (rotate(y, 17) ^ rotate(y, 19) ^ y >>> 10);
        }
      }
      let a = result[0], b = result[1], c = result[2], d = result[3], e = result[4], f = result[5], g = result[6], h = result[7];
      for (let i = 0; i < 64; i++) {
        const t = h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + (e & f ^ ~e & g) + constants[i] + words[i];
        const u = (rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + (a & b ^ a & c ^ b & c);
        h = g; g = f; f = e; e = d + t | 0; d = c; c = b; b = a; a = t + u | 0;
      }
      [a, b, c, d, e, f, g, h].forEach(function (v, i) { result[i] = result[i] + v | 0; });
    }
    return result.map(function (n) { return (n >>> 0).toString(16).padStart(8, '0'); }).join('');
  }
  function collectionId(path) {
    let name = (path.split(/[\\/]/).filter(Boolean).pop() || '').toLowerCase().replace(/[^a-z0-9-]/g, '-');
    if (!/^[a-z]/.test(name)) name = 'p' + name;
    return 'project:' + name + '-' + digest(path).slice(0, 8);
  }
  function project(base) {
    const path = text(base.proj && base.proj.path);
    if (!path || path === 'default') return null;
    const source = typeof projectData === 'function' ? projectData('workbench') : null;
    const reading = source && source.projectPicker && source.projectPicker.setup[path];
    const index = reading && !reading.load && reading.index;
    const load = !reading || reading.load === 'loading' ? 'loading' : !index || reading.load ? 'error' : '';
    const state = index && labels[index.status] ? index.status : '';
    const id = index ? collectionId(text(index.project_path) || path) : '';
    const memory = index && state !== 'missing' && state !== 'building' && typeof projectData === 'function' ? projectData('memory') : null;
    const catalog = memory && memory.explore && memory.explore.reads && memory.explore.reads.catalog;
    const collection = list(catalog && catalog.data && catalog.data.collections).find(function (c) { return c.id === id; });
    const value = collection ? count(collection.docCount) : index ? count(index.docs_indexed) : null, label = labels[state];
    const empty = state === 'ready' && value === 0;
    const snoozed = !!index && Date.parse(index.snoozed_until) > Date.now();
    const error = state === 'failed' ? text(index.error_message) : '';
    const blocked = /project_collection_owner_(mismatch|unbound)|project_collection_archived/.test(error);
    const lastScan = time(collection && collection.lastDocumentUpdatedAt || index && index.last_scan_at);
    const statusText = empty ? '未发现可收录的文档' : state === 'ready' ? '已收录' + (value != null ? ' ' + value + ' 份' : '') : label ? label[1] : '资料状态暂时无法确认';
    return {
      path: path, name: text(base.proj && base.proj.name) || path.split(/[\\/]/).filter(Boolean).pop(),
      load: load, state: state, count: value,
      badge: load === 'loading' ? '正在读取' : load ? '读取失败' : empty ? '无文档' : state === 'ready' && value != null ? value + ' 份' : label ? label[0] : '状态未知',
      statusText: statusText + (lastScan && ['ready', 'stale'].indexOf(state) >= 0 ? ' · 最近收录 ' + lastScan : ''),
      tone: load === 'error' ? 'danger' : label ? label[3] : '',
      canBuild: !load && !snoozed && !blocked && ['missing', 'stale', 'failed'].indexOf(state) >= 0,
      buildLabel: label ? label[2] : '', busy: state === 'building', empty: empty,
      snoozeNotice: snoozed ? '此前已暂缓收录，' + time(index.snoozed_until) + ' 后可重新开始。' : '',
      lastScan: lastScan, canRefresh: load === 'error', canBrowse: value > 0,
      error: error, errorText: failure(error),
      description: state === 'missing' ? '将项目文档加入「记忆」，供猫按需检索和引用。不收录也能正常聊天。' : empty ? '项目中还没有可检索的文档。添加项目说明后，可更新资料。' : state === 'ready' ? '文档保存在「记忆」的资料库中，猫需要时可检索原文；收录不等于已经读过。' : state === 'stale' ? '项目有新的提交，「记忆」中收录的资料可能是旧内容。' : '',
      collection: id,
    };
  }
  VM.ynProjectIndex = function () {
    const p = project(VM.chatComposer());
    if (!p) return { noProject: true, canUpdate: false };
    const memory = typeof projectData === 'function' ? projectData('memory') : null;
    const catalog = memory && memory.explore && memory.explore.reads && memory.explore.reads.catalog;
    const collection = list(catalog && catalog.data && catalog.data.collections).find(function (c) { return c.id === p.collection; });
    const feedback = typeof ynTools === 'object' ? ynTools.indexState(p.path) : { pending: false, notice: '', error: '' };
    p.collectionFound = !!collection;
    p.busy = p.busy || !!collection && collection.status === 'indexing';
    p.updating = feedback.pending;
    p.working = p.busy || p.updating;
    p.canBuild = p.canBuild && !p.busy;
    // These are the native library's rebuildable states. Indexing and archived
    // collections retain their native in-progress / restore paths.
    p.canRebuild = !p.load && p.state === 'ready' && !!collection && ['registered', 'active', 'stale', 'blocked'].indexOf(collection.status) >= 0 && collection.readStatus === 'ready';
    p.canUpdate = !p.updating && !p.busy && (p.canBuild || p.canRebuild);
    p.updateNotice = feedback.notice;
    p.updateError = feedback.error;
    p.updateDisabledReason = p.canUpdate || p.updating || p.busy ? '' : p.load ? '项目资料状态尚未读到，请重新读取。' : catalog && catalog.loading ? '正在读取资料库状态，请稍候。' : catalog && catalog.error ? '资料库状态读取失败，请在项目资料页重新读取。' : p.snoozeNotice || p.errorText || (collection && collection.status === 'archived' ? '资料库已归档，请先在记忆中恢复。' : '暂时不能更新此资料库，请在记忆中检查收录状态。');
    p.updateLabel = p.busy || p.updating ? '正在更新索引…' : p.canBuild ? p.buildLabel : '更新资料';
    p.shortLabel = p.busy || p.updating ? '正在更新项目索引' : '更新当前项目索引';
    p.updateTip = p.name + ' · ' + (p.working ? '索引更新中' : p.canUpdate ? '更新此项目的资料索引' : p.updateDisabledReason);
    return p;
  };
  VM.ynChatHeader = function () {
    return Object.assign({}, VM.chatHeader(), { projectIndex: VM.ynProjectIndex() });
  };
  VM.ynMaterials = function () {
    // Native source actions navigate inside the current workbench tab. Hand that
    // detail layer to the native Memory view instead of drawing our root again.
    if (typeof navArg === 'function' && (navArg('detail') || navArg('sourceDocument'))) return { sourceOpen: true, nativeMemory: VM.cafeMemory() };
    const p = VM.ynProjectIndex();
    if (p.noProject) return { noProject: true, search: { items: [] } };
    const out = Object.assign({}, p, { canSearch: !p.load && !p.busy, search: { items: [] } });
    if (p.load) return out;
    const memory = typeof projectData === 'function' ? projectData('memory') : null;
    const raw = memory && memory.explore;
    const catalog = raw && raw.reads && raw.reads.catalog;
    const collections = list(catalog && catalog.data && catalog.data.collections);
    out.query = text(CS.m.q);
    out.searchType = CS.m.type;
    const query = text(CS.m.searched), reading = raw && raw.search;
    const key = JSON.stringify([query, CS.m.type, CS.m.depth, CS.m.limit]);
    const valid = !!reading && reading.key === key;
    const data = valid && reading.data;
    const groups = list(data && data.groups);
    const rows = groups.flatMap(function (g) { return list(g.results); }).filter(function (r) { return r.destination && r.destination.kind === 'document'; });
    out.search = {
      queried: !!query, query: query, scope: '搜索全部资料库',
      load: !query ? '' : !valid ? 'loading' : reading.load || (data && data.readStatus === 'unavailable' ? 'error' : ''),
      partial: !!data && (data.readStatus !== 'ready' || groups.some(function (g) { return g.status !== 'ready'; })),
      hasMore: groups.some(function (g) { return !!g.hasMore; }) || rows.length > 3,
      items: rows.map(function (r) {
        const d = r.destination, own = d.collection === p.collection;
        const c = collections.find(function (c) { return c.id === d.collection; });
        const act = d.kind === 'document' ? 'recallSource' : d.kind === 'message' ? 'msgJump' : 'memOpen';
        const args = d.kind === 'document' ? { anchor: d.anchor, collection: d.collection } : d.kind === 'message' ? { t: d.threadId, mid: d.messageId } : { family: 'taste', id: d.id, revision: d.revision };
        return { key: r.id, title: text(r.title), snippet: text(r.snippet), collection: d.collection, anchor: d.anchor, inProject: own, source: d.kind === 'message' ? '对话记录' : d.kind !== 'document' ? '品味记忆' : own ? '当前项目' : c ? c.name : '其他资料库', act: act, args: args };
      }).sort(function (a, b) { return Number(b.inProject) - Number(a.inProject); }),
    };
    out.search.hasItems = out.search.items.length > 0;
    out.search.empty = !!query && !out.search.load && !out.search.hasItems;
    out.search.ownCount = out.search.items.filter(function (r) { return r.inProject; }).length;
    out.search.totalCount = out.search.items.length;
    out.search.items = out.search.items.slice(0, 3);
    out.search.summary = query && !out.search.load ? '「' + query + '」 · 当前项目 ' + out.search.ownCount + ' 条 · 本次返回 ' + out.search.totalCount + ' 条' + (out.search.hasMore ? '，此处仅预览 ' + out.search.items.length + ' 条' : '') : '';
    return out;
  };
})();

/* draw: 08-sidebar-history.js */
/* Sidebar history is a list operation. Hosts without pagination expose no control. */
(function () {
  VM.ynNavShell = function () {
    return Object.assign({}, VM.cafeNavShell(), {
      hasEarlier: typeof VM.cafeNavEarlier === 'function' && !!VM.cafeNavEarlier(),
    });
  };
})();

/* draw: 09-memory-receipts.js */
/* Read-only labels for the Host's fixed per-write snapshots. No memory or message is changed. */
var ynMemoryReceiptNode = (function () {
  function preview(text) {
    var line = String(text || '').replace(/\s+/g, ' ').trim();
    return line.length > 120 ? line.slice(0, 120) + '…' : line;
  }

  function diffLines(diff, sign) {
    if (!diff) return '';
    return diff.hunks.map(function (hunk) {
      return hunk[1].filter(function (line) { return line[0] === sign; })
        .map(function (line) { return line[1]; }).join(' ');
    }).join(' ').trim();
  }

  function decorate(row) {
    var write = row.write;
    if (row.target !== 'matter' || !write || row.unreadable || row.redacted || row.error ||
      ['applied', 'saved', 'updated', 'written', 'completed', 'joined', 'deduped'].indexOf(row.state) < 0) return row;
    var sources = row.sources || [], count = sources.length, label;
    switch (write.op) {
      case 'create': label = '已创建事情'; break;
      case 'append': label = count ? '已追加 ' + count + ' 条进展' : write.description ? '概览已更新' : '已关联已有来源'; break;
      case 'edit': label = write.title ? write.description ? '标题与概览已更新' : '标题已更新' : write.description ? '概览已更新' : '事情信息已更新'; break;
      case 'correct': label = '条目已更正'; break;
      case 'retire_entry': label = '条目已停用'; break;
      case 'retire': label = '事情已归档'; break;
      case 'forget': label = '事情已遗忘'; break;
      default: return row;
    }
    var snippets = [];
    if (write.title) {
      var before = diffLines(write.title, '-'), after = diffLines(write.title, '+');
      snippets.push(before ? before + ' → ' + (after || '（空标题）') : after);
    }
    if (write.description) {
      snippets.push(diffLines(write.description, '+') || '已移除原有概览内容');
    }
    if (sources.length) {
      var source = sources[0];
      snippets.push(source.summary || (!source.changed && source.quote) || '本次来源可在详情中查看');
    }
    return Object.assign({}, row, {
      ynReceiptTitle: label + ' · v' + write.revision,
      ynReceiptSummary: preview(snippets.filter(Boolean).join(' · '))
    });
  }

  return function (node) {
    if (!Array.isArray(node.embeds)) return node;
    var changed = false;
    var embeds = node.embeds.map(function (entry) {
      var block = entry.rich;
      if (!block || !block.group || !Array.isArray(block.group.rows)) return entry;
      var rowChanged = false;
      var rows = block.group.rows.map(function (row) {
        var result = decorate(row);
        if (result !== row) rowChanged = true;
        return result;
      });
      if (!rowChanged) return entry;
      changed = true;
      return Object.assign({}, entry, {
        rich: Object.assign({}, block, { group: Object.assign({}, block.group, { rows: rows }) })
      });
    });
    return changed ? copyMessageProjection(node, { embeds: embeds }) : node;
  };
})();


bundledTools = VM.ynTools;
})();
