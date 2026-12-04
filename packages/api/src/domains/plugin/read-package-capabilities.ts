import type { PluginManifest } from '@clowder-ai/plugin-contract';
import { AGENT_PROVIDER_DECLARATION_FILE } from '../cats/services/agents/session-contract/plugin-agent-provider.js';
import { AGENT_ADAPTER_FILE } from './declared/agent-adapter-contract.js';
import { resolvePackageFile } from './declared/declared-resource-paths.js';
import { AgentProviderDeclarationReadError, readDeclaration } from './declared/read-agent-provider-declaration.js';
import { packageCapabilityRejection } from './package-capability-admission.js';

export async function readPackageAgentAdapterDeclaration(root: string): Promise<unknown> {
  try {
    return await readDeclaration(await resolvePackageFile(root, AGENT_ADAPTER_FILE, 'Agent adapter declaration'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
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
    return packageCapabilityRejection(manifest, declaration, root, await readPackageAgentAdapterDeclaration(root));
  } catch (error) {
    if (error instanceof AgentProviderDeclarationReadError) return error.message;
    throw error;
  }
}
