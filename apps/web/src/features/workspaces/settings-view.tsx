'use client';

import { useSession } from '@/features/auth/use-auth';
import { useActiveWorkspace, useWorkspaceMembers } from './use-workspaces';

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid gap-1 border-b border-line px-5 py-4 last:border-b-0 sm:grid-cols-[180px_1fr]">
      <dt className="label text-muted-foreground">{label}</dt>
      <dd className="text-sm">{value}</dd>
    </div>
  );
}

export function SettingsView() {
  const { data } = useSession();
  const workspace = useActiveWorkspace();
  const members = useWorkspaceMembers(workspace?.id);

  if (!data || !workspace) return null;

  return (
    <div className="space-y-10">
      <h1 className="display text-4xl">Settings</h1>

      <section className="space-y-3">
        <h2 className="label">Account</h2>
        <dl className="rounded-lg border border-line bg-surface">
          <Row label="Name" value={data.user.name} />
          <Row label="Email" value={data.user.email} />
        </dl>
      </section>

      <section className="space-y-3">
        <h2 className="label">Workspace</h2>
        <dl className="rounded-lg border border-line bg-surface">
          <Row label="Name" value={workspace.name} />
          <Row label="Your role" value={workspace.role} />
        </dl>
      </section>

      <section className="space-y-3">
        <h2 className="label">Members</h2>
        <div className="overflow-x-auto rounded-lg border border-line bg-surface">
          {members.isPending && <p className="p-5 text-sm text-muted-foreground">Loading members…</p>}
          {members.isError && <p className="p-5 text-sm text-destructive">Could not load members.</p>}
          {members.data && (
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-line">
                  <th className="label px-5 py-3 font-medium text-muted-foreground">Name</th>
                  <th className="label px-5 py-3 font-medium text-muted-foreground">Email</th>
                  <th className="label px-5 py-3 font-medium text-muted-foreground">Role</th>
                </tr>
              </thead>
              <tbody>
                {members.data.map((m) => (
                  <tr key={m.userId} className="border-b border-line last:border-b-0">
                    <td className="px-5 py-3">{m.name}</td>
                    <td className="px-5 py-3 text-muted-foreground">{m.email}</td>
                    <td className="label px-5 py-3">{m.role}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <p className="text-xs text-muted-foreground">Inviting teammates arrives in a later phase.</p>
      </section>
    </div>
  );
}
