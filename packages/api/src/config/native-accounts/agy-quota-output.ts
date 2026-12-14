const bucketFields = {
  id: 'string',
  name: 'string',
  window: 'string',
  remaining_fraction: 'number',
  reset_time: 'string',
  disabled: 'boolean',
} as const;

function asRecord(value: unknown) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function projectUsage(owner: Record<string, unknown> | undefined) {
  if (!owner || (typeof owner.status === 'string' && owner.status !== 'SUCCESS')) return;
  const command = asRecord(owner.command);
  const data = asRecord(command?.data);
  if (command?.name !== 'usage' || !Array.isArray(data?.groups)) return;
  const groups = data.groups.flatMap((input: unknown) => {
    const group = asRecord(input);
    if (!group || !Array.isArray(group.buckets)) return [];
    const buckets = group.buckets.flatMap((input: unknown) => {
      const bucket = asRecord(input);
      if (!bucket) return [];
      return [
        Object.fromEntries(
          Object.entries(bucketFields).flatMap(([field, kind]) => {
            const value = bucket[field];
            return typeof value === kind ? [[field, value]] : [];
          }),
        ),
      ];
    });
    return [{ name: typeof group.name === 'string' ? group.name : undefined, buckets }];
  });
  return { status: 'SUCCESS', command: { name: 'usage', data: { groups } } };
}

/** Keep only the machine quota fields. Native diagnostics and account metadata never cross into the Worker. */
export function projectAgyQuotaOutput(output: string): string {
  const document = readJson(output);
  const frames = document === undefined ? output.split(/\r?\n/).map(readJson) : [document];
  return frames
    .flatMap((input) => {
      const frame = asRecord(input);
      const direct = projectUsage(frame);
      const result = projectUsage(asRecord(frame?.result));
      return direct || result ? [JSON.stringify({ ...direct, ...(result ? { result } : {}) })] : [];
    })
    .join('\n');
}
