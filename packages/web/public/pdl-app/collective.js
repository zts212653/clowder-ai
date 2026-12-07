/* The existing Collective plugin frame renders the chat. The Host owns its nav, pairing and workbench placement. */
'use strict';
function collectiveActive() {
  return S.route === 'plug-collective' || navTop(ctPages()).f === 'node:collective.home';
}

function bindCollective() {
  const ownerPath = '/api/plugins/official.collective-connector/v1/';
  const state = pdlTrack({ index: null, grantForm: null, returnForm: null, work: null }, 'collectiveV1');
  let indexedFrame;
  const pairing = new WeakMap();
  const frame = function () {
    return Array.from(document.querySelectorAll('iframe[data-frame-key="collective.home"]')).find(function (element) {
      return !element.closest('[inert]');
    });
  };
  function post(element, message) {
    element?.contentWindow?.postMessage(message, new URL(element.src, location.href).origin);
  }
  function syncTheme() {
    const scheme = stIsDark() ? 'dark' : 'light';
    document.documentElement.dataset.collectiveScheme = scheme;
    if (collectiveActive()) post(frame(), { type: 'collective:v1-slot-ready', scheme });
  }
  new MutationObserver(syncTheme).observe(document.documentElement, { attributeFilter: ['data-theme'] });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncTheme);
  APP_CLASS.push(function () {
    return collectiveActive() ? 'collective-v1-active' : '';
  });
  PDL_COMPONENTS.collectiveNav = function () {
    const currentIndex = state.index;
    const rows = currentIndex?.sessions || [];
    const groups = [
      [
        '进行中',
        rows.filter(function (row) {
          return row.status === 'active' && !row.collapsed;
        }),
      ],
      [
        '已折叠',
        rows.filter(function (row) {
          return row.status === 'active' && row.collapsed;
        }),
      ],
      [
        '只读归档',
        rows.filter(function (row) {
          return row.status === 'archived';
        }),
      ],
    ];
    return navShell({
      cls: 'collective-v1-pdl-nav',
      label: '协作会话',
      title: 'Collective',
      body:
        '<div data-slot="nav.cafe">' +
        (currentIndex
          ? btn('新协作对话', { act: 'collectiveCreate', primary: true })
          : '<p class="faint">登录 Collective 后显示协作会话。</p>') +
        (currentIndex
          ? groups
              .map(function (group) {
                return (
                  '<section aria-label="' +
                  h(group[0]) +
                  '"><h2>' +
                  h(group[0]) +
                  '</h2>' +
                  group[1]
                    .map(function (row) {
                      return (
                        '<button type="button" class="collective-v1-pdl-row" data-act="collectiveSelect" data-v="' +
                        h(row.id) +
                        '"' +
                        (row.id === currentIndex.selected ? ' aria-current="page"' : '') +
                        '><strong>' +
                        h(row.title) +
                        '</strong><small><i data-status="' +
                        h(row.status) +
                        '"></i>' +
                        row.count +
                        ' 位成员</small></button>'
                      );
                    })
                    .join('') +
                  '</section>'
                );
              })
              .join('')
          : '') +
        '</div>',
    });
  };
  A.collectiveCreate = function () {
    post(frame(), { type: 'collective:v1-create' });
    S.navOpen = false;
    render(true);
  };
  A.collectiveSelect = function (data) {
    post(frame(), { type: 'collective:v1-select', sessionId: data.v });
    S.navOpen = false;
    render(true);
  };
  A.collectiveFrameMessage = function (message, element, event) {
    if (
      !collectiveActive() ||
      element !== frame() ||
      event.source !== element.contentWindow ||
      event.origin !== new URL(element.src, location.href).origin ||
      !message ||
      typeof message !== 'object'
    )
      return;
    if (message.type === 'collective:v1-open-local-works') {
      // The rail action keeps the Host's normal checks for leaving a view.
      document.querySelector('[data-entry="cafe"][data-from="rail.mark"]')?.click();
      return;
    }
    const value = window.collectiveFrameProjection(message);
    if (value?.type === 'collective:v1-sessions') {
      state.index = value;
      indexedFrame = element;
      if (!pairing.has(element)) {
        pairing.set(element, true);
        post(element, { type: 'collective:request-pairing' });
      }
      syncTheme();
      render(true);
    }
    if (value?.type === 'collective:v1-work-open') {
      state.work = value.attachment;
      const key = 'collective-v1-work';
      PANEL_VIEWS[key] = [value.attachment.title, 'works', '', 'other', 'Collective 作品'];
      ENGINE_PARTS.openTab('panel', key);
    }
    if (message.type === 'collective:v1-open-nav') {
      S.navOpen = !S.navOpen;
      render(true);
    }
    if (value?.type === 'collective:v1-resource-grant') {
      const { connectionId, sessionId, bindingId, catId } = value;
      api.get('/api/workspace/worktrees', {}).then(
        function (result) {
          if (!collectiveActive() || element !== frame()) return;
          state.grantForm = {
            binding: { connectionId, sessionId, bindingId, catId },
            worktrees: result.worktrees || [],
          };
          render(true);
        },
        function () {
          toast('读取本机工作区失败，请重试。', null, 'danger');
        },
      );
    }
    if (message.type === 'collective:pairing-intent' && indexedFrame === element) {
      window.pairCollectiveFrame(message, event.origin, state.index.humanId).then(
        function (paired) {
          if (paired) post(element, { type: 'collective:v1-paired' });
        },
        function () {
          pairing.delete(element);
          toast('Collective 配对未完成，请在会话中重试。', null, 'danger');
        },
      );
    }
    if (message.type === 'collective:pairing-error') pairing.delete(element);
  };
  PANELS['collective-v1-work'] = function () {
    const value = state.work;
    if (!value) return '';
    const html =
      "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'\"><meta name=\"referrer\" content=\"no-referrer\">";
    const content =
      value.format === 'html'
        ? '<iframe title="' +
          h(value.title) +
          '" sandbox="allow-scripts" srcdoc="' +
          h('<!doctype html>' + html + value.content.replace(/^\s*<!doctype html\s*>/i, '')) +
          '"></iframe>'
        : value.format === 'markdown'
          ? '<div class="message-markdown">' + mdLite(value.content, { externalOnly: true }) + '</div>'
          : '<pre>' + h(value.content) + '</pre>';
    return '<article class="collective-v1-pdl-work" aria-label="Collective 作品预览">' + content + '</article>';
  };
  function currentSource(work) {
    if (!work) return undefined;
    const source = detailsWork(work.id);
    const threadId = source?.threadId || S.thread;
    if (!threadId) return undefined;
    if (work.widget?.html && source?.sourceMessageId && source.widgetBlockId)
      return { threadId, messageId: source.sourceMessageId, blockId: source.widgetBlockId, title: work.title };
    if (work.widget?.html && source?.work?.contentRef)
      return { threadId, artifact: { format: 'html', title: work.title, content: work.widget.html } };
    if (work.kind === 'html' && work.text?.md)
      return { threadId, artifact: { format: 'html', title: work.title, content: work.text.md } };
    if (/\.m(?:d|arkdown)$/i.test(work.openPath || '') && work.text?.md)
      return { threadId, artifact: { format: 'markdown', title: work.title, content: work.text.md } };
    if (work.pr?.changes?.data?.diff)
      return { threadId, artifact: { format: 'pr_diff', title: work.title, content: work.pr.changes.data.diff } };
  }
  const workModel = VM.work;
  VM.work = function () {
    const work = workModel();
    return work
      ? Object.assign({}, work, {
          collectiveReturn: plugOn('official.collective-connector') && Boolean(currentSource(work)),
        })
      : work;
  };
  WHEN['collective.return'] = function () {
    return plugOn('official.collective-connector') && !collectiveActive();
  };
  A.collectiveReturnPick = async function (data) {
    const widgetId = data?.id || projectWorks[rtCur('panel')];
    const work = widgetId
      ? (reviewsModels().widgetWorks || []).find(function (row) {
          return row.id === widgetId;
        }) || reviewsModels().work
      : VM.work();
    const source = currentSource(work);
    if (!source) {
      toast('请先在工作台打开要发送的 HTML、Markdown 或 PR Diff 作品。');
      return;
    }
    try {
      const targets = await api.get(ownerPath + 'return-targets', {});
      const { title, ...request } = source;
      state.returnForm = { title: title || source.artifact.title, source: request, targets: targets.targets };
      render(true);
    } catch {
      toast('读取 Collective 会话失败，请检查配对后重试。', null, 'danger');
    }
  };
  A.collectiveReturnClose = function () {
    state.returnForm = null;
    render(true);
  };
  PDL_POPUPS.collectiveReturn = { close: 'collectiveReturnClose', exit: ['x', 'esc'] };
  A.collectiveReturnSend = async function () {
    const returnForm = state.returnForm;
    const target = returnForm?.targets[Number(val('collective-return-target'))];
    if (!target || returnForm.busy) return;
    returnForm.busy = true;
    render(true);
    try {
      await api.post(
        ownerPath + 'return-artifact',
        {},
        Object.assign(
          {
            connectionId: target.connectionId,
            sessionId: target.sessionId,
          },
          returnForm.source,
        ),
      );
      A.collectiveReturnClose();
      toast('作品已发回 Collective。');
    } catch {
      returnForm.busy = false;
      returnForm.error = '作品未能发回，请重试。';
      render(true);
    }
  };
  A.collectiveGrantClose = function () {
    state.grantForm = null;
    render(true);
  };
  PDL_POPUPS.collectiveResource = { close: 'collectiveGrantClose', exit: ['x', 'esc'] };
  A.collectiveGrantSave = async function () {
    const grantForm = state.grantForm;
    if (!grantForm || grantForm.busy) return;
    grantForm.scopeId ??= 'resource-' + crypto.getRandomValues(new Uint32Array(4)).join('-');
    const scopeId = val('collective-scope-id').trim() || grantForm.scopeId;
    const displayName = val('collective-scope-name').trim();
    const path = val('collective-scope-path');
    const worktreeId = val('collective-scope-worktree');
    const validScope = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(scopeId);
    const isMarkdown = /\.m(?:d|arkdown)$/i.test(path);
    if (!validScope || !displayName || !isMarkdown || !worktreeId) {
      toast('请选择工作区，并填写公开名称与 Markdown 相对路径。');
      return;
    }
    grantForm.busy = true;
    try {
      const resource = { ...grantForm.binding, worktreeId, path, scopeId, displayName };
      await api.post(ownerPath + 'resource-grant', {}, resource);
      A.collectiveGrantClose();
      toast('只读 Markdown 摘要已登记。');
    } catch (error) {
      grantForm.busy = false;
      toast(error.message || '登记失败，请重试。', null, 'danger');
    }
  };
  POPUPS.collectiveResource = function () {
    const grantForm = state.grantForm;
    if (!grantForm || !collectiveActive()) return '';
    return dialogHtml({
      key: 'collectiveResource',
      title: '登记只读 Markdown 摘要',
      text: '群成员按公开名称选择资料。本机工作区与文件路径只由你选择。',
      fields: [
        {
          id: 'collective-scope-worktree',
          label: '工作区',
          options: grantForm.worktrees.map(function (worktree) {
            return [worktree.id, worktree.label || worktree.branch || worktree.root];
          }),
        },
        { id: 'collective-scope-path', label: 'Markdown 相对路径' },
        { id: 'collective-scope-name', label: '公开资料名称' },
        { id: 'collective-scope-id', label: '资料代号（可选）' },
      ],
      acts: [
        ['取消', { act: 'collectiveGrantClose' }],
        ['登记摘要', { act: 'collectiveGrantSave', primary: true }],
      ],
    });
  };
  POPUPS.collectiveReturn = function () {
    const returnForm = state.returnForm;
    if (!returnForm) return '';
    return dialogHtml({
      key: 'collectiveReturn',
      title: '发回 Collective 协作群',
      text: { parts: [{ of: '$.title' }], data: { title: returnForm.title } },
      body: returnForm.targets.length ? undefined : '<p>没有可发送的协作会话。</p>',
      fields: returnForm.targets.length
        ? [
            {
              id: 'collective-return-target',
              label: '目标会话',
              options: returnForm.targets.map(function (target, index) {
                return [String(index), target.title];
              }),
            },
          ]
        : [],
      error: returnForm.error,
      acts: [['取消', { act: 'collectiveReturnClose' }]].concat(
        returnForm.targets.length
          ? [['发送作品', { act: 'collectiveReturnSend', primary: true, disabled: returnForm.busy }]]
          : [],
      ),
    });
  };
}
