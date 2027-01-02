import { useEffect, useLayoutEffect, useRef, useState, type ImgHTMLAttributes, type VideoHTMLAttributes } from "react";
import { normalizeAvatarUrl } from "../lib/avatarCatalog";
import { useI18n } from "../lib/i18n";
import { isRelayTunneledMediaPath } from "../lib/mobileSheet";
import { relayClient } from "../lib/relayClient";
import "./RelayImage.css";

/**
 * Resolves a daemon media URL so it works identically in local mode (direct src)
 * and E2EE mobile relay mode (fetched & decrypted via relayClient.acquireBlobUrl).
 */
export function useRelayMediaUrl(
  src: string | undefined | null,
  hostId?: string,
  retry = 0,
  forceTunnel = false,
): {
  resolvedUrl: string;
  loading: boolean;
  failed: boolean;
  error: string | null;
  mimeType: string;
  resized: boolean;
} {
  const needsRelay =
    relayClient.isRemoteMode() &&
    Boolean(src) &&
    (forceTunnel || isRelayTunneledMediaPath(src));
  const activeHostId = needsRelay ? hostId || relayClient.getActiveHostId() : "";
  const [result, setResult] = useState<{
    src: string;
    host: string;
    retry: number;
    url: string;
    error: string | null;
    mimeType: string;
    resized: boolean;
  } | null>(null);
  const current = result?.src === src && result?.host === activeHostId && result.retry === retry ? result : null;

  useLayoutEffect(() => {
    if (!needsRelay || !src) {
      setResult(null);
      return;
    }
    let cancelled = false;
    const lease = relayClient.acquireBlobUrl(src, activeHostId || undefined, retry);
    const apply = (m: { url: string; error: string | null; mimeType: string; resized: boolean }) =>
      setResult({ src, host: activeHostId, retry, ...m });
    if (lease.resolved) {
      apply({ ...lease.resolved, error: null });
    } else {
      void lease.meta
        .then((m) => { if (!cancelled) apply({ ...m, error: null }); })
        .catch((err) => {
          if (!cancelled) {
            const msg = err instanceof Error && err.message.trim() ? err.message.trim() : null;
            apply({ url: "", error: msg, mimeType: "", resized: false });
          }
        });
    }
    return () => {
      cancelled = true;
      lease.release();
    };
  }, [needsRelay, src, activeHostId, retry]);

  if (!needsRelay) {
    return { resolvedUrl: src ?? "", loading: false, failed: false, error: null, mimeType: "", resized: false };
  }
  return {
    resolvedUrl: current?.url ?? "",
    loading: !current,
    failed: current?.url === "",
    error: current?.error ?? null,
    mimeType: current?.mimeType ?? "",
    resized: Boolean(current?.resized),
  };
}

/**
 * Renders an avatar or plugin icon so it works across local desktop, mobile shells,
 * and public-relay mode: normalizes legacy `/avatars/family/*.png`, tunnels `/api/v1/...`,
 * and falls back once to the E2EE tunnel if a `/avatars/...` asset is missing from an older shell.
 */
export function RelayAssetImg({
  src,
  onError,
  onExhausted,
  ...rest
}: ImgHTMLAttributes<HTMLImageElement> & { onExhausted?: () => void }) {
  const normalized = normalizeAvatarUrl(src);
  const [fallbackSrc, setFallbackSrc] = useState("");
  const canTunnelFallback =
    relayClient.isRemoteMode() && normalized.startsWith("/avatars/") && fallbackSrc !== normalized;
  const forceTunnel = normalized.startsWith("/avatars/") && fallbackSrc === normalized;
  const { resolvedUrl, loading, failed } = useRelayMediaUrl(normalized, undefined, 0, forceTunnel);
  const exhaustedRef = useRef(onExhausted);
  exhaustedRef.current = onExhausted;

  useEffect(() => {
    if (failed) exhaustedRef.current?.();
  }, [failed, normalized]);

  if (!normalized || failed || (loading && !resolvedUrl)) return null;
  return (
    <img
      {...rest}
      src={resolvedUrl}
      onError={(e) => {
        if (canTunnelFallback) {
          setFallbackSrc(normalized);
          return;
        }
        onError?.(e);
        exhaustedRef.current?.();
      }}
    />
  );
}

interface RelayImageProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> {
  src?: string;
}

export function RelayImage({ src, alt = "", className = "", ...rest }: RelayImageProps) {
  const { L } = useI18n();
  const { resolvedUrl, loading, failed } = useRelayMediaUrl(src);
  if (failed) {
    const fallbackLabel = alt || L("图片加载失败", "Failed to load image");
    return (
      <span className={`m-img-fallback ${className}`.trim()} role="img" aria-label={fallbackLabel}>
        {fallbackLabel}
      </span>
    );
  }
  if (loading || !resolvedUrl) {
    return <span className={`m-img-skeleton ${className}`.trim()} aria-hidden="true" />;
  }
  return <img src={resolvedUrl} alt={alt} className={className} {...rest} />;
}

interface RelayVideoProps extends Omit<VideoHTMLAttributes<HTMLVideoElement>, "src" | "poster"> {
  src: string;
  poster?: string;
}

export function RelayVideo({ src, poster, controls, playsInline, ...rest }: RelayVideoProps) {
  const { resolvedUrl: resolvedSrc } = useRelayMediaUrl(src);
  const { resolvedUrl: resolvedPoster } = useRelayMediaUrl(poster ?? null);
  return (
    <video
      {...rest}
      src={resolvedSrc || undefined}
      poster={resolvedPoster || undefined}
      controls={controls ?? true}
      playsInline={playsInline ?? true}
    />
  );
}
