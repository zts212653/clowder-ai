import loadOrder from '../../public/pdl/load-order.json';

/**
 * The classic PDL engine files and the app layer that registers on top of it. Both the server
 * render (so the browser starts fetching before hydration) and the client runtime (so it adopts
 * what is already in the document, never loading twice) read this one manifest.
 */
const scripts = [
  ...loadOrder.scripts.map((path) => `/pdl/${path}`),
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
] as const;

const styles = loadOrder.styles.map((path) => `/pdl/${path}`);
export const pdlBundles = {
  script: { path: '/vendor/pdl/console.js', files: scripts, separator: '\n;\n' },
  style: { path: '/vendor/pdl/console.css', files: styles, separator: '\n' },
};

const production = process.env.NODE_ENV === 'production';
export const pdlScriptSources: readonly string[] = production ? [pdlBundles.script.path] : scripts;
export const pdlStyleSources: readonly string[] = production ? [pdlBundles.style.path] : styles;

/** The built-in theme document. The layout preloads it and the runtime fetches it. */
export const pdlDefaultThemePath = '/vendor/pdl/default-theme.json';

const build = process.env.NEXT_PUBLIC_CAT_CAFE_BUILD_REVISION;

/** The script and style URLs are the same in every build, so they carry the build. */
export function pdlAssetUrl(path: string): string {
  return build ? `${path}?v=${encodeURIComponent(build)}` : path;
}
