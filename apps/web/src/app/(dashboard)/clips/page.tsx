import type { Metadata } from 'next';
import { EmptyState } from '@/components/ui/empty-state';

export const metadata: Metadata = { title: 'Clips' };

export default function ClipsPage() {
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight">Clips</h1>
      <EmptyState title="Clip library is not available yet" description="Generated clips will be listed here once the highlight engine is built." />
    </div>
  );
}
