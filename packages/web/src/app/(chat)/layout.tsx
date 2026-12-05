import { Suspense } from 'react';
import { AppShell } from '@/components/AppShell';
import { SessionBootstrap } from '@/components/SessionBootstrap';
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
    </>
  );
}
