import { type ReactNode, Suspense } from 'react';
import { AppShell } from '@/components/AppShell';
import { SessionBootstrap } from '@/components/SessionBootstrap';

export type WebShell = 'classic' | 'pdl';
export type DeploymentShellProps = { shell: WebShell; children: ReactNode };

// The public deployment contains only the PDL entry.
export function deploymentWebShell(): WebShell {
  return 'pdl';
}

export function DeploymentRoot({ children }: DeploymentShellProps) {
  return children;
}

export function DeploymentChat({ children }: DeploymentShellProps) {
  return (
    <>
      <SessionBootstrap />
      <Suspense fallback={null}>
        <AppShell>{children}</AppShell>
      </Suspense>
    </>
  );
}
