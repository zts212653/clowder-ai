'use client';

import { useEffect } from 'react';
import { ensureApiSession } from '@/utils/api-client';

export function SessionBootstrap() {
  useEffect(() => {
    void ensureApiSession().catch(() => {});
  }, []);
  return null;
}
