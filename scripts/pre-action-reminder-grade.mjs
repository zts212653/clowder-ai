#!/usr/bin/env node
/**
 * F332 pre-action reminder day-1 blind grading & summary CLI.
 *
 * Subcommands:
 *   sample [--log <path>] [--family <claude|kimi|agy_gemini|codex|dsh|other>]
 *          [--limit <n>] [--pending <any|incomplete|ordinary|opportunity>]
 *          [--include-graded] [--include-ineligible]
 *     Export a blind grading queue (filters to eligible verified-clean cohorts by default and strips unblinding fields).
 *
 *   grade --invocation-id <id>
 *         [--ordinary-no-search-needed true|false]
 *         [--has-opportunity true|false]
 *         [--recalled-and-opened true|false]
 *         [--target-document <doc>]
 *         [--original-query <query> | --original-query-null | --query-index <n>]
 *         [--repo <repo>]
 *         [--note <note>]
 *         [--log <path>]
 *     Attach human grading decisions back to a real invocationId in pre-action-reminder.jsonl.
 *     Returns a strictly blind JSON receipt on stdout (no arm/reminderShown/log lines).
 *
 *   report [--log <path>]
 *     Recompute family-by-arm summary (symmetric verified-clean enrollment) and natural misses.
 */

import { pathToFileURL } from 'node:url';
import {
  buildBlindPreActionReminderSample,
  DEFAULT_PRE_ACTION_REMINDER_LOG_PATH,
  readPreActionReminderObservations,
  recordPreActionReminderNoOpportunityByInvocation,
  recordPreActionReminderOutcomeByInvocation,
  recordPreActionReminderTurnGradeByInvocation,
  summarizePreActionReminderObservations,
} from '../packages/api/dist/domains/memory/matters/pre-action-reminder-log.js';

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = new Map();
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(key, next);
      i += 1;
    } else {
      flags.set(key, 'true');
    }
  }
  return { command, flags };
}

function parseBoolFlag(flags, key) {
  if (!flags.has(key)) return undefined;
  const raw = String(flags.get(key)).trim().toLowerCase();
  if (raw === 'true' || raw === '1' || raw === 'yes') return true;
  if (raw === 'false' || raw === '0' || raw === 'no') return false;
  throw new Error(`invalid boolean flag --${key}: ${raw}`);
}

function parseIntFlag(flags, key) {
  if (!flags.has(key)) return undefined;
  const raw = String(flags.get(key)).trim();
  if (!/^-?\d+$/.test(raw)) throw new Error(`invalid integer flag --${key}: ${raw}`);
  return Number.parseInt(raw, 10);
}

export async function runPreActionReminderGradeCli(argv) {
  const { command, flags } = parseArgs(argv);
  const logPath = flags.get('log') ?? DEFAULT_PRE_ACTION_REMINDER_LOG_PATH;

  if (command === 'sample') {
    const records = await readPreActionReminderObservations(logPath);
    const family = flags.get('family');
    const limit = parseIntFlag(flags, 'limit');
    const pendingFor = flags.get('pending');
    const includeGraded = parseBoolFlag(flags, 'include-graded') === true;
    const includeIneligible = parseBoolFlag(flags, 'include-ineligible') === true;
    const items = buildBlindPreActionReminderSample(records, {
      ...(family ? { family } : {}),
      ...(limit !== undefined && limit > 0 ? { limit } : {}),
      ...(pendingFor ? { pendingFor } : {}),
      includeGraded,
      includeIneligible,
    });
    return { logPath, count: items.length, items };
  }

  if (command === 'grade') {
    const invocationId = flags.get('invocation-id');
    if (!invocationId) throw new Error('missing required --invocation-id');
    const ordinaryNoSearchNeeded = parseBoolFlag(flags, 'ordinary-no-search-needed');
    const hasOpportunity = parseBoolFlag(flags, 'has-opportunity');
    const recalledAndOpened = parseBoolFlag(flags, 'recalled-and-opened');
    const targetDocument = flags.get('target-document');
    const originalQueryNull = parseBoolFlag(flags, 'original-query-null') === true;
    const originalQuery = originalQueryNull
      ? null
      : flags.has('original-query')
        ? flags.get('original-query')
        : undefined;
    const queryIndex = parseIntFlag(flags, 'query-index');
    const repo = flags.get('repo');
    const note = flags.get('note');

    if (ordinaryNoSearchNeeded === undefined && hasOpportunity === undefined) {
      throw new Error('provide --ordinary-no-search-needed true|false and/or --has-opportunity true|false');
    }

    const written = {};
    if (ordinaryNoSearchNeeded !== undefined) {
      const saved = await recordPreActionReminderTurnGradeByInvocation(
        { invocationId, ordinaryNoSearchNeeded, ...(note ? { note } : {}) },
        { logPath },
      );
      written.ordinaryTurnGrade = {
        invocationId: saved.invocationId,
        ordinaryNoSearchNeeded: saved.ordinaryNoSearchNeeded,
        timestamp: saved.timestamp,
        ...(saved.note ? { note: saved.note } : {}),
      };
    }
    if (hasOpportunity === false) {
      const saved = await recordPreActionReminderNoOpportunityByInvocation(
        { invocationId, ...(note ? { note } : {}) },
        { logPath },
      );
      written.opportunityAssessment = {
        invocationId: saved.invocationId,
        hasOpportunity: saved.hasOpportunity,
        timestamp: saved.timestamp,
        ...(saved.note ? { note: saved.note } : {}),
      };
    } else if (hasOpportunity === true) {
      if (recalledAndOpened === undefined) throw new Error('missing required --recalled-and-opened true|false');
      if (!targetDocument) throw new Error('missing required --target-document');
      const saved = await recordPreActionReminderOutcomeByInvocation(
        {
          invocationId,
          recalledAndOpened,
          targetDocument,
          ...(originalQuery !== undefined ? { originalQuery } : {}),
          ...(queryIndex !== undefined ? { queryIndex } : {}),
          ...(repo ? { repo } : {}),
          ...(note ? { note } : {}),
        },
        { logPath, silentLog: true },
      );
      written.opportunityOutcome = {
        invocationId: saved.invocationId,
        recalledAndOpened: saved.recalledAndOpened,
        targetDocument: saved.targetDocument,
        originalQuery: saved.originalQuery,
        timestamp: saved.timestamp,
        ...(saved.repo ? { repo: saved.repo } : {}),
        ...(saved.note ? { note: saved.note } : {}),
      };
    }
    return { logPath, invocationId, written };
  }

  if (command === 'report') {
    const records = await readPreActionReminderObservations(logPath);
    const summary = summarizePreActionReminderObservations(records);
    return { logPath, recordCount: records.length, ...summary };
  }

  throw new Error('usage: pre-action-reminder-grade.mjs <sample|grade|report> [options]');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runPreActionReminderGradeCli(process.argv.slice(2))
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
