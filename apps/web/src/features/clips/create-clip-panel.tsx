'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api-client';
import { useCreateClip } from './use-clips';
import { LookControls, type Look } from './look-controls';

const DEFAULT_LOOK: Look = { aspect: '9:16', fit: 'fill', captions: { enabled: true, preset: 'bold', position: 'bottom' } };

/** Opens under a highlight: pick the look, create the clip, and it is rendered in the background. */
export function CreateClipPanel({ videoId, highlightId, onClose }: { videoId: string; highlightId: string; onClose: () => void }) {
  const [look, setLook] = useState<Look>(DEFAULT_LOOK);
  const create = useCreateClip();
  const error = create.error instanceof ApiError ? create.error.message : create.isError ? 'Could not create the clip. Try again.' : null;

  return (
    <div className="mt-3 space-y-3 rounded-md border border-line bg-muted/40 p-3" data-testid="create-clip-panel">
      {create.isSuccess ? (
        <div className="flex flex-wrap items-center gap-3 text-sm" data-testid="clip-created">
          <span>Clip queued. It is rendering now.</span>
          <Button asChild size="sm" variant="outline">
            <Link href="/clips">Open clips</Link>
          </Button>
          <Button size="sm" variant="ghost" onClick={onClose}>Done</Button>
        </div>
      ) : (
        <>
          <LookControls look={look} onChange={setLook} idPrefix={`create-${highlightId}`} />
          {error && <p role="alert" className="text-sm text-destructive" data-testid="create-clip-error">{error}</p>}
          <div className="flex gap-2">
            <Button size="sm" disabled={create.isPending} onClick={() => create.mutate({ videoId, highlightId, ...look })} data-testid="create-clip-submit">
              {create.isPending ? 'Creating…' : 'Create clip'}
            </Button>
            <Button size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
          </div>
        </>
      )}
    </div>
  );
}
