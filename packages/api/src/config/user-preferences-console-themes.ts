import { readUserPreferencesStrict, updateUserPreferences } from './user-preferences-store.js';

/** The console's custom themes of one owner (theme documents and the active one), or null before the first save. */
export function readConsoleThemes(projectRoot: string, ownerUserId: string): unknown {
  return readUserPreferencesStrict(projectRoot).consoleThemes?.[ownerUserId] ?? null;
}

export function saveConsoleThemes(projectRoot: string, ownerUserId: string, themes: Record<string, unknown>): void {
  updateUserPreferences(
    projectRoot,
    (current) => ({ ...current, consoleThemes: { ...current.consoleThemes, [ownerUserId]: themes } }),
    { strictRead: true },
  );
}

/** The structure baseline the owner's console published for one theme package, or null. */
export function readConsoleThemeBaseline(projectRoot: string, ownerUserId: string, pack: string): unknown {
  return readUserPreferencesStrict(projectRoot).consoleThemeBaselines?.[ownerUserId]?.[pack] ?? null;
}

/** Returns false when the stored baseline is already the same (nothing written). */
export function saveConsoleThemeBaseline(
  projectRoot: string,
  ownerUserId: string,
  pack: string,
  baseline: Record<string, unknown>,
): boolean {
  if (JSON.stringify(readConsoleThemeBaseline(projectRoot, ownerUserId, pack)) === JSON.stringify(baseline))
    return false;
  updateUserPreferences(
    projectRoot,
    (current) => ({
      ...current,
      consoleThemeBaselines: {
        ...current.consoleThemeBaselines,
        [ownerUserId]: { ...current.consoleThemeBaselines?.[ownerUserId], [pack]: baseline },
      },
    }),
    { strictRead: true },
  );
  return true;
}
