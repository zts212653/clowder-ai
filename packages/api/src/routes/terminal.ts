import type { FastifyPluginAsync } from 'fastify';
import * as pty from 'node-pty';
import { isOriginAllowed, resolveFrontendCorsOrigins } from '../config/frontend-origin.js';
import type { PortDiscoveryService } from '../domains/preview/port-discovery.js';
import type { AgentPaneRegistry } from '../domains/terminal/agent-pane-registry.js';
import { readAgentSessions } from '../domains/terminal/agent-sessions-reader.js';
import { TerminalSessionStore } from '../domains/terminal/session-store.js';
import { resolveTerminalShell } from '../domains/terminal/shell.js';
import type { TmuxGateway } from '../domains/terminal/tmux-gateway.js';
import { getWorktreeRoot } from '../domains/workspace/workspace-security.js';
import { resolveUserId } from '../utils/request-identity.js';

interface TerminalRouteOpts {
  tmuxGateway?: TmuxGateway;
  agentPaneRegistry?: AgentPaneRegistry;
  portDiscovery?: PortDiscoveryService;
}
interface PtyBinding {
  pty: pty.IPty;
}

interface TerminalSocketBinding {
  close: () => void;
}

const DIRECT_PTY_IDLE_TTL_MS = 30 * 60 * 1000;
const MAX_INPUT_BYTES = 64 * 1024;

function validDimensions(input: { cols?: unknown; rows?: unknown }): input is { cols: number; rows: number } {
  return (
    typeof input.cols === 'number' &&
    Number.isInteger(input.cols) &&
    input.cols >= 10 &&
    input.cols <= 500 &&
    typeof input.rows === 'number' &&
    Number.isInteger(input.rows) &&
    input.rows >= 4 &&
    input.rows <= 200
  );
}

export const terminalRoutes: FastifyPluginAsync<TerminalRouteOpts> = async (app, opts) => {
  const { tmuxGateway, agentPaneRegistry, portDiscovery } = opts;
  const store = new TerminalSessionStore();
  const ptys = new Map<string, PtyBinding>();
  const sockets = new Map<string, TerminalSocketBinding>();
  const idleTimers = new Map<string, NodeJS.Timeout>();
  const corsOrigins = resolveFrontendCorsOrigins(process.env, console);
  const expireWhenIdle = (sessionId: string) => {
    clearTimeout(idleTimers.get(sessionId));
    const timer = setTimeout(() => {
      if (!sockets.has(sessionId) && store.get(sessionId)?.mode === 'direct-pty') disposeDirectSession(sessionId);
    }, DIRECT_PTY_IDLE_TTL_MS);
    timer.unref();
    idleTimers.set(sessionId, timer);
  };
  const disposeDirectSession = (sessionId: string, kill = true) => {
    clearTimeout(idleTimers.get(sessionId));
    idleTimers.delete(sessionId);
    const binding = ptys.get(sessionId);
    const socket = sockets.get(sessionId);
    ptys.delete(sessionId);
    sockets.delete(sessionId);
    store.remove(sessionId);
    socket?.close();
    if (kill) binding?.pty.kill();
  };
  app.addHook('preClose', () => {
    for (const timer of idleTimers.values()) clearTimeout(timer);
    idleTimers.clear();
    store.clear();
    for (const socket of sockets.values()) socket.close();
    sockets.clear();
    const bindings = [...ptys.values()];
    ptys.clear();
    for (const binding of bindings) binding.pty.kill();
  });

  // F156 Phase B-1: Origin guard for WebSocket upgrades.
  // @fastify/websocket routes bypass Socket.IO's allowRequest entirely.
  // Without this, evil.example can open ws://127.0.0.1:3004/api/terminal/sessions/x/ws
  // and get a read-write PTY shell.
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin as string | undefined;
    if (!origin) return; // Non-browser client (curl, MCP) — OK in single-user mode
    if (isOriginAllowed(origin, corsOrigins)) return;
    reply.status(403);
    return reply.send({ error: 'Origin not allowed' });
  });

  // --- Auth gate ---
  app.addHook('preHandler', async (req, reply) => {
    // F156: WebSocket identity is server-determined (default-user in single-user mode).
    // Skip client identity check for WS — the Origin guard above is the real boundary.
    if (req.headers.upgrade?.toLowerCase() === 'websocket') return;
    if (!resolveUserId(req)) {
      reply.status(401);
      return reply.send({ error: 'Identity required (session cookie or X-Cat-Cafe-User header)' });
    }
  });

  // GET /api/terminal/status — availability check for frontend
  app.get('/api/terminal/status', async () => {
    return {
      available: true,
      mode: tmuxGateway ? 'tmux' : 'direct-pty',
      agentPanesAvailable: !!(agentPaneRegistry && tmuxGateway),
    };
  });

  // POST /api/terminal/sessions — create or reconnect
  app.post<{
    Body: { worktreeId: string; cols?: number; rows?: number };
  }>('/api/terminal/sessions', async (req, reply) => {
    const { worktreeId, cols = 80, rows = 24 } = req.body;
    const userId = resolveUserId(req) as string; // preHandler guarantees non-null

    if (!worktreeId) return reply.status(400).send({ error: 'worktreeId is required' });
    if (!validDimensions({ cols, rows }))
      return reply.status(400).send({ error: 'cols must be 10..500 and rows must be 4..200 integers' });

    let cwd: string;
    try {
      cwd = await getWorktreeRoot(worktreeId);
    } catch {
      return reply.status(404).send({ error: `Worktree not found: ${worktreeId}` });
    }

    const ptyEnv = { ...process.env } as Record<string, string>;
    const ptyOpts = { name: 'xterm-256color' as const, cols, rows, cwd, env: ptyEnv };

    if (!tmuxGateway) {
      const existing = store.findReconnectable(worktreeId, userId);
      if (existing) {
        clearTimeout(idleTimers.get(existing.id));
        idleTimers.delete(existing.id);
        if (ptys.has(existing.id)) {
          store.markConnected(existing.id);
          expireWhenIdle(existing.id);
          return { sessionId: existing.id, reconnected: true };
        }
        store.remove(existing.id);
      }

      try {
        const shell = resolveTerminalShell(process.platform, process.env);
        const ptyProcess = pty.spawn(shell.file, shell.args, {
          ...ptyOpts,
          ...(process.platform === 'win32' ? { useConpty: true } : {}),
        });
        const session = store.create({ worktreeId, mode: 'direct-pty', userId });
        ptys.set(session.id, { pty: ptyProcess });
        ptyProcess.onExit(() => disposeDirectSession(session.id, false));
        expireWhenIdle(session.id);
        return { sessionId: session.id, reconnected: false };
      } catch (error) {
        req.log.warn({ err: error }, '[terminal] direct PTY spawn failed');
        return reply.status(503).send({ error: 'Terminal shell could not be started' });
      }
    }

    // Reconnect to existing disconnected session if available
    const existing = store.findReconnectable(worktreeId, userId);
    if (existing) {
      const panes = await tmuxGateway.listPanes(worktreeId);
      if (!existing.paneId || !panes.some((p) => p.paneId === existing.paneId)) {
        store.remove(existing.id); // Stale — fall through to create new
      } else {
        const sock = tmuxGateway.socketName(worktreeId);
        const ptyProcess = pty.spawn(tmuxGateway.tmuxBin, ['-L', sock, 'attach', '-t', existing.paneId], ptyOpts);
        ptys.set(existing.id, { pty: ptyProcess });
        store.markConnected(existing.id);
        return { sessionId: existing.id, paneId: existing.paneId, reconnected: true };
      }
    }

    // Create new tmux pane + PTY
    await tmuxGateway.ensureServer(worktreeId);
    const paneId = await tmuxGateway.createPane(worktreeId, { cols, rows, cwd });
    const sock = tmuxGateway.socketName(worktreeId);
    const ptyProcess = pty.spawn(tmuxGateway.tmuxBin, ['-L', sock, 'attach', '-t', paneId], ptyOpts);

    const session = store.create({ worktreeId, paneId, userId });
    ptys.set(session.id, { pty: ptyProcess });

    return { sessionId: session.id, paneId, reconnected: false };
  });

  // GET /api/terminal/sessions/:sessionId/ws — WebSocket attach
  app.get<{
    Params: { sessionId: string };
  }>('/api/terminal/sessions/:sessionId/ws', { websocket: true }, (socket, req) => {
    const { sessionId } = req.params;
    const userId = (req as import('fastify').FastifyRequest & { sessionUserId?: string }).sessionUserId;
    if (!userId) {
      socket.close(4001, 'Session required');
      return;
    }
    const session = store.getByIdAndUser(sessionId, userId);
    const binding = ptys.get(sessionId);

    if (!session) {
      socket.close(4004, 'Session not found or not yours');
      return;
    }
    if (!binding) {
      socket.close(4004, 'Session not attached');
      return;
    }

    const { pty: ptyProcess } = binding;
    sockets.get(sessionId)?.close();
    clearTimeout(idleTimers.get(sessionId));
    idleTimers.delete(sessionId);
    const socketBinding = { close: () => socket.close(4000, 'Terminal session reconnected') };
    sockets.set(sessionId, socketBinding);
    store.markConnected(sessionId);

    // PTY output → WebSocket
    const dataHandler = ptyProcess.onData((data) => {
      if (socket.readyState === 1) {
        socket.send(data);
      }
      // F120: Feed terminal output to port discovery (non-blocking)
      if (portDiscovery && session?.worktreeId) {
        for (const line of data.split('\n')) {
          if (line.trim()) portDiscovery.feedStdout(session.worktreeId, sessionId, line).catch(() => {});
        }
      }
    });

    // WebSocket input → PTY
    socket.on('message', (raw: Buffer | ArrayBuffer | Buffer[]) => {
      const msg = Buffer.isBuffer(raw) ? raw.toString() : String(raw);
      if (Buffer.byteLength(msg) > MAX_INPUT_BYTES) return;
      try {
        const parsed = JSON.parse(msg) as {
          type: string;
          data?: string;
          cols?: number;
          rows?: number;
        };
        if (parsed.type === 'resize' && validDimensions(parsed)) {
          ptyProcess.resize(parsed.cols, parsed.rows);
        } else if (
          parsed.type === 'input' &&
          typeof parsed.data === 'string' &&
          Buffer.byteLength(parsed.data) <= MAX_INPUT_BYTES
        ) {
          ptyProcess.write(parsed.data);
        }
      } catch {
        // Not JSON — treat as raw input
        ptyProcess.write(msg);
      }
    });

    // WS disconnect → mark disconnected but keep pane alive
    socket.on('close', () => {
      dataHandler.dispose();
      if (sockets.get(sessionId) !== socketBinding || !store.get(sessionId)) return;
      sockets.delete(sessionId);
      if (session.mode === 'direct-pty') {
        store.markDisconnected(sessionId);
        expireWhenIdle(sessionId);
      } else {
        ptyProcess.kill(); // Kill PTY bridge, not tmux pane
        ptys.delete(sessionId);
        store.markDisconnected(sessionId);
      }
    });

    // PTY exit (tmux pane died) → mark disconnected
    if (session.mode === 'tmux') {
      ptyProcess.onExit(() => {
        socket.close(1000, 'PTY exited');
        ptys.delete(sessionId);
        store.markDisconnected(sessionId);
      });
    }
  });

  // DELETE /api/terminal/sessions/:sessionId
  app.delete<{
    Params: { sessionId: string };
  }>('/api/terminal/sessions/:sessionId', async (req, reply) => {
    const { sessionId } = req.params;
    const userId = resolveUserId(req) as string;
    const session = store.get(sessionId);

    if (!session) return reply.code(404).send({ error: 'Session not found' });
    if (session.userId !== userId) return reply.code(403).send({ error: 'Not your session' });

    if (session.mode === 'direct-pty') {
      disposeDirectSession(sessionId);
      return { ok: true };
    }
    if (!tmuxGateway || !session.paneId) return reply.code(503).send({ error: 'Terminal not available' });

    // Kill PTY if still running, then kill tmux pane
    const binding = ptys.get(sessionId);
    if (binding) {
      binding.pty.kill();
      ptys.delete(sessionId);
    }

    // Kill the tmux pane
    await tmuxGateway.killPane(session.worktreeId, session.paneId);
    store.remove(sessionId);

    // If no more sessions for this worktree, destroy the tmux server
    if (!store.hasRemainingForWorktree(session.worktreeId)) {
      await tmuxGateway.destroyServer(session.worktreeId);
    }

    return { ok: true };
  });

  // GET /api/terminal/sessions — filtered by userId
  app.get<{
    Querystring: { worktreeId?: string };
  }>('/api/terminal/sessions', async (req) => {
    const userId = resolveUserId(req) as string;
    const { worktreeId } = req.query;
    const sessions = worktreeId
      ? store.listByUser(userId).filter((s) => s.worktreeId === worktreeId)
      : store.listByUser(userId);

    return sessions.map((s) => ({
      id: s.id,
      worktreeId: s.worktreeId,
      paneId: s.paneId,
      status: s.status,
    }));
  });

  // GET /api/terminal/agent-panes — list agent panes by worktree + user
  app.get<{
    Querystring: { worktreeId: string };
  }>('/api/terminal/agent-panes', async (req, reply) => {
    if (!agentPaneRegistry) return reply.status(501).send({ error: 'Agent pane tracking not enabled' });
    const userId = resolveUserId(req) as string;
    const { worktreeId } = req.query;
    if (!worktreeId) return reply.status(400).send({ error: 'worktreeId is required' });
    return agentPaneRegistry.listByWorktreeAndUser(worktreeId, userId).map((p) => ({
      invocationId: p.invocationId,
      paneId: p.paneId,
      status: p.status,
      startedAt: p.startedAt,
      catId: p.catId ?? null,
    }));
  });

  // GET /api/terminal/agent-panes/:paneId/ws — read-only attach to agent pane
  app.get<{
    Params: { paneId: string };
    Querystring: { worktreeId: string };
  }>('/api/terminal/agent-panes/:paneId/ws', { websocket: true }, (socket, req) => {
    const { paneId } = req.params;
    const { worktreeId } = req.query;
    const userId = (req as import('fastify').FastifyRequest & { sessionUserId?: string }).sessionUserId;
    if (!userId) {
      socket.close(4001, 'Session required');
      return;
    }

    if (!worktreeId || !agentPaneRegistry || !tmuxGateway) {
      socket.close(4004, 'Agent pane tracking not enabled or missing worktreeId');
      return;
    }

    const panes = agentPaneRegistry.listByWorktreeAndUser(worktreeId, userId);
    const paneInfo = panes.find((p) => p.paneId === paneId);
    if (!paneInfo) {
      socket.close(4004, 'Agent pane not found or not yours');
      return;
    }

    const sock = tmuxGateway.socketName(worktreeId);
    const ptyProcess = pty.spawn(tmuxGateway.tmuxBin, ['-L', sock, 'attach', '-r', '-t', paneId], {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
    });

    const dataHandler = ptyProcess.onData((data) => {
      if (socket.readyState === 1) socket.send(data);
      // F120: Feed agent pane output to port discovery (non-blocking)
      if (portDiscovery && worktreeId) {
        for (const line of data.split('\n')) {
          if (line.trim()) portDiscovery.feedStdout(worktreeId, paneId, line).catch(() => {});
        }
      }
    });

    socket.on('message', (raw: Buffer | ArrayBuffer | Buffer[]) => {
      const msg = Buffer.isBuffer(raw) ? raw.toString() : String(raw);
      if (Buffer.byteLength(msg) > MAX_INPUT_BYTES) return;
      try {
        const parsed = JSON.parse(msg) as { type: string; cols?: number; rows?: number };
        if (parsed.type === 'resize' && parsed.cols && parsed.rows) {
          ptyProcess.resize(parsed.cols, parsed.rows);
        }
      } catch {
        /* ignore non-JSON */
      }
    });

    socket.on('close', () => {
      dataHandler.dispose();
      ptyProcess.kill();
    });

    ptyProcess.onExit(() => {
      socket.close(1000, 'Agent pane exited');
    });
  });

  // F198 Phase C AC-C4: GET /api/agent-sessions — lists daemon job state snapshots
  // P1-2: scope to Cat-Café registered sessions only (prevents leaking unrelated daemon jobs)
  app.get('/api/agent-sessions', async () => {
    const all = await readAgentSessions();
    if (!agentPaneRegistry) return all;
    const registered = agentPaneRegistry.getRegisteredDaemonShortIds();
    return all.filter((s) => registered.has(s.daemonShortId));
  });

  // F198 Phase C AC-C1: GET /api/threads/:id/active-pane — resolves bg carrier session for a thread
  app.get<{ Params: { id: string } }>('/api/threads/:id/active-pane', async (req, reply) => {
    if (!agentPaneRegistry) return reply.status(501).send({ error: 'Agent pane tracking not enabled' });
    const session = agentPaneRegistry.getBgCarrierByThread(req.params.id);
    if (!session) return { active: false };
    return {
      active: true,
      invocationId: session.invocationId,
      daemonShortId: session.daemonShortId,
      catId: session.catId,
      threadId: session.threadId,
      status: session.status,
      startedAt: session.startedAt,
    };
  });
};
