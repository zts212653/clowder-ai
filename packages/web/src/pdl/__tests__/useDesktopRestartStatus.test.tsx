import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useDesktopRestartStatus } from '../useDesktopRestartStatus';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

type Bridge = DesktopBridge;
type StatusCallback = (
  value: { text: string; action?: 'download' | 'restart' | 'retry'; progress?: number } | null,
) => void;

const latest: {
  current: ReturnType<typeof useDesktopRestartStatus> | null;
} = { current: null };
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement | null = null;

function Probe() {
  latest.current = useDesktopRestartStatus(true);
  return null;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  window.history.replaceState({}, '', '/thread/thread-ready?message=m-1');
  latest.current = null;
});
afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  window.history.replaceState({}, '', '/');
  Reflect.deleteProperty(window, 'desktopBridge');
});

it('sends the ready handshake exactly once even when StrictMode replays the effect', async () => {
  const clientUpdateAction = vi.fn(async () => {});
  let statusListener: StatusCallback | undefined;
  window.desktopBridge = {
    clientUpdateAction,
    onClientUpdateStatus: (callback: StatusCallback) => {
      statusListener = callback;
      return () => {
        statusListener = undefined;
      };
    },
  } as unknown as Bridge;

  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <StrictMode>
        <Probe />
      </StrictMode>,
    );
  });
  await flush();

  expect(clientUpdateAction).toHaveBeenCalledTimes(1);
  expect(clientUpdateAction).toHaveBeenCalledWith('ready');

  // A contract-violating multi-line status is folded into one bounded line.
  act(() => {
    statusListener?.({ text: `  更新中\n${'x'.repeat(400)}  `, progress: 2 });
  });
  expect(latest.current?.status?.text).not.toContain('\n');
  expect(latest.current?.status?.text.length).toBeLessThanOrEqual(160);
  expect(latest.current?.status?.progress).toBe(1);
});

it('captures the live page for a restart click instead of trusting the last snapshot', async () => {
  const clientUpdateAction = vi
    .fn<(action: string, snapshot?: unknown) => Promise<void>>()
    .mockResolvedValue(undefined);
  window.desktopBridge = { clientUpdateAction } as unknown as Bridge;

  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <StrictMode>
        <Probe />
      </StrictMode>,
    );
  });
  await flush();

  await act(async () => {
    await latest.current?.action('restart');
  });

  const restartCall = clientUpdateAction.mock.calls.find(([action]) => action === 'restart');
  expect(restartCall).toBeDefined();
  expect(restartCall?.[1]).toMatchObject({
    threadId: 'thread-ready',
    reading: { messageId: 'm-1' },
  });
});
