import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { canonicalWin32Path, hardenWin32PrivateDirectoryAcl } from '../../../../../../config/win32-fs-security.js';
import { prepareAgyAccountDataView } from './run/agy-account-data-view.js';

const DISPOSE_RM_OPTIONS =
  process.platform === 'win32'
    ? ({ recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const)
    : ({ recursive: true, force: true } as const);

export const AGY_NATIVE_RUNS = '.cat-cafe-native-runs';
/** Per-run identity: a reused slot pathname must never let an older lease retire a newer run's files. */
export const AGY_NATIVE_RUN_ID_FILE = '.cat-cafe-run-id';
const RUN_SLOT = /^[A-Za-z0-9]{6,32}$/;

export class AgyNativeRunSlotUnavailableError extends Error {}

/**
 * AGY renders absolute skill/rule paths below --gemini_dir into systemInstruction,
 * so the run pathname is part of the provider prompt-cache prefix. With
 * `inheritCustomizations: false`, AGY also binds Turn 1's resolved rules/hooks paths
 * to that slot, so isolated sessions require their exact bound slot (`requireExactSlot`)
 * while legacy sessions still fall back to a fresh slot on collision.
 */
function claimRunHome(runs: string, preferredSlot: string | undefined, requireExactSlot = false): string {
  if (requireExactSlot) {
    if (!preferredSlot || !RUN_SLOT.test(preferredSlot)) {
      throw new AgyNativeRunSlotUnavailableError(
        'Native isolated session is missing a valid bound runSlot; start a new session explicitly',
      );
    }
    const home = join(runs, `run-${preferredSlot}`);
    try {
      mkdirSync(home, { mode: 0o700 });
      return home;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new AgyNativeRunSlotUnavailableError(
          `Native isolated session bound runSlot is already occupied (${preferredSlot}); refusing slot rotation`,
        );
      }
      throw error;
    }
  }
  if (preferredSlot && RUN_SLOT.test(preferredSlot)) {
    const home = join(runs, `run-${preferredSlot}`);
    try {
      mkdirSync(home, { mode: 0o700 });
      return home;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  return mkdtempSync(join(runs, 'run-'));
}

async function directory(path: string, hardenWin32 = false): Promise<void> {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      throw new Error(`Native run directory must not redirect: ${path}`);
    }
    return;
  }
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (hardenWin32) {
    await hardenWin32PrivateDirectoryAcl(path);
  }
}

/**
 * --gemini_dir owns configuration; --app_data_dir selects canonical account data.
 * Keep one normalized data pathname and a stable logical app identity across
 * disposable config roots. Launch also fences native database initialization.
 */
export async function createAgyNativeRunProfile(
  profileHome: string,
  credentialHome?: string,
  isolateAppData = false,
  preferredSlot?: string,
  requireExactSlot = false,
): Promise<{
  readonly home: string;
  /** Stable run pathname component to persist with the conversation binding. */
  readonly slot: string;
  readonly runId: string;
  readonly geminiDir: string;
  readonly appDataDir: string;
  dispose(): void;
}> {
  const account = canonicalWin32Path(profileHome);
  const runs = join(account, AGY_NATIVE_RUNS);
  const data = join(account, '.gemini', 'antigravity-cli');
  const projects = join(account, '.gemini', 'config', 'projects');
  await directory(runs, true);
  await directory(data);
  await directory(join(account, '.gemini', 'config'), true);
  await directory(projects);
  const home = claimRunHome(runs, preferredSlot, requireExactSlot);
  const geminiDir = join(home, '.gemini');
  const runId = randomUUID();
  try {
    await hardenWin32PrivateDirectoryAcl(home);
    writeFileSync(join(home, AGY_NATIVE_RUN_ID_FILE), runId, { mode: 0o600, flag: 'wx' });
    await directory(geminiDir, true);
    await directory(join(geminiDir, 'config'), true);
    symlinkSync(projects, join(geminiDir, 'config', 'projects'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    rmSync(home, { recursive: true, force: true });
    throw error;
  }
  return {
    home,
    slot: basename(home).slice('run-'.length),
    runId,
    geminiDir,
    appDataDir: relative(
      geminiDir,
      credentialHome || isolateAppData ? await prepareAgyAccountDataView(account, credentialHome) : data,
    ),
    dispose: () => rmSync(home, DISPOSE_RM_OPTIONS),
  };
}
