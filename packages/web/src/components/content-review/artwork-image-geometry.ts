export type ArtworkSize = { width: number; height: number };
export type ArtworkPoint = { x: number; y: number };
export type ImageView = 'fit' | 'width' | 'actual' | 'custom';
// The controls and gallery arrows share this bottom lane, outside every reachable image pixel.
export const IMAGE_VIEW_CONTROLS_SPACE = 48;
export function imageViewScale(viewport: ArtworkSize, media: ArtworkSize, view: ImageView, custom: number) {
  if (!viewport.width || !viewport.height || !media.width || !media.height) return 1;
  if (view === 'actual') return 1;
  if (view === 'custom') return custom;
  return Math.min(1, viewport.width / media.width, view === 'fit' ? viewport.height / media.height : 1);
}
export function imageViewPosition(viewport: ArtworkSize, media: ArtworkSize, scale: number, view: ImageView) {
  return {
    x: Math.max(0, (viewport.width - media.width * scale) / 2),
    y: view === 'fit' ? Math.max(0, (viewport.height - media.height * scale) / 2) : 0,
  };
}
export function constrainImage(position: ArtworkPoint, viewport: ArtworkSize, media: ArtworkSize, scale: number) {
  const width = media.width * scale,
    height = media.height * scale;
  return {
    x:
      width <= viewport.width
        ? (viewport.width - width) / 2
        : Math.min(0, Math.max(viewport.width - width, position.x)),
    y:
      height <= viewport.height
        ? Math.min(viewport.height - height, Math.max(0, position.y))
        : Math.min(0, Math.max(viewport.height - height, position.y)),
  };
}
export function zoomImageAt(position: ArtworkPoint, scale: number, next: number, anchor: ArtworkPoint) {
  const nextScale = Math.min(8, Math.max(0.01, next));
  return {
    scale: nextScale,
    position: {
      x: anchor.x - ((anchor.x - position.x) / scale) * nextScale,
      y: anchor.y - ((anchor.y - position.y) / scale) * nextScale,
    },
  };
}
export function artworkControlTarget(target: EventTarget | null) {
  return (
    target instanceof Element &&
    Boolean(
      target.closest(
        'button, a[href], input, textarea, select, [role="button"], [role="menuitem"], [contenteditable="true"]',
      ),
    )
  );
}
