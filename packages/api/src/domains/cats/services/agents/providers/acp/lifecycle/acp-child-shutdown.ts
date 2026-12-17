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

/** Wait for an exit event that can prove native retirement. */
export function shutdownAcpChild(
  child: ChildProcess,
  graceMs: number,
  endStdin: boolean,
  carrier?: AcpCarrierIdentity,
  canConfirmChildExit = true,
): Promise<void> {
  const wrapperExit = canConfirmChildExit
    ? undefined
    : new Error('ACP wrapper exited; native retirement is unconfirmed');
  if (child.exitCode != null || child.signalCode != null)
    return wrapperExit ? Promise.reject(wrapperExit) : Promise.resolve();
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
        wrapperExit ??
          (endStdin && forced
            ? new Error('ACP process was forcibly killed; native retirement is unconfirmed')
            : undefined),
      );
    const failed = () => finish(new Error('ACP process shutdown failed; retirement is not confirmed'));
    child.once('exit', exited);
    child.once('error', failed);
    const graceTimer = setTimeout(() => {
      forced = true;
      forcedTimer = setTimeout(() => {
        if (endStdin || !canConfirmChildExit) {
          finish(new Error('ACP process did not exit after forced shutdown'));
          return;
        }
        // Only an exit that proves direct ownership ended can retire the carrier after the timeout.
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
    // EOF-aware clients can retire their native work before exiting, including on Windows.
    try {
      if (endStdin && child.stdin) child.stdin.end();
      else child.kill('SIGTERM');
    } catch {
      failed();
    }
  });
}
