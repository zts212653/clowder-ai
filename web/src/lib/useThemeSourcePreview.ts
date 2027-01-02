import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useI18n } from "./i18n";
import {
  cancelThemeTryOn,
  getActiveTryOnSourceUrl,
  inspectThemeSource,
  startThemeTryOn,
  subscribeThemeTryOn,
  type ThemeSourceOrigin,
  type ThemeSourcePreview,
} from "./themeTryOn";
import { toast } from "./toast";

export function useThemeSourcePreview(
  sourceUrl: string,
  origin: ThemeSourceOrigin,
  onInvalid?: () => void,
) {
  const { L } = useI18n();
  const [preview, setPreview] = useState<ThemeSourcePreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [starting, setStarting] = useState(false);
  const onInvalidRef = useRef(onInvalid);
  onInvalidRef.current = onInvalid;

  const activeTryOnUrl = useSyncExternalStore(
    subscribeThemeTryOn,
    getActiveTryOnSourceUrl,
    () => null,
  );

  useEffect(() => {
    let active = true;
    setLoading(true);
    setFailed(false);
    setPreview(null);
    void inspectThemeSource(sourceUrl)
      .then((res) => {
        if (!active) return;
        setPreview(res);
        setLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setLoading(false);
        setFailed(true);
        onInvalidRef.current?.();
      });
    return () => {
      active = false;
    };
  }, [sourceUrl]);

  const isTrying = activeTryOnUrl === sourceUrl;

  const handleTryOn = useCallback(async () => {
    if (isTrying) {
      cancelThemeTryOn();
      return;
    }
    if (starting || !preview) return;
    setStarting(true);
    try {
      await startThemeTryOn({ sourceUrl, preview, origin });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : L("无法试穿该主题", "Unable to try on theme"));
    } finally {
      setStarting(false);
    }
  }, [isTrying, starting, preview, sourceUrl, origin, L]);

  return { preview, loading, failed, isTrying, starting, handleTryOn };
}
