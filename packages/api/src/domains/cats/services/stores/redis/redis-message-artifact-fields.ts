/**
 * Keep authority/visibility inputs; omit top-level content, thinking, metadata and toolEvents.
 * Keep blocks and projection metadata. Large extra records skip unrelated top-level values.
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

const ARTIFACT_EXTRA_KEYS = new Set([
  'rich',
  'pluginMessage',
  'scheduler', // hiddenTrigger participates in the viewer boundary
  'systemKind',
  'contentModificationReceiptV1',
]);

/** Select top-level JSON values without deserializing discarded trace and telemetry trees. */
function skimLargeArtifactExtra(raw: string): string | undefined {
  let i = 0;
  const space = /[\t\n\r ]*/y;
  const special = /["\\\x00-\x1f]/g;
  const jsonEscape = /(?:["\\/bfnrt]|u[\da-fA-F]{4})/y;
  const scalar = /(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;
  const consume = (pattern: RegExp) => {
    pattern.lastIndex = i;
    if (!pattern.test(raw)) throw new Error('Invalid extra JSON');
    i = pattern.lastIndex;
  };
  const readString = () => {
    if (raw[i++] !== '"') throw new Error('Invalid extra JSON');
    special.lastIndex = i;
    while (true) {
      const next = special.exec(raw);
      if (next?.[0] === '"') {
        i = special.lastIndex;
        return;
      }
      if (next?.[0] !== '\\') throw new Error('Invalid extra JSON');
      i = special.lastIndex;
      consume(jsonEscape);
      special.lastIndex = i;
    }
  };
  const readValue = (capture?: (key: string, start: number, end: number) => void) => {
    const type = raw[i];
    if (type === '"') return readString();
    if (type !== '{' && type !== '[') return consume(scalar);
    const closed = type === '{' ? '}' : ']';
    i += 1;
    consume(space);
    while (raw[i] !== closed) {
      let key: string | undefined;
      if (type === '{') {
        const start = i;
        readString();
        if (capture) key = JSON.parse(raw.slice(start, i));
        consume(space);
        if (raw[i++] !== ':') throw new Error('Invalid extra JSON');
        consume(space);
      }
      const start = i;
      readValue();
      if (key !== undefined) capture?.(key, start, i);
      consume(space);
      if (raw[i] === closed) break;
      if (raw[i++] !== ',') throw new Error('Invalid extra JSON');
      consume(space);
      if (raw[i] === closed) throw new Error('Invalid extra JSON');
    }
    i += 1;
  };
  try {
    consume(space);
    if (raw[i] !== '{') return undefined;
    const fields = new Map<string, string>();
    readValue((key, start, end) => {
      if (ARTIFACT_EXTRA_KEYS.has(key)) fields.set(key, raw.slice(start, end));
    });
    consume(space);
    if (i !== raw.length || fields.size === 0) return undefined;
    return '{' + [...fields].map(([key, value]) => JSON.stringify(key) + ':' + value).join(',') + '}';
  } catch {
    return undefined;
  }
}

export function artifactMessageHash(value: unknown, withContent = false): Record<string, string> | undefined {
  const fields = withContent ? MESSAGE_WORK_LINK_FIELDS : MESSAGE_ARTIFACT_FIELDS;
  if (!Array.isArray(value) || value.length !== fields.length) return undefined;
  const result: Record<string, string> = {};
  for (const [index, field] of fields.entries()) {
    const raw: unknown = value[index];
    if (raw === null) continue;
    if (typeof raw !== 'string') return undefined;
    const projected = field === 'extra' && raw.length > 8192 ? skimLargeArtifactExtra(raw) : raw;
    if (projected !== undefined) result[field] = projected;
  }
  return result;
}
