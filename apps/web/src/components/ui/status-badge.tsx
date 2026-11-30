import { cn } from '@/lib/utils';

const TONES: Record<string, string> = {
  UPLOADED: 'bg-success/15 text-success',
  READY: 'bg-success/15 text-success',
  UPLOADING: 'bg-accent/30 text-foreground',
  FAILED: 'bg-destructive/15 text-destructive',
  CANCELLED: 'bg-muted text-muted-foreground',
};

const LABELS: Record<string, string> = {
  UPLOADED: 'Uploaded',
  UPLOADING: 'Uploading',
  FAILED: 'Failed',
  CANCELLED: 'Cancelled',
};

export function StatusBadge({ status }: { status: string }) {
  return (
    <span className={cn('label inline-block rounded-full px-2.5 py-1', TONES[status] ?? 'bg-muted')}>
      {LABELS[status] ?? status}
    </span>
  );
}
