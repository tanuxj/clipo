'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { UploadSessionDto } from '@clipo/shared-types';
import { Button } from '@/components/ui/button';
import { formatBytes } from '@/lib/format';
import { uploadApi } from './upload-api';
import { startUpload } from './upload-manager';
import { useUploadStore } from './upload-store';

interface Props {
  workspaceId: string;
  projectId: string;
  projectName: string;
}

/**
 * Uploads the server still holds open that this browser session is not running (for example after a
 * reload). The user re-selects the same file and only the missing parts are sent.
 */
export function InterruptedUploads({ workspaceId, projectId, projectName }: Props) {
  const client = useQueryClient();
  const tracked = useUploadStore((s) => s.items);
  const active = useQuery({
    queryKey: ['uploads', workspaceId, projectId],
    queryFn: () => uploadApi.listActive(workspaceId, projectId),
    refetchOnMount: 'always',
  });
  const discard = useMutation({
    mutationFn: (uploadId: string) => uploadApi.abort(workspaceId, uploadId),
    onSuccess: () => client.invalidateQueries({ queryKey: ['uploads'] }),
  });

  const running = new Set(tracked.filter((t) => t.uploadId && !['done', 'cancelled'].includes(t.status)).map((t) => t.uploadId));
  const interrupted = (active.data ?? []).filter((u) => u.status === 'INITIATED' && !running.has(u.uploadId));
  if (interrupted.length === 0) return null;

  return (
    <section className="space-y-3" aria-label="Interrupted uploads">
      <h2 className="label">Interrupted uploads</h2>
      <ul className="divide-y divide-line rounded-lg border border-line bg-surface">
        {interrupted.map((u) => (
          <Row
            key={u.uploadId}
            session={u}
            onResume={(file) => startUpload({ file, workspaceId, projectId, projectName, uploadId: u.uploadId })}
            onDiscard={() => discard.mutate(u.uploadId)}
          />
        ))}
      </ul>
    </section>
  );
}

function Row({
  session,
  onResume,
  onDiscard,
}: {
  session: UploadSessionDto;
  onResume: (file: File) => void;
  onDiscard: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);

  return (
    <li className="space-y-2 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{session.fileName}</p>
          <p className="text-xs text-muted-foreground">{formatBytes(session.sizeBytes)} · not finished</p>
        </div>
        <div className="flex gap-2">
          <Button size="sm" onClick={() => input.current?.click()}>
            Resume
          </Button>
          <Button size="sm" variant="ghost" onClick={onDiscard}>
            Discard
          </Button>
        </div>
        <input
          ref={input}
          type="file"
          className="sr-only"
          data-testid="resume-input"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (!file) return;
            if (file.name !== session.fileName || file.size !== session.sizeBytes) {
              setError(`Choose the same file: ${session.fileName} (${formatBytes(session.sizeBytes)}).`);
              return;
            }
            setError(null);
            onResume(file);
          }}
        />
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </li>
  );
}
