'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ProgressBar } from '@/components/ui/progress-bar';
import { formatBytes } from '@/lib/format';
import { cancelUpload, dismissUpload, retryUpload } from './upload-manager';
import { isActiveStatus, useUploadStore, type UploadItem } from './upload-store';

function statusText(item: UploadItem): string {
  switch (item.status) {
    case 'queued':
      return 'Waiting';
    case 'starting':
      return 'Preparing';
    case 'uploading':
      return `${formatBytes(item.uploadedBytes)} of ${formatBytes(item.totalBytes)}`;
    case 'finalizing':
      return 'Verifying file';
    case 'done':
      return 'Uploaded';
    case 'cancelled':
      return 'Cancelled';
    case 'error':
      return item.error ?? 'Failed';
  }
}

function Row({ item }: { item: UploadItem }) {
  const inFlight = isActiveStatus(item.status) || item.status === 'queued';
  return (
    <li className="space-y-2 border-b border-line px-4 py-3 last:border-b-0" data-testid="upload-row" data-status={item.status}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{item.file.name}</p>
          <p className="truncate text-xs text-muted-foreground">{item.projectName}</p>
        </div>
        <div className="flex shrink-0 gap-1">
          {inFlight && (
            <Button size="sm" variant="ghost" onClick={() => void cancelUpload(item.id)}>
              Cancel
            </Button>
          )}
          {item.status === 'error' && (
            <Button size="sm" variant="outline" onClick={() => retryUpload(item.id)}>
              Retry
            </Button>
          )}
          {!inFlight && (
            <Button size="sm" variant="ghost" onClick={() => dismissUpload(item.id)}>
              Dismiss
            </Button>
          )}
        </div>
      </div>
      {(item.status === 'uploading' || item.status === 'finalizing' || item.status === 'starting') && (
        <ProgressBar value={item.uploadedBytes} max={item.totalBytes} />
      )}
      <p
        role={item.status === 'error' ? 'alert' : undefined}
        className={item.status === 'error' ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}
      >
        {statusText(item)}
      </p>
    </li>
  );
}

/** Floating list of this session's uploads. Uploads continue while the user browses other pages. */
export function UploadTray() {
  const items = useUploadStore((s) => s.items);
  const [open, setOpen] = useState(true);
  const active = items.filter((i) => isActiveStatus(i.status) || i.status === 'queued').length;

  // Closing the tab mid-upload loses the bytes in flight (the server keeps finished parts).
  useEffect(() => {
    if (active === 0) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [active]);

  if (items.length === 0) return null;

  return (
    <aside
      aria-label="Uploads"
      className="fixed bottom-4 right-4 z-50 w-[min(24rem,calc(100vw-2rem))] overflow-hidden rounded-xl border border-line bg-surface shadow-lg"
      data-testid="upload-tray"
    >
      <button
        onClick={() => setOpen((o) => !o)}
        className="label flex w-full items-center justify-between border-b border-line px-4 py-3 text-left"
        aria-expanded={open}
      >
        <span>{active > 0 ? `Uploading ${active} file${active > 1 ? 's' : ''}` : 'Uploads'}</span>
        <span aria-hidden>{open ? '–' : '+'}</span>
      </button>
      {open && <ul className="max-h-80 overflow-y-auto">{items.map((i) => <Row key={i.id} item={i} />)}</ul>}
    </aside>
  );
}
