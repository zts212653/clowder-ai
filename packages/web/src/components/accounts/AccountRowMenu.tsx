'use client';
import { useEffect, useRef, useState } from 'react';
import { DismissibleDetails } from '../DismissibleDetails';
import type { ProfileItem } from '../hub-accounts.types';
import { useShellCopy } from '../shell/shell-copy';
import { useAnchoredMenu } from '../useAnchoredMenu';
import { accountDisplayName } from './account-directory-view';
import { accountsCopy } from './accounts.shell-copy';

// Clicking non-interactive blank space inside the accounts settings tabpanel or a table row moves browser
// focus to those programmatic `tabindex="-1"` containers instead of `<body>`.
const ACCOUNT_PASSIVE_FOCUS_CONTAINERS = '#settings-tabpanel[role="tabpanel"], tr[data-account-id]';

export function AccountRowMenu({
  account,
  busy,
  chosen,
  memberCount,
  canRelogin,
  onRename,
  onRelogin,
  onEdit,
  onDelete,
}: {
  account: ProfileItem;
  busy: boolean;
  chosen: boolean;
  memberCount: number;
  canRelogin: boolean;
  onRename: () => void;
  onRelogin: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const t = useShellCopy(accountsCopy);
  const native = account.builtin && account.authType === 'oauth';
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  // The panel floats in the browser top layer, flipping above the row when there is no room below, so a row at
  // the bottom of the scrolling page is neither clipped nor stretches the page.
  useAnchoredMenu(open, trigger, panel, () => {
    const details = trigger.current?.closest('details');
    if (details) details.open = false;
  });
  // A top-layer popover stays "showing" until hidden, even after its <details> has closed.
  useEffect(() => {
    if (!open) return;
    const element = panel.current;
    return () => {
      if (element?.isConnected) element.hidePopover?.();
    };
  }, [open]);
  return (
    <DismissibleDetails
      closeOnSelect
      returnFocusFrom={ACCOUNT_PASSIVE_FOCUS_CONTAINERS}
      className="account-menu"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary ref={trigger} aria-label={t.more(accountDisplayName(account, t))}>
        ⋯
      </summary>
      <div ref={panel} popover="manual">
        {native ? (
          <p>{t.nativeNotice}</p>
        ) : (
          <>
            <button type="button" disabled={busy} onClick={onRename}>
              {t.rename}
            </button>
            {account.codex && (
              <button type="button" disabled={busy || !canRelogin} onClick={onRelogin}>
                {t.loginAgain}
              </button>
            )}
            {(account.authType === 'api_key' || account.claude || account.agy) && (
              <button type="button" disabled={busy} onClick={onEdit}>
                {account.claude ? t.replaceToken : t.edit}
              </button>
            )}
            <button type="button" disabled={busy || chosen || memberCount > 0} onClick={onDelete}>
              {t.delete}
            </button>
            {memberCount > 0 && <small>{t.boundDelete(memberCount)}</small>}
            {chosen && !memberCount && <small>{t.usedDelete}</small>}
          </>
        )}
      </div>
    </DismissibleDetails>
  );
}
