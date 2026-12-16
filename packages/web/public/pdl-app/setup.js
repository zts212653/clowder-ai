'use strict';
function bindSetup() {
  VM.guide = function () {
    const guide = projectData('replay') && replayModels().guide;
    return guide && Object.assign({}, guide, { items: guide.items.map(chatMessageVM) });
  };
  A.guideReplay = function () {
    return chatAction('guideOpen', { language: S.lang });
  };
  const member = pdlReads('who').member;
  pdlReads('who').member = function (id, name) {
    const actors = projectData('replay') && replayGuideActors();
    return actors && actors[id] ? actors[id] : member(id, name);
  };
  const form = FORMS.cafeModal,
    select = CHANGES.cafeSel,
    listQuery = INPUTS.listQ,
    pop = VM.chatPop;
  let verification = 0;
  function resetImportSelection(m) {
    m.sel = null;
    m.verify = null;
    m.error = '';
    return ++verification;
  }
  INPUTS.listQ = function (e) {
    if (CS.modal?.kind === 'import' && e.target.id === 'lq-im-sess') resetImportSelection(CS.modal);
    return listQuery(e);
  };
  const cats = function (m) {
    return chatRead('memberSettings').cats.filter(function (c) {
      return m.catIds.includes(c.id) && !(c.identityProtection && c.identityProtection.kind === 'builtin-cloud');
    });
  };
  const members = function (m) {
    return cats(m).filter(function (c) {
      return c.clientId === m.tool;
    });
  };
  A.importOpen = async function () {
    const m = {
      kind: 'import',
      catIds: [],
      tool: '',
      cat: '',
      sessions: [],
      sel: null,
      verify: null,
      sessLoad: 'loading',
      error: '',
      pin: false,
    };
    CS.modal = m;
    CS.f['im-title'] = '';
    render(true);
    await readImportMembers(m);
  };
  async function readImportMembers(m) {
    try {
      const { catIds } = await api.get('/api/local-sessions');
      if (CS.modal !== m) return;
      m.catIds = catIds;
      if (!m.cat || !catIds.includes(m.cat)) {
        const first = cats(m)[0];
        if (first && !m.cat) popLoadDefaults('chat.modal');
        m.tool = first ? first.clientId : '';
        m.cat = first ? first.id : '';
        resetImportSelection(m);
        m.sessions = [];
        await A.cafeImRefresh();
      }
    } catch (error) {
      if (CS.modal !== m) return;
      m.sessLoad = 'error';
      m.error = error.message;
    }
    render(true);
  }
  api.on('cat-cafe:plugin-operation-changed', function (event) {
    const m = CS.modal;
    if (m?.kind === 'import' && event?.pluginId) return settleHold(readImportMembers(m));
  });
  A.cafeImRefresh = async function () {
    const m = CS.modal,
      cat = m.cat;
    m.sessLoad = 'loading';
    m.error = '';
    render(true);
    if (!m.cat || !m.catIds.includes(m.cat)) {
      m.sessLoad = '';
      m.sessions = [];
      m.verify = null;
      render(true);
      return;
    }
    try {
      const { sessions, importIssue } = await api.get('/api/local-sessions/' + encodeURIComponent(cat));
      if (CS.modal !== m || m.cat !== cat) return;
      m.sessions = sessions;
      m.importIssue = importIssue;
      // Do not use load:'empty' here: that short-circuits the list header and
      // its search field, which is the only way to verify a session by id.
      m.sessLoad = '';
    } catch (error) {
      if (CS.modal !== m || m.cat !== cat) return;
      m.sessLoad = 'error';
      m.error = error.message;
    }
    render(true);
  };
  // An id the recent list does not have (typed into the list's filter): the verified session becomes a selected row.
  A.cafeImVerify = async function (d) {
    const m = CS.modal,
      cat = m.cat,
      id = String(d.v || '').trim();
    if (!id || !m.cat || !m.catIds.includes(m.cat)) return;
    const attempt = resetImportSelection(m);
    render(true);
    try {
      const { session } = await api.get(
        '/api/local-sessions/' + encodeURIComponent(cat) + '/' + encodeURIComponent(id),
      );
      if (CS.modal !== m || m.cat !== cat || attempt !== verification || m.sel) return;
      m.verify = session;
      m.importIssue = session.importIssue;
      m.sel = m.verify.sessionId;
      m.error = '';
    } catch (error) {
      if (CS.modal !== m || m.cat !== cat || attempt !== verification || m.sel) return;
      m.error = error.message;
    }
    render(true);
  };
  CHANGES.cafeSel = async function (e) {
    const m = CS.modal;
    if (!m || m.kind !== 'import' || ['im-cat', 'im-tool'].indexOf(e.target.id) < 0) return select(e);
    if (e.target.id === 'im-tool') {
      m.tool = e.target.value;
      const options = members(m);
      m.cat = options.length ? options[0].id : '';
    } else m.cat = e.target.value;
    resetImportSelection(m);
    m.importIssue = '';
    await A.cafeImRefresh();
  };
  MODALS.import = function (m) {
    const options = members(m);
    return {
      vm: {
        tool: m.tool,
        tools: [
          ...new Set(
            cats(m).map(function (c) {
              return c.clientId;
            }),
          ),
        ],
        cats: options.map(function (c) {
          return c.id;
        }),
        cat: m.cat,
        sessLoad: m.sessLoad,
        sessions: (m.verify ? [m.verify] : []).concat(m.sessions).map(function (s) {
          return {
            id: s.sessionId,
            first: s.firstPrompt || s.sessionId,
            proj: s.projectPath,
            ago: s.lastActivityAt,
            alreadyBound: s.alreadyBound,
            boundThread: s.boundThread,
            cur: s.sessionId === m.sel,
          };
        }),
        verifyTool: m.tool,
        err: m.error || m.importIssue,
        pin: m.pin,
      },
      submitDisabled: !m.cat || !m.sel || !!m.importIssue,
      submit: true,
    };
  };
  FORMS.cafeModal = async function () {
    const m = CS.modal;
    if (!m || m.kind !== 'import') return form();
    const s = (m.verify ? [m.verify] : []).concat(m.sessions).find(function (s) {
      return s.sessionId === m.sel;
    });
    if (!s || m.busy || m.importIssue) return false;
    m.busy = true;
    m.error = '';
    render(true);
    try {
      await chatPort.action('sessionImport', {
        value: JSON.stringify({
          catId: m.cat,
          sessionId: s.sessionId,
          projectPath: s.projectPath,
          firstPrompt: s.firstPrompt,
        }),
        title: CS.f['im-title'],
        pinned: String(!!m.pin),
      });
      CS.modal = null;
    } catch (error) {
      m.error = error.message;
    } finally {
      m.busy = false;
      render(true);
    }
  };
  function pickerData() {
    const source = projectData('workbench');
    return source && source.projectPicker;
  }
  function cafeProjectVM(path, unavailable) {
    if (projectionNeeded && !unavailable) projectionNeeded.add('projectSetup:' + path);
    const picker = pickerData(),
      reading = picker && picker.setup[path];
    if (unavailable && (!reading || reading.load === 'error')) return { path: path, load: 'error', unavailable: true };
    if (!reading) return { path: path, load: 'loading' };
    if (reading.load) return { path: path, load: reading.load };
    const setup = reading.directory,
      index = reading.index,
      snoozed = !!index.snoozed_until && Date.parse(index.snoozed_until) > Date.now(),
      git = setup.isEmptyDir && !setup.isGitRepo ? { available: setup.gitAvailable, off: !setup.gitAvailable } : null,
      preparation =
        !snoozed && ['missing', 'stale', 'failed', 'building'].includes(index.status)
          ? { state: index.status, busy: index.status === 'building' }
          : null;
    return git || preparation ? { path: path, load: '', git: git, index: preparation } : null;
  }
  async function startBrowse(path) {
    const receipt = await chatAction('projectBrowse', { path: path || '' });
    if (receipt === false) return false;
    CS.ppRoot = receipt.directory.current;
    CS.ppPick = null;
    render(true);
    return true;
  }
  A.wsRootBrowse = function () {
    A.popOpen(
      { pop: 'projPick', page: 'browse', mode: 'workspace-root' },
      document.querySelector('#workspace-roots [data-menu]'),
    );
    return startBrowse();
  };
  A.qsBrowseWorkspace = function (d, el) {
    CS.ppRoot = '';
    CS.ppPick = null;
    A.popOpen({ pop: 'projPick', page: 'browse', mode: 'showcase-workspace' }, el);
    return startBrowse(d.path).then(function (opened) {
      if (!opened && CS.pop?.mode === 'showcase-workspace') toast(tc('quickStart.showcase.error.browse'));
      return opened;
    });
  };
  const popPage = A.popPage;
  A.popPage = function (d) {
    if (CS.pop && CS.pop.kind === 'projPick' && d.v === 'browse') {
      // Turn the page now: a popup action that leaves the page unchanged counts as a pick and closes the popup.
      CS.pop.page = 'browse';
      render(true);
      return startBrowse();
    }
    if (popPage) return popPage(d);
  };
  api.on('sources:needed', function (diff) {
    diff.added.forEach(function (source) {
      if (source.indexOf('projectSetup:') === 0)
        settleHold(chatAction('cafeProjectPrepare', { path: source.slice(13), op: 'refresh' }));
      if (source.indexOf('projectDirectory:') === 0)
        settleHold(chatAction('projectDirectory', { path: source.slice(17) }));
    });
  });
  VM.chatPop = function () {
    const vm = pop();
    if (!CS.pop || CS.pop.kind !== 'projPick' || CS.pop.page !== 'browse') return vm;
    const picker = pickerData(),
      nodes = {};
    Object.entries(S.folds['tree:ppTree'] || {}).forEach(function (entry) {
      if (entry[1] && projectionNeeded) projectionNeeded.add('projectDirectory:' + entry[0]);
    });
    if (picker && picker.browse) {
      Object.keys(picker.directories).forEach(function (path) {
        nodes[path] = picker.directories[path].entries.map(function (entry) {
          return { name: entry.name, path: entry.path, dir: true, selected: CS.ppPick === entry.path, source: 'fs' };
        });
      });
      nodes[''] = nodes[picker.browse.current].concat(
        picker.drives.map(function (drive) {
          return { name: drive.label, path: drive.path, dir: true, source: 'drive' };
        }),
      );
    }
    const showcase = CS.pop.mode === 'showcase-workspace';
    const linking = CS.pop.mode === 'workspace-root' || showcase;
    const selected = CS.ppPick || (linking ? CS.ppRoot : '');
    const restriction = (picker && selected && (picker.directories[selected] || {}).projectRestriction) || '';
    return Object.assign({}, vm, {
      browse: {
        root: picker && picker.browse ? picker.browse.current : '',
        nodes: nodes,
        completions:
          picker && picker.completions.prefix === CS.f['pp-path']
            ? picker.completions.entries
                .filter(function (entry) {
                  return entry.isDirectory;
                })
                .map(function (entry) {
                  return { path: entry.path, name: entry.name };
                })
            : [],
        // a browsed folder the host says cannot become a project (the runtime folder): browse only
        restriction: restriction,
        noPick: !selected || !!restriction,
        linking: linking,
        useLabel: tc(
          showcase ? 'quickStart.showcase.useWorkspace' : linking ? 'wsFiles.addFolder' : 'composerPop.useFolder',
        ),
      },
    });
  };
  SET_AFTER['cs.ppRoot'] = function (path) {
    return startBrowse(path);
  };
  FORMS.cafePathGo = function () {
    return startBrowse(val('pp-path'));
  };
  INPUTS.cafePathComplete = function (e) {
    const prefix = e.target.value;
    CS.f['pp-path'] = prefix;
    return chatAction('cafePathComplete', { prefix: prefix, cwd: CS.ppRoot });
  };
  A.cafePathPick = async function (d) {
    if (!(await startBrowse(d.path))) return false;
    CS.ppRoot = CS.ppPick = CS.f['pp-path'] = d.path;
    CS.pathCompletions = [];
    S.folds['tree:ppTree'] = {};
    S.treeLoaded.ppTree = {};
    render(true);
  };

  A.cafeProjectClone = function (d) {
    dialog({
      kind: 'projectClone',
      args: { path: d.path },
      on: function () {
        return chatPort.action('cafeProjectClone', { path: d.path, gitCloneUrl: val('dlg-in') });
      },
    });
  };
  A.cafeProjectPrepare = function (d) {
    return chatAction('cafeProjectPrepare', d);
  };
  ['index:progress', 'index:complete', 'index:failed'].forEach(function (event) {
    api.on(event, function (data) {
      const picker = pickerData();
      if (picker && heldNeeded.has('projectSetup:' + data.projectPath))
        return chatAction('cafeProjectPrepare', { path: data.projectPath, op: 'refresh' });
    });
  });
  const composer = VM.chatComposer;
  VM.chatComposer = function () {
    const base = S.route === 'home' ? projectChat(projectChatData(), CS, chatDataSnapshot).chatComposer : composer(),
      model =
        S.route === 'home'
          ? Object.assign({}, base, {
              homePin: CS.homePin != null ? !!CS.homePin : !!base.homePin,
              input: Object.assign({}, base.input, {
                title: CS.homeTitle != null ? CS.homeTitle : (base.input && base.input.title) || '',
              }),
            })
          : base,
      data = projectChatData(),
      current = data.threadId === 'default' ? null : data.threads.find((thread) => thread.id === data.threadId),
      path = data.threadId === 'default' ? data.newProjectId : current?.projectPath;
    return Object.assign({}, model, {
      preflight: path && path !== 'default' ? cafeProjectVM(path, current?.projectUnavailable) : null,
    });
  };
  A.cafeUseFolder = async function () {
    if (CS.pop?.mode === 'showcase-workspace') {
      const path = CS.ppPick || CS.ppRoot;
      if (!path) return false;
      CS.pop = null;
      return A.qsSelectWorkspace({ path: path });
    }
    if (CS.pop?.mode === 'workspace-root') {
      const path = CS.ppPick || CS.ppRoot;
      if (!path) return false;
      const basename =
        path
          .replace(/[\\/]+$/, '')
          .split(/[\\/]/)
          .at(-1) || 'folder';
      const name =
        (basename.replace(/[^a-zA-Z0-9_-]+/g, '').slice(0, 40) || 'folder') + '-' + PLATFORM.uuid().slice(0, 8);
      if ((await chatAction('workspaceRootAdd', { path: path, name: name })) === false) return false;
    } else {
      await chatPort.action('newProject', { id: CS.ppPick });
    }
    CS.pop = null;
    render(true);
  };
  A.dirNew = async function (d) {
    const name = val('dlg-in');
    if (!name) return false;
    const r = await chatPort.action('projectMkdir', { path: d.p, name: name });
    CS.ppPick = r.createdPath;
    render(true);
    return true;
  };
}
