'use client';

import { useCallback } from 'react';
import { useCatData } from '@/hooks/useCatData';
import { resolveCatShortName } from '@/lib/cat-display-name';

/** Reactive catId → short familiar name (nickname → displayName), or undefined when the member is unavailable. */
export function useCatShortNameResolver(): (catId: string) => string | undefined {
  const { getCatById } = useCatData({ fetch: false });
  return useCallback((catId: string) => resolveCatShortName(catId, getCatById), [getCatById]);
}
