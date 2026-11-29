import { RECALL_UNRECORDED_STATUSES } from '@cat-cafe/shared';

const STATUS_LIST = RECALL_UNRECORDED_STATUSES.map((status) => `'${status}'`).join(', ');

/**
 * SQL predicates over `recall_events.result_status`, built from the shared status list
 * (constants, never user input). Legacy rows with a NULL status are not "unrecorded" here:
 * they predate the column and keep their historical treatment.
 */
export const RESULT_UNRECORDED_SQL = `(result_status IN (${STATUS_LIST}))`;
export const RESULT_RECORDED_SQL = `(result_status IS NULL OR result_status NOT IN (${STATUS_LIST}))`;
