import { useRef, useState } from 'react';
import { ArtworkActions } from './ArtworkActions';
import { ArtworkGalleryArrows } from './ArtworkGalleryNavigation';
import { ArtworkPreviewVideo } from './ArtworkPreviewVideo';
import type { ArtworkGallery } from './artwork-gallery';
import { ContentMediaElement } from './ContentMediaElement';
import { ImageViewportControls } from './ImageViewportControls';
import viewportStyles from './image-viewport-controls.module.css';
import { useArtworkViewport } from './useArtworkViewport';
/** Unadmitted/remote previews have presentation controls, never a fabricated review or Chat sender. */
export function ArtworkPreviewMedia({
  url,
  title,
  video,
  gallery,
  onError,
}: {
  url: string;
  title: string;
  video: boolean;
  gallery?: ArtworkGallery;
  onError?: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const viewport = useArtworkViewport(
    root,
    size,
    1,
    false,
    (gallery?.items.length ?? 0) > 1,
    video ? undefined : { mode: 'view', identity: url },
  );
  return (
    <div
      ref={root}
      data-image-viewport={video ? undefined : ''}
      data-chat-background-layer="opaque"
      className={`relative flex min-h-0 flex-1 items-center justify-center overflow-hidden ${video ? '' : viewportStyles.viewport}`}
      {...viewport.handlers}
    >
      <ArtworkActions
        root={root}
        src={url}
        originalUrl={url}
        filename={title}
        width={size.width}
        height={size.height}
        mediaType={video ? 'video' : 'image'}
        viewport={viewport}
      />
      {video ? (
        <ArtworkPreviewVideo url={url} stageStyle={viewport.stageStyle} onSize={setSize} onError={onError} />
      ) : (
        <ContentMediaElement
          kind="image"
          src={url}
          title={title}
          style={{ ...viewport.stageStyle, maxWidth: 'none', maxHeight: 'none' }}
          className="object-contain"
          onError={onError}
          onLoad={(event) =>
            setSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })
          }
        />
      )}
      {gallery ? <ArtworkGalleryArrows gallery={gallery} /> : null}
      {!video ? <ImageViewportControls viewport={viewport} /> : null}
    </div>
  );
}
