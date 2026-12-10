'use client';

import { useEffect } from 'react';

export async function registerServiceWorker(browser: Pick<Navigator, 'serviceWorker'>) {
  try {
    await browser.serviceWorker?.register?.('/sw.js');
  } catch {
    // Restricted browsers can reject registration even when the API is present.
  }
}

export function ServiceWorkerRegistration() {
  useEffect(() => {
    void registerServiceWorker(navigator);
  }, []);
  return null;
}
