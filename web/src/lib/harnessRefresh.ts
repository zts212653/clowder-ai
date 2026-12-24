export async function refreshHarnessesThenNotify(
  refresh: () => Promise<boolean>,
  notify: () => Promise<void> | void,
): Promise<void> {
  if (!(await refresh())) return;
  try {
    await notify();
  } catch {
    // Harnesses are already refreshed; keep callback failures from going unhandled.
  }
}
