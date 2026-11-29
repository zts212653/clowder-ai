import { notifyMemoryChanged } from './memory-changed';

export const MATTER_MEMORY_CHANGED = 'cat-cafe:matter-memory-changed';
export const MATTER_MEMORY_CHANGED_STORAGE_KEY = 'cat-cafe:matter-memory-change-signal';

export type MatterMemoryChangedDetail = { scope: 'all' } | { scope?: 'matter'; matterId: string };

export function isValidMatterMemoryChangedDetail(value: unknown): value is MatterMemoryChangedDetail {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (record.scope === 'all') return true;
  return typeof record.matterId === 'string' && record.matterId.length > 0;
}

export function dispatchMatterMemoryChanged(detail: MatterMemoryChangedDetail): void {
  window.dispatchEvent(new CustomEvent<MatterMemoryChangedDetail>(MATTER_MEMORY_CHANGED, { detail }));
}

function writeMatterMemoryStorageSignal(detail: MatterMemoryChangedDetail): void {
  try {
    localStorage.setItem(MATTER_MEMORY_CHANGED_STORAGE_KEY, JSON.stringify({ ...detail, nonce: crypto.randomUUID() }));
  } catch {
    /* Same-tab refresh still works when browser storage is unavailable. */
  }
}

export function notifyMatterMemoryChanged(matterId: string): void {
  if (!matterId) return;
  const detail: MatterMemoryChangedDetail = { scope: 'matter', matterId };
  dispatchMatterMemoryChanged(detail);
  writeMatterMemoryStorageSignal(detail);
  notifyMemoryChanged();
}

export function notifyAllMattersChanged(): void {
  dispatchMatterMemoryChanged({ scope: 'all' });
}

function parseMatterMemoryStorageEvent(event: StorageEvent): MatterMemoryChangedDetail | null {
  if (event.key !== MATTER_MEMORY_CHANGED_STORAGE_KEY || !event.newValue) return null;
  try {
    const parsed: unknown = JSON.parse(event.newValue);
    return isValidMatterMemoryChangedDetail(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function shouldRefreshMatterWriteReceipt(event: Event, matterId: string): boolean {
  if (!(event instanceof CustomEvent)) return false;
  if (!isValidMatterMemoryChangedDetail(event.detail)) return false;
  return event.detail.scope === 'all' || event.detail.matterId === matterId;
}

export function shouldRefreshMatterWriteReceiptFromStorage(event: StorageEvent, matterId: string): boolean {
  const detail = parseMatterMemoryStorageEvent(event);
  if (!detail) return false;
  return detail.scope === 'all' || detail.matterId === matterId;
}

export function shouldRefreshMatterCatalog(event: Event): boolean {
  return event instanceof CustomEvent && isValidMatterMemoryChangedDetail(event.detail);
}

export function shouldRefreshMatterCatalogFromStorage(event: StorageEvent): boolean {
  return parseMatterMemoryStorageEvent(event) !== null;
}
