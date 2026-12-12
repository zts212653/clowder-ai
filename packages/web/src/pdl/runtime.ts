import { pdlAssetUrl, pdlDefaultThemePath, pdlScriptSources, pdlStyleSources } from './pdl-assets';
import type { ChatPort } from './types';

export const scriptSources = pdlScriptSources;

async function readDefaultTheme(): Promise<unknown> {
  const response = await fetch(pdlAssetUrl(pdlDefaultThemePath), {
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Failed to load the built-in PDL theme (${response.status})`);
  return response.json();
}

/**
 * The built-in theme is a large document the boot phase cannot paint without. Start it with this
 * module (the page chunk) instead of waiting for the React effect that mounts the console, so its
 * download overlaps hydration. The layout preloads the same URL. Rejections are observed here;
 * start() still propagates them.
 */
const defaultThemePending =
  typeof window !== 'undefined' && process.env.NODE_ENV === 'production' ? readDefaultTheme() : undefined;
void defaultThemePending?.catch(() => undefined);

/**
 * The layout renders these stylesheets in the server HTML, so the browser fetches them while the
 * Next client chunks are still loading. Adopt them: a second copy would fetch the same CSS twice.
 * A rendered link is only ready once its CSSOM entry exists; until then its bytes may still be in
 * flight, and resolving early would paint the console without its styles.
 */
function loadStyles(): Promise<void> {
  return Promise.all(
    pdlStyleSources.map(
      (path) =>
        new Promise<void>((resolve, reject) => {
          const existing = document.querySelector<HTMLLinkElement>(
            `link[data-pdl-asset="style"][data-pdl-path="${path}"]`,
          );
          if (existing) {
            if (existing.sheet) {
              resolve();
              return;
            }
            existing.addEventListener('load', () => resolve(), { once: true });
            existing.addEventListener('error', () => reject(new Error(`Failed to load ${path}`)), { once: true });
            return;
          }
          const link = document.createElement('link');
          link.rel = 'stylesheet';
          link.href = pdlAssetUrl(path);
          link.dataset.pdlAsset = 'style';
          link.dataset.pdlPath = path;
          link.onload = () => resolve();
          link.onerror = () => reject(new Error(`Failed to load ${path}`));
          document.head.append(link);
        }),
    ),
  ).then(() => undefined);
}

/**
 * The layout only preloads the engine scripts, it never executes them: a React-rendered
 * `<script defer>` can be in the document while its bytes are still downloading, which made the
 * old adoption check resolve before `window.clowderChat` existed. Inject every script explicitly,
 * in manifest order, and resolve only on its real `load` event (the preload cache makes these
 * mostly immediate). `async = false` keeps classic scripts executing in that same order.
 */
function loadScripts(): Promise<void> {
  return Promise.all(
    pdlScriptSources.map(
      (path) =>
        new Promise<void>((resolve, reject) => {
          // Guard against double-injection: if a <script> for this path is already in the document
          // (e.g. StrictMode double-invoke, Fast Refresh, or a concurrent mountChat call), adopt it
          // rather than appending a second copy. A duplicate engine script causes the PDL engine to
          // initialise twice, leaving window.clowderChat in a half-constructed state where internal
          // objects that the first run set up are overwritten before they finish, so .start() throws.
          const existing = document.querySelector<HTMLScriptElement>(
            `script[data-pdl-asset="script"][data-pdl-path="${path}"]`,
          );
          if (existing) {
            // The script is already injected. If it has not finished loading, wait for it; if it
            // has, its onload already fired and we can resolve immediately via the src check.
            if (existing.src) {
              resolve();
              return;
            }
            existing.addEventListener('load', () => resolve(), { once: true });
            existing.addEventListener('error', () => reject(new Error(`Failed to load ${path}`)), { once: true });
            return;
          }
          const script = document.createElement('script');
          // Ordered classic scripts can download concurrently while still evaluating in manifest order.
          script.async = false;
          script.src = pdlAssetUrl(path);
          script.dataset.pdlAsset = 'script';
          script.dataset.pdlPath = path;
          script.onload = () => resolve();
          script.onerror = () => reject(new Error(`Failed to load ${path}`));
          document.body.append(script);
        }),
    ),
  ).then(() => undefined);
}

let scripts: Promise<void> | undefined;

export function prepareChatScripts() {
  scripts ??= loadScripts();
  return scripts;
}

let startup: Promise<void> | undefined;

export function mountChat(port: ChatPort): Promise<void> {
  startup ??= startChat(port);
  return startup;
}

async function startChat(port: ChatPort): Promise<void> {
  // Styles and scripts are independent work from the same build; neither waits for the other.
  // Nothing here waits for DOMContentLoaded: the layout already put the fetches in the document,
  // and a streaming Next document can stay "loading" long after this component has hydrated.
  const [{ chatModels }] = await Promise.all([import('./chat-models'), loadStyles(), prepareChatScripts()]);
  const engine = window.clowderChat as typeof window.clowderChat | undefined;
  if (typeof engine?.start !== 'function') {
    throw new Error('The PDL engine scripts loaded but window.clowderChat.start is not available');
  }
  await engine.start(port, chatModels, defaultThemePending ? () => defaultThemePending : undefined);
}
