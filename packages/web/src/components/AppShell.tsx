'use client';

import dynamic from 'next/dynamic';
import type { FC, ReactNode } from 'react';
import { PdlStartupStatus } from '@/pdl/PdlStartupStatus';
import { prepareChatScripts } from '@/pdl/runtime';

const loadChatHost = () => import('@/pdl/PdlAppHost').then((module) => module.PdlAppHost);

// Start both downloads together. Rendering still waits for the browser and the signed-in session.
if (process.env.NODE_ENV === 'production' && typeof document !== 'undefined' && document.body) {
  void prepareChatScripts().catch(() => undefined);
  void loadChatHost().catch(() => undefined);
}

// Chat binds in the browser. The server only needs the themed startup view.
const PdlAppHost = dynamic(loadChatHost, {
  ssr: false,
  loading: PdlStartupStatus,
});

export const AppShell: FC<{ children: ReactNode }> = () => <PdlAppHost />;
