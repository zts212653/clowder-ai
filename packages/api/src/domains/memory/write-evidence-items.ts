import { writeEvidenceItems as writeIndexRows } from '@clowder-ai/plugin-memory-contract/index-writes';
import type Database from 'better-sqlite3';
import { pathToAuthority } from './f163-types.js';
import type { EvidenceItem } from './interfaces.js';

export function writeEvidenceItems(db: Database.Database, items: EvidenceItem[]): void {
  writeIndexRows(
    db,
    items.map((item) => ({ ...item, authority: item.authority ?? pathToAuthority(item.sourcePath ?? '') })),
  );
}
