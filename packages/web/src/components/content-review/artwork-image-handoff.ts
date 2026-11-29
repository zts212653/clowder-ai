import { type RefObject, useLayoutEffect, useRef } from 'react';
import type { ArtworkPoint, ImageView } from './artwork-image-geometry';

type ImageViewPosition = { view: ImageView; scale: number; position: ArtworkPoint };
type Viewport = {
  read: () => ImageViewPosition | null;
  restore: (position: ImageViewPosition) => void;
};
// Live handles only: the viewport hook remains the sole owner of image geometry.
// Binding to the two current DOM nodes prevents a previous image's decode from transferring a new one's view.
const viewports = new WeakMap<HTMLElement, { current: Viewport }>();
export function useArtworkImageHandoff(
  element: RefObject<HTMLElement | null>,
  identity: string | undefined,
  read: Viewport['read'],
  restore: Viewport['restore'],
) {
  const controller = useRef({ read, restore });
  controller.current = { read, restore };
  useLayoutEffect(() => {
    const node = element.current;
    if (!node || !identity) return;
    viewports.set(node, controller);
    return () => {
      viewports.delete(node);
    };
  }, [element, identity]);
}

/** Called only once the verified owner's own image has decoded; never transfers annotation authority. */
export function handoffArtworkImage(preview: HTMLElement | null, owner: HTMLElement | null) {
  if (!preview || !owner) return;
  const position = viewports.get(preview)?.current.read();
  if (position) viewports.get(owner)?.current.restore(position);
}
