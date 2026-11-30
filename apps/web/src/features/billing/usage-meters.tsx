import type { BillingOverviewDto, UsageMeterDto } from '@clipo/shared-types';
import { ProgressBar } from '@/components/ui/progress-bar';
import { formatBytes } from '@/lib/format';

function Meter({ label, meter, format, noPlan }: { label: string; meter: UsageMeterDto; format: (n: number) => string; noPlan: boolean }) {
  const limitText = noPlan ? 'no plan' : meter.limit === null ? 'unlimited' : format(meter.limit);
  return (
    <div className="space-y-2 border-b border-line p-5 last:border-b-0 sm:border-b-0 sm:border-r sm:last:border-r-0" data-testid={`meter-${label.toLowerCase().replace(/\s+/g, '-')}`}>
      <p className="label text-muted-foreground">{label}</p>
      <p className="text-2xl font-medium tabular-nums">
        {format(meter.used)} <span className="text-sm font-normal text-muted-foreground">of {limitText}</span>
      </p>
      {meter.limit !== null && !noPlan && <ProgressBar value={meter.used + meter.reserved} max={meter.limit} />}
      {meter.reserved > 0 && <p className="text-xs text-muted-foreground">{format(meter.reserved)} reserved for work in progress</p>}
    </div>
  );
}

/** Real counts from the API for the current billing period; nothing here is estimated or sample data. */
export function UsageMeters({ usage, noPlan }: { usage: BillingOverviewDto['usage']; noPlan: boolean }) {
  const minutes = (n: number) => `${n.toLocaleString(undefined, { maximumFractionDigits: 1 })} min`;
  const count = (n: number) => n.toLocaleString();
  return (
    <div className="grid overflow-hidden rounded-lg border border-line bg-surface sm:grid-cols-2 lg:grid-cols-4">
      <Meter label="Processing" meter={usage.processingMinutes} format={minutes} noPlan={noPlan} />
      <Meter label="Projects" meter={usage.projects} format={count} noPlan={noPlan} />
      <Meter label="Storage" meter={usage.storageBytes} format={formatBytes} noPlan={noPlan} />
      <Meter label="Team members" meter={usage.teamMembers} format={count} noPlan={noPlan} />
    </div>
  );
}
