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

export const agentAdapterLocalSessionListSchema = z.strictObject({
  sessions: z.array(agentAdapterLocalSessionCandidateSchema).max(LOCAL_SESSION_CANDIDATE_LIMIT),
  limited: z.boolean(),
});

export type AgentAdapterLocalSession = z.infer<typeof agentAdapterLocalSessionSchema>;
export type AgentAdapterLocalSessionList = z.infer<typeof agentAdapterLocalSessionListSchema>;
