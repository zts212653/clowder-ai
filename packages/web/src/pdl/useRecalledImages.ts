import { useCallback, useEffect, useRef, useState } from 'react';
import { type ApiSessionIdentity, apiSessionIdentity } from '@/utils/api-session-identity';

/**
 * Puts the images of a recalled message back into the conversation they came from. The message has already left the
 * queue, so images that arrive after the owner moved on are held until that conversation is open again.
 *
 * @param show Adds files to the input on screen.
 */
export function useRecalledImages(threadId: string, session: ApiSessionIdentity, show: (files: File[]) => void) {
  // Recalls can overlap, so each conversation counts its own reads.
  const [reading, setReading] = useState<Record<string, number>>({});
  const held = useRef(new Map<string, File[]>());
  const openThread = useRef(threadId);
  openThread.current = threadId;

  const putBack = useCallback(
    async (read: Promise<File[]>): Promise<void> => {
      setReading((counts) => ({ ...counts, [threadId]: (counts[threadId] ?? 0) + 1 }));
      try {
        const files = await read;
        if (apiSessionIdentity.getSnapshot() !== session) return;
        if (openThread.current === threadId) show(files);
        else held.current.set(threadId, [...(held.current.get(threadId) ?? []), ...files]);
      } finally {
        setReading(({ [threadId]: count = 1, ...others }) =>
          count > 1 ? { ...others, [threadId]: count - 1 } : others,
        );
      }
    },
    [threadId, session, show],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: held images belong to the owner who recalled them
  useEffect(() => {
    const images = held.current;
    return () => images.clear();
  }, [session]);
  // Showing them after the conversation opened keeps them when its saved draft, which lacks them, is restored.
  useEffect(() => {
    const files = held.current.get(threadId);
    if (!files) return;
    held.current.delete(threadId);
    show(files);
  }, [threadId, show]);

  return {
    putBack,
    /** The open conversation is still waiting for images. */
    preparing: !!reading[threadId],
    /** Some conversation has images that are not in its draft yet. */
    unsettled: Object.keys(reading).length > 0 || held.current.size > 0,
  };
}
