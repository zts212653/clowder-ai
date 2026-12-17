'use client';

import { useEffect, useId, useRef, useState } from 'react';
import {
  beginLegacyMigration,
  closeLegacyMigrationPanel,
  dismissLegacySource,
  refreshLegacySources,
  scanLegacySource,
  useLegacyMigration,
} from './legacy-migration-store';
import type { LegacyMigrationSource, LegacyScanSummary } from './legacy-migration-types';
import { formatLegacyTimestamp, legacyImportedSummary } from './legacy-migration-view';

/*
 * `数据与迁移` modal opened from the always-available archive card. Self-contained inline rules on the PDL
 * theme tokens; the dialog sits above PDL popups/dialogs (z 70/80) but below the tip layer (1000).
 */
const PANEL_STYLES = `
  .legacy-migration-panel__backdrop {
    position: fixed;
    inset: 0;
    z-index: 100;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px 16px;
    background: var(--bg-scrim, color-mix(in oklab, var(--fg-strong) 45%, transparent));
    color: var(--fg-strong);
    font: 400 var(--fs-m)/1.55 var(--font-text);
  }
  .legacy-migration-panel {
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 12px;
    width: min(100%, 580px);
    max-height: min(86vh, 760px);
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 18px 20px 16px;
    border: 1px solid var(--line);
    border-radius: var(--r-l);
    background: var(--bg-raised);
    color: var(--fg-strong);
    box-shadow: var(--shadow-raised, 0 8px 28px color-mix(in oklab, var(--fg-strong) 18%, transparent));
  }
  .legacy-migration-panel:focus { outline: none; }
  .legacy-migration-panel__head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
  .legacy-migration-panel__eyebrow { margin: 0 0 2px; color: var(--fg-muted); font-size: var(--fs-xs); letter-spacing: 0.02em; }
  .legacy-migration-panel__title { margin: 0; color: var(--fg-strong); font-size: 17px; font-weight: 600; line-height: 1.3; }
  .legacy-migration-panel__icon {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 1px solid transparent;
    border-radius: var(--r-s);
    background: transparent;
    color: var(--fg-muted);
    cursor: pointer;
  }
  .legacy-migration-panel__icon:hover { background: color-mix(in oklab, var(--bg-raised) 86%, var(--fg-strong)); color: var(--fg-strong); }
  .legacy-migration-panel__intro { margin: 0; color: var(--fg); overflow-wrap: anywhere; }
  .legacy-migration-panel__meta { margin: 0; color: var(--fg-muted); font-size: var(--fs-s); overflow-wrap: anywhere; }
  .legacy-migration-panel__empty { margin: 0; padding: 12px; border: 1px dashed var(--line); border-radius: var(--r-m); color: var(--fg-muted); }
  .legacy-migration-panel__sources { display: flex; flex-direction: column; gap: 10px; margin: 0; padding: 0; list-style: none; }
  .legacy-migration-panel__source {
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px;
    border: 1px solid var(--line);
    border-radius: var(--r-m);
    background: color-mix(in oklab, var(--bg-raised) 93%, var(--warn-soft));
  }
  .legacy-migration-panel__source-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
  .legacy-migration-panel__source-title { margin: 0; color: var(--fg-strong); font-size: var(--fs-m); font-weight: 600; }
  .legacy-migration-panel__badge {
    display: inline-flex;
    align-items: center;
    padding: 0 5px;
    border: 1px solid var(--line-strong);
    border-radius: var(--r-xs);
    color: var(--fg-muted);
    font-size: var(--fs-xs);
    line-height: 1.55;
    white-space: nowrap;
  }
  .legacy-migration-panel__badge--ok { border-color: color-mix(in oklab, var(--ok) 45%, var(--line)); color: color-mix(in oklab, var(--ok) 72%, var(--fg-strong)); }
  .legacy-migration-panel__source-id {
    margin-left: auto;
    color: var(--fg-muted);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    overflow-wrap: anywhere;
  }
  .legacy-migration-panel__line { margin: 0; color: var(--fg); font-size: var(--fs-s); overflow-wrap: anywhere; }
  .legacy-migration-panel__imported { margin: 0; color: color-mix(in oklab, var(--ok) 72%, var(--fg-strong)); font-size: var(--fs-s); }
  .legacy-migration-panel__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 2px; }
  .legacy-migration-panel__primary,
  .legacy-migration-panel__secondary,
  .legacy-migration-panel__quiet {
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
  .legacy-migration-panel__primary {
    border: 1px solid color-mix(in oklab, var(--accent) 72%, var(--line));
    background: var(--accent);
    color: var(--fg-on-accent);
  }
  .legacy-migration-panel__primary:hover:not(:disabled) { background: color-mix(in oklab, var(--accent) 86%, var(--fg-strong)); }
  .legacy-migration-panel__secondary { border: 1px solid var(--line-strong); background: var(--bg-raised); color: var(--fg-strong); }
  .legacy-migration-panel__secondary:hover:not(:disabled) { border-color: var(--warn); background: color-mix(in oklab, var(--bg-raised) 86%, var(--warn)); }
  .legacy-migration-panel__quiet { border: 1px solid transparent; background: transparent; color: var(--fg-muted); }
  .legacy-migration-panel__quiet:hover:not(:disabled) { color: var(--fg-strong); background: color-mix(in oklab, var(--bg-raised) 86%, var(--fg-strong)); }
  .legacy-migration-panel button:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
  .legacy-migration-panel button:disabled { cursor: default; opacity: 0.65; }
  .legacy-migration-panel__error { margin: 0; color: var(--danger); font-size: var(--fs-s); overflow-wrap: anywhere; }
  .legacy-migration-panel__scan {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 4px;
    padding: 8px 10px;
    border: 1px solid var(--line);
    border-radius: var(--r-s);
    background: var(--bg-raised);
    color: var(--fg);
    font-size: var(--fs-s);
  }
  .legacy-migration-panel__scan-title { margin: 0; color: var(--fg-strong); font-weight: 600; }
  .legacy-migration-panel__scan-label { margin: 2px 0 0; color: var(--fg-muted); font-size: var(--fs-xs); }
  .legacy-migration-panel__scan-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0;
    padding: 0 0 0 16px;
    list-style: disc;
    overflow-wrap: anywhere;
  }
  .legacy-migration-panel__scan-meta { color: var(--fg-muted); }
  .legacy-migration-panel__scan-note { margin: 0; color: var(--fg-muted); font-size: var(--fs-xs); overflow-wrap: anywhere; }
  .legacy-migration-panel__foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-top: 10px;
    border-top: 1px solid var(--line);
    color: var(--fg-muted);
    font-size: var(--fs-s);
  }
  @media (max-width: 480px) {
    .legacy-migration-panel__backdrop { padding: 12px 8px; }
    .legacy-migration-panel { max-height: calc(100vh - 24px); padding: 14px 14px 12px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .legacy-migration-panel__primary,
    .legacy-migration-panel__secondary,
    .legacy-migration-panel__quiet { transition: none; }
  }
`;

interface ScanState {
  status: 'scanning' | 'done' | 'error';
  scan?: LegacyScanSummary;
  error?: string;
}

function ScanSummary({ sourceId, scan }: { sourceId: string; scan: LegacyScanSummary }) {
  const roles = scan.roles.slice(0, 8);
  const threads = scan.threads.slice(0, 8);
  return (
    <div className="legacy-migration-panel__scan" data-testid={`legacy-scan-${sourceId}`}>
      <p className="legacy-migration-panel__scan-title">
        扫描摘要（只读）：角色 {scan.roleCount} 个 · 对话 {scan.threadCount} 条
      </p>
      {roles.length > 0 ? (
        <div>
          <p className="legacy-migration-panel__scan-label">角色与模型对应</p>
          <ul className="legacy-migration-panel__scan-list">
            {roles.map((role, index) => (
              <li key={`${role.name}-${index}`}>
                <span>{role.name}</span>
                {role.legacyModel !== undefined || role.recommendedModel !== undefined ? (
                  <span className="legacy-migration-panel__scan-meta">
                    {' '}
                    · {role.legacyModel ?? '未记录旧模型'} →{' '}
                    {role.recommendedModel ?? (role.modelAvailable === false ? '需要选择可用模型' : '保持原模型')}
                    {role.modelAvailable === false ? '（原模型不可用）' : ''}
                  </span>
                ) : null}
                {role.mappingReason !== undefined ? (
                  <span className="legacy-migration-panel__scan-meta"> · {role.mappingReason}</span>
                ) : null}
              </li>
            ))}
          </ul>
          {scan.roleCount > roles.length ? (
            <p className="legacy-migration-panel__scan-note">另有 {scan.roleCount - roles.length} 个角色未列出。</p>
          ) : null}
        </div>
      ) : null}
      {threads.length > 0 ? (
        <div>
          <p className="legacy-migration-panel__scan-label">旧版对话</p>
          <ul className="legacy-migration-panel__scan-list">
            {threads.map((thread, index) => (
              <li key={`${thread.title}-${index}`}>
                <span>{thread.title}</span>
                {thread.messageCount !== undefined ? (
                  <span className="legacy-migration-panel__scan-meta"> · {thread.messageCount} 条消息</span>
                ) : null}
              </li>
            ))}
          </ul>
          {scan.threadCount > threads.length ? (
            <p className="legacy-migration-panel__scan-note">另有 {scan.threadCount - threads.length} 条对话未列出。</p>
          ) : null}
        </div>
      ) : null}
      {scan.excluded.length > 0 ? (
        <p className="legacy-migration-panel__scan-note">未读取（保持原样）：{scan.excluded.join('、')}</p>
      ) : null}
      {scan.warnings.length > 0 ? (
        <p className="legacy-migration-panel__scan-note">提示：{scan.warnings.slice(0, 3).join(' ')}</p>
      ) : null}
      {scan.skippedRecords > 0 ? (
        <p className="legacy-migration-panel__scan-note">已跳过 {scan.skippedRecords} 条无法读取的旧记录。</p>
      ) : null}
    </div>
  );
}

/**
 * `数据与迁移` settings-style panel: lists sealed legacy sources with epoch/counts/last-modified, and offers
 * re-scan (read-only role/model/thread summary), 稍后处理, and starting the default assistant's migration session.
 * Reachable via the always-visible archive card (the PDL's own settings modal lives in compiled assets we do not
 * edit, so this panel is the settings entry point). Escape / backdrop / close button dismiss it; focus is trapped
 * and restored to the card.
 */
export function LegacyMigrationPanel() {
  const state = useLegacyMigration();
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [scans, setScans] = useState<Record<string, ScanState>>({});

  // Opening the panel asks for fresh counts, independent of the banner's 5s poll.
  useEffect(() => {
    void refreshLegacySources();
  }, []);

  useEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeLegacyMigrationPanel();
        return;
      }
      if (event.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (dialog === null) return;
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => !element.hasAttribute('hidden'));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === dialog)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previouslyFocused?.focus();
    };
  }, []);

  const clearError = (sourceId: string) => {
    setErrors((previous) => {
      if (!(sourceId in previous)) return previous;
      const next = { ...previous };
      delete next[sourceId];
      return next;
    });
  };

  const migrate = async (source: LegacyMigrationSource) => {
    if (busy !== null) return;
    setBusy(`${source.id}:migrate`);
    clearError(source.id);
    const result = await beginLegacyMigration(source.id);
    setBusy(null);
    if (result.ok) {
      // Moving to the new thread should not leave the modal covering the conversation.
      closeLegacyMigrationPanel();
    } else {
      setErrors((previous) => ({ ...previous, [source.id]: result.error }));
    }
  };

  const dismiss = async (source: LegacyMigrationSource) => {
    if (busy !== null) return;
    setBusy(`${source.id}:dismiss`);
    clearError(source.id);
    const result = await dismissLegacySource(source.id);
    setBusy(null);
    if (!result.ok) setErrors((previous) => ({ ...previous, [source.id]: result.error }));
  };

  const scan = async (sourceId: string) => {
    setScans((previous) => ({ ...previous, [sourceId]: { status: 'scanning' } }));
    const outcome = await scanLegacySource(sourceId);
    if (outcome.ok) {
      const summary = outcome.result.sources.find((item) => item.sourceId === sourceId) ?? outcome.result.sources[0];
      setScans((previous) => ({
        ...previous,
        [sourceId]: summary
          ? { status: 'done', scan: summary }
          : { status: 'error', error: '扫描已完成，但没有返回这个数据源的摘要。' },
      }));
    } else {
      setScans((previous) => ({ ...previous, [sourceId]: { status: 'error', error: outcome.error } }));
    }
  };

  return (
    <div
      className="legacy-migration-panel__backdrop"
      data-testid="legacy-migration-panel-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) closeLegacyMigrationPanel();
      }}
    >
      <style>{PANEL_STYLES}</style>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="legacy-migration-panel"
        data-testid="legacy-migration-panel"
        tabIndex={-1}
      >
        <header className="legacy-migration-panel__head">
          <div>
            <p className="legacy-migration-panel__eyebrow">设置 · 数据与迁移</p>
            <h2 className="legacy-migration-panel__title" id={titleId}>
              数据与迁移
            </h2>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="legacy-migration-panel__icon"
            data-testid="legacy-panel-close"
            aria-label="关闭数据与迁移"
            onClick={() => closeLegacyMigrationPanel()}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 14 14"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
            >
              <path d="M3 3l8 8M11 3l-8 8" strokeLinecap="round" />
            </svg>
          </button>
        </header>
        <p className="legacy-migration-panel__intro">
          旧版数据保持只读封存，迁移只会把副本写入新数据空间，不会改动或删除旧版文件。
        </p>
        <p className="legacy-migration-panel__meta">
          当前数据空间：Epoch v{state.activeEpoch} · 旧版数据源 {state.sources.length} 个
        </p>
        {state.sources.length === 0 ? (
          <p className="legacy-migration-panel__empty">暂未发现旧版数据源。</p>
        ) : (
          <ul className="legacy-migration-panel__sources">
            {state.sources.map((source) => {
              const scanState = scans[source.id];
              const actionError = errors[source.id];
              const modified = formatLegacyTimestamp(source.lastModifiedAt);
              const imported = source.migrated
                ? `${legacyImportedSummary([source]) ?? '已有迁移记录'}，旧版封存仍然保留。`
                : null;
              const busyMigrate = busy === `${source.id}:migrate`;
              const busyDismiss = busy === `${source.id}:dismiss`;
              return (
                <li
                  key={source.id}
                  className="legacy-migration-panel__source"
                  data-testid={`legacy-source-${source.id}`}
                >
                  <div className="legacy-migration-panel__source-head">
                    <h3 className="legacy-migration-panel__source-title">Epoch v{source.epoch}</h3>
                    <span className="legacy-migration-panel__badge">只读封存</span>
                    {source.migrated ? (
                      <span className="legacy-migration-panel__badge legacy-migration-panel__badge--ok">已迁入</span>
                    ) : null}
                    {source.dismissed ? <span className="legacy-migration-panel__badge">已稍后处理</span> : null}
                    <code className="legacy-migration-panel__source-id">{source.id}</code>
                  </div>
                  <p className="legacy-migration-panel__line">
                    {source.roleCount !== undefined ? `旧版角色 ${source.roleCount} 个` : '旧版角色数量未知'}
                    {' · '}
                    {source.threadCount !== undefined ? `旧版对话 ${source.threadCount} 条` : '旧版对话数量未知'}
                    {modified !== undefined ? ` · 上次修改 ${modified}` : ''}
                  </p>
                  {imported !== null ? (
                    <p className="legacy-migration-panel__imported" data-testid={`legacy-source-imported-${source.id}`}>
                      {imported}
                    </p>
                  ) : null}
                  <div className="legacy-migration-panel__actions">
                    <button
                      type="button"
                      className="legacy-migration-panel__primary"
                      data-testid={`legacy-source-migrate-${source.id}`}
                      onClick={() => void migrate(source)}
                      disabled={busy !== null}
                      aria-busy={busyMigrate ? true : undefined}
                    >
                      {busyMigrate ? '正在唤起迁移助手…' : '让默认助手帮我迁移旧数据'}
                    </button>
                    <button
                      type="button"
                      className="legacy-migration-panel__secondary"
                      data-testid={`legacy-source-scan-${source.id}`}
                      onClick={() => void scan(source.id)}
                      disabled={busy !== null || scanState?.status === 'scanning'}
                      aria-busy={scanState?.status === 'scanning' ? true : undefined}
                    >
                      {scanState?.status === 'scanning' ? '扫描中…' : '重新扫描'}
                    </button>
                    {source.dismissed ? null : (
                      <button
                        type="button"
                        className="legacy-migration-panel__quiet"
                        data-testid={`legacy-source-dismiss-${source.id}`}
                        onClick={() => void dismiss(source)}
                        disabled={busy !== null}
                        aria-busy={busyDismiss ? true : undefined}
                      >
                        {busyDismiss ? '正在记录…' : '稍后处理'}
                      </button>
                    )}
                  </div>
                  {actionError !== undefined ? (
                    <p className="legacy-migration-panel__error" role="alert">
                      {actionError}
                    </p>
                  ) : null}
                  {scanState?.status === 'error' ? (
                    <p className="legacy-migration-panel__error" role="alert">
                      {scanState.error ?? '重新扫描没有完成，请稍后再试。'}
                    </p>
                  ) : null}
                  {scanState?.status === 'done' && scanState.scan !== undefined ? (
                    <ScanSummary sourceId={source.id} scan={scanState.scan} />
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        <footer className="legacy-migration-panel__foot">
          <span>旧版数据不会被修改或删除。</span>
          <button
            type="button"
            className="legacy-migration-panel__secondary"
            data-testid="legacy-panel-footer-close"
            onClick={() => closeLegacyMigrationPanel()}
          >
            关闭
          </button>
        </footer>
      </div>
    </div>
  );
}
