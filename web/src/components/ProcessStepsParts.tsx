import { useEffect, useState } from "react";
import { api, type Message, type ToolEvent, type ToolImage } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { buildMessageTimeline } from "../lib/messageTimeline";
import { openWebLink } from "../lib/openRouter";
import { basenameOf, type ProcessItem } from "../lib/processStepsModel";
import { isToolSnapshot } from "../lib/topicImages";
import { VIEW_CACHE_KEYS, fetchCached, getCached } from "../lib/viewCache";
import { useFileActions } from "../ui/FileContextMenu";
import { RelayImage } from "../ui/RelayImage";

export interface HydratedStepsDetail {
  thinking: string;
  toolEvents: ToolEvent[];
}

const MESSAGE_STEPS_CACHE_MAX = 40;

export function useHydratedMessageSteps(
  topicId: string,
  message: Message,
  needsHydration: boolean,
  groupOpen: boolean,
) {
  const cacheKey = `${VIEW_CACHE_KEYS.messageStepsPrefix}${topicId}:${message.id}`;
  const cached = needsHydration ? getCached<HydratedStepsDetail>(cacheKey) : undefined;
  const [loaded, setLoaded] = useState<{ key: string; detail: HydratedStepsDetail } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [retryTick, setRetryTick] = useState(0);

  const detail = cached ?? (loaded?.key === cacheKey ? loaded.detail : undefined);

  useEffect(() => {
    if (!needsHydration || !groupOpen || detail) {
      setLoading(false);
      setError(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(false);
    void fetchCached<HydratedStepsDetail>(
      cacheKey,
      async () => {
        const res = await api.getMessageSteps(topicId, message.id);
        return { thinking: res.thinking ?? "", toolEvents: res.toolEvents ?? [] };
      },
      {
        bucketPrefix: VIEW_CACHE_KEYS.messageStepsPrefix,
        maxBucketEntries: MESSAGE_STEPS_CACHE_MAX,
        force: retryTick > 0,
      },
    )
      .then((res) => {
        if (!cancelled) {
          setLoaded({ key: cacheKey, detail: res });
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoading(false);
          setError(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [cacheKey, detail, groupOpen, message.id, needsHydration, retryTick, topicId]);

  return { detail, loading, error, retry: () => setRetryTick((n) => n + 1) };
}

export function resolveHydratedBlockEvents(
  message: Message,
  detail: HydratedStepsDetail,
  blockId?: string,
  eventsOverride?: ToolEvent[],
): { thinking: string; toolEvents: ToolEvent[] } {
  if (!blockId && eventsOverride === undefined) {
    return detail;
  }
  if (blockId) {
    const blocks = buildMessageTimeline({
      content: message.content,
      thinking: detail.thinking,
      toolEvents: detail.toolEvents,
      createdAt: message.createdAt,
    });
    const matched = blocks.find((b) => b.kind === "steps" && b.id === blockId);
    if (matched && matched.kind === "steps") {
      return { thinking: detail.thinking, toolEvents: matched.events };
    }
  }
  return detail;
}

export function collectProcessGroupImages(items: ProcessItem[]): ToolImage[] {
  const out: ToolImage[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (item.kind !== "tool" || !item.images || item.images.length === 0) continue;
    for (const img of item.images) {
      if (!img.url || seen.has(img.url)) continue;
      seen.add(img.url);
      out.push(img);
    }
  }
  return out;
}

function ToolImageTile({
  img,
  label,
  onOpenLightbox,
}: {
  img: ToolImage;
  label: string;
  onOpenLightbox?: (img: { src: string; alt?: string; fileRef?: string }) => void;
}) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  const [isSmall, setIsSmall] = useState(false);

  const openImg = () => {
    if (onOpenLightbox) {
      onOpenLightbox({ src: img.url, alt: label, fileRef: img.path });
    } else {
      void openWebLink(img.url, { allowLocalPath: true });
    }
  };
  const tooltip = img.path
    ? L(`${img.path}（点击查看大图）`, `${img.path} (click to zoom)`)
    : L(`${label}（点击查看大图）`, `${label} (click to zoom)`);

  return (
    <button
      type="button"
      className={`ps-media-tile${isSmall ? " is-small" : ""}`}
      title={tooltip}
      aria-label={L(`查看图片 ${label}`, `View image ${label}`)}
      onClick={(e) => {
        e.stopPropagation();
        openImg();
      }}
      onContextMenu={async (e) => {
        if (!fileActions) return;
        let fileRef = img.path;
        if (isToolSnapshot(img.url)) {
          e.preventDefault();
          e.stopPropagation();
          const tile = e.currentTarget;
          fileRef = await api.resolveToolImage(img.url, img.path).then((r) => r.path, () => img.path);
          if (!tile.isConnected) return;
        }
        if (!fileRef) return;
        const downloadUrl = `${img.url}${img.url.includes("?") ? "&" : "?"}download=1`;
        fileActions.openContextMenu(e, {
          fileRef,
          label,
          imageSrc: img.url,
          downloadUrl,
          onOpenLightbox: openImg,
        });
      }}
    >
      <RelayImage
        src={img.url}
        alt={label}
        loading="lazy"
        onLoad={(e) => {
          const el = e.currentTarget;
          if (
            el.naturalWidth > 0 &&
            el.naturalHeight > 0 &&
            el.naturalWidth < 72 &&
            el.naturalHeight < 72
          ) {
            setIsSmall(true);
          }
        }}
      />
      <span className="ps-media-label" aria-hidden="true">
        {label}
      </span>
    </button>
  );
}

export function ToolImageGrid({
  images,
  compact = false,
  onOpenLightbox,
}: {
  images: ToolImage[];
  compact?: boolean;
  onOpenLightbox?: (img: { src: string; alt?: string; fileRef?: string }) => void;
}) {
  const { L } = useI18n();
  if (images.length === 0) return null;
  return (
    <div
      className={`ps-media-strip${images.length === 1 ? " is-single" : ""}${compact ? " is-compact" : ""}`}
    >
      {images.map((img, idx) => {
        const label = img.name || (img.path ? basenameOf(img.path) : L("图片", "Image"));
        return (
          <ToolImageTile
            key={`${img.url}-${idx}`}
            img={img}
            label={label}
            onOpenLightbox={onOpenLightbox}
          />
        );
      })}
    </div>
  );
}
