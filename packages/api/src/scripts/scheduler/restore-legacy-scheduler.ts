import { isAbsolute } from 'node:path';
import {
  recoverLegacySchedulerBaseline,
  restoreLegacySchedulerDatabase,
} from '../../infrastructure/scheduler/host-scheduler-database.js';

const [flag, evidencePath, confirmation, baselineFlag, baselinePath, ...extra] = process.argv.slice(2);
if (
  flag !== '--evidence' ||
  !evidencePath ||
  !isAbsolute(evidencePath) ||
  confirmation !== '--confirm-stopped-host' ||
  (baselineFlag !== undefined &&
    (baselineFlag !== '--legacy-baseline' || !baselinePath || !isAbsolute(baselinePath))) ||
  extra.length
) {
  throw new Error(
    'Stop all Hosts, then pass --evidence <absolute SQLite path> --confirm-stopped-host [--legacy-baseline <absolute pre-split snapshot path>]. ' +
      'The optional snapshot must have been saved before the original split. Use a retained backup, never a new copy of either current database.',
  );
}
if (baselinePath) await recoverLegacySchedulerBaseline(evidencePath, baselinePath);
const restored = restoreLegacySchedulerDatabase(evidencePath);
console.log(
  restored ? 'Scheduler history restored to the legacy evidence database.' : 'Scheduler history already restored.',
);
