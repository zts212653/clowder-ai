// Keep phone identity and saved hosts scoped to a stable, app-local secure origin.
export const HOME = 'https://clowder.localhost/';

export function isHome(url: string): boolean {
  return url === HOME || url.startsWith(HOME + '#');
}

export function assetPath(url: string): string {
  if (!url.startsWith(HOME)) return '';
  const path = url.substring(HOME.length).split(/[?#]/)[0];
  if (path === '') return 'index.html';
  // Vite emits ASCII filenames. Never decode or pass arbitrary paths to rawfile.
  for (const part of path.split('/')) {
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part)) return '';
  }
  return path;
}

export function mimeType(path: string): string {
  switch (path.substring(path.lastIndexOf('.') + 1)) {
    case 'html': return 'text/html';
    case 'js': return 'application/javascript';
    case 'css': return 'text/css';
    case 'webmanifest': return 'application/manifest+json';
    case 'wav': return 'audio/wav';
    case 'woff2': return 'font/woff2';
    case 'png': return 'image/png';
    case 'jpg': return 'image/jpeg';
    case 'svg': return 'image/svg+xml';
    case 'webp': return 'image/webp';
    case 'ico': return 'image/x-icon';
    default: return '';
  }
}
