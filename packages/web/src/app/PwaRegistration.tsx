'use client';

import { useEffect } from 'react';

export async function registerPwaWorker() {
  if (!('serviceWorker' in navigator)) return;
  await Promise.resolve()
    .then(() => navigator.serviceWorker?.register('/sw.js'))
    .catch(() => {});
}

export function PwaRegistration() {
  useEffect(() => {
    void registerPwaWorker();
  }, []);
  return null;
}
