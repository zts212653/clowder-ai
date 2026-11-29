import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FloatingArtwork } from '../ArtworkLightboxScope';
import { ArtworkMediaViewportProvider } from '../ArtworkMediaViewport';
import { ArtworkOpeningPreview } from '../ArtworkOpeningPreview';
import { ImageViewportControls } from '../ImageViewportControls';
import { useArtworkViewport } from '../useArtworkViewport';

const media = { width: 3360, height: 4226 };
const work: FloatingArtwork = {
  url: 'http://api.test/chat.png',
  title: 'Original',
  alt: 'Original',
  mediaType: 'image',
  surface: null,
};
let host: HTMLDivElement, root: Root;
function Owner() {
  const ref = useRef<HTMLElement>(null);
  const view = useArtworkViewport(ref, media, 1, true, false, { mode: 'view', identity: 'verified:v1' });
  return (
    <section ref={ref} data-image-viewport="" {...view.handlers}>
      <img
        src="http://api.test/original-v1.png"
        alt="verified"
        data-testid="workspace-content-review-media"
        style={view.stageStyle}
      />
      <ImageViewportControls viewport={view} />
    </section>
  );
}
async function render(opening: boolean, owner = true) {
  await act(async () =>
    root.render(
      <ArtworkMediaViewportProvider scopeKey={1}>
        {opening ? <ArtworkOpeningPreview work={work}>{owner ? <Owner /> : null}</ArtworkOpeningPreview> : <Owner />}
      </ArtworkMediaViewportProvider>,
    ),
  );
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: () => void) {}
      observe(element: HTMLElement) {
        Object.defineProperties(element, {
          clientWidth: { configurable: true, value: 600 },
          clientHeight: { configurable: true, value: 500 },
        });
        this.callback();
      }
      disconnect() {}
    },
  );
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const preview = () => host.querySelector<HTMLElement>('[data-testid="artwork-chat-preview"]')!;
const original = () => host.querySelector<HTMLImageElement>('img[alt="verified"]')!;
function position(image: HTMLImageElement) {
  const [x, y] = image.style.transform.match(/-?[\d.]+/g)!.map(Number);
  return { x, y, scale: Number.parseFloat(image.style.width) / media.width };
}
async function click(area: Element, label: string) {
  await act(async () => [...area.querySelectorAll('button')].find((b) => b.textContent === label)!.click());
}
async function wheel(area: Element, deltaX: number, deltaY: number, ctrlKey = false) {
  await act(async () =>
    area.dispatchEvent(
      new WheelEvent('wheel', {
        deltaX,
        deltaY,
        ctrlKey,
        clientX: 200,
        clientY: 180,
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
}
async function decodePreview() {
  const image = preview().querySelector('img')!;
  Object.defineProperties(image, { naturalWidth: { value: media.width }, naturalHeight: { value: media.height } });
  await act(async () => image.dispatchEvent(new Event('load')));
}
async function holdOwnerDecode() {
  const image = original();
  let release!: () => void;
  Object.defineProperties(image, {
    currentSrc: { value: image.src },
    complete: { value: true },
    naturalWidth: { value: media.width },
    naturalHeight: { value: media.height },
    decode: {
      value: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    },
  });
  await act(async () => image.dispatchEvent(new Event('load')));
  return () => act(async () => release());
}
it('hands off the last chosen mode and both original coordinates, including gestures after the owner mounts', async () => {
  await render(true, false);
  await decodePreview();
  await click(preview(), '100%');
  await wheel(preview().querySelector('[data-image-viewport]')!, 700, 2000);
  const beforeMount = position(preview().querySelector('img')!);
  await render(true);
  const release = await holdOwnerDecode();
  expect(preview()).not.toBeNull();
  const area = preview().querySelector('[data-image-viewport]')!;
  await wheel(area, 0, -150, true);
  await wheel(area, 180, 210);
  const latest = position(preview().querySelector('img')!);
  expect(latest).not.toEqual(beforeMount);
  await release();
  expect(preview()).toBeNull();
  const after = position(original());
  expect(after.scale).toBeCloseTo(latest.scale);
  expect(-after.x / after.scale).toBeCloseTo(-latest.x / latest.scale);
  expect(-after.y / after.scale).toBeCloseTo(-latest.y / latest.scale);
});
it('keeps a retained owner position when the opening preview has not been used', async () => {
  await render(false);
  await click(host, '100%');
  await wheel(host.querySelector('section')!, 700, 2000);
  const retained = position(original());
  await render(true);
  await decodePreview();
  const release = await holdOwnerDecode();
  await release();
  expect(preview()).toBeNull();
  expect(position(original())).toEqual(retained);
});
