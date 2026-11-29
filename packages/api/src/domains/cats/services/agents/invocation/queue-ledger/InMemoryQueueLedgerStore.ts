import { commitInMemoryQueueLedgerEntry } from './InMemoryQueueLedgerCommit.js';
import { InMemoryQueueLedgerMessageIndex } from './InMemoryQueueLedgerMessageIndex.js';
import { InMemoryQueueLedgerPrivateAdmissions } from './InMemoryQueueLedgerPrivateAdmissions.js';
import {
  assertQueueLedgerEntry,
  cloneQueueLedgerEntry,
  type QueueLedgerClaimResult,
  type QueueLedgerCommitMode,
  type QueueLedgerEnqueueResult,
  type QueueLedgerEntry,
  type QueueLedgerStore,
  type QueueLedgerTargetExpansionResult,
  type QueueLedgerTargetReconcileResult,
  type QueueLedgerTransitionResult,
  queueLedgerAdmissionsMatch,
} from './QueueLedger.js';

export class InMemoryQueueLedgerStore implements QueueLedgerStore {
  private readonly rows = new Map<string, QueueLedgerEntry[]>();
  private readonly messageIndex = new InMemoryQueueLedgerMessageIndex();

  private readonly privateAdmissions = new InMemoryQueueLedgerPrivateAdmissions();

  async readPrivateAdmissionFingerprint(threadId: string, entryId: string): Promise<string | null> {
    return this.privateAdmissions.read(threadId, entryId);
  }

  replayPrivateAdmissionNow(entry: QueueLedgerEntry): QueueLedgerEnqueueResult | null {
    const verdict = this.privateAdmissions.verdict(entry.threadId, entry);
    if (verdict === 'unseen') return null;
    if (verdict === 'conflict') return { outcome: 'conflict', entries: [] };
    const current = this.getNow(entry.threadId, entry.id);
    return { outcome: 'replayed', entries: current ? [current] : [] };
  }

  async replayPrivateAdmission(entry: QueueLedgerEntry): Promise<QueueLedgerEnqueueResult | null> {
    return this.replayPrivateAdmissionNow(entry);
  }

  enqueueNow(entries: readonly QueueLedgerEntry[], maxQueuedUserEntries?: number): QueueLedgerEnqueueResult {
    if (entries.some((entry) => entry.threadId !== entries[0]?.threadId))
      throw new Error('queue ledger enqueue must be one thread');
    return this.enqueueAcrossThreadsNow(entries, maxQueuedUserEntries);
  }

  /** Preflight every thread before the first synchronous write of a failed-result transaction. */
  enqueueAcrossThreadsNow(
    entries: readonly QueueLedgerEntry[],
    maxQueuedUserEntries?: number,
  ): QueueLedgerEnqueueResult {
    if (entries.length === 0) throw new Error('queue ledger enqueue requires at least one row');
    const groups = new Map<string, QueueLedgerEntry[]>();
    for (const entry of entries) {
      const group = groups.get(entry.threadId) ?? [];
      group.push(entry);
      groups.set(entry.threadId, group);
    }
    const plans = [...groups.values()].map((group) => this.prepareEnqueueNow(group, maxQueuedUserEntries));
    const refused = plans.find((plan) => plan.outcome === 'conflict' || plan.outcome === 'full');
    if (refused) return refused;
    for (const plan of plans) {
      if (plan.outcome !== 'enqueued') continue;
      const threadId = plan.entries[0]!.threadId;
      const inserted = plan.entries.map(cloneQueueLedgerEntry);
      this.rows.set(threadId, [...(this.rows.get(threadId) ?? []), ...inserted]);
      this.messageIndex.index(threadId, inserted);
      this.privateAdmissions.remember(threadId, inserted);
    }
    return {
      outcome: plans.some((plan) => plan.outcome === 'enqueued') ? 'enqueued' : 'replayed',
      entries: plans.flatMap((plan) => plan.entries),
    };
  }

  private prepareEnqueueNow(
    entries: readonly QueueLedgerEntry[],
    maxQueuedUserEntries?: number,
  ): QueueLedgerEnqueueResult {
    if (entries.length === 0) throw new Error('queue ledger enqueue requires at least one row');
    for (const entry of entries) assertQueueLedgerEntry(entry);
    const threadId = entries[0]?.threadId;
    if (entries.some((entry) => entry.threadId !== threadId))
      throw new Error('queue ledger enqueue must be one thread');
    if (new Set(entries.map((entry) => entry.id)).size !== entries.length) {
      throw new Error('queue ledger enqueue ids must be unique');
    }
    const current = this.rows.get(threadId) ?? [];
    const existing = entries.map((entry) => current.find((candidate) => candidate.id === entry.id));
    const existingEntries = existing.filter((entry): entry is QueueLedgerEntry => entry !== undefined);
    if (existingEntries.length === entries.length) {
      return existingEntries.every((entry, index) => {
        const input = entries[index];
        if (!input) return false;
        const verdict = this.privateAdmissions.verdict(threadId, input);
        // Pending targets shrink as members start or stop; the original
        // immutable receipt still owns private-input admission identity.
        return verdict === 'unseen' ? queueLedgerAdmissionsMatch(entry, input) : verdict === 'replay';
      })
        ? { outcome: 'replayed', entries: existingEntries.map(cloneQueueLedgerEntry) }
        : { outcome: 'conflict', entries: [] };
    }
    // Settled means "this identity already won admission": a live row, or a retired private row
    // whose receipt outlived it. A replay of either must never become a second execution — but a
    // different envelope reusing a settled key is a conflict, never a silent admission.
    const verdicts = entries.map((entry, index) => {
      const receipt = this.privateAdmissions.verdict(threadId, entry);
      if (receipt !== 'unseen') return receipt;
      const live = existing[index];
      return live ? (queueLedgerAdmissionsMatch(live, entry) ? 'replay' : 'conflict') : 'unseen';
    });
    if (verdicts.includes('conflict')) return { outcome: 'conflict', entries: [] };
    const settled = verdicts.map((verdict) => verdict !== 'unseen');
    if (settled.every(Boolean)) {
      return { outcome: 'replayed', entries: existingEntries.map(cloneQueueLedgerEntry) };
    }
    if (settled.some(Boolean)) return { outcome: 'conflict', entries: [] };
    if (existing.some(Boolean)) return { outcome: 'conflict', entries: [] };
    if (maxQueuedUserEntries !== undefined) {
      const queuedUserSources = new Set(
        current
          .filter((entry) => entry.from.kind === 'user' && entry.status === 'queued')
          .map((entry) => entry.payload.sourceRecordId),
      );
      const incomingUserSources = new Set(
        entries.filter((entry) => entry.from.kind === 'user').map((entry) => entry.payload.sourceRecordId),
      );
      if (new Set([...queuedUserSources, ...incomingUserSources]).size > maxQueuedUserEntries) {
        return { outcome: 'full', entries: [] };
      }
    }
    return { outcome: 'enqueued', entries: entries.map(cloneQueueLedgerEntry) };
  }

  async enqueue(
    entries: readonly QueueLedgerEntry[],
    maxQueuedUserEntries?: number,
  ): Promise<QueueLedgerEnqueueResult> {
    return this.enqueueNow(entries, maxQueuedUserEntries);
  }

  async expandTargets(
    threadId: string,
    entryId: string,
    bindTargetCatId: string,
    expectedQueuedEntryIds: readonly string[],
    siblingEntries: readonly QueueLedgerEntry[],
  ): Promise<QueueLedgerTargetExpansionResult> {
    if (!bindTargetCatId) throw new Error('queue target expansion requires a target');
    for (const entry of siblingEntries) assertQueueLedgerEntry(entry);
    const current = this.rows.get(threadId);
    if (!current) return { outcome: 'not_found', entries: [] };
    const anchor = current.find((entry) => entry.id === entryId);
    if (!anchor) return { outcome: 'not_found', entries: [] };
    if (anchor.status !== 'queued') {
      return { outcome: 'state_changed', entries: [] };
    }
    if (
      expectedQueuedEntryIds.some((expectedId) => expectedId !== entryId) ||
      siblingEntries.some(
        (entry) =>
          entry.id !== entryId ||
          entry.threadId !== threadId ||
          entry.payload.sourceRecordId !== anchor.payload.sourceRecordId ||
          entry.status !== 'queued',
      )
    ) {
      throw new Error('invalid queue target expansion rows');
    }
    const requestedTargets = [bindTargetCatId, ...siblingEntries.flatMap((entry) => entry.targets)];
    const nextTargets = [...new Set([...anchor.targets, ...requestedTargets])];
    if (nextTargets.length === anchor.targets.length) {
      return { outcome: 'replayed', entries: [cloneQueueLedgerEntry(anchor)] };
    }
    anchor.targets = nextTargets;
    return {
      outcome: 'expanded',
      entries: [cloneQueueLedgerEntry(anchor)],
    };
  }

  async reconcileTargets(
    threadId: string,
    entryId: string,
    addTargetIds: readonly string[],
    removeTargetIds: readonly string[],
    authorIntentByTarget: Readonly<NonNullable<QueueLedgerEntry['delivery']['authorIntentByTarget']>> = {},
  ): Promise<QueueLedgerTargetReconcileResult> {
    const additions = [...new Set(addTargetIds)];
    const removals = new Set(removeTargetIds);
    if (
      additions.some((targetId) => !targetId || removals.has(targetId)) ||
      removals.has('') ||
      additions.length !== addTargetIds.length ||
      removals.size !== removeTargetIds.length
    ) {
      throw new Error('invalid Queue target reconciliation');
    }
    const current = this.rows.get(threadId);
    const index = current?.findIndex((entry) => entry.id === entryId) ?? -1;
    if (!current || index < 0) return { outcome: 'not_found' };
    const row = current[index]!;
    // Native consumption may retire a held recipient while a sibling owns the
    // claim. It cannot add work, change that claim, or retire its recipients.
    if (
      row.status !== 'queued' &&
      !(
        row.status === 'claimed' &&
        additions.length === 0 &&
        Object.keys(authorIntentByTarget).length === 0 &&
        row.claimedTargetIds?.length &&
        row.claimedTargetIds.every((target) => !removals.has(target))
      )
    )
      return { outcome: 'state_changed' };

    const nextTargets = row.targets.filter((targetId) => !removals.has(targetId));
    const present = new Set(nextTargets);
    for (const targetId of additions) {
      if (!present.has(targetId)) {
        nextTargets.push(targetId);
        present.add(targetId);
      }
    }
    const nextIntent = Object.fromEntries(
      nextTargets.flatMap((targetId) => {
        const intent = authorIntentByTarget?.[targetId] ?? row.delivery.authorIntentByTarget?.[targetId];
        return intent ? [[targetId, structuredClone(intent)] as const] : [];
      }),
    );
    const unchanged =
      nextTargets.length === row.targets.length &&
      nextTargets.every((targetId, index) => row.targets[index] === targetId) &&
      JSON.stringify(nextIntent) === JSON.stringify(row.delivery.authorIntentByTarget ?? {});
    if (unchanged) return { outcome: 'replayed', entry: cloneQueueLedgerEntry(row) };

    if (nextTargets.length === 0) {
      current.splice(index, 1);
      this.messageIndex.unindex(threadId, [row]);
      if (current.length === 0) this.rows.delete(threadId);
      return { outcome: 'updated', entry: null };
    }
    row.targets = nextTargets;
    for (const key of ['appendPendingByTarget', 'appendRecoveryByTarget'] as const) {
      const map = row.delivery[key];
      if (map) for (const target of Object.keys(map)) if (!nextTargets.includes(target)) delete map[target];
    }
    if (row.delivery.routingHeldTargetIds) {
      row.delivery.routingHeldTargetIds = row.delivery.routingHeldTargetIds.filter((target) =>
        nextTargets.includes(target),
      );
    }
    row.delivery.authorIntentByTarget = nextIntent;
    assertQueueLedgerEntry(row);
    return { outcome: 'updated', entry: cloneQueueLedgerEntry(row) };
  }

  /** Roll back only rows created by the same synchronous memory admission. */
  removeEnqueuedNow(entries: readonly QueueLedgerEntry[]): void {
    if (entries.length === 0) return;
    const threadId = entries[0]?.threadId;
    const current = threadId ? this.rows.get(threadId) : undefined;
    if (!current) return;
    const ids = new Set(entries.map((entry) => entry.id));
    const remaining = current.filter((entry) => !ids.has(entry.id));
    const removed = current.filter((entry) => ids.has(entry.id));
    if (remaining.length === 0) this.rows.delete(threadId);
    else this.rows.set(threadId, remaining);
    this.messageIndex.unindex(threadId, removed);
    // Rolling back an admission must also retract its receipt. A receipt left behind would keep
    // refusing the identity forever, turning a compensated write into a permanent tombstone that
    // silently swallows every later retry of the same producer key.
    this.privateAdmissions.forget(threadId, removed);
  }

  async list(threadId: string): Promise<QueueLedgerEntry[]> {
    return (this.rows.get(threadId) ?? []).map(cloneQueueLedgerEntry);
  }

  async listAll(threadId: string): Promise<QueueLedgerEntry[]> {
    return this.list(threadId);
  }

  async getByMessageIds(threadId: string, messageIds: readonly string[]): Promise<Map<string, QueueLedgerEntry[]>> {
    const grouped = new Map<string, QueueLedgerEntry[]>();
    if (!this.messageIndex.has(threadId)) return grouped;
    for (const messageId of new Set(messageIds)) {
      const entryIds = this.messageIndex.entryIds(threadId, messageId);
      if (!entryIds) continue;
      const entries: QueueLedgerEntry[] = [];
      for (const entryId of entryIds) {
        const entry = this.getNow(threadId, entryId);
        if (!entry) throw new Error(`queue message index references missing row: ${entryId}`);
        if (entry.payload.messageId !== messageId) {
          throw new Error(`queue message index identity mismatch: ${messageId}:${entryId}`);
        }
        entries.push(entry);
      }
      grouped.set(messageId, entries);
    }
    return grouped;
  }

  async listThreadIds(): Promise<string[]> {
    return [...this.rows.keys()].sort();
  }

  async get(threadId: string, entryId: string): Promise<QueueLedgerEntry | null> {
    return this.getNow(threadId, entryId);
  }

  getNow(threadId: string, entryId: string): QueueLedgerEntry | null {
    const entry = this.rows.get(threadId)?.find((candidate) => candidate.id === entryId);
    return entry ? cloneQueueLedgerEntry(entry) : null;
  }

  /** Used only inside the synchronous Message/Queue Append recovery transaction. */
  replaceAppendRecoveryNow(expected: QueueLedgerEntry | null, entry: QueueLedgerEntry | null): void {
    const identity = entry ?? expected;
    if (!identity) return;
    if (entry) assertQueueLedgerEntry(entry);
    const current = this.getNow(identity.threadId, identity.id);
    if (JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('Append recovery Queue changed');
    const rows = this.rows.get(identity.threadId) ?? [];
    const index = rows.findIndex((row) => row.id === identity.id);
    if (entry) {
      if (index < 0) rows.push(cloneQueueLedgerEntry(entry));
      else rows[index] = cloneQueueLedgerEntry(entry);
      this.rows.set(entry.threadId, rows);
      this.messageIndex.index(entry.threadId, [entry]);
    } else {
      if (index >= 0) rows.splice(index, 1);
      this.messageIndex.unindex(identity.threadId, [identity]);
      if (!rows.length) this.rows.delete(identity.threadId);
    }
  }

  async claim(
    threadId: string,
    entryId: string,
    claimId: string,
    claimedAt: number,
    bindTargetCatId?: string,
    steerRequestedAt?: number,
  ): Promise<QueueLedgerClaimResult> {
    return this.claimPrefix(threadId, [entryId], claimId, claimedAt, bindTargetCatId, steerRequestedAt);
  }

  /** Synchronous half of Message/Queue coverage; validate the whole set before writing. */
  commitWakeCoverageNow(
    threadId: string,
    ids: readonly string[],
    expected: readonly (QueueLedgerEntry | null)[],
    next: readonly (QueueLedgerEntry | null)[],
  ): void {
    for (let index = 0; index < ids.length; index++) {
      if (JSON.stringify(this.getNow(threadId, ids[index]!)) !== JSON.stringify(expected[index]))
        throw new Error('Wake coverage Queue changed');
      if (next[index]) assertQueueLedgerEntry(next[index]!);
    }
    const replacements = new Map(ids.map((id, index) => [id, next[index]]));
    const rows = this.rows.get(threadId) ?? [];
    this.rows.set(
      threadId,
      rows.flatMap((row) => {
        if (!replacements.has(row.id)) return [row];
        const replacement = replacements.get(row.id);
        if (replacement) return [cloneQueueLedgerEntry(replacement)];
        this.messageIndex.unindex(threadId, [row]);
        return [];
      }),
    );
  }

  async claimPrefix(
    threadId: string,
    entryIds: readonly string[],
    claimId: string,
    claimedAt: number,
    bindTargetCatId?: string,
    steerRequestedAt?: number,
  ): Promise<QueueLedgerClaimResult> {
    if (entryIds.length === 0 || !claimId || !Number.isFinite(claimedAt)) throw new Error('invalid queue claim');
    const current = this.rows.get(threadId);
    if (!current) return { outcome: 'not_found' };
    const selected = entryIds.map((id) => current.find((entry) => entry.id === id));
    const selectedEntries = selected.filter((entry): entry is QueueLedgerEntry => entry !== undefined);
    if (selectedEntries.length !== selected.length) return { outcome: 'not_found' };
    if (selectedEntries.some((entry) => entry.status !== 'queued')) return { outcome: 'state_changed' };
    if (
      bindTargetCatId &&
      selectedEntries.some((entry) => entry.targets.length > 0 && !entry.targets.includes(bindTargetCatId))
    ) {
      return { outcome: 'state_changed' };
    }
    for (const entry of selectedEntries) {
      entry.status = 'claimed';
      entry.claimId = claimId;
      entry.claimedAt = claimedAt;
      const wasTargetless = entry.targets.length === 0;
      if (bindTargetCatId && wasTargetless) entry.targets = [bindTargetCatId];
      entry.claimedTargetIds = bindTargetCatId ? [bindTargetCatId] : [...entry.targets];
      if (bindTargetCatId && wasTargetless) entry.claimedFromTargetless = true;
      if (steerRequestedAt !== undefined) entry.delivery.steerRequestedAt = steerRequestedAt;
    }
    return { outcome: 'claimed', claimId, entries: selectedEntries.map(cloneQueueLedgerEntry) };
  }

  async commit(
    threadId: string,
    entryId: string,
    claimId: string,
    mode: QueueLedgerCommitMode,
    at: number,
    replacement?: QueueLedgerEntry,
    retiredTargetIds?: readonly string[],
  ): Promise<QueueLedgerTransitionResult> {
    return commitInMemoryQueueLedgerEntry({
      rows: this.rows,
      unindexEntries: (currentThreadId, entries) => this.messageIndex.unindex(currentThreadId, entries),
      threadId,
      entryId,
      claimId,
      mode,
      at,
      ...(replacement ? { replacement } : {}),
      ...(retiredTargetIds ? { retiredTargetIds } : {}),
    });
  }

  async restore(
    threadId: string,
    entryId: string,
    claimId: string,
    restoreUnassignedTarget = false,
  ): Promise<QueueLedgerTransitionResult> {
    const entry = this.rows.get(threadId)?.find((candidate) => candidate.id === entryId);
    if (!entry) return { outcome: 'not_found' };
    if (entry.status !== 'claimed' || entry.claimId !== claimId) return { outcome: 'state_changed' };
    entry.status = 'queued';
    delete entry.claimId;
    delete entry.claimedAt;
    delete entry.delivery.steerRequestedAt;
    if (restoreUnassignedTarget || entry.claimedFromTargetless) entry.targets = [];
    delete entry.claimedTargetIds;
    delete entry.claimedFromTargetless;
    return { outcome: 'updated', entry: cloneQueueLedgerEntry(entry) };
  }
}
