import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type { IndexProducer } from './index-yield-admission.js';
import type { IndexYieldControl } from './index-yield-control.js';
import {
  clockReceiptInRequest,
  countCommittedSources,
  type EncoderAdmissionReceipt,
  type IndexBatchProof,
} from './index-yield-proof.js';

const producer = new AsyncLocalStorage<IndexProducer>();
const batch = new AsyncLocalStorage<{ id: string; producer: IndexProducer; trialId: string | null }>();
type Member = { id: string; seen: boolean; trialId: string };
const member = new AsyncLocalStorage<Member>();
let control: IndexYieldControl | undefined;
/** Only the host that owns the index writers installs its control. SDKs and read workers have no writer. */
export function installIndexYieldControl(value: IndexYieldControl) {
  if (control) throw new Error('Index yield control already installed');
  control = value;
  return () => {
    if (control === value) {
      control = undefined;
      value.close();
    }
  };
}
export function withIndexProducer<T>(origin: IndexProducer, work: () => T): T {
  return producer.run(origin, work);
}
export function withMemberSearch<T>(isMember: boolean, work: (trialId: string | null) => T): T {
  const trialId = isMember ? control?.get().trialId : null;
  return trialId ? member.run({ id: randomUUID(), seen: false, trialId }, work, trialId) : member.exit(work, null);
}
export function logMemberSearchOutcome(trialId: string | null, write: () => void) {
  try {
    write();
  } catch {
    if (trialId) control?.failure('member-outcome-audit-unavailable', trialId);
  }
}
/** A reused child process emits messages from its own async context. Capture the invoking member once per job. */
export function bindIndexYieldMember() {
  const source = member.getStore();
  return <T>(work: () => T): T => (source ? member.run(source, work) : member.exit(work));
}
export async function observeIndexCommit(
  proposed: number,
  work: () => Promise<number | undefined>,
  proofs?: () => IndexBatchProof,
) {
  const source = producer.getStore(),
    ctl = control;
  if (!ctl || !source) return work();
  const id = randomUUID(),
    before = ctl.get(),
    start = performance.now();
  const observed = ctl.proofsFor(before.trialId);
  if (observed) ctl.sample({ event: 'batch-intent', id, producer: source, proposed, ...before });
  try {
    const count = await batch.run({ id, producer: source, trialId: before.trialId }, work);
    if (observed) {
      recordIndexCommit(ctl, before, observed.sources, source, id, proposed, count, start, proofs);
    }
    return count;
  } catch (error) {
    if (observed) {
      ctl.sample({ event: 'batch-error', id, producer: source, proposed, ...before, endRevision: ctl.get().revision });
      withdrawIfOn(ctl, before, 'index-error');
    }
    throw error;
  }
}

type Snapshot = ReturnType<IndexYieldControl['get']>;
function withdrawIfOn(ctl: IndexYieldControl, state: Snapshot, reason: string) {
  if (state.enabled || ctl.get().enabled) ctl.failure(reason, state.trialId);
}
function recordIndexCommit(
  ctl: IndexYieldControl,
  before: Snapshot,
  seen: Set<string>,
  source: IndexProducer,
  id: string,
  proposed: number,
  count: number | undefined,
  start: number,
  proofs?: () => IndexBatchProof,
) {
  const after = ctl.get();
  let duplicates = 0,
    verified = 0;
  if (count === proposed && proofs) {
    try {
      ({ verified, duplicates } = countCommittedSources(seen, source, proofs));
    } catch {
      ctl.failure('index-proof-unavailable', before.trialId);
    }
  }
  ctl.sample({
    event: 'batch-commit',
    id,
    producer: source,
    proposed,
    committed: count ?? null,
    verified,
    duplicates,
    elapsedMs: performance.now() - start,
    ...before,
    endRevision: after.revision,
  });
  if ((count !== proposed || verified !== count || duplicates) && (before.enabled || after.enabled))
    ctl.failure('index-commit-proof-mismatch', before.trialId);
}

export async function dispatchIndexEmbedding<T>(
  endpoint: string,
  signal: AbortSignal,
  work: (includeTiming: boolean) => Promise<T>,
  receipt: (result: T) => EncoderAdmissionReceipt | undefined,
): Promise<T> {
  const ctl = control,
    bg = batch.getStore(),
    query = bg ? undefined : member.getStore();
  const id = bg?.id ?? query?.id;
  if (!ctl || !id) return work(false);
  const intentMs = Number(process.hrtime.bigint()) / 1_000_000;
  const state = ctl.get(),
    queuedSources = ctl.producers(endpoint);
  const measured = state.trialId !== null && (bg ?? query)?.trialId === state.trialId;
  const first = !!query && !query.seen;
  if (query) query.seen = true;
  const metadata = {
    id,
    kind: bg ? 'background' : 'member',
    producer: bg?.producer,
    first,
    queuedSources,
    endpoint: createHash('sha256').update(endpoint).digest('hex').slice(0, 16),
    ...state,
  };
  if (measured) ctl.sample({ event: 'encoder-intent', ...metadata });
  try {
    const send = () => work(measured);
    const result = bg ? await ctl.submit(endpoint, bg.producer, signal, send) : await send();
    if (measured) {
      recordNativeAdmission(ctl, state, endpoint, metadata, intentMs, receipt(result));
    }
    return result;
  } catch (error) {
    if (measured) {
      ctl.sample({ event: 'encoder-error', ...metadata, endRevision: ctl.get().revision });
      withdrawIfOn(ctl, state, 'encoder-error');
    }
    throw error;
  }
}

function recordNativeAdmission(
  ctl: IndexYieldControl,
  state: Snapshot,
  endpoint: string,
  metadata: Record<string, unknown>,
  intentMs: number,
  native: EncoderAdmissionReceipt | undefined,
) {
  const receivedMs = Number(process.hrtime.bigint()) / 1_000_000;
  const valid = clockReceiptInRequest(native, intentMs, receivedMs);
  ctl.sample({
    event: 'encoder-result',
    ...metadata,
    endRevision: ctl.get().revision,
    native: valid
      ? {
          queued_ms: native.queued_ms,
          admitted_ms: native.admitted_ms,
          chars: native.chars,
          instance: native.instance,
        }
      : null,
    queueMs: valid ? native.admitted_ms - intentMs : null,
  });
  const epochs = ctl.proofsFor(state.trialId)?.encoders;
  if (valid && epochs) {
    const previous = epochs.get(endpoint);
    if (previous && previous !== native.instance) ctl.failure('encoder-instance-changed', state.trialId);
    else epochs.set(endpoint, native.instance);
  }
  if (!valid) withdrawIfOn(ctl, state, 'missing-native-admission-receipt');
}

export async function observeMemberHttp<T>(
  requestId: string | undefined,
  work: () => Promise<T>,
  outcome: (value: T) => { failed: boolean; effectiveMode?: string | null },
) {
  const query = member.getStore(),
    ctl = control;
  if (!query || !ctl) return work();
  const state = ctl.get();
  if (!state.trialId || query.trialId !== state.trialId) return work();
  const id = query.id,
    start = performance.now();
  let failed = true;
  let effectiveMode: string | null | undefined;
  try {
    const response = await work();
    ({ failed, effectiveMode } = outcome(response));
    return response;
  } finally {
    const after = ctl.get();
    ctl.sample({
      event: 'member-http',
      id,
      requestId,
      encoded: query.seen,
      failed,
      effectiveMode,
      elapsedMs: performance.now() - start,
      ...state,
      endRevision: after.revision,
    });
    if (failed) withdrawIfOn(ctl, state, 'member-search-failed');
  }
}
