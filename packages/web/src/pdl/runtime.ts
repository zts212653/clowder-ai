import loadOrder from '../../public/pdl/load-order.json';
import { chatModels } from './chat-models';
import type { ChatPort } from './types';

const { scripts, styles } = loadOrder;
// The script and style URLs are the same in every build, so they carry the build: a document of a new
// build never gets an older worker's cached copy of them.
const build = process.env.NEXT_PUBLIC_CAT_CAFE_BUILD_REVISION;
const ofBuild = (url: string) => (build ? `${url}?v=${encodeURIComponent(build)}` : url);

async function readDefaultTheme(): Promise<unknown> {
  const response = await fetch(ofBuild('/vendor/pdl/default-theme.json'), { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`Failed to load the built-in PDL theme (${response.status})`);
  return response.json();
}

export const scriptSources = [
  ...scripts.map((path) => `/pdl/${path}`),
  '/pdl-app/api.js',
  '/pdl-app/appearance.js',
  '/pdl-app/plugin-config.js',
  '/pdl-app/plugins.js',
  '/pdl-app/workbench-data.js',
  '/pdl-app/planning-data.js',
  '/pdl-app/work-details.js',
  '/pdl-app/content-data.js',
  '/pdl-app/project.js',
  '/pdl-app/project-owners.js',
  '/pdl-app/owner-projections.js',
  '/pdl-app/members.js',
  '/pdl-app/watcher.js',
  '/pdl-app/matters.js',
  '/pdl-app/home.js',
  '/pdl-app/sidebar.js',
  '/pdl-app/inbox.js',
  '/pdl-app/accounts.js',
  '/pdl-app/profiles.js',
  '/pdl-app/capabilities.js',
  '/pdl-app/rules.js',
  '/pdl-app/thread-settings.js',
  '/pdl-app/notifications.js',
  '/pdl-app/setup.js',
  '/pdl-app/chat-owners.js',
  '/pdl-app/placement.js',
  '/pdl-app/chat.js',
];

let startup: Promise<void> | undefined;

// The preference snapshot can precede a slow package read. Listen immediately, but let
// the engine finish applying the snapshot before reconciling any changes received meanwhile.
export function listenForThemeChanges(target: Window, mounted: Promise<void>) {
  const changed = 'cat-cafe:console-theme-changed';
  const connected = 'cat-cafe:socket-connected';
  const reconnected = 'cat-cafe:socket-reconnected';
  let active = true;
  let pending: string | undefined;
  const forward = async (event: Event) => {
    if (pending) {
      // A reconnect also recovers baseline publication, so it covers both signals.
      if (event.type === reconnected) pending = reconnected;
      return;
    }
    // Changes saved before the first connection could not reach this page.
    pending = event.type === connected ? changed : event.type;
    try {
      await mounted;
    } catch {
      // The host reports startup failures. There is no engine to refresh.
      return;
    }
    const type = pending;
    pending = undefined;
    if (active) target.clowderChat.emit(type, undefined);
  };
  target.addEventListener(changed, forward);
  target.addEventListener(connected, forward);
  target.addEventListener(reconnected, forward);
  return () => {
    active = false;
    target.removeEventListener(changed, forward);
    target.removeEventListener(connected, forward);
    target.removeEventListener(reconnected, forward);
  };
}

export function mountChat(port: ChatPort): Promise<void> {
  startup ??= startChat(port);
  return startup;
}

async function startChat(port: ChatPort): Promise<void> {
  if (document.readyState === 'loading')
    await new Promise<void>((resolve) =>
      document.addEventListener('DOMContentLoaded', () => resolve(), { once: true }),
    );
  await Promise.all(
    styles.map(
      (path) =>
        new Promise<void>((resolve, reject) => {
          const link = document.createElement('link');
          link.rel = 'stylesheet';
          link.href = ofBuild(`/pdl/${path}`);
          link.onload = () => resolve();
          link.onerror = () => reject(new Error(`Failed to load ${path}`));
          document.head.append(link);
        }),
    ),
  );
  await Promise.all(
    scriptSources.map(
      (path) =>
        new Promise<void>((resolve, reject) => {
          const script = document.createElement('script');
          // Ordered classic scripts can download concurrently while still evaluating in manifest order.
          script.async = false;
          script.src = ofBuild(path);
          script.onload = () => resolve();
          script.onerror = () => reject(new Error(`Failed to load ${path}`));
          document.body.append(script);
        }),
    ),
  );
  await window.clowderChat.start(
    port,
    chatModels,
    process.env.NODE_ENV === 'production' ? readDefaultTheme : undefined,
  );
}
