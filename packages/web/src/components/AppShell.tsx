'use client';

import type { FC, ReactNode } from 'react';
import { PdlAppHost } from '@/pdl/PdlAppHost';

export const AppShell: FC<{ children: ReactNode }> = () => (
  <>
    <PdlAppHost />
    {/*
     * Default-UI entry to work topics. It lives outside the PDL frame so it stays
     * reachable with any appearance theme (or none); the page itself consumes only
     * the PDL binding layer.
     */}
    <a
      href="/topics"
      title="工作主题"
      style={{
        position: 'fixed',
        left: 12,
        bottom: 12,
        zIndex: 60,
        padding: '6px 10px',
        borderRadius: 8,
        border: '1px solid var(--line)',
        background: 'var(--bg-raised)',
        color: 'var(--fg)',
        fontSize: 12,
        textDecoration: 'none',
      }}
    >
      工作主题
    </a>
  </>
);
