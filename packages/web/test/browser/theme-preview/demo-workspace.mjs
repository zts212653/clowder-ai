// Demo data for the right-hand panel: changes (git), files, terminal, preview, tasks, the run record.
// Everything here is made up. No repository, file or process on this machine is read.
// The data sits in demo-workspace-*.mjs by what it is about. Those are loaded once: after changing one of them,
// restart the preview server (only this file is read again when it changes).
import { file, MAIN, pathsOf, search, tree, WORKTREES } from './demo-workspace-files.mjs';
import { git } from './demo-workspace-git.mjs';
import { record, THREAD } from './demo-workspace-record.mjs';

export function createDemoWorkspace(now, _cats, owner) {
  const repo = git(now);
  const kept = record(now, owner);
  const answers = {
    'GET /api/workspace/worktrees': (query) => ({ worktrees: WORKTREES[query.get('repoRoot')] ?? [] }),
    'GET /api/workspace/tree': (query) => {
      const worktreeId = query.get('worktreeId');
      const base = query.get('path') ?? '';
      return { root: base || '.', worktreeId, tree: tree(pathsOf(worktreeId), base) };
    },
    'GET /api/workspace/file': (query) => file(query.get('worktreeId'), query.get('path')),
    // Nothing here is on this machine's disk, so there is no file to open or reveal locally.
    'GET /api/workspace/file/actions/file-info': () => ({ local: false }),
    // Nobody has quoted a line of these files in the conversation.
    'GET /api/workspace/file-quotes': (query) => ({ sourceRevision: query.get('expectedSourceRevision'), quotes: [] }),
    'POST /api/workspace/search': (_query, body) => {
      const results = search(body.worktreeId, body.query, body.type).slice(0, body.limit ?? 50);
      return { query: body.query, results, totalMatches: results.length, truncated: false };
    },
    'GET /api/workspace/git-status': (query) => repo.status(query.get('worktreeId')),
    'GET /api/workspace/git-log': (query) => repo.log(query.get('worktreeId')),
    'GET /api/workspace/git-show': (query) => repo.show(query.get('worktreeId'), query.get('hash')),
    'GET /api/workspace/git-health': (query) => repo.health(query.get('worktreeId')),
    'GET /api/workspace/diff': (query) => repo.diff(query.get('worktreeId'), query.get('view')),
    'GET /api/tasks': (query) => ({ tasks: kept.tasks.filter((entry) => entry.threadId === query.get('threadId')) }),
    'POST /api/tasks': (_query, body) => kept.addTask(body),
    'GET /api/executions/active': () => ({ scope: 'all', executions: [], waits: [], unavailableProjectPaths: [] }),
    'GET /api/runtime-deployment/waits': (query) => ({
      items: [],
      candidate: null,
      ...(query.get('scope') === 'all'
        ? { scope: 'all', projectPath: null }
        : { projectPath: query.get('projectPath') }),
    }),
    'GET /api/external-runtime-sessions': () => ({ sessions: [] }),
    // A terminal's text only arrives over a WebSocket, which this server does not speak: the panes are listed,
    // the owner's own terminal is created, and its screen stays empty and disconnected.
    'GET /api/terminal/status': () => ({ available: true }),
    'GET /api/terminal/agent-panes': (query) =>
      query.get('worktreeId') === MAIN
        ? [{ invocationId: 'm-fixed-inv', paneId: '%14', status: 'done', startedAt: now - 15 * 60_000, catId: 'opus' }]
        : [],
    'POST /api/terminal/sessions': () => ({ sessionId: 'demo-terminal', paneId: '%15', reconnected: false }),
    // The gateway is this server's own port, so a preview frame could never reach another port on this machine;
    // opening an address is refused because no development server is running behind it.
    'GET /api/preview/status': (_query, _body, url) => ({ available: true, gatewayPort: Number(url.port) }),
    'GET /api/preview/discovered': (query) => {
      const found = {
        port: 3000,
        source: 'stdout',
        framework: 'next',
        paneId: '%14',
        worktreeId: MAIN,
        reachable: true,
      };
      return query.get('worktreeId') === MAIN ? [{ ...found, discoveredAt: now - 31 * 60_000 }] : [];
    },
    'POST /api/preview/open': () => ({ allowed: false, reason: '演示里没有在跑的开发服务' }),
  };
  // Under /api/threads/:id/, answered in full for the demo conversation and as "nothing yet" for every other one.
  const scoped = {
    sessions: (mine, query) =>
      query.get('view') === 'import' ? { importedSession: null } : { sessions: mine ? kept.sessions : [] },
    'sessions/search': (mine, query) => (mine ? kept.search(query.get('q') ?? '') : { hits: [] }),
    invocations: (mine) => ({ invocations: mine ? kept.runs : [], total: mine ? kept.runs.length : 0 }),
    'reviews/native': (mine) => (mine ? kept.reviews : { reviews: [], activeReviewIds: [], nativeTargets: [] }),
  };
  return {
    respond(method, path, url, body) {
      const answer = answers[`${method} ${path}`];
      if (answer) return answer(url.searchParams, body, url);
      const thread = method === 'GET' && path.match(/^\/api\/threads\/([^/]+)\/(.+)$/);
      if (thread && Object.hasOwn(scoped, thread[2])) return scoped[thread[2]](thread[1] === THREAD, url.searchParams);
      const run = method === 'GET' && path.match(/^\/api\/sessions\/([^/]+)\/invocations\/([^/]+)$/);
      if (run) return kept.detail(decodeURIComponent(run[1]), decodeURIComponent(run[2]));
      const task = method === 'PATCH' && kept.tasks.find((entry) => path === `/api/tasks/${entry.id}`);
      if (task) return Object.assign(task, { status: body.status, updatedAt: Date.now() });
      return null;
    },
  };
}
