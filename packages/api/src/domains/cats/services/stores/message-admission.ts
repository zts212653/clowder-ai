import { z } from 'zod';

export const MESSAGE_ADMISSION_PENDING = 'msg:admissions:pending';

const id = z.string().min(1);
export const messageAdmissionSchema = z
  .object({
    ownerUserId: id,
    threadId: id,
    messageId: id,
    catId: id,
    timestamp: z.number().int().nonnegative(),
  })
  .strict();

export type MessageAdmission = z.infer<typeof messageAdmissionSchema>;
