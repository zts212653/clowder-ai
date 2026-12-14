import { agentAdapterDeclaration, missingAgentAdapterAction } from '@clowder-ai/agent-contract';
import { ModuleExecutionWorker } from '../../../execution-worker/client.js';
import { verifyPackageEntrypoint } from '../../../external-runtime/package-entrypoint-authority.js';
import { ExternalPluginRuntimeError, type VerifiedPluginPackage } from '../../../external-runtime/types.js';
import { readPackageAgentAdapterDeclaration } from '../../../read-package-capabilities.js';
import { handlesVerifiedNativeControl } from '../verified-agent-archive.js';

/** Inspect the Worker ABI before suspending the installed Agent. */
export async function preflightAgentAdapterActivation(
  located: VerifiedPluginPackage,
  archive?: Parameters<typeof handlesVerifiedNativeControl>[0],
): Promise<void> {
  const { manifest } = located;
  const declaration = agentAdapterDeclaration.parse(await readPackageAgentAdapterDeclaration(located.rootDir));
  const { entrypoint } = await verifyPackageEntrypoint({ manifest, pluginId: manifest.pluginId }, located);
  await located.verifyIntegrity();

  const lease = await new ModuleExecutionWorker({}).lease(manifest.pluginId);
  const timeout = AbortSignal.timeout(10_000);
  const abort = () => {
    void lease.close().catch(() => {});
  };
  timeout.addEventListener('abort', abort, { once: true });
  try {
    const definition = await lease.call<{ start?: (host: object) => Promise<{ actions?: unknown }> }>(
      'definition',
      entrypoint,
      manifest,
    );
    if (!definition.start)
      throw new ExternalPluginRuntimeError('INVALID_ENTRYPOINT', 'Module definition must provide start()');
    // The temporary Worker gets no active Host handle, credentials, or persistent data path.
    const activation = await definition.start(Object.freeze({}));
    const missing = missingAgentAdapterAction(
      declaration,
      activation?.actions,
      (entry, operation) => archive !== undefined && handlesVerifiedNativeControl(archive, entry, operation),
    );
    if (missing)
      throw new ExternalPluginRuntimeError('INVALID_ENTRYPOINT', `Agent adapter lacks declared operation ${missing}`);
  } finally {
    timeout.removeEventListener('abort', abort);
    await lease.close();
  }
}
