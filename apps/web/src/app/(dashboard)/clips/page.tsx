import type { Metadata } from 'next';
import { ClipsView } from '@/features/clips/clips-view';

export const metadata: Metadata = { title: 'Clips' };

export default function ClipsPage() {
  return (
    <div className="space-y-6">
      <h1 className="display text-4xl">Clips</h1>
      <ClipsView />
    </div>
  );
}
