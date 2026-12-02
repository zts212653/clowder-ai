/**
 * WorkTopic request/response validation (fail-closed `.strict()`).
 *
 * Route handlers parse with these schemas so an unknown field is rejected
 * instead of silently dropped — the v1 contract stays explicit.
 */

import { z } from 'zod';
import {
  WORK_TOPIC_DELIVERY_TITLE_MAX,
  WORK_TOPIC_DIRECTORY_LABEL_MAX,
  WORK_TOPIC_OBJECTIVE_MAX,
  WORK_TOPIC_TITLE_MAX,
} from '../types/work-topic.js';

const titleSchema = z.string().trim().min(1).max(WORK_TOPIC_TITLE_MAX);
const objectiveSchema = z.string().trim().max(WORK_TOPIC_OBJECTIVE_MAX);
const labelSchema = z.string().trim().min(1).max(WORK_TOPIC_DIRECTORY_LABEL_MAX);
const absolutePathSchema = z.string().trim().min(1).max(4096);

/** Relative sub-path inside a bound directory; traversal is rejected later by realpath checks. */
const subPathSchema = z
  .string()
  .trim()
  .max(1024)
  .refine((value) => !value.startsWith('/') && !value.startsWith('\\'), { message: 'subPath must be relative' });

export const workTopicStatusSchema = z.enum(['active', 'archived']);

export const createWorkTopicSchema = z
  .object({
    title: titleSchema,
    objective: objectiveSchema.optional(),
    /** Optional initial external directories, each `{ path, label? }`. */
    directories: z
      .array(z.object({ path: absolutePathSchema, label: labelSchema.optional() }).strict())
      .max(16)
      .optional(),
  })
  .strict();

export const updateWorkTopicSchema = z
  .object({
    title: titleSchema.optional(),
    objective: objectiveSchema.nullable().optional(),
    defaultBindingId: z.string().trim().min(1).max(80).nullable().optional(),
    status: workTopicStatusSchema.optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.title !== undefined ||
      data.objective !== undefined ||
      data.defaultBindingId !== undefined ||
      data.status !== undefined,
    { message: 'At least one field must be provided' },
  );

export const listWorkTopicsQuerySchema = z
  .object({
    status: z.enum(['active', 'archived', 'all']).optional(),
  })
  .strict();

export const bindWorkTopicDirectorySchema = z
  .object({
    path: absolutePathSchema,
    label: labelSchema.optional(),
    subPath: subPathSchema.optional(),
  })
  .strict();

export const updateWorkTopicDirectorySchema = z
  .object({
    path: absolutePathSchema.optional(),
    label: labelSchema.optional(),
    subPath: subPathSchema.nullable().optional(),
  })
  .strict()
  .refine((data) => data.path !== undefined || data.label !== undefined || data.subPath !== undefined, {
    message: 'At least one field must be provided',
  });

export const attachWorkTopicThreadSchema = z
  .object({
    threadId: z.string().trim().min(1).max(200),
    confirmTransfer: z.boolean().optional(),
  })
  .strict();

export const fromAttentionGroupSchema = z
  .object({
    groupId: z.string().trim().min(1).max(120),
    title: titleSchema,
    objective: objectiveSchema.optional(),
    dryRun: z.boolean().optional(),
  })
  .strict();

/** Topic-relative path for a saved delivery, e.g. `files/report.html`. */
const deliveryRelativePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine((value) => !value.startsWith('/') && !value.startsWith('\\') && !value.includes('\0'), {
    message: 'relativePath must be a topic-relative path',
  });

const deliveryMetaSchema = {
  title: z.string().trim().min(1).max(WORK_TOPIC_DELIVERY_TITLE_MAX).optional(),
  mime: z.string().trim().min(1).max(255).optional(),
  sourceThreadId: z.string().trim().min(1).max(200).optional(),
  sourceMessageId: z.string().trim().min(1).max(200).optional(),
  sourceWorkContentRef: z.string().trim().min(1).max(2048).optional(),
} as const;

export const saveWorkTopicDeliverySchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
    title: deliveryMetaSchema.title,
    mime: deliveryMetaSchema.mime,
    sourceThreadId: deliveryMetaSchema.sourceThreadId,
    sourceMessageId: deliveryMetaSchema.sourceMessageId,
    sourceWorkContentRef: deliveryMetaSchema.sourceWorkContentRef,
    /** Base64 payload for a new topic file. */
    contentBase64: z.string().min(1).max(48_000_000).optional(),
    /** Explicit topic-relative destination path for `contentBase64`. */
    relativePath: deliveryRelativePathSchema.optional(),
    /** Registration retry after a successful write but a failed ledger append. */
    writtenTarget: z
      .object({
        relativePath: deliveryRelativePathSchema,
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        size: z.number().int().min(0),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((data) => (data.contentBase64 === undefined) !== (data.writtenTarget === undefined), {
    message: 'Provide exactly one of contentBase64 or writtenTarget',
  })
  .refine((data) => data.writtenTarget !== undefined || data.relativePath !== undefined, {
    message: 'relativePath is required when saving content',
  });

export const workTopicFilesQuerySchema = z
  .object({
    path: z.string().trim().max(1024).optional(),
  })
  .strict();

export type CreateWorkTopicInput = z.infer<typeof createWorkTopicSchema>;
export type UpdateWorkTopicInput = z.infer<typeof updateWorkTopicSchema>;
export type BindWorkTopicDirectoryInput = z.infer<typeof bindWorkTopicDirectorySchema>;
export type UpdateWorkTopicDirectoryInput = z.infer<typeof updateWorkTopicDirectorySchema>;
export type AttachWorkTopicThreadInput = z.infer<typeof attachWorkTopicThreadSchema>;
export type FromAttentionGroupInput = z.infer<typeof fromAttentionGroupSchema>;
export type SaveWorkTopicDeliveryInput = z.infer<typeof saveWorkTopicDeliverySchema>;
