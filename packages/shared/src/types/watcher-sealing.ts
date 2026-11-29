import { z } from 'zod';

const id = z.string().min(1).max(300);
const time = z.number().int().nonnegative();
export const watcherSealingThresholdSchema = z.number().int().min(10000).max(1000000);
export const WATCHER_SEALING_DEFAULT_THRESHOLD = 150000;
export const WATCHER_SEALING_WINDOW_MS = 7 * 86400000;
export const watcherSealingDecisionSchema = z
  .object({
    studyId: id,
    controlRevision: z.number().int().positive(),
    group: z.enum(['control', 'sealing']),
    thresholdTokens: watcherSealingThresholdSchema,
    admittedAt: time,
    endsAt: time,
    shadowStudyId: id.optional(),
    shadowGroup: z.enum(['normal', 'shadow']).optional(),
  })
  .strict();
export const watcherSealingResetSchema = z
  .object({
    fromSessionId: id,
    thresholdTokens: watcherSealingThresholdSchema,
    observedInputTokens: z.number().int().nonnegative(),
    sealedAt: time,
  })
  .strict();
export const watcherSealingAssignmentSchema = z
  .object({
    threadId: id,
    assignedAt: time,
    group: z.enum(['control', 'sealing']),
    stratum: z.enum(['command_long', 'other_long', 'short']),
    preWorkRounds: z.number().int().nonnegative(),
    preWorkRoundsAtLeast: z.boolean().optional(),
    classification: z.string().optional(),
    preWorkWindow: z.object({ since: time, until: time, throughSequence: z.number().int().nonnegative() }).optional(),
    preWorkInvocationIds: z.array(id).optional(),
  })
  .strict();
export const watcherSealingStateSchema = z
  .object({
    v: z.literal(1),
    userId: id,
    studyId: id,
    revision: z.number().int().positive(),
    controlRevision: z.number().int().positive(),
    enabled: z.boolean(),
    thresholdTokens: watcherSealingThresholdSchema,
    seed: z.string().min(1).max(300),
    createdAt: time,
    startedAt: time.optional(),
    endsAt: time.optional(),
    assignments: z.record(id, watcherSealingAssignmentSchema),
    controlEvents: z.array(
      z.object({ at: time, enabled: z.boolean(), thresholdTokens: watcherSealingThresholdSchema }).strict(),
    ),
  })
  .strict()
  .refine(
    (state) =>
      (state.startedAt === undefined) === (state.endsAt === undefined) &&
      (!state.enabled || state.startedAt !== undefined) &&
      (state.startedAt === undefined || state.endsAt === state.startedAt + WATCHER_SEALING_WINDOW_MS),
    'A started sealing trial must retain its exact one-week boundary',
  );
export type WatcherSealingDecision = z.infer<typeof watcherSealingDecisionSchema>;
export type WatcherSealingReset = z.infer<typeof watcherSealingResetSchema>;
export type WatcherSealingAssignment = z.infer<typeof watcherSealingAssignmentSchema>;
export type WatcherSealingState = z.infer<typeof watcherSealingStateSchema>;
