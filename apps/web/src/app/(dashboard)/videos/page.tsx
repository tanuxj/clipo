import type { Metadata } from 'next';
import { EmptyState } from '@/components/ui/empty-state';

export const metadata: Metadata = { title: 'Videos' };

export default function VideosPage() {
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight">Videos</h1>
      <EmptyState title="Video library is not available yet" description="Uploading and browsing source videos ships with the uploads milestone." />
    </div>
  );
}
