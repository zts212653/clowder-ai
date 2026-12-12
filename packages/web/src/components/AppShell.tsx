'use client';

import dynamic from 'next/dynamic';
import type { FC, ReactNode } from 'react';
import { PdlStartupStatus } from '@/pdl/PdlStartupStatus';
import { prepareChatScripts } from '@/pdl/runtime';

// Evaluate the preloaded classic engine while the host chunk downloads. mountChat observes the same result.
if (process.env.NODE_ENV === 'production' && typeof document !== 'undefined' && document.body) {
  void prepareChatScripts().catch(() => undefined);
}

// Chat binds in the browser. The server only needs the themed startup view.
const PdlAppHost = dynamic(() => import('@/pdl/PdlAppHost').then((module) => module.PdlAppHost), {
  ssr: false,
  loading: PdlStartupStatus,
});

export const AppShell: FC<{ children: ReactNode }> = () => <PdlAppHost />;
