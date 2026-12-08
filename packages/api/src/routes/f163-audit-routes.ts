/**
 * F163 Phase C: Audit routes — contradiction check, flag-review, review-queue, health-report.
 * Extracted from f163-admin.ts to stay under 350-line limit.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deploymentDefaults } from '@cat-cafe/shared';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { ContradictionDetector } from '../domains/memory/f163-contradiction-detector.js';
import { F163ExperimentLogger } from '../domains/memory/f163-experiment-logger.js';
import { generateHealthReport } from '../domains/memory/f163-health-report.js';
import { queryReviewQueue } from '../domains/memory/f163-review-queue.js';
import { computeVariantId, freezeFlags } from '../domains/memory/f163-types.js';
import { computeLibraryHealth } from '../domains/memory/f188-library-health.js';
import { applyOrphanRepair, dryRunOrphanRepair } from '../domains/memory/f188-orphan-edge-repair.js';
import { executeVerificationAction } from '../domains/memory/f188-verification-workflow.js';
import type { EvidenceItem, IKnowledgeResolver, IMarkerQueue, SearchOptions } from '../domains/memory/interfaces.js';
import { QueryReplayCompare } from '../domains/memory/QueryReplayCompare.js';

function isLocalhost(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

const contradictionCheckSchema = z.object({
  title: z.string().min(1),
  summary: z.string().optional(),
  kind: z.string().min(1),
});

const flagReviewSchema = z.object({
  anchor: z.string().min(1),
  reason: z.string().min(1),
});

interface AuditRoutesOptions {
  queryReplayOnly?: boolean;
  evidenceStore: {
    search(query: string, options?: SearchOptions): Promise<EvidenceItem[]>;
    getByAnchor(anchor: string): Promise<EvidenceItem | null>;
    getDb(): {
      prepare(sql: string): {
        run(...args: unknown[]): { changes: number };
        all(...args: unknown[]): unknown[];
        get(...args: unknown[]): unknown;
      };
    };
    runExclusive<T>(fn: () => T | Promise<T>): Promise<T>;
  };
  knowledgeResolver?: IKnowledgeResolver;
  markerQueue?: IMarkerQueue;
  repoRoot?: string;
  docsRoot?: string;
}

export function gatherDiskAnchors(docsRoot?: string): Set<string> | undefined {
  if (!docsRoot) return undefined;
  const anchors = new Set<string>();
  try {
    const featDir = join(docsRoot, 'features');
    for (const file of readdirSync(featDir)) {
      const m = file.match(/^(F\d{3})\b/);
      if (m) anchors.add(m[1]!);
    }
  } catch {
    // features dir may not exist
  }
  try {
    const backlog = readFileSync(join(docsRoot, deploymentDefaults.roadmapPath.slice('docs/'.length)), 'utf-8');
    for (const m of backlog.matchAll(/\|\s*(F\d{3})\s*\|/g)) {
      anchors.add(m[1]!);
    }
  } catch {
    // The configured roadmap may not exist.
  }
  return anchors.size > 0 ? anchors : undefined;
}

function registerLegacyAuditRoutes(app: FastifyInstance, opts: AuditRoutesOptions): void {
  // ── POST /api/f163/contradictions/check (AC-C1) ────────────────────

  app.post('/api/f163/contradictions/check', async (request, reply) => {
    if (!isLocalhost(request.ip)) {
      reply.status(403);
      return { error: 'only allowed from localhost' };
    }

    const flags = freezeFlags();
    if (flags.contradictionDetection === 'off') {
      reply.status(403);
      return { error: 'contradiction detection is disabled (F163_CONTRADICTION_DETECTION=off)' };
    }

    const parsed = contradictionCheckSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }

    const detector = new ContradictionDetector(opts.evidenceStore);
    const hits = await detector.check(parsed.data);

    try {
      const db = opts.evidenceStore.getDb();
      const logger = new F163ExperimentLogger(db as ConstructorParameters<typeof F163ExperimentLogger>[0]);
      const variantId = computeVariantId(flags);
      logger.log('contradiction_check', variantId, flags, { hitsFound: hits.length });
    } catch {
      // fail-open
    }

    return { hits, flags: { contradictionDetection: flags.contradictionDetection } };
  });

  // ── POST /api/f163/flag-review (AC-C2) ─────────────────────────────

  app.post('/api/f163/flag-review', async (request, reply) => {
    if (!isLocalhost(request.ip)) {
      reply.status(403);
      return { error: 'only allowed from localhost' };
    }

    const parsed = flagReviewSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }

    const { anchor, reason } = parsed.data;
    const doc = await opts.evidenceStore.getByAnchor(anchor);
    if (!doc) {
      reply.status(404);
      return { error: `Anchor not found: ${anchor}` };
    }

    const now = new Date().toISOString();
    const result = await opts.evidenceStore.runExclusive(() => {
      const db = opts.evidenceStore.getDb();
      return db.prepare("UPDATE evidence_docs SET status = 'review', invalid_at = ? WHERE anchor = ?").run(now, anchor);
    });

    if (result.changes === 0) {
      reply.status(500);
      return { error: 'Update failed' };
    }

    return { ok: true, anchor, previousStatus: doc.status, newStatus: 'review', reason };
  });

  // ── GET /api/f163/review-queue (AC-C3) ─────────────────────────────

  app.get('/api/f163/review-queue', async (request, reply) => {
    if (!isLocalhost(request.ip)) {
      reply.status(403);
      return { error: 'only allowed from localhost' };
    }

    const flags = freezeFlags();
    if (flags.reviewQueue === 'off') {
      reply.status(403);
      return { error: 'review queue is disabled (F163_REVIEW_QUEUE=off)' };
    }

    const db = opts.evidenceStore.getDb();
    const items = queryReviewQueue(db as Parameters<typeof queryReviewQueue>[0]);

    return { items, flags: { reviewQueue: flags.reviewQueue } };
  });

  // ── GET /api/f163/health-report (AC-C4) ────────────────────────────

  app.get('/api/f163/health-report', async (request, reply) => {
    if (!isLocalhost(request.ip)) {
      reply.status(403);
      return { error: 'only allowed from localhost' };
    }

    const db = opts.evidenceStore.getDb();
    const report = generateHealthReport(db as Parameters<typeof generateHealthReport>[0]);

    if (opts.markerQueue && (opts.repoRoot || opts.docsRoot)) {
      const markers = await opts.markerQueue.list();
      const libraryHealth = computeLibraryHealth(db as Parameters<typeof generateHealthReport>[0], {
        repoRoot: opts.repoRoot,
        docsRoot: opts.docsRoot,
        markers,
      });
      return { ...report, ...libraryHealth };
    }

    return report;
  });

  // ── GET /api/f163/orphan-edges/dry-run (AC-J3) ─────────────────────

  app.get('/api/f163/orphan-edges/dry-run', async (request, reply) => {
    if (!isLocalhost(request.ip)) {
      reply.status(403);
      return { error: 'only allowed from localhost' };
    }

    const db = opts.evidenceStore.getDb();
    const diskAnchors = gatherDiskAnchors(opts.docsRoot);
    const report = dryRunOrphanRepair(db as Parameters<typeof dryRunOrphanRepair>[0], { diskAnchors });
    return report;
  });

  // ── POST /api/f163/orphan-edges/apply (AC-J4) ────────────────────

  app.post('/api/f163/orphan-edges/apply', async (request, reply) => {
    if (!isLocalhost(request.ip)) {
      reply.status(403);
      return { error: 'only allowed from localhost' };
    }

    const body = request.body as { confirm?: boolean } | undefined;
    if (!body?.confirm) {
      reply.status(400);
      return { error: 'Request body must include { "confirm": true } to apply destructive repairs' };
    }

    const diskAnchors = gatherDiskAnchors(opts.docsRoot);
    const { report, result } = await opts.evidenceStore.runExclusive(() => {
      const db = opts.evidenceStore.getDb();
      const rpt = dryRunOrphanRepair(db as Parameters<typeof dryRunOrphanRepair>[0], { diskAnchors });
      const res = applyOrphanRepair(db as Parameters<typeof applyOrphanRepair>[0], rpt);
      return { report: rpt, result: res };
    });
    return { ...result, report };
  });

  // ── POST /api/f163/verification/action (AC-J7) ────────────────────

  const verificationActionSchema = z.object({
    anchor: z.string().min(1),
    action: z.enum(['confirm', 'mark_stale', 'escalate', 'dismiss_review']),
    actor: z.string().min(1),
  });

  app.post('/api/f163/verification/action', async (request, reply) => {
    if (!isLocalhost(request.ip)) {
      reply.status(403);
      return { error: 'only allowed from localhost' };
    }

    const parsed = verificationActionSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parsed.error.issues };
    }

    const result = await opts.evidenceStore.runExclusive(() => {
      const db = opts.evidenceStore.getDb();
      return executeVerificationAction(db as Parameters<typeof executeVerificationAction>[0], parsed.data);
    });

    if (!result.ok) {
      reply.status(422);
      return { error: result.error };
    }

    return result;
  });
}

export const f163AuditRoutes: FastifyPluginAsync<AuditRoutesOptions> = async (app, opts) => {
  if (!opts.queryReplayOnly) registerLegacyAuditRoutes(app, opts);

  // ── POST /api/f163/query-replay (AC-E2) ───────────────────────────

  app.post('/api/f163/query-replay', async (request, reply) => {
    if (!isLocalhost(request.ip)) {
      reply.status(403);
      return { error: 'only allowed from localhost' };
    }

    if (!opts.knowledgeResolver) {
      reply.status(503);
      return { error: 'KnowledgeResolver not available' };
    }

    const body = request.body as { captureId?: number };
    if (!body?.captureId || typeof body.captureId !== 'number') {
      reply.status(400);
      return { error: 'captureId (number) is required' };
    }

    const db = opts.evidenceStore.getDb();
    const compare = new QueryReplayCompare(db as ConstructorParameters<typeof QueryReplayCompare>[0]);
    try {
      const result = await compare.replay(body.captureId, opts.knowledgeResolver);
      return result;
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.includes('not found')) {
        reply.status(404);
      } else if (msg.includes('Unsupported capture format')) {
        reply.status(422);
      } else {
        reply.status(500);
      }
      return { error: msg };
    }
  });
};
