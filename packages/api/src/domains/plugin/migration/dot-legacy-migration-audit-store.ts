import { readFile } from 'node:fs/promises';
import type { LegacyDotImageMetadata } from './dot-legacy-source-reader.js';

/** The part of a completed record from the retired dot migration that is still read: its imported media. */
interface DotLegacyMigrationAuditRecord {
  readonly completedAt: number;
  readonly media: readonly { readonly metadata: LegacyDotImageMetadata; readonly hmrId: string }[];
}

interface AuditFile {
  readonly version: 1;
  readonly records: Readonly<Record<string, DotLegacyMigrationAuditRecord>>;
}

/**
 * Read-only view of the audit the retired dot migration (removed 2026-12-06) wrote. Historical
 * gpt-dot messages still reference the images it imported into the Host media ledger.
 */
export class FileDotLegacyMigrationAuditStore {
  constructor(readonly path: string) {}

  async read(): Promise<AuditFile> {
    try {
      const value = JSON.parse(await readFile(this.path, 'utf8')) as unknown;
      if (!plainRecord(value) || value.version !== 1 || !plainRecord(value.records)) {
        throw new Error('dot_migration_audit_corrupt');
      }
      return {
        version: 1,
        records: value.records as unknown as Readonly<Record<string, DotLegacyMigrationAuditRecord>>,
      };
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
        return { version: 1, records: {} };
      }
      throw error;
    }
  }

  async findImage(
    imageId: string,
  ): Promise<{ readonly metadata: LegacyDotImageMetadata; readonly hmrId: string } | undefined> {
    const matches = Object.values((await this.read()).records)
      .sort((left, right) => right.completedAt - left.completedAt)
      .flatMap((audit) => audit.media)
      .filter((media) => media.metadata.id === imageId);
    return matches[0];
  }
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
