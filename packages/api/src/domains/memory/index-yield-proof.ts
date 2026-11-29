import { createHash } from 'node:crypto';

export type IndexSourceProof = { key: string; revisionHash: string; sourceHash: string };
export interface IndexBatchProof {
  model: string;
  sources: (IndexSourceProof | undefined)[];
}
export function countCommittedSources(seen: Set<string>, producer: string, read: () => IndexBatchProof) {
  const proof = read();
  let verified = 0,
    duplicates = 0;
  for (const item of proof.sources) {
    if (!item) continue;
    const key = createHash('sha256')
      .update(JSON.stringify([producer, proof.model, item.key, item.revisionHash, item.sourceHash]))
      .digest('base64url');
    if (seen.has(key)) duplicates++;
    else {
      if (seen.size >= 1_000_000) throw new Error('Index proof limit reached');
      seen.add(key);
    }
    verified++;
  }
  return { verified, duplicates };
}
export interface EncoderAdmissionReceipt {
  queued_ms: number;
  admitted_ms: number;
  chars: number;
  instance: string;
}
export function clockReceiptInRequest(
  native: EncoderAdmissionReceipt | undefined,
  start: number,
  end: number,
): native is EncoderAdmissionReceipt {
  return (
    !!native &&
    Number.isFinite(native.queued_ms) &&
    Number.isFinite(native.admitted_ms) &&
    start <= native.queued_ms &&
    native.queued_ms <= native.admitted_ms &&
    native.admitted_ms <= end &&
    Number.isSafeInteger(native.chars) &&
    native.chars >= 0 &&
    typeof native.instance === 'string' &&
    /^[0-9a-f]{32}$/.test(native.instance)
  );
}
