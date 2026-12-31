// Keep phone identity and saved hosts scoped to a stable, app-local secure origin.
export const HOME = 'https://clowder.localhost/';
export const APP_POLICY = "script-src 'self'; object-src 'none'; base-uri 'none'";
// srcdoc inherits APP_POLICY, which would silently disable interactive works.
// Only the bundled child frame gets scripting. It has an opaque origin and no network access.
export const WORK_POLICY = "sandbox allow-scripts; default-src 'none'; base-uri 'none'; form-action 'none'; " +
  "script-src 'unsafe-inline' https://clowder.localhost/harmony-preview.js; " +
  "style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'";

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
