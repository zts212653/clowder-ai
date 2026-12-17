'use client';

import { useEffect, useState } from 'react';
import {
  beginLegacyMigration,
  closeLegacySuccessBanner,
  dismissLegacySource,
  loadLegacyBootStatus,
  refreshLegacySources,
  useLegacyMigration,
} from './legacy-migration-store';
import { LEGACY_MIGRATION_POLL_MS, legacyBannerView } from './legacy-migration-view';

/*
 * The chat shell is the PDL document, which loads the theme variables (`--warn-soft`, `--warn`, `--line`,
 * `--fg-strong`, ...) and its own base styles rather than the app's Tailwind bundle. Keep this banner
 * self-contained: inline rules that read those tokens, no new dependencies, working in light and dark themes.
 * The flow rules at the top let the banner take its natural height while #app fills the rest of the viewport,
 * exactly like the boot status banner, so the guidance bar never covers the conversation or sidebar.
 */
const BANNER_STYLES = `
  body:has([data-testid="legacy-migration-banner"]) { display: flex; flex-direction: column; }
  body:has([data-testid="legacy-migration-banner"]) #app { flex: 1 1 0%; min-height: 0; height: auto; }
  .legacy-migration-banner {
    flex: 0 0 auto;
    box-sizing: border-box;
    width: 100%;
    border-bottom: 1px solid color-mix(in oklab, var(--warn) 45%, var(--line));
    background: var(--warn-soft);
    color: var(--fg-strong);
    font: 400 var(--fs-m)/1.55 var(--font-text);
  }
  .legacy-migration-banner[data-mode="success"] {
    border-bottom-color: color-mix(in oklab, var(--ok) 42%, var(--line));
    background: color-mix(in oklab, var(--ok) 14%, var(--bg-raised));
  }
  .legacy-migration-banner__bar {
    box-sizing: border-box;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
    width: 100%;
    max-width: 1600px;
    margin: 0 auto;
    padding: 8px 14px;
  }
  .legacy-migration-banner__dot {
    flex: none;
    align-self: flex-start;
    width: 8px;
    height: 8px;
    margin-top: 0.5em;
    border-radius: var(--r-full);
    background: var(--warn);
  }
  .legacy-migration-banner[data-mode="success"] .legacy-migration-banner__dot { background: var(--ok); }
  .legacy-migration-banner__summary {
    flex: 1 1 18rem;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .legacy-migration-banner__title {
    margin: 0;
    color: var(--fg-strong);
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .legacy-migration-banner__text {
    margin: 0;
    color: var(--fg);
    overflow-wrap: anywhere;
  }
  .legacy-migration-banner__actions {
    flex: none;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
    margin-left: auto;
  }
  .legacy-migration-banner__primary,
  .legacy-migration-banner__secondary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 28px;
    padding: 3px 10px;
    border-radius: var(--r-s);
    font: 500 var(--fs-s)/1.5 var(--font-text);
    white-space: nowrap;
    cursor: pointer;
    transition: background-color 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
  }
  .legacy-migration-banner__primary {
    border: 1px solid color-mix(in oklab, var(--accent) 72%, var(--line));
    background: var(--accent);
    color: var(--fg-on-accent);
  }
  .legacy-migration-banner__primary:hover:not(:disabled) {
    background: color-mix(in oklab, var(--accent) 86%, var(--fg-strong));
  }
  .legacy-migration-banner__secondary {
    border: 1px solid color-mix(in oklab, var(--warn) 55%, var(--line));
    background: var(--bg-raised);
    color: var(--fg-strong);
  }
  .legacy-migration-banner__secondary:hover:not(:disabled) {
    border-color: var(--warn);
    background: color-mix(in oklab, var(--bg-raised) 86%, var(--warn));
  }
  .legacy-migration-banner[data-mode="success"] .legacy-migration-banner__secondary {
    border-color: color-mix(in oklab, var(--ok) 42%, var(--line));
  }
  .legacy-migration-banner[data-mode="success"] .legacy-migration-banner__secondary:hover:not(:disabled) {
    border-color: var(--ok);
    background: color-mix(in oklab, var(--bg-raised) 86%, var(--ok));
  }
  .legacy-migration-banner button:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
  .legacy-migration-banner button:disabled { cursor: default; opacity: 0.65; }
  .legacy-migration-banner__error {
    box-sizing: border-box;
    width: 100%;
    max-width: 1600px;
    margin: 0 auto;
    padding: 0 14px 8px;
    color: var(--danger);
    font-size: var(--fs-s);
    overflow-wrap: anywhere;
  }
  @media (max-width: 480px) {
    .legacy-migration-banner__bar { gap: 6px 8px; padding: 8px 10px; }
    .legacy-migration-banner__actions { margin-left: 0; }
    .legacy-migration-banner__error { padding: 0 10px 8px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .legacy-migration-banner__primary,
    .legacy-migration-banner__secondary { transition: none; }
  }
`;

/**
 * Warm guidance bar for sealed legacy data:
 * - hides unless `/api/boot/status` reports `legacyStorage.detected === true` and a source is not dismissed;
 * - polls `/api/legacy-migration/sources` every 5s while legacy data is detected and may flip to the soft success
 *   state once imports appear (tolerant to `importedCount`, `imported.*`, `migrated`, `lastImportAt`);
 * - primary action starts the default assistant's migration session and navigates to the thread it created;
 * - "稍后处理" dismisses the (first open) source and hides the bar.
 */
export function LegacyMigrationBanner() {
  const state = useLegacyMigration();
  const [pending, setPending] = useState<'migrate' | 'dismiss' | null>(null);
  // The failure message is stamped with the phase + target it belongs to, so a new phase/target never inherits it.
  const [error, setError] = useState<{ key: string; message: string } | null>(null);

  // Boot status first (decides whether legacy data exists at all); only then ask for the fresh source/import
  // snapshot. Without `legacyStorage.detected === true` the migration API is never called and nothing shows.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const status = await loadLegacyBootStatus();
      if (!cancelled && status !== null && status.detected) await refreshLegacySources();
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const watching = state.bootLoaded && state.detected;
  // Poll only while the API has actually reported legacy data; stop on unmount and clear the timer.
  useEffect(() => {
    if (!watching) return;
    const timer = window.setInterval(() => {
      void refreshLegacySources();
    }, LEGACY_MIGRATION_POLL_MS);
    return () => window.clearInterval(timer);
  }, [watching]);

  const view = legacyBannerView(state);
  const viewKey = view === null ? null : `${view.mode}:${view.target.id}`;
  const errorMessage = error !== null && error.key === viewKey ? error.message : null;

  const migrate = async () => {
    if (view === null || viewKey === null || pending !== null) return;
    setPending('migrate');
    setError(null);
    const result = await beginLegacyMigration(view.target.id);
    setPending(null);
    if (!result.ok) setError({ key: viewKey, message: result.error });
  };

  const dismiss = async () => {
    if (view === null || viewKey === null || pending !== null) return;
    setPending('dismiss');
    setError(null);
    const result = await dismissLegacySource(view.target.id);
    setPending(null);
    if (!result.ok) setError({ key: viewKey, message: result.error });
  };

  if (view === null) return null;

  return (
    <div
      className="legacy-migration-banner"
      data-testid="legacy-migration-banner"
      data-mode={view.mode}
      role="region"
      aria-label="旧版数据迁移"
    >
      <style>{BANNER_STYLES}</style>
      <div className="legacy-migration-banner__bar">
        <span aria-hidden="true" className="legacy-migration-banner__dot" />
        <div className="legacy-migration-banner__summary" role="status" aria-live="polite">
          <p className="legacy-migration-banner__title">{view.title}</p>
          <p className="legacy-migration-banner__text">{view.detail}</p>
        </div>
        <div className="legacy-migration-banner__actions">
          {view.mode === 'guidance' ? (
            <>
              <button
                type="button"
                className="legacy-migration-banner__primary"
                data-testid="legacy-migration-primary"
                onClick={() => void migrate()}
                disabled={pending !== null}
                aria-busy={pending === 'migrate' ? true : undefined}
              >
                {pending === 'migrate' ? '正在唤起迁移助手…' : '让默认助手帮我迁移旧数据'}
              </button>
              <button
                type="button"
                className="legacy-migration-banner__secondary"
                data-testid="legacy-migration-dismiss"
                onClick={() => void dismiss()}
                disabled={pending !== null}
                aria-busy={pending === 'dismiss' ? true : undefined}
              >
                {pending === 'dismiss' ? '正在记录…' : '稍后处理'}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="legacy-migration-banner__primary"
                data-testid="legacy-migration-continue"
                onClick={() => void migrate()}
                disabled={pending !== null}
                aria-busy={pending === 'migrate' ? true : undefined}
              >
                {pending === 'migrate' ? '正在唤起迁移助手…' : '继续补充迁移'}
              </button>
              <button
                type="button"
                className="legacy-migration-banner__secondary"
                data-testid="legacy-migration-success-close"
                onClick={() => closeLegacySuccessBanner()}
                disabled={pending !== null}
                aria-label="关闭迁移成功提示"
              >
                关闭
              </button>
            </>
          )}
        </div>
      </div>
      {errorMessage !== null ? (
        <p className="legacy-migration-banner__error" role="alert">
          {errorMessage}
        </p>
      ) : null}
    </div>
  );
}
