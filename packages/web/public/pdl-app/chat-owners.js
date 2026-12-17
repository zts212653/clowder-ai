/* Conversation owners: raw host pushes, held by the console, projected here. */
'use strict';
function chatOwnerData() {
  return chatDataSnapshot.project && chatDataSnapshot.project.chatOwners;
}
function frustrationIssueBlock(mid) {
  const message = chatMessageIndex.get(mid);
  const blocks = message && message.extra && message.extra.rich && message.extra.rich.blocks;
  return (
    (blocks || []).find(function (block) {
      return block && block.meta && block.meta.kind === 'frustration_auto_issue';
    }) || null
  );
}
function frustrationIssuePayload(mid) {
  const block = frustrationIssueBlock(mid);
  if (!block) return null;
  const meta = block.meta || {};
  return {
    source: 'auto-diagnostic',
    issueId: meta.issueId == null ? '' : String(meta.issueId),
    threadId: String((chatDataSnapshot.chat && chatDataSnapshot.chat.threadId) || ''),
    title: String(block.title || ''),
    summary: String(block.bodyMarkdown || ''),
    hint: String(block.bodyMarkdown || ''),
    detailsMarkdown: typeof meta.detailsMarkdown === 'string' ? meta.detailsMarkdown : '',
  };
}
function chatOwnerMessageVM(x) {
  const message = chatMessageIndex.get(x.mid);
  if (!message || !message.extra) return x;
  const data = chatOwnerData(),
    extra = message.extra,
    blocks = extra.rich ? extra.rich.blocks : [],
    // which owner card this message carries is decided once, with the message's other cards (message-cards.ts)
    ownerBlock = x.ownerCard
      ? blocks.find(function (b) {
          return b.id === x.ownerCard.blockId;
        })
      : null,
    frustration = x.ownerCard && x.ownerCard.type === 'frustration' ? ownerBlock : null;
  if (frustration || (x.ownerCard && x.ownerCard.type === 'custody')) {
    const read = data && data.proposals[x.mid],
      r = read && read.value,
      kind = frustration ? 'frustration' : 'custody',
      status = r && (frustration ? r.issue.status : r.offer && r.offer.disposition),
      pending = status === (frustration ? 'draft' : 'pending'),
      coordinates = frustration
        ? { mid: x.mid }
        : r && r.offer
          ? { mid: x.mid, offerId: r.offer.offerId, sourceMessageRevision: r.sourceMessageRevision }
          : { mid: x.mid };
    const meta = (frustration && ownerBlock.meta) || {},
      contextCount = frustration ? Math.max(0, Number(meta.contextCount) || 0) : 0,
      details = frustration && typeof meta.detailsMarkdown === 'string' ? meta.detailsMarkdown : '',
      userReport = frustration && meta.signalType === 'user_report',
      first = frustration ? frustration.bodyMarkdown : '';
    const card = {
      ownerKind: kind,
      // The card owns its status icon/colour; the generic proposal card template
      // only draws them when the owner provides them.
      ownerFrustration: !!frustration,
      titleIcon: frustration ? (userReport ? 'megaphone' : 'alert') : '',
      titleTone: frustration ? (userReport ? 'info' : 'warn') : '',
      tone: !frustration
        ? ''
        : userReport
          ? 'info'
          : ownerBlock.tone === 'warning'
            ? 'warn'
            : ownerBlock.tone === 'danger'
              ? 'danger'
              : '',
      title: frustration ? frustration.title : message.content,
      offer: r && r.offer,
      first,
      // New cards show the hint directly and fold only the diagnostics. A card
      // persisted before this change has no diagnostics meta: keep its previous
      // folded rendering instead of blowing the old body open on the first screen.
      directHint: !!frustration && !!details,
      firstKey: x.mid + ':owner',
      // Diagnostics stay out of the first screen; the template folds them behind
      // a single lightweight "view context" row.
      contextCount,
      details,
      detailsKey: x.mid + ':owner:ctx',
      detailsTitle: !details
        ? ''
        : contextCount > 0
          ? tc('chatCards.frustrationContext', String(contextCount))
          : tc('chatCards.frustrationDetails'),
      decisions: pending
        ? (frustration ? ['skip', 'false-positive', 'confirm'] : ['accept', 'refuse']).map(function (v) {
            return Object.assign({}, coordinates, { v: v, id: v === 'confirm' ? 'frustration-' + x.mid : '' });
          })
        : [],
      canConfirm: !!frustration && pending,
      // Neutral label: any enabled plugin that declared the issueReport intent can take it.
      confirmLabel: !frustration
        ? ''
        : typeof pdlIntentAvailable === 'function' && pdlIntentAvailable('issueReport')
          ? tc('chatCards.frustrationFeedback')
          : tc('placement.frustrationConfirm'),
      noticeText: (pending && data.proposalErrors[x.mid]) || (read && read.error) || '',
      // A confirmed failure continues as a public report in the same card: the GitHub plugin's issue draft card
      // (review, edit, create, publish, backlink) starts from the report the host cleaned.
      publish:
        frustration && r && r.report
          ? {
              type: 'card.community_issue_preview',
              mid: x.mid,
              threadId: S.thread,
              title: r.report.title,
              block: {
                id: frustration.id,
                kind: 'card',
                meta: {
                  kind: 'community_issue_preview',
                  proposedTitle: r.report.title,
                  proposedBody: r.report.bodyMarkdown,
                },
              },
            }
          : null,
      result:
        status && !pending
          ? {
              status:
                status === 'confirmed' || status === 'accepted'
                  ? 'approved'
                  : status === 'declined'
                    ? 'rejected'
                    : 'closed',
              reason: status,
              key: x.mid + ':owner-result',
            }
          : null,
    };
    x = Object.assign({}, x, { kind: 'proposal', card: card });
  }
  const cb = x.ownerCard && x.ownerCard.type === 'cbauth' ? ownerBlock : null;
  if (cb) {
    const m = cb.meta;
    x = Object.assign({}, x, {
      kind: 'cbauth',
      card: {
        markdown: cb.bodyMarkdown,
        reason: m.reason,
        member: chatRead('memberCatalog').find(function (c) {
          return c.id === m.catId;
        }) || { id: m.catId, name: m.catId, handle: '' },
        failedAt: m.failedAt,
        fallbackOk: m.fallbackOk,
      },
    });
  }
  if (extra.messageBundle) {
    const open = !!CS.messageBundles[x.mid],
      read = data && data.bundles[x.mid];
    x = Object.assign({}, x, {
      embeds: x.embeds.concat([
        {
          bundle: {
            id: x.mid,
            open: open,
            load: open ? (read ? read.load : 'loading') : '',
            items: open && read && read.value ? read.value.items : [],
          },
        },
      ]),
    });
  }
  return x;
}
let chatOnboardingSnapshot;
function syncChatOwners() {
  const data = chatOwnerData(),
    onboarding = data && data.onboarding;
  if (!onboarding || chatDataEqual(onboarding, chatOnboardingSnapshot)) return;
  chatOnboardingSnapshot = onboarding;
  S.popOn.guide ??= false;
  const entry = onboarding.entry;
  // A dismissed first-run entry stays dismissed for this page session after the user closes it.
  // On the next launch an empty team offers the same detection entry again, so a zero-member
  // state can never be locked out of "一键检测 / 组建团队".
  if (
    !S.nativeSetup &&
    !S.popOn.guide &&
    !S.guideDismissedThisSession &&
    entry?.autoEligible &&
    ['not_started', 'pending', 'dismissed'].includes(entry?.status)
  ) {
    if (!S.nativeSetupFrom) S.nativeSetupFrom = 'auto';
    S.popOn.nativeSetup = true;
  }
}
const quickStartPresets = ['cafe', 'focus', 'ideas'];

async function syncQuickStartPreview(messages) {
  const q = S.quickStartShowcase;
  const canOpen = () =>
    S.quickStartShowcase === q && q.launched && q.threadId === S.thread && !q.autoOpenedPath && !q.userClosedPanel;
  if (
    !q?.launched ||
    !canOpen() ||
    q.checkingOutput ||
    (messages &&
      !messages.some(
        (message) =>
          message?.type === 'assistant' && !message.isStreaming && q.relay.some((cat) => cat.id === message.catId),
      ))
  )
    return;
  q.checkingOutput = true;
  try {
    const file = await chatAction('qsFileSource', { project: q.project, path: q.output });
    if (file?.worktreeId && canOpen()) {
      const opened = await A.wsFile({
        p: file.path,
        w: file.worktreeId,
        preview: true,
        renderHtml: true,
        allowOpen: canOpen,
      });
      if (opened && canOpen()) q.autoOpenedPath = file.path;
    }
  } finally {
    q.checkingOutput = false;
    if (canOpen() && Date.now() < q.previewUntil && !q.previewTimer) {
      q.previewTimer = setTimeout(() => {
        q.previewTimer = undefined;
        if (canOpen()) void syncQuickStartPreview();
      }, 4_000);
    }
  }
}

function bindQuickStartShowcase() {
  let enterKey;
  const prefix = 'quickStart.showcase.';
  const welcome = VM.chatWelcome;
  const receiptKey = 'clowder:pending-showcase';
  let receipt;
  try {
    receipt = JSON.parse(sessionStorage.getItem(receiptKey));
  } catch {
    // Tab storage is optional. A fresh team still works without it.
  }
  const remember = function (q) {
    receipt = null;
    try {
      if (!q) return sessionStorage.removeItem(receiptKey);
      const owner = chatPort.themeReadScope?.snapshot().ownerUserId;
      if (!owner) return;
      const cats = q.cats.map(({ id, model, effort, speed }) => ({ id, model, effort, speed }));
      sessionStorage.setItem(receiptKey, JSON.stringify({ owner, threadId: q.threadId, output: q.output, cats }));
    } catch {
      // A denied write must not interrupt entry or delivery.
    }
  };
  const resume = function (chat) {
    if (
      !receipt?.owner ||
      receipt.owner !== chatPort.themeReadScope?.snapshot().ownerUserId ||
      receipt.threadId !== S.thread ||
      !/^clowder-first-show-[a-f0-9]{8}\.html$/.test(receipt.output) ||
      !Array.isArray(receipt.cats) ||
      !receipt.cats.length
    )
      return;
    const thread = projectChatData().threads.find((row) => row.id === S.thread && !row.deletedAt);
    if (thread?.preferredCats?.length !== receipt.cats.length) return;
    const cats = receipt.cats.map((slot) => {
      const cat = chat.cats.find((item) => item.id === slot?.id);
      if (!cat?.mentionPatterns?.[0] || !thread.preferredCats.includes(cat.id)) return;
      return { ...slot, name: cat.nickname || cat.displayName || cat.name, handle: cat.mentionPatterns[0] };
    });
    if (cats.some((cat) => !cat)) return;
    const project = thread.projectPath && thread.projectPath !== 'default' ? thread.projectPath : '';
    const q = showcase(S.thread, cats, { project, recommended: project }, receipt.output);
    receipt = null;
    return q;
  };
  const current = function () {
    const chat = chatDataSnapshot.chat;
    if (chat.threadId !== S.thread || chat.loading || chat.messages.length) return null;
    if (receipt && !S.quickStartShowcase) S.quickStartShowcase = resume(chat);
    const q = S.quickStartShowcase;
    return q && q.threadId === S.thread && !q.launched && !q.dismissed ? q : null;
  };
  const setPreset = function (q, id) {
    q.selectedPresetId = id;
    q.promptText = tc(prefix + 'preset.' + id + '.prompt');
  };
  const showcase = function (threadId, cats, workspace, output) {
    const q = {
      threadId,
      cats,
      relay: cats.slice(0, 2),
      workspace,
      boundProject: workspace?.project || '',
      output,
      launched: false,
      busy: false,
      error: '',
    };
    setPreset(q, quickStartPresets[0]);
    return q;
  };
  const createThread = async function (cats, projectPath, idempotencyKey) {
    const thread = await chatAction('qsCreateThread', {
      cats: JSON.stringify(cats.map((cat) => cat.id)),
      title: tc(prefix + 'threadTitle'),
      idempotencyKey,
      projectPath,
    });
    return thread?.id && (await chatAction('thread', { id: thread.id })) !== false ? thread.id : '';
  };
  const bindWorkspace = async function (q, path) {
    if (path === q.boundProject) return true;
    if (q.binding?.path !== path) q.binding = { path, key: crypto.randomUUID() };
    const threadId = await createThread(q.cats, path, q.binding.key);
    if (!threadId) {
      q.error = tc(prefix + 'error.thread');
      return false;
    }
    q.binding = undefined;
    q.threadId = threadId;
    q.boundProject = path;
    q.submission = '';
    remember(q);
    return true;
  };

  VM.chatWelcome = function () {
    return { ...welcome(), showQuickStart: !!current() };
  };
  VM.quickStartShowcase = function () {
    const q = current();
    return (
      q && {
        cats: q.cats,
        relay: q.relay,
        presets: quickStartPresets.map((id) => ({ id, label: tc(prefix + 'preset.' + id + '.label') })),
        selectedPresetId: q.selectedPresetId,
        promptText: q.promptText,
        error: q.error,
        busy: q.busy,
        workspacePath: q.workspace?.recommended || '',
        workspaceConnected: !!q.workspace?.project,
        workspaceNeedsConnection: !!q.workspace?.recommended && !q.workspace.project,
        startLabel: tc(prefix + (q.busy ? 'busy' : 'start')),
        startDisabled: !q.promptText.trim() || q.busy || !!chatDataSnapshot.chat.readonly,
      }
    );
  };
  A.qsEnter = async function (d) {
    // First-run is decided by the workspace (no cats yet / onboarding still pending), not by which
    // page opened the builder, so a detour through Settings → Members still gets the welcome showcase.
    if ((d.from !== 'guide' && d.firstRun !== true) || !d.cats.length) return false;
    const source = projectChatData();
    const projectPath = source.newProjectId || source.threads.find((thread) => thread.id === S.thread)?.projectPath;
    // Only an explicitly chosen external project becomes the thread's projectPath. The default
    // workspace keeps the same 'default' sentinel as 新对话 so the sidebar cannot split the same
    // physical workspace into two project groups.
    const explicitProject = projectPath && projectPath !== 'default' ? projectPath : '';
    const workspace = await chatAction('qsWorkspace', { project: explicitProject || 'default' });
    const boundProject = explicitProject ? workspace?.project || explicitProject : 'default';
    const threadId = await createThread(d.cats, boundProject, (enterKey ??= crypto.randomUUID()));
    if (!threadId || !(await A.guideEntryComplete())) {
      toast(tc(prefix + 'error.thread'));
      return false;
    }
    S.quickStartShowcase = showcase(
      threadId,
      d.cats,
      workspace,
      'clowder-first-show-' + enterKey.slice(0, 8) + '.html',
    );
    remember(S.quickStartShowcase);
    enterKey = undefined;
    render(true);
    return true;
  };
  A.qsPickPreset = function (d) {
    const q = current();
    const id = d.id || d.v;
    if (!q || q.busy || !quickStartPresets.includes(id) || id === q.selectedPresetId) return;
    setPreset(q, id);
    render(true);
  };
  INPUTS.qsPromptInput = function (event) {
    const q = current();
    if (!q || q.busy) return;
    const empty = !q.promptText.trim();
    q.promptText = event.target.value;
    if (empty !== !q.promptText.trim()) render(true);
  };
  A.qsSkip = function () {
    const q = current();
    if (!q || q.busy) return;
    q.dismissed = true;
    remember(null);
    render(true);
    focusField('chat-input');
  };
  A.qsSelectWorkspace = async function (d) {
    const q = current();
    if (!q || q.busy) return false;
    q.busy = true;
    q.error = '';
    render(true);
    try {
      const workspace = await chatAction('qsWorkspace', { project: d.path });
      if (q.threadId !== S.thread) return false;
      if (!workspace) {
        q.error = tc(prefix + 'error.workspaceRead');
        return false;
      }
      const selection = workspace.project ? { path: workspace.project } : await chatAction('qsConnectWorkspace', d);
      if (q.threadId !== S.thread) return false;
      if (!selection?.path) {
        q.error = tc(prefix + 'error.connect');
        return false;
      }
      const path = selection.path;
      if (!(await bindWorkspace(q, path))) return false;
      q.workspace = { project: path, recommended: path };
      return true;
    } finally {
      q.busy = false;
      render(true);
    }
  };
  A.qsStartCollab = async function () {
    const q = current();
    if (!q || VM.quickStartShowcase().startDisabled) return false;
    q.busy = true;
    q.error = '';
    render(true);
    try {
      const workspace = await chatAction('qsWorkspace');
      if (q.threadId !== S.thread) return false;
      q.workspace = workspace;
      if (!workspace) {
        q.error = tc(prefix + 'error.workspaceRead');
        return false;
      }
      if (!workspace.project) {
        q.error = tc(prefix + 'error.workspace');
        return false;
      }
      if (workspace.project !== q.boundProject) return await bindWorkspace(q, workspace.project);
      const draft = CS.draft['chat-input'];
      const chat = chatDataSnapshot.chat;
      if ((draft && draft !== q.submission) || chat.images?.length || chat.contexts?.length || chat.reply) {
        q.error = tc(prefix + 'error.send');
        return false;
      }
      const [maker, reviewer] = q.relay;
      const content = [
        '@' + maker.handle.replace(/^@/, ''),
        tc(prefix + 'deliverable', q.output),
        q.promptText.trim(),
        reviewer ? tc(prefix + 'handoff', '@' + reviewer.handle.replace(/^@/, '')) : '',
      ]
        .filter(Boolean)
        .join('\n\n');
      q.submission = content;
      if ((await chatAction('compose', { v: content, pos: '0', composing: '0' })) === false || q.threadId !== S.thread)
        return false;
      if ((await chatAction('qsSend', { target: maker.id, threadId: q.threadId })) !== true) {
        q.error = tc(prefix + 'error.send');
        return false;
      }
      q.project = workspace.project;
      q.launched = true;
      remember(null);
      q.previewUntil = Date.now() + 4 * 60_000;
      void syncQuickStartPreview();
      return true;
    } finally {
      q.busy = false;
      render(true);
    }
  };
}

function bindChatOwners() {
  bindQuickStartShowcase();
  A.cafeVoteEnd = function () {
    return chatAction('cafeVoteEnd');
  };
  CS.messageBundles = {};
  A.messageBundleOpen = function (d) {
    const open = d.reload || !CS.messageBundles[d.id];
    CS.messageBundles[d.id] = open;
    render(true);
    return open ? chatAction('messageBundleOpen', { id: d.id }) : true;
  };
  A.cafeCandUndo = async function (d) {
    const ok = await chatAction('cafeCandUndo', d);
    if (ok !== false) CS.m.lib = 'pending';
    render(true);
    return ok;
  };
  A.cafeQueueOrder = function (d) {
    return chatAction('cafeQueueOrder', { keys: JSON.stringify(d.keys) });
  };
  const composer = VM.chatComposer;
  VM.chatComposer = function () {
    const vm = composer(),
      ids = chatDataSnapshot.chat.queue
        .filter(function (entry) {
          return entry.status === 'queued';
        })
        .map(function (entry) {
          return entry.id;
        });
    if (vm.queue)
      vm.queue.items.forEach(function (row) {
        row.orderable = ids.includes(row.key);
      });
    return vm;
  };
  A.cafeReveal = function (d) {
    dialog({
      kind: 'threadReveal',
      on: function () {
        return chatPort.action('cafeReveal', d);
      },
    });
  };

  A.cbAuthHideSimilar = function (d) {
    return chatAction('cbAuthHideSimilar', d);
  };
  const cbAuth = A.cbAuthOpen;
  A.cbAuthOpen = function (d, el) {
    settleHold(chatAction('cbAuthViewed'));
    return cbAuth(d, el);
  };
  const obsAfter = SET_AFTER['ws.obsV'];
  delete SET_AFTER['ws.obsV'];
  SET_AFTER['ws.obsV'] = function (v) {
    if (v === 'auth') settleHold(chatAction('cbAuthViewed'));
    return obsAfter(v);
  };
  A.proposalOwnerDecide = async function (d) {
    const r = await chatAction('proposalOwnerDecide', d);
    const ok = r !== false && r.ok;
    // The record is already confirmed; handing the context to a plugin is a neutral,
    // best-effort follow-up. No plugin means the local record alone, without an error.
    if (ok && d && d.op === 'confirm') {
      const payload = frustrationIssuePayload(d.mid);
      if (payload) {
        try {
          A.openPluginIntent({ name: 'issueReport', payload: payload });
        } catch {
          // Keep the confirmed record; a plugin handoff failure must not undo it.
        }
      }
    }
    return ok;
  };
  A.proposalOwnerRefresh = function (d) {
    return chatAction('proposalOwnerRefresh', d);
  };

  A.queueTargets = async function (d) {
    CS.queueTargets = { threadId: S.thread, entryId: d.entryId, selected: [], strategies: {} };
    dialog({ kind: 'queueTargets' });
    return A.queueTargetsRead();
  };
  function queueRead() {
    const s = CS.queueTargets,
      data = chatOwnerData();
    return s && data && data.queueTargets[JSON.stringify([s.threadId, s.entryId])];
  }
  A.queueTargetsRead = async function () {
    const s = CS.queueTargets,
      r = await chatAction('queueTargetsRead', { threadId: s.threadId, entryId: s.entryId });
    if (r !== false && r.value) {
      s.selected = r.value.source.targets
        .filter(function (t) {
          return t.actionable;
        })
        .map(function (t) {
          return t.targetCatId;
        });
      s.strategies = {};
      s.error = '';
      render(true);
    }
    return r;
  };
  VM.queueTargets = function () {
    const s = CS.queueTargets,
      r = queueRead();
    if (!s) return null;
    if (!r || r.load) return { load: r ? r.load : 'loading', error: r && r.error };
    if (s.error) return { load: 'error', error: s.error };
    const source = r.value.source,
      cats = r.value.cats,
      done = source.targets
        .filter(function (t) {
          return !t.actionable;
        })
        .map(function (t) {
          return t.targetCatId;
        });
    return {
      state: Object.assign({}, s, r.value),
      cats: projectChatData().cats,
      load: '',
      selected: s.selected,
      pool: cats.routableNow
        .concat(cats.routableNotJoined)
        .map(function (c) {
          return c.catId;
        })
        .filter(function (id) {
          return !done.includes(id);
        }),
      canSave: !!s.selected.length,
      targets: s.selected.map(function (id) {
        return { id: id, strategy: s.strategies[id] || 'guide_reply' };
      }),
      dispatched: source.targets
        .filter(function (t) {
          return !t.actionable;
        })
        .map(function (t) {
          return { id: t.targetCatId, state: t.status };
        }),
    };
  };
  A.queueTargetsSave = async function () {
    const s = CS.queueTargets,
      value = queueRead().value;
    try {
      await chatPort.action('queueTargetsSave', {
        threadId: s.threadId,
        entryId: s.entryId,
        value: JSON.stringify({
          sourceRecordId: value.source.sourceRecordId,
          observedPendingTargetIds: value.source.targets
            .filter(function (t) {
              return t.actionable;
            })
            .map(function (t) {
              return t.targetCatId;
            }),
          targets: s.selected.map(function (id) {
            return {
              targetCatId: id,
              strategy: s.strategies[id] || 'guide_reply',
              membershipAtOpen: value.cats.participants.some(function (p) {
                return p.catId === id;
              })
                ? 'member'
                : 'admit',
            };
          }),
        }),
      });
      S.dialog = null;
      render(true);
      return true;
    } catch (error) {
      s.error = error.message;
      render(true);
      return false;
    }
  };
  A.cafeDelivery = function (d, el) {
    const open = function (at) {
      CS.pop = { kind: 'delivery', threadId: d.threadId, sourceMessageId: d.sourceMessageId, up: false, span: 5 };
      popAnchor('chat.pop', at);
      settleHold(A.cafeDeliveryRead());
    };
    const host = el && el.closest('.chat, [data-grid], [data-c]');
    if (host) spotOpen('point', host, el.getBoundingClientRect(), open);
    else open(el);
  };
  A.cafeDeliveryRead = function () {
    const p = CS.pop,
      message = chatRead('chatStream').items.find(function (x) {
        return x.mid === p.sourceMessageId;
      });
    return chatAction('cafeDeliveryRead', {
      threadId: p.threadId,
      sourceMessageId: p.sourceMessageId,
      targets: JSON.stringify(
        message.delivery
          .filter(function (d) {
            return !d.cloud;
          })
          .map(function (d) {
            return d.who;
          }),
      ),
    });
  };
  A.cafeDeliveryRecover = async function (d) {
    const r = await chatAction('cafeDeliveryRecover', d);
    await A.cafeDeliveryRead();
    return r !== false && r.ok;
  };
  const pop = VM.chatPop;
  VM.chatPop = function () {
    const p = CS.pop;
    if (!p || p.kind !== 'delivery') return pop();
    const data = chatOwnerData(),
      key = JSON.stringify([p.threadId, p.sourceMessageId]),
      reads = data && data.delivery[key],
      message = chatRead('chatStream').items.find(function (x) {
        return x.mid === p.sourceMessageId;
      }),
      targets = message.delivery.map(function (d) {
        const r = d.cloud ? { value: { status: d.state } } : reads && reads[d.who];
        return Object.assign({}, d, {
          state: d.responseState || (r && r.value ? r.value.status : 'unavailable'),
          remediation: r && r.value && r.value.remediation,
          error: (r && r.error) || '',
          load: !d.cloud && !r,
        });
      });
    return {
      kind: 'delivery',
      typed: false,
      pos: { up: p.up, span: p.span, fit: false },
      page: 'delivery/',
      delivery: {
        load: targets.some(function (r) {
          return r.load;
        })
          ? 'loading'
          : targets.every(function (r) {
                return r.error;
              })
            ? 'error'
            : '',
        partial: targets.some(function (r) {
          return r.error;
        }),
        items: targets.map(function (r) {
          const unknown = r.canRepeat && ['unavailable', 'failed'].includes(r.state),
            state = unknown ? 'unknown' : r.state,
            error = data && data.deliveryErrors[key] && data.deliveryErrors[key][r.who],
            receipt = data && data.repeatReceipts[key] && data.repeatReceipts[key][r.who],
            remedy = r.remediation,
            plugin = remedy && remedy.kind === 'check_session_plugin';
          return {
            who: r.who,
            state: state,
            transportError: error || r.error,
            detail: r.detail,
            help: remedy
              ? tc(
                  'delivery.recovery.' +
                    (plugin ? (remedy.pluginDisabled ? 'pluginDisabled' : 'pluginCheck') : remedy.kind),
                  remedy.pluginId || '',
                )
              : error || r.error || (r.detail || []).join(' · '),
            settingsPage: plugin
              ? 'extItem-' + remedy.pluginId
              : remedy && remedy.kind === 'scoped_account_required'
                ? 'member-' + r.who
                : '',
            threadId: p.threadId,
            sourceMessageId: p.sourceMessageId,
            canRetry: !r.cloud && !r.error && state === 'failed' && !r.canRepeat,
            canRepeat: !r.cloud && !r.error && unknown,
            reply: r.mid,
            noReply: !r.mid,
            repeated: !!receipt,
          };
        }),
      },
    };
  };
  A.guideAdmission = function () {
    return chatAction('guideAdmission');
  };
  ['guideDismiss', 'guideEntryDismiss'].forEach(function (name) {
    A[name] = function () {
      S.guideDismissedThisSession = true;
      return chatAction(name);
    };
  });
  A.guideNext = async function () {
    const entry = await chatAction('guideNext');
    if (entry === false) return false;
    S.popOn.guide = false;
    // The user entered the setup from the guide; a skip from this popup closes the guide.
    S.nativeSetupFrom = 'guide';
    S.popOn.nativeSetup = entry.status === 'pending';
    render(true);
    return true;
  };
  A.guideEntryComplete = async function () {
    if ((await chatAction('guideEntryComplete')) === false) return false;
    S.popOn.nativeSetup = false;
    render(true);
    return true;
  };
  onStart('late', function () {
    if (chatPort.exportMids === undefined) return A.guideAdmission();
  });
  syncChatOwners();
}
