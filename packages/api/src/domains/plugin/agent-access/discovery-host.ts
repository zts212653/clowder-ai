import type { AgentAccessDiscoveryHost } from '@clowder-ai/agent-contract';
import { inspectNativeLogin } from '../../../routes/native-runtime-readiness.js';
import { nativeRuntimeDetectionContext } from '../../../routes/native-runtimes.js';
import { resolveCliCommand } from '../../../utils/cli-resolve.js';
import { currentPluginOwnerRequestContext } from '../carrier/plugin-call-context.js';

export function createAgentAccessDiscoveryHost(
  projectRoot: string,
  pluginInstanceId: string,
  assertActivation: () => void,
): AgentAccessDiscoveryHost {
  async function authorize() {
    assertActivation();
    const request = currentPluginOwnerRequestContext(pluginInstanceId);
    if (!request) throw new Error('Agent access requires an authenticated Host request');
    await request.assertCurrent();
    return request;
  }
  return {
    async readDetectionContext() {
      await authorize();
      return nativeRuntimeDetectionContext(projectRoot, true);
    },
    async inspectNativeLogin(client, executable) {
      await authorize();
      if ((client !== 'codex' && client !== 'claude') || executable !== resolveCliCommand(client))
        throw new Error('Agent access login probe requires the installed CLI');
      return inspectNativeLogin(client, executable, projectRoot);
    },
  };
}
