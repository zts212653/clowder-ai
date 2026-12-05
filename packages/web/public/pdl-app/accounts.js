/* Account settings use the existing account and native-login owners. */
'use strict';
const ACCOUNT_STATE = { accQ: '', accOpen: {}, accountSwitch: null, evOpen: {}, quota: {} };
function bindAccounts() {
  const st = ACCOUNT_STATE;
  S.accountFilter = 'all';
  let providers = [],
    selections = {},
    load = 'loading',
    readVersion = 0,
    timer;
  const accountTool = function (p) {
    return p.agy ? 'agy' : p.clientId === 'anthropic' ? 'claude' : 'codex';
  };
  const vendor = function (p) {
    return p.clientId === 'anthropic' ? 'Claude' : p.clientId === 'openai' ? 'Codex' : p.clientId || ''; // API-key accounts have no clientId
  };
  const account = function (id) {
    return providers.find(function (p) {
      return p.id === id;
    });
  };
  async function read() {
    const version = ++readVersion;
    // The directory and each family's selection are read on their own; a selection that fails only leaves its
    // members unknown (the last one read, or none).
    const tools = ['codex', 'claude', 'agy'],
      values = await Promise.allSettled(
        [api.get('/api/accounts')].concat(
          tools.map(function (tool) {
            return api.get('/api/accounts/' + tool + '/members');
          }),
        ),
      );
    if (version !== readVersion) return;
    if (values[0].status === 'fulfilled') providers = values[0].value.providers;
    tools.forEach(function (tool, i) {
      const v = values[i + 1];
      selections[tool] = v.status === 'fulfilled' ? v.value.selection : selections[tool] || { members: [] };
    });
    load = values[0].status === 'fulfilled' || load === '' ? '' : 'error';
    arm();
    await chatDataRender();
  }
  function arm() {
    clearTimeout(timer);
    if (!heldNeeded.has('accounts') || document.hidden) return;
    const pending = providers.some(function (p) {
      return p.codex && p.codex.attempt && ['preparing', 'queued', 'waiting'].indexOf(p.codex.attempt.state) >= 0;
    });
    if (!pending) return; // a login finishes in the browser outside: check while one is in progress
    timer = setTimeout(function () {
      settleHold(read());
    }, 2000);
  }
  function refreshOnReturn() {
    clearTimeout(timer);
    if (!document.hidden && heldNeeded.has('accounts')) settleHold(read());
  }
  document.addEventListener('visibilitychange', refreshOnReturn);
  document.defaultView?.addEventListener('focus', refreshOnReturn);
  // The sidebar quota pin preference: read when a projection shows it (a theme that draws the quota bars).
  let pin = null;
  async function readPin() {
    try {
      pin = await api.get('/api/config/quota-pin');
    } catch {
      pin = null;
    }
    await chatDataRender();
  }
  api.on('sources:needed', function (diff) {
    if (diff.removed.indexOf('accounts') >= 0) clearTimeout(timer);
    if (diff.added.indexOf('accounts') >= 0) {
      clearTimeout(timer);
      settleHold(read());
    }
    if (diff.added.indexOf('quotaPin') >= 0) settleHold(readPin());
  });
  PAGES.accounts = function () {
    return pdlView('page.accounts');
  };

  function accountUsers(p) {
    const tool = accountTool(p);
    return (
      p.clientId === 'openai' || p.clientId === 'anthropic' || p.agy
        ? selections[tool].members
        : chatRead('memberSettings').cats.map((m) => ({
            id: m.id,
            name: m.nickname || m.displayName,
            accountRef: m.accountRef,
            avatar: m.avatar,
            available: !m.roster || m.roster.available,
          }))
    ).filter((m) => m.accountRef === p.id);
  }
  // Remaining below this percentage is low (that item of the quota row is shown as a warning).
  const QUOTA_LOW = 20;
  // One reading shape for every family: { observedAt, items } (agy / kimi store just that; Codex adds a status).
  // When a window resets: its time; otherwise "Resets in 2h 5m" counted from the reading; "reset" has already reset.
  const QUOTA_UNIT = { d: 864e5, h: 36e5, m: 6e4, s: 1e3 };
  function quotaResetAt(x, at) {
    const text = (x.resetsText || '').trim(),
      t = Date.parse(x.resetsAt || '');
    if (/^reset$/i.test(text)) return at;
    if (Number.isFinite(t)) return t;
    let ms = 0,
      n = 0;
    const rest = text
      .replace(/^resets\s+in\s+/i, '')
      .replace(/(\d+(?:\.\d+)?)\s*(d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)\b/gi, function (all, v, u) {
        ms += parseFloat(v) * QUOTA_UNIT[u[0].toLowerCase()];
        n++;
        return '';
      });
    return n && !rest.replace(/[\s,]+/g, '') && at ? at + ms : null;
  }
  function accountQuotaData(o) {
    const ok = !o.status || o.status === 'ok',
      items = ok ? o.items : (o.lastSuccess || {}).items || [],
      at = o.lastSuccess ? o.lastSuccess.observedAt : o.observedAt;
    const left = function (x) {
      return Math.max(0, Math.min(100, x.percentKind === 'remaining' ? x.usedPercent : 100 - x.usedPercent));
    };
    return {
      items: items.map(function (x) {
        return {
          label: x.label,
          left: left(x),
          low: left(x) < QUOTA_LOW,
          pool: x.poolId || '',
          resetAt: quotaResetAt(x, at),
        };
      }),
      resets: items
        .map(function (x) {
          return x.resetsText || x.resetsAt;
        })
        .filter(Boolean),
      at: at,
      hasAt: ok || !!o.lastSuccess,
      out:
        ok &&
        items.some(function (x) {
          return left(x) === 0;
        }),
      fail: o.failure
        ? o.failure.kind
        : o.status === 'unsupported'
          ? 'unsupported'
          : o.status === 'unavailable'
            ? 'service_unreachable'
            : '',
    };
  }
  // Mirrors claudeQuotaWindows (packages/shared/src/claude-quota.ts): five_hour and seven_day are account-wide and keep the
  // newest reading; other windows stay per model. Left = (1 - utilization) * 100; a reading past its reset, 10 minutes old
  // or from the future is stale. Named windows carry their key (the theme names them); others show key and model.
  function claudeQuotaData(samples, fail) {
    const latest = {},
      now = api.now();
    Object.keys(samples).forEach(function (model) {
      const s = samples[model];
      Object.keys(s.windows).forEach(function (key) {
        const id = key === 'five_hour' || key === 'seven_day' ? key : model + ':' + key;
        if (!latest[id] || latest[id].observedAt <= s.observedAt)
          latest[id] = Object.assign({ key: key, model: model, observedAt: s.observedAt }, s.windows[key]);
      });
    });
    const ws = Object.values(latest).filter(function (w) {
      return w.utilization != null;
    });
    const named = function (w) {
      return (
        w.key === 'five_hour' ||
        w.key === 'seven_day' ||
        (w.key === 'seven_day_overage_included' && /fable/i.test(w.model))
      );
    };
    const stale = ws.some(function (w) {
      return (w.resetsAt != null && now >= w.resetsAt * 1000) || now - w.observedAt >= 600000 || w.observedAt > now;
    });
    const items = ws.map(function (w) {
      return {
        window: named(w) ? w.key : '',
        label: w.key + ' (' + w.model + ')',
        left: Math.round((1 - w.utilization) * 100),
        low: (1 - w.utilization) * 100 < QUOTA_LOW,
        resetAt: w.resetsAt != null ? w.resetsAt * 1000 : null,
      };
    });
    return {
      items: items,
      resets: ws
        .filter(function (w) {
          return w.resetsAt != null;
        })
        .map(function (w) {
          return { at: w.resetsAt * 1000 };
        }),
      at: Math.max.apply(
        null,
        ws.map(function (w) {
          return w.observedAt;
        }),
      ),
      hasAt: !!ws.length,
      // No switch menu when it runs out: that menu lists Codex accounts only.
      out: false,
      fail: fail || (stale ? 'stale' : ''),
    };
  }
  function codexIdentity(p) {
    if (p.codex?.status === 'ready') return p.codex.identity;
    if (p.codexLoginStatus === 'ready') return p.nativeLogin?.identity;
  }
  function quotaMatches(p, observation) {
    if (!observation || (!p.codex && !p.nativeLogin)) return true;
    const owner = observation.owner;
    if (!owner && observation.status !== 'ok' && !observation.lastSuccess) return true;
    const identity = codexIdentity(p);
    return (
      !!identity &&
      !!owner &&
      owner.accountRef === p.id &&
      owner.userId === identity.userId &&
      owner.workspaceId === identity.workspaceId
    );
  }
  function row(p) {
    const tool = accountTool(p),
      selection = selections[tool],
      users = accountUsers(p);
    const attempt = p.codex && p.codex.attempt,
      nativeLogin = p.agy || p.kimiManagedOAuth,
      nativeReady = p.agy ? ['ready', 'refreshable'].includes(p.agyLoginStatus) : p.kimiLoginReady,
      state =
        p.authType === 'api_key'
          ? p.hasApiKey
            ? 'key'
            : 'nokey'
          : nativeLogin
            ? nativeReady
              ? 'ready'
              : 'not_logged_in'
            : p.clientId === 'anthropic' && p.builtin
              ? 'cliManaged'
              : attempt && !['success', 'reused'].includes(attempt.state)
                ? attempt.state
                : p.codex
                  ? p.codex.status
                  : p.codexLoginStatus || p.claudeTokenStatus || p.kind;
    const open = !!st.accOpen[p.id],
      busy = attempt && ['preparing', 'queued', 'waiting'].indexOf(attempt.state) >= 0,
      kind = p.authType === 'api_key' ? 'key' : p.authType;
    const quotaData = quotaDataOf(p);
    const codexSource = !!(p.codex || p.nativeLogin);
    return {
      id: p.id,
      name: p.displayName,
      vendor: p.clientId,
      kind: kind,
      is: { [kind]: true },
      using: selection && selection.accountRef === p.id,
      builtin: !!p.builtin,
      managed: !!p.codex,
      sourceKind: p.codex ? 'managed' : p.nativeLogin ? 'native' : '',
      nativeIdentity: p.nativeLogin ? codexIdentity(p) : undefined,
      identityUnconfirmed: codexSource && !codexIdentity(p),
      renaming: S.renaming && S.renaming.entity === 'account' && S.renaming.id === p.id,
      agy: !!p.agy,
      agyState: p.agyLoginStatus,
      kimiManagedOAuth: !!p.kimiManagedOAuth,
      nativeLogin: !!nativeLogin,
      nativeLoginCommand: p.agy ? p.agyLoginCommand : p.kimiLoginCommand,
      state:
        {
          ready: 'ok',
          success: 'ok',
          reused: 'ok',
          waiting: 'login',
          queued: 'login',
          preparing: 'login',
          review: 'conflict',
          canceled: 'cancelled',
          interrupted: 'cancelled',
          failed: 'cancelled',
          timeout: 'cancelled',
          not_logged_in: 'none',
          saved: 'token',
        }[state] || state,
      loginState: attempt && attempt.state,
      terminalAvailable:
        !!p.codex &&
        !!attempt &&
        ['preparing', 'queued', 'waiting', 'failed', 'timeout', 'interrupted', 'canceled'].includes(attempt.state),
      projectId: p.googleCloud && p.googleCloud.projectId,
      activeUsers: users.filter((m) => m.available).length,
      usersCount: users.length,
      hasUsers: !!users.length,
      users: users.map(function (m) {
        return { id: m.id, name: m.name, avatar: m.avatar, available: m.available };
      }),
      email: (p.codex?.identity ?? p.nativeLogin?.identity)?.email,
      url: p.baseUrl,
      models: p.models,
      dir: p.codex && p.codex.credentialHome,
      open: open,
      quota:
        !!storedQuota(p) ||
        (p.authType === 'oauth' &&
          p.clientId === 'openai' &&
          (codexIdentity(p) || (p.quota && p.quota.status === 'unavailable') || !!st.quota[p.id])),
      quotaBusy: !!(st.quota[p.id] && st.quota[p.id].busy),
      quotaIdentityChanged:
        (!codexSource || !quotaData) && (!!st.quota[p.id]?.identityChanged || (!!p.quota && !quotaMatches(p, p.quota))),
      quotaData,
      hideInlineQuota: codexSource && !!quotaData?.fail,
      canSwitch:
        ((p.clientId === 'openai' && ((!p.codex && !p.nativeLogin) || !!codexIdentity(p))) ||
          p.clientId === 'anthropic' ||
          (!!p.agy && ['ready', 'refreshable'].includes(p.agyLoginStatus))) &&
        selection.accountRef !== p.id,
      loggingIn: !!busy || state === 'review',
      cancelled:
        !!p.codex &&
        ['not_prepared', 'canceled', 'interrupted', 'failed', 'timeout', 'not_logged_in'].indexOf(state) >= 0,
      conflict: state === 'review',
    };
  }
  VM.accounts = function () {
    if (projectionNeeded) projectionNeeded.add('accounts');
    const q = st.accQ.toLowerCase();
    const identities = new Map();
    const entries = providers.map((p) => ({ p, view: row(p), identity: codexIdentity(p) }));
    const byRef = new Map(entries.map((entry) => [entry.p.id, entry]));
    entries.forEach((entry) => {
      const { p, identity } = entry;
      if (p.clientId !== 'openai' || p.authType !== 'oauth' || !identity?.userId || !identity.workspaceId) return;
      const key = JSON.stringify([identity.userId, identity.workspaceId]);
      const sources = identities.get(key) || [];
      sources.push(entry.view);
      identities.set(key, sources);
      entry.sources = sources;
    });
    const providerCounts = {};
    providers.forEach((p) => {
      providerCounts[p.clientId] =
        (providerCounts[p.clientId] || 0) + accountUsers(p).filter((m) => m.available).length;
    });
    const sorted = providers
      .slice()
      .sort(
        (a, b) =>
          providerCounts[b.clientId] - providerCounts[a.clientId] ||
          (a.clientId || '').localeCompare(b.clientId || '') ||
          Number(!!byRef.get(b.id).view.using) - Number(!!byRef.get(a.id).view.using) ||
          a.displayName.localeCompare(b.displayName),
      );
    const seen = new Set();
    const directoryRows = sorted.flatMap((p) => {
      const { view, identity, sources } = byRef.get(p.id);
      if (!sources || sources.length < 2) return [view];
      if (seen.has(sources)) return [];
      seen.add(sources);
      const id = 'codex-sources:' + sources[0].id;
      const selected = sources.find((source) => source.using);
      const inUse = sources.filter((source) => source.activeUsers > 0);
      const selectedSource = inUse.length > 1 ? undefined : (inUse[0] ?? selected);
      return [
        {
          id,
          kind: 'oauth',
          vendor: view.vendor,
          name: identity.email || sources.find((source) => source.email)?.email || view.name,
          using: !!selected,
          sources,
          sourceCount: sources.length,
          selectedSource,
          quotaData: selectedSource?.quotaData?.fail ? null : selectedSource?.quotaData,
          open: !!st.accOpen[id],
        },
      ];
    });
    const matches = (item) =>
      [item.name, item.email, item.vendor, item.vendor === 'openai' ? 'Codex' : ''].some((value) =>
        value?.toLowerCase().includes(q),
      );
    const group = (kind) => {
      const items = directoryRows.filter(
        (item) => (item.kind === 'key') === (kind === 'key') && (matches(item) || item.sources?.some(matches)),
      );
      return { count: items.length, hasAny: !!items.length, items };
    };
    const counts = {
      all: directoryRows.length,
      key: directoryRows.filter((item) => item.kind === 'key').length,
      oauth: directoryRows.filter((item) => item.kind !== 'key').length,
    };
    const uses = new Map();
    Object.values(selections).forEach(function (selection) {
      selection.members.forEach(function (member) {
        if (member.accountRef) uses.set(member.accountRef, (uses.get(member.accountRef) || 0) + 1);
      });
    });
    return {
      directory: ['oauth', 'key'].map((kind) => ({
        kind,
        items: S.accountFilter === 'all' || S.accountFilter === kind ? group(kind).items : [],
      })),
      load: load,
      q: st.accQ,
      filter: S.accountFilter,
      counts: counts,
      mixed: uses.size > 1,
      mixedCount: uses.size,
      accountUse: Array.from(uses, function (entry) {
        const p = account(entry[0]);
        return {
          id: entry[0],
          name: p ? p.displayName : entry[0],
          nativeIdentity: p?.nativeLogin ? codexIdentity(p) : undefined,
          count: entry[1],
          using: Object.values(selections).some(function (selection) {
            return selection.accountRef === entry[0];
          }),
        };
      }),
      login: S.accountFilter === 'key' ? null : group('oauth'),
      keys: S.accountFilter === 'oauth' ? null : group('key'),
      legacy: null,
    };
  };
  INPUTS.accQ = function (e) {
    st.accQ = e.target.value;
    render(true);
  };
  ENT.account = {
    get: account,
    inline: 'acc-rn',
    rename: async function (p, value) {
      await chatPort.action('accountSave', { id: p.id, value: JSON.stringify({ displayName: value }) });
      await read();
    },
  };
  const rename = A.rename;
  A.rename = async function (d) {
    if (d.entity !== 'account' || d.v == null) return rename(d);
    try {
      await ENT.account.rename(account(d.id), d.v);
      S.renaming = null;
      render(true);
    } catch (error) {
      fieldErr('acc-rn', error.message);
    }
  };

  A.accOpen = function (d) {
    const p = d.id ? account(d.id) : null,
      mode = p ? (p.authType === 'oauth' ? 'oauth' : 'key') : d.v || 'oauth';
    let dd = {
      kind: 'acc',
      args: {
        edit: !!p,
        newAccount: !p,
        mode: mode,
        name: p && p.displayName,
        vendor: p ? p.clientId : 'openai',
        owner: p ? p.clientId : 'openai',
        url: p ? p.baseUrl : '',
        models: p && p.models ? p.models.slice() : [],
        env: Object.entries(p && p.envVars ? p.envVars : {}),
        loginVendors: [{ v: 'openai', label: 'openai' }],
        keyOwners: ['anthropic', 'openai', 'google', 'kimi', 'opencode', 'acp'].map(function (v) {
          return { v: v, label: v };
        }),
        loginCounter: { n: providers.length + 1 },
        urlPlaceholder: '',
      },
      on: async function () {
        const oauth = dd.panes.cur === 'oauth',
          body = {
            displayName: val(oauth ? 'acc-note' : 'acc-name'),
            clientId: val(oauth ? 'acc-vendor' : 'acc-owner'),
            authType: oauth ? 'oauth' : 'api_key',
          };
        if (!oauth) {
          body.baseUrl = val('acc-url');
          body.models = dd.fields.find(function (f) {
            return f.id === 'acc-models';
          }).chips.vals;
          const env = dd.fields.find(function (f) {
            return f.id === 'acc-env';
          });
          body.envVars = Object.fromEntries(
            env.env.rows.filter(function (r) {
              return r[0];
            }),
          );
          if (val('acc-key')) body.apiKey = val('acc-key');
        }
        if (p) await chatPort.action('accountSave', { id: p.id, value: JSON.stringify(body) });
        else {
          const created = await api.post('/api/accounts', {}, body);
          if (oauth)
            await api.post('/api/accounts/' + encodeURIComponent(created.profile.id) + '/codex/login/start', {}, {});
        }
        await read();
      },
    };
    dialog(dd);
    dd = S.dialog;
  };
  CHANGES.accVendorSet = function (e) {
    S.dialog.args.vendor = e.target.value;
  };
  CHANGES.accOwnerSet = function (e) {
    S.dialog.args.owner = e.target.value;
  };
  function openNativeLogin(d, agent) {
    const p = d.id ? account(d.id) : null;
    dialog({
      kind: agent,
      args: { name: p ? p.displayName : '' },
      on: async function () {
        const body = { displayName: val(agent + '-note').trim() };
        if (p) {
          await chatPort.action('accountSave', { id: p.id, value: JSON.stringify(body) });
          st.accOpen[p.id] = true;
        } else {
          const result = await api.post(
            '/api/accounts',
            {},
            Object.assign(body, {
              clientId: agent === 'agy' ? 'google' : 'kimi',
              authType: 'oauth',
              [agent + 'OAuth']: true,
            }),
          );
          st.accOpen[result.profile.id] = true;
        }
        await read();
      },
    });
  }
  A.agyOpen = function (d) {
    return openNativeLogin(d, 'agy');
  };
  A.kimiOpen = function (d) {
    return openNativeLogin(d, 'kimi');
  };
  A.nativeLoginRefresh = function () {
    return read();
  };
  A.tokenOpen = function (d) {
    const p = d.id ? account(d.id) : null;
    dialog({
      kind: 'token',
      args: { name: p && p.displayName },
      on: async function () {
        const body = {
          displayName: val('tk-note'),
          clientId: 'anthropic',
          authType: 'oauth',
          claudeToken: val('tk-token'),
        };
        if (p) await chatPort.action('accountSave', { id: p.id, value: JSON.stringify(body) });
        else await api.post('/api/accounts', {}, body);
        await read();
      },
    });
  };
  // The quota an account row shows; 执行 shows the same reading for the account a member uses.
  function quotaDataOf(p) {
    const fail = st.quota[p.id] && st.quota[p.id].fail;
    if (p.clientId === 'anthropic')
      return p.claudeQuota || fail ? claudeQuotaData(p.claudeQuota ? p.claudeQuota.samples : {}, fail) : null;
    if (storedQuota(p)) {
      const reading = p.agyQuota || p.kimiQuota;
      return reading
        ? Object.assign(accountQuotaData(reading), fail ? { fail: fail } : {})
        : fail
          ? { items: [], resets: [], fail: fail }
          : null;
    }
    const state = st.quota[p.id];
    const local = !state?.identityChanged && state?.observation;
    const observation = local && quotaMatches(p, local) ? local : p.quota;
    return observation && quotaMatches(p, observation) ? accountQuotaData(observation) : null;
  }
  // Members on a built-in login use the account its selection names; others the account set on the member.
  function memberAccountRef(id, own) {
    const picked = Object.values(selections)
      .flatMap(function (sel) {
        return sel.members;
      })
      .find(function (m) {
        return m.id === id;
      });
    return (picked && picked.accountRef) || own;
  }
  VM.memberQuota = function (id, own) {
    if (projectionNeeded) projectionNeeded.add('accounts');
    const p = account(memberAccountRef(id, own)),
      q = p && quotaDataOf(p);
    return q && q.items.length ? { account: p.displayName, items: q.items } : null;
  };
  // Quota pin: every signed-in account's reading (the same as its account row) and, per family, the least left among
  // the selected accounts. Which accounts count is the owner's choice (null = all); drawing it is a theme's choice.
  const QUOTA_FAMILIES = ['claude', 'codex', 'agy', 'kimi'];
  function quotaFamily(p) {
    if (p.authType !== 'oauth' || p.googleCloud) return '';
    if (p.agy) return 'agy';
    return { anthropic: p.baseUrl ? '' : 'claude', openai: 'codex', kimi: 'kimi' }[p.clientId] || '';
  }
  VM.quotaPin = function () {
    if (projectionNeeded) {
      projectionNeeded.add('accounts');
      projectionNeeded.add('quotaPin');
    }
    if (!pin) return { pinned: false, bars: [], accounts: [], selected: [], count: 0 };
    const all = providers.filter(quotaFamily).map(function (p) {
      const q = quotaDataOf(p);
      return {
        id: p.id,
        family: quotaFamily(p),
        name: p.displayName,
        inUse: accountUsers(p).length > 0,
        items: q ? q.items : [],
        canRefresh: !!storedQuota(p) || p.clientId === 'openai',
      };
    });
    const chosen =
      pin.selectedAccountRefs ||
      all.map(function (a) {
        return a.id;
      });
    all.forEach(function (a) {
      a.selected = chosen.indexOf(a.id) >= 0;
    });
    // A family's bar: the least left among its selected accounts in use, over windows that haven't reset yet; AGY's
    // bar is its Gemini pool (the other pool serves other models).
    const now = api.now();
    const bars = QUOTA_FAMILIES.map(function (f) {
      const left = all
        .filter(function (a) {
          return a.selected && a.inUse && a.family === f;
        })
        .reduce(function (m, a) {
          return a.items
            .filter(function (i) {
              return !(i.resetAt != null && i.resetAt <= now) && (f !== 'agy' || i.pool === 'agy-gemini');
            })
            .reduce(function (n, i) {
              return n == null || i.left < n ? i.left : n;
            }, m);
        }, null);
      return { family: f, left: left, has: left != null, low: left != null && left < QUOTA_LOW };
    });
    return {
      pinned: pin.pinned,
      bars: bars,
      accounts: all,
      selected: all.filter(function (a) {
        return a.selected;
      }),
      choosing: !!CS.quotaChoosing,
      count: chosen.length,
    };
  };
  A.quotaPinSet = async function (d) {
    pin = await api.post('/api/config/quota-pin', { method: 'PUT' }, d);
    await chatDataRender();
    return true;
  };
  A.quotaPinSelect = function (d) {
    return A.quotaPinSet({
      selectedAccountRefs: VM.quotaPin()
        .accounts.filter(function (a) {
          return a.selected !== (a.id === d.id);
        })
        .map(function (a) {
          return a.id;
        }),
    });
  };
  A.quotaPinRefresh = async function () {
    await Promise.all(
      VM.quotaPin()
        .selected.filter(function (a) {
          return a.canRefresh;
        })
        .map(function (a) {
          return A.accQuota({ k: a.id });
        }),
    );
    return true;
  };
  // Claude, agy and kimi: the account list carries the stored reading; reading again stores a new one and the list is
  // read again. A failed read keeps the last reading and names why.
  function storedQuota(p) {
    return p.clientId === 'anthropic'
      ? p.authType === 'oauth' && !p.baseUrl
        ? 'claude'
        : ''
      : p.agyQuotaReady
        ? 'agy'
        : p.kimiLoginReady
          ? 'kimi'
          : '';
  }
  async function readStoredQuota(p) {
    const state = (st.quota[p.id] = { busy: true });
    render(true);
    try {
      await api.post('/api/accounts/' + encodeURIComponent(p.id) + '/' + storedQuota(p) + '/quota', {}, {});
    } catch (error) {
      state.identityChanged = error.status === 409;
      state.fail =
        error.status === 409
          ? ''
          : error.message === 'claude_quota_owner_unknown'
            ? 'owner_unknown'
            : 'service_unreachable';
    }
    await read();
    state.busy = false;
    render(true);
  }
  // The account list's one refresh: every account whose usage can be read is read again.
  A.accQuotaAll = function () {
    return Promise.all(
      providers
        .filter(function (p) {
          return row(p).quota;
        })
        .map(function (p) {
          return A.accQuota({ k: p.id });
        }),
    );
  };
  A.accQuota = async function (d) {
    const p = account(d.k);
    if (storedQuota(p)) return readStoredQuota(p);
    const identity = codexIdentity(p),
      previous = (st.quota[p.id] && st.quota[p.id].observation) || p.quota;
    const state = (st.quota[p.id] = { busy: true });
    render(true);
    try {
      const receipt = await api.post(
        '/api/accounts/' + encodeURIComponent(p.id) + '/codex/quota',
        {},
        previous && previous.failure && previous.failure.kind === 'renewal_required' ? { renewExpired: true } : {},
      );
      await read();
      const current = account(p.id);
      const currentIdentity = current && codexIdentity(current);
      state.identityChanged =
        !current ||
        identity?.userId !== currentIdentity?.userId ||
        identity?.workspaceId !== currentIdentity?.workspaceId ||
        !quotaMatches(current, receipt.quota);
      if (!state.identityChanged) state.observation = receipt.quota;
    } catch (error) {
      if (error.status === 409) {
        state.identityChanged = true;
        await read();
      } else
        state.observation = {
          observedAt: Date.now(),
          status: 'unavailable',
          items: [],
          failure: { kind: 'service_unreachable' },
          owner: previous && previous.owner,
          lastSuccess:
            previous &&
            (previous.status === 'ok'
              ? { observedAt: previous.observedAt, items: previous.items }
              : previous.lastSuccess),
        };
    } finally {
      state.busy = false;
      render(true);
    }
  };
  async function login(p, op, terminal = false) {
    try {
      await api.post(
        '/api/accounts/' + encodeURIComponent(p.id) + '/codex/login/' + op,
        {},
        op === 'start' ? (terminal ? { terminal: true } : {}) : { attemptId: p.codex.attempt.id },
      );
      await read();
    } catch {}
  }
  A.accRelogin = function (d) {
    return login(account(d.id), 'start');
  };
  A.accLogin = function (d) {
    const p = account(d.k),
      attempt = p.codex.attempt;
    return login(
      p,
      d.v === 'cancel' ? 'cancel' : d.v !== 'terminal' && attempt && attempt.state === 'review' ? 'confirm' : 'start',
      d.v === 'terminal',
    );
  };
  A.accConflict = function (d) {
    return login(account(d.k), d.v === 'keep' ? 'create-new' : 'cancel');
  };
  async function preview(id, overrides, previousNativeIdentity) {
    const p = account(id),
      tool = accountTool(p);
    const nativeIdentity = previousNativeIdentity ?? (p.nativeLogin && codexIdentity(p));
    const binding = {
      scope: 'local',
      includeOverrides: overrides,
      ...(nativeIdentity && {
        expectedNativeIdentity: { userId: nativeIdentity.userId, workspaceId: nativeIdentity.workspaceId },
      }),
    };
    const state = (st.accountSwitch = {
      id: id,
      tool: tool,
      includeOverrides: overrides,
      nativeIdentity,
      binding,
      load: 'loading',
      busy: false,
    });
    // The dialog's OK commits this preview; a failed commit reopens it with the reason.
    dialog({
      kind: 'runtimeAccountSwitch',
      args: { name: nativeIdentity?.email ? p.displayName + ' · ' + nativeIdentity.email : p.displayName },
      on: function () {
        return commit(state);
      },
    });
    try {
      state.preview = await api.post(
        '/api/accounts/' + encodeURIComponent(id) + '/' + tool + '/binding/preview',
        {},
        binding,
      );
      state.load = '';
    } catch (error) {
      state.load = 'error';
      if (nativeIdentity && error.status === 409) await read();
    }
    render(true);
  }
  A.accSwitch = function (d) {
    const previous = d.retry && st.accountSwitch?.id === d.k ? st.accountSwitch : undefined;
    return preview(d.k, previous?.includeOverrides ?? false, previous?.nativeIdentity ?? d.nativeIdentity);
  };
  const toggle = A.toggle;
  A.toggle = function (d) {
    if (d.path === 'ss.accountSwitch.includeOverrides')
      return preview(st.accountSwitch.id, !st.accountSwitch.includeOverrides, st.accountSwitch.nativeIdentity);
    return toggle(d);
  };
  VM.accountSwitch = function () {
    if (projectionNeeded) projectionNeeded.add('accounts');
    const s = st.accountSwitch,
      p = s.preview;
    return {
      load: s.load,
      id: s.id,
      includeOverrides: s.includeOverrides,
      busy: s.busy,
      canCommit: !s.load && !s.busy && !!p.previewToken,
      targets: (p ? p.targets : []).map(function (x) {
        return { id: x.catId, title: x.name };
      }),
      exceptions: (p ? p.exceptions : []).map(function (x) {
        return { id: x.catId, title: x.name, sub: x.previousAccountName || x.previousAccountRef };
      }),
    };
  };
  async function commit(s) {
    if (s !== st.accountSwitch || s.load || !s.preview.previewToken) return false;
    s.busy = true;
    try {
      await api.post(
        '/api/accounts/' + encodeURIComponent(s.id) + '/' + s.tool + '/binding/commit',
        {},
        { ...s.binding, previewToken: s.preview.previewToken },
      );
      await chatPort.action('membersRead', {});
      await read();
    } finally {
      s.busy = false;
    }
  }
}
