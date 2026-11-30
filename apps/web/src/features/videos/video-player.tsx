'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { useVideoUrl } from './use-videos';

/** Plays the original through a short-lived signed URL. The bucket itself stays private. */
export function VideoPlayer({ videoId, title, onClose }: { videoId: string; title: string; onClose: () => void }) {
  const url = useVideoUrl(videoId, true);
  const [playbackFailed, setPlaybackFailed] = useState(false);

  return (
    <section className="space-y-3 rounded-lg border border-line bg-surface p-4" aria-label={`Preview of ${title}`}>
      <div className="flex items-center justify-between gap-3">
        <h2 className="label truncate">{title}</h2>
        <Button size="sm" variant="ghost" onClick={onClose}>
          Close
        </Button>
      </div>
      {url.isPending && <p className="text-sm text-muted-foreground">Loading preview…</p>}
      {url.isError && <p role="alert" className="text-sm text-destructive">Could not load the preview.</p>}
      {url.data && (
        <>
          <video
            key={url.data.url}
            src={url.data.url}
            controls
            preload="metadata"
            className="aspect-video w-full rounded-md bg-ink"
            onError={() => setPlaybackFailed(true)}
            data-testid="video-player"
          />
          {playbackFailed && (
            <p role="alert" className="text-sm text-destructive">
              Your browser cannot play this file. Download it to open it in another player.
            </p>
          )}
        </>
      )}
    </section>
  );
}
