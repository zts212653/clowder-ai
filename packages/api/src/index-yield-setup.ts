import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { IndexYieldControl } from './domains/memory/index-yield-control.js';
import { installIndexYieldControl } from './domains/memory/index-yield-workload.js';
import { indexYieldRoutes } from './routes/index-yield-setting.js';

/** The admission point and the authenticated setting live in the same API process. */
export async function setupIndexYield(
  app: FastifyInstance,
  directory: string,
  ownerUserId: string,
  bootId: string | null,
) {
  let policy: IndexYieldControl | undefined;
  let db: Database.Database | undefined;
  try {
    mkdirSync(directory, { recursive: true });
    db = new Database(join(directory, 'index-yield.sqlite'));
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    policy = new IndexYieldControl(db, bootId, (fields) =>
      app.log.info({ indexYield: fields }, 'Background index admission'),
    );
    const uninstall = installIndexYieldControl(policy);
    app.addHook('onClose', async () => {
      uninstall();
      db?.close();
    });
  } catch {
    db?.close();
    policy = undefined;
    app.log.error('Background index yield audit unavailable; original index admission remains active');
  }
  await app.register(indexYieldRoutes, { control: policy, ownerUserId });
}
