'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useVideoUrl } from './use-videos';

/** Plays the original through a short-lived signed URL. The bucket itself stays private. */
export function VideoPlayer({
  videoId,
  title,
  onClose,
  seek,
}: {
  videoId: string;
  title: string;
  onClose: () => void;
  /** Jump to this time. `nonce` changes on every request so jumping to the same time twice still works. */
  seek?: { seconds: number; nonce: number };
}) {
  const url = useVideoUrl(videoId, true);
  const [playbackFailed, setPlaybackFailed] = useState(false);
  const player = useRef<HTMLVideoElement>(null);
  const pending = useRef<number | null>(null);

  const jump = (seconds: number) => {
    const el = player.current;
    if (!el) return;
    el.currentTime = seconds;
    void el.play().catch(() => undefined); // autoplay can be refused; the position is still set
  };

  useEffect(() => {
    if (!seek) return;
    // The element may not have its metadata yet (the URL is still loading); apply the jump once it does.
    if (player.current && player.current.readyState >= 1) jump(seek.seconds);
    else pending.current = seek.seconds;
  }, [seek?.nonce]);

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
            ref={player}
            controls
            preload="metadata"
            onLoadedMetadata={() => {
              if (pending.current !== null) {
                jump(pending.current);
                pending.current = null;
              }
            }}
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
