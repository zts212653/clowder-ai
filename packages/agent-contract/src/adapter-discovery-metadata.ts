import { CAT_CARRIERS } from '@cat-cafe/shared';
import { z } from 'zod';

export const agentAdapterDiscoveryMetadataSchema = z
  .object({
    configuredModel: z.string().max(512).optional(),
    configuredEffort: z.string().max(512).optional(),
    configurationMode: z.enum(['native', 'custom']).optional(),
    requiresSetup: z.boolean().optional(),
    requiresExplicitModel: z.boolean().optional(),
    /** A ready adapter that can be turned into a member without a managed account binding. */
    onboardingEligible: z.boolean().optional(),
    /** Prefer the adapter's declared carrier when the caller does not choose one. */
    defaultCarrier: z.enum(CAT_CARRIERS).optional(),
    supportedCarriers: z.array(z.enum(CAT_CARRIERS)).max(CAT_CARRIERS.length).optional(),
    /** Boolean false or a per-carrier map; absent leaves native-tool support to the client's static family. */
    supportsNativeTool: z
      .union([z.boolean(), z.record(z.enum(CAT_CARRIERS), z.boolean())])
      .optional(),
    defaultServiceTier: z.enum(['standard', 'fast']).optional(),
    defaultServiceTierLabel: z.string().max(120).optional(),
    /** Neutral Host/UI guidance for a client that still needs setup; no plugin/vendor name. */
    setupTarget: z.enum(['inline', 'accounts', 'plugin']).optional(),
    setupHint: z.string().max(512).optional(),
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
