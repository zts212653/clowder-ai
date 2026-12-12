'use client';

import dynamic from 'next/dynamic';
import type { FC, ReactNode } from 'react';
import { PdlStartupStatus } from '@/pdl/PdlStartupStatus';

// Chat binds in the browser. The server only needs the themed startup view.
const PdlAppHost = dynamic(() => import('@/pdl/PdlAppHost').then((module) => module.PdlAppHost), {
  ssr: false,
  loading: PdlStartupStatus,
});

export const AppShell: FC<{ children: ReactNode }> = () => <PdlAppHost />;
