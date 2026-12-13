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
    confirmations = [],
    conciergeThread = null,
    lastHandling = null,
    confirmed = false,
    started = false,
    waitingForSidebar = false,
    sequence = 0,
    owner;
  function confirmationTitle(c) {
    return c.action.title || c.action.summary || c.action.originalText;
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
  async function load() {
    started = true;
    waitingForSidebar = false;
    const ticket = ++sequence;
    confirmed = false;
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
    if (extra.status === 'fulfilled')
      confirmations = receiveProjectValue(confirmations, extra.value.confirmations, 'inbox.confirmations', diff);
    if (thread.status === 'fulfilled') conciergeThread = thread.value.threadId;
    if (last.status === 'fulfilled') lastHandling = last.value.receipt;
    if (rebuildPendingItems()) navStale();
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
    return read && typeof read.attentionCount === 'number' ? read.attentionCount : '';
  };
  ['time', 'page'].forEach(function (k) {
    SET_AFTER['cs.ib.' + k] = load;
  });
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
  A.cafeIbReview = async function (d) {
    await load();
    const row = confirmed && allDecisions.find(function (r) {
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
      text: (block.fields || []).map(function (field) { return field.label + ' · ' + field.value; }).join('\n'),
      doc: { text: block.bodyMarkdown },
      acts: [
        ['cancel', 'dialog'],
        [tc('common.reject'), { act: 'cafeIbVerdict', data: ' data-res="reject"' }],
        [tc('inboxRefresh.approveMemory'), { act: 'cafeIbVerdict', primary: true, data: ' data-res="accept"' }],
      ],
      reviewDecision: async function (res) {
        requireCurrent();
        await chatPort.action('inboxReviewDecision', { ...request, res: res });
        await load();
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
    } else if (row && row.approval) {
      const ok = await chatAction('inboxDecide', {
        id: row.approval.proposalId,
        owner: read.identity.ownerUserId,
        res: d.res,
      });
      if (ok === false) return false;
    } else {
      if (!row) return false;
      const mid = inboxDecisionCardRef(row)?.messageId || row.decisionRef;
      await chatPort.action('cardDecide', { mid, v: d.res === 'accept' ? 'ok' : 'no' });
    }
    await load();
  };
  A.cafeIbBatch = async function (d) {
    requireCurrent();
    const ids = Object.keys(CS.ib.apPick).filter(function (id) {
      return CS.ib.apPick[id];
    });
    for (const id of ids) {
      if ((await A.cafeIbDone({ id: id, res: d.res })) === false) return false;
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
                review = r.approval?.sourceFeatureId === 'F231',
                recovery = r.approval && recoveryFor(r.approval.proposalId),
                writable = !recovery || (!recovery.reading && (!recovery.phase || recovery.phase === 'retryable')),
                card = chatRead('chatStream').items.find(function (m) {
                  return m.mid === mid;
                });
              return {
                id: r.decisionRef,
                kind: r.runtimeInteraction ? 'ask' : 'proposal',
                type: r.approval ? r.approval.sourceFeatureId : '',
                title: r.summary,
                from: r.runtimeInteraction
                  ? { kind: 'agent', catId: r.runtimeInteraction.requesterCatId }
                  : r.approval
                    ? { kind: 'agent', catId: r.approval.requesterCatId }
                    : card && card.from,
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
                  canReview: review && confirmed && writable && r.approval.resolution === 'open',
                  canReadback: !!recovery && !!recovery.phase && recovery.phase !== 'writing' && !recovery.reading,
                  canDecide:
                    confirmed &&
                    writable &&
                    (r.approval
                      ? r.approval.resolution === 'open' &&
                        r.approval.inlineApprovable &&
                        r.approval.decisionMode !== 'claim-select' &&
                        !(r.approval.sourceFeatureId === 'F260' && r.approval.detail.conflict)
                      : !!(card && card.card && (card.card.canApprove || card.card.canApproveSchedule))),
                  rejectRes: 'reject',
                  acceptRes: 'accept',
                  kView: 'view',
                  vAp: 'approvals',
                },
                act: review ? 'cafeIbReview' : ref ? 'msgJump' : '',
                args: review
                  ? { id: r.decisionRef, t: ref?.threadId, mid: ref?.messageId, block: r.originalApprovalCard?.block?.id }
                  : ref ? { t: ref.threadId, mid: ref.messageId } : {},
              };
            })
        : [],
      confirmation = function (c) {
        return {
          id: c.id,
          title: confirmationTitle(c),
          from: c.from,
          timestamp: c.createdAt,
          time: c.createdAt,
          type: c.action.kind,
          result: c.status === 'confirmed' ? 'accept' : 'reject',
          ctx: { thread: conciergeThread, id: c.messageId, noLoc: !conciergeThread || !c.messageId },
          act: conciergeThread && c.messageId ? 'msgJump' : '',
          args: { t: conciergeThread, mid: c.messageId },
        };
      },
      confirmRows = confirmations
        .filter(function (c) {
          return c.status === 'rendered';
        })
        .map(confirmation),
      picked = Object.keys(CS.ib.apPick).filter(function (id) {
        return CS.ib.apPick[id];
      });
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
    if (CS.ib.view === 'approvals')
      return {
        sub: true,
        displayOnly: !confirmed,
        ap: {
          tab: CS.ib.apTab,
          pendingCount: pending.length + confirmRows.length,
          pickedCount: picked.length,
          pending: CS.ib.apTab === 'pending',
          history: CS.ib.apTab === 'history',
          type: CS.ib.apType,
          res: CS.ib.apRes,
          pendingItems: CS.ib.apTab === 'pending' ? pending.concat(confirmRows) : [],
          nonePicked: !confirmed || !picked.length,
          histItems: confirmations
            .filter(function (c) {
              return (
                c.status !== 'rendered' &&
                (CS.ib.apType === 'all' || (CS.ib.apType === 'thread' && c.action.kind === 'propose_thread')) &&
                (CS.ib.apRes === 'all' || (CS.ib.apRes === 'accept' && c.status === 'confirmed'))
              );
            })
            .map(confirmation),
        },
      };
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
