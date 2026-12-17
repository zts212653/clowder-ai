import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeclaredAcpMember } from '../../dist/domains/cats/services/agents/session-contract/configured-acp-member.js';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { declaredAgentSessionProviders } from '../../dist/domains/plugin/declared/declared-agent-session-providers.js';

export async function library(t, observe, { catIds = ['codex'] } = {}) {
  const rootDir = await mkdtemp(join(tmpdir(), 'home-client-capabilities-'));
  const previousMode = process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
  if (process.platform === 'win32') process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = 'trusted-host';
  t.after(() => {
    if (previousMode === undefined) delete process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
    else process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = previousMode;
    return rm(rootDir, { recursive: true, force: true });
  });
  await writeFile(join(rootDir, 'agent-provider.json'), JSON.stringify({ configurationKey: 'clients' }));
  const registry = new SessionImplementationRegistry();
  const ref = { pluginId: 'local.home-library', contributionId: 'first' };
  const services = new Map(
    catIds.map((catId) => {
      const service = new RegisteredSessionAgentService({ catId, ref, registry });
      return [catId, service];
    }),
  );
  const service = services.get(catIds[0]);
  const manifest = { configuration: [{ key: 'clients', kind: 'string' }] };
  const lifecycle = declaredAgentSessionProviders({
    settings: { mode: 'plugin', bindings: new Map() },
    registry,
    services,
    packages: {
      resolveInstalledPackage: async () => ({
        rootDir,
        manifest,
        verifyIntegrity: async () => {},
        release: async () => {},
      }),
    },
    configuration: {
      readConfig: async () =>
        JSON.stringify(['first', 'second'].map((id) => ({ id, name: id, command: 'node', startupArgs: [] }))),
    },
    createProvider: (declaration, { catId }) =>
      createDeclaredAcpMember(
        () => ({
          projectRoot: rootDir,
          config: {
            id: catId,
            clientId: 'acp',
            configurationSource: 'native_tool',
            defaultModel: '',
            mcpSupport: false,
          },
          model: '',
          acpConfig: { ...declaration.acp, bootstrapRoot: join(rootDir, 'bootstrap') },
        }),
        (member) => observe(catId, member),
      ),
  });
  const admission = {
    instance: { pluginInstanceId: 'home-library' },
    packageRecord: { pluginId: ref.pluginId, packageDigest: 'fixture', manifest },
  };
  return { rootDir, registry, ref, service, activate: () => lifecycle.activate(admission) };
}
