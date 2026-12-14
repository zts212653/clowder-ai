import { CAT_CARRIERS } from '@cat-cafe/shared';
import { z } from 'zod';

export const agentAdapterDiscoveryMetadataSchema = z
  .object({
    configuredModel: z.string().max(512).optional(),
    configuredEffort: z.string().max(512).optional(),
    configurationMode: z.enum(['native', 'custom']).optional(),
    requiresSetup: z.boolean().optional(),
    requiresExplicitModel: z.boolean().optional(),
    capabilities: z
      .object({
        carriers: z.array(z.enum(CAT_CARRIERS)).max(CAT_CARRIERS.length).optional(),
        serviceTiers: z
          .array(z.enum(['standard', 'fast']))
          .max(2)
          .optional(),
        effortOptions: z
          .array(z.object({ label: z.string().max(120), value: z.string().max(512) }).strict())
          .max(32)
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
