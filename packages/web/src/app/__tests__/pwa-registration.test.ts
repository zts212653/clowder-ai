import { afterEach, expect, it, vi } from 'vitest';
import { registerPwaWorker } from '../PwaRegistration';

afterEach(() => vi.unstubAllGlobals());

it('handles absent registrations and denied service-worker registration', async () => {
  const register = vi.fn().mockReturnValueOnce(undefined).mockRejectedValueOnce(new Error('Blocked by browser'));
  vi.stubGlobal('navigator', { serviceWorker: { register } });
  await expect(registerPwaWorker()).resolves.toBeUndefined();
  await expect(registerPwaWorker()).resolves.toBeUndefined();
  expect(register).toHaveBeenNthCalledWith(1, '/sw.js');
  expect(register).toHaveBeenNthCalledWith(2, '/sw.js');
});
