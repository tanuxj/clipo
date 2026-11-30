import type { ReadinessReport } from '@clipo/shared-types';

export interface DependencyCheck {
  name: string;
  /** Resolve if healthy; reject (or throw) if not. */
  check: () => Promise<void>;
  /** Per-check timeout so one hung dependency cannot hang the probe. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 2000;

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class HealthService {
  constructor(private readonly checks: DependencyCheck[]) {}

  /** Liveness: the process is up and the event loop is responsive. No dependencies. */
  live() {
    return { status: 'ok' as const, uptimeSeconds: Math.round(process.uptime()) };
  }

  /** Readiness: every hard dependency is reachable. Errors are summarized, never leaked in detail. */
  async ready(): Promise<ReadinessReport> {
    const entries = await Promise.all(
      this.checks.map(async (c) => {
        const started = Date.now();
        try {
          await withTimeout(c.check(), c.timeoutMs ?? DEFAULT_TIMEOUT_MS);
          return [c.name, { status: 'ok' as const, latencyMs: Date.now() - started }] as const;
        } catch (err) {
          return [
            c.name,
            {
              status: 'fail' as const,
              latencyMs: Date.now() - started,
              error: err instanceof Error && err.message.includes('timed out') ? 'timeout' : 'unavailable',
            },
          ] as const;
        }
      }),
    );
    const checks = Object.fromEntries(entries);
    const allOk = entries.every(([, r]) => r.status === 'ok');
    return { status: allOk ? 'ok' : 'degraded', checks };
  }
}
