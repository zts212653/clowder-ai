import { setTimeout as wait } from 'node:timers/promises';
import type { RedisClient } from '@cat-cafe/shared/utils';
import { MessageKeys } from '../redis-keys/message-keys.js';

const PAGE_SIZE = 256;
const CANDIDATE_LIMIT = 256;
const HISTORY_CANDIDATE_LIMIT = 512;
const HISTORY_PAGE_LIMIT = 16;
const HISTORY_TOTAL_PAGE_LIMIT = 256;
const OWNER_LIMIT = 16;

/**
 * A single bounded owner-index slice. Field probes only skip obvious
 * non-publications. Homepage message works require cat attribution. Receipts
 * have their own admission path. Original message hydration and the Works
 * projector still decide admission.
 */
const READ_CANDIDATES = String.raw`
local time, before, limit, owner, candidateLimit = ARGV[1], ARGV[2], tonumber(ARGV[3]), ARGV[4], tonumber(ARGV[5])
local scopedThreads
if ARGV[6] and ARGV[6] ~= '' then
  scopedThreads = {}
  for _, threadId in ipairs(cjson.decode(ARGV[6])) do scopedThreads[threadId] = true end
end
local function isDeliverableTarget(target)
  if target:find('#', 1, true) then return false end
  if target:find('^/api/workspace/file/') then
    return not target:find(':%d+$') and not target:find(':%d+[&#]')
  end
  if target:find('?', 1, true) or target:find(':%d+$') then return false end
  if target:find('^[Ff][Ii][Ll][Ee]://') then return true end
  local prefix = target:sub(1, 10):gsub('%%(%x%x)', function(hex) return string.char(tonumber(hex, 16)) end)
  -- Explicit project paths and filenames. Ordinary nested documentation links
  -- must not crowd real publications out of the bounded candidate window.
  if prefix:find('^%.[/\\]') then return true end
  if not target:find('[:/\\]') and (target:find('%.[%w_%-]+$') or target:find('%%')) then return true end
  return prefix:find('^%a:[/\\]') ~= nil or prefix:find('^[/\\][^/\\]') ~= nil
end
local function linkTarget(content, start)
  -- Literal destinations can contain spaces and unbalanced parentheses.
  if content:sub(start, start) == '<' then return content:match('^<([^<>\r\n]+)>', start) end
  -- Match micromark's 32-level limit. Jump between delimiters rather than
  -- scanning every byte in Lua or rescanning an unbounded malformed suffix.
  local pos, depth = start, 0
  while depth <= 32 do
    local stop = content:find('[%s()]', pos)
    if not stop then return end
    local ch = content:sub(stop, stop)
    if ch ~= '(' and ch ~= ')' then return depth == 0 and content:sub(start, stop - 1) end
    if content:sub(stop - 1, stop - 1) ~= '\\' then
      depth = depth + (ch == '(' and 1 or -1)
      if depth < 0 then return content:sub(start, stop - 1) end
    end
    pos = stop + 1
  end
end
local function hasWorkLink(content)
  if not content:find('](', 1, true) then return false end
  if content:find('![', 1, true) then return true end
  for start in content:gmatch('%]%(%s*()') do
    local target = linkTarget(content, start)
    if target and isDeliverableTarget(target:gsub('\\([()])', '%1')) then return true end
  end
  return false
end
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
local last = #rows - 1
for i = 1, #rows, 2 do
  local hash = KEYS[2] .. rows[i]
  local fields
  if not scopedThreads or scopedThreads[redis.call('HGET', hash, 'threadId') or ''] then
    fields = redis.call('HMGET', hash, 'userId', 'contentBlocks', 'extra', 'catId', 'content')
  end
  if fields and fields[1] == owner then
    local blocks, extra = fields[2] or '', fields[3] or ''
    local cat = fields[4] and fields[4] ~= ''
    if string.find(extra, '"systemKind"%s*:%s*"content_modification_receipt"')
      or (cat and (string.find(blocks, '"type"%s*:%s*"file"') or string.find(blocks, '"type"%s*:%s*"image"')
        or string.find(extra, '"kind"%s*:%s*"file"') or string.find(extra, '"kind"%s*:%s*"media_gallery"')
        or string.find(extra, '"kind"%s*:%s*"html_widget"') or hasWorkLink(fields[5] or ''))) then
      candidates[#candidates + 1] = {rows[i], rows[i + 1]}
      if #candidates == candidateLimit then
        last = i
        break
      end
    end
  end
end
local id, score = rows[last], rows[last + 1]
local oldest = redis.call('ZRANK', KEYS[1], id)
local older = redis.call('ZCOUNT', KEYS[1], '-inf', '(' .. score)
return {(last + 1) / 2, id, score, oldest == 0 and 1 or 0, oldest == older and 1 or 0, candidates}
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
type Snapshot = {
  owner: string;
  candidates: Map<string, number>;
  nextTime: string;
  nextBefore: string;
  pages: number;
  generation: number;
  discarded?: boolean;
  complete?: boolean;
  warming?: boolean;
  unsafeTime?: number;
  threadIds?: ReadonlySet<string>;
};

/** RedisMessageStore forwards the completion callback unchanged through the history port. */
export type RecentWorkHistoryReady = (() => void) & {
  generation?: number;
  resume?: { discardSourceIds: readonly string[]; confirmedMissingSourceIds?: readonly string[] };
};

/** Derived in memory. A request can start a warm-up and read a settled snapshot, never await the backfill. */
export class RedisRecentWorkCandidates {
  private readonly owners = new Map<string, Snapshot>();
  private sliceTail = Promise.resolve();
  private generation = 0;

  constructor(private readonly redis: RedisClient) {}

  read(owner: string, ready?: RecentWorkHistoryReady, options?: { threadIds?: readonly string[] }) {
    const threadIds = options?.threadIds ? [...new Set(options.threadIds)].sort() : undefined;
    const cacheKey = threadIds ? `${owner}\u001f${JSON.stringify(threadIds)}` : owner;
    const current = this.owners.get(cacheKey);
    if (current) {
      this.owners.delete(cacheKey);
      this.owners.set(cacheKey, current);
      if (current.warming) return 'pending' as const;
      if (ready?.resume) {
        if (ready.generation !== current.generation) return 'pending' as const;
        return this.resume(cacheKey, owner, current, ready.resume, ready);
      }
      if (ready) ready.generation = current.generation;
      const ids = [...current.candidates].flatMap(([id, time]) => (time === current.unsafeTime ? [] : [id]));
      return { ids, complete: current.complete ?? false };
    }

    if (ready?.resume) return 'pending' as const;
    if (this.owners.size === OWNER_LIMIT) {
      const oldest = [...this.owners].find(([, snapshot]) => !snapshot.warming);
      if (!oldest) return;
      this.owners.delete(oldest[0]);
    }
    const snapshot: Snapshot = {
      owner,
      candidates: new Map(),
      nextTime: String(Number.MAX_SAFE_INTEGER),
      nextBefore: '',
      pages: 0,
      generation: 0,
      ...(threadIds ? { threadIds: new Set(threadIds) } : {}),
    };
    this.owners.set(cacheKey, snapshot);
    return this.start(cacheKey, owner, snapshot, CANDIDATE_LIMIT, ready);
  }

  private resume(
    cacheKey: string,
    owner: string,
    snapshot: Snapshot,
    { discardSourceIds, confirmedMissingSourceIds }: NonNullable<RecentWorkHistoryReady['resume']>,
    ready: RecentWorkHistoryReady,
  ) {
    if (!snapshot.nextBefore || snapshot.pages >= HISTORY_TOTAL_PAGE_LIMIT) return;
    const before = snapshot.candidates.size;
    discardSourceIds.forEach((id) => {
      snapshot.candidates.delete(id);
    });
    if (before >= HISTORY_CANDIDATE_LIMIT) {
      confirmedMissingSourceIds?.forEach((id) => {
        snapshot.candidates.delete(id);
      });
    }
    if (snapshot.candidates.size >= HISTORY_CANDIDATE_LIMIT) return;
    snapshot.discarded ||= snapshot.candidates.size < before;
    return this.start(cacheKey, owner, snapshot, HISTORY_CANDIDATE_LIMIT, ready);
  }

  private start(
    cacheKey: string,
    owner: string,
    snapshot: Snapshot,
    candidateLimit: number,
    ready?: RecentWorkHistoryReady,
  ) {
    snapshot.warming = true;
    void this.warm(owner, snapshot, candidateLimit)
      .then(() => {
        snapshot.generation = ++this.generation;
        snapshot.warming = false;
        ready?.();
      })
      .catch(() => {
        if (snapshot.warming) this.owners.delete(cacheKey);
      });
    return 'pending' as const;
  }

  note(owner: string, id: string, timestamp: number, threadId?: string) {
    for (const snapshot of this.owners.values()) {
      if (snapshot.owner !== owner || (snapshot.threadIds ? !threadId || !snapshot.threadIds.has(threadId) : false))
        continue;
      snapshot.candidates.set(id, timestamp);
      snapshot.generation = ++this.generation;
      if (!snapshot.warming) this.trim(snapshot, HISTORY_CANDIDATE_LIMIT);
    }
  }

  private async warm(owner: string, snapshot: Snapshot, candidateLimit: number) {
    let { nextBefore: before, nextTime: time } = snapshot;
    const endPage = Math.min(snapshot.pages + HISTORY_PAGE_LIMIT, HISTORY_TOTAL_PAGE_LIMIT);
    let exhausted = false;
    let tied = false;
    do {
      const remaining = Math.max(1, candidateLimit - snapshot.candidates.size);
      const [scanned, id, timestamp, end, completeGroup, candidates] = await this.readSlice(
        owner,
        time,
        before,
        remaining,
        snapshot.threadIds,
      );
      snapshot.pages += 1;
      candidates.forEach(([candidateId, candidateTime]) => {
        snapshot.candidates.set(candidateId, Number(candidateTime));
      });
      exhausted = end === 1;
      tied = completeGroup === 0;
      if (scanned === 0 || id === before) {
        before = '';
        break;
      }
      before = id;
      time = timestamp;
    } while (!exhausted && snapshot.pages < endPage && snapshot.candidates.size < candidateLimit);
    // A later slice may complete the tie, but a partial group cannot be rendered.
    snapshot.unsafeTime = !exhausted && tied ? Number(time) : undefined;
    snapshot.nextBefore = exhausted ? '' : before;
    snapshot.nextTime = time;
    snapshot.complete = exhausted && !snapshot.discarded;
    this.trim(snapshot, candidateLimit);
  }

  private readSlice(
    owner: string,
    time: string,
    before: string,
    candidateLimit: number,
    threadIds?: ReadonlySet<string>,
  ) {
    // Queue individual slices so owners take turns and interactive Redis commands get a gap between slices.
    const next = this.sliceTail.then(async () => {
      await wait(4, undefined, { ref: false });
      return (await this.redis.eval(
        READ_CANDIDATES,
        2,
        MessageKeys.user(owner),
        MessageKeys.detail(''),
        time,
        before,
        PAGE_SIZE,
        owner,
        candidateLimit,
        threadIds ? JSON.stringify([...threadIds]) : '',
      )) as Slice;
    });
    this.sliceTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private trim(snapshot: Snapshot, candidateLimit: number) {
    if (snapshot.candidates.size <= candidateLimit) return;
    const ordered = [...snapshot.candidates].sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]));
    const cutoff = ordered[candidateLimit][1];
    snapshot.candidates = new Map(ordered.slice(0, candidateLimit).filter(([, time]) => time !== cutoff));
    snapshot.nextBefore = '';
    snapshot.discarded = true;
    if (snapshot.complete !== undefined) snapshot.complete = false;
  }
}
