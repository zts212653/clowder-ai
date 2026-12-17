/* Member settings: real owner data and generic form controls; no React UI. */
'use strict';
function bindMembers() {
  const dshClientName = 'DeepSeek Harness（DSH Desktop）';
  let meta = null,
    failed = false, // the member list could not be read: its place says so instead of loading forever
    pending = null,
    refreshQueued = false,
    page = '',
    editor = null,
    access = 'all',
    tpl = 'blank';
  S.memberFilter = 'on';
  const model = function () {
    return chatRead('memberSettings');
  };
  const cats = function () {
    return model().cats;
  };
  const chatPop = VM.chatPop;
  let recipientClients = new Map();
  // `heldNeeded` belongs to the shared PDL chat scope; an isolated members context (a unit test or a
  // page that never loaded chat.js) has no demand set, so nothing is held there.
  function catalogHeld(source) {
    return typeof heldNeeded !== 'undefined' && heldNeeded.has(source);
  }
  // A model catalog is a Host probe, so only a surface that prints a model may demand one. The settings
  // pages keep the previously shown member page (and the composer's member picker) alive in the
  // projection; evaluating such a retained surface on an unrelated route must not ask the Host for
  // every member's catalog. A catalog already in hand still labels whatever is drawn.
  const memberModelRoutes = ['members', 'member', 'memberNew'];
  function memberModelsShown() {
    return memberModelRoutes.indexOf(S.route) >= 0;
  }
  // The composer popup is a member-selection surface only while the cafe space owns the screen. A
  // target/mention state retained across navigation is not a visible picker.
  function memberPickerShown(kind) {
    return (
      (kind === 'target' || kind === 'mention') && typeof routeSpace === 'function' && routeSpace(S.route) === 'cafe'
    );
  }
  VM.chatPop = function () {
    const pop = chatPop?.();
    const rows = pop?.kind === 'target' ? pop.members : pop?.kind === 'mention' ? pop.mentions : null;
    if (!rows?.length) return pop;
    const showsModels = memberPickerShown(pop.kind);
    if (pop.kind === 'target' && projectionNeeded) projectionNeeded.add('memberRecipientClients');
    const roster = new Map(cats().map((cat) => [cat.id, cat]));
    const items = rows.map(function (member) {
      const cat = roster.get(member.id);
      if (!cat) return member;
      const form = cat.form;
      const ref = form.acpAgentProvider;
      const state = ref
        ? catalogReadState(
            {
              ref,
              catId: cat.id,
              accountRef: form.accountRef || undefined,
              model: form.defaultModel || undefined,
              customStartup: !!(form.cliConfigArgs || []).length,
              refresh: false,
            },
            showsModels,
            catalogLaunch(form),
          )
        : meta && runtimeCatalogState(form, cat.id, undefined, showsModels);
      const preferences = memberDisplayPreferences(form, state);
      const breed = cat.breedDisplayName === member.name ? cat.name : cat.breedDisplayName;
      const modelStatus =
        state?.load === 'loading'
          ? 'loading'
          : state?.load === 'error' || preferences.catalog?.defaultModelStatus === 'unavailable'
            ? 'unavailable'
            : 'unreported';
      const label = modelCaption(
        preferences.model,
        preferences.modelLabel ||
          preferences.model ||
          tc(
            'composerPop.memberModel.' +
              (preferences.catalog?.message === 'model_catalog_not_configured' ? 'notConfigured' : modelStatus),
          ),
        preferences.effortLabel || preferences.effort,
      );
      if (pop.kind === 'mention') return { ...member, meta: [breed, label] };
      const client = recipientClients.get(ref) || cat.clientId;
      const carrier = cat.carrier && cat.carrier.toLowerCase() !== client?.toLowerCase() ? cat.carrier : '';
      return {
        ...member,
        full: [breed !== member.name && breed, member.name, [client, carrier].filter(Boolean).join(' / '), label]
          .filter(Boolean)
          .join(' · '),
      };
    });
    return pop.kind === 'mention'
      ? { ...pop, mentions: items, mention: { ...pop.mention, items } }
      : { ...pop, members: items };
  };
  async function act(name, args, element) {
    try {
      return await chatPort.action(name, args, element);
    } catch (error) {
      if (error.name === 'PdlReadError' && name !== 'memberSave') {
        meta = null;
        failed = true;
      }
      if (['runtime.readError', 'members.loadError', 'memberNew.templatesError'].indexOf(error.message) >= 0)
        throw Object.assign(new Error(tc(error.message)), { code: error.code });
      throw error;
    }
  }
  function read() {
    if (pending) return pending;
    const target = page,
      id = page.slice(8),
      readArgs = target === 'members:list' ? { includeRuntimeDetection: 'false' } : {};
    pending = settleHold(
      act('membersRead', readArgs)
        .then(async function (data) {
          if (id && id !== 'new' && id !== 'list') {
            const values = await Promise.all([
              act('settingsHooksRead', {}).catch(function () {
                return null;
              }),
              // a voice list that can't be read only leaves the pick empty (with a retry), not the page
              act('memberVoicesRead', {}).catch(function () {
                return null;
              }),
              act('memberCanonRead', { id: id }).catch(function () {
                return null;
              }),
            ]);
            data.voices = Array.isArray(values[1]) ? values[1] : null;
            data.canon = values[2];
            data.savedCheck =
              data.dshMembers && data.dshMembers.includes(id)
                ? await act('memberDshRead', { id: id, value: JSON.stringify(data.runtimes) })
                : null;
          }
          if (target === page) {
            meta = data;
            failed = false;
          }
        })
        .catch(function () {
          meta = null;
          failed = true;
        })
        .finally(function () {
          pending = null;
          if ((target !== page && page) || refreshQueued) {
            refreshQueued = false;
            read();
          }
          return chatDataRender();
        }),
    );
    return pending;
  }
  api.on('sources:needed', function (diff) {
    diff.added.forEach(function (key) {
      if (key.indexOf('members:') !== 0) return;
      page = key;
      read();
    });
  });
  api.on('cat-cafe:plugin-operation-changed', function (event) {
    if (!event?.pluginId) return;
    invalidatePluginCatalogs(event.pluginId);
    if (CS.pop?.kind === 'target') readRecipientClients();
    if (!page) return;
    if (pending) {
      refreshQueued = true;
      return;
    }
    settleHold(read());
  });
  // A comma list on the member form (the @ names, the specialty tags) as its items.
  function splitList(text) {
    return String(text || '')
      .split(',')
      .map(function (v) {
        return v.trim();
      })
      .filter(Boolean);
  }
  function draft() {
    if (!meta) return null;
    const id = S.route === 'memberNew' ? '' : S.param,
      key = id || 'new';
    if (!id && S.route !== 'memberNew') return null; // a member page names its member
    if (!editor || editor.key !== key) {
      const cat = id
        ? cats().find(function (cat) {
            return cat.id === id;
          })
        : null;
      if (id && !cat) return null;
      const strategy = meta.strategies.find(function (entry) {
        return entry.id === id;
      });
      const initialForm = pdlClone(cat ? cat.form : meta.blank);
      if (cat?.identityProtection?.kind !== 'builtin-cloud') bindPreferredPlugin(initialForm);
      const originalForm = pdlClone(initialForm);
      editor = {
        key: key,
        member: cat,
        saveState: 'idle',
        saveError: '',
        pendingWrite: null,
        id: id,
        revision: cat && cat.configurationRevision,
        form: initialForm,
        original: originalForm,
        shared: pdlClone(meta.codex),
        sharedOriginal: pdlClone(meta.codex),
        strategy: strategy ? pdlClone(strategy.form) : null,
        clients: {},
      };
      editor.strategyOriginal = pdlClone(editor.strategy);
      tpl = 'blank';
    }
    return editor;
  }
  function dirty() {
    return (
      !!editor &&
      (JSON.stringify(editor.form) !== JSON.stringify(editor.original) ||
        JSON.stringify(editor.shared) !== JSON.stringify(editor.sharedOriginal) ||
        JSON.stringify(editor.strategy) !== JSON.stringify(editor.strategyOriginal) ||
        (editor.clientKey && clientSettingsDirty(editor.clients[editor.clientKey])))
    );
  }
  formDraft('member', {
    dirty: dirty,
    drop: function () {
      editor = null;
    },
  });
  SET_AFTER['ss.draft'] = function () {
    editor = null;
  };
  SET_AFTER['ss.access'] = function (value) {
    access = value || 'all';
  };
  ['members', 'member', 'memberNew'].forEach(function (name) {
    PAGES[name] = function () {
      return pdlView('page.' + name);
    };
  });

  ENT.member = {
    get: function (id) {
      return cats().find(function (cat) {
        return cat.id === id;
      });
    },
    confirm: function (cat) {
      return {
        kind: 'memberDelete',
        args: { name: cat.nickname || cat.displayName || cat.name, handle: cat.mentionPatterns[0] || '' },
      };
    },
    remove: function (cat) {
      return act('memberDelete', { id: cat.id, expectedRevision: cat.configurationRevision });
    },
    after: function (_, op) {
      if (op === 'remove') {
        editor = null;
        go('members');
      }
    },
  };
  // A reload can interrupt the hand-off after the API has already saved the first members.
  // Reopen the welcome flow from the committed roster without replaying any member writes.
  let enteringWelcome = false;
  A.nativeWelcome = async function () {
    if (enteringWelcome) return;
    const members = cats().filter((cat) => !cat.roster || cat.roster.available);
    if (!members.length) return;
    enteringWelcome = true;
    render(true);
    try {
      await A.qsEnter({
        firstRun: true,
        from: 'members',
        cats: members.map((cat) => ({
          id: cat.id,
          name: cat.nickname || cat.displayName || cat.name,
          handle: cat.mentionPatterns?.[0],
          model: readableMemberModelLabel(cat.defaultModel),
          effort: cat.cli?.effort,
          speed: cat.cli?.serviceTier,
          carrier: cat.carrier,
          roleLabel: cat.roleDescription,
        })),
      });
    } finally {
      enteringWelcome = false;
      render(true);
    }
  };
  VM.members = function () {
    if (projectionNeeded) projectionNeeded.add('members:list');
    const source = model();
    if (!source) return null;
    // The member list is the settings landing screen. A plugin-backed catalog is one Host probe per
    // member, so the landing list names those members from stored data (or a catalog already in hand)
    // and never starts the probe; only the editor reads it. A runtime-backed row keeps its lightweight
    // runtime read. Off-route retained projections demand nothing.
    const showsModels = memberModelsShown();
    const projectsCatalog = function (form) {
      return showsModels && !form.acpAgentProvider;
    };
    const all = source.cats,
      enabled = function (c) {
        return !c.roster || c.roster.available;
      },
      on = all.filter(enabled),
      defaultCat = on.find((c) => c.isDefaultResponder)?.id || '',
      carrier = function (c) {
        return c.identityProtection && c.identityProtection.kind === 'builtin-cloud'
          ? 'cloud'
          : c.agyProfile
            ? 'agy'
            : c.carrier;
      },
      prefs = projectTeam().teamPreferences.filter(function (p) {
        return p.lifecycle === 'active';
      });
    return {
      showWelcome: chatRead('cafeHome').showWelcome,
      enteringWelcome,
      onOpts: on.map(function (c) {
        return c.id;
      }),
      load: meta ? '' : failed ? 'error' : 'loading',
      defaultCatOptions: on.map(function (c) {
        const { model } = memberPreferences(
          c.form,
          meta ? runtimeCatalogState(c.form, c.id, undefined, projectsCatalog(c.form)) : null,
        );
        return {
          id: c.id,
          name: c.nickname || c.displayName,
          model: savedDshMember(c.form, c.id) ? dshRouteLabel(model) : model,
        };
      }),
      preferences: prefs.map(function (p) {
        return {
          prefer: p.prefer
            .map(function (s) {
              return s.catId || s.providerId || s.poolId;
            })
            .join(', '),
          over: p.over
            .map(function (s) {
              return s.catId || s.providerId || s.poolId;
            })
            .join(', '),
          intent: p.appliesWhen.intent || '',
          eligibility: p.appliesWhen.requireEligible
            ? p.appliesWhen.requireEligible
                .map(function (s) {
                  return s.catId || s.providerId || s.poolId;
                })
                .join(', ')
            : '',
          version: p.version,
          reason: p.rationale,
          evidence: p.evidenceRefs.join(', '),
          stale: p.reviewAfter != null && p.reviewAfter <= Date.now(),
        };
      }),
      defaultCat,
      defaultHint: defaultCat ? '' : tc('members.defaultMissing'),
      counts: { all: all.length, on: on.length, off: all.length - on.length },
      filter: S.memberFilter,
      owner: { name: source.owner.name, tags: source.owner.mentionPatterns },
      prefsCount: prefs.length,
      access: access,
      stale: prefs.filter(function (p) {
        return p.reviewAfter != null && p.reviewAfter <= Date.now();
      }).length,
      rows: all
        .filter(function (c) {
          return (
            (S.memberFilter === 'all' || enabled(c) === (S.memberFilter === 'on')) &&
            (access === 'all' || carrier(c) === access)
          );
        })
        .map(function (c) {
          const preferences = memberDisplayPreferences(
              c.form,
              meta ? runtimeCatalogState(c.form, c.id, undefined, projectsCatalog(c.form)) : null,
            ),
            breed = c.breedDisplayName === (c.nickname || c.displayName) ? c.name : c.breedDisplayName,
            dsh = savedDshMember(c.form, c.id),
            account =
              meta &&
              meta.accounts.find(function (a) {
                return a.id === c.accountRef;
              });
          return {
            id: c.id,
            breed: c.breedDisplayName,
            client: c.clientId,
            via: c.carrier,
            accountName: account ? account.displayName : '',
            configurationSource: c.configurationSource,
            name: c.nickname || c.displayName,
            handle: c.mentionPatterns[0],
            // A stored DSH route is an opaque tuple; the card shows its readable form. `savedModel` keeps the
            // exact value the member stores, and the catalog label belongs to the hover card and settings page.
            model: dsh ? dshRouteLabel(preferences.model) : readableMemberModelLabel(preferences.model),
            savedModel: preferences.model,
            modelLabel: dsh ? dshRouteLabel(preferences.modelLabel) : readableMemberModelLabel(preferences.modelLabel),
            modelSource: preferences.modelSource,
            modelStatus: preferences.catalog && preferences.catalog.defaultModelStatus,
            modelLine: [breed, memberDisplayLine(preferences, c.form)].filter(Boolean).join(' · '),
            full: memberFullLabel(breed, c.nickname || c.displayName, memberDisplayLine(preferences, c.form)),
            ...memberTuning(preferences, savedDshMember(c.form, c.id), c.form),
            on: enabled(c),
            availability: projectMemberAvailability(c.id),
            cloud: carrier(c) === 'cloud',
          };
        }),
    };
  };
  CHANGES.accessFilter = function (e) {
    access = e.target.value;
    render(true);
  };
  CHANGES.umDefault = async function (e) {
    if (!e.target.value) return;
    try {
      await act('memberDefault', { id: e.target.value });
      render(true);
    } catch (error) {
      toast(error.message, null, 'danger');
      render(true);
    }
  };
  A.umOrder = async function (data) {
    return chatAction('umOrder', data);
  };
  const statusAction = A.setStatus;
  A.setStatus = function (data) {
    if (data.entity !== 'member') return statusAction(data);
    const cat = cats().find(function (cat) {
      return cat.id === data.id;
    });
    const next = data.v == null ? !!cat.roster && !cat.roster.available : data.v === true || data.v === 'true';
    // who is available changes the fixed-prompt estimate: read the settings again
    return chatAction('memberAvailable', { id: data.id, v: String(next) }).then(read);
  };

  function canFollowAccount(f) {
    return (
      ['openai', 'anthropic'].includes(f.clientId) &&
      f.carrier !== 'acp' &&
      f.configurationSource !== 'native_tool' &&
      !!f.accountRef
    );
  }
  const standaloneClaudeSdkAdapters = new Set([
    'plugin:official.agent-claude-code/claude-sdk',
    'plugin:local.agent-claude-code-sdk-candidate/claude-sdk',
  ]);
  function standaloneDeclaration(ref) {
    const libraries = meta?.libraries || [];
    for (const library of libraries) {
      const client = (library.clients || []).find((entry) => entry.ref === ref);
      if (client) return client;
    }
    const runtime = (meta?.runtimes || []).find((row) => row.id === ref);
    if (!runtime) return null;
    return {
      ref: runtime.id,
      clientId: runtime.clientId,
      carriers: runtime.memberCarriers || runtime.supportedCarriers || runtime.capabilities?.carriers,
      isFirstParty: runtime.isFirstParty === true,
    };
  }
  function isStandaloneClaudeSdkRole(form) {
    if (form.clientId !== 'anthropic' || form.carrier !== 'sdk') return false;
    if (standaloneClaudeSdkAdapters.has(form.acpAgentProvider)) return true;
    const declaration = standaloneDeclaration(form.acpAgentProvider);
    return Boolean(
      declaration?.isFirstParty === true &&
        declaration.clientId === form.clientId &&
        Array.isArray(declaration.carriers) &&
        declaration.carriers.includes('sdk'),
    );
  }
  function isStandaloneClaudeReadRole(form) {
    return isStandaloneClaudeSdkRole(form) && form.configurationSource !== 'native_tool';
  }
  function needsNativeClaudeApproval(state) {
    const { form, original } = state;
    return Boolean(
      state.id &&
        isStandaloneClaudeReadRole(original) &&
        isStandaloneClaudeSdkRole(form) &&
        form.configurationSource === 'native_tool' &&
        !form.accountRef.trim(),
    );
  }
  const officialDshAdapter = 'plugin:official.agent-dsh/dsh';
  const officialAgyAdapter = 'plugin:official.agent-agy/agy';
  function requestedAgyAdapterCarrier(form) {
    if (form.carrier !== 'acp') return;
    if (form.clientId === 'acp') return 'native';
    if (form.clientId === 'google' && form.agyAcpEnabled) return 'acp';
  }
  function selectedRuntime(form) {
    if (form.clientId === 'acp' && form.carrier === 'acp' && form.acpAgentProvider === officialDshAdapter)
      return meta.runtimes.find(
        (row) =>
          row.dshDesktop &&
          row.form?.acpAgentProvider === officialDshAdapter &&
          row.form.acpCommand === form.acpCommand,
      );
    if (form.clientId === 'acp' && form.agyAcpEnabled && form.acpAgentProvider === officialAgyAdapter)
      return meta.runtimes.find((row) => row.form?.acpAgentProvider === officialAgyAdapter);
    if (form.acpAgentProvider)
      return matchingPluginRuntimesFor(form.clientId, form.carrier).find((row) => row.id === form.acpAgentProvider);
    return meta.runtimes.find(function (row) {
      return (
        !runtimeCarriers(row) &&
        row.form?.clientId === form.clientId &&
        row.form.carrier === form.carrier &&
        (form.clientId !== 'google' || row.form.agyNativeEnabled === form.agyNativeEnabled) &&
        (form.carrier !== 'acp' ||
          (form.acpAgentProvider
            ? row.form.acpAgentProvider === form.acpAgentProvider
            : !row.form.acpAgentProvider &&
              row.form.acpCommand === form.acpCommand &&
              row.form.acpStartupArgs === form.acpStartupArgs &&
              (row.form.acpTransport || 'stdio') === (form.acpTransport || 'stdio')))
      );
    });
  }
  function savedDshBinding(state) {
    const f = state.form,
      original = state.original;
    return (
      meta.dshMembers?.includes(state.id) &&
      f.clientId === 'acp' &&
      f.carrier === 'acp' &&
      (f.acpAgentProvider || null) === (original.acpAgentProvider || null) &&
      f.acpCommand === original.acpCommand &&
      f.acpStartupArgs === original.acpStartupArgs &&
      f.acpTransport === original.acpTransport
    );
  }
  function dshRuntime() {
    const desktop = meta.runtimes.find((row) => row.dshDesktop && row.form?.acpAgentProvider === officialDshAdapter);
    if (meta.windowsPluginOnlyRouting) return desktop;
    return meta.runtimes.find((row) => row.dshDesktop && !row.form?.acpAgentProvider) ?? desktop;
  }
  function dshTemplate(form) {
    return (
      form.clientId === 'acp' &&
      form.carrier === 'acp' &&
      !form.acpAgentProvider &&
      form.acpCommand === 'dsh' &&
      form.acpStartupArgs === '--profile acp' &&
      dshRuntime()?.installed
    );
  }
  function isDshDraft(state, runtime = selectedRuntime(state.form)) {
    return runtime?.dshDesktop || savedDshBinding(state) || (!state.id && dshTemplate(state.form));
  }
  // A stored DSH route is an opaque ACP [provider, model] tuple. The page reads `模型 · provider` — the order the
  // settings fixture and every picker use — and the raw tuple never reaches a person. Must stay identical to
  // packages/web/src/lib/dsh-model-label.ts, which the React surfaces use; this runtime cannot import it.
  function dshRouteLabel(value, showPath = false) {
    if (value == null || value === '') return '';
    let route = value;
    if (typeof value === 'string') {
      if (value.trimStart().startsWith('{')) return tc('memberForm.runtime.savedModel');
      if (!value.trimStart().startsWith('[')) return value;
      try {
        route = JSON.parse(value);
      } catch {
        return tc('memberForm.runtime.savedModel');
      }
    }
    return Array.isArray(route) &&
      route.length === 2 &&
      route.every((part) => typeof part === 'string' && part.trim() && !/^[{\[]/.test(part.trimStart()))
      ? showPath
        ? route.join('/')
        : route[1] + ' · ' + route[0]
      : tc('memberForm.runtime.savedModel');
  }
  // Keep the catalog name and the actual route together. Never print an opaque ACP tuple.
  function modelCaption(id, label, effort) {
    const route = dshRouteLabel(id, true);
    const name = dshRouteLabel(label) || route;
    return [name, effort, route && !name.includes(route) && route].filter(Boolean).join(' · ');
  }
  // A catalog can group several native IDs under one display family. Show the actual local
  // variant in the caption and keep the selector's stored value unchanged.
  function nativeDefaultLabel(catalog, showRoute = false) {
    const id = catalog.defaultModel || '';
    let label = dshRouteLabel(catalog.defaultModelLabel || id);
    const effort = catalog.defaultEffortLabel;
    if (id.startsWith('[')) return modelCaption(id, label);
    if (effort && id.endsWith('-' + effort) && !label.endsWith('-' + effort)) {
      const variant = ' (' + effort[0].toUpperCase() + effort.slice(1) + ')';
      if (!label.toLowerCase().endsWith(variant.toLowerCase())) label += variant;
    }
    return showRoute ? modelCaption(id, label) : label;
  }
  // One display formatter for every member surface: `品种 · 名字 · 模型 思考强度`. A native_tool
  // member that stores no model still shows the resolved local default (or "follows local" when the
  // catalog has not arrived yet), never "未设置模型".
  // `projectMemberModelLabel` is installed by owner-projections.js in the app; keep a readable
  // fallback so the projection still works in isolation (tests / early boot) instead of throwing.
  function readableMemberModelLabel(value) {
    return typeof projectMemberModelLabel === 'function'
      ? projectMemberModelLabel(value)
      : dshRouteLabel(value) || value || '';
  }
  // A reload can land between the first write and its response. Keep only the team's reported
  // local defaults while the fresh catalog is loading. Never feed this caption into the editor or a save.
  function usesLocalDefaults(form) {
    return (
      form.configurationSource === 'native_tool' &&
      !form.accountRef &&
      (!form.defaultModel || !form.cliEffort) &&
      !form.cliConfigArgs?.length &&
      !Object.keys(form.env || {}).length &&
      (form.carrier !== 'acp' || (!form.acpStartupArgs && form.acpCommand === 'plugin-agent'))
    );
  }
  function memberDisplayPreferences(form, state) {
    const preferences = memberPreferences(form, state);
    const loading = state ? state.load === 'loading' : !meta && !failed;
    if (!loading || preferences.catalog || !usesLocalDefaults(form)) return preferences;
    let snapshot;
    try {
      snapshot = JSON.parse(sessionStorage.getItem('clowder:team-models'));
    } catch {
      return preferences;
    }
    if (
      !Array.isArray(snapshot?.models) ||
      typeof snapshot.at !== 'number' ||
      snapshot.owner !== chatPort.themeReadScope?.snapshot().ownerUserId
    )
      return preferences;
    const age = Date.now() - snapshot.at;
    if (age < 0 || age >= NATIVE_MODEL_CACHE_TTL) return preferences;
    const hint = snapshot.models.find(
      (item) =>
        item?.catId === form.catId &&
        item.ref === (form.acpAgentProvider || form.clientId) &&
        item.carrier === form.carrier,
    );
    if (
      !hint ||
      typeof hint.defaultModel !== 'string' ||
      typeof hint.defaultModelLabel !== 'string' ||
      typeof hint.defaultEffortLabel !== 'string'
    )
      return preferences;
    // Some clients require a saved model ID even when the user follows that model's local effort.
    if (form.defaultModel)
      return form.defaultModel === hint.defaultModel && hint.defaultEffortLabel
        ? { ...preferences, effortLabel: hint.defaultEffortLabel }
        : preferences;
    return {
      ...preferences,
      model: hint.defaultModel,
      modelLabel: nativeDefaultLabel(hint),
      effortLabel: preferences.effortLabel || hint.defaultEffortLabel,
    };
  }
  function memberDisplayLine(preferences, f) {
    const follows = f?.configurationSource === 'native_tool' && !f?.defaultModel;
    const model = modelCaption(preferences?.model, preferences?.modelLabel);
    const effort = preferences?.effortLabel || preferences?.effort || '';
    const line = [model || (follows ? tc('nativeSetup.followNative') : ''), effort].filter(Boolean).join(' ');
    return line && follows && model ? line + ' · ' + tc('nativeSetup.followsLocal') : line;
  }
  function memberFullLabel(breed, name, line) {
    return [breed !== name && breed, name, line].filter(Boolean).join(' · ');
  }
  function preferencesVM(cloud, f, catalogState, poolDefault, id, isDsh) {
    if (cloud) return null;
    const preferences = memberPreferences(f, catalogState, poolDefault);
    if (isDsh) preferences.modelLabel = dshRouteLabel(preferences.modelLabel);
    return Object.assign(preferences, memberTuning(preferences, savedDshMember(f, id), f));
  }
  // A tool-wide default effort or Fast describes the tool, not the member. Only DSH has such fleet defaults to
  // disown; every other client keeps reporting its own source, including an account-level one.
  function memberTuning(preferences, isDsh, f) {
    const memberEffort = preferences.effortSource === 'member';
    const owned = !isDsh || memberEffort;
    // Fast is a member-recorded request tier (`cli.serviceTier`). Only Codex OAuth can store one, so elsewhere a
    // value is legacy state, not an editable member setting. A missing value is neither Standard nor Fast.
    const memberFast = !!f?.codexSpeed;
    return {
      effortLabel: owned ? preferences.effortLabel : undefined,
      effortSource: owned ? preferences.effortSource : undefined,
      effortUnset: !memberEffort,
      fastKnown: memberFast,
      fastUnset: !memberFast,
    };
  }
  const catalogs = new Map();
  // The model a catalog is read for: the one the form had, then each committed model (change: blur, Enter, a picked
  // candidate) — typing alone doesn't read.
  const catalogModels = new WeakMap();
  function commitModel(f) {
    catalogModels.set(f, f.defaultModel);
  }
  // A typed model the catalog doesn't list has no catalog of its own: only following the tool or a listed model re-reads.
  function listedModel(f, id, runtime) {
    const resolvedRuntime = runtime || selectedRuntime(f);
    if (resolvedRuntime?.agyCarrier || resolvedRuntime?.agyCarriers?.includes(requestedAgyAdapterCarrier(f)))
      return true;
    const state = runtimeCatalogState(f, id, resolvedRuntime),
      catalog = state && state.value;
    return (
      !f.defaultModel ||
      (!!catalog &&
        catalog.models.some(function (m) {
          return m.value === f.defaultModel;
        }))
    );
  }
  function implicitPluginRef(clientId, carrier) {
    return meta?.implicitBindings?.find((entry) => entry.clientId === clientId && entry.carrier === carrier)?.ref;
  }
  function canClearPlugin(f) {
    return !meta.windowsPluginOnlyRouting || !implicitPluginRef(f.clientId, f.carrier);
  }
  function runtimeCarriers(row) {
    if (Array.isArray(row.memberCarriers) && row.memberCarriers.length) return row.memberCarriers;
    return row.memberCarrier ? [row.memberCarrier] : null;
  }
  function pluginRuntimeActive(row) {
    if (!row?.installed) return false;
    const ref = row.acp?.agentProvider || (row.id.startsWith('plugin:') ? row.id : '');
    const plugin = ref && S.plugins?.[ref.slice(7, ref.indexOf('/'))];
    return !plugin || (plugin.installed && plugin.on);
  }
  function matchingPluginRuntimesFor(clientId, carrier) {
    if (!meta || !Array.isArray(meta.runtimes)) return [];
    const strictFirstParty = meta.windowsPluginOnlyRouting && implicitPluginRef(clientId, carrier);
    return meta.runtimes.filter(function (row) {
      if (
        !pluginRuntimeActive(row) ||
        !row.id.startsWith('plugin:') ||
        row.clientId !== clientId ||
        (strictFirstParty && row.pluginProtocolVersion === 1 && !row.isFirstParty) ||
        (row.id === officialAgyAdapter && carrier === 'acp' && row.agyCarriers && !row.agyCarriers.includes('acp'))
      )
        return false;
      const carriers = runtimeCarriers(row);
      return carriers
        ? carriers.includes(carrier)
        : clientId === 'acp' && carrier === 'acp' && !!row.acp?.agentProvider;
    });
  }
  function bindPreferredPlugin(f) {
    if (f.acpAgentProvider === undefined) {
      const ref = implicitPluginRef(f.clientId, f.carrier);
      if (ref && matchingPluginRuntimesFor(f.clientId, f.carrier).some((row) => row.isFirstParty && row.id === ref))
        f.acpAgentProvider = ref;
    }
    if (f.clientId === 'google' && f.carrier === 'acp' && f.acpAgentProvider === officialAgyAdapter) {
      // The native plugin owns its read-only launcher. A personal profile requires a bound OAuth account.
      if (
        !f.agyAcpEnabled &&
        f.configurationSource === 'native_tool' &&
        !f.accountRef &&
        (!f.acpCommand || f.acpCommand === 'plugin-agent')
      ) {
        f.acpCommand = 'plugin-agent';
        return;
      }
      f.agyAcpEnabled = true;
      if (!f.acpCommand || f.acpCommand === 'plugin-agent') {
        f.acpCommand = 'agy';
        f.acpStartupArgs = 'acp';
      }
    }
  }
  // A member the host already identified as DSH keeps its own ACP runtime: its saved launch carries `--patch`,
  // so it can never match a template runtime by exact startup args.
  function savedDshMember(f, id) {
    return (
      !!id &&
      !!meta &&
      !!meta.dshMembers &&
      meta.dshMembers.indexOf(id) !== -1 &&
      f.clientId === 'acp' &&
      f.carrier === 'acp'
    );
  }
  function runtimeCatalogState(f = draft().form, id = draft().id, runtime = selectedRuntime(f), project = true) {
    const state = id && draft();
    const saved = state && f === state.form && savedDshBinding(state);
    const pluginBound = !!f.acpAgentProvider;
    if (
      pluginBound &&
      !meta.runtimes.some(
        (row) =>
          (row.id === f.acpAgentProvider || row.acp?.agentProvider === f.acpAgentProvider) && pluginRuntimeActive(row),
      )
    )
      return null;
    // The official DSH adapter is the one binding whose catalog must match the member's own Desktop; every other
    // declarative plugin keeps its own `ref` catalog contract below.
    const dshBound = f.acpAgentProvider === 'plugin:official.agent-dsh/dsh';
    // The catalog source must be the same identity a save uses: the official DSH adapter must carry the member's
    // binding and its saved launch, so a same-ref Desktop at another path is not offered. A native member may read
    // the discovered Desktop; never borrow a same-command Desktop for a plugin member.
    const desktop =
      !f.accountRef &&
      f.configurationSource === 'native_tool' &&
      (!dshBound && runtime?.dshDesktop
        ? runtime
        : meta.runtimes.find(
            (row) =>
              row.dshDesktop &&
              row.installed &&
              (dshBound
                ? ((row.acp && row.acp.agentProvider) || (row.form && row.form.acpAgentProvider) || null) ===
                    f.acpAgentProvider && row.acp?.command === f.acpCommand
                : !row.acp?.agentProvider && (dshTemplate(f) || (saved && row.form.acpCommand === f.acpCommand))),
          ));
    if (desktop && !desktop.installed) return null;
    // The bound official DSH adapter is not discovered: keep the stored readable value and offer no foreign
    // candidates. Other declarative plugins keep their own ref catalog below.
    if (dshBound && !desktop) return null;
    if (!runtime && !pluginBound && !desktop && !savedDshMember(f, id)) return null;
    // Manual or draft entries are not discovered tools: their models are entered by hand, nothing to read.
    if (!pluginBound && /^(manual|draft):/.test(runtime?.id)) return null;
    if (!catalogModels.has(f)) commitModel(f);
    const memberDsh = !desktop && savedDshMember(f, id);
    // A plugin-backed Desktop adapter reads the same plugin catalog/options contract as the
    // settings page; only a native Desktop without a plugin ref falls back to the runtime probe.
    const desktopRef = desktop && (desktop.acp?.agentProvider || (desktop.id.startsWith('plugin:') ? desktop.id : ''));
    const request = desktop
      ? desktopRef
        ? {
            ref: desktopRef,
            catId: id || undefined,
            accountRef: f.accountRef || undefined,
            model: catalogModels.get(f) || undefined,
            refresh: false,
          }
        : { runtimeId: desktop.discoveredId || desktop.id, dshDesktop: true, refresh: false }
      : Object.assign(
          f.acpAgentProvider
            ? { ref: f.acpAgentProvider, catId: id || undefined }
            : { runtimeId: memberDsh ? 'acp:' + id : runtime.id, catId: id || undefined },
          {
            accountRef: f.accountRef || undefined,
            model: catalogModels.get(f) || undefined,
            // A DSH member's launch args are managed by the Desktop patch, not typed by hand: never "custom".
            customStartup: memberDsh ? false : !!(f.cliConfigArgs || []).length,
            refresh: false,
          },
        );
    return catalogReadState(request, project, catalogLaunch(f));
  }
  // A catalog answer belongs to one owner, adapter, account, member, model and launch context. A
  // recent success is reused while switching surfaces; any context change, an explicit recheck or a
  // plugin operation on that adapter is a new Host probe. Failures are never cached and the map is
  // bounded, so a long-lived page cannot accumulate catalog states.
  const CATALOG_TTL_MS = 30_000;
  const CATALOG_LIMIT = 32;
  let catalogOwner = null;
  function catalogLaunch(f) {
    return [f.carrier || '', f.acpCommand || '', f.acpStartupArgs || '', (f.cliConfigArgs || []).join('\u0000')].join(
      '\u0001',
    );
  }
  // The owner and launch args are local scope only: they are not part of the Host request body.
  function catalogKey(request, launch) {
    return JSON.stringify([catalogOwner, launch || '', request]);
  }
  function pruneCatalogs() {
    // A visible row may be waiting for sources:needed even before its request starts.
    const now = Date.now();
    catalogs.forEach(function (state, key) {
      const source = 'memberCatalog:' + key;
      if (state.pending || catalogHeld(source) || projectionNeeded?.has(source)) return;
      if (catalogs.size >= CATALOG_LIMIT || now - state.at >= CATALOG_TTL_MS) catalogs.delete(key);
    });
  }
  function readCatalog(state, refresh) {
    // An explicit recheck always reaches the Host, even past a plain read still in flight.
    if (state.pending && !refresh) return;
    const seq = ++state.seq;
    state.pending = true;
    if (refresh || !state.value) state.load = 'loading';
    settleHold(
      act('memberRuntimeModels', {
        value: JSON.stringify(refresh ? Object.assign({}, state.request, { refresh: true }) : state.request),
      })
        .then(
          function (value) {
            // A late plain read must not overwrite a newer explicit recheck.
            if (state.seq !== seq) return;
            state.value = value;
            state.at = Date.now();
            state.load = '';
          },
          function () {
            if (state.seq !== seq) return;
            // A failed probe is never a cached answer; a previous success stays on screen.
            state.load = state.value ? '' : 'error';
          },
        )
        .finally(function () {
          if (state.seq === seq) state.pending = false;
          return chatDataRender();
        }),
    );
  }
  function catalogReadState(request, project, launch) {
    const owner = typeof chatPort === 'undefined' ? '' : chatPort.themeReadScope?.snapshot?.()?.ownerUserId || '';
    if (owner !== catalogOwner) {
      catalogOwner = owner;
      catalogs.clear();
    }
    const key = catalogKey(request, launch);
    if (!catalogs.has(key)) {
      if (project === false) return null;
      pruneCatalogs();
      catalogs.set(key, {
        request: request,
        load: 'loading',
        value: null,
        at: 0,
        seq: 0,
        pending: false,
      });
    }
    if (project !== false && projectionNeeded) projectionNeeded.add('memberCatalog:' + key);
    return catalogs.get(key);
  }
  // A changed/installed plugin invalidates only the catalogs read for that adapter.
  function invalidatePluginCatalogs(pluginId) {
    catalogs.forEach(function (state, key) {
      const ref = state.request && state.request.ref;
      if (typeof ref === 'string' && (ref === 'plugin:' + pluginId || ref.indexOf('plugin:' + pluginId + '/') === 0)) {
        catalogs.delete(key);
        if (typeof heldNeeded !== 'undefined') heldNeeded.delete('memberCatalog:' + key);
      }
    });
  }
  function readRecipientClients() {
    settleHold(
      api
        .get('/api/agent-providers')
        .then(
          function ({ libraries }) {
            recipientClients = new Map(
              libraries.flatMap((library) => library.clients.map(({ ref, name }) => [ref, name])),
            );
          },
          function () {
            recipientClients = new Map();
          },
        )
        .finally(chatDataRender),
    );
  }
  // Refresh: read the current catalog again past the server's cache; the list on screen stays until it arrives.
  A.memberCatalogRefresh = function () {
    const state = runtimeCatalogState();
    if (!state) return read();
    readCatalog(state, true);
    render(true);
  };
  api.on('sources:needed', function (diff) {
    if (diff.added.includes('memberRecipientClients')) readRecipientClients();
    diff.added
      .filter(function (key) {
        return key.indexOf('memberCatalog:') === 0;
      })
      .forEach(function (key) {
        const state = catalogs.get(key.slice('memberCatalog:'.length));
        if (!state || state.pending) return;
        // A recent success is reused; a different context or an explicit recheck still reaches the Host.
        if (state.value && state.load === '' && Date.now() - state.at < CATALOG_TTL_MS) return;
        readCatalog(state, false);
      });
  });
  function memberPreferences(f, catalogState, poolDefault) {
    let catalog = catalogState && catalogState.value;
    const account =
      meta &&
      meta.accounts.find(function (a) {
        return a.id === f.accountRef;
      });
    if (
      (!catalog || !catalog.models.length) &&
      f.configurationSource === 'managed_account' &&
      account &&
      account.models &&
      account.models.length
    )
      catalog = Object.assign({}, catalog, {
        status: catalog ? catalog.status : 'configured',
        models: account.models.map(function (value) {
          return { value: value, label: value };
        }),
      });
    if (!catalog)
      return {
        catalog: null,
        catalogLoading: !!catalogState && catalogState.load === 'loading',
        catalogRead: !!catalogState,
        acpMaxDefault: poolDefault,
        model: f.defaultModel,
        // Without a catalog the stored route is still readable; the raw tuple stays only in `model`.
        modelLabel: dshRouteLabel(f.defaultModel),
        modelSource: f.defaultModel ? 'member' : undefined,
        // The catalog only supplies effort labels and selectable options; a stored value is evidence on its own,
        // so an explicit cli.effort must still read as the member's own even when no catalog arrived.
        effortLabel: f.cliEffort || undefined,
        effortSource: f.cliEffort ? 'member' : undefined,
      };
    const model = f.defaultModel || catalog.defaultModel;
    const selected = catalog.models.find((m) => m.value === model);
    const selectedEffort = catalog.selectedEffort !== undefined && catalog.selectedModel === model;
    const catalogModel = catalog.selectedModel || catalog.defaultModel;
    const choices = selected?.efforts ?? (!catalogModel || catalogModel === model ? catalog.effortOptions : undefined);
    const efforts = choices?.length ? choices : undefined;
    const effortOption =
      efforts &&
      efforts.find(function (e) {
        return e.value === f.cliEffort;
      });
    return {
      catalog: catalog,
      catalogLoading: catalogState ? catalogState.load === 'loading' : !!pending,
      catalogRead: true,
      acpMaxDefault: poolDefault,
      selectedModel: selected,
      model: f.defaultModel || catalog.defaultModel,
      effort: f.cliEffort || (selectedEffort ? catalog.selectedEffort : catalog.defaultEffort),
      modelLabel: selected
        ? selected.label
        : f.defaultModel
          ? dshRouteLabel(f.defaultModel)
          : nativeDefaultLabel(catalog),
      effortLabel: effortOption
        ? effortOption.label
        : f.cliEffort ||
          (selectedEffort
            ? catalog.selectedEffortLabel || catalog.selectedEffort
            : catalog.defaultEffortLabel || catalog.defaultEffort),
      modelSource: f.defaultModel ? 'member' : catalog.defaultModelSource,
      effortSource: f.cliEffort
        ? 'member'
        : selectedEffort
          ? catalog.selectedEffortSource
          : catalog.defaultEffortSource,
      efforts: efforts,
      invalidEffort:
        !!f.cliEffort &&
        !!efforts &&
        efforts.length > 0 &&
        !efforts.some(function (e) {
          return e.value === f.cliEffort;
        }),
    };
  }
  function memberRuntimeVM(f) {
    const raw = placementData(),
      hooks = raw.hooks,
      result = raw.connections[[f.clientId, f.accountRef, f.defaultModel].join(':')];
    return {
      hooks: {
        status: hooks ? hooks.status : 'loading',
        error: raw.hooksError,
        targets: hooks ? hooks.targets : [],
        canSync: !!hooks && !raw.hooksError && ['missing', 'stale', 'error'].includes(hooks.status),
      },
      canTest:
        !!f.accountRef &&
        meta.clients.some(function (c) {
          return c.id === f.clientId;
        }),
      savedCheck: meta.savedCheck
        ? Object.assign({}, meta.savedCheck, {
            toolIssues: meta.savedCheck.toolIssues || (meta.savedCheck.fact && meta.savedCheck.fact.toolIssues) || [],
          })
        : null,
      checkBusy: !!meta.checkBusy,
      connection: result
        ? { status: result.skipped ? 'skipped' : result.ok ? 'ok' : 'error', tip: result.error || result.message }
        : null,
    };
  }
  async function dshCheck(run) {
    const state = draft();
    meta.checkBusy = true;
    if (run) meta.savedCheck = { state: 'checking', toolIssues: [] };
    render(true);
    try {
      meta.savedCheck = await act(run ? 'memberDshCheck' : 'memberDshRead', {
        id: state.id,
        expectedRevision: state.revision || '',
        value: JSON.stringify(meta.runtimes),
      });
    } finally {
      meta.checkBusy = false;
      render(true);
    }
  }
  A.memberDshCheck = function () {
    return dshCheck(true);
  };
  A.memberDshRefresh = function () {
    return dshCheck(false);
  };
  A.memberConnection = function () {
    const f = draft().form;
    return chatAction('settingsMemberConnection', {
      key: [f.clientId, f.accountRef, f.defaultModel].join(':'),
      value: JSON.stringify({ profileId: f.accountRef, clientId: f.clientId, model: f.defaultModel }),
    });
  };
  const memberFields = {
    breed: 'name',
    name: 'nickname',
    suffix: 'variantLabel',
    role: 'roleDescription',
    avatarPath: 'avatar',
    tint: 'colorPrimary',
    fixedColor: 'colorPrimary',
    good: 'teamStrengths',
    traits: 'personality',
    care: 'caution',
    client: 'clientId',
    via: 'carrier',
    acc: 'accountRef',
    model: 'defaultModel',
    provider: 'provider',
    args: 'commandArgs',
    effort: 'cliEffort',
    speed: 'codexSpeed',
    mcp: 'mcpSupport',
    acpCmd: 'acpCommand',
    acpArgs: 'acpStartupArgs',
    acpMax: 'acpMaxLiveProcesses',
    acpTtl: 'acpIdleTtlMinutes',
    agyOn: 'agyNativeEnabled',
    agyPerm: 'agyAutoApprove',
    agyProfile: 'agyProfileId',
    agyRoot: 'agyHomeRoot',
    agyDirs: 'agyTrustedWorkspaces',
    ctxWin: 'contextWindow',
    vLang: 'voiceLangCode',
    vVoice: 'voiceVoice',
    vSpeed: 'voiceSpeed',
    vRef: 'voiceRefAudio',
    vRefText: 'voiceRefText',
    vTone: 'voiceInstruct',
    vVar: 'voiceTemperature',
    executionApproval: 'executionApproval',
  };
  // 选择声线: a choice fills the whole voice; the form matches a choice when every voice field equals it
  const VOICE_FIELDS = {
    voiceVoice: 'voice',
    voiceLangCode: 'langCode',
    voiceSpeed: 'speed',
    voiceRefAudio: 'refAudio',
    voiceRefText: 'refText',
    voiceInstruct: 'instruct',
    voiceTemperature: 'temperature',
  };
  function voiceForm(config) {
    const out = {};
    Object.keys(VOICE_FIELDS).forEach(function (k) {
      const v = config[VOICE_FIELDS[k]];
      out[k] = v == null ? '' : String(v);
    });
    return out;
  }
  function voiceChoices(f) {
    const list = meta.voices || [],
      x = function (c) {
        const want = voiceForm(c.voiceConfig);
        return Object.keys(want).every(function (k) {
          return String(f[k] == null ? '' : f[k]) === want[k];
        });
      },
      cur = list.find(x);
    return {
      error: meta.voices === null,
      none: !!meta.voices && !list.length,
      pick: cur ? cur.id : '',
      defaultVoice: !f.voiceVoice && !f.voiceRefAudio,
      options: [{ v: '', label: tc('memberForm.voicePick.keep') }].concat(
        list.map(function (c) {
          return {
            v: c.id,
            label: c.familyName + ' · ' + c.label,
            why: c.available ? '' : tc('memberForm.voicePick.unavailable'),
            sub: c.referenceAvailability === 'unknown' ? tc('memberForm.voicePick.unknown') : '',
          };
        }),
      ),
    };
  }
  CHANGES.memberVoice = function (e) {
    const state = draft(),
      c = (meta.voices || []).find(function (x) {
        return x.id === e.target.value;
      });
    if (!state || !c || !c.available) return;
    Object.assign(state.form, voiceForm(c.voiceConfig));
    render(true);
  };
  A.memberVoicesRetry = function () {
    return read();
  };
  function form() {
    const state = draft();
    if (!state) return null;
    const f = state.form,
      client = meta.clients.find(function (c) {
        return c.id === f.clientId;
      }),
      adapterAccounts = f.carrier === 'acp' && client?.accountsByAgentProvider?.[f.acpAgentProvider],
      account = meta.accounts.find(function (a) {
        return a.id === f.accountRef;
      }),
      cat = state.member,
      // protection is the member's current record (pushed), not the copy the editor started from
      current =
        cats().find(function (c) {
          return cat && c.id === cat.id;
        }) || cat,
      cloud = !!(current && current.identityProtection && current.identityProtection.kind === 'builtin-cloud'),
      catalogState = runtimeCatalogState(undefined, undefined, undefined, memberModelsShown()),
      runtime = selectedRuntime(f),
      desktop = dshRuntime(),
      isDsh = isDshDraft(state, runtime),
      // Fast is a Codex/DSH request tier. Only Codex OAuth can store cli.serviceTier (hub-cat-editor.payload.ts);
      // every other applicable binding shows the recorded value read-only, or 未报告 when it recorded none.
      fastApplicable = isDsh || f.clientId === 'openai',
      fastEditable =
        !isDsh && f.clientId === 'openai' && !!account && account.authType === 'oauth' && f.carrier !== 'acp',
      savedLaunch = savedDshBinding(state) ? f : state.dshBinding,
      legacyDsh =
        savedLaunch && !/\/resources\/runtime\/cli\/bin\/dsh\.cmd$/i.test(savedLaunch.acpCommand.replaceAll('\\', '/')),
      shared = clientSettingsState(),
      genericAcp = f.clientId === 'acp' && f.carrier === 'acp' && !isDsh,
      matchedPluginRows = matchingPluginRuntimesFor(f.clientId, f.carrier).filter((row) =>
        isDsh ? row.id === officialDshAdapter : !genericAcp || !row.isFirstParty,
      ),
      implicitRef = implicitPluginRef(f.clientId, f.carrier),
      implicitSelected =
        f.acpAgentProvider &&
        f.acpAgentProvider === implicitRef &&
        matchedPluginRows.some((row) => row.id === implicitRef && row.isFirstParty),
      hasRuntimeAlternatives = matchedPluginRows.some((row) => row.id !== implicitRef),
      choosePluginRuntime = implicitSelected && hasRuntimeAlternatives && !state.showPluginRuntimes,
      hasPluginRuntimes = isDsh
        ? false
        : implicitSelected
          ? hasRuntimeAlternatives && !!state.showPluginRuntimes
          : matchedPluginRows.length > 0,
      pluginRuntimes = matchedPluginRows.map(function (row) {
        return { id: row.id, label: row.label };
      });
    if (!isDsh && f.acpAgentProvider && !pluginRuntimes.some((row) => row.id === f.acpAgentProvider))
      pluginRuntimes.unshift({ id: f.acpAgentProvider, label: f.acpAgentProvider });
    if (!isDsh && !matchedPluginRows.some((row) => row.id === implicitRef && row.isFirstParty))
      pluginRuntimes.unshift({ id: '', label: tc('memberForm.fields.pluginClientNone'), disabled: !canClearPlugin(f) });
    const d = Object.fromEntries(
      Object.keys(memberFields).map(function (key) {
        return [key, f[memberFields[key]]];
      }),
    );
    const claudeReadApproval = isStandaloneClaudeReadRole(f);
    const savedClaudeReadApproval = state.id && isStandaloneClaudeReadRole(state.original);
    const nativeClaudeApprovalChoice = needsNativeClaudeApproval(state);
    d.executionApproval = nativeClaudeApprovalChoice
      ? (f.nativeClaudeSdkApproval ?? '')
      : claudeReadApproval && !savedClaudeReadApproval
        ? (f.standaloneClaudeReadApproval ?? 'ask_user')
        : (f.executionApproval ?? (claudeReadApproval ? '' : 'auto'));
    const approval = nativeClaudeApprovalChoice
      ? {
          label: tc('memberForm.runtime.claudeNativeApproval'),
          help: tc('memberForm.runtime.claudeNativeApprovalHelp'),
          options: [
            { v: '', label: tc('memberForm.runtime.claudeNativeApprovalChoose') },
            { v: 'auto', label: tc('memberForm.runtime.claudeNativeApprovalAuto') },
          ],
        }
      : claudeReadApproval
        ? {
            label: tc('memberForm.runtime.claudeReadApproval'),
            help: tc('memberForm.runtime.claudeReadApprovalHelp'),
            options: [
              ...(savedClaudeReadApproval && !state.original.executionApproval
                ? [{ v: '', label: tc('memberForm.runtime.claudeReadUnset') }]
                : []),
              { v: 'auto', label: tc('memberForm.runtime.claudeReadAuto') },
              { v: 'ask_user', label: tc('memberForm.runtime.claudeReadOff') },
            ],
          }
        : {
            label: tc('memberForm.runtime.executionApproval'),
            help: tc('memberForm.runtime.executionApprovalHelp'),
            options: [
              { v: 'auto', label: tc('memberForm.runtime.auto') },
              { v: 'ask_user', label: tc('memberForm.runtime.ask_user') },
            ],
          };
    d.aliases = splitList(f.mentionPatterns);
    d.tags = splitList(f.strengths);
    d.color = { primary: f.colorPrimary, secondary: f.colorSecondary };
    if (state.strategy)
      Object.assign(d, {
        ctxStrat: state.strategy.strategy,
        ctxWarn: state.strategy.warnThreshold,
        ctxLine: state.strategy.actionThreshold,
        ctxMax: state.strategy.maxCompressions,
      });
    Object.assign(d, { cxSandbox: state.shared.sandboxMode, cxApproval: state.shared.approvalPolicy });
    const active = {
      provider: f.clientId === 'opencode',
      acpCmd: f.carrier === 'acp',
      acpArgs: f.carrier === 'acp',
      acpMax: f.carrier === 'acp',
      acpTtl: f.carrier === 'acp',
      executionApproval: f.carrier === 'acp' || Boolean(claudeReadApproval) || nativeClaudeApprovalChoice,
      cxSandbox: f.clientId === 'openai',
      cxApproval: f.clientId === 'openai',
      agyOn: f.clientId === 'google' && f.carrier !== 'acp',
      agyPerm: f.clientId === 'google' && (f.carrier !== 'acp' || f.agyAcpEnabled),
      agyProfile: f.clientId === 'google' && (f.carrier !== 'acp' || f.agyAcpEnabled),
      agyRoot: f.clientId === 'google' && (f.carrier !== 'acp' || f.agyAcpEnabled),
      agyDirs: f.clientId === 'google' && (f.carrier !== 'acp' || f.agyAcpEnabled),
    };
    const n =
      Object.keys(f).filter(function (key) {
        return JSON.stringify(f[key]) !== JSON.stringify(state.original[key]);
      }).length +
      (state.strategy
        ? Object.keys(state.strategy).filter(function (key) {
            return JSON.stringify(state.strategy[key]) !== JSON.stringify(state.strategyOriginal[key]);
          }).length
        : 0) +
      (JSON.stringify(state.shared) !== JSON.stringify(state.sharedOriginal) ? 1 : 0) +
      (shared && clientSettingsDirty(shared) ? 1 : 0);
    const missing = !state.id
      ? ['breed', 'role', 'aliases'].filter(function (key) {
          return !d[key] || (Array.isArray(d[key]) && !d[key].length);
        })
      : [];
    const l0 =
      state.id &&
      meta.l0 &&
      meta.l0.members.find(function (m) {
        return m.catId === state.id;
      });
    const preferences = preferencesVM(
      cloud,
      f,
      catalogState,
      runtime ? runtime.acpMaxDefault : client && client.acpMaxDefault,
      state.id,
      isDsh,
    );
    return {
      voices: voiceChoices(f),
      l0: l0 ? l0.tokens : null,
      isNew: !state.id,
      existing: !!state.id,
      id: state.id,
      on: !cat || !cat.roster || cat.roster.available,
      cloud: cloud,
      configurationSource: f.configurationSource,
      accountRef: f.accountRef,
      clientName: isDsh ? (legacyDsh ? 'DeepSeek Harness' : dshClientName) : client && client.label,
      nativeLogin: runtime && runtime.readiness,
      d: d,
      approval,
      pluginRuntimes,
      hasPluginRuntimes,
      choosePluginRuntime,
      runtimeChoice: f.acpAgentProvider || '',
      clientChoice: isDsh ? 'dsh' : f.clientId,
      dsh: !!isDsh,
      clients: meta.clients
        .filter((row) => !row.historicalOnly || (state.id && row.id === state.original.clientId))
        .map(function (c) {
          return { value: c.id, name: c.label, type: c.plugin ? 'plugin' : 'name', pluginName: c.plugin, why: '' };
        })
        .concat(
          !meta.windowsPluginOnlyRouting || desktop?.installed || (state.id && isDsh)
            ? {
                value: 'dsh',
                name: legacyDsh
                  ? 'DeepSeek Harness'
                  : desktop?.installed
                    ? dshClientName
                    : dshClientName + ' · ' + tc('common.status.notInstalled'),
                type: 'name',
                why: desktop?.installed || state.dshBinding || isDsh ? '' : tc('common.status.notInstalled'),
              }
            : [],
        ),
      via: [
        ...new Set([
          ...(client?.carriers ?? []).map(([carrier]) => carrier),
          ...(state.id && state.original.clientId === f.clientId ? [state.original.carrier] : []),
        ]),
      ].map((carrier) => {
        const verified = client?.carriers.some(([value]) => value === carrier);
        const why = verified ? '' : tc('runtime.savedCarrierUnavailable');
        return { value: carrier, name: why || carrier, type: 'name', why };
      }),
      acp: f.carrier === 'acp',
      accounts: meta.accounts
        .filter(function (a) {
          return (adapterAccounts || client?.accounts)?.includes(a.id);
        })
        .map(function (a) {
          return {
            id: a.id,
            name: a.displayName,
            kind: a.builtin ? 'builtin' : a.authType === 'api_key' ? 'key' : a.authType,
            blocked:
              !!a.agy &&
              (!(adapterAccounts || (f.clientId === 'google' && f.agyNativeEnabled)) ||
                !['ready', 'refreshable'].includes(a.agyLoginStatus)),
          };
        }),
      preferences: preferences,
      // `d.model` stays the exact value a save writes; this is what the control shows the person.
      modelDisplay: cloud ? cat && cat.defaultModel : preferences.modelLabel,
      dshSetupError:
        catalogState?.value?.message === 'model_catalog_not_configured'
          ? tc('composerPop.memberModel.notConfigured')
          : catalogState?.request.dshDesktop && (catalogState.value?.message || catalogState.load === 'error')
            ? tcOr('runtime.dshSetupError.' + catalogState.value?.message, 'runtime.dshSetupError.default')
            : '',
      identityProtection: cat && cat.identityProtection,
      follow: canFollowAccount(f) && f.accountBindingMode === 'follow',
      overrideAccount: canFollowAccount(f) && f.accountBindingMode === 'override',
      required: { provider: f.clientId === 'opencode' },
      noAccount: !isDsh && !meta.accounts.length,
      active: active,
      fromPlugin: hasPluginRuntimes ? f.acpAgentProvider : '',
      model: { provider: providerVM(), plugin: null },
      runtime: !state.id || cloud ? null : memberRuntimeVM(f),
      clientShared: cloud
        ? null
        : {
            name: client && client.label,
            plugin:
              shared && shared.plugin
                ? pcfModel('mrt-c:' + shared.plugin.pluginId, {
                    plugin: shared.plugin.pluginId,
                    fields: [
                      Object.assign({}, shared.field, {
                        currentValue: JSON.stringify(shared.rows),
                        configurationMode: shared.library.configurationMode,
                        defaultClient: shared.library.defaultClient,
                      }),
                    ],
                    steps: [],
                    installed: true,
                  })
                : null,
          },
      ext: null,
      canonBound: !!meta.canon && !!meta.canon.bound,
      avatarPathOpen: !!CS.voice.avPathOpen,
      handleLock: cloud ? cat.mentionPatterns[0] : d.aliases.length === 1 ? d.aliases[0] : '',
      ctxDirty: !!state.strategy && JSON.stringify(state.strategy) !== JSON.stringify(state.strategyOriginal),
      hybrid: d.ctxStrat === 'hybrid',
      // Exactly one of three states, and none at all for clients that have no Fast: editable only where the save
      // path can write it (Codex OAuth), otherwise the recorded tier read-only, otherwise 未报告.
      speedOn: fastEditable,
      speedReported: !fastEditable && fastApplicable && !!f.codexSpeed,
      speedReportedLabel: f.codexSpeed || '',
      speedUnreported: !fastEditable && fastApplicable && !f.codexSpeed,
      astra: /astra/.test(f.defaultModel),
      invalid: {},
      routing: null,
      save: {
        state: state.saveState,
        error: state.saveError === 'member_name_required' ? tc('settings.notifications.nameRequired') : state.saveError,
        pendingWrite: state.pendingWrite,
        n: n,
        missing: missing.map(function (k) {
          return { k: k };
        }),
        missingCount: missing.length,
      },
    };
  }
  VM.member = function () {
    if (projectionNeeded && S.param) projectionNeeded.add('members:' + S.param);
    const state = draft();
    if (!state) return null;
    const cat = state.member;
    const memberForm = form();
    const displayPreferences = memberForm.cloud
      ? { model: cat.defaultModel, modelLabel: cat.defaultModel, effortLabel: cat.cli?.effort }
      : memberForm.preferences;
    const modelLine = memberDisplayLine(displayPreferences, cat);
    return {
      id: cat.id,
      load: memberLoad(),
      name: cat.nickname || cat.displayName,
      handle: cat.mentionPatterns[0],
      breed: cat.name,
      model: memberForm.cloud ? cat.defaultModel : memberForm.preferences.model,
      modelLabel: memberForm.cloud ? cat.defaultModel : memberForm.preferences.modelLabel,
      modelSource: memberForm.cloud ? undefined : memberForm.preferences.modelSource,
      effortLabel: displayPreferences?.effortLabel,
      modelLine,
      full: memberFullLabel(cat.name, cat.nickname || cat.displayName, modelLine),
      on: !cat.roster || cat.roster.available,
      is: { ok: !cat.roster || cat.roster.available },
      note: cat.roster && cat.roster.reason,
      form: memberForm,
    };
  };
  VM.memberNew = function () {
    if (projectionNeeded) projectionNeeded.add('members:new');
    return meta
      ? {
          tpl: tpl,
          load: memberLoad(),
          tplLoad: '',
          templates: meta.templates,
          form: form(),
        }
      : null;
  };
  function change(e) {
    const state = draft(),
      key = memberFields[e.target.dataset.k] || e.target.dataset.k;
    if (!state) return;
    if (key === 'name' && state.saveError === 'member_name_required') state.saveError = '';
    const changesRuntime = key === 'clientId' || key === 'carrier';
    if (changesRuntime || key === 'accountRef') delete state.form.nativeClaudeSdkApproval;
    if (changesRuntime) {
      state.showPluginRuntimes = false;
      const f = state.form;
      const fields = [
        'acpAgentProvider',
        'accountRef',
        'accountBindingMode',
        'configurationSource',
        'cliEffort',
        'defaultModel',
        'commandArgs',
        'cliConfigArgs',
        'codexSpeed',
        'mcpSupport',
        'provider',
        'acpCommand',
        'acpStartupArgs',
        'acpTransport',
        'acpMaxLiveProcesses',
        'acpIdleTtlMinutes',
        'env',
        'agyAcpEnabled',
        'agyNativeEnabled',
        'standaloneClaudeReadApproval',
        'executionApproval',
        'agyProfileEnabled',
        'agyAutoApprove',
        'agyProfileId',
        'agyHomeRoot',
        'agyTrustedWorkspaces',
      ];
      state.nativeBindings ??= new Map();
      const pair = isDshDraft(state) ? 'dsh/acp' : f.clientId + '/' + f.carrier;
      state.nativeBindings.set(pair, Object.fromEntries(fields.map((field) => [field, f[field]])));
    }
    if (key === 'clientId') {
      const f = state.form;
      const fromDsh = isDshDraft(state);
      if (e.target.value === 'dsh') {
        if (fromDsh) return;
        const runtime = dshRuntime();
        const binding = state.dshBinding || (runtime?.installed && runtime.form);
        if (binding) {
          Object.assign(f, pdlClone(binding));
          delete f.accountBindingMode;
          commitModel(f);
          render(true);
        }
        return;
      }
      if (fromDsh) {
        state.dshBinding = {
          clientId: f.clientId,
          carrier: f.carrier,
          configurationSource: f.configurationSource,
          accountRef: f.accountRef,
          acpAgentProvider: f.acpAgentProvider,
          acpCommand: f.acpCommand,
          acpStartupArgs: f.acpStartupArgs,
          acpTransport: f.acpTransport,
          env: f.env,
          defaultModel: f.defaultModel,
          cliEffort: f.cliEffort,
        };
        const { DSH_HOME, ...env } = f.env || {};
        Object.assign(f, {
          env: Object.keys(env).length ? env : undefined,
          acpCommand: '',
          acpStartupArgs: '',
          acpTransport: 'stdio',
          defaultModel: '',
        });
      }
    }
    const strategy = {
      ctxStrat: 'strategy',
      ctxWarn: 'warnThreshold',
      ctxLine: 'actionThreshold',
      ctxMax: 'maxCompressions',
    };
    if (strategy[key]) state.strategy[strategy[key]] = e.target.value;
    else if (key === 'cxSandbox' || key === 'cxApproval')
      state.shared[key === 'cxSandbox' ? 'sandboxMode' : 'approvalPolicy'] = e.target.value;
    else if (typeof state.form[key] === 'boolean') state.form[key] = e.target.value === 'true';
    else if (key === 'executionApproval') {
      if (needsNativeClaudeApproval(state)) {
        state.form.nativeClaudeSdkApproval = e.target.value === 'auto' ? 'auto' : undefined;
      } else {
        state.form.executionApproval = e.target.value || undefined;
        if (isStandaloneClaudeReadRole(state.form) && (!state.id || !isStandaloneClaudeReadRole(state.original)))
          state.form.standaloneClaudeReadApproval = e.target.value === 'auto' ? 'auto' : 'ask_user';
      }
    } else if (key === 'defaultModel') {
      const { value, defaultValue, dataset } = e.target;
      // The display label can replace the input value after typing or picking a provider/model route.
      const renderedRoute = e.type === 'change' && value === defaultValue ? dataset.cur : undefined;
      state.form[key] = e.detail?.comboValue ?? renderedRoute ?? value;
    } else state.form[key] = e.target.value;
    if (e.type === 'change' && (key !== 'defaultModel' || listedModel(state.form))) commitModel(state.form);
    if (key === 'name') state.form.displayName = e.target.value;
    if (key === 'accountRef' && e.target.value) {
      state.form.configurationSource = 'managed_account';
      if (state.form.acpAgentProvider === officialAgyAdapter) bindPreferredPlugin(state.form);
      if (canFollowAccount(state.form)) state.form.accountBindingMode = 'override';
    } else if (key === 'accountRef') {
      const f = state.form;
      f.configurationSource = 'native_tool';
      // Undo the launcher generated for a temporary account selection, never a saved profile or a custom command.
      if (
        f.acpAgentProvider === officialAgyAdapter &&
        f.carrier === 'acp' &&
        f.agyAcpEnabled &&
        !state.original.agyAcpEnabled &&
        f.acpCommand === 'agy' &&
        f.acpStartupArgs === 'acp'
      )
        Object.assign(f, { agyAcpEnabled: false, acpCommand: 'plugin-agent', acpStartupArgs: '' });
    }
    if (key === 'clientId') {
      const client = meta.clients.find(function (row) {
        return row.id === state.form.clientId;
      });
      state.form.carrier = client?.carriers[0]?.[0] ?? state.original.carrier;
      state.form.accountRef = '';
      state.form.cliEffort = '';
    }
    if (changesRuntime) {
      const f = state.form;
      const saved = state.nativeBindings?.get(f.clientId + '/' + f.carrier);
      if (saved) Object.assign(f, saved);
      else {
        Object.assign(f, {
          acpAgentProvider: undefined,
          acpCommand: '',
          acpStartupArgs: '',
          acpTransport: 'stdio',
          acpMaxLiveProcesses: '',
          acpIdleTtlMinutes: '',
        });
        if (key === 'clientId') {
          Object.assign(f, {
            configurationSource: meta.blank.configurationSource,
            accountBindingMode: undefined,
            defaultModel: '',
            commandArgs: '',
            cliConfigArgs: [],
            codexSpeed: '',
            provider: '',
            env: undefined,
            agyAcpEnabled: false,
            agyNativeEnabled: false,
          });
        }
      }
      bindPreferredPlugin(f);
    }
    if (!canFollowAccount(state.form)) delete state.form.accountBindingMode;
    render(true);
  }
  SET_AFTER['ss.draft.{k}'] = function (v, d) {
    draft().form[memberFields[d.k]] = v;
  };
  INPUTS.md = change;
  CHANGES.md = change;
  A.followAcc = async function () {
    const state = draft(),
      client = state.form.clientId;
    if (!canFollowAccount(state.form)) return;
    if ((await chatAction('settingsFollowRead', { clientId: client })) === false) return;
    const selected = chatDataSnapshot.project.settings.follows[client];
    if (selected.accountRef) {
      state.form.accountRef = selected.accountRef;
      state.form.accountBindingMode = 'follow';
      state.form.configurationSource = 'managed_account';
    }
    render(true);
  };
  INPUTS.mdColor = function (e) {
    const state = draft();
    if (state) {
      state.form.colorPrimary = e.target.value;
      render(true);
    }
  };
  CHANGES.memberShared = function (e) {
    draft().shared[e.target.dataset.k] = e.target.value;
    render(true);
  };
  A.memberRuntimeChoose = function () {
    draft().showPluginRuntimes = true;
    render(true);
  };
  CHANGES.memberRuntime = function (e) {
    const state = draft(),
      f = state.form,
      isDsh = isDshDraft(state),
      genericAcp = f.clientId === 'acp' && f.carrier === 'acp' && !isDsh,
      choice = e.target.value,
      runtime = matchingPluginRuntimesFor(f.clientId, f.carrier).find((row) => row.id === choice);
    if (choice !== f.acpAgentProvider) delete f.nativeClaudeSdkApproval;
    const legacyAgy =
      genericAcp &&
      choice === officialAgyAdapter &&
      (!meta.windowsPluginOnlyRouting || f.acpAgentProvider === officialAgyAdapter) &&
      meta.runtimes.find((row) => row.id === choice && row.installed && row.agyCarriers?.includes('native'));
    const legacyTool =
      !meta.windowsPluginOnlyRouting &&
      !choice.startsWith('plugin:') &&
      meta.runtimes.find((row) => row.id === choice && row.form);
    if (legacyTool) {
      Object.assign(f, pdlClone(legacyTool.form));
      delete f.accountBindingMode;
      commitModel(f);
      render(true);
      return;
    }
    if (legacyAgy) {
      f.acpAgentProvider = choice;
      f.acpCommand = legacyAgy.form.acpCommand;
      f.acpStartupArgs = legacyAgy.form.acpStartupArgs;
      f.acpTransport = legacyAgy.form.acpTransport;
      const accounts = meta.clients.find((row) => row.id === 'acp')?.accountsByAgentProvider?.[choice];
      if (f.accountRef && !accounts?.includes(f.accountRef)) {
        f.accountRef = '';
        f.configurationSource = 'native_tool';
      }
      delete f.accountBindingMode;
      commitModel(f);
      render(true);
      return;
    }
    if (isDsh && choice !== officialDshAdapter) return;
    if (!isDsh && !choice && canClearPlugin(f)) {
      f.acpAgentProvider = null;
      if (f.acpCommand === 'plugin-agent') f.acpCommand = '';
    } else if (!runtime || (genericAcp && runtime.isFirstParty)) {
      return;
    } else {
      f.acpAgentProvider = runtime.id;
      if (genericAcp) {
        f.acpCommand = 'plugin-agent';
        f.acpStartupArgs = '';
        f.acpTransport = 'stdio';
      }
    }
    if (genericAcp && f.accountRef) {
      const client = meta.clients.find((row) => row.id === 'acp');
      const accounts = client?.accountsByAgentProvider?.[f.acpAgentProvider] ?? client?.accounts;
      if (!accounts?.includes(f.accountRef)) {
        f.accountRef = '';
        f.configurationSource = 'native_tool';
      }
    }
    state.showPluginRuntimes = false;
    bindPreferredPlugin(f);
    commitModel(state.form);
    render(true);
  };

  CHANGES.memberStrategy = INPUTS.memberStrategy = function (e) {
    draft().strategy[e.target.dataset.k] = e.target.value;
    render(true);
  };
  function providerState() {
    const state = draft(),
      f = state.form,
      runtime = selectedRuntime(f),
      signature = JSON.stringify([f.clientId, f.carrier, f.acpCommand, f.acpStartupArgs]),
      prepared = state.provider && state.provider.receipt && state.provider.signature === signature;
    if (
      f.configurationSource !== 'native_tool' ||
      f.accountRef ||
      runtime?.dshDesktop ||
      (!state.id && dshTemplate(f)) ||
      (!prepared && !(runtime && runtime.dshSetupSupported))
    )
      return null;
    if (!state.provider || state.provider.signature !== signature) {
      state.provider = {
        signature: signature,
        runtimeId: runtime.id,
        load: '',
        sourceProfile: 'acp',
        profiles: ['acp', 'desktop', 'web'],
        provider: '',
        model: '',
        inspection: null,
        receipt: null,
        tested: false,
      };
    }
    return state.provider;
  }
  function providerVM() {
    const s = providerState();
    if (!s) return null;
    const routes = s.inspection ? s.inspection.source.providers : [],
      route = routes.find(function (row) {
        return row.id === s.provider;
      });
    return {
      sourceProfile: s.sourceProfile,
      error: s.error,
      load: s.load,
      profiles: s.profiles,
      provider: s.provider,
      model: s.model,
      routes: routes.map(function (row) {
        return { v: row.id, label: row.id };
      }),
      models: route
        ? route.models.map(function (row) {
            return { v: row.id, label: row.label };
          })
        : [],
      canPrepare: !!s.inspection && !!s.provider && !!s.model,
      canTest: !!s.receipt,
      tested: s.tested,
    };
  }
  const runtimeSet = CHANGES.runtimeSet;
  CHANGES.runtimeSet = function (e) {
    if (!e.target.dataset.path || e.target.dataset.path.indexOf('ss.providerSetup.') !== 0) return runtimeSet(e);
    const key = e.target.dataset.path.split('.').pop(),
      previous = providerState(),
      s = Object.assign({}, previous);
    editor.provider = s;
    s[key] = e.target.value;
    s.receipt = null;
    s.tested = false;
    if (key === 'sourceProfile') s.inspection = null;
    if (key === 'provider') {
      const route = s.inspection.source.providers.find(function (row) {
        return row.id === s.provider;
      });
      s.model = route.models.length ? route.models[0].id : '';
    }
    render(true);
  };
  A.memberProviderSetup = async function (data) {
    if (editor && editor.catalog && editor.catalog.load === 'error') editor.catalog = null;
    if (editor)
      Object.keys(editor.clients).forEach(function (key) {
        if (editor.clients[key].load === 'error') delete editor.clients[key];
      });
    if (!meta) return read();
    const state = draft(),
      s = providerState();
    if (!s) return read();
    const body =
      data.op === 'inspect'
        ? { runtimeId: s.runtimeId, sourceProfile: s.sourceProfile }
        : data.op === 'prepare'
          ? {
              runtimeId: s.runtimeId,
              sourceProfile: s.sourceProfile,
              revision: s.inspection.revision,
              provider: s.provider,
              model: s.model,
            }
          : { id: s.receipt };
    s.load = 'loading';
    s.error = '';
    if (data.op === 'inspect') {
      s.inspection = null;
      s.receipt = null;
      s.tested = false;
    }
    render(true);
    try {
      const receipt = await act('memberProviderSetup', { op: data.op, value: JSON.stringify(body) });
      if (editor !== state || providerState() !== s) return;
      if (data.op === 'inspect') {
        s.inspection = receipt;
        s.profiles = receipt.profiles;
        const route =
          receipt.source.providers.find(function (row) {
            return row.id === receipt.active.provider;
          }) || receipt.source.providers[0];
        s.provider = route ? route.id : '';
        s.model =
          route && route.models.length
            ? (
                route.models.find(function (row) {
                  return row.id === receipt.active.model;
                }) || route.models[0]
              ).id
            : '';
        s.receipt = null;
        s.tested = false;
      }
      if (data.op === 'prepare') {
        Object.assign(state.form, receipt.launch);
        s.signature = JSON.stringify([
          state.form.clientId,
          state.form.carrier,
          state.form.acpCommand,
          state.form.acpStartupArgs,
        ]);
        s.receipt = receipt.id;
        s.tested = false;
      }
      if (data.op === 'test') s.tested = true;
      s.load = '';
    } catch (error) {
      if (editor === state && state.provider === s) {
        s.load = '';
        s.error = error.message;
        if (error.profiles) s.profiles = error.profiles;
      }
    }
    render(true);
  };
  function clientSettingsState() {
    const state = draft(),
      f = state.form;
    state.clientKey = null;
    if (f.carrier !== 'acp' || !f.acpAgentProvider) return null;
    const library = meta.libraries.find(function (row) {
      return row.clients.some(function (client) {
        return client.ref === f.acpAgentProvider;
      });
    });
    if (!library || !library.configurationKey) return null;
    const key = library.pluginId;
    state.clientKey = key;
    if (projectionNeeded) projectionNeeded.add('memberClient:' + key);
    if (!state.clients[key]) {
      state.clients[key] = {
        key: key,
        library: library,
        load: 'loading',
        rows: null,
        original: null,
        plugin: null,
      };
    }
    return state.clients[key];
  }
  api.on('sources:needed', function (diff) {
    diff.added
      .filter(function (source) {
        return source.indexOf('memberClient:') === 0;
      })
      .forEach(function (source) {
        const state = draft(),
          key = source.slice('memberClient:'.length),
          client = state.clients[key],
          library = client.library;
        settleHold(
          act('memberPluginRead', { id: key })
            .then(function (plugin) {
              if (!catalogHeld(source) || editor !== state) return;
              const field = plugin.configFields.find(function (row) {
                return row.key === library.configurationKey;
              });
              const raw =
                field.currentValue === null
                  ? field.default === undefined
                    ? library.configurationMode === 'single'
                      ? '{}'
                      : '[]'
                    : typeof field.default === 'object'
                      ? JSON.stringify(field.default)
                      : String(field.default)
                  : field.currentValue;
              client.plugin = plugin;
              client.field = field;
              client.rows = JSON.parse(raw);
              client.original = JSON.stringify(client.rows);
              client.load = '';
            })
            .catch(function () {
              client.load = 'error';
            })
            .finally(function () {
              return chatDataRender();
            }),
        );
      });
  });
  function clientSettingsLoad() {
    const client = clientSettingsState();
    return client ? client.load : '';
  }
  function clientSettingsDirty(client) {
    return client.library.configurationMode === 'single'
      ? pcfDirty('mrt-c:' + client.key)
      : client.rows && JSON.stringify(client.rows) !== client.original;
  }
  function memberLoad() {
    const provider = providerState();
    return (provider ? provider.load : '') || clientSettingsLoad();
  }

  function clientFor(instance) {
    return draft().clients[instance.slice('mrt-c:'.length)];
  }
  function clientList(data, update) {
    const split = data.l.lastIndexOf('|'),
      instance = data.l.slice(0, split),
      path = data.l.slice(split + 1).split('#');
    const client = clientFor(instance),
      row = client.rows[+path[1]],
      items = (row[path[2]] || []).slice();
    update(items);
    row[path[2]] = items;
    render(true);
  }
  const pcfOp = A.pcfOp;
  A.pcfOp = async function (data) {
    const instance = data.p || (data.l && data.l.slice(0, data.l.lastIndexOf('|')));
    if (!instance || instance.indexOf('mrt-c:') !== 0) return pcfOp(data);
    if (clientFor(instance).library.configurationMode === 'single') return pcfOp(data);
    if (data.op === 'add' || data.op === 'del')
      return clientList(data, function (items) {
        if (data.op === 'add') items.push('');
        else items.splice(+data.i, 1);
      });
    const client = clientFor(instance);
    if (data.op === 'recCheck') {
      const row = client.rows[+data.i];
      (client.checks || (client.checks = {}))[row.id] = await pcfCheckRecord(row.bootstrapRoot);
    }
    if (data.op === 'recAdd') {
      const preset = client.library.presets.find(function (row) {
        return row.id === data.preset;
      });
      const profile = preset
        ? pdlClone(preset)
        : { id: 'client-' + PLATFORM.uuid(), name: '', command: '', startupArgs: [] };
      let id = profile.id,
        n = 2;
      while (
        client.rows.some(function (row) {
          return row.id === id;
        })
      )
        id = profile.id + '-' + n++;
      profile.id = id;
      client.rows.push(profile);
    }
    if (data.op === 'recDel') client.rows.splice(+data.i, 1);
    render(true);
  };
  const pcfRecIn = INPUTS.pcfRecIn;
  INPUTS.pcfRecIn = function (e) {
    const target = e.target;
    if (target.dataset.p.indexOf('mrt-c:') !== 0) return pcfRecIn(e);
    if (clientFor(target.dataset.p).library.configurationMode === 'single') return pcfRecIn(e);
    const path = target.dataset.k.split('#');
    const row = clientFor(target.dataset.p).rows[+path[1]];
    if (path[2] === 'bootstrapRoot' && !target.value) delete row.bootstrapRoot;
    else row[path[2]] = target.value;
    render(true);
  };
  const pcfListIn = INPUTS.pcfListIn;
  INPUTS.pcfListIn = function (e) {
    const value = e.target.dataset.draft,
      split = value.lastIndexOf(':'),
      list = value.slice(0, split);
    if (list.indexOf('mrt-c:') !== 0) return pcfListIn(e);
    if (clientFor(list.slice(0, list.lastIndexOf('|'))).library.configurationMode === 'single') return pcfListIn(e);
    return clientList({ l: list }, function (items) {
      items[+value.slice(split + 1)] = e.target.value;
    });
  };
  A.pickTpl = async function (data) {
    const state = draft();
    try {
      state.form = await act('memberTemplate', { id: data.id, value: JSON.stringify(state.form) });
      state.showPluginRuntimes = false;
      bindPreferredPlugin(state.form);
      tpl = data.id;
      render(true);
    } catch (error) {
      if (error.name !== 'PdlReadError') toast(error.message, null, 'danger');
    }
  };
  CHANGES.pickTpl = function (e) {
    return A.pickTpl({ id: e.target.value });
  };
  function chips(data) {
    const field = dlgFieldById(data.for);
    if (field && field.chips)
      return {
        values: field.chips.vals,
        put: function (values) {
          dlgSync();
          field.chips.vals = values;
          S.dialog.error = '';
        },
      };
    // The @ names and the specialty tags are each a comma list on the member form.
    const list = editor && { aliases: 'mentionPatterns', tags: 'strengths' }[data.k];
    if (list)
      return {
        values: splitList(editor.form[list]),
        put: function (values) {
          editor.form[list] = values.join(', ');
        },
      };
    return null;
  }
  A.chipAdd = function (data) {
    const target = chips(data);
    if (!target) return;
    let value = data.v.trim();
    if (data.kind === 'handle' && value[0] !== '@') value = '@' + value;
    if (target.values.indexOf(value) >= 0) return fieldErr(data.for + '-in', tc('memberForm.tags.err', value));
    target.put(target.values.concat([value]));
    render(true);
    focusField(data.for + '-in');
  };
  A.chipDel = function (data) {
    const target = chips(data);
    if (target) {
      target.put(
        target.values.filter(function (value) {
          return value !== data.v;
        }),
      );
      render(true);
    }
  };
  api.on('member:save', function (update) {
    if (!editor || editor.key !== update.key) return;
    const state = editor;
    state.saveState = update.state;
    state.saveError = update.error;
    state.pendingWrite = update.draft.pendingWrite || null;
    if (update.draft.baseline) {
      state.member = update.draft.baseline;
      state.revision = state.member.configurationRevision;
    }
    if (update.error === 'recovered_draft') {
      const form = pdlClone(update.draft.form);
      Object.keys(state.form).forEach(function (key) {
        if (JSON.stringify(state.form[key]) !== JSON.stringify(state.submitted[key])) form[key] = state.form[key];
      });
      state.form = form;
    }
    if (update.error && update.draft.baseline) {
      state.original = update.baselineForm;
      state.id = state.member.id;
      state.key = state.id;
      if (S.route === 'memberNew') go('member-' + state.id);
    }
    return chatDataRender();
  });
  FORMS.member = async function () {
    const state = draft();
    if (state.saveState !== 'idle') return;
    if (state.id && !state.pendingWrite && !state.form.name?.trim()) {
      state.saveError = 'member_name_required';
      render(true);
      return;
    }
    if (form().preferences && form().preferences.invalidEffort) return;
    if (
      !state.pendingWrite &&
      isStandaloneClaudeReadRole(state.form) &&
      (!state.id || !isStandaloneClaudeReadRole(state.original))
    ) {
      const previous = state.member?.executionApproval;
      state.form.executionApproval =
        state.form.standaloneClaudeReadApproval ?? (previous === 'auto' ? 'ask_user' : previous);
    }
    state.submitted = pdlClone(state.form);
    state.saveState = state.pendingWrite ? 'checking' : 'saving';
    state.saveError = '';
    render(true);
    try {
      const client = clientSettingsState();
      if (client && clientSettingsDirty(client)) {
        client.plugin = await act('memberPluginSave', {
          plugin: JSON.stringify(client.plugin),
          key: client.library.configurationKey,
          value:
            client.library.configurationMode === 'single'
              ? pcfRaw('mrt-c:' + client.key, client.field.key)
              : JSON.stringify(client.rows),
          fixedClient: client.library.defaultClient ? JSON.stringify(client.library.defaultClient) : '',
        });
        client.original = client.plugin.configFields.find(function (field) {
          return field.key === client.library.configurationKey;
        }).currentValue;
        if (client.library.configurationMode === 'single') client.rows = JSON.parse(client.original);
      }
      const receipt = await act('memberSave', {
        id: state.id,
        expectedRevision: state.revision || '',
        value: JSON.stringify(state.submitted),
        shared:
          JSON.stringify(state.shared) !== JSON.stringify(state.sharedOriginal)
            ? JSON.stringify({
                sandboxMode: state.shared.sandboxMode,
                approvalPolicy: state.shared.approvalPolicy,
                baseline: state.sharedOriginal,
              })
            : '',
      });
      if (editor !== state) return;
      state.saveState = 'saving';
      const edited = JSON.stringify(state.form) !== JSON.stringify(state.submitted);
      state.id = receipt.id;
      state.key = receipt.id;
      state.member = receipt;
      state.revision = receipt.configurationRevision;
      state.original = state.submitted;
      state.sharedOriginal = pdlClone(state.shared);
      if (state.strategy && JSON.stringify(state.strategy) !== JSON.stringify(state.strategyOriginal)) {
        state.strategy = await act('memberStrategySave', { id: receipt.id, value: JSON.stringify(state.strategy) });
        state.strategyOriginal = pdlClone(state.strategy);
      }
      if (!edited) editor = null;
      await read();
      go('member-' + receipt.id);
    } catch (error) {
      if (error.code === 'configuration_revision_conflict' && editor === state && !state.pendingWrite) {
        const latest = cats().find(function (cat) {
          return cat.id === state.id;
        });
        if (latest?.configurationRevision && latest.configurationRevision !== state.revision) {
          const form = pdlClone(latest.form);
          Object.keys(state.form).forEach(function (key) {
            if (JSON.stringify(state.form[key]) !== JSON.stringify(state.original[key])) form[key] = state.form[key];
          });
          state.form = form;
          state.original = pdlClone(latest.form);
          state.member = latest;
          state.revision = latest.configurationRevision;
        }
      }
      if (!state.saveError) state.saveError = error.code || error.message;
    } finally {
      state.saveState = 'idle';
      if (editor === state) render(true);
    }
  };
  VM.ownerProfile = function () {
    const owner = model().owner;
    return {
      name: owner.name,
      avatar: owner.avatar,
      mentions: owner.mentionPatterns.join('  '),
      primary: (owner.color && owner.color.primary) || '',
      secondary: (owner.color && owner.color.secondary) || '',
    };
  };
  A.ownerSave = async function (data) {
    const owner = model().owner,
      d = data.dialog,
      field = function (id) {
        return d.fields.find(function (f) {
          return f.id === id;
        });
      },
      name = (d ? field('ow-name').value : val('ow-name')).trim(),
      tags = d
        ? field('ow-tags').chips.vals
        : Array.from(
            new Set(
              val('ow-tags')
                .split(/[\s,，]+/)
                .filter(Boolean)
                .map(function (t) {
                  return t[0] === '@' ? t : '@' + t;
                }),
            ),
          ),
      primary = d ? field('c1').value : val('c1');
    if (!name) throw new Error(tc('settings.notifications.emptyName'));
    if (!tags.length) throw new Error(tc('settings.notifications.handleRequired'));
    const body = {
      name: name,
      aliases: d ? field('ow-alias').chips.vals : owner.aliases || [],
      mentionPatterns: tags,
      avatar: (d ? field('ow-ava').value : val('ow-ava')) || owner.avatar || null,
      color: primary
        ? { primary: primary, secondary: d ? (owner.color ? owner.color.secondary : primary) : val('ow-secondary') }
        : null,
    };
    if (d && field('ow-nickname').value.trim() !== d.args.nickname)
      body.nickname = field('ow-nickname').value.trim() || null;
    await act('ownerSave', { value: JSON.stringify(body) });
  };
  FORMS.ownerProfile = function () {
    return A.ownerSave({});
  };
  A.ownerOpen = function () {
    const owner = model().owner;
    let d = {
      kind: 'owner',
      args: {
        name: owner.name,
        nickname: owner.nickname || '',
        lead: { name: owner.name, color: owner.color && owner.color.primary },
        aliases: owner.aliases || [],
        tags: owner.mentionPatterns,
        avatar: owner.avatar,
      },
      on: async function () {
        return A.ownerSave({ dialog: d });
      },
    };
    dialog(d);
    d = S.dialog;
  };
  S.nativeSetup = null;
  S.nativeSetupFrom = null;
  S.nativeSetupResume = null;
  // A first-run team is decided by the workspace it was built from, not by which page the user
  // happened to open the builder from: a detour through Settings → Members must still land in the
  // welcome showcase after the first cats exist.
  function nativeFirstRun() {
    let onboarding;
    try {
      onboarding =
        typeof chatDataSnapshot !== 'undefined' ? chatDataSnapshot?.project?.chatOwners?.onboarding?.entry : undefined;
    } catch {
      onboarding = undefined;
    }
    if (!cats().length) return true;
    return !!onboarding && ['not_started', 'pending'].includes(onboarding.status);
  }
  let nativeRetryTimer;
  let nativeDetectDuringRender = false;
  beforeRender(function () {
    const setup = S.nativeSetup;
    if (setup && (!S.popOn.nativeSetup || S.route !== setup.route)) {
      if (nativeRetryTimer !== undefined) clearTimeout(nativeRetryTimer);
      nativeRetryTimer = undefined;
      if (setup.readiness?.state === 'starting') S.popOn.nativeSetup = false;
    }
    if (S.nativeSetupResume && S.route === S.nativeSetupResume.route && !S.popOn.nativeSetup) {
      S.nativeSetupFrom = S.nativeSetupResume.from;
      S.nativeSetupResume = null;
      S.popOn.nativeSetup = true;
    }
    if (S.popOn.nativeSetup && !S.nativeSetup) {
      // Only an explicit click enters from the guide. Automatic first-run detection must never
      // look like a user dismissing the guide when its popup closes.
      if (!S.nativeSetupFrom) S.nativeSetupFrom = S.route === 'members' ? 'members' : 'auto';
      nativeDetectDuringRender = true;
      try {
        A.nativeDetect({ refresh: false });
      } finally {
        nativeDetectDuringRender = false;
      }
    }
    if (!S.popOn.nativeSetup && S.nativeSetup && !S.nativeSetup.entering) {
      if (S.nativeSetup.creating) {
        S.popOn.nativeSetup = true;
        return;
      }
      const from = S.nativeSetupFrom;
      S.nativeSetup = null;
      S.nativeSetupFrom = null;
      if (from === 'guide') settleHold(chatAction('guideEntryDismiss'));
    }
  });

  function nativeRuntimeState(runtime) {
    if (runtime.selectable) {
      const capability = runtime.supportsNativeTool;
      const defaultSupport =
        capability && typeof capability === 'object' ? capability[runtime.defaultCarrier] : capability;
      return runtime.readyForQuickStart === false || defaultSupport === false ? 'needsConfig' : 'ready';
    }
    if (runtime.readiness?.status === 'not_installed') return 'unavailable';
    if (runtime.readiness?.status === 'login_required' && runtime.installed !== false) return 'loginRequired';
    if (runtime.readiness?.status === 'error' || (runtime.readiness?.status === 'unknown' && !runtime.installed))
      return 'partialFailure';
    if (runtime.discoveryStatus === 'adapter_missing') return 'unsupported';
    if (runtime.installed === false) return 'unavailable';
    return 'needsConfig';
  }

  // The model catalog includes selectable carriers. A new probe can narrow them under the same client id.
  const nativeModelCache = new Map();
  const NATIVE_MODEL_CACHE_TTL = 60_000;
  function nativeModelCacheKey(runtime, form, changes) {
    const carrier = changes && changes.carrier !== undefined ? changes.carrier : form.carrier;
    const account = changes && changes.accountRef !== undefined ? changes.accountRef : form.accountRef;
    return JSON.stringify([
      runtime.id,
      carrier,
      account,
      form.defaultModel,
      runtime.capabilities?.carriers,
      runtime.supportedCarriers,
      runtime.memberCarriers,
      runtime.carrierRefs,
      runtime.selectable,
    ]);
  }
  async function nativeRuntimePreferences(row, runtime, changes = {}, force = false) {
    // Cache only the plain "load this binding" call. A user-visible switch (runtime/carrier/account/
    // model/effort) must always revalidate, so its request and revision semantics stay unchanged.
    // Only the capability catalog is cached, never the slot: row identity (catId/name/...) stays local.
    const cacheable = !force && row.slot.initialModelIndex === undefined && !Object.keys(changes).length;
    const key = cacheable ? nativeModelCacheKey(runtime, row.slot.form, changes) : '';
    const cached = key ? nativeModelCache.get(key) : null;
    row.error = '';
    if (cached && Date.now() - cached.at < NATIVE_MODEL_CACHE_TTL) {
      row.runtime = runtime;
      row.capabilities = cached.capabilities;
      row.modelInput = undefined;
      row.loading = false;
      return;
    }
    const setup = S.nativeSetup;
    row.loading = true;
    row.pendingRuntime = runtime;
    try {
      const reply = await act('qsRuntimeModels', {
        value: JSON.stringify({ slot: row.slot, runtime, ...changes }),
      });
      if (S.nativeSetup !== setup) return;
      row.slot = reply.slot;
      row.runtime = reply.slot.runtime;
      row.capabilities = reply.capabilities;
      row.modelInput = undefined;
      if (key) nativeModelCache.set(key, { at: Date.now(), capabilities: reply.capabilities });
    } catch (error) {
      row.error = error.message;
    } finally {
      row.loading = false;
      row.pendingRuntime = undefined;
    }
  }

  A.nativeDetect = function (data) {
    const previous = S.nativeSetup;
    if (previous?.detecting || previous?.creating || previous?.rows.some((row) => row.loading)) return;
    if (data.refresh !== false) nativeModelCache.clear();
    if (nativeRetryTimer !== undefined) clearTimeout(nativeRetryTimer);
    nativeRetryTimer = undefined;
    const retrying = data.startupRetry && previous;
    const setup = (S.nativeSetup = {
      route: S.route,
      retryCount: retrying ? previous.retryCount + 1 : 0,
      journeyId: previous?.journeyId || PLATFORM.uuid(),
      rows: previous?.rows || [],
      firstRun: previous?.firstRun ?? nativeFirstRun(),
      detectedRuntimes: previous?.detectedRuntimes || [],
      readiness: previous?.readiness || null,
      partialFailures: previous?.partialFailures || [],
      occupiedAliases: previous?.occupiedAliases,
      singleClientReuseMode: previous?.singleClientReuseMode,
      detecting: true,
      creating: false,
      createdProgress: { done: 0, total: 0 },
      submitError: '',
      failedPartner: null,
    });
    // Paint the busy state before the request starts. Without this the whole
    // re-detect window looks frozen and the button stays clickable.
    if (!nativeDetectDuringRender) render(true);
    return settleHold(
      act('nativeDetect', { journeyId: setup.journeyId, refresh: String(data.refresh !== false) })
        .then(async function (result) {
          if (S.nativeSetup !== setup) return;
          const starting = result.readiness?.state === 'starting';
          const answered = result.detectedRuntimes || [];
          setup.detectedRuntimes =
            starting && previous?.detectedRuntimes?.length
              ? answered.concat(
                  previous.detectedRuntimes
                    .filter((runtime) => !answered.some((next) => next.id === runtime.id))
                    .map((runtime) => ({ ...runtime, selectable: false })),
                )
              : answered;
          setup.readiness = result.readiness;
          setup.occupiedAliases = result.occupiedAliases || (starting && previous?.occupiedAliases) || [];
          setup.partialFailures = result.partialFailures || [];
          setup.singleClientReuseMode = result.singleClientReuseMode;
          // On a provisional scan, answered clients are progress, not a final team: keep the
          // builder empty (or the previous rows) until the host finishes, on every run.
          if (setup.readiness?.state === 'starting' && !setup.rows.length) return chatDataRender();
          const hasSelectableRuntime = setup.detectedRuntimes.some(function (runtime) {
            return runtime.selectable;
          });
          // A host that answers with usable clients must keep its ready rows even if it
          // omitted roleSlots; never blank the builder while a selectable runtime exists.
          if (!hasSelectableRuntime || result.roleSlots.length === 0) {
            // A failed re-detect must not throw away cats that were already created (their receipts
            // are what "continue creating" resumes from); only an empty workspace truly resets.
            const hasSaved = (previous?.rows || []).some((row) => row.created);
            if (!hasSelectableRuntime && !hasSaved && !starting) setup.rows = [];
            return chatDataRender();
          }
          const refreshed = result.roleSlots.map(function (slot) {
            const old = previous?.rows.find((row) => row.slot.id === slot.id);
            if (old?.created || old?.slot.creationForm) return old;
            // A re-detect must never wash an already-chosen local client into the host's fallback
            // (often a remote, unconfigured adapter): keep the row's runtime while it still exists in
            // the snapshot, and never pick a non-selectable runtime when a usable client is available.
            const oldRuntime = old?.slot.runtime || old?.runtime;
            const anySelectable = setup.detectedRuntimes.some(function (item) {
              return item.selectable;
            });
            const keptRuntime = oldRuntime
              ? setup.detectedRuntimes.find(function (item) {
                  return item.id === oldRuntime.id;
                })
              : null;
            const runtime =
              keptRuntime && (keptRuntime.selectable || anySelectable)
                ? keptRuntime
                : setup.detectedRuntimes.find(function (item) {
                    return item.selectable && item.id === slot.runtime?.id;
                  }) ||
                  setup.detectedRuntimes.find(function (item) {
                    return item.selectable;
                  }) ||
                  slot.runtime;
            return {
              slot: old
                ? {
                    ...slot,
                    selected: old.slot.selected,
                    initialModelIndex: undefined,
                    ...(runtime
                      ? {
                          runtime,
                          customModel: old.slot.customModel,
                          serviceTier: old.slot.serviceTier,
                        }
                      : {}),
                    form:
                      runtime && oldRuntime && runtime.id === oldRuntime.id
                        ? old.slot.form
                        : {
                            ...slot.form,
                            ...Object.fromEntries(
                              [
                                'name',
                                'displayName',
                                'nickname',
                                'mentionPatterns',
                                'roleDescription',
                                'personality',
                              ].map((key) => [key, old.slot.form[key]]),
                            ),
                          },
                  }
                : slot,
              adjusting: old?.adjusting,
              runtime: runtime || slot.runtime,
            };
          });
          const refreshedIds = new Set(refreshed.map((row) => row.slot.id));
          const rows = refreshed.concat(
            setup.rows.filter(
              (row) =>
                !refreshedIds.has(row.slot.id) &&
                (row.created ||
                  row.slot.creationForm ||
                  (starting && setup.detectedRuntimes.some((runtime) => runtime.id === row.slot.runtime?.id))),
            ),
          );
          const initialReady = !setup.rows.length && setup.readiness?.state === 'ready';
          const firstReady = setup.firstRun && initialReady;
          const catalogs = rows
            .filter((row) => row.runtime && !row.created && (row.slot.selected || !row.slot.supplemental))
            .map((row) => {
              const catalog = nativeRuntimePreferences(row, row.runtime);
              if (!firstReady || !row.loading) return catalog;
              return catalog.then(() => {
                if (S.nativeSetup === setup && rows.some((item) => item.loading)) chatDataRender();
              });
            });
          // The first confirmed team can be shown once pending rows have their own loading locks.
          // A re-detect keeps the previous choices locked until the entire replacement is ready.
          if (firstReady) {
            setup.rows = rows;
            setup.detecting = false;
          }
          if (initialReady) chatDataRender();
          await Promise.all(catalogs);
          if (!firstReady) setup.rows = rows;
        })
        .catch(function (error) {
          if (S.nativeSetup !== setup) return;
          setup.detectedRuntimes = [];
          setup.readiness = { state: 'failed', action: 'retry' };
          setup.submitError = error.message;
        })
        .finally(function () {
          if (S.nativeSetup !== setup) return;
          setup.detecting = false;
          // Readiness alone is not trustworthy: older hosts still report
          // "ready" after every probe timed out. Keep retrying while the
          // snapshot is empty or explicitly asks for a retry, bounded by
          // retryCount so a genuinely empty machine eventually settles.
          const detectedRuntimes = setup.detectedRuntimes || [];
          const partialFailures = setup.partialFailures || [];
          const hasSelectableRuntime = detectedRuntimes.some(function (runtime) {
            return runtime.selectable;
          });
          const incompleteProbe = !hasSelectableRuntime && partialFailures.length > 0;
          // Creation stays locked whenever the host reports 'starting', so the bounded
          // recheck must follow that same lock. Answered clients and partial failures are
          // progress, not a reason to stop rechecking; only a ready team with partial
          // failures is a usable final state.
          const waitingForBundled = setup.readiness?.state === 'starting';
          const retryableProbe =
            waitingForBundled ||
            setup.readiness?.action === 'retry' ||
            (!!setup.readiness && setup.readiness.state !== 'ready') ||
            incompleteProbe;
          if (
            S.nativeSetup === setup &&
            S.popOn.nativeSetup &&
            S.route === setup.route &&
            (waitingForBundled || !hasSelectableRuntime) &&
            retryableProbe &&
            !setup.submitError &&
            setup.retryCount < 6
          ) {
            nativeRetryTimer = setTimeout(
              function () {
                nativeRetryTimer = undefined;
                if (S.nativeSetup === setup && S.popOn.nativeSetup && S.route === setup.route)
                  return A.nativeDetect({ refresh: false, startupRetry: true });
              },
              Math.min(1500 + setup.retryCount * 125, 2000),
            );
          }
          return chatDataRender();
        }),
    );
  };

  VM.nativeSetup = function () {
    const g = S.nativeSetup;
    if (!g) return null;
    const readyRuntimes = g.detectedRuntimes.filter((runtime) => runtime.selectable);
    // A starting host answers with partial clients; they may be shown as progress but must not
    // become selectable rows or unlock creation before the final scan arrives.
    const provisional = g.readiness?.state === 'starting';
    // Three orthogonal async states: detecting (nativeDetect), creating (nativeCreate), and each row's
    // own model catalog load. `anyBusy` is only the re-entry lock; it never drives copy or progress.
    const anyBusy = !!(g.detecting || g.creating || g.rows.some((row) => row.loading));
    // Where "configure this client" can actually go, from generic contract fields only (never a named
    // plugin/vendor). `inline` means there is no page to send the user to: the row itself carries the
    // model picker / login command, so we show guidance instead of a dead-end button.
    function nativeSetupDestination(runtime, state) {
      const pluginId =
        runtime.pluginId ||
        (typeof runtime.id === 'string' && runtime.id.startsWith('plugin:')
          ? runtime.id.slice('plugin:'.length).split('/')[0]
          : '');
      if (state === 'ready' || state === 'unavailable' || state === 'partialFailure' || runtime.readiness?.loginCommand)
        return { target: 'inline', pluginId };
      if (runtime.setupTarget === 'accounts' || runtime.setupTarget === 'inline')
        return { target: runtime.setupTarget, pluginId };
      const detail = pluginId && placementData().pluginDetails?.[pluginId];
      if (runtime.setupTarget === 'plugin' || detail?.configFields?.length)
        return { target: pluginId ? 'plugin' : 'pluginList', pluginId };
      if (runtime.clientId && meta?.accounts?.some((account) => account.clientId === runtime.clientId))
        return { target: 'accounts', pluginId };
      return { target: 'inline', pluginId };
    }
    const detectedRuntimes = g.detectedRuntimes.map(function (runtime) {
      const state = nativeRuntimeState(runtime);
      const destination = nativeSetupDestination(runtime, state);
      const loginCommand = state === 'loginRequired' ? runtime.readiness?.loginCommand : undefined;
      let setupHint = state === 'ready' ? '' : runtime.setupHint;
      if (state === 'unavailable') {
        const command = runtime.readiness?.status === 'not_installed' && runtime.setupHint;
        setupHint = tc('nativeSetup.missingCommand', command || runtime.label);
      } else if (state === 'partialFailure') {
        setupHint = tc('nativeSetup.probeFailed', runtime.setupHint || runtime.label);
      } else if (state === 'loginRequired' && !loginCommand && destination.target === 'inline') {
        setupHint = tc('nativeSetup.signInHint', setupHint || runtime.label);
      } else if (state === 'needsConfig' && !setupHint && destination.target === 'inline') {
        setupHint = tc('nativeSetup.inlineSetupHint');
      }
      return {
        id: runtime.id,
        label: runtime.label,
        state,
        selectable: runtime.selectable,
        statusLabel: tc('nativeSetup.' + state),
        loginCommand,
        setupTarget: destination.target,
        pluginId: destination.pluginId,
        setupLabel:
          destination.target === 'accounts'
            ? tc('nativeSetup.openAccounts')
            : destination.target === 'plugin' || destination.target === 'pluginList'
              ? tc('nativeSetup.openSettings')
              : '',
        setupHint,
      };
    });
    const runtimeOptions = [
      { v: '', label: tc('nativeSetup.chooseClient'), why: tc('nativeSetup.chooseClient') },
    ].concat(
      detectedRuntimes.map((runtime) => ({
        v: runtime.id,
        label: runtime.label,
        why: runtime.selectable ? '' : runtime.statusLabel,
      })),
    );
    const aliases = new Set(g.occupiedAliases);
    const conflicts = new Set();
    const owners = new Map();
    g.rows.forEach(function ({ slot, created }) {
      if (!slot.selected || !slot.selectable) return;
      const handles = created?.mentionPatterns || splitList(slot.form.mentionPatterns);
      if (!handles.length) conflicts.add(slot.id);
      handles.forEach(function (handle) {
        const key = '@' + handle.replace(/^@/, '').trim().toLowerCase();
        const owner = owners.get(key);
        if (key === '@' || aliases.has(key) || (owner && owner !== slot.id)) conflicts.add(slot.id);
        if (owner && owner !== slot.id) conflicts.add(owner);
        owners.set(key, slot.id);
      });
    });
    const options = (values, label) =>
      values?.length
        ? values.map(({ value, label: text }) => ({ v: value, label: value === '' ? label : text }))
        : [{ v: '', label }];
    const rows = g.rows.map(function (row, index) {
      const p = row.slot;
      const form = p.form;
      const switching = row.pendingRuntime && row.pendingRuntime.id !== p.runtime?.id;
      // Keep pending edits and created receipts during a retry, without offering a stale catalog.
      const unconfirmed = !row.created && (!readyRuntimes.length || provisional);
      const caps = switching || unconfirmed ? undefined : row.capabilities;
      // `default` is a follow-local sentinel some clients persist as a model id. Normalize it at both
      // the input and the stored form so no surface can render the raw sentinel.
      const sentinelModel = (value) => (value === 'default' ? '' : value);
      const formDefault = sentinelModel(form.defaultModel);
      const modelInput = switching
        ? ''
        : sentinelModel(row.modelInput !== undefined ? row.modelInput : form.defaultModel);
      const existingId = row.created?.id || p.existingId;
      const selectable = !unconfirmed && p.selectable && !existingId && !p.identityConflict;
      // A failed creation request leaves no snapshot lock. A failed probe needs a live catalog before retry.
      const creating = !!row.creating;
      const locked = !!(g.detecting || row.loading || creating || existingId || unconfirmed);
      const disabled = locked || !selectable;
      const fieldIds = Object.fromEntries(
        [
          'runtime',
          'model',
          'effort',
          'speed',
          'carrier',
          'account',
          'nickname',
          'handle',
          'roleDescription',
          'personality',
        ].map((key) => [key, 'native-' + p.id + '-' + key]),
      );
      const unavailable = tc('nativeSetup.needsConfig');
      const follow = tc('nativeSetup.followNative');
      // The default row keeps the empty value ('' means "follow the local default") but says which
      // default it follows, so the control itself answers "which model will actually run".
      const defaultModelStatus = caps?.defaultModelStatus;
      const concreteDefaultModel = caps?.defaultModel && caps.defaultModel !== 'default' ? caps.defaultModel : '';
      const concreteDefaultLabel =
        caps?.defaultModelLabel && caps.defaultModelLabel !== 'default' ? caps.defaultModelLabel : '';
      let modelDefaultLabel = concreteDefaultLabel
        ? nativeDefaultLabel(
            {
              ...caps,
              defaultModel: concreteDefaultModel || caps.defaultModel,
              defaultModelLabel: concreteDefaultLabel,
            },
            true,
          )
        : concreteDefaultModel
          ? nativeDefaultLabel({ ...caps, defaultModelLabel: '' }, true)
          : '';
      const defaultUnreported = defaultModelStatus === 'unreported' || defaultModelStatus === 'unavailable';
      let followModel = modelDefaultLabel
        ? tc('nativeSetup.followNativeModel', modelDefaultLabel)
        : defaultUnreported
          ? tc('composerPop.memberModel.' + defaultModelStatus)
          : follow;
      // An empty value means inheritance, never a selectable reasoning level by itself.
      const levels = caps?.effortOptions?.filter(({ value }) => value.trim()) || [];
      const effortManaged = !levels.length;
      const followEffort = caps?.defaultEffortLabel
        ? tc('nativeSetup.followNativeEffort', caps.defaultEffortLabel)
        : effortManaged
          ? tc('nativeSetup.managedEffort')
          : follow;
      const effortHint =
        !row.loading && caps && effortManaged
          ? tc(
              caps.defaultModelStatus === 'unavailable'
                ? 'nativeSetup.effortUnavailable'
                : 'nativeSetup.effortNotReported',
            )
          : '';
      const modelOptions = options(caps?.modelOptions, caps ? followModel : unavailable);
      if (caps && !modelOptions.some(({ v }) => v === '')) modelOptions.unshift({ v: '', label: followModel });
      // A probed model list outranks the "not reported" fallback: preselect the first concrete model
      // instead of telling the user the client's model is unknown.
      const concreteOption = modelOptions.find((option) => option.v && option.v !== 'default');
      if (!modelDefaultLabel && defaultUnreported && concreteOption) {
        modelDefaultLabel = concreteOption.label || concreteOption.v;
        followModel = tc('nativeSetup.followNativeModel', modelDefaultLabel);
        for (const option of modelOptions) if (option.v === '' || option.v === 'default') option.label = followModel;
      }
      // A stale option carrying the `default` sentinel is the same follow-local choice: show the
      // resolved local model in the same format as Codex/Kimi/DSH instead of a bare "default".
      for (const option of modelOptions) if (option.v === 'default') option.label = followModel;
      const carrierOptions = caps?.carrierOptions?.length > 1 ? options(caps.carrierOptions) : null;
      const currentCarrier =
        caps &&
        !row.loading &&
        !row.error &&
        !carrierOptions &&
        form.carrier &&
        (p.runtime?.installed !== false || form.configurationSource === 'managed_account')
          ? tc('nativeSetup.currentCarrier', form.carrier)
          : '';
      const accountOptions = caps?.accountOptions?.some(({ value }) => !!value)
        ? options(caps.accountOptions, follow)
        : null;
      const speed = caps?.speed;
      const fastUnavailable = speed?.fastDisabledReason ? tc('nativeSetup.fastUnavailable') : '';
      const tierLabel = (tier) =>
        tier === 'standard' ? tc('nativeSetup.standard') : tier === 'fast' ? tc('nativeSetup.fast') : '';
      // The empty option means "follow the local default": name that default tier instead of a
      // vague label, e.g. `标准（跟随本机）` or `极速（跟随本机）`.
      const defaultSpeedLabel = caps?.defaultServiceTierLabel || tierLabel(caps?.defaultServiceTier);
      const followSpeed = defaultSpeedLabel ? tc('nativeSetup.followNativeSpeed', defaultSpeedLabel) : follow;
      const speedOptions =
        speed &&
        options(speed.options, followSpeed).map((option) => {
          const label = tierLabel(option.v);
          return label ? { ...option, label } : option;
        });
      if (fastUnavailable) speedOptions.push({ v: 'fast', label: tc('nativeSetup.fast'), why: fastUnavailable });
      return {
        id: p.id,
        name: form.displayName,
        avatar: { name: form.displayName, avatarPath: form.avatar, tint: (index % 5) + 1 },
        roleLabel: p.roleLabel,
        supplemental: p.supplemental,
        form,
        handle: form.mentionPatterns,
        runtimeOptions,
        modelInput: switching
          ? ''
          : modelInput !== ''
            ? modelInput
            : modelDefaultLabel
              ? followModel
              : concreteOption?.v || formDefault || '',
        modelDefaultLabel,
        modelValue: switching
          ? ''
          : modelInput !== ''
            ? modelInput
            : modelDefaultLabel
              ? ''
              : concreteOption?.v || formDefault || '',
        modelPlaceholder: row.loading ? tc('nativeSetup.loadingModels') : caps ? followModel : unavailable,
        modelOptions,
        effortOptions: [{ v: '', label: followEffort }, ...levels.map(({ value, label }) => ({ v: value, label }))],
        effortManaged,
        effortDisplay: switching ? '' : caps ? followEffort : unavailable,
        accountOptions,
        accountDisabled: locked || !p.runtime?.selectable || (accountOptions?.length ?? 0) < 2,
        runtimeDisabled: locked || !readyRuntimes.length,
        selectionDisabled: locked || (!p.selected && !selectable),
        modelDisabled: locked || !p.runtime?.selectable || !caps,
        effortDisabled: locked || row.loading || !p.runtime?.selectable,
        speedOptions,
        serviceTier: p.serviceTier || '',
        hasExtras: !!(
          speed ||
          carrierOptions ||
          currentCarrier ||
          accountOptions ||
          caps?.modelRequired ||
          effortHint ||
          caps?.defaultModelLabel ||
          caps?.defaultEffortLabel
        ),
        carrier: form.carrier,
        carrierDisabled: locked || !p.runtime?.selectable,
        carrierLabel: [tc('nativeSetup.carrier'), p.runtime?.label].filter(Boolean).join(' · '),
        carrierOptions,
        currentCarrier,
        identityConflict: p.identityConflict,
        aliasConflict: !existingId && conflicts.has(p.id),
        identityFields: ['nickname', 'mentionPatterns', 'roleDescription', 'personality'].map((key) => ({
          id: fieldIds[key === 'mentionPatterns' ? 'handle' : key],
          key,
          label: tc(key === 'mentionPatterns' ? 'nativeSetup.handle' : 'memberForm.fields.' + key),
          value: form[key],
          rows: key === 'personality' ? 3 : 0,
          disabled,
        })),
        runtime: row.pendingRuntime || p.runtime,
        selected: p.selected,
        existingId,
        selectable,
        disabled,
        loading: row.loading,
        creating,
        capabilities: caps,
        effortHint,
        adjusting: !!row.adjusting,
        error: row.error,
        fieldIds,
      };
    });
    const selected = rows.filter((row) => row.selected && !row.existingId);
    const guide = S.nativeSetupFrom === 'guide';
    const hasCreated = g.rows.some((row) => row.created);
    const initialScan = g.detecting && !rows.length && !(g.readiness?.state === 'ready' && detectedRuntimes.length);
    return {
      items: rows.filter((row) => !row.supplemental || row.selected || row.existingId),
      supplemental: rows.filter((row) => row.supplemental && !row.selected && !row.existingId),
      detectedRuntimes,
      showDetectionSummary: !initialScan && (!g.readiness || g.readiness.state === 'ready'),
      initialScan,
      noClients: !g.detecting && !readyRuntimes.length && (!g.readiness || g.readiness.state === 'ready'),
      showSupplemental: rows.some((row) => row.supplemental && !row.selected && !row.existingId),
      readyRuntimes,
      readyCount: detectedRuntimes.filter((runtime) => runtime.state === 'ready').length,
      totalCount: g.detectedRuntimes.length,
      singleClientReuseMode: g.singleClientReuseMode,
      createLabel: g.creating
        ? tc('nativeSetup.creating', g.createdProgress?.done || 0, g.createdProgress?.total || selected.length)
        : tc(
            hasCreated ? 'nativeSetup.continue' : guide ? 'nativeSetup.createGuide' : 'nativeSetup.create',
            selected.length,
          ),
      busy: anyBusy,
      anyBusy,
      detecting: !!g.detecting,
      creating: !!g.creating,
      retrying: !!nativeRetryTimer,
      detectLabel: g.detecting ? tc('nativeSetup.detecting') : tc('nativeSetup.detect'),
      guide,
      createDisabled:
        anyBusy ||
        provisional ||
        !selected.length ||
        selected.some((row) => !row.selectable || !row.capabilities || row.error || row.aliasConflict),
      canEnter: !selected.length && hasCreated,
      submitError: g.submitError,
      failedPartner: g.failedPartner,
      readiness: g.readiness && g.readiness.state !== 'ready' ? g.readiness : null,
      partialFailureCount: (g.partialFailures || []).length,
    };
  };

  A.nativeCopyLogin = function (data) {
    const command = S.nativeSetup.detectedRuntimes.find((runtime) => runtime.id === data.id)?.readiness?.loginCommand;
    if (command) return copyText(command);
  };

  A.nativeSelect = async function (data) {
    const setup = S.nativeSetup;
    const row = setup.rows.find((item) => item.slot.id === data.id);
    if (setup.detecting || row.creating || row.loading || row.created || (!row.slot.selected && !row.slot.selectable))
      return;
    row.slot.selected = !row.slot.selected;
    if (row.slot.selected && !row.capabilities) {
      const update = nativeRuntimePreferences(row, row.runtime || row.slot.runtime);
      render(true);
      await update;
    }
    render(true);
  };

  A.nativeAdjust = function (data) {
    const row = S.nativeSetup.rows.find((item) => item.slot.id === data.id);
    row.adjusting = !row.adjusting;
    render(true);
  };

  INPUTS.nativeIdentity = function (e) {
    const { id, k } = e.target.dataset;
    const row = S.nativeSetup.rows.find((item) => item.slot.id === id);
    if (S.nativeSetup.detecting || row.creating || row.loading || row.created) return;
    row.slot.form[k] = e.target.value;
    if (k === 'nickname') row.slot.form.displayName = e.target.value;
  };
  CHANGES.nativeIdentity = function (e) {
    INPUTS.nativeIdentity(e);
    render(true);
  };

  INPUTS.nativeModelInput = function (e) {
    const row = S.nativeSetup.rows.find((item) => item.slot.id === e.target.dataset.id);
    // The model field can wrap visually, but the model identifier is still a single line.
    if (e.target.value.includes('\n')) e.target.value = e.target.value.replaceAll('\n', '');
    row.modelInput = e.target.value;
  };

  CHANGES.nativePreference = async function (e) {
    const { id, k } = e.target.dataset;
    const picked = e.detail?.comboValue;
    const value = picked ?? e.target.value;
    const setup = S.nativeSetup;
    const row = setup.rows.find((item) => item.slot.id === id);
    if (setup.detecting || row.creating || row.loading || row.created) return;
    if (k === 'effort') {
      row.slot.form.cliEffort = value;
    } else if (k === 'speed') {
      row.slot.serviceTier = value;
    } else {
      const runtime = k === 'runtime' ? setup.detectedRuntimes.find((item) => item.id === value) : row.slot.runtime;
      const changes = k === 'runtime' ? {} : { [k]: value };
      if (k === 'model') {
        row.modelInput = value;
        changes.model = value.trim();
        if (picked === undefined && changes.model) changes.customModel = true;
      }
      const update = nativeRuntimePreferences(row, runtime, changes, k === 'runtime');
      render(true);
      await update;
    }
    render(true);
  };

  A.nativeCreate = async function () {
    const setup = S.nativeSetup;
    if (VM.nativeSetup().createDisabled) return;
    setup.creating = true;
    setup.submitError = '';
    setup.failedPartner = null;
    const targets = setup.rows.filter(
      ({ slot, created }) => slot.selected && slot.selectable && !created && !slot.existingId && !slot.identityConflict,
    );
    setup.createdProgress = { done: 0, total: targets.length };
    targets.forEach((row) => {
      row.creating = true;
    });
    render(true);
    try {
      // Complete slow client preparation before any successful write can prompt a reload.
      const prepared = await Promise.allSettled(
        targets.map(async (row) => {
          const { slot, capabilities } = row;
          const { form } = slot;
          // Desktop freezes a route in the member patch. Validate the displayed native tuple through
          // the same inspection as an explicit choice, keeping the editor's follow-local value empty.
          const followDesktop =
            slot.runtime?.id === officialDshAdapter &&
            form.configurationSource === 'native_tool' &&
            !form.accountRef &&
            !form.defaultModel &&
            capabilities?.defaultModelStatus === 'reported' &&
            capabilities.defaultModel?.startsWith('[');
          const input = JSON.stringify(
            followDesktop ? { ...slot, form: { ...form, defaultModel: capabilities.defaultModel } } : slot,
          );
          if (row.prepared?.input !== input) {
            const preparedForm = await act('nativePrepare', { value: input });
            row.prepared = { input, value: JSON.stringify({ ...slot, form: preparedForm }) };
          }
          return row.prepared.value;
        }),
      );
      const models = targets.flatMap(({ slot: { form }, capabilities }, index) => {
        if (
          prepared[index].status !== 'fulfilled' ||
          !usesLocalDefaults(form) ||
          !capabilities?.defaultModel ||
          capabilities.defaultModelStatus === 'unavailable'
        )
          return [];
        if (form.defaultModel && (form.defaultModel !== capabilities.defaultModel || !capabilities.defaultEffortLabel))
          return [];
        return [
          {
            catId: form.catId,
            ref: form.acpAgentProvider || form.clientId,
            carrier: form.carrier,
            defaultModel: capabilities.defaultModel,
            defaultModelLabel: capabilities.defaultModelLabel || capabilities.defaultModel,
            defaultEffortLabel: capabilities.defaultEffortLabel || '',
          },
        ];
      });
      if (models.length) {
        try {
          const owner = chatPort.themeReadScope?.snapshot().ownerUserId;
          sessionStorage.setItem('clowder:team-models', JSON.stringify({ at: Date.now(), owner, models }));
        } catch {
          // Storage may be disabled. The normal live read remains authoritative.
        }
      }
      // Submit all prepared roles together and keep successful receipts independent of sibling failures.
      const results = await Promise.allSettled(
        prepared.map(async (result, index) => {
          if (result.status === 'rejected') throw result.reason;
          const row = targets[index];
          row.created = await act('nativeCreate', { journeyId: setup.journeyId, value: result.value });
          setup.createdProgress.done += 1;
          row.creating = false;
          render(true);
        }),
      );
      const failed = results.findIndex((result) => result.status === 'rejected');
      if (failed !== -1) {
        const active = targets[failed].slot;
        setup.failedPartner = { name: active.form.displayName, client: active.runtime.label };
        setup.submitError = results[failed].reason.message;
        return;
      }
      await finishNativeSetup(setup);
    } catch (error) {
      setup.submitError = error.message;
    } finally {
      setup.creating = false;
      targets.forEach((row) => {
        row.creating = false;
      });
      render(true);
    }
  };

  A.nativeReadinessAction = function (data) {
    if (data?.action === 'retry') return A.nativeDetect({ refresh: true });
    if (S.nativeSetup.detecting || S.nativeSetup.creating) return;
    const target = data?.target || 'pluginList';
    const pluginId = data?.pluginId || '';
    // No settings page for this client: keep the builder open and let the row's own model picker /
    // login command do the job instead of bouncing the user into an empty plugin detail page.
    if (target === 'inline' && data?.id) {
      S.nativeSetup.inlineHint = true;
      render(true);
      return;
    }
    if (target === 'plugin' && !pluginId) {
      S.nativeSetup.inlineHint = true;
      render(true);
      return;
    }
    // Remember where the builder was so coming back from settings reopens it (the guide or the
    // members page never strands the user mid-setup).
    S.nativeSetupResume = { route: S.route, from: S.nativeSetupFrom };
    S.popOn.nativeSetup = false;
    S.nativeSetup = null;
    S.nativeSetupFrom = null;
    if (target === 'accounts') go('accounts');
    else if (target === 'plugin') go('extItem-' + pluginId);
    else go('ext');
    render(true);
  };

  async function finishNativeSetup(setup) {
    // From the guide, or a first-run workspace reached through Settings → Members: both enter the
    // welcome group chat. Adding cats to an existing roster keeps the user where they were.
    const enterWelcome = setup.firstRun === true || S.nativeSetupFrom === 'guide';
    if (enterWelcome && typeof A.qsEnter === 'function') {
      const cats = setup.rows
        .filter((row) => row.created)
        .map(({ created, slot, capabilities }) => ({
          id: created.id,
          name: created.nickname || created.displayName || created.name || slot.form.displayName,
          handle: created.mentionPatterns?.[0] || slot.form.mentionPatterns,
          model: dshRouteLabel(created.defaultModel, true) || (capabilities && nativeDefaultLabel(capabilities)),
          effort: created.cli?.effort || capabilities?.defaultEffortLabel,
          speed: created.cli?.serviceTier,
          carrier: slot.form.carrier,
          roleLabel: slot.roleLabel,
        }));
      setup.entering = true;
      try {
        if (!(await A.qsEnter({ cats, from: S.nativeSetupFrom || 'guide', firstRun: setup.firstRun === true }))) {
          S.popOn.nativeSetup = true;
          return;
        }
      } finally {
        setup.entering = false;
      }
    } else {
      await read();
    }
    S.nativeSetup = null;
    S.nativeSetupFrom = null;
    S.popOn.nativeSetup = false;
  }

  A.nativeSetupSkip = function () {
    if (S.nativeSetup.creating) return;
    if (nativeRetryTimer !== undefined) clearTimeout(nativeRetryTimer);
    nativeRetryTimer = undefined;
    const from = S.nativeSetupFrom;
    S.nativeSetup = null;
    S.nativeSetupFrom = null;
    S.popOn.nativeSetup = false;
    if (from === 'guide') {
      S.guideDismissedThisSession = true;
      settleHold(chatAction('guideEntryDismiss'));
    }
    render(true);
  };

  A.nativeSetupDone = async function () {
    const setup = S.nativeSetup;
    if (!setup || setup.detecting || setup.creating) return;
    try {
      await finishNativeSetup(setup);
    } finally {
      render(true);
    }
  };

  A.memberCloudRestore = async function () {
    const state = draft();
    try {
      const receipt = await act('memberCloudRestore', { id: state.id, expectedRevision: state.revision });
      state.member = receipt;
      state.revision = receipt.configurationRevision;
      state.form = pdlClone(receipt.form);
      state.original = pdlClone(receipt.form);
      state.saveError = '';
    } catch (error) {
      state.saveError = error.code || error.message;
    }
    render(true);
  };
  A.canonAvatarOpen = function (data) {
    const c = meta.canon;
    dialog({
      kind: 'canonAvatar',
      args: {
        current: c.current,
        versions: c.versions.map(function (v) {
          return Object.assign({}, v, { superseded: !!v.supersededReason });
        }),
      },
      on: function () {
        return A.canonAvatar({ id: data.id, version: picked('canon-v'), reason: val('dlg-in') }, fileOf('canon-file'));
      },
    });
  };
  A.canonAvatar = async function (data, file) {
    const c = meta.canon,
      reason = data.reason.trim();
    if (!reason) throw new Error(tc('hub.detail.reason'));
    const selected = c.versions.find(function (v) {
      return v.id === data.version;
    });
    if (!file && !selected) throw new Error(tc('common.select'));
    const body = { operationId: PLATFORM.uuid(), reason: reason, expectedBindingRevision: c.bindingRevision };
    if (!file) {
      body.indexedVersionRef = selected.id;
      body.expectedAssetRevision = selected.assetRevision;
    }
    meta.canon = await act('memberCanonSave', { id: data.id, value: JSON.stringify(body) }, file);
    editor.form.avatar = editor.original.avatar = meta.canon.avatar;
    editor.revision = cats().find(function (cat) {
      return cat.id === data.id;
    }).configurationRevision;
    render(true);
  };
  document.addEventListener('change', async function (e) {
    const target = e.target;
    if (
      target.type === 'file' &&
      target.files &&
      target.files[0] &&
      memberFields[target.dataset.k] === 'voiceRefAudio' &&
      target.closest('#mform')
    ) {
      const editing = editor;
      try {
        const receipt = await act('memberRefAudioUpload', {}, target);
        editing.form.voiceRefAudio = receipt.url;
        render(true);
      } catch (error) {
        toast(error.message, null, 'danger');
      }
      return;
    }
    if (target.type !== 'file' || !target.files || !target.files[0] || !target.closest('.ava-up')) return;
    const owner =
      S.dialog &&
      S.dialog.fields &&
      S.dialog.fields.find(function (row) {
        return row.id === 'ow-ava';
      });
    const editing = editor;
    if (!owner && (!editor || !target.closest('#mform'))) return;
    try {
      const url = await act('avatarUpload', {}, target);
      if (owner) {
        owner.value = url;
        owner.avatar.lead.avatarPath = api.file(url);
      } else editing.form.avatar = url;
      render(true);
    } catch (error) {
      if (owner) dlgError(error.message);
      else toast(error.message, null, 'danger');
    }
  });
}
