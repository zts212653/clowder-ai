import { AGENT_ADAPTER_DECLARATION_FILE } from '@clowder-ai/agent-contract';
import type { PluginManifest } from '@clowder-ai/plugin-contract';
import { AGENT_PROVIDER_DECLARATION_FILE } from '../cats/services/agents/session-contract/plugin-agent-provider.js';
import { AGENT_ADAPTER_FILE } from './declared/agent-adapter/agent-adapter-contract.js';
import { resolvePackageFile } from './declared/declared-resource-paths.js';
import { AgentProviderDeclarationReadError, readDeclaration } from './declared/read-agent-provider-declaration.js';
import { packageCapabilityRejection } from './package-capability-admission.js';

async function readAdapterDeclaration(root: string, filename: string): Promise<unknown> {
  try {
    return await readDeclaration(await resolvePackageFile(root, filename, 'Agent adapter declaration'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export function readPackageAgentAdapterDeclaration(root: string): Promise<unknown> {
  return readAdapterDeclaration(root, AGENT_ADAPTER_FILE);
}

export function readPackageAgentAdapterV1Declaration(root: string): Promise<unknown> {
  return readAdapterDeclaration(root, AGENT_ADAPTER_DECLARATION_FILE);
}

/** The locator has already verified archive members and their no-link boundary. */
export async function readPackageCapabilityRejection(
  manifest: PluginManifest,
  root: string,
): Promise<string | undefined> {
  let declaration: unknown;
  try {
    declaration = await readDeclaration(
      await resolvePackageFile(root, AGENT_PROVIDER_DECLARATION_FILE, 'Agent provider declaration'),
    );
  } catch (error) {
    if (error instanceof AgentProviderDeclarationReadError) return error.message;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    const [adapter, adapterV1] = await Promise.all([
      readPackageAgentAdapterDeclaration(root),
      readPackageAgentAdapterV1Declaration(root),
    ]);
    return packageCapabilityRejection(manifest, declaration, root, adapter, adapterV1);
  } catch (error) {
    if (error instanceof AgentProviderDeclarationReadError) return error.message;
    throw error;
  }
}
