import { setTimeout as wait } from 'node:timers/promises';
import type { RedisClient } from '@cat-cafe/shared/utils';
import { MessageKeys } from '../redis-keys/message-keys.js';

const PAGE_SIZE = 256;
const CANDIDATE_LIMIT = 256;
const OWNER_LIMIT = 16;

/**
 * A single bounded owner-index slice. Field probes only skip obvious
 * non-publications. Homepage message works require cat attribution. Receipts
 * have their own admission path. Original message hydration and the Works
 * projector still decide admission.
 */
const READ_CANDIDATES = `
local time, before, limit, owner = ARGV[1], ARGV[2], tonumber(ARGV[3]), ARGV[4]
local rows
if before == '' then
  rows = redis.call('ZREVRANGEBYSCORE', KEYS[1], '(' .. time, '-inf', 'WITHSCORES', 'LIMIT', 0, limit)
else
  local rank = redis.call('ZREVRANK', KEYS[1], before)
  local score = redis.call('ZSCORE', KEYS[1], before)
  if not rank or not score or tonumber(score) ~= tonumber(time) then
    return {0, '', '', 0, 0, {}}
  end
  rows = redis.call('ZREVRANGE', KEYS[1], rank + 1, rank + limit, 'WITHSCORES')
end
if #rows == 0 then return {0, '', '', 1, 1, {}} end
local candidates = {}
for i = 1, #rows, 2 do
  local fields = redis.call('HMGET', KEYS[2] .. rows[i], 'userId', 'contentBlocks', 'extra', 'catId', 'content')
  if fields[1] == owner then
    local blocks, extra = fields[2] or '', fields[3] or ''
    local cat = fields[4] and fields[4] ~= ''
    if string.find(extra, '"systemKind"%s*:%s*"content_modification_receipt"')
      or (cat and (string.find(blocks, '"type"%s*:%s*"file"') or string.find(blocks, '"type"%s*:%s*"image"')
        or string.find(extra, '"kind"%s*:%s*"file"') or string.find(extra, '"kind"%s*:%s*"media_gallery"')
        or string.find(extra, '"kind"%s*:%s*"html_widget"') or string.find(fields[5] or '', '](', 1, true))) then
      candidates[#candidates + 1] = {rows[i], rows[i + 1]}
    end
  end
end
local id, score = rows[#rows - 1], rows[#rows]
local oldest = redis.call('ZRANK', KEYS[1], id)
local older = redis.call('ZCOUNT', KEYS[1], '-inf', '(' .. score)
return {#rows / 2, id, score, oldest == 0 and 1 or 0, oldest == older and 1 or 0, candidates}
`;

type Candidate = [id: string, timestamp: string];
type Slice = [
  scanned: number,
  id: string,
  time: string,
  exhausted: 0 | 1,
  completeGroup: 0 | 1,
  candidates: Candidate[],
];
type Snapshot = { candidates: Map<string, number>; complete?: boolean };

/** Derived in memory. A request can start a warm-up and read a settled snapshot, never await the backfill. */
export class RedisRecentWorkCandidates {
  private readonly owners = new Map<string, Snapshot>();
  private sliceTail = Promise.resolve();

  constructor(private readonly redis: RedisClient) {}

  read(owner: string, ready?: () => void) {
    const current = this.owners.get(owner);
    if (current) {
      this.owners.delete(owner);
      this.owners.set(owner, current);
      if (current.complete !== undefined) return { ids: [...current.candidates.keys()], complete: current.complete };
      return 'pending' as const;
    }

    if (this.owners.size === OWNER_LIMIT) {
      const oldest = [...this.owners].find(([, snapshot]) => snapshot.complete !== undefined);
      if (!oldest) return;
      this.owners.delete(oldest[0]);
    }
    const snapshot: Snapshot = { candidates: new Map() };
    this.owners.set(owner, snapshot);
    void this.warm(owner, snapshot)
      .then(ready)
      .catch(() => {
        if (snapshot.complete === undefined) this.owners.delete(owner);
      });
    return 'pending' as const;
  }

  note(owner: string, id: string, timestamp: number) {
    const snapshot = this.owners.get(owner);
    if (!snapshot) return;
    snapshot.candidates.set(id, timestamp);
    if (snapshot.complete !== undefined) this.trim(snapshot);
  }

  private async warm(owner: string, snapshot: Snapshot) {
    let before = '';
    let time = String(Number.MAX_SAFE_INTEGER);
    let exhausted = false;
    let tied = false;
    do {
      const [scanned, id, timestamp, end, completeGroup, candidates] = await this.readSlice(owner, time, before);
      for (const [candidateId, candidateTime] of candidates)
        snapshot.candidates.set(candidateId, Number(candidateTime));
      exhausted = end === 1;
      tied = completeGroup === 0;
      if (scanned === 0 || id === before) break;
      before = id;
      time = timestamp;
    } while (
      !exhausted &&
      (snapshot.candidates.size < CANDIDATE_LIMIT || (tied && snapshot.candidates.size === CANDIDATE_LIMIT))
    );
    if (!exhausted && tied) {
      for (const [id, timestamp] of snapshot.candidates) if (timestamp === Number(time)) snapshot.candidates.delete(id);
    }
    snapshot.complete = exhausted;
    this.trim(snapshot);
  }

  private readSlice(owner: string, time: string, before: string) {
    // Queue individual slices so owners take turns and interactive Redis commands get a gap between slices.
    const next = this.sliceTail.then(async () => {
      await wait(20, undefined, { ref: false });
      return (await this.redis.eval(
        READ_CANDIDATES,
        2,
        MessageKeys.user(owner),
        MessageKeys.detail(''),
        time,
        before,
        PAGE_SIZE,
        owner,
      )) as Slice;
    });
    this.sliceTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private trim(snapshot: Snapshot) {
    if (snapshot.candidates.size <= CANDIDATE_LIMIT) return;
    const ordered = [...snapshot.candidates].sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]));
    const cutoff = ordered[CANDIDATE_LIMIT][1];
    snapshot.candidates = new Map(ordered.slice(0, CANDIDATE_LIMIT).filter(([, time]) => time !== cutoff));
    if (snapshot.complete !== undefined) snapshot.complete = false;
  }
}
