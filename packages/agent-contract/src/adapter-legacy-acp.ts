import { z } from 'zod';

const index = z.number().int().min(0).max(31);
const relativeFile = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-zA-Z0-9@._-]+(?:\/[a-zA-Z0-9@._-]+)*$/)
  .refine((value) => value.split('/').every((component) => component !== '.' && component !== '..'));
const argument = z.union([
  z.strictObject({ index: index.optional(), equals: z.string().min(1).max(128) }),
  z.strictObject({ index, pathSuffix: relativeFile }),
  z.strictObject({ index, besideExecutable: relativeFile }),
]);

/** Recognize saved launcher shapes only for binding migration. These entries cannot grant process authority. */
export const agentAdapterLegacyAcpSchema = z.strictObject({
  label: z.string().trim().min(1).max(80),
  launchers: z
    .array(
      z.strictObject({
        executable: z
          .string()
          .min(1)
          .max(96)
          .regex(/^[a-z0-9 ._-]+$/),
        args: z.array(argument).max(12).optional(),
      }),
    )
    .min(1)
    .max(8),
});
