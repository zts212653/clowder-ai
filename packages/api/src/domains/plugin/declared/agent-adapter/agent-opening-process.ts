import type { AgentAdapterNativeRuntime, AgentAdapterProcess } from '@clowder-ai/agent-contract';
import type { WindowsProviderHost } from '../../../../utils/windows-provider-host.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import { confirmProviderRetired } from './agent-adapter-platform-process.js';

export function createAgentOpeningProcess({
  signal,
  launch,
  mayReplace,
}: {
  signal: AbortSignal;
  launch: (signal: AbortSignal) => Promise<{ child: AgentAdapterProcess; owner: Pick<WindowsProviderHost, 'close'> }>;
  mayReplace?: () => boolean;
}) {
  const grant = new AbortController();
  let opened = false;
  let replaced = false;
  let owner: Pick<WindowsProviderHost, 'close'> | undefined;
  const lifetime = (requested: AbortSignal) => AbortSignal.any([signal, requested, grant.signal]);
  const ports: AgentAdapterNativeRuntime = {
    async openProcess(_legacy, requested) {
      // The action already selected its launch. The legacy request cannot alter it.
      if (opened) throw new HostProviderLaunchRejected('Native process request exceeds its opening grant');
      opened = true;
      const active = lifetime(requested);
      active.throwIfAborted();
      const admitted = await launch(active);
      owner = admitted.owner;
      return admitted.child;
    },
  };
  if (mayReplace) {
    ports.replaceProcess = async (requested) => {
      const active = lifetime(requested);
      active.throwIfAborted();
      if (!owner || replaced || !mayReplace())
        throw new HostProviderLaunchRejected('Native process replacement exceeds its opening grant');
      replaced = true;
      await confirmProviderRetired(owner, 'Agent adapter');
      active.throwIfAborted();
      if (!mayReplace()) throw new HostProviderLaunchRejected('Native process replacement lost its opening grant');
      return (await launch(active)).child;
    };
  }
  return { ports, opened: () => owner !== undefined, seal: () => grant.abort() };
}
