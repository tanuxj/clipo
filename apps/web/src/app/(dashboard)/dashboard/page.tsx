import type { Metadata } from 'next';
import { EmptyState } from '@/components/ui/empty-state';

export const metadata: Metadata = { title: 'Dashboard' };

export default function DashboardPage() {
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight">Dashboard</h1>
      <EmptyState
        title="No videos yet"
        description="Your projects, videos, clips and usage will appear here once uploads are available. Nothing on this page is sample data."
      />
    </div>
  );
}
