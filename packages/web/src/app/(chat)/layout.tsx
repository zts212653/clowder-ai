import { Suspense } from 'react';
import { AppShell } from '@/components/AppShell';
import { SessionBootstrap } from '@/components/SessionBootstrap';
import { pdlAssetUrl, pdlDefaultThemePath, pdlScriptSources, pdlStyleSources } from '@/pdl/pdl-assets';
import { PdlStartupStatus } from '@/pdl/PdlStartupStatus';

// The splash can paint before the PDL runtime loads its styles and applies these same preferences.
const startupTheme = `(() => {
  let theme = 'light';
  try {
    theme = JSON.parse(localStorage.getItem('clowder-proto3:tweaks'))?.theme ?? 'light';
  } catch {}
  const root = document.documentElement;
  if (theme === 'system') root.removeAttribute('data-theme');
  else root.dataset.theme = theme === 'dark' ? 'dark' : 'light';
})();`;

export default function ChatLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <script
        id="pdl-startup-theme"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: static pre-paint script, no server or user data interpolation.
        dangerouslySetInnerHTML={{ __html: startupTheme }}
      />
      <SessionBootstrap />
      <Suspense fallback={<PdlStartupStatus />}>
        <AppShell>{children}</AppShell>
      </Suspense>
      {/*
        The production build groups the classic scripts and styles and preloads the theme document.
        These links start every fetch from the first bytes of the HTML, while the Next client chunks
        are still loading; the splash above is already painted. The scripts are only preloaded and
        never rendered as <script>: React-managed script elements can be in the document before they
        have downloaded and executed in order, so runtime.ts always injects the engine itself.
      */}
      <link
        rel="preload"
        as="fetch"
        crossOrigin="anonymous"
        href={pdlAssetUrl(pdlDefaultThemePath)}
        data-pdl-asset="theme"
      />
      {pdlStyleSources.map((path) => (
        <link
          key={path}
          rel="stylesheet"
          href={pdlAssetUrl(path)}
          data-pdl-asset="style"
          data-pdl-path={path}
        />
      ))}
      {pdlScriptSources.map((path) => (
        <link
          key={path}
          rel="preload"
          as="script"
          href={pdlAssetUrl(path)}
          data-pdl-asset="script"
          data-pdl-path={path}
        />
      ))}
    </>
  );
}
