import type { ChildProcess } from 'node:child_process';

export class AcpChildExitTimeout extends Error {
  constructor(
    readonly child: ChildProcess,
    readonly lateExit: Promise<{ exitedAt: number; code: number | null; signal: NodeJS.Signals | null }>,
  ) {
    super('ACP process did not exit after forced shutdown');
  }
}

/** Resolve on an exit event, never on ChildProcess.killed or a grace-period timeout. */
export function shutdownAcpChild(
  child: ChildProcess,
  graceMs: number,
  endStdin: boolean,
  canConfirmLateExit = true,
): Promise<void> {
  if (child.exitCode != null || child.signalCode != null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let forcedTimer: ReturnType<typeof setTimeout> | undefined;
    let forced = false;
    const finish = (error?: Error) => {
      clearTimeout(graceTimer);
      if (forcedTimer) clearTimeout(forcedTimer);
      child.removeListener('exit', exited);
      child.removeListener('error', failed);
      if (error) reject(error);
      else resolve();
    };
    const exited = () =>
      finish(
        endStdin && forced ? new Error('ACP process was forcibly killed; native retirement is unconfirmed') : undefined,
      );
    const failed = () => finish(new Error('ACP process shutdown failed; retirement is not confirmed'));
    child.once('exit', exited);
    child.once('error', failed);
    const graceTimer = setTimeout(() => {
      forced = true;
      forcedTimer = setTimeout(() => {
        if (endStdin || !canConfirmLateExit) {
          // A forcibly killed bridge or shell can leave its native writers running.
          finish(new Error('ACP process did not exit after forced shutdown'));
          return;
        }
        const lateExit = new Promise<{ exitedAt: number; code: number | null; signal: NodeJS.Signals | null }>(
          (confirm) => child.once('exit', (code, signal) => confirm({ exitedAt: Date.now(), code, signal })),
        );
        finish(new AcpChildExitTimeout(child, lateExit));
      }, 1000);
      try {
        child.kill('SIGKILL');
      } catch {
        failed();
      }
    }, graceMs);
    // EOF-aware clients can retire their native work before exiting, including on Windows.
    try {
      if (endStdin && child.stdin) child.stdin.end();
      else child.kill('SIGTERM');
    } catch {
      failed();
    }
  });
}
