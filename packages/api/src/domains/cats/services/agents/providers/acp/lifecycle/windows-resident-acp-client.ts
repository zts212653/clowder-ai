import { setTimeout as delay } from 'node:timers/promises';
import type { AcpClientConfig } from '@clowder-ai/agent-access/runtime/acp/AcpClient';
import { createModuleLogger } from '../../../../../../../infrastructure/logger.js';
import type { CliExecutionOwnerRef } from '../../../../../../../utils/cli-process-ownership.js';
import {
  clearWindowsJobExecutionLink,
  recordWindowsJobExecutionLink,
} from '../../../../../../../utils/windows-job-execution-links.js';
import { clearWindowsJobOwner } from '../../../../../../../utils/windows-job-owner.js';
import {
  prepareWindowsProviderHost,
  type WindowsProviderHost,
} from '../../../../../../../utils/windows-provider-host.js';
import { AgentAdapterAcpClient, launchAcpChild } from '../AcpChildLauncher.js';

const log = createModuleLogger('plugin/windows-resident-acp');

/** A reusable ACP connection owns one Windows Job while each active execution owns its own durable link. */
export function createWindowsResidentAcpClient(
  config: AcpClientConfig,
  openingExecution: CliExecutionOwnerRef,
  openingSignal: AbortSignal,
) {
  const closed = new AbortController();
  const links = new Map<string, string>();
  let host: WindowsProviderHost | undefined;
  let preparing: Promise<ReturnType<typeof launchAcpChild>> | undefined;
  let retirement: Promise<void> | undefined;
  let closing: Promise<void> | undefined;

  function linkExecution(execution: CliExecutionOwnerRef) {
    if (!host || retirement || links.has(execution.invocationId)) return;
    const link = recordWindowsJobExecutionLink({ dataDir: host.dataDir, jobName: host.job.jobName, execution });
    links.set(execution.invocationId, link.path);
  }

  function finishExecution(invocationId: string) {
    const path = links.get(invocationId);
    if (!path || retirement) return;
    clearWindowsJobExecutionLink(path);
    links.delete(invocationId);
  }

  function retire() {
    if (!host) return Promise.resolve();
    const owned = host;
    retirement ??= (async () => {
      while ((await owned.close().catch(() => undefined))?.verdict !== 'absent')
        await delay(300, undefined, { ref: false });
      for (const path of links.values()) clearWindowsJobExecutionLink(path);
      links.clear();
      clearWindowsJobOwner(owned.job.path);
    })();
    return retirement;
  }

  async function start(
    clientConfig: AcpClientConfig,
    captureCwd: () => void,
  ): Promise<ReturnType<typeof launchAcpChild>> {
    const signal = AbortSignal.any([openingSignal, closed.signal]);
    signal.throwIfAborted();
    const owned = await prepareWindowsProviderHost();
    host = owned;
    try {
      signal.throwIfAborted();
      linkExecution(openingExecution);
      const child = launchAcpChild(clientConfig, captureCwd, (command, args, options) =>
        owned.launch({ command, args, cwd: clientConfig.cwd, env: options.env, shell: options.shell }),
      );
      child.child.onExit(() => {
        void retire().catch((err) => log.warn({ err, pid: owned.job.apiPid }, 'ACP resident Job retirement failed'));
      });
      return {
        ...child,
        child: {
          ...child.child,
          async shutdown(graceMs, endStdin) {
            try {
              if (endStdin) await child.child.shutdown(graceMs, true);
            } finally {
              await retire();
            }
          },
        },
      };
    } catch (error) {
      await retire();
      throw error;
    }
  }

  const client: AgentAdapterAcpClient = new (class extends AgentAdapterAcpClient {
    constructor() {
      super(config, (clientConfig, captureCwd) => {
        preparing = start(clientConfig, captureCwd);
        return preparing;
      });
    }

    override get isSafeForSingleFlightReuse() {
      return this.isAlive && super.isSafeForSingleFlightReuse;
    }

    override closeSession(sessionId: string) {
      return this.isAlive ? super.closeSession(sessionId) : Promise.resolve();
    }

    override close() {
      closed.abort();
      closing ??= super.close().finally(async () => {
        await preparing?.catch(() => undefined);
        await retire();
      });
      return closing;
    }
  })();

  return { client, linkExecution, finishExecution };
}
