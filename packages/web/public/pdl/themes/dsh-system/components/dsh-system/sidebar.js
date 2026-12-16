/* @layer: transitional-shim
 * @host-contract: VM.navThreads, PDL navShell, and native thread actions
 * @shim-until: Host exposes DSH row layout, priority and inline editing via extension points. */
'use strict';

(function () {
  const groupKey = 'dsh-system.sidebar-group';
  let savedGroup = CS.group = store.get(groupKey, 'project');
  onRender(() => {
    if (savedGroup === CS.group) return;
    store.set(groupKey, CS.group);
    savedGroup = CS.group;
  });

  const drawNav = PDL_COMPONENTS.navShell;
  PDL_COMPONENTS.navShell = function (props, scope, root) {
    if (pv(props.scrollId, scope, root) !== 'cafe-nav-scroll') return drawNav(props, scope, root);
    const start = '<div class="nav-scroll scroll" id="cafe-nav-scroll">';
    const shortcuts = pdlSlot(pv(props.slot, scope, root));
    const label = S.lang === 'en' ? 'All works' : '全部作品';
    const workspaceLabel = S.lang === 'en' ? 'Workspace' : '工作区';
    const works = shortcuts.includes('data-entry="works"') ? '' : navItem('works', 'works', label);
    const tools = pvControls(props.actions, scope, root);
    const activity = btn(S.lang === 'en' ? 'Live activity' : '正在发生', {
      act: 'wsTool', iconOnly: true, icon: 'pulse', data: argAttrs({ k: 'home' })
    });
    return drawNav({ ...props, slot: null, actions: [] }, scope, root).replace(start, () =>
      start + '<div class="dsh-shortcuts">' + shortcuts + works + '</div>' +
      '<div class="dsh-workspace-label"><span>' + h(workspaceLabel) + '</span>' + activity + tools + '</div>');
  };
  PDL_COMPONENTS.navShell.catalog = drawNav.catalog;

  const labelText = (zh, en) => S.lang === 'en' ? en : zh;
  const editLabels = () => labelText('编辑标签', 'Edit labels');
  let labelEditor = null;

  A.dshLabelsClose = function () {
    const id = labelEditor?.id;
    if (!id) return;
    labelEditor = null;
    render(true);
    const row = document.querySelector('#cafe-nav-scroll [data-tid="' + CSS.escape(id) + '"]');
    row?.querySelector('.lr-acts [data-act="menu"]')?.focus();
  };
  A.dshLabelsEdit = function (d) {
    if (labelEditor?.id === d.id) return A.dshLabelsClose();
    labelEditor = { id: d.id, openedIn: chatPort.threadId, draft: '', busy: false, error: '' };
    render(true);
    document.getElementById('dsh-thread-label-input')?.focus();
  };
  INPUTS.dshLabelDraft = function (e) {
    labelEditor.draft = e.target.value;
  };
  A.dshLabelChange = async function (d) {
    const edit = labelEditor;
    if (!edit || edit.busy) return;
    const name = edit.draft.trim();
    const ids = sidebarData().threads.find(thread => thread.id === edit.id)?.labels || [];
    if (!d.remove && !name) return;
    if (!d.remove && ids.some(id => sidebarOwner().labels.some(label => label.id === id && label.name === name))) {
      edit.error = labelText('这条会话已有同名标签', 'This conversation already has that label');
      render(true);
      return;
    }
    if (!d.remove && ids.length >= 20) {
      edit.error = labelText('每条会话最多 20 个标签', 'A conversation can have up to 20 labels');
      render(true);
      return;
    }
    edit.busy = true;
    edit.error = '';
    render(true);
    try {
      if (!d.remove && edit.created?.name !== name) {
        edit.created = await api.post('/api/labels', {}, { name, color: '#7b8794' });
      }
      const current = sidebarData().threads.find(thread => thread.id === edit.id)?.labels || [];
      const next = d.remove ? current.filter(id => id !== d.remove) : [...new Set([...current, edit.created.id])];
      await chatPort.action('sidebarLabels', { id: edit.id, value: JSON.stringify(next) });
      if (!d.remove) {
        edit.draft = '';
        edit.created = null;
        await chatPort.action('sidebarRead', {});
      }
    } catch (error) {
      edit.error = error.message;
    } finally {
      edit.busy = false;
      render(true);
      if (labelEditor === edit) document.getElementById('dsh-thread-label-input')?.focus();
    }
  };

  const navThreads = VM.navThreads;
  VM.navThreads = function () {
    const model = navThreads();
    if (labelEditor && labelEditor.openedIn !== chatPort.threadId) labelEditor = null;
    const byId = new Map((sidebarOwner()?.labels || []).map(label => [label.id, { id: label.id, name: label.name }]));
    const dshLabels = Object.fromEntries(sidebarData().threads.filter(thread => thread.labels?.length).map(thread => [
      thread.id, thread.labels.map(id => byId.get(id)).filter(Boolean)
    ]));
    const sections = model.sections?.map(orderSection);
    if (sections && model.group === 'project') {
      sections.sort((a, b) => Number(a.head?.id === 'default') - Number(b.head?.id === 'default'));
    }
    return { ...model, sections, dshLabels, dshLabelEdit: labelEditor && { ...labelEditor } };
  };

  const orderKey = 'dsh-system.thread-order';
  const orders = store.get(orderKey, {});
  const sectionOrderKey = key => CS.group + ':' + key;
  function orderSection(section) {
    if (section.other) {
      return { ...section, other: { ...section.other, sections: section.other.sections.map(orderSection) } };
    }
    const byProject = CS.group === 'project';
    const order = section.head?.sort === 'manual' ? [] : orders[sectionOrderKey(section.key)] || [];
    const rank = new Map(order.map((id, index) => [id, index + 1]));
    return {
      ...section,
      rows: [...section.rows].sort((a, b) =>
        (byProject ? Number(!!b.pinned) - Number(!!a.pinned) : 0) ||
        (rank.get(a.id) || 0) - (rank.get(b.id) || 0))
    };
  }

  const drawSections = PDL_BLOCKS.threads;
  PDL_BLOCKS.threads = function (block, scope, root) {
    if (PV.viewId !== 'nav.threads') return drawSections(block, scope, root);
    const project = { ...block.groups.proj, limit: 's' };
    return drawSections({
      ...block,
      groups: { ...block.groups, proj: project },
      heads: { ...block.heads, proj: { ...block.heads.proj, icon: 'folder' } }
    }, scope, root);
  };

  const drawRow = threadRow;
  threadRow = function (row, declaration, root, movable) {
    const tags = root?.dshLabels;
    if (row.renaming) return drawRow(row, declaration, root, movable);
    const state = row.pending > 0 ? 'waiting'
      : row.running || row.runs?.length ? 'running' : row.unread > 0 ? 'unread' : '';
    const assigned = tags?.[row.id] || [];
    const labels = [...new Set(assigned.map(label => label.name))];
    const edit = { label: editLabels(), act: 'dshLabelsEdit', args: { id: '@id' } };
    const controls = tags && declaration?.more
      ? { ...declaration, more: { ...declaration.more, items: [edit, ...declaration.more.items] } }
      : declaration;
    let html = drawRow({ ...row, unread: 0, lastWho: row.cur ? row.lastWho : null },
      controls, root, tags ? false : movable);
    const editor = root?.dshLabelEdit?.id === row.id ? root.dshLabelEdit : null;
    if (labels.length || editor) {
      const detail = labels.join(' · ');
      const chips = labels.slice(0, 4).map(label => '<span class="dsh-thread-label">' + h(label) + '</span>').join('');
      const more = labels.length > 4 ? '<span class="dsh-label-overflow">+' + (labels.length - 4) + '</span>' : '';
      const summary = labels.length && !editor ? '<span class="lr-sub"><span class="dsh-thread-labels" data-tip="' +
        h(detail) + '">' + chips + more + '</span></span>' : '';
      let panel = '';
      if (editor) {
        const disabled = editor.busy ? ' disabled' : '';
        const removable = assigned.map(label =>
          '<button type="button" class="dsh-label-remove"' + actAttrs('dshLabelChange', { remove: label.id }) +
          ' aria-label="' + h(labelText('移除 ', 'Remove ') + label.name) + '"' + disabled + '><span>' +
          h(label.name) + '</span>' + icon('close', 11) + '</button>').join('');
        panel = '<span class="dsh-thread-label-editor" role="group" aria-label="' + h(editLabels()) + '">' +
          (removable ? '<span class="dsh-label-edits">' + removable + '</span>' : '') +
          '<span class="dsh-label-entry"><input id="dsh-thread-label-input" class="input" maxlength="20"' +
          ' data-input="dshLabelDraft" data-on-enter="dshLabelChange" data-on-esc="dshLabelsClose" value="' + h(editor.draft) +
          '" placeholder="' + h(labelText('添加到此会话', 'Add to this conversation')) +
          '" aria-label="' + h(labelText('标签名称', 'Label name')) + '"' + disabled + '>' +
          '<button type="button"' + actAttrs('dshLabelChange', {}) + disabled + '>' + h(labelText('添加', 'Add')) + '</button>' +
          '<button type="button"' + actAttrs('dshLabelsClose', {}) + '>' + h(labelText('完成', 'Done')) + '</button></span>' +
          (editor.error ? '<span role="alert">' + h(editor.error) + '</span>' : '') + '</span>';
      }
      html = html.replace('<span class="lr-sub">', () =>
        summary + panel + '<span class="lr-sub">');
    }
    html = html.replace('<span class="lr-sub">&#8203;</span>', '');
    if (!state) return html;
    const label = state === 'waiting' ? labelText('等你决定', 'Needs decision')
      : state === 'running' ? labelText('运行中', 'Running') : labelText('有未读消息', 'Unread');
    const status = '<span class="dsh-thread-status" data-dsh-status="' + state +
      '" role="img" aria-label="' + h(label) + '"></span>';
    return html.replace(/(<div class="lr-head"[^>]*>)/, '$1' + status);
  };

  const rowHead = '#cafe-nav-scroll .cafe-trow > .lr-head[data-act="thread"]';
  const holdDelay = 360, dragSlop = 6;
  let press;
  function conversationHead(target) {
    const hit = target.closest('[data-act], button, input, textarea, select, a');
    return hit?.matches(rowHead) ? hit : null;
  }
  document.addEventListener('dblclick', event => {
    const head = conversationHead(event.target);
    if (!head) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const id = head.dataset.id;
    labelEditor = null;
    A.rename({ entity: 'thread', id });
  }, true);

  document.addEventListener('pointerdown', event => {
    const head = conversationHead(event.target);
    const row = head?.closest('.gsec-rows .cafe-trow');
    if (!row || !event.isPrimary || event.button !== 0) return;
    const current = press = {
      pointer: event.pointerId, touch: event.pointerType === 'touch', row, section: row.closest('.gsec'),
      x: event.clientX, y: event.clientY
    };
    current.timer = setTimeout(() => {
      if (!row.isConnected) return;
      current.armed = true;
      row.setAttribute('data-dsh-reorder', '');
    }, holdDelay);
  });
  document.addEventListener('touchmove', event => {
    if (press?.armed && press.touch && event.cancelable) event.preventDefault();
  }, { capture: true, passive: false });
  document.addEventListener('pointermove', event => {
    if (!press || press.cancelled || press.pointer !== event.pointerId) return;
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < dragSlop && !press.moved) return;
    press.moved = true;
    clearTimeout(press.timer);
    if (!press.armed) return;
    press.target?.removeAttribute('data-dsh-drop');
    press.target = null;
    press.destination = null;
    const hit = document.elementFromPoint(event.clientX, event.clientY);
    const section = hit?.closest('#cafe-nav-scroll .gsec');
    const target = hit?.closest('.gsec-rows .cafe-trow[data-tid]');
    if (section !== press.section) {
      // Preserve the host's existing move between groups in the recent view.
      if (press.section.dataset.move !== 'threads' || section?.dataset.move !== 'threads') return;
      const anchor = section.dataset.moveRows && target;
      press.destination = section;
      press.target = anchor || section;
      const bounds = press.target.getBoundingClientRect();
      press.after = event.clientY >= bounds.top + bounds.height / 2;
      press.target.dataset.dshDrop = section.dataset.moveRows === 'insert' && anchor
        ? press.after ? 'after' : 'before' : 'into';
      return;
    }
    if (!target || target === press.row ||
        (CS.group === 'project' && target.classList.contains('pinned') !== press.row.classList.contains('pinned'))) return;
    const rect = target.getBoundingClientRect();
    press.target = target;
    press.after = event.clientY >= rect.top + rect.height / 2;
    target.dataset.dshDrop = press.after ? 'after' : 'before';
  });
  function endPress(event) {
    if (!press || press.pointer !== event.pointerId) return;
    const { row, section, destination, target, after, armed, moved, timer, cancelled } = press;
    press = null;
    clearTimeout(timer);
    row.removeAttribute('data-dsh-reorder');
    target?.removeAttribute('data-dsh-drop');
    if (event.type !== 'pointerup') return;
    if (armed || moved) clickEat();
    if (cancelled || !target?.isConnected || !row.isConnected) return;
    const id = row.dataset.tid, anchor = target.dataset.tid;
    if (destination) {
      A.cafeThreadMove({ id, to: destination.dataset.to, target: anchor, after: String(after) });
      return;
    }
    if (section.dataset.moveRows === 'insert') {
      A.cafeThreadMove({ id, target: anchor, after: String(after) });
      return;
    }
    const ids = [...section.querySelectorAll('.gsec-rows [data-tid]')].map(item => item.dataset.tid);
    ids.splice(ids.indexOf(id), 1);
    ids.splice(ids.indexOf(anchor) + Number(after), 0, id);
    const key = sectionOrderKey(section.dataset.sec);
    const previous = orders[key] || [];
    const saved = new Set(previous), visible = new Set(ids);
    let next = 0;
    orders[key] = [...ids.filter(id => !saved.has(id)), ...previous].map(id => visible.has(id) ? ids[next++] : id);
    store.set(orderKey, orders);
    render(true);
  }
  document.addEventListener('pointerup', endPress);
  document.addEventListener('pointercancel', endPress);
  KEY_FNS.push(event => {
    if (event.key !== 'Escape' || event.isComposing || !press?.armed || press.cancelled) return false;
    // Keep the cancelled press until pointerup so clickEat suppresses its release click.
    press.cancelled = true;
    press.row.removeAttribute('data-dsh-reorder');
    press.target?.removeAttribute('data-dsh-drop');
    event.preventDefault();
    return true;
  });

  const armTip = tipArm;
  tipArm = function (anchor) {
    if (S.menu) return tipHide();
    return armTip(anchor);
  };
  const showTip = tipShow;
  tipShow = function (anchor) {
    if (S.menu) return tipHide();
    return showTip(anchor);
  };
  onRender(() => {
    if (S.menu && TIP.at) tipHide();
  });
})();
