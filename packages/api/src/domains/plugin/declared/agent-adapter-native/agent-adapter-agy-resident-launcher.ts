import { setTimeout as delay } from 'node:timers/promises';
import type { AgentAdapterProcess } from '@clowder-ai/agent-contract';
import { clearWindowsJobOwner } from '../../../../utils/windows-job-owner.js';
import {
  prepareWindowsProviderHost,
  type WindowsProviderHost,
  type WindowsProviderLaunch,
} from '../../../../utils/windows-provider-host.js';
import { retainAgyAcpProfileCarrier } from '../../../cats/services/agents/providers/acp/agy/agy-acp-profile-carrier.js';
import { createUnixProviderHost, launchPlatformAgentAdapterProcess } from './agent-adapter-platform-process.js';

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
