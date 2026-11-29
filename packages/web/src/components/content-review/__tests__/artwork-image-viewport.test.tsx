import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ArtworkActionsVisibility } from '../ArtworkChrome';
import { ArtworkGalleryArrows } from '../ArtworkGalleryNavigation';
import { ImageViewportControls } from '../ImageViewportControls';
import { useArtworkViewport } from '../useArtworkViewport';

let root: Root, container: HTMLDivElement;
let dimensions = { width: 600, height: 500 };
let resize: () => void;
function Canvas({
  mode = 'view',
  identity = 'second',
  media = { width: 3360, height: 4226 },
}: {
  mode?: 'view' | 'comment';
  identity?: string;
  media?: { width: number; height: number };
}) {
  const ref = useRef<HTMLElement>(null);
  const view = useArtworkViewport(ref, media, 1, true, true, { mode, identity });
  return (
    <>
      <button onClick={() => view.width?.()}>Width</button>
      <button onClick={view.actual}>100%</button>
      <button onClick={() => view.reveal?.({ x: 500, y: 4000, width: 200, height: 100 })}>Place</button>
      <section ref={ref} {...view.handlers}>
        <div
          data-testid="stage"
          data-scale={view.renderedScale}
          data-cancel={view.gestureVersion}
          style={view.stageStyle}
        />
        <ImageViewportControls viewport={view} />
        <ArtworkGalleryArrows
          gallery={{
            index: 0,
            onSelect: () => {},
            items: [0, 1].map((index) => ({
              url: `/original-${index}.png`,
              title: `Picture ${index}`,
              alt: '',
              mediaType: 'image' as const,
            })),
          }}
        />
      </section>
    </>
  );
}
beforeEach(() => {
  dimensions = { width: 600, height: 500 };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe(element: HTMLElement) {
        Object.defineProperties(element, {
          clientWidth: { get: () => dimensions.width },
          clientHeight: { get: () => dimensions.height },
        });
        resize = this.callback;
      }
      constructor(private callback: () => void) {}
      disconnect() {}
    },
  );
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
it('shows one set of viewing actions belonging to the pixels currently presented during owner admission', async () => {
  await act(async () =>
    root.render(
      <>
        <ArtworkActionsVisibility visible={false}>
          <Canvas identity="pending-owner" />
        </ArtworkActionsVisibility>
        <Canvas identity="visible-preview" />
      </>,
    ),
  );
  expect(container.querySelectorAll('fieldset')).toHaveLength(1);
  expect(container.querySelectorAll('[data-artwork-gallery-direction]')).toHaveLength(2);
  await act(async () =>
    root.render(
      <ArtworkActionsVisibility visible>
        <Canvas identity="presented-owner" />
      </ArtworkActionsVisibility>,
    ),
  );
  expect(container.querySelectorAll('fieldset')).toHaveLength(1);
  expect(container.querySelectorAll('[data-artwork-gallery-direction]')).toHaveLength(2);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
const stage = () => container.querySelector<HTMLElement>('[data-testid="stage"]')!;
function position() {
  const numbers = stage()
    .style.transform.match(/-?[\d.]+/g)!
    .map(Number);
  return { x: numbers[0], y: numbers[1], scale: Number(stage().dataset.scale) };
}
async function click(label: string) {
  await act(async () => [...container.querySelectorAll('button')].find((b) => b.textContent === label)!.click());
}
async function pointer(type: string, id: number, x: number, y: number, pointerType = 'touch') {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    pointerId: { value: id },
    pointerType: { value: pointerType },
    button: { value: 0 },
    clientX: { value: x },
    clientY: { value: y },
  });
  await act(async () => container.querySelector('section')!.dispatchEvent(event));
}
async function render(mode: 'view' | 'comment' = 'view') {
  await act(async () => root.render(<Canvas mode={mode} />));
  const section = container.querySelector('section')!;
  section.setPointerCapture = vi.fn();
  section.hasPointerCapture = () => true;
  section.releasePointerCapture = vi.fn();
  section.getBoundingClientRect = () =>
    ({ x: 0, y: 0, left: 0, top: 0, width: dimensions.width, height: dimensions.height }) as DOMRect;
}
it('reads by width from the first line, preserves the selected mode on resize, and fits a newly selected picture', async () => {
  await render();
  await click('Width');
  expect(position().scale).toBeCloseTo(600 / 3360);
  expect(position().y).toBe(0);
  dimensions = { width: 390, height: 844 };
  await act(async () => resize());
  expect(position().scale).toBeCloseTo(390 / 3360);
  await click('100%');
  await act(async () => root.render(<Canvas identity="first" />));
  expect(position().scale).toBeLessThan(1);
});
it('zooms about the pointer instead of jumping back to the top', async () => {
  await render();
  await click('100%');
  const section = container.querySelector('section')!;
  await act(async () =>
    section.dispatchEvent(new WheelEvent('wheel', { deltaY: 900, bubbles: true, cancelable: true })),
  );
  const before = position();
  await act(async () =>
    section.dispatchEvent(
      new WheelEvent('wheel', {
        deltaY: -150,
        ctrlKey: true,
        clientX: 200,
        clientY: 200,
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  const after = position();
  expect((200 - after.y) / after.scale).toBeCloseTo((200 - before.y) / before.scale);
  expect((200 - after.x) / after.scale).toBeCloseTo((200 - before.x) / before.scale);
});
it('directly pans with one finger in view mode and keeps the last line clear of the controls', async () => {
  await render();
  await click('100%');
  const before = position();
  await pointer('pointerdown', 1, 100, 350);
  await pointer('pointermove', 1, 100, 150);
  await pointer('pointerup', 1, 100, 150);
  expect(position().y).toBe(before.y - 200);
  await act(async () =>
    container
      .querySelector('section')!
      .dispatchEvent(new WheelEvent('wheel', { deltaY: 10000, bubbles: true, cancelable: true })),
  );
  expect(position().y + 4226).toBeLessThanOrEqual(dimensions.height - 44);
});
it('pinches about its moving midpoint, and cancels an in-progress tool on a second finger', async () => {
  await render('comment');
  await click('100%');
  await pointer('pointerdown', 1, 100, 100);
  const before = position();
  await pointer('pointerdown', 2, 300, 100);
  await pointer('pointermove', 2, 400, 100);
  const after = position();
  expect(after.scale).toBeCloseTo(1.5);
  expect((250 - after.x) / after.scale).toBeCloseTo((200 - before.x) / before.scale);
  expect(Number(stage().dataset.cancel)).toBeGreaterThan(0);
  await pointer('pointerup', 2, 400, 100);
  await pointer('pointerup', 1, 100, 100);
});
it('leaves the first finger to the annotation tool, and reveals a restored numbered place', async () => {
  await render('comment');
  await click('100%');
  const before = position();
  await pointer('pointerdown', 1, 100, 350);
  await pointer('pointermove', 1, 100, 150);
  await pointer('pointerup', 1, 100, 150);
  expect(position()).toEqual(before);
  await act(async () =>
    container
      .querySelector('section')!
      .dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 200, clientY: 200 })),
  );
  expect(position()).toEqual(before);
  await click('Place');
  const after = position();
  expect(4000 * after.scale + after.y).toBeGreaterThanOrEqual(0);
  expect(4100 * after.scale + after.y).toBeLessThan(dimensions.height - 44);
});

it('keeps a newly requested place visible as the composer shrinks the canvas, until the next manual gesture', async () => {
  await render();
  await click('100%');
  await click('Place');
  dimensions = { width: 600, height: 200 };
  await act(async () => resize());
  expect(4000 * position().scale + position().y).toBeGreaterThanOrEqual(0);
  expect(4100 * position().scale + position().y).toBeLessThanOrEqual(152);
  await act(async () =>
    container
      .querySelector('section')!
      .dispatchEvent(new WheelEvent('wheel', { deltaY: -10000, bubbles: true, cancelable: true })),
  );
  dimensions = { width: 600, height: 180 };
  await act(async () => resize());
  expect(position().y, 'layout must not revive an old place after the person pans away').toBe(0);
});

it('opens landscape, square, high resolution portrait and small images whole without guessing density or upsampling', async () => {
  for (const [index, media] of [
    { width: 4000, height: 2000 },
    { width: 2000, height: 2000 },
    { width: 3360, height: 4226 },
    { width: 100, height: 80 },
  ].entries()) {
    await act(async () => root.render(<Canvas identity={String(index)} media={media} />));
    const at = position();
    expect(at.scale).toBeLessThanOrEqual(1);
    expect(at.x).toBeGreaterThanOrEqual(0);
    expect(at.y).toBeGreaterThanOrEqual(0);
    expect(at.x + media.width * at.scale).toBeLessThanOrEqual(600);
    expect(at.y + media.height * at.scale).toBeLessThanOrEqual(452);
  }
});
