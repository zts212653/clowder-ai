import assert from 'node:assert/strict';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { BUNDLED_PACKAGE_ARCHIVES } from '../../dist/domains/plugin/bundled-package-index.js';
import { BUNDLED_AGENT_DEFINITIONS } from '../../dist/domains/plugin/bundled-plugin-definitions.js';
import { createAgentAdapterV2Access } from '../../dist/domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { createUnifiedSessionGrant } from '../../dist/domains/plugin/declared/agent-adapter-native/unified-session-grant.js';

export function bundledAgentRegistry({
  ref,
  pluginInstanceId,
  lifetime,
  invoke,
  grant,
  packageRoot,
  localArchive,
  shipped,
  adapterDeclaration,
  resolveTransport,
}) {
  const definition = BUNDLED_AGENT_DEFINITIONS.find(({ manifest }) => manifest.pluginId === ref.pluginId);
  assert.ok(definition, `Official fixture needs a real bundled declaration: ${ref.pluginId}`);
  const { catalogId, manifest, producer } = definition;
  const { packageDigest } = BUNDLED_PACKAGE_ARCHIVES[catalogId];
  const admission = {
    instance: {
      pluginId: ref.pluginId,
      pluginInstanceId,
      packageDigest,
      lifecycleState: 'installed',
      activationState: 'enabled',
      runtimeState: 'healthy',
      lifecycleRevision: 1,
    },
    packageRecord: {
      pluginId: ref.pluginId,
      version: manifest.version,
      packageState: 'installed',
      manifest,
      packageDigest,
      provenance: localArchive
        ? { kind: 'local-archive', packageName: producer.packageName }
        : {
            kind: 'catalog',
            catalogId,
            packageName: producer.packageName,
            ...(shipped && { dependencyClosure: 'shipped' }),
          },
    },
  };
  const prefix = `${ref.contributionId}.`;
  const access = createAgentAdapterV2Access(
    { readCurrentAuthority: async () => admission },
    {
      agentAdapterV2: () => adapterDeclaration ?? producer.adapterDeclaration,
      agentAdapterPackageRoot: () => packageRoot,
      operationActivationSignal: () => lifetime,
      invoke(instance, actionName, input, context) {
        assert.ok(invoke && actionName.startsWith(prefix), `Unexpected Worker action ${actionName}`);
        return invoke(instance, actionName.slice(prefix.length), input, context);
      },
    },
    resolveTransport,
    (request) => createUnifiedSessionGrant({ ...request, grant }),
  );
  const registry = new SessionImplementationRegistry();
  access.registerSession(admission, registry);
  return registry;
}
