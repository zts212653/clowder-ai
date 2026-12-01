import { isAbsolute } from 'node:path';
import { restoreLegacySchedulerDatabase } from '../infrastructure/scheduler/host-scheduler-database.js';

const [flag, evidencePath, confirmation, ...extra] = process.argv.slice(2);
if (
  flag !== '--evidence' ||
  !evidencePath ||
  !isAbsolute(evidencePath) ||
  confirmation !== '--confirm-stopped-host' ||
  extra.length
) {
  throw new Error(
    'Stop all Hosts for the deployment, then pass --evidence <absolute SQLite path> --confirm-stopped-host',
  );
}
const restored = restoreLegacySchedulerDatabase(evidencePath);
console.log(
  restored ? 'Scheduler history restored to the legacy evidence database.' : 'Scheduler history already restored.',
);
