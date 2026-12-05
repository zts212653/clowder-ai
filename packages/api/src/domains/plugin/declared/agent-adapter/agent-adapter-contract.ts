import { z } from 'zod';

export const AGENT_ADAPTER_FILE = 'agent-adapter-v2.json';
const required = ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'] as const;
const operation = z.enum([...required, 'options', 'account', 'input', 'catalog']);
export const agentAdapterDeclaration = z.strictObject({
  protocolVersion: z.literal(2),
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  operations: z
    .array(operation)
    .refine(
      (operations) => new Set(operations).size === operations.length && required.every((op) => operations.includes(op)),
      'Required operations must be present and unique',
    ),
});
export type AgentAdapterDeclaration = z.infer<typeof agentAdapterDeclaration>;
export type AgentAdapterOperation = z.infer<typeof operation>;

const label = z.string().trim().min(1).max(120);
const value = z.string().min(1).max(512);
const applies = z.enum(['live', 'restart']);
export const agentAdapterDescription = z.strictObject({
  title: label,
  applies: z.strictObject({ prompt: applies, tools: applies, model: applies, options: applies }).optional(),
  input: z.strictObject({ steer: z.boolean().optional(), readReceipt: z.boolean().optional() }).optional(),
});
export const agentAdapterDetection = z.strictObject({
  status: z.enum(['ready', 'not-installed', 'login-required', 'unavailable']),
  version: label.optional(),
  reason: z.string().trim().min(1).max(256).optional(),
});
const choice = z.strictObject({ label, value });
export const agentAdapterOptions = z.strictObject({
  models: z.array(choice.extend({ efforts: z.array(choice).max(32).optional() })).max(256),
  effortOptions: z.array(choice).max(32).optional(),
});
const catalogEffort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
const catalogEnvironment = z.strictObject({
  ANTHROPIC_MODEL: value.optional(),
  CLAUDE_CODE_EFFORT_LEVEL: catalogEffort.optional(),
});
export const agentAdapterCatalog = z.strictObject({
  models: z
    .array(
      z.strictObject({
        value,
        resolvedModel: value.optional(),
        displayName: z.string().min(1).max(256).optional(),
        description: z.string().min(1).max(1024).optional(),
        supportsEffort: z.boolean().optional(),
        supportedEffortLevels: z.array(catalogEffort).max(5).optional(),
      }),
    )
    .max(256),
  settings: z
    .strictObject({
      model: value.optional(),
      effortLevel: catalogEffort.optional(),
      env: catalogEnvironment.optional(),
      modelSettings: z.record(value, z.strictObject({ effortLevel: catalogEffort })).optional(),
    })
    .optional(),
  env: catalogEnvironment.optional(),
});
export const agentAdapterAccount = z.strictObject({
  protocols: z.array(label).max(16),
  // Locations are relative to the Host-owned account directory.
  credentialFiles: z
    .array(
      z
        .string()
        .max(512)
        .regex(/^[\w.-]+(?:\/[\w.-]+)*$/)
        .refine((path) => !path.split('/').some((part) => part === '.' || part === '..')),
    )
    .max(32),
  env: z.record(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/), z.string().max(4096)).readonly(),
  login: z.strictObject({ command: value, args: z.array(value).max(32) }).optional(),
});
