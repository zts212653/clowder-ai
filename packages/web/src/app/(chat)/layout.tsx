import { Suspense } from 'react';
import { AppShell } from '@/components/AppShell';
import { SessionBootstrap } from '@/components/SessionBootstrap';
import { PdlStartupStatus } from '@/pdl/PdlStartupStatus';

export default function ChatLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <SessionBootstrap />
      <Suspense fallback={<PdlStartupStatus />}>
        <AppShell>{children}</AppShell>
      </Suspense>
    </>
  );
}
