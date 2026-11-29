import type { ArtifactReviewAnchor } from '@cat-cafe/shared';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ReviewCanvasAnnotations } from '../ReviewCanvasAnnotations';
import { ReviewPendingChatMarks } from '../ReviewPendingChatMarks';

it.each([
  1, 1.5,
])('keeps pending and saved image numbers compact at %sx, leaving the original region and point intact', async (scale) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const media = { kind: 'image' as const, width: 3360, height: 4226 };
  const region: ArtifactReviewAnchor = { kind: 'image-region', x: 2070, y: 3705, width: 65, height: 40 };
  const point: ArtifactReviewAnchor = { kind: 'image-point', x: 2110, y: 3725 };
  const open = vi.fn();
  try {
    await act(async () =>
      root.render(
        <svg>
          <ReviewPendingChatMarks media={media} marks={[{ id: 'pending', anchor: region }]} screenScale={scale} />
          <ReviewCanvasAnnotations
            media={media}
            annotations={[
              { id: 'saved-region', anchor: region },
              { id: 'saved-point', anchor: point },
            ]}
            activeId="saved-point"
            seconds={0}
            onActive={open}
            screenScale={scale}
          />
        </svg>,
      ),
    );
    for (const circle of host.querySelectorAll('circle'))
      expect(Number(circle.getAttribute('r')) * scale).toBeCloseTo(10);
    for (const text of host.querySelectorAll('text'))
      expect(Number(text.getAttribute('font-size')) * scale).toBeCloseTo(12);
    for (const rect of host.querySelectorAll('rect')) {
      for (const [key, value] of Object.entries({ x: 2070, y: 3705, width: 65, height: 40 })) {
        expect(Number(rect.getAttribute(key))).toBe(value);
      }
    }
    const savedPoint = host.querySelector('[data-annotation-id="saved-point"]')!;
    expect(savedPoint.querySelector('circle')?.getAttribute('cx')).toBe('2110');
    expect(savedPoint.querySelector('circle')?.getAttribute('cy')).toBe('3725');
    await act(async () => savedPoint.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(open).toHaveBeenCalledWith('saved-point');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
