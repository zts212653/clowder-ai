/* Sidebar data and commands; all rows, fields and dialogs use the copied declarations. */
'use strict';
let sidebarSnapshot;
let sidebarOwnerValue;
function receiveSidebar(next) {
  if (next === sidebarSnapshot) return { added: [], changed: [], removed: [], orderChanged: false, fields: [] };
  const diff = { added: [], changed: [], removed: [], orderChanged: false, fields: [] },
    previous = sidebarSnapshot,
    before = new Map(
      (previous ? previous.threads : []).map(function (t) {
        return [t.id, t];
      }),
    ),
    ids = new Set(
      next.threads.map(function (t) {
        return t.id;
      }),
    );
  const threads = next.threads.map(function (t) {
    const old = before.get(t.id);
    if (old === t || (old && chatDataEqual(old, t))) return old;
    (old ? diff.changed : diff.added).push(t.id);
    return t;
  });
  before.forEach(function (_, id) {
    if (!ids.has(id)) diff.removed.push(id);
  });
  diff.orderChanged =
    !previous ||
    previous.threads.length !== next.threads.length ||
    next.threads.some(function (t, i) {
      return t.id !== previous.threads[i].id;
    });
  const fields = {};
  Object.keys(next).forEach(function (key) {
    if (key === 'threads') return;
    const fieldDiff = { added: [], changed: [], removed: [], orderChanged: false, fields: [] };
    fields[key] = receiveProjectValue(previous && previous[key], next[key], 'sidebar.' + key, fieldDiff);
    if (!previous || previous[key] !== fields[key]) diff.fields.push(key);
  });
  if (diff.added.length || diff.changed.length || diff.removed.length || diff.orderChanged || diff.fields.length) {
    sidebarSnapshot = Object.assign({}, previous, { threads: threads });
    diff.fields.forEach(function (key) {
      sidebarSnapshot[key] = fields[key];
    });
    const o = sidebarSnapshot.owner;
    sidebarOwnerValue = o
      ? Object.assign({}, o, {
          classification: sidebarSnapshot.classification,
          unread: sidebarSnapshot.attention.filter(function (r) {
            return r.unreadCount > 0;
          }).length,
          runningThreadIds: Array.from(
            new Set(
              sidebarSnapshot.executions.map(function (e) {
                return e.threadId;
              }),
            ),
          ),
          preferences: Object.assign({}, o.preferences, {
            open: o.preferences.open || {},
          }),
        })
      : null;
  }
  return diff;
}
function pushSidebar(next) {
  const diff = receiveSidebar(next);
  if (diff.added.length || diff.changed.length || diff.removed.length || diff.orderChanged || diff.fields.length) {
    navStale();
    chatDataRender();
  }
  return diff;
}
function sidebarData() {
  if (projectionNeeded) projectionNeeded.add('sidebar');
  return sidebarSnapshot;
}
function sidebarOwner() {
  return sidebarOwnerValue;
}
// Feature-number searches share the same whole-word and backlog matches in both read sources.
function sidebarSearchCriteria(query) {
  const featureNumber = /^f\s*0*(0|[1-9]\d*)$/i;
  const text = query.trim().toLowerCase();
  const number = featureNumber.exec(text)?.[1];
  const titlePattern = number ? new RegExp('\\bf\\s*0*' + number + '\\b', 'i') : null;
  const backlogIds = number
    ? (chatDataSnapshot.project?.board?.items || [])
        .filter(function (item) {
          return item.tags?.some(function (tag) {
            return featureNumber.exec(tag)?.[1] === number;
          });
        })
        .map(function (item) {
          return item.id;
        })
    : [];
  return {
    number,
    backlogIds,
    matches: function (thread) {
      const title = thread.title || '';
      return titlePattern
        ? titlePattern.test(title) || backlogIds.includes(thread.backlogItemId)
        : (title + ' ' + thread.id + ' ' + thread.projectPath).toLowerCase().includes(text);
    },
  };
}
function sidebarSubmit(m) {
  const ids = Object.keys(m.sel).filter(function (id) {
    return m.sel[id];
  });
  return Promise.resolve(
    chatPort.action('sidebarGroupWrite', {
      value: JSON.stringify({
        action: 'organize',
        threadIds: ids,
        // The groups this change touches, as seen when the dialog opened: the destination and the groups of the chosen.
        expectedGroups: m.groups.filter(function (g) {
          return (
            g.id === CS.f['org-to'] ||
            g.threadIds.some(function (id) {
              return m.sel[id];
            })
          );
        }),
        ...(CS.f['org-to'] === 'new' ? { name: m.newName } : { groupId: CS.f['org-to'] }),
      }),
    }),
  ).then(function () {
    const group = sidebarOwner().preferences.groups.find(function (g) {
      return ids.every(function (id) {
        return g.threadIds.includes(id);
      });
    });
    CS.lastGid = group && group.id;
  });
}
async function sidebarModalOpen(d) {
  if (!d.matches && sidebarData().hasOlderThreads && (await chatAction('sidebarLoadEarlier')) === false) return;
  if (!sidebarOwner() && (await chatAction('sidebarRead')) === false) return;
  const groups = sidebarOwner().preferences.groups;
  CS.modal = {
    kind: d.v,
    id: d.id,
    gid: d.gid,
    sel: Object.fromEntries(
      (d.matches || []).map(function (row) {
        return [row.id, true];
      }),
    ),
    matches: d.matches,
    cats: [],
    messageIds: [],
    groups: groups.map(function (g) {
      return { id: g.id, threadIds: g.threadIds.slice() };
    }),
  };
  if (d.id) CS.modal.sel[d.id] = true;
  CS.f['org-to'] = d.gid || (groups[0] ? groups[0].id : '');
  CS.f['org-q'] = '';
  CS.f['org-name'] = '';
  CS.f['cl-q'] = '';
  render(true);
}
function bindSidebar() {
  const groupPrefs = store.get('sidebar-groups', {});
  // #DEF-003: project sections kept their open state only in the in-memory CS object, so a hard
  // reload expanded them again. Persist the same map the custom-group preferences already use.
  const projectOpenPrefs = store.get('sidebar-project-open', {});
  let savedGroupPrefs = JSON.stringify(groupPrefs);
  let savedProjectOpen = JSON.stringify(projectOpenPrefs);
  onRender(function () {
    const groups = JSON.stringify(groupPrefs);
    if (groups !== savedGroupPrefs) {
      store.set('sidebar-groups', groupPrefs);
      savedGroupPrefs = groups;
    }
    if (!CS.projOpen) return;
    const projects = JSON.stringify(CS.projOpen);
    if (projects !== savedProjectOpen) {
      store.set('sidebar-project-open', CS.projOpen);
      savedProjectOpen = projects;
    }
  });
  const owner = sidebarOwner;
  const groupKeys = ['recent', 'pinned', 'project', 'favorites', 'system'];
  const savedGroup = store.get('sidebar-group-mode', null);
  if (groupKeys.indexOf(savedGroup) >= 0) CS.group = savedGroup;
  SET_AFTER['cs.group'] = function (value) {
    if (groupKeys.indexOf(value) >= 0) store.set('sidebar-group-mode', value);
  };
  function row(t) {
    const data = sidebarData();
    const attention = data.attention.find(function (a) {
        return a.id === t.id;
      }),
      presence = attention && attention.presence,
      runs = chatDataSnapshot.chat.executions.filter(function (e) {
        return e.threadId === t.id;
      }),
      lastWho = (attention && attention.lastWho) || '';
    return {
      id: t.id,
      title: t.title,
      cur: t.id === data.threadId,
      pinned: !!t.pinned,
      fav: !!t.favorited,
      draft: chatDataSnapshot.chat.drafts[t.id],
      time: t.lastActiveAt,
      participants: t.participants,
      renaming: !!S.renaming && S.renaming.entity === 'thread' && S.renaming.id === t.id,
      // Who is running here, one entry per member (name + their colour's pulsing dot, rotating when several):
      // the live executions, or the sidebar's working presence before those are read.
      runs: (runs.length
        ? runs.map(function (e) {
            return { catId: e.catId, since: e.startedAt, finalizing: e.phase === 'finalizing' };
          })
        : presence && presence.status === 'working'
          ? (presence.cats || []).map(function (c) {
              return { catId: c, since: presence.activeSince, finalizing: (presence.finalizingCats || []).includes(c) };
            })
          : []
      )
        .filter(function (r, i, all) {
          return (
            all.findIndex(function (x) {
              return x.catId === r.catId;
            }) === i
          );
        })
        .map(function (r) {
          // Whole minutes (the row shows minutes), so the row only changes when what it shows does.
          return {
            who: r.catId,
            status: '',
            finalizing: r.finalizing,
            secs: r.since ? Math.max(0, Math.floor((Date.now() - r.since) / 60000)) * 60 : 0,
          };
        }),
      running: runs.length > 0 || (!!presence && presence.status === 'working'),
      failed: !!presence && presence.status === 'error',
      who: runs.length
        ? runs[0].catId
        : presence && presence.status === 'working'
          ? (presence.cats || [])[0] || ''
          : '',
      lastWho: lastWho,
      unread: attention ? attention.unreadCount : 0,
      pending: typeof inboxPendingCount === 'function' ? inboxPendingCount(t.id) : 0,
      at: !!attention && attention.hasUserMention,
      replied: !!presence && presence.status === 'done',
      status: presence ? presence.status : '',
      note: '',
      meta: [],
    };
  }
  function baseNav() {
    const data = sidebarData(),
      visible = data.threads.filter(function (t) {
        return (
          !t.deletedAt &&
          (!CS.tag || (CS.tag === '__none' ? !t.labels || !t.labels.length : (t.labels || []).includes(CS.tag)))
        );
      }),
      tests = {
        recent: function (t) {
          return t.id !== 'default';
        },
        pinned: function (t) {
          return t.pinned;
        },
        project: function (t) {
          return !t.systemKind && t.id !== 'default';
        },
        favorites: function (t) {
          return t.favorited;
        },
        system: function (t) {
          return t.systemKind;
        },
      },
      listed = tests[CS.group] ? visible.filter(tests[CS.group]) : visible,
      none = { empty: !!CS.tag && !listed.length };
    if (CS.group !== 'project')
      return {
        ...none,
        sections: [
          {
            key: CS.group,
            head: { kind: 'sec', n: listed.length },
            rows: listed.map(function (t) {
              return { ...row(t), hidePin: CS.group === 'pinned' };
            }),
          },
        ],
      };
    const projects = new Map(),
      pins = new Set(data.projectPins),
      names = new Map(data.projectNames),
      open = CS.projOpen || (CS.projOpen = Object.assign({}, projectOpenPrefs));
    // Restore a stored collapse for projects this boot has not seen yet; the live value wins.
    Object.keys(projectOpenPrefs).forEach(function (path) {
      if (open[path] === undefined) open[path] = projectOpenPrefs[path];
    });
    // A historical thread may have stored the default workspace's absolute path while newer ones
    // store 'default'. Both name the same physical workspace and must share one project group.
    const defaultPath = data.defaultWorkspace && data.defaultWorkspace.path;
    const normalizePath = function (value) {
      return String(value || '')
        .replace(/[\\/]+$/, '')
        .replace(/\\/g, '/')
        .toLowerCase();
    };
    const projectGroup = function (path) {
      if (!path || path === 'default') return 'default';
      return defaultPath && normalizePath(path) === normalizePath(defaultPath) ? 'default' : path;
    };
    listed.forEach(function (t) {
      const groupPath = projectGroup(t.projectPath);
      if (!projects.has(groupPath)) projects.set(groupPath, []);
      projects.get(groupPath).push(t);
      if (open[groupPath] === undefined) open[groupPath] = true;
    });
    const namesByPath = new Map(
      Array.from(projects.keys(), function (path) {
        const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
        const name = names.get(path) || (path === 'default' ? tc('chat.projectEmpty.true') : parts.at(-1) || path);
        return [path, name];
      }),
    );
    const nameCounts = new Map();
    namesByPath.forEach(function (name) {
      nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
    });
    return {
      ...none,
      sections: Array.from(projects)
        .sort(function (a, b) {
          return Number(pins.has(b[0])) - Number(pins.has(a[0]));
        })
        .map(function (entry) {
          const path = entry[0],
            list = entry[1],
            shortName = namesByPath.get(path),
            parent = path
              .replace(/[\\/]+$/, '')
              .split(/[\\/]/)
              .at(-2),
            name = nameCounts.get(shortName) > 1 ? shortName + ' · ' + (parent || path) : shortName;
          return {
            key: 'proj:' + path,
            override: open[path],
            rows: list.map(row),
            head: {
              kind: 'proj',
              id: path,
              path: path,
              name: name,
              fixed: pins.has(path),
              tip: path,
              open: open[path],
              n: list.length,
              add: { label: 'home' },
            },
          };
        }),
    };
  }
  function groups(o = owner()) {
    return o
      ? o.preferences.groups.map(function (g) {
          const p = groupPrefs[g.id] || {},
            anchor = 'group:' + g.id;
          return {
            id: g.id,
            name: g.name?.trim() || tc('chat.sidebar.grouping.unnamed'),
            ids: g.threadIds,
            open: p.open == null ? o.preferences.open[anchor] !== false : p.open,
            peek: p.peek == null ? (o.preferences.collapsedPeek || {})[anchor] === true : p.peek,
            sort:
              p.sort ||
              ((o.preferences.memberSort || {})[anchor] === 'running-first'
                ? 'running'
                : (o.preferences.memberSort || {})[anchor] || 'recent'),
          };
        })
      : [];
  }
  function labels() {
    const o = owner();
    return o
      ? o.labels.map(function (x) {
          return { id: x.id, name: x.name, tint: x.color };
        })
      : [];
  }
  function grouped(id) {
    return groups().find(function (g) {
      return g.ids.indexOf(id) >= 0;
    });
  }
  function command(value) {
    return chatPort.action('sidebarGroupWrite', { value: JSON.stringify(value) });
  }
  ENT.thread.inline = 'row-rename';
  A.renameCommit = function (d, el) {
    const r = S.renaming;
    if (r) return A.rename({ entity: r.entity, id: r.id, v: el.value });
  };
  FORMS.cafeRowRename = function () {
    const r = S.renaming;
    if (r) return A.rename({ entity: r.entity, id: r.id, v: val('row-rename') });
  };
  /* 待决行的可见语境：扫一遍 nav 段，按短标题分组；同名或空标题时在最前面补真实
     id 末 6 位，末 6 位仍撞则用完整 id，窄行省略时先保住区分符。 */
  function markPendingNav(sections) {
    const groups = new Map();
    (sections || []).forEach(function (section) {
      (section.rows || []).forEach(function (r) {
        if (!r || !r.pending) return;
        const title = Array.from(String(r.title == null ? '' : r.title).trim());
        r.pendingTitle = title.length > 20 ? title.slice(0, 20).join('') + '…' : title.join('');
        if (!groups.has(r.pendingTitle)) groups.set(r.pendingTitle, []);
        groups.get(r.pendingTitle).push(r);
      });
    });
    groups.forEach(function (list) {
      if (list.length === 1 && list[0].pendingTitle) return;
      const tails = new Map();
      list.forEach(function (r) {
        const tail = String(r.id == null ? '' : r.id).slice(-6);
        tails.set(tail, (tails.get(tail) || 0) + 1);
      });
      list.forEach(function (r) {
        const id = String(r.id == null ? '' : r.id);
        r.pendingRef = tails.get(id.slice(-6)) > 1 ? id : id.slice(-6);
      });
    });
  }
  VM.navThreads = function () {
    const data = sidebarData();
    if (data.load) return { load: data.load };
    const workspace = data.defaultWorkspace;
    if (data.readState === 'empty') return { readEmpty: true, sections: [], workspace };
    const stale = data.readState === 'stale',
      readNotice = stale ? tc('sidebarHistory.stale') : '',
      model = Object.assign({}, baseNav(), {
        workspace,
        group: CS.group,
        route: S.route,
        tag: CS.tag,
        stale,
        readNotice,
      }),
      o = owner();
    markPendingNav(model.sections);
    if (CS.group !== 'recent' || !o) return model;
    const groupRows = groups(o),
      groupedIds = new Set(
        groupRows.flatMap(function (g) {
          return g.ids;
        }),
      );
    const rows = model.sections.reduce(function (all, section) {
      return all.concat(section.rows);
    }, []);
    const rowsById = new Map(
      rows.map(function (r) {
        return [r.id, r];
      }),
    );
    const pinned = rows.filter(function (r) {
      return r.pinned && !groupedIds.has(r.id);
    });
    const sections = pinned.length
      ? [
          {
            key: 'pinned',
            head: { kind: 'sec', n: pinned.length },
            rows: pinned.map(function (r) {
              return { ...r, hidePin: true };
            }),
          },
        ]
      : [];
    groupRows.forEach(function (g) {
      // 同一 id 被重复输入时只保留一个可用目标；别的分组各自保留自己的入口。
      const seen = new Set();
      let list = g.ids
        .filter(function (id) {
          if (seen.has(id)) return false;
          seen.add(id);
          return true;
        })
        .map(function (id) {
          return rowsById.get(id);
        })
        .filter(Boolean);
      list = orderMembers(list, g.sort);
      const attentionRows = list
        .filter(function (r) {
          return (r.pending || 0) > 0 || !!r.at || (r.unread || 0) > 0;
        })
        .sort(function (a, b) {
          return (
            Number((b.pending || 0) > 0) - Number((a.pending || 0) > 0) ||
            Number(!!b.at) - Number(!!a.at) ||
            Number((b.unread || 0) > 0) - Number((a.unread || 0) > 0) ||
            b.time - a.time ||
            a.id.localeCompare(b.id)
          );
        });
      if (list.length)
        sections.push({
          key: 'grp:' + g.id,
          gid: g.id,
          collapsed: !g.open,
          rows: list,
          peek: g.peek ? attentionRows.slice(0, 3) : [],
          peekMore: g.peek ? Math.max(0, attentionRows.length - 3) : 0,
          head: {
            kind: 'group',
            id: g.id,
            name: g.name,
            n: list.length,
            attention: attentionRows.length,
            open: g.open,
            peek: g.peek,
            sort: g.sort,
          },
        });
    });
    const recent = rows.filter(function (r) {
      return !r.pinned && !groupedIds.has(r.id);
    });
    sections.push({
      key: 'recent',
      head: { kind: 'sec', n: recent.length },
      rows: recent,
    });
    return Object.assign({}, model, { sections: sections });
  };
  function orderMembers(rows, mode) {
    if (mode === 'manual') return rows;
    return rows.slice().sort(function (a, b) {
      return (
        (mode === 'running' ? Number(b.running) - Number(a.running) : 0) ||
        Number(b.pinned) - Number(a.pinned) ||
        b.time - a.time ||
        a.id.localeCompare(b.id)
      );
    });
  }
  VM.cafeNavShell = function () {
    const tag = labels().find(function (x) {
      return x.id === CS.tag;
    });
    const unread = owner()?.unread ?? 0;
    return {
      findOpen: !!CS.navFind,
      tagName: CS.tag === '__none' ? tc('threadRow.unassigned') : tag?.name || '',
      tag: CS.tag,
      route: S.route,
      group: CS.group,
      counts: Object.fromEntries(
        groupKeys.map(function (k) {
          return [
            k,
            sidebarData().threads.filter(function (t) {
              return (
                !t.deletedAt &&
                (k === 'pinned'
                  ? t.pinned
                  : k === 'favorites'
                    ? t.favorited
                    : k === 'system'
                      ? t.systemKind
                      : !t.systemKind && t.id !== 'default')
              );
            }).length,
          ];
        }),
      ),
      noTag: !CS.tag,
      hasTag: !!CS.tag,
      untaggedOn: CS.tag === '__none',
      untagged: sidebarData().threads.filter(function (t) {
        return !t.labels || !t.labels.length;
      }).length,
      tags: labels().map(function (t) {
        return {
          id: t.id,
          name: t.name,
          n: sidebarData().threads.filter(function (r) {
            return (r.labels || []).includes(t.id);
          }).length,
          on: CS.tag === t.id,
        };
      }),
      unread,
      markAllRead: sidebarData().hasOlderThreads
        ? tc('sidebarHistory.markAllRead')
        : unread
          ? tc('chat.sidebar.menu.markAllRead', unread)
          : '',
      unclassified: sidebarData().threads.filter(function (t) {
        return !t.deletedAt && !t.systemKind && !(t.labels || []).length;
      }).length,
      classifying: owner() && owner().classification.phase === 'generating',
      byProject: CS.group === 'project',
      hidden: CS.navHidden,
      trash: '',
    };
  };
  VM.cafeNavEarlier = function () {
    const { hasOlderThreads, olderThreadCount, loadingEarlier } = sidebarData();
    return hasOlderThreads ? { olderThreadCount, loadingEarlier } : null;
  };
  A.sidebarRetry = function () {
    return chatAction('sidebarRetry');
  };
  A.sidebarLoadEarlier = async function () {
    if ((await chatAction('sidebarLoadEarlier')) === false) toast(tc('common.dataError'));
  };

  A.cafeOrgView = function () {
    undoDrop();
    const group = groups().find(function (g) {
      return g.id === CS.lastGid;
    });
    if (group) {
      (groupPrefs[group.id] || (groupPrefs[group.id] = {})).open = true;
      pathSet('cs.group', 'recent');
      navStale();
      render(true);
      locateNode('gid', group.id, { at: 'start', ring: false });
    }
  };
  A.cafeSearchOrg = function () {
    return sidebarModalOpen({ v: 'org', matches: VM.navFind().items });
  };
  // a thread dropped on a section (to = group id, '' = no group) or on a row (target; after = below it in a manual group, onto an ungrouped row = a new group)
  A.cafeThreadMove = async function (d) {
    const from = grouped(d.id),
      target =
        d.target &&
        sidebarData().threads.find(function (t) {
          return t.id === d.target;
        }),
      destination = target
        ? grouped(target.id)
        : d.to &&
          groups().find(function (g) {
            return g.id === d.to;
          }),
      plain = CS.group !== 'recent';
    if (d.target === d.id) return;
    if (destination && from && from.id === destination.id) {
      if (plain) return;
      if (destination.sort !== 'manual' || !target) return;
      const ids = destination.ids.filter(function (id) {
          return id !== d.id;
        }),
        before = d.after === 'true' ? ids[ids.indexOf(target.id) + 1] : target.id;
      await command({
        action: 'move',
        groupId: destination.id,
        threadId: d.id,
        ...(before ? { beforeThreadId: before } : {}),
      });
    } else if (destination) {
      await command({ action: 'move', threadId: d.id, groupId: destination.id });
    } else if (target) {
      await command({ action: 'create', threadIds: [target.id, d.id] });
    } else if (from) {
      await command({ action: 'remove', groupId: from.id, threadId: d.id });
    } else return;
    navStale();
    render(true);
  };
  let searchTimer;
  let searchRequest;
  let remoteSearch = { q: '', items: [] };
  A.searchOpen = function (d, el) {
    if (CS.navFind && !(d && d.stay)) {
      CS.navFind = false;
      render(true);
      return;
    }
    if (!CS.navFind) CS.navQ = '';
    if (CS.navHidden) pathSet('cs.navHidden', false);
    if (window.innerWidth <= 960) S.navOpen = true;
    if (space() !== 'cafe') go(chatPort.threadId === 'default' ? 'home' : 'chat', { address: true });
    /* 折叠入口（侧栏收起时的搜索图标 / Ctrl+K）会随侧栏展开一起消失：先正常展开重画，再把 navFind
       锚到展开后真正的搜索按钮上，最后才打开弹窗。否则 popPush 会按 at: trigger 锚到正在消失的入口，
       重画后弹窗被连带收起，nav-q 也随之消失、焦点落空。 */
    if (!el || el.closest?.('[data-nav-collapsed-search]')) {
      if (!document.querySelector('.nav [data-act="searchOpen"]')) render(true);
      popAnchorAt('navFind', '.nav [data-act="searchOpen"]');
    }
    CS.navFind = true;
    render(true);
    focusField('nav-q');
  };
  VM.navFind = function () {
    const q = (CS.navQ || '').trim().slice(0, 200);
    const criteria = sidebarSearchCriteria(q);
    const hits = new Map(
      q
        ? sidebarData()
            .threads.filter(function (t) {
              return t.id !== 'default' && !t.deletedAt && !t.systemKind && criteria.matches(t);
            })
            .map(function (t) {
              return [t.id, t];
            })
        : [],
    );
    if (q && remoteSearch.q === q) {
      remoteSearch.items.forEach(function (t) {
        if (t.id !== 'default' && !t.deletedAt && !t.systemKind && !hits.has(t.id)) hits.set(t.id, t);
      });
    }
    return {
      q: CS.navQ || '',
      matches: hits.size,
      showItems: !!q && (hits.size > 0 || (!remoteSearch.loading && !remoteSearch.failed)),
      searching: !!q && remoteSearch.q === q && !!remoteSearch.loading,
      failed: !!q && remoteSearch.q === q && !!remoteSearch.failed,
      items: Array.from(hits.values(), function (t) {
        const path = t.projectPath && t.projectPath !== 'default' ? t.projectPath : '';
        return {
          id: t.id,
          title: t.title || tc('threadRow.name'),
          time: t.lastActiveAt,
          projectName: path
            ? path
                .replace(/[\\/]+$/, '')
                .split(/[\\/]/)
                .at(-1) || path
            : '',
        };
      }).sort(function (a, b) {
        return b.time - a.time;
      }),
    };
  };
  INPUTS.navQ = function (e) {
    CS.navQ = e.target.value;
    const q = CS.navQ.trim().slice(0, 200);
    clearTimeout(searchTimer);
    searchRequest?.abort();
    if (!q || !sidebarData().hasOlderThreads) {
      remoteSearch = { q: '', items: [] };
      render(true);
      return;
    }
    remoteSearch = { q, items: [], loading: true };
    render(true);
    searchTimer = setTimeout(async function () {
      if (!CS.navFind) return;
      const controller = new AbortController();
      searchRequest = controller;
      try {
        const criteria = sidebarSearchCriteria(q);
        // Keep each batch within the existing API's count and query length limits.
        const size = 32;
        const backlogQueries = Array.from({ length: Math.ceil(criteria.backlogIds.length / size) }, function (_, page) {
          return { backlogItemIds: criteria.backlogIds.slice(page * size, (page + 1) * size).join(',') };
        });
        const results = await Promise.all(
          [{ q: criteria.number || q }].concat(backlogQueries).map(function (params) {
            return chatPort.get('/api/threads', { view: 'sidebar', ...params }, { signal: controller.signal });
          }),
        );
        if (!controller.signal.aborted) {
          const items = results.flatMap(function (result) {
            return result.threads;
          });
          remoteSearch = { q, items: criteria.number ? items.filter(criteria.matches) : items };
        }
      } catch {
        if (!controller.signal.aborted) remoteSearch = { q, items: [], failed: true };
      }
      if (!controller.signal.aborted && CS.navFind) render(true);
    }, 180);
  };
  NAV_RESET.push(function () {
    CS.navFind = false;
    CS.navTags = false;
    clearTimeout(searchTimer);
    searchRequest?.abort();
  });
  A.navTagsToggle = function () {
    CS.navTags = !CS.navTags;
    if (CS.navTags) CS.navTagQ = '';
    render(true);
    if (CS.navTags) focusField('nav-tag-q');
  };
  INPUTS.navTagQ = function (e) {
    CS.navTagQ = e.target.value;
    render(true);
  };
  A.navTagPick = function (d) {
    pathSet('cs.tag', d.id && CS.tag !== d.id ? d.id : null);
    CS.navTags = false;
    render(true);
  };
  VM.navTags = function () {
    const model = VM.cafeNavShell(),
      q = (CS.navTagQ || '').trim().toLowerCase();
    const tags = model.tags
      .filter(function (tag) {
        return !q || tag.name.toLowerCase().includes(q);
      })
      .sort(function (a, b) {
        return Number(b.n > 0) - Number(a.n > 0) || a.name.localeCompare(b.name);
      });
    return {
      q: CS.navTagQ || '',
      items: (q
        ? []
        : [
            { id: '', name: tc('composerPop.options.allThreads'), on: model.noTag },
            { id: '__none', name: tc('chat.sidebar.tags.unclassifiedCount', model.untagged), on: model.untaggedOn },
          ]
      ).concat(
        tags.map(function (tag) {
          return { id: tag.id, name: tc('chat.tagCount', tag.name, tag.n), on: tag.on };
        }),
      ),
    };
  };
  A.locate = function () {
    const t = sidebarData().threads.find(function (t) {
      return t.id === sidebarData().threadId;
    });
    if (!t) return;
    const g = grouped(t.id);
    if (g) (groupPrefs[g.id] || (groupPrefs[g.id] = {})).open = true;
    if (CS.group === 'project') {
      const def = sidebarData().defaultWorkspace && sidebarData().defaultWorkspace.path;
      const norm = function (value) {
        return String(value || '')
          .replace(/[\\/]+$/, '')
          .replace(/\\/g, '/')
          .toLowerCase();
      };
      CS.projOpen[
        !t.projectPath || t.projectPath === 'default' || (def && norm(t.projectPath) === norm(def))
          ? 'default'
          : t.projectPath
      ] = true;
    }
    if (CS.tag && (CS.tag === '__none' ? (t.labels || []).length : !(t.labels || []).includes(CS.tag))) CS.tag = null;
    if (
      (CS.group === 'pinned' && !t.pinned) ||
      (CS.group === 'favorites' && !t.favorited) ||
      (CS.group === 'system' && !t.systemKind)
    )
      pathSet('cs.group', 'recent');
    if (window.innerWidth <= 960) S.navOpen = true;
    navStale();
    render(true);
    locateNode('tid', t.id);
  };
  ENT.group = {
    coll: groups,
    title: function () {
      return { kind: 'cafeGroupRename' };
    },
    rename: function (g, name) {
      return command({ action: 'rename', groupId: g.id, name: name }).then(function () {
        render(true);
      });
    },
    set: function (g, key, value) {
      const p = groupPrefs[g.id] || (groupPrefs[g.id] = {});
      p[key] = value;
      store.set('sidebar-groups', groupPrefs);
    },
    remove: async function (g) {
      for (const id of g.ids.slice(0, -1)) await command({ action: 'remove', groupId: g.id, threadId: id });
      render(true);
    },
  };
  ENT.grouped = {
    get: function (id) {
      return { id: id };
    },
    undo: ['remove'],
    undoText: function () {
      return tc('chat.group.remove.toast');
    },
    remove: async function (x) {
      await command({ action: 'remove', groupId: grouped(x.id).id, threadId: x.id });
      const receipt = owner().preferences.undo;
      return function () {
        return command(Object.assign({ action: 'undo' }, receipt));
      };
    },
  };

  A.sidebarReveal = function (d) {
    return chatAction('sidebarReveal', d);
  };
  ENT.proj.undo = ['false', 'remove'];
  ENT.proj.remove = async function (project) {
    const ids = await chatAction('sidebarArchive', { id: project.id });
    if (!ids?.length) return;
    if (ids.indexOf(chatPort.threadId) >= 0) await chatPort.action('thread', { id: 'default' });
    return function () {
      return chatPort.action('sidebarRestore', { value: JSON.stringify(ids) });
    };
  };
  let homeRequest = null;
  A.homeOpen = function (d) {
    homeRequest = { id: d.id === '__none' ? '' : d.id || '' };
    return A.newConversation();
  };
  onRender(function () {
    if (homeRequest && chatPort.threadId === 'default' && !chatRead('chatComposer').locked) {
      const intent = homeRequest;
      homeRequest = null;
      chatAction('newProject', intent);
    }
  });

  ENT.tag = {
    coll: labels,
    add: function (values) {
      return chatAction('sidebarLabelCreate', { name: values.v, color: val('tag-tint') });
    },
    confirm: function (x) {
      return { kind: 'tagDelete', args: { name: x.name } };
    },
    remove: function (x) {
      return chatPort.action('sidebarLabelDelete', { id: x.id }).then(function () {
        if (CS.tag === x.id) CS.tag = null;
      });
    },
  };

  A.cafeOrgNew = function (d) {
    const m = CS.modal;
    if (d.op === 'drop' && d.id && d.id !== 'new') return A.remove({ entity: 'group', id: d.id });
    if (d.op === 'set') {
      m.newName = d.v.trim();
      CS.f['org-to'] = 'new';
    } else {
      m.newName = null;
      CS.f['org-to'] = '';
    }
    render(true);
  };
  MODALS.tags = function () {
    return {
      vm: {
        tags: labels().map(function (l) {
          return {
            id: l.id,
            name: l.name,
            tint: l.color,
            n: sidebarData().threads.filter(function (t) {
              return (t.labels || []).includes(l.id);
            }).length,
          };
        }),
        tint: CS.f['tag-tint'],
      },
    };
  };
  MODALS.classify = function () {
    const q = (CS.f['cl-q'] || '').toLowerCase(),
      all = sidebarData().threads.filter(function (t) {
        return t.id !== 'default' && !t.deletedAt && !t.systemKind;
      }),
      state = owner().classification;
    return {
      vm: {
        un: all.filter(function (t) {
          return !(t.labels || []).length;
        }).length,
        q: CS.f['cl-q'],
        tint: CS.f['tag-tint'],
        tags: labels().map(function (l) {
          return { id: l.id, name: l.name, tint: l.color };
        }),
        phase: state.phase,
        load: state.phase === 'generating' ? 'loading' : state.error ? 'error' : '',
        error: state.error,
        suggestions: state.suggestions
          .filter(function (r) {
            return (
              !q ||
              all
                .find(function (t) {
                  return t.id === r.threadId;
                })
                .title.toLowerCase()
                .includes(q)
            );
          })
          .map(function (r) {
            return {
              id: r.threadId,
              ids: [r.threadId],
              title: all.find(function (t) {
                return t.id === r.threadId;
              }).title,
              accepted: r.accepted,
              labels: r.labels.map(function (id) {
                return {
                  label: id.startsWith('pending:')
                    ? id.slice(8)
                    : labels().find(function (l) {
                        return l.id === id;
                      }).name,
                  isNew: id.startsWith('pending:'),
                };
              }),
            };
          }),
        threads: all
          .filter(function (t) {
            return !q || (t.title + ' ' + t.id + ' ' + t.projectPath).toLowerCase().includes(q);
          })
          .map(function (t) {
            return {
              id: t.id,
              title: t.title,
              projectPath: t.projectPath,
              tags: labels().map(function (l) {
                return { threadId: t.id, id: l.id, name: l.name, on: (t.labels || []).includes(l.id) };
              }),
            };
          }),
      },
    };
  };
  MODALS.org = function (m) {
    const all =
        m.matches ||
        sidebarData().threads.filter(function (t) {
          return t.id !== 'default' && !t.deletedAt && !t.systemKind;
        }),
      opts = (m.newName ? [{ v: 'new', label: m.newName, pending: true }] : []).concat(
        groups().map(function (g) {
          return { v: g.id, label: g.name, pending: false };
        }),
      );
    if (
      CS.f['org-to'] &&
      !opts.some(function (o) {
        return o.v === CS.f['org-to'];
      })
    )
      CS.f['org-to'] = opts.length ? opts[0].v : '';
    const to = CS.f['org-to'],
      n = Object.keys(m.sel).filter(function (id) {
        return m.sel[id];
      }).length,
      q = (CS.f['org-q'] || '').toLowerCase();
    return {
      vm: {
        n: n,
        opts: opts,
        to: to,
        q: CS.f['org-q'],
        free: all
          .filter(function (t) {
            return !grouped(t.id);
          })
          .map(function (t) {
            return t.id;
          })
          .join(','),
        threads: all
          .filter(function (t) {
            return !q || t.title.toLowerCase().includes(q);
          })
          .map(function (t) {
            const g = grouped(t.id);
            return { id: t.id, title: t.title, group: g ? g.name : '', selected: !!m.sel[t.id] };
          }),
      },
      submitDisabled: !to || n < (to === 'new' ? 2 : 1),
      submit: sidebarSubmit,
    };
  };
  const tagDrafts = {};
  STATE_ROOTS.tid = function () {
    sidebarData().threads.forEach(function (t) {
      if (tagDrafts[t.id] && tagDrafts[t.id].source === t.labels) return;
      tagDrafts[t.id] = {
        source: t.labels,
        tags: Object.fromEntries(
          (t.labels || []).map(function (id) {
            return [id, true];
          }),
        ),
      };
    });
    return tagDrafts;
  };
  SET_AFTER['tid.{t}.tags'] = function (_, d) {
    return chatAction('sidebarLabels', {
      id: d.t,
      value: JSON.stringify(
        Object.keys(tagDrafts[d.t].tags).filter(function (id) {
          return tagDrafts[d.t].tags[id];
        }),
      ),
    });
  };
  A.sidebarTagPick = function (d) {
    const t = sidebarData().threads.find(function (x) {
        return x.id === d.id;
      }),
      ids = (t.labels || []).slice(),
      i = ids.indexOf(d.tag);
    if (i >= 0) ids.splice(i, 1);
    else ids.push(d.tag);
    return chatAction('sidebarLabels', { id: t.id, value: JSON.stringify(ids) });
  };
  ['clSuggest', 'clAccept', 'clDismiss'].forEach(function (name) {
    A[name] = function (d) {
      return chatAction(name, Object.assign({}, d, { ids: d.ids ? JSON.stringify(d.ids) : '' }));
    };
  });
  A.cafeAutoClassify = async function () {
    await sidebarModalOpen({ v: 'classify' });
    return A.clSuggest({});
  };
  const live = INPUTS.cafeLive;
  INPUTS.cafeLive = function (e) {
    if (['org-q', 'cl-q', 'hs-q'].indexOf(e.target.id) >= 0) {
      CS.f[e.target.id] = e.target.value;
      render(true);
    } else return live(e);
  };
  CHANGES.cafeSel = function (e) {
    CS.f[e.target.id] = e.target.value;
    render(true);
  };
}
