/* @layer: transitional-shim
 * @host-contract: PDL chatpage, composer, projectChatData, inbox locators and msgJump
 * @shim-until: Host exposes a pre-composer slot and complete per-thread decision anchors. */
'use strict';

(function () {
  const tr = (zh, en) => S.lang === 'en' ? en : zh;
  const cardKey = card => card.triage ? card.id : JSON.stringify([card.mid, card.block]);
  let mounted, threadId, selected;
  let cards = [];

  const drawChat = PDL_BLOCKS.chatpage;
  PDL_BLOCKS.chatpage = function (block, scope, root) {
    const html = drawChat(block, scope, root);
    if ((block.key || 'main.chat') !== 'main.chat') return html;
    const step = (key, direction, label) => '<button type="button" id="dsh-pending-' + key + '" aria-label="' + h(label) + '"' +
      actAttrs('dshDecisionJump', { step: direction }) + '>' + icon(key, 14) + '</button>';
    const bar = '<div class="dsh-pending-bar" data-island="dsh-pending-bar" role="group" aria-label="' +
      h(tr('消息导航', 'Message navigation')) + '" hidden>' +
      '<div class="dsh-pending-steps" hidden>' + step('prev', '-1', tr('上一个待决策', 'Previous decision')) +
      '<button type="button" id="dsh-pending-jump" data-act="dshDecisionJump" aria-controls="stream">' +
      '<span aria-live="polite" aria-atomic="true"></span></button>' +
      step('next', '1', tr('下一个待决策', 'Next decision')) +
      '<button type="button" data-act="inboxToggle">' + h(tr('待办', 'Inbox')) + '</button></div>' +
      '<button type="button" id="dsh-pending-latest" data-act="dshStreamLatest" aria-controls="stream" hidden>' +
      icon('latest', 14) + '<span>' + h(tr('回到最新', 'Latest')) + '</span></button></div>';
    return html.replace('<div class="composer-wrap"', composer => bar + composer);
  };

  function pendingCards(chat) {
    const known = new Set();
    const pending = new Map();
    const add = (mid, block, status) => {
      known.add(mid);
      if (status === 'pending') {
        const card = { mid, block, t: chat.threadId };
        pending.set(cardKey(card), card);
      }
    };
    Object.values(chat.questions).forEach(({ current, record }) => {
      const ref = record?.cardRef;
      if (current && ref?.threadId === chat.threadId) add(ref.messageId, ref.blockId, record.status);
    });
    Object.values(chat.proposals || {}).forEach(({ current, target, record }) => {
      if (current && record && target.threadId === chat.threadId) add(target.mid, target.blockId, record.status);
    });
    Object.values(chat.memoryProposals || {}).forEach(({ current, target, read }) => {
      if (current && read && target.threadId === chat.threadId) add(target.mid, target.block.id, read.status);
    });
    Object.values(chat.schedules || {}).forEach(({ current, mid, blockId, proposal }) => {
      if (current && proposal) add(mid, blockId, proposal.status);
    });
    // The inbox can point to cards outside the held message history.
    if (inboxPendingCount(chat.threadId) > 0) {
      const inbox = VM.cafeInbox();
      (inbox.main?.decide ?? inbox.ap?.pendingItems ?? []).forEach(({ act, args, ctx }) => {
        if (act === 'cafeIbTriage') {
          if (ctx.thread === chat.threadId) pending.set(args.id, { id: args.id, triage: true });
          return;
        }
        if ((act !== 'msgJump' && act !== 'cafeIbReview') || args.t !== chat.threadId || !args.mid) return;
        const key = cardKey(args);
        if (!known.has(args.mid) || (act === 'cafeIbReview' && pending.has(key))) {
          pending.set(key, act === 'cafeIbReview' ? { ...args, review: true } : args);
        }
      });
    }
    return [...pending.values()];
  }

  function updateVisibility() {
    const { bar, stream, steps, jump, latest, prev, next, atLatest } = mounted;
    const focus = document.activeElement;
    const noCards = cards.length === 0, fewerThanTwo = cards.length < 2;
    if (latest.hidden !== atLatest) latest.hidden = atLatest;
    if (steps.hidden !== noCards) steps.hidden = noCards;
    if (prev.hidden !== fewerThanTwo) prev.hidden = fewerThanTwo;
    if (next.hidden !== fewerThanTwo) next.hidden = fewerThanTwo;
    const hidden = noCards && atLatest;
    if (bar.hidden !== hidden) bar.hidden = hidden;
    if (bar.contains(focus) && focus.closest('[hidden]')) {
      const fallback = !steps.hidden ? jump : !latest.hidden ? latest : stream;
      if (fallback === stream && !stream.hasAttribute('tabindex')) stream.tabIndex = -1;
      fallback.focus({ preventScroll: true });
    }
  }

  function showIndex(index) {
    const label = (cards[index]?.review || cards[index]?.triage ? tr('查看并决定', 'Review') : tr('等你决定', 'Needs decision')) + ' ' + (index + 1) + '/' + cards.length;
    const text = mounted.jump.firstElementChild;
    if (text.textContent !== label) text.textContent = label;
  }

  onRender(() => {
    const bar = document.querySelector('.chat[data-ocontainer="main.chat"] > .dsh-pending-bar:not(.layer-covered *)');
    if (!bar) { mounted = null; return; }
    if (mounted?.bar !== bar || !mounted.stream.isConnected) {
      const [steps, latest] = bar.children;
      const [prev, jump, next] = steps.children;
      const stream = bar.parentElement.querySelector(':scope > #stream');
      const atLatest = mounted?.stream === stream ? mounted.atLatest : stream.scrollTop >= -1;
      mounted = { bar, steps, latest, prev, jump, next, stream, atLatest };
    }
    const chat = projectChatData();
    if (chat.threadId !== threadId) { threadId = chat.threadId; selected = null; }
    cards = pendingCards(chat);
    const index = Math.max(0, cards.findIndex(card => cardKey(card) === selected));
    selected = cards.length ? cardKey(cards[index]) : null;
    if (cards.length) showIndex(index);
    updateVisibility();
  });

  document.addEventListener('scroll', event => {
    if (event.target !== mounted?.stream) return;
    const atLatest = mounted.stream.scrollTop >= -1;
    if (mounted.atLatest === atLatest) return;
    mounted.atLatest = atLatest;
    updateVisibility();
  }, { capture: true, passive: true });

  A.dshDecisionJump = function (d) {
    if (!cards.length) return;
    const current = Math.max(0, cards.findIndex(card => cardKey(card) === selected));
    const index = (current + Number(d.step || 0) + cards.length) % cards.length;
    const card = cards[index];
    selected = cardKey(card);
    showIndex(index);
    if (card.triage) return A.cafeIbTriage({ id: card.id });
    return card.review ? A.cafeIbReview(card) : A.msgJump(card);
  };

  A.dshStreamLatest = function () {
    if (motionOff() || matchMedia('(prefers-reduced-motion: reduce)').matches) return A.streamLatest();
    jumpDrop();
    mounted.stream.scrollTo({ top: 0, behavior: 'smooth' });
  };
})();
