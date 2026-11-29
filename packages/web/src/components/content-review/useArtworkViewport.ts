'use client';

import {
  type PointerEvent,
  type WheelEvent as ReactWheelEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useArtworkImagePositions } from './ArtworkMediaViewport';
import {
  type ArtworkPoint,
  artworkControlTarget,
  constrainImage,
  IMAGE_VIEW_CONTROLS_SPACE,
  type ImageView,
  imageViewPosition,
  imageViewScale,
  zoomImageAt,
} from './artwork-image-geometry';
import { useArtworkImageHandoff } from './artwork-image-handoff';
import { useArtworkImageGestures } from './useArtworkImageGestures';

type Size = { width: number; height: number };
type Offset = { x: number; y: number };

export function fitArtworkScale(viewport: Size, media: Size, maximum = Number.POSITIVE_INFINITY): number {
  if (!viewport.width || !viewport.height || !media.width || !media.height) return 1;
  return Math.min(maximum, viewport.width / media.width, viewport.height / media.height);
}

export function mediaPixelsForScreenPixels(screenPixels: number, renderedScale: number): number {
  return Math.max(1, Math.round(screenPixels / Math.max(renderedScale, 0.001)));
}

/** The image, video and every SVG layer live in one measured media rectangle. */
export function useArtworkViewport(
  viewport: RefObject<HTMLElement | null>,
  media: Size,
  maximumFitScale = Number.POSITIVE_INFINITY,
  scrollZoomedImage = false,
  horizontalPaging = false,
  image?: { mode: 'view' | 'comment' | 'markup'; identity: string },
) {
  const imagePositions = useArtworkImagePositions();
  const imageIdentity = image?.identity;
  const isImage = Boolean(image);
  const saved = imageIdentity ? imagePositions?.get(imageIdentity) : undefined;
  const identity = useRef(imageIdentity);
  const [size, setSize] = useState<Size & { top: number }>({ width: 0, height: 0, top: 0 });
  const [scale, setScale] = useState<number | null>(saved?.scale ?? null);
  const [translation, setOffset] = useState<Offset | null>(saved?.position ?? null);
  const [viewMode, setViewMode] = useState<ImageView>(saved?.view ?? 'fit');
  const [gestureVersion, setGestureVersion] = useState(0);
  const used = useRef(false);
  const requestedPlace = useRef<(ArtworkPoint & Size) | null>(null);
  useEffect(() => {
    if (!imageIdentity) return;
    if (identity.current !== imageIdentity) {
      identity.current = imageIdentity;
      used.current = false;
      requestedPlace.current = null;
      const previous = imagePositions?.get(imageIdentity);
      setViewMode(previous?.view ?? 'fit');
      setScale(previous?.scale ?? null);
      setOffset(previous?.position ?? null);
      return;
    }
    imagePositions?.set(imageIdentity, { view: viewMode, scale, position: translation });
  }, [imageIdentity, imagePositions, viewMode, scale, translation]);
  const [panMode, setPanMode] = useState(false);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [hovered, setHovered] = useState(false);
  const gesture = useRef<{ id: number; x: number; y: number; offset: Offset } | null>(null);

  useEffect(() => {
    const element = viewport.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const measure = () => setSize({ width: element.clientWidth, height: element.clientHeight, top: element.offsetTop });
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, [viewport]);
  useEffect(() => {
    if (!hovered) {
      setSpaceHeld(false);
      return;
    }
    const interactive = (target: EventTarget | null) =>
      target instanceof Element &&
      Boolean(
        target.closest(
          'button, a[href], input, textarea, select, [role="button"], [role="menuitem"], [contenteditable="true"]',
        ),
      );
    const down = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.isComposing || interactive(event.target)) return;
      event.preventDefault();
      setSpaceHeld(true);
    };
    const up = (event: KeyboardEvent) => {
      if (event.code === 'Space') setSpaceHeld(false);
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, [hovered]);

  const imageSize = { width: size.width, height: Math.max(1, size.height - IMAGE_VIEW_CONTROLS_SPACE) };
  const fit = fitArtworkScale(size, media, maximumFitScale);
  const renderedScale = image ? imageViewScale(imageSize, media, viewMode, scale ?? 1) : (scale ?? fit);
  const offset = image
    ? constrainImage(
        translation ?? imageViewPosition(imageSize, media, renderedScale, viewMode),
        imageSize,
        media,
        renderedScale,
      )
    : (translation ?? { x: 0, y: 0 });
  const fitsVertically = media.height * renderedScale <= (image ? imageSize.height : size.height);
  const imageOverflows = media.width * renderedScale > imageSize.width || !fitsVertically;
  const canPan = panMode || spaceHeld || (!!image && image.mode === 'view' && imageOverflows);
  const overflow = (nextScale: number) => ({
    x: Math.max(0, (media.width * nextScale - size.width) / 2),
    y: Math.max(0, (media.height * nextScale - size.height) / 2),
  });
  const constrain = (next: Offset) => {
    if (image) return constrainImage(next, imageSize, media, renderedScale);
    if (!scrollZoomedImage) return next;
    const bounds = overflow(renderedScale);
    return { x: Math.min(bounds.x, Math.max(-bounds.x, next.x)), y: Math.min(bounds.y, Math.max(-bounds.y, next.y)) };
  };
  const center = { x: imageSize.width / 2, y: imageSize.height / 2 };
  const noteInteraction = () => {
    used.current = true;
    requestedPlace.current = null;
  };
  const chooseView = (next: ImageView) => {
    noteInteraction();
    setViewMode(next);
    setScale(null);
    setOffset(null);
  };
  const zoom = (next: number, anchor = center, position = offset, originalScale = renderedScale) => {
    noteInteraction();
    const changed = zoomImageAt(position, originalScale, next, anchor);
    setViewMode('custom');
    setScale(changed.scale);
    setOffset(constrainImage(changed.position, imageSize, media, changed.scale));
  };
  const changeScale = (next: number) => {
    if (image) return zoom(next);
    const nextScale = Math.min(8, Math.max(0.05, next));
    setScale(nextScale);
    setOffset(scrollZoomedImage ? overflow(nextScale) : { x: 0, y: 0 });
  };
  const imageGestures = useArtworkImageGestures({
    read: () => ({ scale: renderedScale, position: offset, canPan, editing: image?.mode !== 'view' }),
    pan: (next) => {
      noteInteraction();
      setOffset(constrain(next));
    },
    zoom,
    cancelTool: () => setGestureVersion((value) => value + 1),
    fit: () => chooseView('fit'),
  });
  const reveal = (box: ArtworkPoint & { width: number; height: number }) => {
    if (!image) return;
    requestedPlace.current = box;
    const left = box.x * renderedScale + offset.x,
      top = box.y * renderedScale + offset.y;
    if (
      left >= 8 &&
      top >= 8 &&
      left + box.width * renderedScale <= imageSize.width - 8 &&
      top + box.height * renderedScale <= imageSize.height - 8
    )
      return;
    setOffset(
      constrain({
        x: center.x - (box.x + box.width / 2) * renderedScale,
        y: center.y - (box.y + box.height / 2) * renderedScale,
      }),
    );
  };
  const latestReveal = useRef(reveal);
  latestReveal.current = reveal;
  useLayoutEffect(() => {
    // Composer/gallery layout can settle after the click. Keep that requested place reachable
    // through those measurements, but the first manual pan/zoom relinquishes this positioning request.
    if (requestedPlace.current) latestReveal.current(requestedPlace.current);
  }, [size.width, size.height]);
  useArtworkImageHandoff(
    viewport,
    imageIdentity,
    () => (used.current ? { view: viewMode, scale: renderedScale, position: offset } : null),
    (position) => {
      requestedPlace.current = null;
      const nextScale = imageViewScale(imageSize, media, position.view, position.scale);
      setViewMode(position.view);
      setScale(position.view === 'custom' ? position.scale : null);
      setOffset(
        position.view === 'fit'
          ? null
          : constrainImage(
              {
                x: (position.position.x * nextScale) / position.scale,
                y: (position.position.y * nextScale) / position.scale,
              },
              imageSize,
              media,
              nextScale,
            ),
      );
    },
  );
  const onWheel = (event: ReactWheelEvent<HTMLElement> | WheelEvent) => {
    if (
      image
        ? artworkControlTarget(event.target)
        : event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable="true"]')
    )
      return;
    // A fitted gallery gives horizontal swipes to its pager. A wider, zoomed image
    // still owns horizontal panning; vertical scroll and modifier zoom stay local.
    if (
      horizontalPaging &&
      !event.ctrlKey &&
      !event.metaKey &&
      Math.abs(event.deltaX) > Math.abs(event.deltaY) &&
      overflow(renderedScale).x < 0.5
    )
      return;
    event.preventDefault();
    if (image && (event.ctrlKey || event.metaKey)) {
      const rect = viewport.current?.getBoundingClientRect();
      zoom(renderedScale * Math.exp(-event.deltaY * 0.001), {
        x: event.clientX - (rect?.left ?? 0),
        y: event.clientY - (rect?.top ?? 0),
      });
    } else if ((image || scrollZoomedImage) && !event.ctrlKey && !event.metaKey) {
      if (image) noteInteraction();
      const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? size.height : 1;
      setOffset((current) =>
        constrain({
          x: (current ?? offset).x - event.deltaX * factor,
          y: (current ?? offset).y - event.deltaY * factor,
        }),
      );
    } else changeScale(renderedScale * Math.exp(-event.deltaY * 0.001));
  };
  const wheelHandler = useRef(onWheel);
  wheelHandler.current = onWheel;
  useEffect(() => {
    if (!scrollZoomedImage && !isImage) return;
    const element = viewport.current;
    if (!element) return;
    // React's delegated wheel listener is passive. The image owns this wheel gesture and must cancel
    // native scroll before translating its one media rectangle, including at either image boundary.
    const wheel = (event: WheelEvent) => wheelHandler.current(event);
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [viewport, scrollZoomedImage, isImage]);
  const onPointerDownCapture = (event: PointerEvent<HTMLElement>) => {
    if (!canPan || event.button !== 0 || !Number.isInteger(event.pointerId) || gesture.current) return;
    if (
      event.target instanceof Element &&
      event.target.closest('button, a[href], input, select, textarea, [role="button"], [contenteditable="true"]')
    )
      return;
    event.stopPropagation();
    event.preventDefault();
    gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, offset };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const current = gesture.current;
    if (!current || current.id !== event.pointerId) return;
    setOffset(
      constrain({ x: current.offset.x + event.clientX - current.x, y: current.offset.y + event.clientY - current.y }),
    );
  };
  const onPointerEnd = (event: PointerEvent<HTMLElement>) => {
    if (!Number.isInteger(event.pointerId) || gesture.current?.id !== event.pointerId) return;
    gesture.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };

  return {
    renderedScale,
    image: !!image,
    ready: size.width > 0 && size.height > 0 && media.width > 0 && media.height > 0,
    viewMode,
    gestureVersion,
    reveal,
    width: () => chooseView('width'),
    mediaBottom: image
      ? size.top + offset.y + media.height * renderedScale
      : size.top +
        (scrollZoomedImage && fitsVertically
          ? media.height * renderedScale
          : (size.height + media.height * renderedScale) / 2) +
        offset.y,
    fitsVertically,
    offset,
    panMode,
    canPan,
    setPanMode,
    fit: () => {
      if (image) return chooseView('fit');
      setScale(null);
      setOffset(null);
      setViewMode('fit');
    },
    actual: () => (image ? chooseView('actual') : changeScale(1)),
    zoomIn: () => changeScale(renderedScale * 1.25),
    zoomOut: () => changeScale(renderedScale / 1.25),
    handlers: {
      onWheel: scrollZoomedImage || image ? undefined : onWheel,
      ...(image
        ? imageGestures
        : { onPointerDownCapture, onPointerMove, onPointerUp: onPointerEnd, onPointerCancel: onPointerEnd }),
      onMouseEnter: () => setHovered(true),
      onMouseLeave: () => setHovered(false),
    },
    stageStyle:
      size.width && size.height
        ? {
            width: media.width * renderedScale,
            height: media.height * renderedScale,
            transform: `translate(${offset.x}px, ${offset.y}px)`,
            ...(image ? { position: 'absolute' as const, left: 0, top: 0 } : {}),
          }
        : { width: '100%', height: '100%' },
  };
}
