'use client';

import { useEffect } from 'react';
import { LegacyMigrationPanel } from './LegacyMigrationPanel';
import { loadLegacyBootStatus, openLegacyMigrationPanel, useLegacyMigration } from './legacy-migration-store';

/*
 * Low-distraction fixed entry card at the sidebar's bottom-left. The dock is `pointer-events: none` and only the
 * card itself accepts clicks. It sits above the PDL nav layer (z 5) but below popups/menus/dialogs (z 20/60/70);
 * `bottom: 64px` leaves the PDL sidebar foot (trash entry) and rail bottom cells uncovered. The panel it opens
 * uses its own z 100 backdrop.
 */
const ARCHIVE_CARD_STYLES = `
  .legacy-archive-dock {
    position: fixed;
    left: 12px;
    bottom: 64px;
    z-index: 12;
    box-sizing: border-box;
    display: flex;
    justify-content: flex-start;
    width: min(260px, calc(100vw - 24px));
    pointer-events: none;
    font: 400 var(--fs-s)/1.45 var(--font-text);
  }
  .legacy-archive-card {
    pointer-events: auto;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    max-width: 260px;
    margin: 0;
    padding: 7px 10px;
    border: 1px solid color-mix(in oklab, var(--warn) 32%, var(--line));
    border-radius: var(--r-m);
    background: color-mix(in oklab, var(--bg-raised) 88%, var(--warn-soft));
    color: var(--fg-strong);
    font: inherit;
    text-align: left;
    cursor: pointer;
    opacity: 0.86;
    box-shadow: var(--shadow-low, 0 1px 2px color-mix(in oklab, var(--fg-strong) 10%, transparent));
    transition: opacity 0.15s ease, border-color 0.15s ease, background-color 0.15s ease;
  }
  .legacy-archive-card:hover {
    opacity: 1;
    border-color: color-mix(in oklab, var(--warn) 55%, var(--line));
    background: color-mix(in oklab, var(--bg-raised) 80%, var(--warn-soft));
  }
  .legacy-archive-card:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; opacity: 1; }
  .legacy-archive-card__icon {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: color-mix(in oklab, var(--warn) 72%, var(--fg-strong));
  }
  .legacy-archive-card__text { display: flex; flex-direction: column; min-width: 0; gap: 1px; }
  .legacy-archive-card__title {
    color: var(--fg-strong);
    font-weight: 600;
    font-size: var(--fs-s);
    line-height: 1.45;
    overflow-wrap: anywhere;
  }
  .legacy-archive-card__hint { color: var(--fg-muted); font-size: var(--fs-xs); line-height: 1.4; }
  @media (max-width: 640px) {
    .legacy-archive-dock { display: none; }
  }
  @media (prefers-reduced-motion: reduce) {
    .legacy-archive-card { transition: none; }
  }
`;

/**
 * Always-visible (while `legacyStorage.detected` and at least one source is known) sidebar-bottom entry
 * `已封存的旧版数据 · 只读`. Clicking it opens the `数据与迁移` panel. It deliberately stays visible after every
 * source is dismissed so the panel — including the settings-style entry point — can be reopened.
 */
export function LegacyArchiveCard() {
  const state = useLegacyMigration();

  useEffect(() => {
    void loadLegacyBootStatus();
  }, []);

  const visible = state.bootLoaded && state.detected && state.sources.length > 0;

  return (
    <>
      {visible ? (
        <div className="legacy-archive-dock" data-testid="legacy-archive-dock">
          <style>{ARCHIVE_CARD_STYLES}</style>
          <button
            type="button"
            className="legacy-archive-card"
            data-testid="legacy-archive-card"
            aria-haspopup="dialog"
            aria-expanded={state.panelOpen}
            aria-label="已封存的旧版数据，只读，打开数据与迁移"
            onClick={() => openLegacyMigrationPanel()}
          >
            <span aria-hidden="true" className="legacy-archive-card__icon">
              <svg
                aria-hidden="true"
                viewBox="0 0 16 16"
                width="16"
                height="16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.3"
              >
                <path d="M2.5 5.2 3.4 2.9h9.2l.9 2.3" strokeLinejoin="round" />
                <path d="M3 5.2h10v6.4a1.4 1.4 0 0 1-1.4 1.4H4.4A1.4 1.4 0 0 1 3 11.6V5.2Z" strokeLinejoin="round" />
                <path d="M6.2 8.2h3.6" strokeLinecap="round" />
              </svg>
            </span>
            <span className="legacy-archive-card__text">
              <span className="legacy-archive-card__title">已封存的旧版数据 · 只读</span>
              <span className="legacy-archive-card__hint">设置 · 数据与迁移</span>
            </span>
          </button>
        </div>
      ) : null}
      {state.panelOpen ? <LegacyMigrationPanel /> : null}
    </>
  );
}
