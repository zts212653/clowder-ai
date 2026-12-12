/* Planning/work content VMs project only the console's held owner data. */
'use strict';
function scheduleModels() {
  const source = projectData('schedule'),
    ui = S.ws,
    facts = new Map(
      source.calendarFacts.map(function (f) {
        return [f.id, f];
      }),
    ),
    selected = ui.scheduleDate,
    date = new Date(selected),
    mode = ui.scheduleMode,
    dates = function (r) {
      return facts.get(r.envelope.subjectRef).dates;
    },
    row = function (r) {
      return {
        id: r.envelope.subjectRef,
        title: facts.get(r.envelope.subjectRef).title,
        owner: r.work && r.work.ownerCatId,
        state: r.brief.current.state,
        summary: r.work && r.work.progress ? r.work.progress.summary : '',
        dates: dates(r).map(function (d) {
          return { field: d.role, value: d.value };
        }),
        hasWork: !!r.work,
        threadId: r.work && r.work.threadId,
        unknown: !r.work,
      };
    },
    shift = function (n) {
      if (mode === 'week') return new Date(date.getFullYear(), date.getMonth(), date.getDate() + n * 7, 12).getTime();
      return new Date(
        date.getFullYear(),
        date.getMonth() + n,
        Math.min(date.getDate(), new Date(date.getFullYear(), date.getMonth() + n + 1, 0).getDate()),
        12,
      ).getTime();
    };
  return {
    schedule: {
      load: source.error ? 'error' : source.loading && !source.confirmed ? 'loading' : '',
      mode: mode,
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      selectedTitle: selected,
      previous: shift(-1),
      next: shift(1),
      today: Date.now(),
      partial: source.partial,
      calendar: {
        anchor: selected,
        value: selected,
        today: Date.now(),
        mode: mode,
        marks: source.ownerReads.flatMap(function (r) {
          return dates(r).map(function (d) {
            return { at: d.value };
          });
        }),
        act: 'set',
        args: { path: 'ws.scheduleDate', cast: 'num' },
      },
      items: source.ownerReads
        .filter(function (r) {
          return dates(r).some(function (d) {
            return new Date(d.value).toDateString() === date.toDateString();
          });
        })
        .map(row),
      undated: source.ownerReads
        .filter(function (r) {
          return !dates(r).length;
        })
        .map(row),
    },
  };
}
function previewModels() {
  const source = projectData('preview'),
    ui = S.pv,
    tab = ui.tabs.find(function (t) {
      return t.id === ui.active;
    }),
    entries = source.console,
    counts = function (level) {
      return entries.filter(function (e) {
        return level === 'all' || e.level === level;
      }).length;
    };
  return {
    previewState: Object.assign({}, ui, { console: entries, warn: source.warn }),
    previewReceipt: source.receipt,
    preview: {
      load: source.gateway.load || (!(tab && tab.port) ? source.discovered.load : ''),
      discovered: source.discovered.services,
      host: tab ? 'localhost' : '',
      port: tab && tab.port,
      path: tab && tab.path,
      tabs: ui.tabs.map(function (t) {
        return {
          k: t.id,
          on: t.id === ui.active,
          host: 'localhost',
          port: t.port,
          path: t.path,
          framework: t.framework,
        };
      }),
      src: source.src,
      page: !!(tab && tab.port),
      down: !!(tab && tab.port && source.health.key === source.threadId + ':' + tab.port && !source.health.reachable),
      warn: source.warn,
      connection: source.hmr,
      noShot: !source.src || !source.ready || source.capturing,
      consoleOpen: ui.consoleOpen,
      noClear: !entries.length,
      filter: ui.filter,
      counts: { all: counts('all'), warn: counts('warn'), error: counts('error') },
      log: {
        total: entries.length,
        entries: entries
          .filter(function (e) {
            return ui.filter === 'all' || e.level === ui.filter;
          })
          .map(function (e) {
            return { level: e.level, args: e.args, timestamp: e.timestamp };
          }),
      },
    },
  };
}
function replayGuideActors() {
  const team = projectData('replay').guideTeam;
  return Object.fromEntries(
    Object.entries(team).map(function (entry) {
      const id = entry[0],
        actor = entry[1];
      return [
        'guide:' + id,
        { id: 'guide:' + id, name: actor.name, handle: '', avatarPath: actor.avatar, role: actor.role },
      ];
    }),
  );
}
function replayModels() {
  const snapshot = projectData('replay'),
    data = projectChatData(),
    ui = CS,
    read = snapshot,
    { thread, source, guideScript, guideHtml, guideLanguage } = snapshot,
    { engine, events } = snapshot,
    current = engine.currentIndex,
    messages = snapshot.messages;
  const first = new Map();
  snapshot.features.forEach(function (feature) {
    if (feature.featureId !== 'Untagged' && !first.has(feature.featureId)) first.set(feature.featureId, feature);
  });
  const featureSources = Array.from(first, function (entry) {
    return { v: entry[0], kind: 'feature', id: entry[0], name: entry[1].title.replace(/^\[F\d+\]\s*/i, '') };
  });
  const guideActors = replayGuideActors();
  const nodes = projectChat(
    Object.assign(Object.create(data), {
      threadId: thread ?? data.threadId,
      messages,
      questions: {},
      proposals: {},
      schedules: {},
      outputs: {},
      queue: [],
      executions: [],
    }),
    { ...ui, viewCat: null, multi: false },
  ).chatStream.items;
  const state = {
    source,
    at: current,
    on: engine.state === 'playing' || read.typingMs !== null,
    speed: String(engine.speed),
    skip: engine.adaptivePacing,
    mode: engine.displayMode,
  };
  const model = {
    replayState: state,
    replayChapters: snapshot.chapters.map((c) => ({ ...c, time: (c.timestamp - events[0].timestamp) / 1000 })),
    theater: {
      title:
        source === 'thread'
          ? (data.threads.find((t) => t.id === thread)?.title ?? thread)
          : featureSources.find((feature) => feature.v === source)?.name,
      rp: {
        source,
        sources: [{ v: 'thread', kind: 'thread' }, ...featureSources],
        annotation:
          snapshot.storyId && events.length
            ? {
                storyId: snapshot.storyId,
                at: snapshot.eventTimes[current],
                error: snapshot.annotations.storyId === snapshot.storyId ? snapshot.annotations.error : '',
                items:
                  snapshot.annotations.storyId === snapshot.storyId && snapshot.annotations.value
                    ? snapshot.annotations.value.annotations.map((annotation) => ({
                        id: annotation.id,
                        title: annotation.content,
                        at: annotation.at,
                      }))
                    : [],
              }
            : null,
      },
      load: read.load,
      partial: (read.transcriptPartial ?? read.partial) === true,
      canLoadEarlier: !!read.nextBefore,
      olderLoading: !!read.olderLoading,
      items: nodes,
      empty: !read.load && !events.length,
      player: !events.length
        ? null
        : {
            scrub: {
              segs: events.map(function (e, i) {
                return { from: i, to: i, speaker: { role: e.role, catId: e.catId } };
              }),
              idle: events.flatMap(function (e, i) {
                return e.idleSkipMs ? [{ from: Math.max(0, i - 1), to: i }] : [];
              }),
              cur: current,
              max: Math.max(1, events.length - 1),
              count: events.length,
            },
            note:
              events[current] && events[current].idleSkipMs && engine.adaptivePacing
                ? { unit: 'minutes', amount: Math.round(events[current].idleSkipMs / 60000) }
                : null,
            playing: state.on,
            ended: engine.state === 'ended',
            speed: state.speed,
            skip: state.skip,
            faithful: state.mode === 'faithful',
            time: {
              at: engine.elapsedMs / 1000,
              total: engine.totalDurationMs / 1000,
              count: current + 1,
              totalCount: events.length,
            },
            chapters: snapshot.chapters.map(function (c) {
              return { time: (c.timestamp - events[0].timestamp) / 1000, kind: c.kind, i: c.eventIndex };
            }),
          },
    },
  };
  const stage =
    guideScript
      .slice(0, current + 1)
      .reverse()
      .find((event) => event.artifact)?.artifact ?? 'waiting';
  return {
    ...model,
    guideActors,
    guide:
      source === 'guide'
        ? {
            ...model.theater,
            preview: {
              html: guideHtml,
              message: { type: 'clowder-onboarding-stage', version: 1, stage, language: guideLanguage },
            },
          }
        : null,
  };
}
