if (navigator.serviceWorker && 'caches' in window) {
  void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((error) => {
    console.warn('[Clowder AI PWA] registration failed', error);
  });
}
