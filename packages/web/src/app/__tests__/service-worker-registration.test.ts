import { expect, it, vi } from 'vitest';
import { registerServiceWorker } from '../service-worker-registration';

it.each(['undefined', 'rejected'])('tolerates a worker registration that is %s', async (result) => {
  const register = vi.fn(() =>
    result === 'rejected' ? Promise.reject(new DOMException('Blocked', 'SecurityError')) : undefined,
  );
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(
      registerServiceWorker({ serviceWorker: { register } as unknown as ServiceWorkerContainer }),
    ).resolves.toBeUndefined();
    expect(register).toHaveBeenCalledWith('/sw.js');
    expect(error).not.toHaveBeenCalled();
  } finally {
    error.mockRestore();
  }
});
