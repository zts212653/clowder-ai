export class InvalidThemePackageError extends Error {
  readonly statusCode = 422;

  constructor(message: string) {
    super(message);
    this.name = 'InvalidThemePackageError';
  }
}

export function ownFragmentNames(pdl: Record<string, unknown>): Set<string> {
  const frags = pdl.frags;
  if (!frags || typeof frags !== 'object' || Array.isArray(frags)) return new Set();
  return new Set(Object.keys(frags));
}

function collectFragmentRefs(value: unknown, out = new Set<string>()): Set<string> {
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) collectFragmentRefs(item, out);
    return out;
  }
  const record = value as Record<string, unknown>;
  if ('$frag' in record && record.$frag) {
    out.add(String(record.$frag));
    return out;
  }
  for (const child of Object.values(record)) collectFragmentRefs(child, out);
  return out;
}

export function findUnresolvedFragmentRefs(pdl: Record<string, unknown>, baseFrags?: Set<string>): string[] {
  const refs = collectFragmentRefs(pdl);
  if (!refs.size) return [];
  const own = ownFragmentNames(pdl);
  return [...refs].filter((name) => !own.has(name) && !baseFrags?.has(name));
}

export function assertKnownFragments(id: string, pdl: Record<string, unknown>, baseFrags?: Set<string>): void {
  const missing = findUnresolvedFragmentRefs(pdl, baseFrags);
  if (!missing.length) return;
  throw new InvalidThemePackageError(`Unknown PDL fragment "${missing.join('", "')}" in theme package "${id}"`);
}
