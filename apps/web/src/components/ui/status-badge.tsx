import { cn } from '@/lib/utils';

type Tone = 'good' | 'busy' | 'warn' | 'bad' | 'neutral';

const TONE_CLASS: Record<Tone, string> = {
  good: 'bg-success/15 text-success',
  busy: 'bg-accent/30 text-foreground',
  warn: 'bg-accent/50 text-foreground',
  bad: 'bg-destructive/15 text-destructive',
  neutral: 'bg-muted text-muted-foreground',
};

/** One vocabulary for every status chip in the app: video, upload, subscription and payment states. */
const STATUSES: Record<string, { label: string; tone: Tone }> = {
  // videos
  UPLOADED: { label: 'Uploaded', tone: 'good' },
  UPLOADING: { label: 'Uploading', tone: 'busy' },
  FAILED: { label: 'Failed', tone: 'bad' },
  CANCELLED: { label: 'Cancelled', tone: 'neutral' },
  READY: { label: 'Ready', tone: 'good' },
  // processing pipeline
  NOT_STARTED: { label: 'Not started', tone: 'neutral' },
  QUEUED: { label: 'Queued', tone: 'busy' },
  RETRYING: { label: 'Retrying', tone: 'warn' },
  WAITING: { label: 'Waiting', tone: 'neutral' },
  COMPLETED: { label: 'Done', tone: 'good' },
  // subscriptions
  ACTIVE: { label: 'Active', tone: 'good' },
  PENDING: { label: 'Pending', tone: 'busy' },
  PAST_DUE: { label: 'Past due', tone: 'warn' },
  ON_HOLD: { label: 'On hold', tone: 'bad' },
  PAUSED: { label: 'Paused', tone: 'neutral' },
  EXPIRED: { label: 'Expired', tone: 'neutral' },
  // payments
  SUCCEEDED: { label: 'Paid', tone: 'good' },
  PROCESSING: { label: 'Processing', tone: 'busy' },
};

export function StatusBadge({ status }: { status: string }) {
  const known = STATUSES[status];
  return (
    <span className={cn('label inline-block rounded-full px-2.5 py-1', TONE_CLASS[known?.tone ?? 'neutral'])}>
      {known?.label ?? status}
    </span>
  );
}
