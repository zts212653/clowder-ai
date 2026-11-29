import type Database from 'better-sqlite3';
import { RESULT_RECORDED_SQL, RESULT_UNRECORDED_SQL } from './recall-unrecorded.js';

export interface RecallStats24h {
  /** Searches whose result was recorded: the population of the counts below. */
  total: number;
  consumed: number;
  reformulated: number;
  abandoned: number;
  fellBackToGrep: number;
  /** Searches whose result was never recorded; in none of the other counts. */
  resultUnrecorded: number;
}

export function getRecallStats24h(db: Database.Database): RecallStats24h {
  const cutoff = Date.now() - 86_400_000;
  const row = db
    .prepare(
      `SELECT
        COALESCE(SUM(CASE WHEN ${RESULT_RECORDED_SQL} THEN 1 ELSE 0 END), 0) AS total,
        COALESCE(SUM(CASE WHEN ${RESULT_RECORDED_SQL} AND consumed_json != '[]' THEN 1 ELSE 0 END), 0) AS consumed,
        COALESCE(SUM(CASE WHEN ${RESULT_RECORDED_SQL} THEN reformulated ELSE 0 END), 0) AS reformulated,
        COALESCE(SUM(CASE WHEN ${RESULT_RECORDED_SQL} THEN abandoned ELSE 0 END), 0) AS abandoned,
        COALESCE(SUM(CASE WHEN ${RESULT_RECORDED_SQL} THEN fell_back_to_grep ELSE 0 END), 0) AS fellBackToGrep,
        COALESCE(SUM(CASE WHEN ${RESULT_UNRECORDED_SQL} THEN 1 ELSE 0 END), 0) AS resultUnrecorded
      FROM recall_events
      WHERE timestamp >= ?`,
    )
    .get(cutoff) as RecallStats24h | undefined;

  return {
    total: row?.total ?? 0,
    consumed: row?.consumed ?? 0,
    reformulated: row?.reformulated ?? 0,
    abandoned: row?.abandoned ?? 0,
    fellBackToGrep: row?.fellBackToGrep ?? 0,
    resultUnrecorded: row?.resultUnrecorded ?? 0,
  };
}
