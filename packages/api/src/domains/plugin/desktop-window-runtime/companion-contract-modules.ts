import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { CompanionContract } from './published-companion-v2.js';

const require = createRequire(import.meta.url);

function onFirstUse<T>(packageName: string): () => T {
  let loaded: T | undefined;
  // Keep the package's ESM export even though the Host's validators are synchronous.
  return () => (loaded ??= require(fileURLToPath(import.meta.resolve(packageName))) as T);
}

export const companionContractModules = {
  '0.1.0-beta.21': onFirstUse<typeof import('@clowder-ai/plugin-contract-beta21')>(
    '@clowder-ai/plugin-contract-beta21',
  ),
  '0.1.0-beta.23': onFirstUse<typeof import('@clowder-ai/plugin-contract-beta23')>(
    '@clowder-ai/plugin-contract-beta23',
  ),
  '0.1.0-beta.24': onFirstUse<typeof import('@clowder-ai/plugin-contract-beta24')>(
    '@clowder-ai/plugin-contract-beta24',
  ),
  '0.1.0-beta.25': onFirstUse<typeof import('@clowder-ai/plugin-contract-beta25')>(
    '@clowder-ai/plugin-contract-beta25',
  ),
  '0.1.0-beta.27': onFirstUse<typeof import('@clowder-ai/plugin-contract-beta27')>(
    '@clowder-ai/plugin-contract-beta27',
  ),
  '0.1.0-beta.28': onFirstUse<typeof import('@clowder-ai/plugin-contract-beta28')>(
    '@clowder-ai/plugin-contract-beta28',
  ),
  '0.1.0-beta.29': onFirstUse<typeof import('@clowder-ai/plugin-contract-beta29')>(
    '@clowder-ai/plugin-contract-beta29',
  ),
  '0.3.3-candidate.0': onFirstUse<typeof import('@clowder-ai/plugin-contract-033c0')>(
    '@clowder-ai/plugin-contract-033c0',
  ),
} satisfies Record<CompanionContract, () => unknown>;
