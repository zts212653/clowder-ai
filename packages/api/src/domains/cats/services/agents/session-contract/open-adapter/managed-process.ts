import { type ChildProcess, spawn as nodeSpawn, spawnSync } from 'node:child_process';
import type { OpenAdapterManagedProcess, OpenAdapterSpawnOptions } from '@clowder-ai/agent-contract';

export interface ManagedProcessSpawnerOptions {
  /** Optional platform hook (e.g., Windows Job Object assignment) invoked right after spawn. */
  readonly onSpawn?: (child: ChildProcess) => (() => void) | undefined;
  /** Graceful wait budget before escalating to SIGKILL / force termination. */
  readonly gracefulTimeoutMs?: number;
}

export interface ManagedProcessSpawner {
  spawn(command: string, args: readonly string[], options?: OpenAdapterSpawnOptions): OpenAdapterManagedProcess;
  activeCount(): number;
  disposeAll(force?: boolean): Promise<void>;
}

function terminateProcessTree(child: ChildProcess, force: boolean): void {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const args = force ? ['/PID', String(pid), '/T', '/F'] : ['/PID', String(pid), '/T'];
    spawnSync('taskkill', args, { stdio: 'ignore', windowsHide: true });
    return;
  }
  const signal: NodeJS.Signals = force ? 'SIGKILL' : 'SIGTERM';
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process already exited.
    }
  }
}

/**
 * Host-owned process spawner providing cross-platform process-tree teardown.
 *
 * Adapters decide what CLI command, arguments, and environment to launch;
 * the Host guarantees clean tree cleanup on cancel, release, or unexpected exit.
 */
export function createManagedProcessSpawner(opts: ManagedProcessSpawnerOptions = {}): ManagedProcessSpawner {
  const gracefulTimeoutMs = opts.gracefulTimeoutMs ?? 3_000;
  const active = new Set<OpenAdapterManagedProcess>();

  function spawn(
    command: string,
    args: readonly string[],
    options: OpenAdapterSpawnOptions = {},
  ): OpenAdapterManagedProcess {
    const child = nodeSpawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });

    const cleanupHook = opts.onSpawn?.(child);
    let settled = false;

    const exited = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolve) => {
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        active.delete(handle);
        try {
          cleanupHook?.();
        } catch {
          // Best-effort hook teardown.
        }
        resolve({ code, signal });
      };
      child.once('exit', (code, signal) => finish(code, signal));
      child.once('error', () => finish(null, null));
    });

    const kill = async (force = false): Promise<void> => {
      if (settled) return;
      terminateProcessTree(child, force);
      if (force) {
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1_500))]);
        return;
      }
      const timer = setTimeout(() => {
        if (!settled) terminateProcessTree(child, true);
      }, gracefulTimeoutMs);
      timer.unref?.();
      try {
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, gracefulTimeoutMs + 1_500))]);
      } finally {
        clearTimeout(timer);
      }
    };

    const handle: OpenAdapterManagedProcess = {
      get pid() {
        return child.pid;
      },
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      exited,
      kill,
    };

    if (options.signal) {
      const onAbort = () => {
        void kill(false);
      };
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true });
        void exited.finally(() => options.signal?.removeEventListener('abort', onAbort));
      }
    }

    active.add(handle);
    return handle;
  }

  return {
    spawn,
    activeCount: () => active.size,
    async disposeAll(force = true): Promise<void> {
      const handles = [...active];
      await Promise.allSettled(handles.map((handle) => handle.kill(force)));
    },
  };
}
