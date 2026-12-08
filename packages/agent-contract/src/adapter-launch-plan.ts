import { z } from 'zod';

const planId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
const packagePath = z
  .string()
  .max(512)
  .regex(/^[\w.-]+(?:\/[\w.-]+)*$/)
  .refine((path) => !path.split('/').some((part) => part === '.' || part === '..'));

export const agentAdapterLaunchPlanSchema = z.strictObject({
  id: planId,
  action: z.enum(['openSession', 'startTurn']),
  executable: z.discriminatedUnion('source', [
    z.strictObject({ source: z.literal('path'), command: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/) }),
    z.strictObject({ source: z.literal('package'), command: packagePath }),
  ]),
  args: z
    .array(
      z.union([
        z
          .string()
          .max(2048)
          .refine((value) => !value.includes('\0')),
        z.strictObject({ input: z.enum(['sessionId', 'resumeSessionId', 'model', 'workspace', 'privateHome']) }),
      ]),
    )
    .max(64),
  cwd: z.enum(['workspace', 'privateHome']),
  transport: z.literal('stdio'),
});

export type AgentAdapterLaunchPlan = z.infer<typeof agentAdapterLaunchPlanSchema>;

export const agentAdapterPlannedProcessRequestSchema = z.strictObject({
  hostSessionId: z.string().min(1).max(1024),
  planId,
});

export type AgentAdapterPlannedProcessRequest = z.infer<typeof agentAdapterPlannedProcessRequestSchema>;
