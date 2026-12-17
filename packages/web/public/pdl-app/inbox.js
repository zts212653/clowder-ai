/* Real owner inbox; the floating shell and row declarations are unchanged. */
'use strict';
const MODAL_INIT = {};
const MODALS = {};
let inboxPendingByThread = Object.create(null);
function inboxDecisionCardRef(r) {
  const nav = r.approval?.navigation;
  return (
    r.originalApprovalCard?.cardRef ||
    r.runtimeInteraction?.cardRef ||
    r.choiceRequest?.cardRef ||
    (nav?.state === 'anchored' ? nav.approvalCardRef || nav.originRef : null)
  );
}
function inboxDecisionThreadId(r) {
  if (!r || r.userMention) return '';
  if (r.approval?.resolution && r.approval.resolution !== 'open') return '';
  const nav = r.approval?.navigation;
  return inboxDecisionCardRef(r)?.threadId || (nav?.state === 'legacy_unanchored' ? nav.legacyThreadId || '' : '');
}
function inboxPendingItems(threadId) {
  if (projectionNeeded) projectionNeeded.add('inbox');
  return inboxPendingByThread[threadId] || [];
}
function inboxPendingCount(threadId) {
  return inboxPendingItems(threadId).length;
}
function inboxApprovalType(feature) {
  if (feature === 'F128') return 'thread';
  return ['F221', 'F231', 'F260', 'F276', 'F321'].includes(feature) ? 'memory' : 'proposal';
}
function bindInbox() {
  inboxPendingByThread = Object.create(null);
  CS.ib = {
    view: 'main',
    time: 'week',
    ignTime: 'week',
    open: null,
    page: 1,
    apTab: 'pending',
    apType: 'all',
    apRes: 'all',
    apPick: {},
  };
  let read = null,
    handled = null,
    allDecisions = [],
    settled = [],
    historyCursor = null,
    historyUnavailable = false,
    confirmations = [],
    confirmationsCurrent = false,
    conciergeThread = null,
    lastHandling = null,
    confirmed = false,
    started = false,
    waitingForSidebar = false,
    sequence = 0,
    owner;
  function confirmationTitle(c) {
    return c.action.title || c.action.summary || c.action.originalText || tc('inbox.approvals');
  }
  function rebuildPendingItems() {
    const next = Object.create(null);
    allDecisions.forEach(function (r) {
      const tid = inboxDecisionThreadId(r);
      if (!tid) return;
      (next[tid] ??= []).push({
        ref: inboxDecisionCardRef(r),
        review: r.approval?.sourceFeatureId === 'F231',
        decisionRef: r.decisionRef,
        title: r.originalApprovalCard?.block?.title,
        summary: r.summary || r.runtimeInteraction?.title,
        createdAt: r.approval?.createdAt || r.runtimeInteraction?.createdAt || 0,
        expiresAt: r.approval?.expiresAt,
      });
    });
    if (conciergeThread) {
      confirmations.forEach(function (c) {
        if (c.status !== 'rendered') return;
        (next[conciergeThread] ??= []).push({
          ref: { threadId: conciergeThread, messageId: c.messageId },
          decisionRef: c.id,
          triage: isPendingPlan(c),
          summary: confirmationTitle(c),
          createdAt: c.createdAt,
        });
      });
    }
    Object.values(next).forEach((items) => items.sort((a, b) => b.createdAt - a.createdAt));
    const changed = !chatDataEqual(inboxPendingByThread, next);
    inboxPendingByThread = next;
    return changed;
  }
  async function loadAllDecisionItems(ticket, currentPage, currentOffset, opt) {
    const period = CS.ib.time === 'earlier' ? 'week' : CS.ib.time;
    const items = [];
    const seen = new Set();
    for (let offset = 0; offset < 1000; offset += 20) {
      let pageData = null;
      if (currentPage && CS.ib.time !== 'earlier' && offset === currentOffset) {
        pageData = currentPage;
      } else {
        try {
          pageData = await api.get(
            '/api/concierge/work/decisions',
            { view: 'unified', includeUserMentions: 'true', mentionPeriod: period, limit: 20, offset: offset },
            opt,
          );
        } catch {
          return null;
        }
        if (ticket !== sequence) return null;
        if (pageData?.identity?.ownerUserId !== currentPage.identity.ownerUserId) return null;
      }
      if (!pageData || !Array.isArray(pageData.items)) return null;
      pageData.items.forEach(function (item) {
        if (item.decisionRef && seen.has(item.decisionRef)) return;
        if (item.decisionRef) seen.add(item.decisionRef);
        items.push(item);
      });
      if (!pageData.page?.hasMore || !pageData.items.length) return items;
    }
    return items;
  }
  function requireCurrent() {
    if (!confirmed) throw new Error(tc('inboxRefresh.retained'));
  }
  async function loadHistory(cursor) {
    const ticket = sequence;
    const params = cursor ? { limit: 30, cursor: cursor } : { limit: 30 };
    const page = await api.get('/api/approval-hub/settled/page', params, { afterCurrentGet: true }).catch(function () {
      return null;
    });
    if (ticket !== sequence || (cursor && cursor !== historyCursor)) return;
    const user = read.identity.ownerUserId;
    historyUnavailable =
      page?.identity?.ownerUserId !== user ||
      page.coverage?.state !== 'complete' ||
      page.items.some(function (item) {
        return item.ownerUserId !== user;
      });
    if (!historyUnavailable) {
      settled = cursor ? settled.concat(page.items) : page.items;
      historyCursor = page.page.nextCursor;
    }
    await chatDataRender();
  }
  A.cafeIbMoreHistory = function () {
    if (confirmed && historyCursor && !historyUnavailable) return loadHistory(historyCursor);
  };
  async function load() {
    started = true;
    waitingForSidebar = false;
    const ticket = ++sequence;
    confirmed = false;
    confirmationsCurrent = false;
    chatDataRender();
    const opt = { afterCurrentGet: true },
      // The two decision pages are checked together (same owner); the rest are read on their own and a failure there
      // only leaves that item missing.
      [decisions, extra, thread, last] = await Promise.allSettled([
        Promise.all([
          api.get(
            '/api/concierge/work/decisions',
            {
              view: 'unified',
              includeUserMentions: 'true',
              mentionPeriod: CS.ib.time,
              limit: 20,
              offset: (CS.ib.page - 1) * 20,
            },
            opt,
          ),
          api.get(
            '/api/concierge/work/decisions',
            { view: 'unified', includeUserMentions: 'true', mentionPeriod: 'handled', limit: 20 },
            opt,
          ),
        ]),
        api.get('/api/concierge/confirmations', undefined, opt),
        api.get('/api/concierge/thread', undefined, opt),
        api.get('/api/concierge/work/mentions/last-handling', undefined, opt),
      ]);
    if (ticket !== sequence) return;
    const diff = { added: [], changed: [], removed: [], orderChanged: false, fields: [] },
      currentOffset = (CS.ib.page - 1) * 20,
      pages = decisions.status === 'fulfilled' ? decisions.value : null;
    if (
      pages?.[0]?.identity?.ownerUserId &&
      pages[0].identity.ownerUserId === pages[1]?.identity?.ownerUserId &&
      (owner === undefined || pages[0].identity.ownerUserId === owner)
    ) {
      const collected = await loadAllDecisionItems(ticket, pages[0], currentOffset, opt);
      if (ticket !== sequence) return;
      if (collected) {
        read = receiveProjectValue(read, pages[0], 'inbox', diff);
        handled = receiveProjectValue(handled, pages[1], 'inbox', diff);
        allDecisions = collected;
        confirmed = true;
      }
    }
    if (extra.status === 'fulfilled' && confirmed) {
      const rows = extra.value.confirmations.filter(function (c) {
        return !c.userId || c.userId === read.identity.ownerUserId;
      });
      confirmations = receiveProjectValue(confirmations, rows, 'inbox.confirmations', diff);
      confirmationsCurrent = true;
    }
    if (thread.status === 'fulfilled') conciergeThread = thread.value.threadId;
    if (last.status === 'fulfilled') lastHandling = last.value.receipt;
    if (rebuildPendingItems()) navStale();
    if (confirmed && CS.ib.view === 'approvals' && CS.ib.apTab === 'history') return loadHistory();
    await chatDataRender();
  }
  function sidebarFirst() {
    return (
      !started &&
      !S.inboxOpen &&
      heldNeeded.has('sidebar') &&
      sidebarSnapshot.load === 'loading' &&
      sidebarSnapshot.threads.length === 0
    );
  }
  function loadDemanded() {
    if (sidebarFirst()) waitingForSidebar = true;
    else return load();
  }
  onRender(function () {
    if (!waitingForSidebar) return;
    if (!heldNeeded.has('inbox')) waitingForSidebar = false;
    else if (!sidebarFirst()) settleHold(load());
  });
  api.on('session:changed', function (identity) {
    owner = identity && identity.ownerUserId;
    ++sequence;
    confirmed = false;
    settled = [];
    historyCursor = null;
    historyUnavailable = false;
    if (owner !== read?.identity.ownerUserId) {
      confirmations = [];
      conciergeThread = null;
      CS.ib.apPick = {};
    }
    chatDataRender();
    if (heldNeeded.has('inbox')) return loadDemanded();
  });
  api.on('sources:needed', function (diff) {
    if (diff.added.indexOf('inbox') < 0 || !heldNeeded.has('inbox')) return;
    const pending = loadDemanded();
    if (pending) settleHold(pending);
  });
  [
    'cat-cafe:entrusted-work-projection-invalidated',
    'cat-cafe:ignored-item-preferences-updated',
    'cat-cafe:collective-attention-invalidated',
    'cat-cafe:proposal-created',
    'cat-cafe:proposal-updated',
    'cat-cafe:runtime-interaction-updated',
    'cat-cafe:custody-offer-updated',
    'cat-cafe:user-mention-updated',
  ].forEach(function (event) {
    api.on(event, function () {
      if (heldNeeded.has('inbox')) return loadDemanded();
    });
  });
  function mentions(page) {
    return page
      ? page.items
          .filter(function (r) {
            return r.userMention;
          })
          .map(function (r) {
            return r.userMention;
          })
      : [];
  }
  function mention(id) {
    return mentions(read)
      .concat(mentions(handled))
      .find(function (r) {
        return r.messageId === id;
      });
  }
  function coordinate(m) {
    return { threadId: m.threadId, messageId: m.messageId, expectedRevision: m.expectedRevision };
  }
  function requireMention(m) {
    requireCurrent();
    const current = m && mention(m.messageId);
    if (!current || !chatDataEqual(coordinate(current), coordinate(m))) throw new Error(tc('inboxRefresh.retained'));
    return current;
  }
  async function restore(m) {
    requireMention(m);
    await api.post('/api/concierge/work/mentions/restore', {}, coordinate(m));
    await load();
  }
  async function ignore(m) {
    requireMention(m);
    const receipt = await api.post('/api/concierge/work/mentions/handle', {}, { requests: [coordinate(m)] });
    await load();
    return async function () {
      return A.cafeIbUndo({ undoId: receipt.undoId });
    };
  }
  NAV_RESET.push(function () {
    S.inboxOpen = false;
  });
  A.inboxToggle = function (d, el) {
    // A pending decision belongs to the main list even when the last Inbox visit ended on history.
    if (d?.view === 'main') {
      CS.ib.view = 'main';
      S.inboxOpen = true;
    } else S.inboxOpen = !S.inboxOpen;
    if (S.inboxOpen) {
      popAnchor('inbox', el);
      if (started && heldNeeded.has('inbox')) settleHold(load());
    }
    render(true);
  };
  BADGES.inbox = function () {
    if (projectionNeeded) projectionNeeded.add('inbox');
    if (!read || typeof read.attentionCount !== 'number') return '';
    return (
      read.attentionCount +
      confirmations.filter(function (c) {
        return c.status === 'rendered';
      }).length
    );
  };
  ['time', 'page'].forEach(function (k) {
    SET_AFTER['cs.ib.' + k] = load;
  });
  SET_AFTER['cs.ib.view'] = SET_AFTER['cs.ib.apTab'] = function () {
    if (CS.ib.view === 'approvals' && CS.ib.apTab === 'history') return load();
  };
  const selected = CHANGES.cafeSel,
    refreshed = A.refresh;
  CHANGES.cafeSel = function (e) {
    if (e.target.id === 'ib-aptype' || e.target.id === 'ib-apres') {
      CS.ib[e.target.id === 'ib-aptype' ? 'apType' : 'apRes'] = e.target.value;
      render(true);
      return;
    }
    return selected(e);
  };
  A.refresh = function (d, el) {
    return d.k === 'ib-approvals' ? load() : refreshed(d, el);
  };

  // A card can commit without a socket notification. Only the owner read can retire a pending item.
  ['cardDecide', 'entityResolve'].forEach(function (name) {
    const decide = A[name];
    A[name] = async function (d) {
      const thread = S.thread;
      const result = await decide(d);
      if (
        result !== false &&
        (name === 'entityResolve' || d.v === 'ok' || d.v === 'no') &&
        heldNeeded.has('inbox') &&
        inboxPendingItems(thread).some((item) => item.ref?.messageId === d.mid)
      ) {
        await load();
      }
      return result;
    };
  });

  ENT.ibAt = {
    get: mention,
    undo: ['remove'],
    undoText: function () {
      return tc('inbox.ignore.text');
    },
    remove: ignore,
  };
  ENT.ibIgnored = { get: mention, remove: restore };
  ENT.ibBack = { get: mention, remove: restore };
  A.cafeIbUndo = async function (d) {
    requireCurrent();
    if (!lastHandling || lastHandling.undoId !== d.undoId) return false;
    await api.post('/api/concierge/work/mentions/undo', {}, { undoId: d.undoId });
    await load();
    return true;
  };
  MODAL_INIT.ibIgnore = async function (m) {
    m.preview = null;
    m.error = '';
    render(true);
    try {
      m.preview = await api.get('/api/concierge/work/mentions/handling-preview', {
        period: CS.ib.time,
        personalView: 'visible',
      });
    } catch (error) {
      m.error = error.message;
    }
    render(true);
  };
  MODALS.ibIgnore = function (m) {
    const p = m.preview,
      ready = confirmed && p && p.coverage.state === 'complete' && p.consistency.state === 'verified';
    return {
      error: m.error,
      vm: {
        preview: p,
        ready: ready,
        count: p ? p.requests.length : 0,
        ignoredCount: p ? p.personalView.ignoredCount : 0,
      },
      submitDisabled: !ready || !p.requests.length,
      submit: async function () {
        requireCurrent();
        const ticket = sequence;
        const fresh = await api.get('/api/concierge/work/mentions/handling-preview', {
          period: p.period,
          personalView: 'visible',
        });
        if (
          !confirmed ||
          ticket !== sequence ||
          fresh.coverage.state !== 'complete' ||
          fresh.consistency.state !== 'verified' ||
          fresh.personalView.preferenceRevision !== p.personalView.preferenceRevision ||
          !chatDataEqual(fresh.requests, p.requests)
        ) {
          m.error = tc('mediaReview.conflict');
          m.preview = fresh;
          render(true);
          return false;
        }
        await chatPort.action('inboxIgnore', {
          value: JSON.stringify({
            expectedOwnerUserId: p.ownerUserId,
            expectedRevision: p.personalView.preferenceRevision,
            ignore: p.requests.map(function (r) {
              return r.preferenceCoordinate;
            }),
            restore: [],
          }),
        });
        await load();
        return true;
      },
    };
  };
  A.inboxReadback = async function (d) {
    const binding = Object.values(chatDataSnapshot.chat.proposals || {}).find(function (b) {
      return b.target.id === d.id;
    });
    if (binding) await chatAction('proposalReadback', { mid: binding.target.mid });
    else await chatAction('inboxReadback', { id: d.id });
    await load();
  };
  function recoveryFor(proposalId) {
    const chat = projectionSource(chatDataSnapshot.chat, 'chat'),
      source = projectionSource(projectData('sources'), 'project.sources'),
      binding = Object.values(chat.proposals || {}).find(function (b) {
        return b.target.id === proposalId;
      });
    return (binding && binding.recovery) || (source && source.inboxRecoveries && source.inboxRecoveries[proposalId]);
  }
  function decisionActions(row, id) {
    const approval = row.approval;
    const review = approval?.sourceFeatureId === 'F231';
    const recovery = approval && recoveryFor(approval.proposalId);
    const writable =
      confirmed && (!recovery || (!recovery.reading && (!recovery.phase || recovery.phase === 'retryable')));
    const card = chatRead('chatStream').items.find(function (m) {
      return m.mid === id;
    });
    const canDecide =
      writable &&
      (approval
        ? !review &&
          approval.resolution === 'open' &&
          approval.inlineApprovable &&
          approval.decisionMode !== 'claim-select' &&
          !(approval.sourceFeatureId === 'F260' && approval.detail.conflict)
        : !!(card?.card?.canApprove || card?.card?.canApproveSchedule));
    return {
      from: card?.from,
      review: review,
      canReview: review && writable && approval.resolution === 'open',
      canReadback: !!recovery && !!recovery.phase && recovery.phase !== 'writing' && !recovery.reading,
      canBatch: canDecide && !!(approval || row.originalApprovalCard),
      canDecide: canDecide,
    };
  }
  A.cafeIbReview = async function (d) {
    await load();
    const row =
      confirmed &&
      allDecisions.find(function (r) {
        return r.decisionRef === d.id && r.approval?.sourceFeatureId === 'F231' && r.approval.resolution === 'open';
      });
    const block = row && row.originalApprovalCard?.block;
    if (!block?.bodyMarkdown) {
      return dialog({ title: tc('proposalRecovery.readback'), text: tc('inboxRefresh.cardUnavailable') });
    }
    const request = { id: row.approval.proposalId, owner: read.identity.ownerUserId, block: JSON.stringify(block) };
    S.inboxOpen = false;
    dialog({
      title: block.title || row.summary,
      text: (block.fields || [])
        .map(function (field) {
          return field.label + ' · ' + field.value;
        })
        .join('\n'),
      doc: { text: block.bodyMarkdown },
      acts: [
        ['cancel', 'dialog'],
        [tc('common.reject'), { act: 'cafeIbVerdict', data: ' data-res="reject"' }],
        [tc('inboxRefresh.approveMemory'), { act: 'cafeIbVerdict', primary: true, data: ' data-res="accept"' }],
      ],
      reviewDecision: async function (res) {
        requireCurrent();
        const owner = read.identity.ownerUserId;
        const ok = await chatPort.action('inboxReviewDecision', { ...request, res: res });
        if (ok !== true) throw new Error(tc('inboxRefresh.unconfirmed'));
        await load();
        // A 200 is not a write: only a trusted same-owner reread may retire the pending item. A
        // failed or superseded reread leaves confirmed false and cannot reuse the previous snapshot.
        if (!confirmed || read.identity.ownerUserId !== owner) throw new Error(tc('inboxRefresh.unconfirmed'));
        if (
          allDecisions.some(function (r) {
            return r.decisionRef === d.id && r.approval && r.approval.resolution === 'open';
          })
        )
          throw new Error(tc('inboxRefresh.unconfirmed'));
        return true;
      },
    });
  };
  A.cafeIbDuty = async function () {
    if (!confirmed) await load();
    requireCurrent();
    if (!chatRead('memberCatalog').length) {
      S.inboxOpen = false;
      return dialog({
        title: tc('inboxRefresh.openDuty'),
        text: tc('importSession.noMembers'),
        ok: tc('inboxRefresh.manageMembers'),
        on: function () {
          return go('members');
        },
      });
    }
    const user = read.identity.ownerUserId;
    const result = await api.post('/api/concierge/thread', {}, {});
    const current = await api.get('/api/concierge/thread', undefined, { afterCurrentGet: true });
    requireCurrent();
    if (user !== read.identity.ownerUserId || !result.threadId || current.threadId !== result.threadId) {
      throw new Error(tc('inboxRefresh.unconfirmed'));
    }
    S.inboxOpen = false;
    if ((await A.thread({ id: result.threadId })) === false) throw new Error(tc('inboxRefresh.unconfirmed'));
  };
  function isPendingPlan(c) {
    return (
      confirmed &&
      confirmationsCurrent &&
      c.userId === read.identity.ownerUserId &&
      c.status === 'rendered' &&
      c.action.kind === 'concierge_triage_confirm' &&
      !!c.action.planId &&
      !!c.messageId &&
      !!c.triageTarget
    );
  }
  async function readPlan(id) {
    await load();
    const plan = confirmations.find(function (c) {
      return c.id === id && isPendingPlan(c);
    });
    if (!plan) throw new Error(tc('inboxRefresh.retained'));
    return plan;
  }
  A.cafeIbTriage = async function (d) {
    const plan = chatDataCopy(await readPlan(d.id));
    const { intent, summary, planId } = plan.action;
    const target = plan.triageTarget;
    const title = tc('inboxRefresh.' + intent);
    const recipients = target.targetCats || [];
    const candidates = target.candidateCats || [];
    const needsSelection = intent === 'relay' && candidates.length > 0;
    const ready =
      intent === 'relay'
        ? target.threadId && (needsSelection ? !recipients.length : recipients.length)
        : intent === 'go'
          ? target.threadId
          : ['investigate', 'propose_thread'].includes(intent) && target.query;
    const fields = [{ pre: summary }];
    const destination = [
      target.threadTitle,
      target.threadId,
      target.query,
      recipients
        .map(function (cat) {
          return '@' + cat;
        })
        .join(' '),
    ]
      .filter(Boolean)
      .join('\n');
    if (destination) fields.push({ pre: destination });
    const choice = {
      id: 'ib-recipient',
      value: '',
      radios: candidates.map(function (cat) {
        return { v: cat, title: '@' + cat };
      }),
    };
    if (needsSelection) fields.push(choice);
    const acts = [
      ['cancel', 'dialog'],
      [tc('common.reject'), { act: 'cafeIbVerdict', data: ' data-res="reject"' }],
    ];
    if (ready) acts.push([title, { act: 'cafeIbVerdict', primary: true, data: ' data-res="accept"' }]);
    S.inboxOpen = false;
    dialog({
      title,
      fields,
      acts,
      reviewDecision: async function (res) {
        const accept = res === 'accept';
        if (accept && !ready) throw new Error(tc('inboxRefresh.retained'));
        if (accept && needsSelection && !candidates.includes(choice.value))
          return { error: tc('inboxRefresh.chooseRecipient') };
        if (!chatDataEqual(plan, await readPlan(d.id))) throw new Error(tc('inboxRefresh.retained'));
        const path = '/api/concierge/triage/' + encodeURIComponent(planId) + (accept ? '/confirm' : '/cancel');
        const result = await api.post(path, {}, accept && needsSelection ? { targetCats: [choice.value] } : {});
        await load();
        const settled =
          confirmed &&
          confirmationsCurrent &&
          confirmations.some(function (c) {
            return (
              c.userId === plan.userId &&
              c.action.planId === planId &&
              c.messageId === plan.messageId &&
              c.status === (accept ? 'confirmed' : 'cancelled')
            );
          });
        const receipt = !accept
          ? result.status === 'cancelled'
          : intent === 'investigate'
            ? result.status === 'dispatched' && result.investigationJobId
            : result.status === 'completed' &&
              (intent === 'relay'
                ? result.relayReceiptId
                : intent === 'go'
                  ? result.threadId === target.threadId
                  : result.threadId);
        if (!settled || result.planId !== planId || !receipt) throw new Error(tc('inboxRefresh.unconfirmed'));
        if (accept && (intent === 'go' || intent === 'propose_thread')) {
          if ((await A.thread({ id: result.threadId })) === false) throw new Error(tc('inboxRefresh.unconfirmed'));
        }
        return true;
      },
    });
  };
  A.cafeIbVerdict = function (d) {
    const current = S.dialog;
    if (!current?.reviewDecision || (d.res !== 'accept' && d.res !== 'reject')) return;
    current.ok = true;
    current.on = function () {
      current.ok = false;
      return current.reviewDecision(d.res);
    };
    return dialogSubmit();
  };
  A.cafeIbDone = async function (d) {
    requireCurrent();
    // Several pending decisions can share a source message. Dispatch only the selected decision.
    const row = read && allDecisions.find((r) => r.decisionRef === d.id);
    if (d.kind === 'mention') {
      const current = requireMention({
        threadId: d.t,
        messageId: d.mid,
        expectedRevision: Number(d.revision),
      });
      await api.post(
        '/api/concierge/work/mentions/' + encodeURIComponent(current.threadId) + '/resolve',
        {},
        { expectedMessageId: current.messageId, expectedRevision: current.expectedRevision },
      );
    } else {
      if (!row || (d.res !== 'accept' && d.res !== 'reject')) return false;
      const mid = inboxDecisionCardRef(row)?.messageId || row.decisionRef;
      const actions = decisionActions(row, mid);
      if (d.batch ? !actions.canBatch : !actions.canDecide) return false;
      const ok = row.approval
        ? await chatAction('inboxDecide', {
            id: row.approval.proposalId,
            owner: read.identity.ownerUserId,
            res: d.res,
          })
        : await chatPort.action('cardDecide', { mid, v: d.res === 'accept' ? 'ok' : 'no' });
      if (ok === false) return false;
    }
    await load();
  };
  function pickedForBatch(row) {
    return row.ctx?.canBatch && CS.ib.apPick[row.id];
  }
  A.cafeIbBatch = async function (d) {
    requireCurrent();
    const inbox = VM.cafeInbox();
    const pending = inbox.ap?.pendingItems || inbox.main?.decide || [];
    for (const { id } of pending.filter(pickedForBatch)) {
      if ((await A.cafeIbDone({ id: id, res: d.res, batch: true })) === false) return false;
      delete CS.ib.apPick[id];
    }
    render(true);
  };
  function mentionRow(m) {
    const c = chatRead('memberCatalog').find(function (c) {
      return c.id === m.catId;
    });
    return {
      id: m.messageId,
      who: m.catId,
      from: { kind: 'agent', catId: m.catId },
      name: c ? c.name : m.catId,
      handle: c ? c.handle : '',
      text: m.content,
      threadTitle: m.threadTitle,
      time: m.timestamp,
      timestamp: typeof m.timestamp === 'number',
      slot: 'cafe.inbox.at',
      ctx: {
        id: m.messageId,
        thread: m.threadId,
        messageId: m.messageId,
        expectedRevision: m.expectedRevision,
        canWrite: confirmed,
      },
      writeDisabled: !confirmed,
      open: CS.ib.open === m.messageId,
      full: m.content,
    };
  }
  function historyRow(m, entity) {
    return Object.assign({}, mentionRow(m), { ignored: entity === 'ibIgnored', handled: entity === 'ibBack' });
  }
  VM.cafeInbox = function () {
    if (projectionNeeded) projectionNeeded.add('inbox');
    const ignored = mentions(handled).filter(function (m) {
        return m.handledReason === 'ignored';
      }),
      pending = read
        ? allDecisions
            .filter(function (r) {
              return !r.userMention;
            })
            .map(function (r) {
              const ref = inboxDecisionCardRef(r),
                mid = ref ? ref.messageId : r.decisionRef,
                actions = decisionActions(r, mid);
              return {
                id: r.decisionRef,
                kind: r.runtimeInteraction ? 'ask' : 'proposal',
                type: r.approval ? inboxApprovalType(r.approval.sourceFeatureId) : r.runtimeInteraction ? 'ask' : '',
                title: r.summary,
                from: r.runtimeInteraction
                  ? { kind: 'agent', catId: r.runtimeInteraction.requesterCatId }
                  : r.approval
                    ? { kind: 'agent', catId: r.approval.requesterCatId }
                    : actions.from,
                time: r.runtimeInteraction
                  ? r.runtimeInteraction.createdAt
                  : r.approval
                    ? r.approval.createdAt
                    : undefined,
                timestamp: !!(r.runtimeInteraction || r.approval),
                why: r.summary,
                after: r.after,
                slot: 'cafe.inbox.decide',
                ctx: {
                  id: mid,
                  thread: ref && ref.threadId,
                  noLoc: !ref,
                  proposalId: r.approval && r.approval.proposalId,
                  decisionRef: r.decisionRef,
                  canReview: actions.canReview,
                  canReadback: actions.canReadback,
                  canBatch: actions.canBatch,
                  canDecide: actions.canDecide,
                  rejectRes: 'reject',
                  acceptRes: 'accept',
                  kView: 'view',
                  vAp: 'approvals',
                },
                act: actions.review ? 'cafeIbReview' : ref ? 'msgJump' : '',
                args: actions.review
                  ? {
                      id: r.decisionRef,
                      t: ref?.threadId,
                      mid: ref?.messageId,
                      block: r.originalApprovalCard?.block?.id,
                    }
                  : ref
                    ? { t: ref.threadId, mid: ref.messageId }
                    : {},
              };
            })
        : [],
      confirmation = function (c) {
        const triage = isPendingPlan(c);
        const thread =
          c.action.intent === 'propose_thread' ||
          ['propose_thread', 'concierge_propose_thread'].includes(c.action.kind);
        return {
          id: c.id,
          title: confirmationTitle(c),
          from: c.from,
          timestamp: true,
          time: c.status === 'rendered' ? c.createdAt : c.updatedAt,
          type: thread ? 'thread' : ['write', 'command'].includes(c.action.kind) ? c.action.kind : 'proposal',
          result: c.status === 'confirmed' ? 'accept' : 'reject',
          ctx: {
            triage: triage,
            decisionRef: c.id,
            id: c.messageId,
            thread: conciergeThread,
            noLoc: !conciergeThread || !c.messageId,
            kView: 'view',
            vAp: 'approvals',
          },
          act: triage ? 'cafeIbTriage' : conciergeThread && c.messageId ? 'msgJump' : '',
          args: triage ? { id: c.id } : { t: conciergeThread, mid: c.messageId },
        };
      },
      confirmRows = confirmations
        .filter(function (c) {
          return c.status === 'rendered';
        })
        .map(confirmation),
      picked = pending.filter(pickedForBatch);
    if (CS.ib.view === 'ignored') {
      const now = handled ? handled.observedAt : api.now(),
        today = new Date(now).setHours(0, 0, 0, 0);
      return {
        sub: true,
        displayOnly: !confirmed,
        ignored: {
          time: CS.ib.ignTime,
          items: ignored
            .filter(function (m) {
              return CS.ib.ignTime === 'today'
                ? m.timestamp >= today
                : CS.ib.ignTime === 'week'
                  ? m.timestamp >= now - 7 * 86400000
                  : m.timestamp < now - 7 * 86400000;
            })
            .map(function (m) {
              return historyRow(m, 'ibIgnored');
            }),
        },
      };
    }
    if (CS.ib.view === 'handled')
      return {
        sub: true,
        displayOnly: !confirmed,
        handled: {
          count: mentions(handled).length,
          items: mentions(handled)
            .filter(function (m) {
              return m.handledReason !== 'ignored';
            })
            .map(function (m) {
              return historyRow(m, 'ibBack');
            }),
        },
      };
    if (CS.ib.view === 'approvals') {
      const history = CS.ib.apTab === 'history';
      const rows = history
        ? settled.map(function (item) {
            const ref = item.navigation.state === 'anchored' && item.navigation.approvalCardRef;
            return {
              id: item.sourceFeatureId + ':' + item.proposalId,
              title: item.summary,
              from: { kind: 'agent', catId: item.requesterCatId },
              timestamp: true,
              time: item.decidedAt,
              type: inboxApprovalType(item.sourceFeatureId),
              result:
                item.resolution === 'accepted'
                  ? 'accept'
                  : item.resolution === 'rejected'
                    ? 'reject'
                    : tc('wsCommunity.closed'),
              act: ref ? 'msgJump' : '',
              args: ref ? { t: ref.threadId, mid: ref.messageId } : {},
            };
          })
        : [];
      if (history)
        confirmations.forEach(function (c) {
          if (c.status === 'rendered') return;
          rows.push(confirmation(c));
        });
      return {
        sub: true,
        displayOnly: !confirmed || (history && historyUnavailable),
        ap: {
          tab: CS.ib.apTab,
          pendingCount: pending.length + confirmRows.length,
          pickedCount: picked.length,
          pending: CS.ib.apTab === 'pending',
          history: history,
          moreHistory: history && confirmed && !historyUnavailable && !!historyCursor,
          type: CS.ib.apType,
          res: CS.ib.apRes,
          pendingItems: CS.ib.apTab === 'pending' ? pending.concat(confirmRows) : [],
          nonePicked: !confirmed || !picked.length,
          histItems: rows
            .filter(function (row) {
              return (
                (CS.ib.apType === 'all' || CS.ib.apType === row.type) &&
                (CS.ib.apRes === 'all' || CS.ib.apRes === row.result)
              );
            })
            .sort(function (a, b) {
              return b.time - a.time;
            }),
        },
      };
    }
    return {
      displayOnly: !confirmed,
      ignoredCount: ignored.length,
      undoReceipt: confirmed && lastHandling && lastHandling.remaining > 0 ? lastHandling : null,
      main: {
        me: chatRead('me').handle,
        time: CS.ib.time,
        partial: !!read && read.status !== 'available',
        decide: pending.concat(confirmRows),
        review: [],
        at: mentions(read).map(mentionRow),
        other: [],
      },
    };
  };
}
