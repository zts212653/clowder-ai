import { setTimeout as delay } from 'node:timers/promises';
import type { AgentAdapterProcess } from '@clowder-ai/agent-contract';
import { createModuleLogger } from '../../../../infrastructure/logger.js';
import { clearWindowsJobOwner } from '../../../../utils/windows-job-owner.js';
import {
  prepareWindowsProviderHost,
  type WindowsProviderHost,
  type WindowsProviderLaunch,
} from '../../../../utils/windows-provider-host.js';
import type { AcpClientConfig } from '../../../cats/services/agents/providers/acp/AcpClient.js';
import { retainAgyAcpProfileCarrier } from '../../../cats/services/agents/providers/acp/agy/agy-acp-profile-carrier.js';
import {
  AgentAdapterAcpClient,
  launchAcpChild,
} from '../../../cats/services/agents/providers/acp/lifecycle/AcpChildLauncher.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import { createUnixProviderHost, launchPlatformAgentAdapterProcess } from './agent-adapter-platform-process.js';

const log = createModuleLogger('plugin/agy-acp-resident');
const closeWaitMs = 10_000;

/** Keep the same profile lease and Windows Job across ACP sessions owned by this client. */
export function createResidentAgyAcpClient(
  config: AcpClientConfig,
  profileHome: string,
  outerSignal: AbortSignal,
  exclusiveRead = false,
): AgentAdapterAcpClient {
  const closed = new AbortController();
  const signal = AbortSignal.any([outerSignal, closed.signal]);
  let preparing: Promise<ReturnType<typeof launchAcpChild>> | undefined;
  let lease: Awaited<ReturnType<typeof retainAgyAcpProfileCarrier>> | undefined;
  let host: WindowsProviderHost | undefined;
  let stopped: Promise<void> | undefined;
  let closePromise: Promise<void> | undefined;

  function stop() {
    stopped ??= (async () => {
      await preparing?.catch(() => undefined);
      if (host) {
        while ((await host.close().catch(() => undefined))?.verdict !== 'absent') {
          await delay(300, undefined, { ref: false });
        }
      }
      await lease?.();
      if (host) {
        try {
          clearWindowsJobOwner(host.job.path);
        } catch (err) {
          log.warn({ err, pid: host.job.apiPid }, 'Could not clear retired AGY ACP Job record');
        }
      }
    })();
    return stopped;
  }

  async function waitForStop() {
    const proof = stop();
    const timer = new AbortController();
    try {
      if (!(await Promise.race([proof.then(() => true), delay(closeWaitMs, false, { signal: timer.signal })]))) {
        throw new HostProviderLaunchRejected('AGY ACP provider Job exit is unconfirmed');
      }
    } finally {
      timer.abort();
    }
  }

  async function start(clientConfig: AcpClientConfig, captureCwd: () => void) {
    signal.throwIfAborted();
    lease = await retainAgyAcpProfileCarrier(profileHome, true, exclusiveRead);
    signal.throwIfAborted();
    host = await prepareWindowsProviderHost();
    signal.throwIfAborted();
    const { job, launch } = host;
    const bindWindowsJob = 'bindWindowsJob' in lease ? lease.bindWindowsJob : undefined;
    if (typeof bindWindowsJob !== 'function') throw new Error('AGY ACP profile does not retain Windows Jobs');
    bindWindowsJob(job);
    const child = launchAcpChild(clientConfig, captureCwd, (command, args, opts) => {
      signal.throwIfAborted();
      return launch({ command, args, cwd: clientConfig.cwd, env: opts.env, shell: opts.shell });
    });
    child.child.onExit(() => {
      void stop().catch((err) => log.warn({ err, pid: job.apiPid }, 'AGY ACP profile lease release failed'));
    });
    return { ...child, child: { ...child.child, shutdown: waitForStop } };
  }

  return new (class extends AgentAdapterAcpClient {
    constructor() {
      super(config, (clientConfig, capture) => (preparing = start(clientConfig, capture)));
    }

    override close() {
      closed.abort();
      closePromise ??= Promise.all([super.close(), waitForStop()]).then(() => undefined);
      return closePromise;
    }
  })();
}

/** Keep the exact profile lease until the raw child Job is confirmed retired. */
export async function openResidentAgyProcess(
  plan: WindowsProviderLaunch,
  profileHome: string,
  verifyBootstrap: () => string,
  signal: AbortSignal,
): Promise<AgentAdapterProcess> {
  const windows = process.platform === 'win32';
  const lease = await retainAgyAcpProfileCarrier(profileHome, windows);
  let host: WindowsProviderHost | undefined;
  let retirement: Promise<void> | undefined;
  function retire() {
    return (retirement ??= (async () => {
      if (host) {
        while ((await host.close().catch(() => undefined))?.verdict !== 'absent')
          await delay(300, undefined, { ref: false });
      }
      await lease();
      if (windows && host?.job.path) clearWindowsJobOwner(host.job.path);
    })());
  }
  try {
    signal.throwIfAborted();
    host = windows ? await prepareWindowsProviderHost() : createUnixProviderHost();
    signal.throwIfAborted();
    if (windows) {
      const bindWindowsJob = 'bindWindowsJob' in lease ? lease.bindWindowsJob : undefined;
      if (typeof bindWindowsJob !== 'function') throw new Error('AGY ACP profile does not retain Windows Jobs');
      bindWindowsJob(host.job);
    }
    if (verifyBootstrap() !== plan.cwd) throw new Error('AGY ACP bootstrap directory changed');
    const child = launchPlatformAgentAdapterProcess(host, plan);
    const exited = (async () => {
      for await (const result of child.exit) {
        await retire();
        return result;
      }
      throw new Error('AGY ACP provider exited without its status');
    })();
    void exited.catch(() => {});
    return {
      ...child,
      exit: (async function* () {
        yield await exited;
      })(),
      async terminate() {
        await retire();
        await exited;
      },
    };
  } catch (error) {
    await retire();
    throw error;
  }
}
