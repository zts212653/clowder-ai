import { rmSync } from 'node:fs';

export async function closeEntityProjectionFixture({ store, root, app, probe, request, stopProbe }) {
  stopProbe();
  await Promise.allSettled([probe, request].filter(Boolean));
  // Drain server handlers and the owned writer queue before closing SQLite.
  await app?.close();
  await store.runExclusive(() => {});
  store.close();
  rmSync(root, { recursive: true, force: true });
}
