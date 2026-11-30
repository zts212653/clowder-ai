import { pathToFileURL } from 'node:url';
import { deploymentDefaults } from '@cat-cafe/shared';
import { z } from 'zod';
import { createModuleLogger } from '../infrastructure/logger.js';

const log = createModuleLogger('rebuild-index');
const sessionResponse = z.object({ csrfToken: z.string().min(1) });
const rebuildResponse = z.object({ indexed: z.number().int().nonnegative(), skipped: z.number().int().nonnegative() });

/** Rebuild the active Host's project index through its normal local Owner route. */
export async function runRebuildIndexCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const port = Number(process.env.API_SERVER_PORT ?? deploymentDefaults.apiPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid API_SERVER_PORT');
  const origin = 'http://127.0.0.1:' + port;
  const session = await fetch(origin + '/api/session', { redirect: 'error' });
  if (!session.ok) throw new Error('Local Owner session failed (HTTP ' + session.status + ')');
  const { csrfToken } = sessionResponse.parse(await session.json());
  const cookie = session.headers
    .getSetCookie()
    .map((header) => header.split(';', 1)[0])
    .join('; ');
  if (!cookie) throw new Error('The local Host did not issue an Owner session');
  const response = await fetch(origin + '/api/library/project%3Acat-cafe/rebuild', {
    method: 'POST',
    redirect: 'error',
    headers: { origin, cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
    body: JSON.stringify({ force: argv.includes('--force') }),
  });
  if (!response.ok) throw new Error('Project index rebuild failed (HTTP ' + response.status + ')');
  const { indexed, skipped } = rebuildResponse.parse(await response.json());
  log.info({ docsIndexed: indexed, docsSkipped: skipped }, 'Project index rebuilt');
}

const entryPath = process.argv[1];
if (entryPath && pathToFileURL(entryPath).href === import.meta.url) {
  runRebuildIndexCli().catch((error) => {
    log.error({ err: error }, 'Rebuild failed');
    process.exitCode = 1;
  });
}
