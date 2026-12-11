import { Suspense } from 'react';
import { AppShell } from '@/components/AppShell';
import { SessionBootstrap } from '@/components/SessionBootstrap';
import { pdlAssetUrl, pdlScriptSources, pdlStyleSources } from '@/pdl/pdl-assets';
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
        The console engine is ~65 classic scripts and 27 stylesheets. Rendering the tags here lets
        the browser fetch them while the Next client chunks are still loading; the splash above is
        already painted. runtime.ts adopts these tags, so nothing is loaded or executed twice.
      */}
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
        <script key={path} defer src={pdlAssetUrl(path)} data-pdl-asset="script" data-pdl-path={path} />
      ))}
    </>
  );
}
