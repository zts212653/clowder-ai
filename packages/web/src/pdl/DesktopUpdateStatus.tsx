'use client';

import type { CSSProperties } from 'react';
import type { DesktopUpdateStatusAction, DesktopUpdateStatusValue } from './useDesktopRestartStatus';

const PILL: CSSProperties = {
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  minWidth: 0,
  overflow: 'hidden',
  padding: '6px 10px',
  border: '1px solid light-dark(rgba(15, 17, 21, 0.16), rgba(249, 250, 251, 0.2))',
  borderRadius: 999,
  background: 'light-dark(#ffffff, #1b1b1e)',
  color: 'light-dark(#0f1115, #f9fafb)',
  boxShadow: '0 6px 24px light-dark(rgba(15, 17, 21, 0.14), rgba(0, 0, 0, 0.5))',
  font: '13px/1.4 Inter, "Segoe UI", "Noto Sans CJK SC", sans-serif',
};

const TEXT: CSSProperties = {
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

/**
 * The generic single-line status slot. It is empty unless the plugin (or the restart resume read)
 * publishes text, and it sits over the bottom corner without changing the page layout. When the
 * status is actionable the text itself is the one clickable line, so a ready status that already
 * says "立即重启更新" is never followed by a second, duplicated button.
 */
export function DesktopUpdateStatus({
  status,
  notice,
  onAction,
}: {
  status: DesktopUpdateStatusValue | null;
  notice?: string | null;
  onAction: (action: DesktopUpdateStatusAction) => void | Promise<void>;
}) {
  const shown = status ?? (notice?.trim() ? { text: notice.trim() } : null);
  if (!shown) return null;
  const action = status?.action;
  const progress = status?.progress;
  const run = (name: DesktopUpdateStatusAction) => {
    void Promise.resolve(onAction(name)).catch(() => undefined);
  };
  return (
    <div
      className="desktop-update-status"
      data-desktop-update-status=""
      role="status"
      aria-live="polite"
      style={{
        position: 'fixed',
        right: 16,
        bottom: 16,
        zIndex: 45,
        maxWidth: 'min(calc(100vw - 32px), 520px)',
      }}
    >
      <div style={PILL} title={shown.text}>
        {action ? (
          <button
            type="button"
            data-desktop-update-action={action}
            data-desktop-update-text=""
            onClick={() => run(action)}
            style={{
              ...TEXT,
              flex: '1 1 auto',
              padding: 0,
              border: 0,
              background: 'transparent',
              color: 'inherit',
              font: 'inherit',
              textAlign: 'left',
              cursor: 'pointer',
            }}
          >
            {shown.text}
          </button>
        ) : (
          <span data-desktop-update-text="" style={{ ...TEXT, flex: '1 1 auto' }}>
            {shown.text}
          </span>
        )}
        {action === 'retry' ? (
          <button
            type="button"
            data-desktop-update-action="open-folder"
            onClick={() => run('open-folder')}
            style={{
              flex: 'none',
              padding: 0,
              border: 0,
              background: 'transparent',
              color: 'inherit',
              font: 'inherit',
              whiteSpace: 'nowrap',
              textDecoration: 'underline',
              cursor: 'pointer',
            }}
          >
            打开文件夹
          </button>
        ) : null}
        {progress !== undefined ? (
          <span
            data-desktop-update-progress=""
            role="progressbar"
            aria-label="更新进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progress * 100)}
            style={{
              position: 'absolute',
              right: 0,
              bottom: 0,
              left: 0,
              height: 2,
              overflow: 'hidden',
              background: 'light-dark(rgba(15, 17, 21, 0.12), rgba(249, 250, 251, 0.16))',
            }}
          >
            <span
              style={{
                display: 'block',
                height: '100%',
                width: `${progress * 100}%`,
                background: 'light-dark(#0f766e, #5eead4)',
                transition: 'width 160ms linear',
              }}
            />
          </span>
        ) : null}
      </div>
    </div>
  );
}
