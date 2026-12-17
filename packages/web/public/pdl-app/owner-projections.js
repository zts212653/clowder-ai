/* Application VM projections moved from React owners. Receipts stay in the held snapshot. */
(() => {
  // pure:packages/shared/src/types/routing-signal-closures.ts
  function compare(left, right) {
    return left.observedAt - right.observedAt || left.eventId.localeCompare(right.eventId);
  }
  function catKey(ownerId, catId) {
    return JSON.stringify([ownerId, catId]);
  }
  function sameSubject(left, right) {
    if (left.type === 'cat') return right.type === 'cat' && left.catId === right.catId;
    if (left.type === 'provider') return right.type === 'provider' && left.providerId === right.providerId;
    return right.type === 'quota_pool' && left.poolId === right.poolId;
  }
  function routingSignalClosures(events) {
    const closures = /* @__PURE__ */ new Map();
    const assertions = new Map(
      events.filter((event) => event.eventType === 'asserted').map((event) => [event.eventId, event]),
    );
    const probesByCat = /* @__PURE__ */ new Map();
    const closers = events.filter((event) => event.eventType !== 'asserted').sort(compare);
    for (const closer of closers) {
      for (const id of closer.closesSignalIds) {
        const assertion = assertions.get(id);
        if (!assertion) continue;
        if (
          closures.has(assertion.eventId) ||
          assertion.ownerId !== closer.ownerId ||
          !sameSubject(assertion.subjectRef, closer.subjectRef) ||
          assertion.observedAt > closer.observedAt
        )
          continue;
        closures.set(id, closer);
      }
      if (
        closer.eventType === 'recovered' &&
        closer.source === 'dispatch_success' &&
        closer.subjectRef.type === 'cat' &&
        closer.probeStartedAt !== void 0
      ) {
        const key = catKey(closer.ownerId, closer.subjectRef.catId);
        const probes = probesByCat.get(key) ?? [];
        if (!probes.length || closer.probeStartedAt > probes[probes.length - 1].probeStartedAt)
          probes.push({ ...closer, probeStartedAt: closer.probeStartedAt });
        probesByCat.set(key, probes);
      }
    }
    for (const assertion of assertions.values()) {
      if (
        assertion.subjectRef.type !== 'cat' ||
        (assertion.source !== 'provider_error' && assertion.source !== 'health_probe')
      )
        continue;
      const probes = probesByCat.get(catKey(assertion.ownerId, assertion.subjectRef.catId)) ?? [];
      let low = 0;
      let high = probes.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (probes[middle].probeStartedAt < assertion.observedAt) low = middle + 1;
        else high = middle;
      }
      const probe = probes[low];
      const existing = closures.get(assertion.eventId);
      if (probe && (!existing || compare(probe, existing) < 0)) closures.set(assertion.eventId, probe);
    }
    return closures;
  }

  // pure:packages/shared/src/core-commands.ts
  var CORE_COMMANDS = [
    // --- general ---
    {
      name: '/help',
      usage: '/help',

      category: 'general',
      surface: 'web',
      source: 'core',
    },
    {
      name: '/config',
      usage: '/config',

      category: 'general',
      surface: 'web',
      source: 'core',
    },
    {
      name: '/config set',
      usage: '/config set <key> <value>',

      category: 'general',
      surface: 'web',
      source: 'core',
    },
    {
      name: '/signals',
      usage: '/signals [inbox]',

      category: 'knowledge',
      surface: 'web',
      source: 'core',
    },
    {
      name: '/signals search',
      usage: '/signals search <query>',

      category: 'knowledge',
      surface: 'web',
      source: 'core',
    },
    {
      name: '/signals sources',
      usage: '/signals sources [sourceId on|off]',

      category: 'knowledge',
      surface: 'web',
      source: 'core',
    },
    {
      name: '/signals stats',
      usage: '/signals stats',

      category: 'knowledge',
      surface: 'web',
      source: 'core',
    },
    // --- task ---
    {
      name: '/tasks extract',
      usage: '/tasks extract [N]',

      category: 'task',
      surface: 'web',
      source: 'core',
    },
    // --- vote ---
    {
      name: '/vote',
      usage: '/vote',

      category: 'vote',
      surface: 'web',
      source: 'core',
    },
    {
      name: '/vote status',
      usage: '/vote status',

      category: 'vote',
      surface: 'web',
      source: 'core',
    },
    {
      name: '/vote cast',

      category: 'vote',
      surface: 'web',
      source: 'core',
    },
    {
      name: '/vote end',
      usage: '/vote end',

      category: 'vote',
      surface: 'web',
      source: 'core',
    },
    // --- connector ---
    {
      name: '/commands',
      usage: '/commands',

      category: 'connector',
      surface: 'connector',
      source: 'core',
    },
    {
      name: '/where',
      usage: '/where',

      category: 'connector',
      surface: 'connector',
      source: 'core',
    },
    {
      name: '/new',

      category: 'connector',
      surface: 'connector',
      source: 'core',
    },
    {
      name: '/threads',
      usage: '/threads',

      category: 'connector',
      surface: 'connector',
      source: 'core',
    },
    {
      name: '/use',

      category: 'connector',
      surface: 'connector',
      source: 'core',
    },
    {
      name: '/thread',
      usage: '/thread <thread_id> <message>',

      category: 'connector',
      surface: 'connector',
      source: 'core',
    },
    {
      name: '/cats',
      usage: '/cats',

      category: 'connector',
      surface: 'connector',
      source: 'core',
    },
    {
      name: '/status',
      usage: '/status',

      category: 'connector',
      surface: 'connector',
      source: 'core',
    },
    {
      name: '/history',
      usage: '/history [N]',

      category: 'connector',
      surface: 'connector',
      source: 'core',
    },
    {
      name: '/unbind',
      usage: '/unbind',

      category: 'connector',
      surface: 'connector',
      source: 'core',
    },
    {
      name: '/allow-group',
      usage: '/allow-group',

      category: 'connector',
      surface: 'connector',
      source: 'core',
    },
    {
      name: '/deny-group',
      usage: '/deny-group',

      category: 'connector',
      surface: 'connector',
      source: 'core',
    },
    // --- routing (F154: Cat Routing Personalization) ---
    {
      name: '/focus',

      category: 'connector',
      surface: 'connector',
      source: 'core',
      subcommands: ['clear'],
    },
    {
      name: '/ask',

      category: 'connector',
      surface: 'connector',
      source: 'core',
    },
  ];

  // pure:packages/shared/src/codex-account.ts
  function accountQuotaOwnerMatches(observation, accountRef, identity) {
    return (
      !!identity &&
      observation?.owner?.accountRef === accountRef &&
      observation.owner.userId === identity.userId &&
      observation.owner.workspaceId === identity.workspaceId
    );
  }

  // pure:packages/web/src/components/routing-context/team-member-projection.ts
  var FIT_KINDS = /* @__PURE__ */ new Set(['strength', 'underused_strength', 'summon_signal']);
  var WATCH_KINDS = /* @__PURE__ */ new Set(['anti_signal', 'hard_limit']);

  function readTeamAvailability(availability, dispatch) {
    return {
      availability,
      ownerAttemptAllowed: availability === 'unavailable' && dispatch?.ownerAttemptAllowed === true,
    };
  }
  function readTeamCapability(candidate) {
    if (candidate.profile.state !== 'applied') return { state: 'absent', summary: '' };
    const revision = candidate.profile.revision;
    const fitSignals = revision.relevantSignals.filter((signal) => FIT_KINDS.has(signal.kind)).map((s) => s.summary);
    const watchOuts = revision.relevantSignals.filter((signal) => WATCH_KINDS.has(signal.kind)).map((s) => s.summary);
    return {
      state: 'applied',
      summary: fitSignals.join(' '),
      fitSignals,
      watchOuts,
      revision,
    };
  }
  function identityKey(value) {
    return value.toLocaleLowerCase().replace(/[\s._-]+/g, '');
  }
  function projectMemberModelLabel(model) {
    if (typeof model !== 'string' || !model.trimStart().startsWith('[')) return model;
    try {
      const values = JSON.parse(model);
      return Array.isArray(values) && values.every((value) => typeof value === 'string') ? values.join(', ') : model;
    } catch {
      return model;
    }
  }
  globalThis.projectMemberModelLabel = projectMemberModelLabel;
  function dedupeSecondaryParts(parts, primary) {
    const kept = [];
    const seen = /* @__PURE__ */ new Set([identityKey(primary)]);
    for (const part of [...parts].reverse()) {
      if (!part) continue;
      const key = identityKey(part);
      if (seen.has(key)) continue;
      seen.add(key);
      kept.unshift(part);
    }
    return kept;
  }
  function buildTeamMemberIdentity(catId, cat) {
    if (!cat) return { catId, displayName: catId, secondaryLabel: null };
    const displayName = cat.nickname?.trim() || cat.displayName,
      breedLabel = cat.breedDisplayName ?? cat.displayName,
      model = cat.defaultModel;
    const secondary = dedupeSecondaryParts(
      [breedLabel, cat.variantLabel, projectMemberModelLabel(model)],
      displayName,
    ).join(' · ');
    return { catId, displayName, secondaryLabel: secondary || null };
  }
  function toTeamMemberRow(candidate, cat) {
    return {
      candidate,
      identity: buildTeamMemberIdentity(candidate.binding.catId, cat),
      capability: readTeamCapability(candidate),
      availability: readTeamAvailability(candidate.availability, candidate.dispatch),
    };
  }
  function matchesFilter(row, filter) {
    if (filter === 'attention') return row.availability.availability !== 'available';
    if (filter === 'absent') return row.capability.state === 'absent';
    return true;
  }
  function searchCorpus(row) {
    const fit = row.capability.state === 'applied' ? row.capability.fitSignals : [];
    return [
      row.identity.displayName,
      row.identity.catId,
      row.identity.secondaryLabel ?? '',
      row.capability.summary,
      ...fit,
    ]
      .join(' ')
      .toLocaleLowerCase();
  }
  function filterTeamMembers(rows, { query, filter }) {
    const needle = query.trim().toLocaleLowerCase();
    return rows.filter((row) => matchesFilter(row, filter) && (needle === '' || searchCorpus(row).includes(needle)));
  }
  function countTeamMembers(rows) {
    return {
      all: rows.length,
      attention: rows.filter((row) => matchesFilter(row, 'attention')).length,
      absent: rows.filter((row) => matchesFilter(row, 'absent')).length,
    };
  }

  // pure:packages/web/src/components/routing-context/routing-context-commands.ts
  function routingSubjectKey(subject) {
    if (subject.type === 'cat') return `cat:${subject.catId}`;
    if (subject.type === 'provider') return `provider:${subject.providerId}`;
    return `quota_pool:${subject.poolId}`;
  }
  function openRoutingSignalAssertions(events) {
    const closed = routingSignalClosures(events);
    return events.filter((event) => event.eventType === 'asserted' && !closed.has(event.eventId));
  }
  function openRoutingSignalsForSubject(events, subject) {
    const key = routingSubjectKey(subject);
    return openRoutingSignalAssertions(events).filter((event) => routingSubjectKey(event.subjectRef) === key);
  }
  function preferenceHeads(revisions) {
    const heads = /* @__PURE__ */ new Map();
    for (const revision of revisions) {
      const current = heads.get(revision.preferenceId);
      if (!current || revision.version > current.version) heads.set(revision.preferenceId, revision);
    }
    return [...heads.values()].sort((left, right) => right.validFrom - left.validFrom);
  }

  // pure:packages/web/src/pdl/useTeamBindings.ts

  // pure:packages/web/src/utils/signals-view.ts
  var categoryOrder = ['official', 'papers', 'research', 'engineering', 'community', 'other'];
  function groupSignalSourcesByTierAndCategory(sources) {
    const map = /* @__PURE__ */ new Map();
    for (const source of sources) {
      const key = `${source.tier}:${source.category}`;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, {
          tier: source.tier,
          category: source.category,
          sources: [source],
        });
        continue;
      }
      map.set(key, {
        ...existing,
        sources: [...existing.sources, source],
      });
    }
    return Array.from(map.values())
      .map((group) => ({
        ...group,
        sources: [...group.sources].sort((left, right) => left.name.localeCompare(right.name)),
      }))
      .sort((left, right) => {
        if (left.tier !== right.tier) {
          return left.tier - right.tier;
        }
        return categoryOrder.indexOf(left.category) - categoryOrder.indexOf(right.category);
      });
  }

  // pure:packages/web/src/utils/api-client.ts

  // pure:packages/web/src/config/command-registry.ts
  var COMMAND_CATEGORIES = ['general', 'knowledge', 'task', 'vote', 'connector'];
  var COMMANDS = CORE_COMMANDS;

  // pure:packages/web/src/components/runtime-sessions/external-runtime-session-format.ts

  function sessionMatchesFilter(session, filter) {
    if (filter === 'all') return true;
    if (filter === 'active') return session.lifecycle.state === 'active';
    if (filter === 'sealed') return session.lifecycle.state === 'sealed';
    return session.lifecycle.state === 'runtime_seal_pending' || session.lifecycle.state === 'runtime_conflict_pending';
  }

  // pure:packages/web/src/components/hub-quota-pools.ts

  function builtinQuotaItems(clientId, quota) {
    switch (clientId) {
      case 'anthropic':
        return quota?.claude.usageItems ?? [];
      case 'openai':
        return quota?.codex.usageItems ?? [];
      case 'google':
        return quota?.gemini?.usageItems ?? [];
      case 'kimi':
        return quota?.kimi?.usageItems ?? [];
      default:
        return [];
    }
  }

  function managedQuotaIsCurrent(profile) {
    return (
      profile.codex?.status === 'ready' && accountQuotaOwnerMatches(profile.quota, profile.id, profile.codex.identity)
    );
  }

  // pure:packages/web/src/components/quota-data.ts
  function toUtilization(item) {
    return item.percentKind === 'remaining' ? 100 - item.usedPercent : item.usedPercent;
  }

  // pure:packages/web/src/components/observability-helpers.ts
  var TELEMETRY_CATEGORY = 'telemetry';

  function getTelemetryConfigVars(vars) {
    return vars.filter((v) => v.category === TELEMETRY_CATEGORY && v.runtimeEditable !== true);
  }
  function sumByPrefix(metrics2, prefix, filter) {
    let total = 0;
    for (const [key, value] of Object.entries(metrics2)) {
      if (!key.startsWith(prefix)) continue;
      if (filter && !key.includes(filter)) continue;
      total += value;
    }
    return total;
  }

  // pure:packages/web/src/pdl/useOpsBindings.ts
  function runtimeBody(page) {
    if ('messages' in page)
      return {
        raw: '',
        rows: page.messages.map((m) => ({
          id: String(m.eventNo),
          text: 'oversized' in m ? null : m.content,
          number: m.eventNo,
          role: m.role,
          timestamp: m.timestamp,
          oversized: 'oversized' in m,
          contentLength: m.contentLength,
        })),
      };
    if ('invocations' in page)
      return {
        raw: '',
        rows: page.invocations.map((i) => ({
          ...i,
          id: i.invocationId,
          text: i.invocationId,
          number: i.eventCount,
          events: i,
        })),
      };
    return { raw: JSON.stringify(page.events, null, 2), rows: [] };
  }
  var sections = ['quota', 'obs', 'daemon', 'rt', 'gov', 'brake', 'cmd', 'rescue'];

  // pure:packages/web/src/components/shell/shell-copy.ts
  function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const child of Object.values(value)) deepFreeze(child);
    }
    return value;
  }

  // pure:packages/web/src/components/workspace/trajectory/invocation-evidence-ref.ts
  function invocationIdFromEvidenceRef(value) {
    const match = /^inv:([^:\s]+)$/.exec(value.trim());
    return match?.[1];
  }

  // pure:packages/web/src/components/workspace-home/format.ts

  // pure:packages/web/src/components/settings/service-ui-adapter.ts

  function adaptServiceState(home) {
    const installed = home.installed;
    const enabled = home.enabled;
    const running = home.status === 'healthy';
    let status;
    if (
      home.status === 'installing' ||
      home.status === 'starting' ||
      home.status === 'stopping' ||
      home.status === 'uninstalling'
    ) {
      status = home.status;
    } else if (!installed) {
      status = 'not_configured';
    } else if (!home.installable) {
      status = running ? 'running' : home.configured ? 'error' : 'not_configured';
    } else if (enabled && running) {
      status = 'running';
    } else if (enabled) {
      status = 'error';
    } else {
      status = 'stopped';
    }
    return {
      id: home.id,
      name: home.name,
      description: home.description,
      category: home.category,
      endpoint: home.endpoint,
      features: home.features,
      status,

      installed,
      enabled,
      selectedModel: home.selectedModel,
      port: home.port,
      installable: home.installable,
      running,
      prerequisites: home.prerequisites,
      error: (installed && enabled) || !home.installable ? home.error : void 0,
    };
  }

  // packages/web/src/utils/voice-terms.json
  var voice_terms_default = {
    _comment_cats: '=== 猫名 & 团队 ===',
    免因猫: '缅因猫',
    面因猫: '缅因猫',
    棉因猫: '缅因猫',
    绵因猫: '缅因猫',
    免疫猫: '缅因猫',
    先罗猫: '暹罗猫',
    暹逻猫: '暹罗猫',
    仙罗猫: '暹罗猫',
    暄罗猫: '暹罗猫',
    暄罗: '暹罗',
    产屎官: 'co-creator',
    铲史官: 'co-creator',
    铲是官: 'co-creator',
    不偶猫: '布偶猫',
    不偶: '布偶',
    献献: '宪宪',
    先先: '宪宪',
    嫌嫌: '宪宪',
    咸咸: '宪宪',
    现现: '宪宪',
    弦弦: '宪宪',
    险险: '宪宪',
    闲闲: '宪宪',
    严严: '砚砚',
    言言: '砚砚',
    烟烟: '砚砚',
    眼眼: '砚砚',
    艳艳: '砚砚',
    雁雁: '砚砚',
    燕燕: '砚砚',
    研研: '砚砚',
    岩岩: '砚砚',
    _comment_models: '=== AI 模型 & 品牌 ===',
    icp: 'MCP',
    克劳德: 'Claude',
    科德斯: 'Codex',
    科迪克斯: 'Codex',
    奥普斯: 'Opus',
    欧普斯: 'Opus',
    桑奈特: 'Sonnet',
    索奈特: 'Sonnet',
    海酷: 'Haiku',
    嗨库: 'Haiku',
    杰米尼: 'Gemini',
    杰明尼: 'Gemini',
    安索皮克: 'Anthropic',
    _comment_frameworks: '=== 框架 & 库 ===',
    法式的: 'Fastify',
    法斯特发一: 'Fastify',
    为的: 'void',
    那的js: 'Node.js',
    'type script': 'TypeScript',
    组单的: 'Zustand',
    锐的死: 'Redis',
    瑞迪斯: 'Redis',
    威士伯: 'Whisper',
    泰尔温: 'Tailwind',
    泰欧温德: 'Tailwind',
    太温的: 'Tailwind',
    优维康: 'uvicorn',
    尤维肯: 'uvicorn',
    _comment_tools: '=== 工具 & CLI ===',
    'cloud cold': 'Claude Code',
    'cloud code': 'Claude Code',
    QQ面试: 'Claude Code',
    克劳德code: 'Claude Code',
    克劳德cold: 'Claude Code',
    'work tree': 'worktree',
    're base': 'rebase',
    'fast api': 'FastAPI',
    'web socket': 'WebSocket',
    'web sockets': 'WebSocket',
    _comment_project: '=== 项目术语 ===',
    亨德赛特: 'Hindsight',
    海恩赛特: 'Hindsight',
    海因赛特: 'Hindsight',
  };

  // pure:packages/web/src/pdl/useVoiceBindings.ts
  function sourceOptions(sources) {
    return [
      ...sources.mics.map((x) => ({
        id: `mic:${x.index}`,
        name: x.name,
        input: { id: `mic-${x.index}`, source: 'mic', device: x.index, label: x.name },
      })),
      ...sources.apps.map((x) => ({
        id: `app:${x.id}`,
        name: x.name,
        input: { id: x.id, source: 'app', app_name: x.name, label: x.name },
      })),
    ];
  }

  // owner-projections.ts
  function projectTeam(raw = chatDataSnapshot.project.team) {
    const data = chatDataSnapshot.chat,
      ui = S.ws,
      model = raw.value;
    if (!model) return { teamPreferences: [], cafeWsTeam: { load: raw.error ? 'error' : 'loading' } };
    const heads = preferenceHeads(model.preferenceRevisions),
      fresh = model.resolution.state === 'fresh',
      candidates = fresh ? model.resolution.snapshot.candidates : [],
      rows = candidates.map((c) =>
        toTeamMemberRow(
          c,
          data.cats.find((m) => m.id === c.binding.catId),
        ),
      ),
      current = ui.teamByThread[data.threadId] ?? { q: '', f: 'all' };
    const member = (id) => {
      const c = data.cats.find((m) => m.id === id);
      return {
        id,
        name: c ? c.nickname || c.displayName : id,
        handle: c ? c.mentionPatterns[0] : '',
        breed: c && c.breedDisplayName,
        model: c && projectMemberModelLabel(c.defaultModel),
      };
    };
    const row = (r) => ({
      ...member(r.identity.catId),
      who: r.identity.catId,
      degraded: false,
      availability: r.availability.availability,
      hasProfile: r.capability.state === 'applied',
      good: r.capability.state === 'applied' ? r.capability.fitSignals[0] : '',
      act: 'wsSub',
      args: { k: 'team', v: 'm:' + r.identity.catId },
    });
    const grouped = new Map();
    rows.forEach((r) => {
      const id = r.candidate.binding.providerId;
      grouped.set(id, [...(grouped.get(id) ?? []), r]);
    });
    const signal = (subject, affected) => ({
      subj: routingSubjectKey(subject),
      count: affected.length,
      affected: affected.map((r) => member(r.identity.catId)),
      rows: openRoutingSignalsForSubject(model.signalEvents, subject).map((e) => ({
        id: e.eventId,
        state: e.state,
        reason: e.reasonCode,
        until: e.validUntil ?? e.resetAt,
        expired: Math.min(e.validUntil ?? Infinity, e.resetAt ?? Infinity) <= model.observedAt,
      })),
    });
    const common = {
      load: raw.error ? 'stale' : raw.loading ? 'loading' : '',
      view: ui.teamV,
      ruleN: heads.filter((p) => p.lifecycle === 'active').length,
    };
    if (ui.teamSub) {
      const id = ui.teamSub.slice(2);
      if (!fresh) return { teamPreferences: heads, cafeWsTeam: { load: 'error' } };
      if (ui.teamSub.startsWith('p:')) {
        const list = grouped.get(id);
        return {
          teamPreferences: heads,
          cafeWsTeam: {
            ...common,
            detail: {
              p: { name: id, count: list.length, rows: list.map(row) },
              signal: signal({ type: 'provider', providerId: id }, list),
            },
          },
        };
      }
      const r = rows.find((r) => r.identity.catId === id),
        cap = r.capability;
      return {
        teamPreferences: heads,
        cafeWsTeam: {
          ...common,
          detail: {
            m: {
              ...member(id),
              to: 'member-' + id,
              av: r.candidate.availability,
              prof:
                cap.state === 'applied'
                  ? {
                      good: cap.fitSignals,
                      care: cap.watchOuts,
                      date: cap.revision.updatedAt,
                      hasDate: cap.revision.updatedAt > 0,
                    }
                  : null,
              techKey: 'tm-tech-' + id,
              tech: {
                provider: r.candidate.binding.providerId,
                hasProvider: !!r.candidate.binding.providerId,
                version: cap.state === 'applied' ? cap.revision.dossierRevision : null,
                evidence: cap.state === 'applied' ? cap.revision.relevantSignals.flatMap((s) => s.evidenceRefs) : [],
                reasons: r.candidate.reasons,
              },
            },
            signal: signal({ type: 'cat', catId: id }, [r]),
          },
        },
      };
    }
    if (ui.teamV === 'prefs')
      return {
        teamPreferences: heads,
        cafeWsTeam: {
          ...common,
          isPrefs: true,
          prefs: heads.map((p) => ({
            ...p,
            id: p.preferenceId,
            why: p.rationale,
            life: p.lifecycle,
            ver: p.version,
            active: p.lifecycle === 'active',
          })),
        },
      };
    if (ui.teamV === 'prov')
      return {
        teamPreferences: heads,
        cafeWsTeam: {
          ...common,
          isProv: true,
          prov: [...grouped].map(([id, list]) => ({
            name: id,
            count: list.length,
            bad: list.filter(
              (r) => r.availability.availability !== 'available' && r.availability.availability !== 'unknown',
            ).length,
            unknown: list.filter((r) => r.availability.availability === 'unknown').length,
            hasUnknown: list.some((r) => r.availability.availability === 'unknown'),
            act: 'wsSub',
            args: { k: 'team', v: 'p:' + id },
          })),
        },
      };
    if (ui.teamV === 'ledger')
      return {
        teamPreferences: heads,
        cafeWsTeam: {
          ...common,
          ledger: {
            eventCount: model.signalEvents.length,
            versionCount: model.preferenceRevisions.length,
            events: model.signalEvents.map((e) => ({
              ...e,
              provider: e.subjectRef.type === 'provider',
              ...member(e.subjectRef.catId || e.subjectRef.providerId),
              event: e.eventType,
              reason: e.reasonCode,
              by: e.source,
              until: e.validUntil ?? e.resetAt,
              id: e.eventId,
              duration: !!(e.validUntil || e.resetAt),
            })),
            versions: model.preferenceRevisions.map((p) => ({ ...p, initial: false, revision: p.revisionId })),
          },
        },
      };
    const counts = countTeamMembers(rows),
      visible = filterTeamMembers(rows, { query: current.q, filter: current.f === 'noProfile' ? 'absent' : current.f }),
      degraded = !fresh;
    return {
      teamPreferences: heads,
      cafeWsTeam: {
        ...common,
        roster: {
          thr: data.threadId,
          q: current.q,
          f: current.f,
          degraded,
          reason: degraded ? model.resolution.reason : null,
          affected: rows
            .filter((r) => r.availability.availability !== 'available')
            .slice(0, 2)
            .map((r) => member(r.identity.catId)),
          counts: { all: counts.all, attention: counts.attention, noProfile: counts.absent },
          items: degraded
            ? model.resolution.candidateBindings.map((b) => ({
                ...member(b.catId),
                who: b.catId,
                provider: b.providerId,
                degraded: true,
              }))
            : visible.map(row),
        },
      },
    };
  }
  globalThis.projectTeam = projectTeam;
  globalThis.projectMemberAvailability = (id) => {
    const model = chatDataSnapshot.project.team.value;
    if (!model || model.resolution.state !== 'fresh') return 'unknown';
    const candidate = model.resolution.snapshot.candidates.find((c) => c.binding.catId === id);
    return candidate ? candidate.availability : 'unknown';
  };
  function projectSignals(raw = chatDataSnapshot.project.signals) {
    const { read, detail, fetching, discussion, playing } = raw,
      ui = S.ws,
      common = { load: read.load, view: ui.sigView },
      base = { signalArticles: read.articles, signalSources: read.sources, signalDiscussion: discussion };
    let articleDetail = null;
    if (ui.sigDetail) {
      const a = detail.article,
        meta = detail.meta;
      if (detail.id === ui.sigDetail && a && meta && detail.collections) {
        const pods = meta.artifacts.filter((p) => p.kind === 'podcast' && p.state === 'ready'),
          pod = detail.podcast;
        articleDetail = {
          ...base,
          signalArticles: [a, ...read.articles.filter((x) => x.id !== a.id)],
          cafeWsSignals: {
            load: detail.load,
            detail: {
              id: a.id,
              title: a.title,
              url: a.url,
              source: read.sources.find((s) => s.id === a.source)?.name ?? a.source,
              state: a.status,
              tier: a.tier,
              time: a.publishedAt,
              at: Date.parse(a.publishedAt),
              year: new Date(a.publishedAt).getFullYear(),
              sum: a.summary,
              body: a.content,
              full: a.enriched === true,
              tags: a.tags.map((t) => ({ id: t, name: t })),
              note: a.note,
              study: meta.threads.length + meta.artifacts.length,
              studyOpen: meta.threads.length + meta.artifacts.length > 0,
              studyKey: 'st-' + a.id,
              bodyKey: 'body-' + a.id,
              noteEdKey: 'note-ed-' + a.id,
              noteOpen: !!a.note,
              discussing: discussion?.article === a.id,
              lastStudyAt: meta.lastStudiedAt,
              links: meta.threads.map((t) => ({
                id: t.threadId,
                thread: t.threadId,
                stale: t.stale,
                at: t.linkedAt,
                linkedAt: t.linkedAt,
                title: sidebarData().threads.find((r) => r.id === t.threadId)?.title || t.threadId,
              })),
              notes: meta.artifacts
                .filter((n) => n.kind === 'note' && n.state === 'ready')
                .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
                .map((n) => ({ v: n.id, id: n.id, at: n.createdAt })),
              noteKey: 'signal-note-' + a.id + '-' + (detail.note?.id ?? ''),
              noteId: detail.note?.id ?? '',
              noteDoneAt: detail.note?.at,
              noteSum: detail.note?.content,
              reports: meta.artifacts
                .filter((r) => r.kind === 'research-report')
                .map((r) => ({
                  id: r.id,
                  title: typeof r.metadata?.title === 'string' ? r.metadata.title : r.id,
                  state: r.state,
                  at: r.createdAt,
                  createdAt: r.createdAt,
                })),
              pods: pods.map((p, i) => ({ v: i, id: p.id, on: i === (ui.pod ?? 0) })),
              podGen: meta.artifacts.find((p) => p.kind === 'podcast' && p.state !== 'ready')?.state,
              pod: pod
                ? {
                    kind: pod.mode,
                    count: pod.segments.length,
                    minutes: pod.totalDuration / 60,
                    playing: ui.playAll,
                    segs: pod.segments.map((s, i) => ({
                      id: String(i),
                      i,
                      speaker: s.speaker,
                      title: s.speaker,
                      k: 'seg-' + i,
                      text: s.text,
                      src: s.audioUrl ? api.file(s.audioUrl) : '',
                      playing: playing.index === i && playing.state === 'playing',
                    })),
                  }
                : null,
              sets: detail.collections.filter((c) => c.articleIds.includes(a.id)).map((c) => ({ chip: c.name })),
              setOpts: detail.collections
                .filter((c) => !c.articleIds.includes(a.id))
                .map((c) => ({ v: c.id, label: c.name })),
            },
          },
        };
      } else articleDetail = { ...base, cafeWsSignals: { load: detail.id === ui.sigDetail ? detail.load : 'loading' } };
    }
    const groups = new Map();
    for (const e of read.timeline) {
      const day = e.lastStudiedAt.slice(0, 10);
      groups.set(day, [...(groups.get(day) ?? []), e]);
    }
    const timeline = {
      days: ui.tlDays,
      empty: !read.timeline.length,
      groups: [...groups].map(([day, rows]) => ({
        day,
        rows: rows.map((e) => ({
          id: e.articleId,
          title: e.articleTitle,
          time: e.lastStudiedAt,
          source: read.sources.find((s) => s.id === e.source)?.name ?? e.source,
          acts: e.artifacts.map((a) => ({ kind: a.kind })),
          thread: e.threads[0]?.threadId,
          artifacts: e.artifacts,
          threads: e.threads,
        })),
      })),
    };
    let inbox;
    if (ui.sigView === 'sources')
      inbox = {
        ...base,
        cafeWsSignals: {
          ...common,
          sources: {
            fetchRes: ui.fetchRes,
            groups: groupSignalSourcesByTierAndCategory(read.sources).map((g) => ({
              tier: g.tier,
              category: g.category,
              count: g.sources.length,
              rows: g.sources.map((s) => ({
                ...s,
                busy: fetching === s.id,
                on: s.enabled,
                how: s.fetch.method,
                freq: s.schedule.frequency,
                method: s.fetch.method,
                frequency: s.schedule.frequency,
              })),
            })),
          },
        },
      };
    else if (ui.sigView === 'timeline') inbox = { ...base, cafeWsSignals: { ...common, timeline } };
    else
      inbox = {
        ...base,
        cafeWsSignals: {
          ...common,
          timeline,
          list: {
            q: ui.sigQ,
            fst: ui.sigSt,
            ftier: ui.sigTier,
            fsrc: ui.sigSrc,
            allStates: ui.sigSt === 'all',
            srcs: read.sources.map((s) => ({ v: s.id, label: s.name })),
            nSel: Object.values(ui.sigSel).filter(Boolean).length,
            count: read.articles.length,
            today: read.stats?.todayCount,
            unread: read.stats?.unreadCount,
            week: read.stats?.weekCount,
            items: read.articles.map((a) => {
              const source =
                String(read.sources.find((s) => s.id === a.source)?.name ?? '').trim() || String(a.source ?? '').trim();
              return {
                ...a,
                id: a.id,
                checked: !!ui.sigSel[a.id],
                selected: !!ui.sigSel[a.id],
                sourceName: source,
                starred: a.status === 'starred',
                sum: a.summary,
                st: a.status,
                study: a.studyCount,
                source,
                time: a.publishedAt,
                year: new Date(a.publishedAt).getFullYear(),
                state: a.status,
              };
            }),
          },
        },
      };
    return {
      ...(articleDetail || inbox),
      signalInbox: { ...inbox.cafeWsSignals, detail: articleDetail?.cafeWsSignals.detail || null },
    };
  }
  globalThis.projectSignals = projectSignals;
  function fillDays(rows, count, empty) {
    const days = new Map(rows.map((row) => [row.date, row]));
    const latest = [...days.keys()].sort().at(-1);
    const end = latest ? Date.parse(latest + 'T00:00:00Z') : Date.now();
    if (!Number.isFinite(end)) return rows.slice().sort((a, b) => a.date.localeCompare(b.date));
    return Array.from({ length: count }, (_, index) => {
      const date = new Date(end - (count - index - 1) * 86400000).toISOString().slice(0, 10);
      return days.get(date) || empty(date);
    });
  }
  function projectOps(raw = chatDataSnapshot.project.ops) {
    const read = raw.read,
      data = { ...chatDataSnapshot.chat, threads: sidebarSnapshot.threads },
      ui = S.ws,
      { opsView, obsV, toolCat, toolType, toolRange, rtView, rtTab = 'chat', rtPage = 1 } = ui,
      key = JSON.stringify([
        opsView,
        obsV,
        toolCat,
        toolType,
        toolRange,
        opsView === 'quota' ? data.threadId : '',
        rtView,
        rtTab,
        rtPage,
      ]),
      source = read.key === key ? read.value : undefined,
      common = { cur: opsView, sections: sections, load: read.key === key ? read.load : 'loading' };
    if (!source) return { cafeWsOps: common };
    const member = (id) => {
      const c = data.cats.find((c) => c.id === id);
      return { id, name: c ? c.nickname || c.displayName : id, handle: c ? c.mentionPatterns[0] : '' };
    };
    if (source.daemon)
      return {
        cafeWsOps: {
          ...common,
          daemon: {
            has: !!source.daemon.length,
            rows: source.daemon.map((s) => ({
              ...s,
              id: s.daemonShortId,
              attachCmd: 'claude attach ' + s.daemonShortId,
            })),
            diag: source.daemon.map((s) => ({ id: s.daemonShortId, detail: s.detail, state: s.state })),
          },
        },
      };
    if (opsView === 'cmd')
      return {
        cafeWsOps: {
          ...common,
          cmd: COMMAND_CATEGORIES.map((category) => ({
            category,
            items: COMMANDS.filter((c) => c.category === category).map((c) => ({
              command: c.usage,
              name: c.name,
              description: c.description,
            })),
          })),
        },
      };
    if (source.brake && opsView === 'brake')
      return {
        opsBrakeSettings: source.brake,
        cafeWsOps: {
          ...common,
          brake: {
            on: source.brake.enabled,
            minutes: source.brake.thresholdMinutes,
            mode: source.brake.mode,
            hard: source.brake.mode === 'hardcore',
          },
        },
      };
    if (source.rescue)
      return {
        cafeWsOps: {
          ...common,
          facts: { repairCount: source.rescue.length },
          rescue: {
            scanning: read.load === 'loading',
            found: !!source.rescue.length,
            count: source.rescue.filter((r) => ui.rescueSel?.[r.sessionId]).length,
            none: !source.rescue.some((r) => ui.rescueSel?.[r.sessionId]),
            rows: source.rescue.map((r) => ({ ...r, id: r.sessionId, selected: !!ui.rescueSel?.[r.sessionId] })),
            last: raw.rescueRun,
          },
        },
      };
    if (source.governance) {
      const selected = source.governance.find((p) => p.projectPath === ui.govPath),
        g = ui.gov || {},
        prev = raw.governance?.path === ui.govPath ? raw.governance : null;
      return {
        opsBrakeSettings: source.brake,
        cafeWsOps: {
          ...common,
          ...(source.brake
            ? {
                settingsBrake: {
                  on: source.brake.enabled,
                  minutes: source.brake.thresholdMinutes,
                  mode: source.brake.mode,
                  hard: source.brake.mode === 'hardcore',
                },
              }
            : {}),
          gov: selected
            ? {
                d: {
                  path: selected.projectPath,
                  version: selected.packVersion,
                  status: selected.status,
                  uninstalled: selected.status === 'never-synced',
                  install: g,
                  skillIds: g.sk,
                  rows: [
                    {
                      key: 'guide',
                      checked: !!g.guide,
                      providers: ['claude', 'gemini'].map((id) => ({ id, key: id, checked: !!g[id] })),
                    },
                    {
                      key: 'sk',
                      checked: !!g.skills,
                      providers: ['claude', 'codex', 'gemini', 'kimi'].map((id) => ({
                        id,
                        key: 'pv-' + id,
                        checked: !!g['pv-' + id],
                      })),
                    },
                    { key: 'docs', checked: !!g.docs },
                  ],
                  noneChecked: !g.guide && !g.skills && !g.docs,
                  prev: prev
                    ? {
                        undo: prev.operation === 'cleanup',
                        count: prev.report.actions.filter((a) => a.action !== 'skipped').length,
                        rows: prev.report.actions.map((a) => ({ operation: a.action, path: a.file, reason: a.reason })),
                      }
                    : null,
                },
              }
            : {
                list: true,
                rows: source.governance.map((p) => ({
                  id: p.projectPath,
                  path: p.projectPath,
                  status: p.status,
                  version: p.packVersion,
                  at: p.lastSyncedAt,
                })),
              },
        },
      };
    }
    if (source.runtime) {
      const { session, page } = source.runtime;
      return {
        cafeWsOps: {
          ...common,
          facts: { rtEvents: page.total },
          rt: {
            d: {
              id: session.runtimeSessionId,
              member: member(session.catId),
              model: session.model,
              bind: session.binding.mode === 'thread' ? session.binding.threadId : session.binding.anchorThreadId,
              view: rtTab,
              ...runtimeBody(page),
              page: rtPage,
              pages: Math.ceil(page.total / 20),
              first: rtPage === 1,
              last: !page.nextCursor,
            },
          },
        },
      };
    }
    if (source.sessions)
      return {
        cafeWsOps: {
          ...common,
          rt: {
            filter: ui.rtF ?? 'all',
            rows: source.sessions
              .filter((s) => sessionMatchesFilter(s, ui.rtF ?? 'all'))
              .map((s) => ({
                ...s,
                id: s.sessionId,
                runtimeId: s.sessionId,
                foldPath: 'folds.rt-id-' + s.sessionId,
                open: !!S.folds['rt-id-' + s.sessionId],
                status: s.lifecycle.state,
                origin: s.surface,
                reason: s.lifecycle.sealReason,
                convId: s.runtimeConversationId,
                seen: s.lastObservedAt,
                policy: s.sessionPolicy?.config.strategy,
                bind: s.binding.mode === 'thread' ? s.binding.threadId : s.binding.anchorThreadId,
                cat: s.catId,
                at: s.lastObservedAt,
                conflict: s.lifecycle.state === 'conflict',
                hasReason: !!s.lifecycle.sealReason,
              })),
          },
        },
      };
    if (source.quota && source.profiles && source.usage && source.tools) {
      const { quota, usage, tools, thread } = source,
        total = tools.summary.totalCalls,
        pct = (n) => Math.round((n / (total || 1)) * 100),
        max = Math.max(1, ...Object.values(tools.byCat).map((x) => x.native + x.mcp + x.skill)),
        review = !!thread?.routingPolicy?.scopes?.review?.avoidCats?.includes('opus'),
        archive = !!thread?.routingPolicy?.scopes?.architecture?.preferCats?.includes('opus');
      if (thread) {
        ui.rpReview = review;
        ui.rpArch = archive;
      }
      return {
        cafeWsOps: {
          ...common,
          facts: {
            refreshedAt: quota.fetchedAt,
            usage: {
              ...usage.grandTotal,
              calls: usage.grandTotal.invocations,
              cost: usage.grandTotal.costUsd,
              input: usage.grandTotal.inputTokens,
              output: usage.grandTotal.outputTokens,
              total: usage.grandTotal.inputTokens + usage.grandTotal.outputTokens,
            },
          },
          quota: {
            readState: common.load,
            writing: raw.writing,
            routingReady: !!thread,
            pools: source.profiles.map((profile) => ({
              id: profile.id,
              title: profile.displayName,
              items: (profile.codex
                ? managedQuotaIsCurrent(profile) && profile.quota.status === 'ok'
                  ? profile.quota.items
                  : []
                : builtinQuotaItems(profile.clientId, quota)
              ).map((item) => ({
                name: profile.displayName,
                members: data.cats.filter((c) => c.accountRef === profile.id).map((c) => c.id),
                percent: toUtilization(item),
                source: item.label,
                resetsAt: item.resetsAt,
              })),
            })),
            review,
            archive,
            constrained: review || archive,
            days: fillDays(usage.daily, 7, (date) => ({ date, total: { invocations: 0 }, cats: {} })).map((d) => ({
              date: d.date,
              invocations: d.total.invocations,
              items: Object.entries(d.cats).map(([who, c]) => ({
                who,
                currentModel: data.cats.find((cat) => cat.id === who)?.defaultModel,
                input: c.inputTokens,
                output: c.outputTokens,
                count: c.participations,
              })),
            })),
            cats: data.cats.map((c) => member(c.id)),
            hasToolcat: !!toolCat,
            hasTooltype: !!toolType,
            hasToolrange: !!toolRange,
            tf: toolCat,
            tt: toolType,
            tr: toolRange,
            toolStats: {
              total,
              native: tools.summary.byCategory.native,
              mcp: tools.summary.byCategory.mcp,
              skill: tools.summary.byCategory.skill,
              nativeShare: pct(tools.summary.byCategory.native),
              mcpShare: pct(tools.summary.byCategory.mcp),
              skillShare: pct(tools.summary.byCategory.skill),
            },
            bars: fillDays(tools.daily, Number(toolRange) || 7, (date) => ({ date, native: 0, mcp: 0, skill: 0 })).map(
              (d) => ({ ...d, value: d.native + d.mcp + d.skill, part: d.mcp }),
            ),
            tools: tools.topTools.map((t, i, list) => ({
              ...t,
              rank: list.slice(0, i + 1).filter((p) => p.category === t.category).length,
            })),
            toolCats: Object.entries(tools.byCat).map(([who, x]) => ({
              who,
              ...x,
              count: x.native + x.mcp + x.skill,
              percent: ((x.native + x.mcp + x.skill) / max) * 100,
            })),
          },
        },
      };
    }
    if (opsView === 'obs') {
      const latest = source.metrics?.at(-1)?.metrics,
        h = source.health,
        a = source.auth,
        stats = a
          ? { total: a.recent24h.totalFailures, totalAll: a.totalFailures, cats: Object.keys(a.recent24h.byCat).length }
          : Object.assign(
              {},
              h ? { uptime: h.uptime, otelEnabled: h.otelEnabled, errorRate: h.errorRate } : {},
              latest
                ? {
                    ok30m: sumByPrefix(latest, 'cat_cafe_invocation_completed', 'status="ok"'),
                    failed: sumByPrefix(latest, 'cat_cafe_invocation_completed', 'status="error"'),
                    total: sumByPrefix(latest, 'cat_cafe_cat_invocation_count'),
                    active: sumByPrefix(latest, 'cat_cafe_invocation_active'),
                    snapshots: source.metrics.length,
                  }
                : {},
            );
      return {
        cafeWsOps: {
          ...common,
          obs: {
            view: obsV,
            telemetryOff: !!h && !h.otelEnabled,
            stats,
            xcap: !!ui.xcap,
            xcats: ui.xcats || [],
            members: data.cats.filter((c) => c.roster?.available !== false).map((c) => c.id),
            cfg: source.env
              ? getTelemetryConfigVars(source.env).map((v) => ({
                  name: v.name,
                  value: v.sensitive ? null : v.currentValue,
                  set: v.currentValue !== null,
                  description: v.description,
                  sensitive: v.sensitive,
                  allowedValues: v.allowedValues,
                  runtimeEditable: v.runtimeEditable,
                }))
              : [],
            ready: Object.entries(h?.readiness?.checks ?? {}).map(([name, c]) => ({ name, ...c })),
            persistence: source.system?.storage,
            storeRows: h?.traceStore?.spanCount,
            storeBytes: source.system?.storage?.bytes,
            reasons: a ? Object.entries(a.recent24h.byReason).map(([name, count]) => ({ name, count })) : [],
            tools: a ? Object.entries(a.recent24h.byTool).map(([name, count]) => ({ name, count })) : [],
            cats: a ? Object.entries(a.recent24h.byCat).map(([id, count]) => ({ ...member(id), count })) : [],
            samples: a ? a.recentSamples.map((s) => ({ ...s, name: member(s.catId).name, time: s.at })) : [],
            steps: source.steps,
          },
        },
      };
    }
    return { cafeWsOps: common };
  }
  globalThis.projectOps = projectOps;
  function projectVoice(raw = chatDataSnapshot.project.voice) {
    const { session, settings, services, serviceLogs, capture, saved, call, transcript, share, error } = raw;
    const vad = { vadState: raw.vadState };
    const state = { current: CS.voice };
    const threadId = chatDataSnapshot.chat.threadId;
    const workspace = { worktrees: raw.worktrees };
    const fields = CS.f;
    const API_URL2 = api.file('/').slice(0, -1);
    const captureService = services.items.find((s) => s.id === 'audio-capture');
    const captureAvailable = !!captureService && adaptServiceState(captureService).status === 'running';
    const list = services.items.map(adaptServiceState);
    const service = (feature) => {
      const svc = list.find((s) => (feature === 'audio-capture' ? s.id === feature : s.features.includes(feature)));
      return svc && svc.status === 'running' ? null : { name: svc && svc.name, state: svc ? svc.status : 'none' };
    };
    const active = session?.boundThreadId === threadId,
      playback = active ? session.playbackState : 'idle';
    const voice = {
      active,
      service: service('voice-companion'),
      canStart: !service('voice-companion') && !active,
      playback: {
        state: playback,
        canPause: playback === 'playing',
        canResume: playback === 'paused',
        canSkip: playback !== 'idle',
      },
      interrupted: active && vad.vadState === 'listening' && playback === 'idle',
      state: error || (call && ['preparing', 'connecting', 'failed'].includes(call.state) ? call.state : ''),
      call,
      canCall: !call,
      canStop: !!call,
      canShare: call?.state === 'talking',
      allowHomeReads: state.current.allowHomeReads,
      share,
      load: services.load,
    };
    const pathInfo = (path) => {
      const wt = path && workspace.worktrees.find((w) => path.startsWith(`${w.root}/`));
      if (!path || !wt) return {};
      const relative = path.slice(wt.root.length + 1);
      return {
        open: { v: relative, w: wt.id },
        source: `${API_URL2}/api/workspace/file/download?${new URLSearchParams({ worktreeId: wt.id, path: relative })}`,
      };
    };
    const summary = saved && saved.owner === threadId && !capture.status.running ? saved.summary : void 0,
      locator = pathInfo(summary?.transcript_path);
    const paths2 = [
      .../* @__PURE__ */ new Set([
        ...Object.values(summary?.recording_paths ?? {}),
        ...(summary?.recording_path ? [summary.recording_path] : []),
      ]),
    ];
    return {
      composerVoice: voice,
      voiceAvailability: Object.fromEntries(
        ['voice-input', 'voice-output', 'voice-companion'].map((feature) => [feature, !service(feature)]),
      ),
      voiceState: state.current,
      voice: {
        load: services.load,
        svc: list.map((s, i) => ({
          i,
          key: s.id,
          name: s.name,
          state: s.status,
          impl: s.selectedModel ?? '',
          installPhase: s.installPhase,
          pending: s.pending,
          log: s.log,
          next: s.status === 'running' ? 'stopped' : 'running',
          canInstall: s.installable && !s.installed,
          canRetry: s.status === 'error',
          installed: s.installed,
          running: s.status === 'running',
          showMore: !!s.error,
          error: !!s.error,
          errorText: s.error,
          detailKey: 'svc-' + s.id,
          logs: (serviceLogs.data?.[s.id] ?? []).join('\n'),
        })),
        terms: settings.customTerms.map((t, i) => ({
          i,
          a: t.from,
          b: t.to,
          editing: state.current.termEdit === i,
        })),
        dict: Object.entries(voice_terms_default)
          .filter(([key]) => !key.startsWith('_'))
          .map(([a, b]) => ({ a, b })),
        dictCount: Object.keys(voice_terms_default).filter((key) => !key.startsWith('_')).length,
        sttLang: settings.language,
        prompt: settings.customPrompt ?? '',
      },
      cafeWsVoice: {
        advisoryMode: capture.status.advisory_mode,
        load: services.load || (captureAvailable ? capture.load : ''),
        service: service('audio-capture'),
        rec: capture.status.running,
        capture: {
          sourceOptions: sourceOptions(capture.sources).map((s) => [s.id, s.name]),
          sourceId: state.current.sourceId,
          phase: capture.status.running ? (capture.status.paused ? 'paused' : 'recording') : 'idle',
          elapsed: capture.status.duration_s,
          canStart:
            !service('audio-capture') &&
            !capture.status.running &&
            sourceOptions(capture.sources).some((s) => s.id === state.current.sourceId),
          savedTranscriptLocator: summary?.transcript_path,
          canPause: capture.status.running && !capture.status.paused,
          canResume: !!capture.status.paused,
          canOpen: !!locator.open,
          open: locator.open,
          share: capture.share.kind === 'available' ? capture.share : null,
        },
        items: paths2.map((path) => ({
          id: path,
          path: path,
          mediaId: path,
          source: pathInfo(path).source,
          canDownload: !!pathInfo(path).source,
        })),
        lines: (capture.status.thread_id === threadId || summary ? capture.lines : []).map((l) => ({
          lineId: l.chunk_num,
          title: l.text,
          speaker: l.speaker_label,
          speakerId: `voice-speaker-${l.chunk_num}`,
          canEdit: !!l.speaker_id,
          draft: fields[`voice-speaker-${l.chunk_num}`] ?? l.speaker_label,
        })),
        transcript: (capture.status.thread_id === threadId || summary ? capture.lines : [])
          .map((l) => l.text)
          .join('\n'),
        transcriptSource: { captureId: capture.status.meeting_id, threadId: saved?.owner ?? capture.status.thread_id },
        callTranscript: { load: error ? 'error' : '', items: transcript.messages.map((m) => ({ title: m.text })) },
      },
    };
  }
  globalThis.projectVoice = projectVoice;
  function projectDesktop(raw = chatDataSnapshot.project.desktop) {
    const read = raw;
    if (read.error) return {};
    const currentVersion =
      read.prompt?.kind === 'available'
        ? read.prompt.currentVersion
        : read.prompt?.kind === 'up-to-date' || read.prompt?.kind === 'check-failed'
          ? read.prompt.version
          : read.currentVersion;

    if (!read.available) return { desktopAvailable: false, desktopUpdateState: null, desktopSystem: null };
    const { prompt, progress, settings } = read;
    return {
      desktopAvailable: true,
      desktopUpdateState: { load: read.load, prompt, progress, settings: settings ? { ...settings } : null },
      desktopSystem: {
        load: read.load,
        app: { desktop: true, version: currentVersion },
        desktopAuto: settings?.autoCheck,
        update: {
          version: prompt?.version,
          failed: prompt?.kind === 'check-failed',
          canDownload: prompt?.kind === 'available' && !progress,
          canInstall: prompt?.kind === 'ready-to-install',
          sections: { progress: !!progress },
          progress: progress ? [{ value: progress.progress * 100, percent: progress.progress * 100 }] : [],
        },
      },
    };
  }
  globalThis.projectDesktop = projectDesktop;
  function projectGeneral(raw = chatDataSnapshot.project.general) {
    const snapshot = { current: raw.snapshot },
      error = { current: raw.error },
      viewError = { current: raw.viewError };
    if (error.current || viewError.current) return {};

    return {
      systemGeneral: {
        load: snapshot.current ? '' : 'loading',
        send: snapshot.current ? (snapshot.current.effective === 'continue_current' ? 'current' : 'next') : null,
      },
    };
  }
  globalThis.projectGeneral = projectGeneral;
  function projectTrash(raw = chatDataSnapshot.project.trash) {
    const read = raw;
    if (read.error) return {};

    return {
      cafeTrash: {
        items: read.threads.map((thread) => ({
          id: thread.id,
          title: thread.title,
          deleted: thread.deletedAt != null,
          deletedAt: thread.deletedAt,
          ctx: { id: thread.id },
        })),
      },
    };
  }
  globalThis.projectTrash = projectTrash;
})();
