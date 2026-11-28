'use client';

import { forwardRef, useImperativeHandle, useState } from 'react';
import { createPortal } from 'react-dom';
import { WorkspacePluginFilePreview } from '@/components/workbench/WorkspacePluginFilePreview';

export const WorkspaceXlsxPreviews = forwardRef<(slots: HTMLElement[]) => void>(
  function WorkspaceXlsxPreviews(_props, ref) {
    const [slots, setSlots] = useState<HTMLElement[]>([]);
    useImperativeHandle(
      ref,
      () => (next) =>
        setSlots((current) =>
          current.length === next.length && current.every((slot, index) => slot === next[index]) ? current : next,
        ),
      [],
    );
    return slots.map((slot) => {
      const { worktreeId, path } = slot.dataset;
      if (!worktreeId || !path) return null;
      return createPortal(
        <div className="flex min-h-[calc(100vh-5*var(--row-h-1))] w-full flex-col">
          <WorkspacePluginFilePreview
            target={{ worktreeId, path }}
            showPluginSettings={false}
            showFileToolbar={false}
            fallback={<p className="p-4 text-sm text-cafe-muted">暂无文件预览。</p>}
          />
        </div>,
        slot,
        JSON.stringify([worktreeId, path]),
      );
    });
  },
);
