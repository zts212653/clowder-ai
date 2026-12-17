/* Project-owned package declarations. Rendering stays in the existing PDL tables and page.plug. */
'use strict';
function bindPluginSpaces() {
  const fragments = {};
  const indexes = new Map();
  const inflightIndexes = new Set();
  let loaded = false,
    load = 'loading',
    started = false,
    deferredOpen,
    pendingInventoryRead,
    inventoryRefreshPromise,
    inventoryRefreshPending,
    inventoryRetryTimer;
  // plugin id → the fragment it is registered with: install, update and uninstall re-register only what changed
  const registered = {};
  // Installed rows from the inventory this bind reads directly. placementData() carries the host projection,
  // which the host publishes on its own schedule (startup snapshots are coalesced until the boot flush); a
  // fragment must not be dropped just because its row has not reached that snapshot yet.
  let inventoryRows = new Map();
  let companion = { load: 'loading' };
  // The export view has no project data: no plugin identities to resolve.
  const normalizePluginRows = function (value) {
    if (Array.isArray(value)) return value;
    return Array.isArray(value?.plugins) ? value.plugins : undefined;
  };
  const pluginRows = function () {
    return normalizePluginRows(placementData()?.plugins) ?? [];
  };
  const mutationErrors = {};
  const initialSetupPath = '/api/plugin-manager/initial-setup';
  let initialSetup, watchingInitialSetup, initialSetupTimer, initialSetupRead, initialSetupRetry, initialSetupError;

  function setupRequestError(error) {
    if (error?.status === 404) return 'unsupported';
    if (error?.status === 401 || error?.status === 403) return 'denied';
    if (error?.status === 408 || error?.status === 504 || error?.name === 'TimeoutError') return 'timeout';
    return 'disconnected';
  }

  async function refreshInitialSetup() {
    if (initialSetupRead) return initialSetupRead;
    clearTimeout(initialSetupTimer);
    initialSetupRead = api
      .get(initialSetupPath)
      .then(function (next) {
        if (!next) return;
        const refreshList = initialSetup && next.completed > initialSetup.completed;
        initialSetup = next;
        initialSetupError = '';
        if (refreshList) settleHold(read());
        render(true);
      })
      .catch(function (error) {
        initialSetupError = setupRequestError(error);
        initialSetup = undefined;
        render(true);
      })
      .finally(function () {
        initialSetupRead = undefined;
        if (
          watchingInitialSetup &&
          initialSetup &&
          initialSetup.status !== 'complete' &&
          !initialSetupError &&
          !initialSetupRetry
        ) {
          initialSetupTimer = setTimeout(refreshInitialSetup, 2_000);
        }
      });
    return initialSetupRead;
  }

  let viewingCatalog = false,
    catalogLoaded = false,
    catalogRepaintPending = false;
  // One request per URL in flight: the theme start, the PDL phase and a catalog entry can all
  // ask for the same inventory in the same tick. A coalesced caller shares the first read.
  const singleFlightReads = new Map();
  function readOnce(key, read) {
    const pending = singleFlightReads.get(key);
    if (pending) return pending;
    const promise = Promise.resolve()
      .then(read)
      .finally(function () {
        singleFlightReads.delete(key);
      });
    singleFlightReads.set(key, promise);
    return promise;
  }
  onRender(function () {
    const needsCatalog = ['ext', 'extItem', 'market', 'marketItem'].includes(S.route);
    if (needsCatalog && !viewingCatalog) {
      // Paint from the inventory we already have. Online discovery runs beside it and only settles into the rows.
      if (!loaded) settleHold(pendingInventoryRead || loadInventory(0));
      discoverCatalog();
    }
    viewingCatalog = needsCatalog;
    if (S.route !== 'ext' && S.route !== 'extItem') {
      watchingInitialSetup = false;
      clearTimeout(initialSetupTimer);
      return;
    }
    if (watchingInitialSetup) return;
    watchingInitialSetup = true;
    settleHold(refreshInitialSetup());
  });

  A.initialPluginSetupRetry = function () {
    if (initialSetupRetry) return initialSetupRetry;
    clearTimeout(initialSetupTimer);
    initialSetupError = '';
    initialSetupRetry = api
      .post(initialSetupPath + '/retry', {}, {})
      .then(function (next) {
        initialSetup = next;
        settleHold(read());
      })
      .catch(function (error) {
        initialSetupError = setupRequestError(error);
      })
      .finally(function () {
        initialSetupRetry = undefined;
        render(true);
        if (!initialSetupError) return refreshInitialSetup();
      });
    render(true);
    return initialSetupRetry;
  };
  // Install / update / uninstall in flight, per plugin: the button itself shows it until the request settles.
  const ops = {};
  function pluginOp(id, op, request) {
    ops[id] = op;
    mutationErrors[id] = '';
    render(true);
    request
      .catch(function (error) {
        mutationErrors[id] = error.message;
        return read();
      })
      .then(function () {
        delete ops[id];
        render(true);
      });
  }
  // The plugin list is always read (entries follow it); a pushed operation change re-reads it.
  api.on('cat-cafe:plugin-operation-changed', function () {
    if (inventoryRetryTimer !== undefined) return;
    settleHold(read());
  });
  function opOf(plugin) {
    return ops[plugin.pluginId] || plugin.operation;
  }
  // Only installed plugins are known senders: a plugin that isn't installed has no identity anywhere outside the
  // plugin page, so its messages fall back to their source name / id like any unknown sender.
  pdlReads('who').plugins = function () {
    return Object.fromEntries(
      pluginRows()
        .filter(function (plugin) {
          return plugin.artifact === 'installed';
        })
        .map(function (plugin) {
          return [
            plugin.pluginId,
            { name: plugin.displayName, icon: plugin.icon, instanceId: plugin.pluginInstanceId },
          ];
        }),
    );
  };
  // A detail that can't be read is just missing; its place says so (detailLoad) instead of loading forever.
  const detailFailed = {};
  async function readDetail(id) {
    const plugin = pluginRows().find((item) => item.pluginId === id);
    if (plugin?.artifact !== 'installed' || (loaded && !S.plugins[id]?.installed)) return;
    if (queueIndex(plugin)) readIndexes();
    try {
      await chatPort.action('settingsPluginDetailRead', { id: id });
      delete detailFailed[id];
    } catch {
      detailFailed[id] = true;
    }
    await chatDataRender();
  }
  function ownerPluginId(id) {
    return id === 'companion' ? 'official.companion' : id;
  }
  function choose(matches) {
    const selected = ownerPluginId(S.route === 'extItem' ? S.param : S.extSel);
    return (
      matches.find(function (plugin) {
        return plugin.pluginId === selected;
      }) || matches[0]
    );
  }
  A.companionRead = async function () {
    try {
      companion = Object.assign({ load: '' }, await api.get('/api/concierge/desktop'));
    } catch {
      companion = { load: 'error' };
    }
    await chatDataRender();
  };
  // A lost window, or a ball its owner hid: either can be shown again.
  function companionState() {
    return companion.desktopLost ? 'lost' : companion.presence && companion.presence.state === 'hidden' ? 'hidden' : '';
  }
  // A desktop window row shows whether the window is hidden or lost, and shows it again.
  function companionDesk() {
    if (projectionNeeded) projectionNeeded.add('companion');
    const state = companionState();
    return { lost: state === 'lost', hidden: state === 'hidden', canRestore: !!state, lossId: companion.lossId };
  }
  A.companionRestore = async function (d) {
    const state = companionState();
    if (!state || (state === 'lost' && d.lossId !== companion.lossId)) return;
    try {
      const receipt = await api.post('/api/concierge/desktop/show', {}, {});
      if (!receipt.presence || receipt.presence.state !== 'visible' || receipt.presence.maxAgeMs <= 0) {
        companion.load = 'error';
        return;
      }
      companion = Object.assign({ load: '' }, receipt);
    } catch {
      companion.load = 'error';
    } finally {
      render(true);
    }
  };
  api.on('sources:needed', function (diff) {
    if (diff.added.indexOf('companion') >= 0) settleHold(A.companionRead());
    diff.added.forEach(function (name) {
      if (name.indexOf('pluginDetail:') === 0) settleHold(readDetail(name.slice(13)));
      if (name.indexOf('pluginTools:') === 0) settleHold(chatAction('settingsPluginToolsRead', { id: name.slice(12) }));
      if (name.indexOf('pluginDocumentation:') === 0)
        settleHold(chatAction('settingsPluginDocumentationRead', { id: name.slice('pluginDocumentation:'.length) }));
    });
  });
  // A plugin that isn't installed shows only its list row; only an installed plugin has a detail to read.
  function config(plugin) {
    if (plugin.artifact !== 'installed') return null;
    if (projectionNeeded) projectionNeeded.add('pluginDetail:' + plugin.pluginId);
    const detail = placementData().pluginDetails[plugin.pluginId],
      inst = plugin.pluginId;
    if (!detail) return null;
    const fields = detail.configFields,
      steps = (detail.steps || detail.setupSteps || []).map(function (step) {
        return typeof step === 'string' ? { text: step } : step;
      });
    if (!fields.length && !steps.length && !detail.testable) return null;
    return {
      p: inst,
      test: plugin.artifact === 'installed' && !!detail.testable,
      tested: !!pcfState(inst).tested,
      form: pcfModel(inst, {
        plugin: inst,
        clientLibraries: placementData().pluginLibraries[inst],
        fields: fields,
        steps: steps,
        installed: plugin.artifact === 'installed',
        refresh: function () {
          return readDetail(inst);
        },
        save: async function (updates) {
          // Each save restarts the plugin and moves its revision: write against the current one
          // (only the revision is read here, so the page keeps showing the value being saved).
          const current = await api.get('/api/plugin-manager/plugins/' + encodeURIComponent(inst));
          const receipt = await api.post(
            '/api/plugin-manager/plugins/' + encodeURIComponent(inst) + '/contributions/configuration',
            {},
            { expectedRevision: current.plugin.lifecycleRevision, updates: updates },
          );
          await read();
          await readDetail(inst);
          if (receipt.warning) toast(receipt.warning, null, 'warn');
        },
      }),
      save: { dirty: pcfDirty(inst) },
    };
  }
  S.plugins = {};
  function receivePlugins(rows) {
    const previous = S.plugins;
    const next = Object.fromEntries(
      rows.map(function (plugin) {
        return [plugin.pluginId, { installed: plugin.artifact === 'installed', on: plugin.intent === 'enabled' }];
      }),
    );
    if (
      Object.keys(previous).length === Object.keys(next).length &&
      Object.entries(next).every(function ([id, plugin]) {
        return previous[id]?.installed === plugin.installed && previous[id]?.on === plugin.on;
      })
    )
      return false;
    S.plugins = next;
    return true;
  }
  function retryDelay(error, attempt) {
    if (
      attempt === undefined ||
      attempt >= 3 ||
      error?.name !== 'PdlReadError' ||
      !['TimeoutError', 'TypeError'].includes(error.cause?.name)
    )
      return undefined;
    return attempt === 0 ? 0 : 30_000;
  }
  function queueIndex(plugin, startupAttempt) {
    if (plugin?.artifact !== 'installed' || plugin.consolePdl === 'none' || indexes.has(plugin.pluginId)) return false;
    indexes.set(plugin.pluginId, {
      digest: plugin.packageDigest,
      intent: plugin.intent,
      state: 'queued',
      controller: new AbortController(),
      startupAttempt,
    });
    return true;
  }
  function readIndexes() {
    for (const [id, entry] of indexes) {
      if (inflightIndexes.size >= 2) break;
      if (entry.state !== 'queued' || inflightIndexes.has(id)) continue;
      inflightIndexes.add(id);
      entry.state = 'loading';
      void api
        .get('/api/plugin-manager/pdl/' + encodeURIComponent(id) + '/index', undefined, {
          signal: entry.controller.signal,
        })
        .then(
          function (result) {
            if (indexes.get(id) !== entry) return;
            if (result.fragment) fragments[id] = result.fragment;
            entry.state = 'ready';
          },
          function (error) {
            if (indexes.get(id) !== entry) return;
            entry.state = 'error';
            const delay = retryDelay(error, entry.startupAttempt);
            if (delay === undefined) return;
            entry.startupAttempt += 1;
            if (delay === 0) {
              entry.state = 'queued';
              return;
            }
            entry.retryTimer = setTimeout(function () {
              entry.retryTimer = undefined;
              if (indexes.get(id) !== entry || entry.state !== 'error') return;
              entry.state = 'queued';
              readIndexes();
              if (started) void chatDataRender();
            }, delay);
          },
        )
        .finally(function () {
          inflightIndexes.delete(id);
          if (started && indexes.get(id) === entry) {
            if (register() && deferredOpen?.()) deferredOpen = undefined;
            void chatDataRender();
          }
          readIndexes();
        });
    }
  }
  function retryIndex(entry) {
    if (!entry || entry.state !== 'error') return false;
    clearTimeout(entry.retryTimer);
    entry.retryTimer = undefined;
    entry.startupAttempt = undefined;
    entry.state = 'queued';
    return true;
  }
  function redrawIndexRetries() {
    readIndexes();
    void chatDataRender();
  }
  A.pluginPdlRetry = function (args) {
    if (retryIndex(indexes.get(args.id))) redrawIndexRetries();
  };
  function enabledIndexes() {
    return Array.from(indexes)
      .filter(([id]) => S.plugins[id].on)
      .map(([, entry]) => entry);
  }
  A.pluginsReadRetry = function () {
    if (!loaded) {
      if (load === 'error') return settleHold(read());
      return;
    }
    const failed = enabledIndexes().filter((entry) => entry.state === 'error');
    if (!failed.length) return;
    failed.forEach(retryIndex);
    redrawIndexRetries();
  };
  // Explicit retry for the online directory while the local rows stay on screen.
  A.pluginsCatalogRetry = function () {
    return discoverCatalog(true);
  };
  VM.pluginEntriesLoad = function () {
    if (chatPort.exportMids !== undefined) return '';
    if (load) return load;
    const entries = enabledIndexes();
    if (entries.some((entry) => entry.state === 'error')) return 'error';
    return entries.some((entry) => entry.state !== 'ready') ? 'loading' : '';
  };
  function read() {
    return loadInventory();
  }
  function loadInventory(startupAttempt) {
    if (chatPort.exportMids !== undefined) return Promise.resolve();
    if (pendingInventoryRead) {
      inventoryRefreshPending = true;
      return pendingInventoryRead;
    }
    if (inventoryRefreshPromise) {
      inventoryRefreshPending = true;
      return inventoryRefreshPromise;
    }
    if (loaded) {
      inventoryRefreshPromise = readInventory().finally(function () {
        inventoryRefreshPromise = undefined;
        if (!inventoryRefreshPending) return;
        inventoryRefreshPending = false;
        settleHold(loadInventory());
      });
      return inventoryRefreshPromise;
    }
    clearTimeout(inventoryRetryTimer);
    inventoryRetryTimer = undefined;
    const recovering = load === 'error';
    load = 'loading';
    pendingInventoryRead = readInventory(startupAttempt).finally(function () {
      pendingInventoryRead = undefined;
      if (!inventoryRefreshPending) return;
      inventoryRefreshPending = false;
      if (inventoryRetryTimer === undefined) settleHold(loadInventory());
    });
    if (started && recovering) void chatDataRender();
    return pendingInventoryRead;
  }
  async function readInventory(startupAttempt) {
    let current;
    try {
      // Installed entries and the last known catalog are authoritative locally. Online discovery runs beside this
      // read (discoverCatalog), never through it, so the catalog page paints without waiting for the network.
      current = await readOnce('settingsPluginsRead:local', function () {
        return chatPort.action('settingsPluginsRead', { inventoryOnly: 'true', local: 'true' });
      });
      if (current === false) return;
    } catch (error) {
      if (loaded) return;
      const delay = retryDelay(error, startupAttempt);
      if (delay === 0) return readInventory(startupAttempt + 1);
      load = 'error';
      if (delay !== undefined) {
        inventoryRetryTimer = setTimeout(function () {
          settleHold(loadInventory(startupAttempt + 1));
        }, delay);
      }
      if (started) void chatDataRender();
      return;
    }
    applyInventory(normalizePluginRows(current) ?? pluginRows(), startupAttempt);
    // The local read is authoritative only for local rows. If it replaced a fresh online pass (an invalidation
    // after install/update), the next catalog entry must be allowed to rediscover the online directory.
    catalogLoaded = false;
  }
  function applyInventory(rows, startupAttempt) {
    let changed = receivePlugins(rows) || load !== '';
    const installed = new Map(
      rows.filter((plugin) => plugin.artifact === 'installed').map((plugin) => [plugin.pluginId, plugin]),
    );
    inventoryRows = installed;
    for (const [id, entry] of indexes) {
      const plugin = installed.get(id);
      if (
        plugin &&
        plugin.consolePdl !== 'none' &&
        plugin.packageDigest === entry.digest &&
        plugin.intent === entry.intent
      )
        continue;
      clearTimeout(entry.retryTimer);
      indexes.delete(id);
      delete fragments[id];
      entry.controller.abort();
      changed = true;
    }
    for (const plugin of installed.values()) {
      if (plugin.intent === 'enabled' && queueIndex(plugin, startupAttempt === undefined ? undefined : 0))
        changed = true;
    }
    loaded = true;
    load = '';
    readIndexes();
    if (started ? register() || changed : changed) {
      // Before the PDL phase the rows are already in state; paint them once the phase starts instead of dropping it.
      if (started) void chatDataRender();
      else catalogRepaintPending = true;
    }
  }
  // One online discovery pass at a time. It waits for a local inventory pass to settle (the settings binding keeps
  // only the newest read), is never held by the page's settle signal, and a later invalidation does not queue
  // another serial pass: the next explicit catalog entry retries.
  let catalogDiscovery;
  // True after a discovery pass that did not complete online: the rows on screen are local/last-known. The page
  // keeps them usable and says why the online directory is missing instead of implying a complete catalog.
  let catalogStale = false;
  // The open catalog shows the stale notice, so a state-only change must repaint even when every row is unchanged.
  // A closed catalog repaints from the same state on its next entry.
  function repaintCatalogState() {
    if (!viewingCatalog) return;
    if (started) void chatDataRender();
    else catalogRepaintPending = true;
  }
  function discoverCatalog(force) {
    if (chatPort.exportMids !== undefined || (catalogLoaded && !force)) return catalogDiscovery;
    if (catalogDiscovery) return catalogDiscovery;
    catalogDiscovery = (async function () {
      while (pendingInventoryRead || inventoryRefreshPromise) {
        const current = pendingInventoryRead || inventoryRefreshPromise;
        await current.catch(function () {});
      }
      let current;
      try {
        current = await readOnce('settingsPluginsRead:online', function () {
          return chatPort.action('settingsPluginsRead', { inventoryOnly: 'true', local: 'false' });
        });
      } catch {
        // Offline or slow: the local/built-in rows stay complete and usable. Only a failure with
        // nothing to show is announced as a failed read.
        catalogStale = pluginRows().length === 0;
        if (started) void chatDataRender();
        return;
      }
      if (current === false) return;
      // Only a complete online success marks the catalog loaded. The Host serves a local projection while discovery
      // is over budget, and it reports that as loading/degraded, so the next catalog entry retries discovery.
      catalogLoaded = placementData()?.plugins?.catalog?.status === 'fresh';
      const stale = catalogStale;
      // Degraded/loading means online discovery is still running while the local directory is
      // served; the page must not claim the last read failed when rows are on screen.
      catalogStale = !catalogLoaded && pluginRows().length === 0;
      applyInventory(normalizePluginRows(current) ?? pluginRows(), undefined);
      if (catalogStale !== stale) repaintCatalogState();
    })()
      .catch(function () {})
      .finally(function () {
        catalogDiscovery = undefined;
      });
    return catalogDiscovery;
  }
  onStart('theme', function () {
    // Read inventory alongside the theme. Registration still waits for the PDL phase.
    settleHold(loadInventory(0));
  });
  // A plugin's contributions that did not take effect in this theme (host key, missed insert)
  function skipLines(id) {
    const lines = (PDL_SLOT_REJECTS[id] || [])
      .map(function (x) {
        return { key: x.key, path: [x.slot], reason: x.reason || 'host' };
      })
      .concat(
        (PDL_INSERT_SKIPS[id] || []).map(function (x) {
          return { key: x.id, path: [x.anchor], reason: x.reason };
        }),
      );
    return lines.length ? lines : null;
  }
  function pluginRow(id) {
    const pushed = pluginRows().find(function (item) {
      return item.pluginId === id;
    });
    return pushed || inventoryRows.get(id);
  }
  function register() {
    let changed = false;
    // Resolve anchors against the complete set of changes in this inventory pass.
    let layoutChanged = false;
    const invalidateLayout = () => {
      layoutChanged = true;
    };
    Object.keys(registered).forEach(function (id) {
      if (plugOn(id) && registered[id].fragment === JSON.stringify(fragments[id])) return;
      registered[id].releaseFrames();
      pdlUnregister(id, invalidateLayout);
      delete registered[id];
      changed = true;
    });
    Object.keys(fragments).forEach(function (id) {
      const plugin = pluginRow(id);
      if (registered[id] || !plugin || !plugOn(id)) return;
      const fragment = JSON.stringify(fragments[id]);
      pdlRegister(JSON.parse(fragment), id, plugin, invalidateLayout); // registration tags what it reads: keep the read fragment as read
      registered[id] = { fragment, releaseFrames: frames(id) };
      changed = true;
    });
    if (changed) {
      if (layoutChanged) pdlTreeChanged();
      navStale();
      const order = new Map(pluginRows().map((plugin, i) => [plugin.pluginId, i]));
      // A row the pushed projection has not caught up with still ranks after the rows it did publish.
      let next = order.size;
      inventoryRows.forEach(function (plugin) {
        if (!order.has(plugin.pluginId)) order.set(plugin.pluginId, next++);
      });
      const rank = (id) => order.get(id) ?? -1;
      PDL_PLUGINS.sort((a, b) => rank(a) - rank(b));
      Object.values(PDL_REPLACES).forEach((items) => items.sort((a, b) => rank(a.pk) - rank(b.pk)));
      Object.values(PDL_SLOT_ITEMS).forEach((items) => items.sort((a, b) => rank(a.plugin) - rank(b.plugin)));
    }
    return changed;
  }
  onStart('pdl', function () {
    started = true;
    if (register() || catalogRepaintPending) {
      catalogRepaintPending = false;
      void chatDataRender();
    }
  });
  // A registered plugin is its index; the engine reads its subtree the first time one of its nodes is projected.
  ENGINE_PARTS.pluginRender = chatDataRender;
  ENGINE_PARTS.pluginLoad = function (id) {
    const signal = indexes.get(id)?.controller.signal;
    if (!signal || !plugOn(id)) return Promise.resolve({});
    return api.get('/api/plugin-manager/pdl/' + encodeURIComponent(id), undefined, { signal }).catch(function (error) {
      if (signal.aborted) return {};
      throw error;
    });
  };
  function frameNodes() {
    return Object.keys(PDL_VIEWS).filter(function (key) {
      return PDL_VIEWS[key].type === 'frame';
    });
  }
  function frames(id) {
    const bindings = [];
    function bind(registry, key, view) {
      bindings.push({ registry, key, view, previous: registry[key] });
      registry[key] = view;
    }
    Object.keys(fragments[id].views || {}).forEach(function (key) {
      const frame = PDL_VIEWS[key];
      if (frame?.type !== 'frame') return;
      const view = typeof frame.src === 'string' ? 'page.plug' : key;
      // Whether it opens as a tab is decided by the entry that opens it (pdlOpenOf); this only gives the content
      bind(PANELS, key, function () {
        return pdlView(view);
      });
      if (!frame.route) return;
      bind(PAGES, frame.route, function () {
        S.plugKey = id;
        return pdlView(view);
      });
    });
    return function () {
      if (!plugOn(id)) {
        const nodes = bindings.filter(({ registry }) => registry === PANELS).map(({ key }) => key);
        const retired = new Set(nodes.map((key) => 'node:' + key));
        bindings.filter(({ registry }) => registry === PAGES).forEach(({ key }) => retired.add(key));
        nodes.forEach((key) => Object.keys(REGION_TABS).forEach((region) => rtClose(region, key)));
        navForgetFrames(retired);
      }
      bindings.reverse().forEach(function ({ registry, key, view, previous }) {
        if (registry[key] !== view) return;
        if (previous === undefined) delete registry[key];
        else registry[key] = previous;
      });
      if (!plugOn(id)) navHash();
    };
  }
  VM.plug = function () {
    if (projectionNeeded && S.route === 'companion') projectionNeeded.add('companion');
    const tabFrame = frameNodes().find(function (key) {
      return PV.tabKey === key;
    });
    const plugin = pluginRows().find(function (item) {
      return item.pluginId === (tabFrame ? PDL_VIEWS[tabFrame].plugin : S.plugKey);
    });
    if (!plugin || !plugOn(plugin.pluginId)) return null;
    const key = frameNodes().find(function (k) {
        const value = PDL_VIEWS[k];
        return value.plugin === plugin.pluginId && (tabFrame ? k === tabFrame : value.route === S.route);
      }),
      frame = key && PDL_VIEWS[key].src ? PDL_VIEWS[key] : null;
    // The frame on screen is a source: a plugin whose frame address comes from its own request reads it then.
    if (key && projectionNeeded) projectionNeeded.add('node:' + key);
    return {
      load: S.route === 'companion' ? companion.load : '',
      frame:
        S.route === 'companion'
          ? {
              lost: companionState() === 'lost',
              hidden: companionState() === 'hidden',
              canRestore: !!companionState(),
              lossId: companion.lossId,
            }
          : null,
      src: frame ? api.file(frame.src) : null,
      name: plugin.displayName,
      key: plugin.pluginId,
      to: 'extItem-' + plugin.pluginId,
    };
  };
  VM.ext = function () {
    if (navArg('pluginId')) S.extSel = ownerPluginId(navArg('pluginId'));
    const category = S.extCategory || 'all';
    const failed = initialSetup?.status === 'partial' || initialSetup?.status === 'failed';
    const failures = (initialSetup?.failed || []).map(function ({ pluginId, reason }) {
      const plugin = pluginRows().find((row) => row.pluginId === pluginId);
      return (
        (plugin?.displayName || pluginId) + ' · ' + tc('pluginInitialSetup.reasons.' + reason) + ' (' + reason + ')'
      );
    });
    const setup = {
      ...initialSetup,
      running: !!initialSetupRetry || initialSetup?.status === 'running',
      needsRetry: failed && !initialSetupRetry && !['unsupported', 'denied'].includes(initialSetupError),
      failureText: [tc('pluginInitialSetup.failed'), ...failures].join(' '),
      notice: initialSetupError
        ? tc('pluginInitialSetup.' + initialSetupError)
        : initialSetup?.usingBundledCatalog && initialSetup.status === 'complete'
          ? tc('pluginInitialSetup.bundled')
          : '',
    };
    if (!loaded)
      return { load: load, q: S.extQuery || '', scope: S.extScope || 'all', category, browserGroups: [], setup };
    const query = S.extQuery || '';
    const needle = query.trim().toLowerCase();
    const plugins = pluginRows();
    const matches = plugins.filter(function (plugin) {
      if (category !== 'all' && (category === 'bundled' ? !plugin.bundled : plugin.category !== category)) return false;
      if (!needle) return true;
      const desc = description(plugin);
      return [
        plugin.displayName,
        plugin.pluginId,
        plugin.summaryZh,
        ...(typeof desc === 'string' ? [desc] : [desc.default, ...Object.values(desc.translations || {})]),
        ...(plugin.keywords || []),
        ...(plugin.capabilityTags || []).flatMap((tag) => [tag, tcOr('pluginTaxonomy.capability.' + tag, tag)]),
      ].some((value) => value?.toLowerCase().includes(needle));
    });
    const chosen = choose(matches),
      selected = chosen && row(chosen);
    const scope = S.extScope || 'all',
      catalog = plugins.map(row),
      rows = matches.map(row);
    const groups = [
      { kind: 'attention', items: rows.filter((p) => p.attentionReason || p.hasUpdate) },
      { kind: 'installed', items: rows.filter((p) => p.installed && !p.attentionReason && !p.hasUpdate) },
      { kind: 'available', items: rows.filter((p) => p.artifact === 'absent') },
    ];
    return {
      load: load,
      catalogStale: catalogStale,
      scope: scope,
      category,
      setup,
      counts: {
        all: catalog.length,
        bundled: plugins.filter((plugin) => plugin.bundled).length,
        attention: catalog.filter((p) => p.attentionReason || p.hasUpdate).length,
        installed: catalog.filter((p) => p.installed).length,
        available: catalog.filter((p) => p.artifact === 'absent').length,
      },
      browserGroups: groups.map((g) => ({ kind: g.kind, items: scope === 'all' || scope === g.kind ? g.items : [] })),
      q: query,
      picked: S.route === 'extItem',
      groups: [
        {
          kind: 'installed',
          items: matches
            .filter(function (plugin) {
              return plugin.artifact === 'installed';
            })
            .map(row),
        },
        {
          kind: 'notInstalled',
          items: matches
            .filter(function (plugin) {
              return plugin.artifact !== 'installed';
            })
            .map(row),
        },
      ],
      sel: chosen
        ? Object.assign({}, selected, {
            key: chosen.pluginId,
            detailLoad:
              chosen.artifact !== 'installed' || placementData().pluginDetails[chosen.pluginId]
                ? ''
                : detailFailed[chosen.pluginId]
                  ? 'error'
                  : 'loading',
            pdlLoad: indexes.get(chosen.pluginId)?.state ?? '',
            name: chosen.displayName,
            icon: chosen.icon,
            publisher: chosen.publisher,
            repositoryName:
              chosen.source.kind === 'git' && chosen.source.marketplace ? chosen.source.marketplace.sourceId : '',
            trust: chosen.source.trust,
            closure: chosen.source.dependencyClosure,
            version: chosen.installedVersion || chosen.availableVersion,
            pkg: chosen.source.packageName || '',
            desc: description(chosen),
            retainedRollback: placementData().pluginDetails[chosen.pluginId]?.retainedRollback,
            rollingBack: opOf(chosen) === 'rollback',
            canRestart: !!chosen.actions.repair,
            need: selected.need,
            blocked: S.extBlocked === chosen.pluginId && chosen.config !== 'ready',
            needs: chosen.actions.blockingReasons,
            diag: chosen.diagnostic ? chosen.diagnostic.message : '',
            installed: chosen.artifact === 'installed',
            on: chosen.intent === 'enabled',
            canInstall: selected.canInstall,
            installing: selected.installing,
            updating: selected.updating,
            uninstalling: opOf(chosen) === 'uninstall',
            config: config(chosen),
            hasContrib: !!(
              placementData().pluginDetails[chosen.pluginId] &&
              placementData().pluginDetails[chosen.pluginId].contributions
            ),
            docs: pluginDocs(chosen),
            skips: skipLines(chosen.pluginId),
            connection: null,
            mutationError: mutationErrors[chosen.pluginId] || '',
            bindings: (placementData().pluginDetails[chosen.pluginId]?.bindings || []).map(function (b) {
              return {
                key: b.key,
                title: b.threadTitle || b.threadId,
                sub: b.key,
                args: { pluginId: chosen.pluginId, key: b.key, threadId: b.threadId, createdAt: b.createdAt },
              };
            }),
            address: addressVM(chosen),
            permissions:
              chosen.artifact === 'installed' && placementData().pluginDetails[chosen.pluginId]?.permissions
                ? pluginPermissionsVM(chosen.pluginId, placementData().pluginDetails[chosen.pluginId].permissions.label)
                : null,
          })
        : null,
    };
  };
  // The instance's address (@alias and avatar): editable presentation of this host, not package configuration.
  function addressVM(plugin) {
    const detail = placementData().pluginDetails[plugin.pluginId],
      address = detail && detail.address;
    return address
      ? {
          alias: address.alias,
          custom: !!address.icon,
          who: { kind: 'plugin', id: plugin.pluginId, icon: address.icon ? api.file(address.icon) : undefined },
          off: plugin.intent !== 'enabled',
          args: { p: plugin.pluginId, inst: plugin.pluginInstanceId },
        }
      : null;
  }
  async function addressSave(d, patch) {
    const address = placementData().pluginDetails[d.p].address;
    try {
      await api.post(
        '/api/plugin-manager/instances/' + encodeURIComponent(d.inst) + '/address',
        { method: 'PATCH' },
        Object.assign({ alias: address.alias, icon: address.icon || null, expectedRevision: address.revision }, patch),
      );
    } catch (error) {
      const code = error.status === 403 ? 'forbidden' : error.code;
      const why = tcOf('ext.address.error', code);
      toast(why === 'ext.address.error.' + code ? tc('ext.address.error.unknown') : why, null, 'danger');
      return false;
    }
    window.dispatchEvent(new Event('plugin-targets-changed'));
    await readDetail(d.p);
    toast(tc('ext.address.saved', patch.alias || address.alias));
    return true;
  }
  A.pluginAliasSave = function (d) {
    const alias = (document.getElementById('plugin-alias').value || '').trim().replace(/^@/, '');
    if (!alias) {
      toast(tc('ext.address.error.empty'), null, 'danger');
      return false;
    }
    return addressSave(d, { alias: alias });
  };
  A.pluginIconReset = function (d) {
    return addressSave(d, { icon: null });
  };
  // A new avatar: the same uploadable avatar as the member form; choosing a picture saves it.
  CHANGES.pluginIcon = async function (e) {
    const target = e.target;
    if (!target.files || !target.files[0]) return;
    try {
      const url = await chatPort.action('avatarUpload', {}, target);
      await addressSave({ p: target.dataset.p, inst: target.dataset.inst }, { icon: url });
    } catch (error) {
      toast(error.message, null, 'danger');
    }
  };
  function description(plugin) {
    return plugin.description === undefined ? '' : plugin.description;
  }
  function pluginDocs(plugin) {
    const owner = placementData(),
      detail = owner.pluginDetails[plugin.pluginId];
    if (!detail) return null;
    if (projectionNeeded) projectionNeeded.add('pluginDocumentation:' + plugin.pluginId);
    const active = plugin.intent === 'enabled' && (plugin.live === 'running' || plugin.live === 'degraded');
    const items = detail.contributions || detail.capabilities,
      kinds = {
        skill: 'skills',
        mcp: 'mcps',
        schedule: 'scheduler',
        'content-editor-provider': 'editor',
        'desktop-window': 'desktop',
      };
    // Webhooks and event subscriptions are the plugin's own plumbing (routes it receives on), not something to use.
    const plumbing = ['webhook', 'events'];
    const groups = new Map();
    items.forEach(function (capability) {
      if (plumbing.includes(capability.kind)) return;
      if (active && projectionNeeded) projectionNeeded.add('pluginTools:' + plugin.pluginId);
      const kind = kinds[capability.kind] || capability.kind;
      if (!groups.has(kind)) groups.set(kind, { kind: kind, scheduler: kind === 'scheduler', items: [] });
      const desk = kind === 'desktop' && active ? companionDesk() : null;
      groups.get(kind).items.push(
        Object.assign(
          {
            key: capability.id,
            kind: kind,
            is: { [kind]: true },
            titleMode: 'plain',
            title: capability.name,
            sub: capability.description,
            installed: plugin.artifact === 'installed',
            tools: (active ? owner.pluginTools[plugin.pluginId] || [] : [])
              .filter(function (tool) {
                return tool.contributionId === capability.id;
              })
              .map(function (tool) {
                return tool.name;
              }),
          },
          desk,
        ),
      );
    });
    return {
      readme: owner.pluginDocumentation[plugin.pluginId]
        ? owner.pluginDocumentation[plugin.pluginId].readmeMarkdown
        : '',
      docsUrl: detail.docsUrl,
      capabilities: Array.from(groups.values()).filter((g) =>
        ['skills', 'mcps', 'scheduler', 'limb', 'entries'].includes(g.kind),
      ),
      provides: groups.size ? Array.from(groups.values()) : null,
    };
  }
  function row(plugin) {
    const installed = plugin.artifact === 'installed',
      need = !installed
        ? ''
        : plugin.actions.install
          ? 'update'
          : plugin.config === 'incomplete' || plugin.config === 'invalid'
            ? 'config'
            : ['disconnected', 'expired', 'error'].includes(plugin.auth)
              ? 'auth'
              : plugin.live === 'crashed' || plugin.live === 'degraded'
                ? plugin.live
                : '';
    const attention =
      plugin.artifact === 'absent'
        ? ''
        : plugin.artifact !== 'installed'
          ? plugin.artifact
          : plugin.actions.blockingReasons?.includes('package-incompatible')
            ? 'incompatible'
            : plugin.activationFailed
              ? 'failed'
              : plugin.config !== 'ready'
                ? plugin.config
                : plugin.auth === 'expired'
                  ? 'expired'
                  : plugin.auth === 'error'
                    ? 'authError'
                    : plugin.live === 'degraded'
                      ? 'degraded'
                      : plugin.live === 'crashed'
                        ? 'failed'
                        : plugin.intent !== 'enabled'
                          ? ''
                          : ['disconnected', 'pending'].includes(plugin.auth)
                            ? plugin.auth
                            : plugin.live === 'stopped'
                              ? 'stopped'
                              : '';
    const platformUnsupported = plugin.platformSupported === false;
    const names = (plugin.platforms || []).map((platform) => tcOf('pluginTaxonomy.platform', platform));
    const platformLabel =
      names.length === 3
        ? tc('pluginTaxonomy.allPlatforms')
        : names.length === 1
          ? tc('pluginTaxonomy.onlyPlatform', names[0])
          : names.join(' · ');
    const defaultDisabled = installed && plugin.bundled === true && plugin.intent !== 'enabled';
    const taxonomyBadges = [
      defaultDisabled
        ? tc('pluginTaxonomy.bundledDisabled')
        : installed && !plugin.bundled && tc('pluginTaxonomy.notBundled'),
      plugin.category && tcOf('pluginTaxonomy.category', plugin.category),
      plugin.setupLevel && tcOf('pluginTaxonomy.setup', plugin.setupLevel),
      ...(plugin.capabilityTags || []).map((tag) => tcOr('pluginTaxonomy.capability.' + tag, tag)),
      platformUnsupported
        ? platformLabel
          ? tc('pluginTaxonomy.unsupportedWithPlatforms', platformLabel)
          : tc('pluginTaxonomy.unsupported')
        : platformLabel,
    ].filter(Boolean);
    return {
      taxonomyBadges: taxonomyBadges.length ? taxonomyBadges : null,
      marketSummary: S.lang !== 'en' ? plugin.summaryZh : '',
      platformUnsupported,
      platformBlocked: !installed && platformUnsupported,
      canRestart: !!plugin.actions.repair,
      canUninstall: !!plugin.actions.uninstall,
      attentionReason: attention,
      artifact: plugin.artifact,
      availableVersion: plugin.availableVersion,
      hasUpdate: installed && !!plugin.availableVersion && plugin.availableVersion !== plugin.installedVersion,
      trust: plugin.source.trust,
      need: need,
      update: need === 'update',
      needStatus: !!need && need !== 'update',
      key: plugin.pluginId,
      icon: plugin.icon,
      name: plugin.displayName,
      desc: description(plugin),
      pub: plugin.publisher,
      plugin: true,
      installed: installed,
      on: plugin.intent === 'enabled',
      canInstall: !installed && !platformUnsupported && plugin.actions.install,
      installing: opOf(plugin) === 'install',
      updating: opOf(plugin) === 'update',
      selected: ownerPluginId(S.route === 'extItem' ? S.param : S.extSel) === plugin.pluginId,
      to: 'extItem-' + plugin.pluginId,
    };
  }
  PAGES.ext = PAGES.extItem = function () {
    return pdlView('page.ext');
  };

  INPUTS.extQ = function (event) {
    S.extQuery = event.target.value;
    render(true);
  };
  A.pcfTest = function (data) {
    pcfState(data.p).tested = '';
    return chatAction('pluginTest', { id: data.p }).then(function (result) {
      if (result !== false) {
        pcfState(data.p).tested = result.message;
        render(true);
      }
    });
  };
  A.capRestart = async function (d) {
    try {
      await chatPort.action('settingsPluginRestart', { id: d.k });
      receivePlugins(placementData().plugins.plugins);
      detailReads[d.k] = placementData().pluginDetails[d.k].lifecycleRevision;
      mutationErrors[d.k] = '';
      return true;
    } catch (error) {
      mutationErrors[d.k] = error.message;
      return false;
    } finally {
      render(true);
    }
  };
  A.pluginDisconnect = function (d) {
    const dd = {
      kind: 'pluginDisconnect',
      args: { key: d.key },
      on: async function () {
        try {
          await chatPort.action('settingsPluginDisconnect', {
            id: d.pluginId,
            key: d.key,
            threadId: d.threadId,
            createdAt: d.createdAt,
          });
          receivePlugins(placementData().plugins.plugins);
          detailReads[d.pluginId] = placementData().pluginDetails[d.pluginId].lifecycleRevision;
          render(true);
        } catch (error) {
          dd.error = error.message;
          dialog(dd);
          return false;
        }
      },
    };
    return dialog(dd);
  };
  // Update and install start on the click (no confirmation)
  A.capUpdate = function (d) {
    const plugin = pluginRows().find(function (p) {
      return p.pluginId === d.k;
    });
    pluginOp(
      d.k,
      'update',
      api
        .post(
          '/api/plugin-manager/plugins/' + encodeURIComponent(d.k) + '/update',
          {},
          { expectedVersion: plugin.availableVersion, expectedRevision: plugin.lifecycleRevision },
        )
        .then(async function () {
          await read();
          await readDetail(d.k);
        }),
    );
  };
  A.install = function (d) {
    const plugin = pluginRows().find(function (p) {
      return p.pluginId === d.k;
    });
    if (!plugin || plugin.platformSupported === false) return;
    if (plugin.artifact === 'installed') return A.capUpdate(d);
    const input =
      plugin.source.kind === 'git'
        ? { source: { kind: 'git', url: plugin.source.url, marketplace: plugin.source.marketplace } }
        : {
            source: { kind: 'catalog', catalogId: plugin.source.catalogId },
            expectedVersion: plugin.availableVersion,
            expectedDigest: plugin.packageDigest,
          };
    pluginOp(
      d.k,
      'install',
      chatPort.action('settingsPluginInstall', { value: JSON.stringify(input) }).then(function () {
        receivePlugins(chatDataSnapshot.project.settings.plugins.plugins);
      }),
    );
  };
  A.pluginRetainedRollback = function (d) {
    if (ops[d.k] === 'rollback') return;
    const plugin = placementData().pluginDetails[d.k];
    if (!plugin?.retainedRollback || plugin.source.kind !== 'catalog') return;
    const path = '/api/plugin-manager/plugins/install';
    const request = {
      source: { kind: 'catalog', catalogId: plugin.source.catalogId },
      expectedVersion: plugin.retainedRollback.version,
      expectedDigest: plugin.retainedRollback.packageDigest,
    };
    pluginOp(
      d.k,
      'rollback',
      api.post(path, {}, { ...request, rollback: {} }).catch(function (error) {
        if (error.status !== 409 || error.code !== 'ARCHIVE_REPLACEMENT_CONFIRMATION_REQUIRED' || !error.replacement)
          throw error;
        if (S.dialog) return;
        const offer = error.replacement;
        dialog({
          kind: 'pluginRetainedRollback',
          args: offer,
          on: function () {
            pluginOp(
              d.k,
              'rollback',
              api
                .post(path, {}, { ...request, rollback: { confirmation: offer.confirmation } })
                .then(read)
                .then(function () {
                  return readDetail(d.k);
                }),
            );
          },
        });
      }),
    );
  };
  A.installFile = function () {
    let input = null;
    CHANGES.capFile = function (e) {
      input = e.target;
    };
    return dialog({
      kind: 'pluginFile',
      on: async function () {
        await chatPort.action('pluginArchive', {}, input);
        await read();
      },
    });
  };

  A.togglePlugin = async function (data) {
    const plugin = pluginRows().find(function (item) {
      return item.pluginId === data.k;
    });
    if (!plugin || !plugin.actions.setEnabled) return;
    await api.post(
      '/api/plugin-manager/plugins/' + encodeURIComponent(data.k) + '/set-enabled',
      {},
      {
        enabled: plugin.intent !== 'enabled',
        expectedRevision: plugin.lifecycleRevision,
      },
    );
    await read();
    pdlThemeSync();
    render(true);
  };
  const market = {
    q: '',
    kind: 'all',
    eco: 'all',
    trust: 'all',
    results: [],
    sources: [],
    load: '',
    error: '',
    selected: '',
    plan: null,
    read: false,
  };
  const marketKinds = ['mcp_server', 'skill', 'plugin', 'app', 'bundle', 'pack'];
  async function marketRead() {
    market.read = true;
    market.load = 'loading';
    market.error = '';
    market.plan = null;
    chatDataRender();
    const params = { q: market.q };
    if (market.kind !== 'all') params.artifactKinds = market.kind;
    const ecos = Object.keys(S.mkEcos || {}),
      trusts = Object.keys(S.mkTrusts || {});
    if (ecos.length) params.ecosystems = ecos.join(',');
    else if (market.eco !== 'all') params.ecosystems = market.eco;
    if (trusts.length) params.trustLevels = trusts.join(',');
    else if (market.trust !== 'all') params.trustLevels = market.trust;
    try {
      const result = await api.get('/api/marketplace/search', params);
      market.results = result.results;
      market.sources = result.sources;
      market.load = '';
    } catch (error) {
      market.results = [];
      market.load = 'error';
      market.error = error.message;
    }
    await chatDataRender();
  }
  const marketKey = function (r) {
    return JSON.stringify([r.ecosystem, r.artifactId]);
  };
  async function marketSelect(key) {
    market.selected = key;
    market.plan = null;
    const result = market.results.find(function (r) {
      return marketKey(r) === key;
    });
    if (!result) return;
    try {
      market.plan = (
        await api.post(
          '/api/marketplace/install/plan',
          {},
          { ecosystem: result.ecosystem, artifactId: result.artifactId },
        )
      ).plan;
      market.error = '';
    } catch (error) {
      market.error = error.message;
    }
    await chatDataRender();
  }
  api.on('sources:needed', function (diff) {
    if (diff.added.indexOf('market') >= 0) settleHold(marketRead());
    diff.added.forEach(function (name) {
      if (name.indexOf('marketItem:') === 0) settleHold(marketSelect(name.slice(11)));
    });
  });
  PAGES.market = PAGES.marketItem = function () {
    return pdlView('page.market');
  };
  INPUTS.mkQ = function (e) {
    market.q = e.target.value;
    return marketRead();
  };
  ['Kind', 'Eco', 'Trust'].forEach(function (name) {
    CHANGES['mk' + name] = function (e) {
      market[name.toLowerCase()] = e.target.value;
      return marketRead();
    };
  });
  A.mkRefresh = async function () {
    await api.post('/api/plugin-manager/marketplaces/refresh', {}, {});
    await read();
    // The explicit refresh is the one place that waits for online discovery: the new marketplace rows land in this pass.
    await discoverCatalog(true);
    return marketRead();
  };

  A.mkCopy = function () {
    const p = market.plan;
    return copyText(p.mode === 'delegated_cli' ? p.delegatedCommand : JSON.stringify(p.mcpEntry, null, 2));
  };
  ['s.mkEcos', 's.mkTrusts'].forEach((path) => {
    SET_AFTER[path] = marketRead;
  });
  function marketRow(r) {
    return {
      market: true,
      key: marketKey(r),
      name: r.displayName,
      kind: r.artifactKind,
      kindIs: { [r.artifactKind]: true },
      trust: r.trustLevel,
      trustIs: { [r.trustLevel]: true },
      desc: r.componentSummary,
      eco: r.ecosystem,
      pub: r.publisherIdentity,
      loc: r.sourceLocator,
      selected: market.selected === marketKey(r),
      to: 'marketItem-' + marketKey(r),
    };
  }
  VM.market = function () {
    if (projectionNeeded) {
      projectionNeeded.add('market');
      if (S.route === 'marketItem') projectionNeeded.add('marketItem:' + S.param);
    }
    const result = market.results.find(function (r) {
        return marketKey(r) === market.selected;
      }),
      p = market.plan;
    return {
      readState: market.load,
      ecoFilters: Object.keys(S.mkEcos || {}),
      trustFilters: Object.keys(S.mkTrusts || {}),
      items: market.results.map(marketRow),
      error: market.error,
      q: market.q,
      kind: market.kind,
      eco: market.eco,
      trust: market.trust,
      picked: S.route === 'marketItem',
      listLoad: market.load,
      kinds: marketKinds.map(function (v) {
        return { v: v };
      }),
      ecos: ['claude', 'codex', 'openclaw', 'antigravity'].map(function (v) {
        return { v: v };
      }),
      trusts: ['official', 'verified', 'community'].map(function (v) {
        return { v: v };
      }),
      sources: market.sources
        .filter(function (s) {
          return s.availability !== 'live' && (market.eco === 'all' || s.ecosystem === market.eco);
        })
        .map(function (s) {
          return { availability: s.availability, eco: s.ecosystem, issues: s.issues };
        }),
      groups: [true, false].map(function (installed) {
        return {
          kind: installed ? 'installed' : 'available',
          items: market.results
            .filter(function (r) {
              return !!(r.lifecycle && r.lifecycle.installed) === installed;
            })
            .map(marketRow),
        };
      }),
      sel: result
        ? {
            key: marketKey(result),
            name: result.displayName,
            desc: result.componentSummary,
            kind: result.artifactKind,
            eco: result.ecosystem,
            availability: market.sources.find(function (source) {
              return source.ecosystem === result.ecosystem;
            }).availability,
            installed: !!(result.lifecycle && result.lifecycle.installed),
            trust: result.trustLevel,
            pub: result.publisherIdentity,
            version: result.versionRef,
            mode: p && p.mode,
            modeIs: p ? { [p.mode]: true } : {},
            canInstall: !!p,
            where: null,
            loc: result.sourceLocator,
            // The owner's MCP entry as the item shows it: transport, address, command line (command + args).
            mcp:
              p && p.mcpEntry
                ? {
                    t: p.mcpEntry.url ? 'http' : 'stdio',
                    http: !!p.mcpEntry.url,
                    url: p.mcpEntry.url,
                    command: p.mcpEntry.command ? [p.mcpEntry.command].concat(p.mcpEntry.args || []) : [],
                  }
                : null,
            planText: p && p.delegatedCommand,
            url: result.docsUrl,
            showSource: true,
            steps: p && p.manualSteps,
          }
        : null,
    };
  };
  // Uninstall uses the same entity confirmation/promise protocol as every other owner.
  ENT.plugin = {
    get: function (id) {
      return pluginRows().find(function (item) {
        return item.pluginId === id;
      });
    },
    name: 'displayName',
    confirm: function (plugin) {
      const caps = plugin.capabilitySummary.some(function (c) {
          return c.kind === 'skill' || c.kind === 'mcp';
        }),
        entry = ((fragments[plugin.pluginId] || {}).inserts || [])
          .map(function (x) {
            return pdlEntry('plugin:' + plugin.pluginId + '/' + x.id);
          })
          .find(function (e) {
            const o = e && pdlOpenOf(e.id);
            return o && o.target === ctPages();
          });
      return {
        kind: 'pluginUninstall',
        args: {
          name: plugin.displayName,
          effect: caps ? (entry ? 'caps_entry' : 'caps') : entry ? 'entry' : 'none',
          entryLabel: entry ? entry.title : '',
        },
      };
    },
    remove: function (plugin) {
      if (!plugin.actions.uninstall) return false;
      pluginOp(
        plugin.pluginId,
        'uninstall',
        api
          .post(
            '/api/plugin-manager/plugins/' + encodeURIComponent(plugin.pluginId) + '/uninstall',
            {},
            { expectedRevision: plugin.lifecycleRevision },
          )
          .then(read)
          .then(pdlThemeSync),
      );
    },
  };
  return function (open) {
    if (!open()) deferredOpen = open;
  };
}
/*
 * Plugin consoles are declarations only: a plugin's PDL names its requests (paths inside the plugin, forwarded by the
 * host), the sources a node reads, and the generic acts that write. Reads follow the projection like every host read.
 */
function bindPluginRequests() {
  const PLUGIN_PUBLIC = {
    acts: [
      'thread',
      'go',
      'insert',
      'toast',
      'copy',
      'open',
      'close',
      'plugin',
      'plugSet',
      'bindRetry',
      'openUrl',
      'dialog',
    ],
    data: ['members', 'threads', 'currentThread', 'composer'],
  };
  // The host data a plugin may read are existing view models (already in component shape).
  // composer: the current input's text (a plugin may save it, e.g. as a quick phrase)
  const HOST_DATA = {
    members: 'members',
    threads: 'navThreads',
    currentThread: 'chatHeader',
    composer: 'composerText',
  };
  VM.composerText = function () {
    return { text: (CS.draft && CS.draft['chat-input']) || '' };
  };
  const CSP =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'";
  ENGINE_PARTS.pluginPublic = PLUGIN_PUBLIC;
  S.plug = {};
  const held = {},
    pending = {};
  const refreshTimers = new Map();
  const FOCUS_HANDOFF_MS = 15000;
  let focusHandoff = null;
  let projected = new Set();
  function request(pk, name) {
    const r = (PDL_PLUGIN_REQ[pk] || {})[name];
    if (!r) throw new Error('plugin request ' + pk + ':' + name);
    return r;
  }
  function value(pk, v, input) {
    if (typeof v !== 'string') return v;
    if (v.indexOf('state.') === 0) return (S.plug[pk] || {})[v.slice(6)];
    if (v === 'host.origin') return location.origin;
    // a host source the plugin may read (host:currentThread.id): the read follows it like any other source
    if (v.indexOf('host:') === 0) {
      const path = v.slice(5).split('.');
      return path.slice(1).reduce(function (o, k) {
        return o == null ? o : o[k];
      }, vmRead(HOST_DATA[path[0]]));
    }
    if (v[0] === '@')
      return v
        .slice(1)
        .split('.')
        .reduce(function (o, k) {
          return o == null ? o : o[k];
        }, input);
    return v;
  }
  function values(pk, q, input) {
    const out = {};
    // A value not set yet (state never chosen) is left out, not sent as the string "undefined".
    Object.keys(q || {}).forEach(function (k) {
      const v = value(pk, q[k], input);
      if (v !== undefined && v !== null) out[k] = v;
    });
    return out;
  }
  function call(pk, name, input) {
    const r = request(pk, name),
      path = '/api/plugins/' + encodeURIComponent(pk) + '/' + r.path,
      q = values(pk, r.query, input);
    if (r.method && r.method !== 'GET')
      return api.post(path, Object.assign({}, q, { method: r.method }), r.body ? values(pk, r.body, input) : input);
    return api.get(path, q);
  }
  // A full snapshot merges by id: unchanged items keep their identity.
  function merge(old, next) {
    if (old === next) return old;
    if (Array.isArray(old) !== Array.isArray(next)) return next;
    if (!old || !next || typeof old !== 'object' || typeof next !== 'object') return next;
    const out = Array.isArray(next)
      ? next.map(function (x, i) {
          return merge(
            x && x.id != null
              ? old.find(function (y) {
                  return y && y.id === x.id;
                })
              : old[i],
            x,
          );
        })
      : Object.keys(next).reduce(function (o, k) {
          o[k] = merge(old[k], next[k]);
          return o;
        }, {});
    const keys = Object.keys(out);
    return keys.length === Object.keys(old).length &&
      keys.every(function (k) {
        return out[k] === old[k];
      })
      ? old
      : out;
  }
  function read(key) {
    const s = held[key],
      cur = projectData(key);
    clearTimeout(refreshTimers.get(key));
    if (!plugOn(s.plugin) || !PDL_PLUGIN_REQ[s.plugin]?.[s.request]) return Promise.resolve();
    // a source that already has a value keeps drawing it while it is read again; only a first read is loading
    if (!cur || cur.value === undefined) pushProjectData({ [key]: Object.assign({}, cur, { load: 'loading' }) });
    return call(s.plugin, s.request, s.input)
      .then(
        function (v) {
          const before = projectData(key) || {};
          pushProjectData({ [key]: { load: '', value: merge(before.value, v) } });
          // A read may hand back public host actions once (a freshly issued card opens its panel).
          // The plugin owns the once-only receipt; this layer only executes the declared actions.
          if (v && !v.error)
            (v.act ? [{ act: v.act, args: v.args }] : []).concat(v.acts || []).forEach(function (a) {
              if (PLUGIN_PUBLIC.acts.indexOf(a.act) >= 0) actFn(a.act)(a.args || {});
            });
        },
        function () {
          pushProjectData({ [key]: { load: 'error' } });
        },
      )
      .finally(function () {
        scheduleRefresh(key);
      });
  }
  // Only visible, projected GET sources can request periodic refresh.
  function scheduleRefresh(key) {
    clearTimeout(refreshTimers.get(key));
    refreshTimers.delete(key);
    if (!projected.has(key)) return;
    const s = held[key],
      r = PDL_PLUGIN_REQ[s.plugin]?.[s.request];
    if (
      !r ||
      (r.method && r.method !== 'GET') ||
      !Number.isInteger(r.refreshMs) ||
      r.refreshMs < 5000 ||
      r.refreshMs > 60000
    )
      return;
    refreshTimers.set(
      key,
      setTimeout(function () {
        if (document.hidden) scheduleRefresh(key);
        else void read(key);
      }, r.refreshMs),
    );
  }
  function reread(pk) {
    return Promise.all(
      Array.from(projected)
        .filter(function (k) {
          return held[k] && held[k].plugin === pk;
        })
        .map(read),
    );
  }
  api.on('sources:needed', function (diff) {
    diff.removed.forEach(function (k) {
      projected.delete(k);
      clearTimeout(refreshTimers.get(k));
      refreshTimers.delete(k);
    });
    diff.added.forEach(function (k) {
      if (k.indexOf('plugin:') !== 0 || !held[k]) return;
      projected.add(k);
      settleHold(read(k));
    });
  });
  // The last value read for each source (plugin / source name).
  const last = {};
  VM.plugin = function (pk, sources, input, exact) {
    const out = { state: S.plug[pk] || {}, load: '', pending: !!pending[pk] };
    Object.keys(sources).forEach(function (k) {
      const name = sources[k];
      if (name.indexOf('host:') === 0) {
        out[k] = vmRead(HOST_DATA[name.slice(5)]);
        return;
      }
      const r = request(pk, name),
        row = {};
      // Every parameter whose value is looked up (@input, host:source, state.) is part of the key:
      // when the value changes the key changes, and the new key is read.
      Object.values(Object.assign({}, r.query, r.body)).forEach(function (v) {
        const x = value(pk, v, input);
        if (x !== v) row[v] = x;
      });
      const key = 'plugin:' + pk + '/' + k + (Object.keys(row).length ? '|' + JSON.stringify(row) : '');
      if (!held[key]) held[key] = { plugin: pk, request: name, input: input };
      if (projectionNeeded) projectionNeeded.add(key);
      const s = projectData(key),
        src = pk + '/' + k;
      if (s && s.value !== undefined) last[src] = s.value;
      // A source whose parameters changed (a new key) is read again: it keeps drawing its last value until the new
      // read returns, so the view is not swapped for its loading state; only a source never read is loading.
      out[k] = s && s.value !== undefined ? s.value : exact ? undefined : last[src];
      if ((s && s.load === 'error') || ((!s || s.load) && out[k] === undefined)) out.load = s ? s.load : 'loading';
    });
    return out;
  };
  async function write(pk, name, input, trigger) {
    const r = request(pk, name);
    let res;
    pending[pk] = (pending[pk] || 0) + 1;
    render(true);
    try {
      res = await call(pk, name, input);
    } catch (error) {
      toast(error.message, null, 'danger');
      throw error;
    } finally {
      pending[pk]--;
      render(true);
    }
    if (res && res.error) toast(res.error, null, 'danger');
    else if (res && res.message) toast(res.message);
    // The new frame may signal ready while a slower card refresh is still in flight.
    if (trigger) recordFocusHandoff(pk, trigger, res);
    // A write may hand back public host actions (act / args, or a list in acts: open the new thread and the panel).
    if (res && !res.error)
      (res.act ? [{ act: res.act, args: res.args }] : []).concat(res.acts || []).forEach(function (a) {
        if (PLUGIN_PUBLIC.acts.indexOf(a.act) >= 0) actFn(a.act)(a.args || {});
      });
    if (r.method && r.method !== 'GET') await reread(pk);
    return res;
  }
  A.plugin = function (d, trigger) {
    // A new explicit card click retires the previous handoff; only the write it starts may record one.
    if (trigger) focusHandoff = null;
    return write(d.plugin, d.request, d, handoffTrigger(trigger));
  };
  // also: other keys set in the same step (a project change resets the pick; locate also picks the tab)
  A.plugSet = function (d) {
    Object.assign((S.plug[d.plugin] = S.plug[d.plugin] || {}), { [d.k]: d.v }, d.also);
    render(true);
    return reread(d.plugin);
  };
  A.go = function (d) {
    go(d.page);
  };
  const open = A.open;
  A.open = function (d, el) {
    const entry = el?.dataset.entry && pdlEntry(el.dataset.entry),
      view = d.as === 'float' && PDL_VIEWS[d.node];
    if (!view?.popup || !entry?.plugin || view.plugin !== entry.plugin) return open(d, el);
    if (!plugOn(view.plugin)) return;
    pdlPluginNeed(view.plugin);
    S.popOn[view.popup] = Object.fromEntries(
      Object.entries(d).filter(function (pair) {
        return pair[1] !== '';
      }),
    );
    render(true);
  };
  CHANGES.plugSet = INPUTS.plugSet = function (e) {
    if (e.isComposing) return;
    return A.plugSet(Object.assign({}, actionArgs(e.target), { v: e.target.value }));
  };
  CHANGES.plugin = function (e) {
    return A.plugin(Object.assign({}, actionArgs(e.target), { v: e.target.value }));
  };
  /*
   * The bridge plugin pages already use (clowder-plugin-ui/v1): the frame's window.name is the node's nonce; http goes
   * to the plugin's own routes, clipboard to the platform, close closes the node, and openUrl opens a clicked HTTPS
   * link in a new tab only for an HTML view that declared bridge.openUrl. close.guard makes the host send before-close
   * when leaving and wait for close (go on) or close.cancel (stay).
   */
  const CHANNEL = 'clowder-plugin-ui/v1',
    nonces = {},
    guards = {},
    // A ready marks a fresh document in this frame's browsing context. Replies captured by an older document must not
    // be posted to the new one: WindowProxy survives navigation, so the old event.source now targets the new page.
    frameEpochs = new WeakMap(),
    frameThemes = new WeakMap();
  const PLUGIN_THEME_TOKENS = [
    '--bg-page',
    '--bg-rail',
    '--bg-nav',
    '--bg-group',
    '--bg-raised',
    '--bg-field',
    '--bg-hover',
    '--bg-selected',
    '--bg-code',
    '--bg-scrim',
    '--line',
    '--line-strong',
    '--fg-strong',
    '--fg',
    '--fg-muted',
    '--fg-faint',
    '--fg-disabled',
    '--accent',
    '--accent-hover',
    '--accent-fg',
    '--accent-soft',
    '--fg-on-accent',
    '--ok',
    '--warn',
    '--warn-soft',
    '--danger',
    '--danger-soft',
    '--info',
    '--focus',
    '--switch-on',
    '--shadow-raised',
    '--shadow-float',
    '--shadow-low',
    '--font-text',
    '--font-mono',
    '--r-s',
    '--r-m',
    '--r-l',
  ];
  function frameOrigin(el) {
    return el.hasAttribute('srcdoc') ? 'null' : new URL(el.src, location.href).origin;
  }
  function readPluginThemePayload() {
    const mode = stMode();
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement) : null;
    const tokens = {};
    if (style) {
      PLUGIN_THEME_TOKENS.forEach(function (name) {
        const value = style.getPropertyValue(name).trim();
        if (value) tokens[name] = value;
      });
    }
    return { mode: mode, tokens: tokens, signature: JSON.stringify([mode, tokens]) };
  }
  function sendTheme(el, nonce, origin, payload) {
    if (!el.contentWindow) return;
    const resolved = payload || readPluginThemePayload();
    if (frameThemes.get(el) === resolved.signature) return;
    el.contentWindow.postMessage(
      {
        channel: CHANNEL,
        nonce: nonce,
        type: 'theme',
        theme: resolved.mode,
        mode: resolved.mode,
        tokens: resolved.tokens,
      },
      origin === 'null' ? '*' : origin,
    );
    frameThemes.set(el, resolved.signature);
  }
  let themeSyncPending = false;
  function syncFrameThemes() {
    themeSyncPending = false;
    if (typeof document === 'undefined' || !document.defaultView) return;
    const frames = document.querySelectorAll('iframe[data-frame-on-message="pluginFrameMessage"]');
    if (!frames.length) return;
    const payload = readPluginThemePayload();
    frames.forEach(function (el) {
      const node = el.dataset.frameKey;
      if (el.isConnected && frameThemes.has(el) && plugOn(PDL_VIEWS[node]?.plugin)) {
        sendTheme(el, nonces[node], frameOrigin(el), payload);
      }
    });
  }
  function scheduleFrameThemeSync() {
    if (typeof document === 'undefined' || !document.defaultView) return;
    if (!document.querySelector('iframe[data-frame-on-message="pluginFrameMessage"]')) return;
    if (typeof requestAnimationFrame !== 'function') {
      syncFrameThemes();
      return;
    }
    if (themeSyncPending) return;
    themeSyncPending = true;
    requestAnimationFrame(syncFrameThemes);
  }
  onRender(syncFrameThemes);
  if (typeof PDL_THEME_SYNC !== 'undefined') PDL_THEME_SYNC.push(syncFrameThemes);
  if (typeof MutationObserver === 'function') {
    new MutationObserver(scheduleFrameThemeSync).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-skin', 'style', 'class'],
    });
  }
  if (typeof matchMedia === 'function')
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncFrameThemes);
  VM.pluginFrame = function (pk, decl, input, node) {
    const field = 'frame/' + node,
      data = VM.plugin(pk, { [field]: decl.request }, input, true),
      raw = data[field],
      v = typeof raw === 'string' ? { html: raw } : raw;
    if (!v) return { load: data.load };
    nonces[node] = nonces[node] || PLATFORM.uuid();
    return v.html != null
      ? {
          name: nonces[node],
          html:
            '<meta http-equiv="Content-Security-Policy" content="' +
            CSP +
            '"><meta name="referrer" content="no-referrer">' +
            v.html,
        }
      : { name: nonces[node], src: v.src };
  };
  function http(pk, req) {
    const prefix = '/api/plugins/' + encodeURIComponent(pk) + '/',
      url = new URL(prefix + String(req.path || '').replace(/^\//, ''), location.origin),
      path = url.pathname + url.search,
      method = (req.method || 'GET').toUpperCase();
    if (!url.pathname.startsWith(prefix)) throw new Error('plugin frame path outside its scope');
    // GET passes the path alone: it already carries any query, and an empty param set
    // must not add a separator of its own.
    return (method === 'GET' ? api.get(path) : api.post(path, { method: method }, req.body)).then(
      function (body) {
        return { status: 200, body: body };
      },
      function (error) {
        return { status: error.status || 500, body: { error: error.message } };
      },
    );
  }

  function frameCloseShow() {
    if (S.dialog && S.dialog.kind === 'pluginFrameClose') {
      if (guards[S.dialog.args.node].wait) {
        render(true);
        return;
      }
      S.dialog = null;
    }
    const node = Object.keys(guards).find(function (k) {
      return guards[k].wait && (guards[k].phase === 'slow' || guards[k].phase === 'failed');
    });
    if (node && !S.dialog) {
      guards[node].shown = true;
      dialog({ kind: 'pluginFrameClose', args: { node: node } });
    } else render(true);
  }
  function frameCloseFinish(node, leave) {
    const g = guards[node],
      wait = g.wait;
    clearTimeout(g.timer);
    g.wait = null;
    g.phase = 'idle';
    g.discard = false;
    g.shown = false;
    if (leave) g.on = false;
    frameCloseShow();
    (leave ? wait.resolve : wait.reject)();
  }
  function frameCloseWait(node) {
    const g = guards[node];
    if (g.wait) return g.wait.promise;
    const wait = {};
    wait.promise = new Promise(function (resolve, reject) {
      wait.resolve = resolve;
      wait.reject = reject;
    });
    g.wait = wait;
    g.phase = 'saving';
    g.discard = false;
    g.timer = setTimeout(function () {
      g.phase = 'slow';
      frameCloseShow();
    }, 200);
    ENGINE_PARTS.framePost(node, { channel: CHANNEL, nonce: nonces[node], type: 'before-close' });
    return wait.promise;
  }
  VM.pluginFrameClose = function () {
    if (!S.dialog || S.dialog.kind !== 'pluginFrameClose') return null;
    const node = S.dialog.args.node,
      g = guards[node];
    return { node: node, phase: g.phase, discard: g.discard };
  };
  A.pluginFrameDiscard = function (d) {
    guards[d.node].discard = true;
    render(true);
  };
  A.pluginFrameContinue = function (d) {
    guards[d.node].discard = false;
    render(true);
  };
  A.pluginFrameForce = function (d) {
    frameCloseFinish(d.node, true);
  };
  A.pluginFrameStay = function () {
    Object.keys(guards)
      .filter(function (k) {
        return guards[k].wait;
      })
      .forEach(function (k) {
        frameCloseFinish(k, false);
      });
  };
  A.pluginFrameDialogChanged = function (value) {
    if (value) return;
    const node = Object.keys(guards).find(function (k) {
      return guards[k].wait && guards[k].shown;
    });
    if (!node) return;
    if (guards[node].discard) {
      guards[node].discard = false;
      dialog({ kind: 'pluginFrameClose', args: { node: node } });
    } else A.pluginFrameStay({ node: node });
  };
  LEAVE_ASK.push(function (els) {
    const nodes = Object.keys(guards).filter(function (k) {
      return (
        guards[k].on &&
        els.some(function (e) {
          return e.querySelector('iframe[data-frame-key="' + k + '"]');
        })
      );
    });
    if (!nodes.length) return null;
    return Promise.all(nodes.map(frameCloseWait));
  });
  // A card click that opens one of this plugin's own nodes beside the workbench may hand focus to the frame
  // that click opened. Record only that click, validate again on the frame's ready, and consume at most once.
  // The frame is focused by the host before the child focuses a field; this grants no new bridge permission.
  function handoffTrigger(trigger) {
    if (!trigger || typeof trigger.matches !== 'function' || !trigger.isConnected) return null;
    if (trigger.getAttribute('data-act') !== 'plugin') return null;
    const stream = trigger.closest('#stream');
    if (!stream || stream.closest('[inert], .layer-covered, [hidden], [aria-hidden="true"]')) return null;
    if (trigger.closest('[inert], .layer-covered, [hidden], [aria-hidden="true"]')) return null;
    if (typeof navigator === 'undefined' || navigator.userActivation?.isActive !== true) return null;
    if (typeof document === 'undefined' || document.hidden || document.visibilityState === 'hidden') return null;
    if (document.activeElement !== trigger) return null;
    return trigger;
  }
  function handoffFrames(plugin, node) {
    const decl = PDL_VIEWS[node];
    if (!decl || decl.plugin !== plugin) return null;
    if (decl.type === 'frame') return [node];
    const frames = [];
    (Array.isArray(decl.blocks) ? decl.blocks : []).forEach(function (block) {
      if (!block || block.type !== 'view' || typeof block.id !== 'string') return;
      const view = PDL_VIEWS[block.id];
      if (view && view.type === 'frame' && view.plugin === plugin) frames.push(block.id);
    });
    return frames.length ? frames : null;
  }
  function handoffOpen(res) {
    if (!res || res.error) return null;
    return (
      (res.act ? [{ act: res.act, args: res.args }] : [])
        .concat(Array.isArray(res.acts) ? res.acts : [])
        .find(function (a) {
          return (
            a &&
            a.act === 'open' &&
            a.args &&
            a.args.anchor === 'panel' &&
            a.args.as === 'beside' &&
            typeof a.args.node === 'string'
          );
        }) || null
    );
  }
  function recordFocusHandoff(plugin, trigger, res) {
    focusHandoff = null;
    const from = handoffTrigger(trigger),
      open = handoffOpen(res);
    if (!from || !open) return;
    // The node's block declaration can arrive with the plugin subtree after this write; the ready resolves it.
    if (PDL_VIEWS[open.args.node]?.plugin !== plugin) return;
    focusHandoff = { plugin: plugin, trigger: from, node: open.args.node, at: Date.now() };
  }
  function takeFocusHandoff(plugin, node, el) {
    const handoff = focusHandoff;
    if (!handoff || handoff.plugin !== plugin) return;
    const frames = handoffFrames(plugin, handoff.node);
    if (!frames || frames.indexOf(node) < 0) return; // a wrong node does not consume the clicked target
    focusHandoff = null; // a ready may consume the handoff once, whether or not every check below passes
    const view = PDL_VIEWS[node];
    if (!view || view.type !== 'frame' || view.plugin !== plugin) return;
    // Host focus must never become the user activation that opens a URL or thread from the frame.
    if (view.bridge?.openUrl === true || view.bridge?.openThread === true) return;
    if (!el.isConnected || !el.hasAttribute('srcdoc')) return;
    if (Date.now() - handoff.at > FOCUS_HANDOFF_MS) return;
    if (!handoffTrigger(handoff.trigger)) return;
    if (el.closest('[inert], .layer-covered, [hidden], [aria-hidden="true"]')) return;
    // Only the visible, active workbench panel counts: a hidden or covered copy must not take focus.
    const panel = el.closest('.panel.ws');
    if (!panel || panel.closest('[inert], .layer-covered, [hidden], [aria-hidden="true"]')) return;
    el.focus({ preventScroll: true });
  }
  A.pluginFrameMessage = function (m, el, event) {
    const node = el.dataset.frameKey,
      pk = PDL_VIEWS[node]?.plugin,
      origin = frameOrigin(el),
      activated = typeof navigator !== 'undefined' && navigator.userActivation?.isActive === true;
    if (
      !plugOn(pk) ||
      !nonces[node] ||
      !m ||
      m.channel !== CHANNEL ||
      m.nonce !== nonces[node] ||
      event.origin !== origin
    )
      return;
    if (m.type === 'ready') {
      frameEpochs.set(el, (frameEpochs.get(el) || 0) + 1);
      frameThemes.delete(el);
      sendTheme(el, m.nonce, origin);
      takeFocusHandoff(pk, node, el);
      return;
    }
    const epoch = frameEpochs.get(el) || 0;
    const reply = function (r) {
      if (!el.isConnected || !plugOn(pk) || (frameEpochs.get(el) || 0) !== epoch) return;
      event.source.postMessage(
        Object.assign({ channel: CHANNEL, nonce: m.nonce, requestId: m.requestId }, r),
        origin === 'null' ? '*' : origin,
      );
    };
    const g = (guards[node] = guards[node] || {});
    if (m.type === 'close.guard') {
      g.on = !!m.value;
      reply({ result: true });
      return;
    }
    if (m.type === 'close' || m.type === 'close.cancel') {
      if (g.wait) {
        if (m.type === 'close') frameCloseFinish(node, true);
        else {
          clearTimeout(g.timer);
          g.phase = 'failed';
          g.discard = false;
          frameCloseShow();
        }
      } else if (m.type === 'close') {
        g.on = false;
        actFn('close')({ node: node });
      }
      reply({ result: true });
      return;
    }
    Promise.resolve()
      .then(async function () {
        if (m.type === 'openUrl') {
          // Only a plugin's own HTML view may ask for this, and only while the user's click is still active.
          if (!el.hasAttribute('srcdoc') || PDL_VIEWS[node]?.bridge?.openUrl !== true)
            throw new Error('openUrl is not granted to this view');
          if (!activated || el.ownerDocument.activeElement !== el)
            throw new Error('User activation is required to open a URL');
          if (
            typeof m.value !== 'string' ||
            !m.value.length ||
            m.value.length > 2048 ||
            /[\s\u0000-\u001f\u007f-\u009f\\]/u.test(m.value)
          )
            throw new Error('Invalid openUrl target');
          let target;
          try {
            target = new URL(m.value);
          } catch {
            throw new Error('Invalid openUrl target');
          }
          if (target.protocol !== 'https:' || target.username || target.password || target.href.length > 2048)
            throw new Error('Invalid openUrl target');
          // The existing host action opens a new tab with noopener,noreferrer; anything but its receipt is a failure.
          const opened = await chatPort.action('platform:openUrl', { url: target.href });
          if (opened !== true) throw new Error('Open URL is unavailable');
          return true;
        }
        if (m.type === 'openThread') {
          // Only a plugin's own HTML view may ask for this, only while the user's click is still active, and only
          // for a thread at this page's own http(s) origin. The value is one raw thread id, never a URL.
          if (!el.hasAttribute('srcdoc') || PDL_VIEWS[node]?.bridge?.openThread !== true)
            throw new Error('openThread is not granted to this view');
          if (!activated || el.ownerDocument.activeElement !== el)
            throw new Error('User activation is required to open a thread');
          if (typeof m.value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(m.value))
            throw new Error('Invalid openThread target');
          const page = new URL(location.href);
          if (page.protocol !== 'http:' && page.protocol !== 'https:') throw new Error('Open thread is unavailable');
          // The host builds the link itself so a plugin can never supply an origin, path or query.
          const url = new URL('/thread/' + encodeURIComponent(m.value), location.origin).href;
          const opened = await chatPort.action('platform:openUrl', { url: url });
          if (opened !== true) throw new Error('Open thread is unavailable');
          return true;
        }
        if (m.type === 'intent') {
          // A plugin view may claim only an intent its own package declared. The prefill is
          // deleted by the claim, so a later manual open never receives stale context.
          if (!el.hasAttribute('srcdoc')) throw new Error('Intent is only available to a plugin HTML view');
          const name = m.value;
          if (typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name))
            throw new Error('Invalid intent name');
          if (!plugOn(pk) || !(PDL_PLUGIN_INTENTS[pk] || {})[name])
            throw new Error('Intent is not granted to this view');
          return pdlIntentClaim(pk, name);
        }
        if (m.type === 'http' && plugOn(pk)) return http(pk, m.request);
        if (m.type === 'clipboard.text') {
          return PLATFORM.clipboard(m.value).then(() => true);
        }
        if (m.type === 'download') {
          if (!plugOn(pk)) return;
          const value = m.value;
          if (
            !value ||
            typeof value !== 'object' ||
            ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
            Object.keys(value).some((key) => !['filename', 'text', 'mediaType'].includes(key)) ||
            typeof value.text !== 'string'
          ) {
            throw new Error('Invalid download payload');
          }
          const { filename, text, mediaType } = value;
          if (
            typeof filename !== 'string' ||
            filename.length < 1 ||
            filename.length > 120 ||
            /[\\/<>:"|?*\u0000-\u001f\u007f-\u009f]/u.test(filename) ||
            filename.includes('..')
          ) {
            throw new Error('Invalid download filename');
          }
          const types = {
            '.html': 'text/html; charset=utf-8',
            '.txt': 'text/plain; charset=utf-8',
            '.md': 'text/markdown; charset=utf-8',
            '.json': 'application/json; charset=utf-8',
            '.csv': 'text/csv; charset=utf-8',
            '.svg': 'image/svg+xml; charset=utf-8',
          };
          const expected = types[/\.[a-z]+$/i.exec(filename)?.[0].toLowerCase()];
          if (!expected || (mediaType !== undefined && mediaType !== expected)) {
            throw new Error('Unsupported download file type');
          }
          const limit = 8 * 1024 * 1024;
          if (text.length > limit || new TextEncoder().encode(text).byteLength > limit) {
            throw new Error('Download exceeds 8 MiB');
          }
          PLATFORM.download(filename, text, expected);
          return true;
        }
        if (m.type === 'clipboard.image')
          return PLATFORM.clipboardImage(m.value).then(function () {
            return true;
          });
        throw new Error('plugin frame message ' + m.type);
      })
      .then(
        function (result) {
          reply({ result: result });
        },
        function (error) {
          reply({ error: error.message });
        },
      );
  };
}
