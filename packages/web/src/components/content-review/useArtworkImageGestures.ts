import { type MouseEvent, type PointerEvent, useRef } from 'react';
import { type ArtworkPoint, artworkControlTarget } from './artwork-image-geometry';

type ImageGestureState = { scale: number; position: ArtworkPoint; canPan: boolean; editing: boolean };
/** One gesture owns the existing media rectangle; a second contact cancels uncommitted annotation previews. */
export function useArtworkImageGestures({
  read,
  pan,
  zoom,
  cancelTool,
  fit,
}: {
  read: () => ImageGestureState;
  pan: (position: ArtworkPoint) => void;
  zoom: (scale: number, anchor: ArtworkPoint, position?: ArtworkPoint, originalScale?: number) => void;
  cancelTool: () => void;
  fit: () => void;
}) {
  const contacts = useRef(new Map<number, ArtworkPoint>());
  const drag = useRef<{ id: number; point: ArtworkPoint; position: ArtworkPoint } | null>(null);
  const pinch = useRef<{ distance: number; scale: number; midpoint: ArtworkPoint; position: ArtworkPoint } | null>(
    null,
  );
  const suppress = useRef(false);
  const point = (event: PointerEvent<HTMLElement> | MouseEvent<HTMLElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  };
  const pair = () => {
    const [a, b] = [...contacts.current.values()];
    return a && b
      ? { distance: Math.hypot(a.x - b.x, a.y - b.y), midpoint: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } }
      : null;
  };
  const consume = (event: PointerEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
  };
  return {
    onPointerDownCapture(event: PointerEvent<HTMLElement>) {
      if (artworkControlTarget(event.target) || event.button !== 0 || !Number.isInteger(event.pointerId)) return;
      const at = point(event);
      contacts.current.set(event.pointerId, at);
      const two = pair();
      if (two && event.pointerType === 'touch') {
        const state = read();
        pinch.current = { ...two, scale: state.scale, position: state.position };
        suppress.current = true;
        drag.current = null;
        cancelTool();
        for (const id of contacts.current.keys()) event.currentTarget.setPointerCapture(id);
        consume(event);
      } else if (!suppress.current && read().canPan) {
        drag.current = { id: event.pointerId, point: at, position: read().position };
        event.currentTarget.setPointerCapture(event.pointerId);
        consume(event);
      }
    },
    onPointerMoveCapture(event: PointerEvent<HTMLElement>) {
      if (!contacts.current.has(event.pointerId)) return;
      const at = point(event);
      contacts.current.set(event.pointerId, at);
      const initial = pinch.current,
        two = pair();
      if (initial && two && initial.distance > 0) {
        // Translate the midpoint as well as changing distance; the same original pixel stays under both fingers.
        const translated = {
          x: initial.position.x + two.midpoint.x - initial.midpoint.x,
          y: initial.position.y + two.midpoint.y - initial.midpoint.y,
        };
        zoom((initial.scale * two.distance) / initial.distance, two.midpoint, translated, initial.scale);
        consume(event);
      } else if (drag.current?.id === event.pointerId) {
        const start = drag.current;
        pan({ x: start.position.x + at.x - start.point.x, y: start.position.y + at.y - start.point.y });
        consume(event);
      } else if (suppress.current) consume(event);
    },
    onPointerUpCapture(event: PointerEvent<HTMLElement>) {
      if (!contacts.current.has(event.pointerId)) return;
      contacts.current.delete(event.pointerId);
      const owned = suppress.current || drag.current?.id === event.pointerId;
      if (drag.current?.id === event.pointerId) drag.current = null;
      if (contacts.current.size < 2) pinch.current = null;
      if (contacts.current.size === 0) suppress.current = false;
      if (owned && event.currentTarget.hasPointerCapture(event.pointerId))
        event.currentTarget.releasePointerCapture(event.pointerId);
      if (owned) consume(event);
    },
    onPointerCancelCapture(event: PointerEvent<HTMLElement>) {
      contacts.current.delete(event.pointerId);
      drag.current = null;
      pinch.current = null;
      if (contacts.current.size === 0) suppress.current = false;
    },
    onDoubleClick(event: MouseEvent<HTMLElement>) {
      if (read().editing || artworkControlTarget(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      if (read().scale >= 1) fit();
      else zoom(1, point(event));
    },
  };
}
