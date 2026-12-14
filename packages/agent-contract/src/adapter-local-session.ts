import { LOCAL_SESSION_CANDIDATE_LIMIT } from '@cat-cafe/shared';
import { z } from 'zod';

export const agentAdapterLocalSessionSchema = z.strictObject({
  sessionId: z.string().min(1).max(200),
  clientId: z.enum(['anthropic', 'openai', 'opencode', 'google', 'kimi', 'acp']),
  projectPath: z.string().min(1).max(4096),
  firstPrompt: z.string().max(500),
  lastActivityAt: z.number().finite().nonnegative(),
  turnCount: z.number().int().nonnegative().nullable(),
  recentPrompt: z.string().max(500).optional(),
});

export const agentAdapterLocalSessionCandidateSchema = agentAdapterLocalSessionSchema.extend({
  lastActivityAt: agentAdapterLocalSessionSchema.shape.lastActivityAt.optional(),
});

export const agentAdapterLocalSessionInspectionSchema = z.union([
  agentAdapterLocalSessionSchema.extend({
    historyFile: z
      .string()
      .min(1)
      .max(512)
      .refine((path) =>
        path.split('/').every((part) => /^[a-z0-9._-]{1,255}$/i.test(part) && part !== '.' && part !== '..'),
      )
      .optional(),
  }),
  z.strictObject({ blocked: z.enum(['SESSION_ACTIVE_WRITER', 'SESSION_NOT_TOP_LEVEL']) }),
]);

export const agentAdapterLocalSessionListSchema = z.strictObject({
  sessions: z.array(agentAdapterLocalSessionCandidateSchema).max(LOCAL_SESSION_CANDIDATE_LIMIT),
  limited: z.boolean(),
});

export type AgentAdapterLocalSession = z.infer<typeof agentAdapterLocalSessionSchema>;
export type AgentAdapterLocalSessionList = z.infer<typeof agentAdapterLocalSessionListSchema>;
