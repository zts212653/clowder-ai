import { useShellCopy } from '@/components/shell/shell-copy';
import { useArtworkActionsVisible } from './ArtworkChrome';
import { imageArtworkCopy } from './image-artwork.shell-copy';
import styles from './image-viewport-controls.module.css';
import type { useArtworkViewport } from './useArtworkViewport';

/** Presentation only: the owner and a read-only opening preview use the very same viewport actions. */
export function ImageViewportControls({ viewport }: { viewport: ReturnType<typeof useArtworkViewport> }) {
  const t = useShellCopy(imageArtworkCopy);
  const visible = useArtworkActionsVisible();
  if (!visible) return null;
  return (
    <fieldset aria-label={t.imageView} className={styles.controls}>
      <button type="button" aria-pressed={viewport.viewMode === 'fit'} onClick={viewport.fit}>
        {t.wholeImage}
      </button>
      <button type="button" aria-pressed={viewport.viewMode === 'width'} onClick={viewport.width}>
        {t.byWidth}
      </button>
      <button type="button" aria-pressed={viewport.viewMode === 'actual'} onClick={viewport.actual}>
        100%
      </button>
      <span className={styles.step}>
        <button type="button" aria-label={t.zoomOutLabel} onClick={viewport.zoomOut}>
          −
        </button>
      </span>
      <output aria-label={t.scale}>{Math.round(viewport.renderedScale * 100)}%</output>
      <span className={styles.step}>
        <button type="button" aria-label={t.zoomInLabel} onClick={viewport.zoomIn}>
          ＋
        </button>
      </span>
    </fieldset>
  );
}
