import { z } from 'zod';

const planId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
const packagePath = z
  .string()
  .max(512)
  .regex(/^[\w.-]+(?:\/[\w.-]+)*$/)
  .refine((path) => !path.split('/').some((part) => part === '.' || part === '..'));

const positionalInput = z.enum(['sessionId', 'resumeSessionId', 'model', 'workspace', 'privateHome', 'prompt']);
const flaggedInput = z.enum(['resumeSessionId', 'model', 'messageImagePaths']);
const inputToken = '{{input}}';
const frozenInputTemplate = z
  .string()
  .min(1)
  .max(2_048)
  .refine((template) => {
    const pieces = template.split(inputToken);
    if (pieces.length !== 2 || template.includes('\n') || template.includes('\r')) return false;
    try {
      const value: unknown = JSON.parse(pieces.join('""'));
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    } catch {
      return false;
    }
  });

export const agentAdapterLaunchPlanSchema = z.strictObject({
  id: planId,
  action: z.enum(['openSession', 'startTurn']),
  requiresNativeProfile: z.literal(true).optional(),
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
        z.strictObject({ input: positionalInput }),
        z.strictObject({ input: flaggedInput, flag: z.string().regex(/^--?[a-zA-Z][\w-]{0,62}$/) }),
      ]),
    )
    .max(64)
    .refine((args) =>
      args.every(
        (arg, index) =>
          typeof arg === 'string' || arg.input !== 'prompt' || (index === args.length - 1 && args[index - 1] === '--'),
      ),
    ),
  cwd: z.enum(['workspace', 'privateHome']),
  transport: z.literal('stdio'),
  frozenStdin: z
    .strictObject({
      input: z.enum(['prompt', 'instructions']),
      jsonLine: frozenInputTemplate,
    })
    .optional(),
});

export type AgentAdapterLaunchPlan = z.infer<typeof agentAdapterLaunchPlanSchema>;

export const agentAdapterPlannedProcessRequestSchema = z.strictObject({
  hostSessionId: z.string().min(1).max(1024),
  planId,
});

export type AgentAdapterPlannedProcessRequest = z.infer<typeof agentAdapterPlannedProcessRequestSchema>;
