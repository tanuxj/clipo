import type { ReactNode } from 'react';
import { DashboardShell } from '@/components/layout/dashboard-shell';

// Auth gating is added with the authentication milestone (middleware + session check).
export default function DashboardLayout({ children }: { children: ReactNode }) {
  return <DashboardShell>{children}</DashboardShell>;
}
