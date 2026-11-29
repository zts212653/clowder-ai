import type { ChildProcess } from 'node:child_process';
import type { AcpProviderTeardownEvidence } from '@cat-cafe/shared';

type AcpCarrierIdentity = Pick<
  AcpProviderTeardownEvidence,
  'carrierGeneration' | 'carrierStartedAt' | 'hostGeneration'
>;
type AcpCarrierExit = AcpCarrierIdentity & Pick<AcpProviderTeardownEvidence, 'exitedAt' | 'code' | 'signal'>;

export class AcpChildExitTimeout extends Error {
  readonly #child: ChildProcess | undefined;

  constructor(
    readonly lateExit: Promise<void>,
    readonly childPid?: number,
    child?: ChildProcess,
    readonly nativeExit?: Promise<AcpCarrierExit>,
  ) {
    super('ACP process did not exit after forced shutdown');
    this.#child = child;
  }

  belongsTo(child: ChildProcess | null): boolean {
    return this.#child !== undefined && this.#child === child;
  }

  async waitForExit(signal?: AbortSignal): Promise<void> {
    if (!signal) return this.lateExit;
    if (signal.aborted) return;
    const listener = new AbortController();
    const aborted = new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true, signal: listener.signal });
    });
    await Promise.race([this.lateExit, aborted]).finally(() => listener.abort());
  }
}

/** The caller stopped waiting, while exact Job exit and profile release can still be confirmed. */
export class AcpProviderJobExitTimeout extends AcpChildExitTimeout {
  constructor(
    lateExit: Promise<void>,
    childPid: number | undefined,
    readonly reason: string,
  ) {
    super(lateExit, childPid);
    this.message = `ACP provider Job retirement wait expired: ${reason}`;
  }
}

/** Resolve on an exit event, never on ChildProcess.killed or a grace-period timeout. */
export function shutdownAcpChild(
  child: ChildProcess,
  graceMs: number,
  endStdin: boolean,
  carrier?: AcpCarrierIdentity,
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
        endStdin && forced ? new Error('Pi bridge was forcibly killed; native retirement is unconfirmed') : undefined,
      );
    const failed = () => finish(new Error('ACP process shutdown failed; retirement is not confirmed'));
    child.once('exit', exited);
    child.once('error', failed);
    const graceTimer = setTimeout(() => {
      forced = true;
      forcedTimer = setTimeout(() => {
        if (endStdin) {
          finish(new Error('ACP process did not exit after forced shutdown'));
          return;
        }
        // A late exit can confirm direct ownership ended. A forcibly killed Pi bridge cannot confirm its native writers.
        const exit = new Promise<Pick<AcpCarrierExit, 'exitedAt' | 'code' | 'signal'>>((confirm) =>
          child.once('exit', (code, signal) => confirm({ exitedAt: Date.now(), code, signal })),
        );
        finish(
          new AcpChildExitTimeout(
            exit.then(() => undefined),
            child.pid,
            child,
            carrier ? exit.then((event) => ({ ...carrier, ...event })) : undefined,
          ),
        );
      }, 1000);
      try {
        child.kill('SIGKILL');
      } catch {
        failed();
      }
    }, graceMs);
    // The builtin Pi bridge closes its native children on EOF, including on Windows.
    try {
      if (endStdin && child.stdin) child.stdin.end();
      else child.kill('SIGTERM');
    } catch {
      failed();
    }
  });
}
