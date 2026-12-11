import { chatModels } from './chat-models';
import { pdlAssetUrl, pdlScriptSources, pdlStyleSources } from './pdl-assets';
import type { ChatPort } from './types';

export const scriptSources = pdlScriptSources;

async function readDefaultTheme(): Promise<unknown> {
  const response = await fetch(pdlAssetUrl('/vendor/pdl/default-theme.json'), {
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Failed to load the built-in PDL theme (${response.status})`);
  return response.json();
}

/**
 * The built-in theme is a large document the boot phase cannot paint without. Start it with this
 * module (the page chunk) instead of waiting for the React effect that mounts the console, so its
 * download overlaps hydration. Rejections are observed here; start() still propagates them.
 */
const defaultThemePending =
  typeof window !== 'undefined' && process.env.NODE_ENV === 'production' ? readDefaultTheme() : undefined;
void defaultThemePending?.catch(() => undefined);

/**
 * The chat layout renders these tags in the server HTML, so the browser can fetch the PDL engine
 * while the Next client chunks are still loading. Adopt them: a second copy would execute the
 * whole engine twice. Tags that are missing (an older cached document, a test) are created now.
 */
function loadStyles(): Promise<void> {
  return Promise.all(
    pdlStyleSources.map(
      (path) =>
        new Promise<void>((resolve, reject) => {
          const href = pdlAssetUrl(path);
          // startChat reaches here only after DOMContentLoaded, so a rendered link has settled.
          if (document.querySelector(`link[data-pdl-asset="style"][data-pdl-path="${path}"]`)) {
            resolve();
            return;
          }
          const link = document.createElement('link');
          link.rel = 'stylesheet';
          link.href = href;
          link.dataset.pdlAsset = 'style';
          link.dataset.pdlPath = path;
          link.onload = () => resolve();
          link.onerror = () => reject(new Error(`Failed to load ${path}`));
          document.head.append(link);
        }),
    ),
  ).then(() => undefined);
}

function loadScripts(): Promise<void> {
  return Promise.all(
    pdlScriptSources.map(
      (path) =>
        new Promise<void>((resolve, reject) => {
          const src = pdlAssetUrl(path);
          // A rendered defer script has already executed before DOMContentLoaded.
          if (document.querySelector(`script[data-pdl-asset="script"][data-pdl-path="${path}"]`)) {
            resolve();
            return;
          }
          const script = document.createElement('script');
          // Ordered classic scripts can download concurrently while still evaluating in manifest order.
          script.async = false;
          script.src = src;
          script.dataset.pdlAsset = 'script';
          script.dataset.pdlPath = path;
          script.onload = () => resolve();
          script.onerror = () => reject(new Error(`Failed to load ${path}`));
          document.body.append(script);
        }),
    ),
  ).then(() => undefined);
}

let startup: Promise<void> | undefined;

export function mountChat(port: ChatPort): Promise<void> {
  startup ??= startChat(port);
  return startup;
}

async function startChat(port: ChatPort): Promise<void> {
  if (document.readyState === 'loading')
    await new Promise<void>((resolve) =>
      document.addEventListener('DOMContentLoaded', () => resolve(), { once: true }),
    );
  // Styles and scripts are independent work from the same build; neither waits for the other.
  await Promise.all([loadStyles(), loadScripts()]);
  await window.clowderChat.start(port, chatModels, defaultThemePending ? () => defaultThemePending : undefined);
}
