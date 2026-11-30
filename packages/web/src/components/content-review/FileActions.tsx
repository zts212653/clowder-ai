'use client';
import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useWorkspaceSurfaceVisibility } from '@/components/workbench/WorkspaceSurfaceVisibility';
import styles from './artwork-actions.module.css';
import { FileActionMenu } from './FileActionMenu';
import { downloadContentFile, type LocalFileAction, runContentFileAction } from './file-action-client';
import type { FileActionsProps } from './file-actions-contract';
import { ReviewToolbarIcon } from './ReviewToolbarIcon';
import { useFileActionController } from './useFileActionController';

export function FileActions(props: FileActionsProps) {
  const {
    source,
    filename,
    mime,
    byteLength,
    width,
    height,
    target,
    visible: requestedVisible = true,
    text,
    copyName = false,
    showDownload = false,
    hideTrigger = false,
    appearance = 'menu',
    viewport,
    wholeWorkAction,
    onHistory,
    workMode,
  } = props;
  const visible = useWorkspaceSurfaceVisibility() && requestedVisible;
  const {
    src,
    isVideo,
    link,
    t,
    position,
    setPosition,
    info,
    infoError,
    refreshInfo,
    notice,
    menu,
    trigger,
    perform,
    copyPixels,
    copyLocation,
    copyContent,
    canCopyContent,
    openMenu,
    closeMenu,
  } = useFileActionController({ ...props, visible });
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const fileAction = (action: LocalFileAction) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    void perform(() => runContentFileAction(source, action)).finally(() => {
      pending.current = false;
      setBusy(false);
    });
  };
  if (!visible || !link) return null;
  if (appearance === 'copy')
    return (
      <button
        type="button"
        className="rounded border border-cafe px-2 py-1 text-xs"
        onClick={() => void copyPixels()}
        title={notice ? t[notice] : t.copyImage}
      >
        {notice ? t[notice] : t.copyImage}
      </button>
    );
  const previewFallback = appearance === 'preview-fallback';
  const canOpen = info?.local && (info.noDefaultApplication ? info.canOpenWith : info.canOpen);
  const actions = (
    <>
      {appearance === 'classic' ? (
        <>
          {text !== undefined && (
            <button
              type="button"
              onClick={() => void perform(() => navigator.clipboard.writeText(text), 'copiedContent')}
            >
              {t.copyContent}
            </button>
          )}
          <button
            type="button"
            disabled={!info}
            onClick={() => void copyLocation()}
            title={info?.local ? t.copyPath : t.copyLink}
          >
            {info?.local ? t.copyPath : t.copyLink}
          </button>
          {infoError ? (
            <>
              <span role="alert">{t.fileInfoFailed}</span>
              <button type="button" onClick={() => void refreshInfo()}>
                {t.retry}
              </button>
            </>
          ) : null}
          {info?.local && info.canReveal !== false && (
            <button
              type="button"
              onClick={() => fileAction('reveal')}
              title={info.desktopPlatform === 'win32' ? t.revealWindows : t.reveal}
            >
              {info.desktopPlatform === 'win32' ? t.revealWindows : t.reveal}
            </button>
          )}
        </>
      ) : null}
      {info && ((appearance === 'classic' && info.local && info.canOpenWith) || (previewFallback && canOpen)) ? (
        <>
          {info.noDefaultApplication && notice !== 'noDefaultApplication' && <output>{t.noDefaultApplication}</output>}
          <button
            type="button"
            className={previewFallback ? styles.primaryOpen : undefined}
            disabled={busy}
            onClick={() => fileAction(info.noDefaultApplication ? 'open-with' : 'open')}
          >
            {info.noDefaultApplication ? t.openWith : [t.open, info.defaultApplication].filter(Boolean).join(' · ')}
          </button>
        </>
      ) : null}
      {showDownload ? (
        <button
          type="button"
          onClick={() => void perform(() => downloadContentFile(link, filename))}
          className={`${styles.trigger} ${styles.download}`}
          aria-label={t.download}
          title={t.download}
        >
          <span className={styles.downloadIcon}>
            <ReviewToolbarIcon name="download" />
          </span>
          <span className={styles.downloadLabel}>{t.download}</span>
        </button>
      ) : null}
      {!hideTrigger && !previewFallback ? (
        <button
          ref={trigger}
          type="button"
          className={appearance === 'toolbar' ? styles.toolbarTrigger : styles.trigger}
          aria-label={t.more}
          aria-haspopup="menu"
          aria-expanded={!!position}
          onClick={() => {
            if (position) setPosition(null);
            else {
              const r = trigger.current?.getBoundingClientRect();
              openMenu(r?.right ?? 8, r?.bottom ?? 8);
            }
          }}
        >
          ⋯
        </button>
      ) : null}
      {position ? (
        <FileActionMenu
          position={position}
          menu={menu}
          info={info}
          infoError={infoError}
          retryInfo={() => void refreshInfo()}
          link={link}
          filename={filename}
          mime={mime}
          byteLength={byteLength}
          width={width}
          height={height}
          isVideo={isVideo}
          src={src}
          wholeWorkAction={wholeWorkAction}
          workMode={workMode}
          download={() => void perform(() => downloadContentFile(link, filename))}
          history={onHistory}
          scale={viewport?.renderedScale}
          close={closeMenu}
          copyLocation={copyLocation}
          copyPixels={copyPixels}
          fileAction={fileAction}
          canCopyContent={canCopyContent}
          copyContent={copyContent}
          copyName={
            copyName ? () => void perform(() => navigator.clipboard.writeText(filename), 'copiedContent') : undefined
          }
          toggleSize={
            viewport
              ? () => {
                  if (Math.abs(viewport.renderedScale - 1) < 0.001) viewport.fit();
                  else viewport.actual();
                }
              : undefined
          }
        />
      ) : null}
      {notice ? <output className={styles.notice}>{t[notice]}</output> : null}
    </>
  );
  return target ? createPortal(actions, target) : actions;
}
