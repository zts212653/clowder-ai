/**
 * Keep authority/visibility inputs; omit top-level content, thinking, metadata and toolEvents.
 * contentBlocks and extra remain complete serialized fields, including prose/tool payloads.
 */
export const MESSAGE_ARTIFACT_FIELDS = [
  'id',
  'threadId',
  'userId',
  'catId',
  'from',
  'source',
  'lifecycle',
  'origin',
  'deliveryStatus',
  'deletedAt',
  'timestamp',
  'contentBlocks',
  'extra',
  'replyTo',
  'deliveredAt',
  'timelineOrderAt',
  'visibility',
  'whisperTo',
  'revealedAt',
  'recall',
  '_tombstone',
] as const;

export const MESSAGE_WORK_LINK_FIELDS = [...MESSAGE_ARTIFACT_FIELDS, 'content'] as const;

export function artifactMessageHash(value: unknown, withContent = false): Record<string, string> | undefined {
  const fields = withContent ? MESSAGE_WORK_LINK_FIELDS : MESSAGE_ARTIFACT_FIELDS;
  if (!Array.isArray(value) || value.length !== fields.length) return undefined;
  const result: Record<string, string> = {};
  for (const [index, field] of fields.entries()) {
    const raw: unknown = value[index];
    if (raw === null) continue;
    if (typeof raw !== 'string') return undefined;
    result[field] = raw;
  }
  return result;
}
