import { randomUUID } from 'node:crypto';
import { QueryTypes } from 'sequelize';
import { getSequelize } from '../../../database/sequelize';
import { buildTestApp, closeDb, grantPlan, TestClient } from '../../../../test/helpers';
import { BillingRepository } from '../billing.repository';
import { EntitlementsService } from '../entitlements.service';
import { USAGE_METRICS, UsageService } from '../usage.service';

buildTestApp(); // initialises models on the shared connection
const sequelize = getSequelize();
const usage = new UsageService(sequelize, new EntitlementsService(new BillingRepository(sequelize), sequelize));
const METRIC = USAGE_METRICS.PROCESSING_SECONDS;

afterAll(closeDb);

const BASIC_SECONDS = 30 * 60; // Basic: 30 processing minutes
const key = () => `job:${randomUUID()}`;

async function basicWorkspace() {
  const client = await TestClient.register(buildTestApp());
  await grantPlan(client.workspaceId, 'basic');
  return client.workspaceId;
}
const ledgerRows = async (workspaceId: string) =>
  sequelize.query<{ quantity: string }>(`SELECT quantity FROM usage_ledger WHERE workspace_id = :workspaceId`, {
    replacements: { workspaceId },
    type: QueryTypes.SELECT,
  });

describe('reserving', () => {
  it('holds quota before work starts, and counts it against the limit', async () => {
    const ws = await basicWorkspace();
    const r = await usage.reserve({ workspaceId: ws, metric: METRIC, quantity: 600, idempotencyKey: key() });
    expect(r).toMatchObject({ status: 'ACTIVE', reservedQuantity: 600, metric: METRIC });
    const [{ used, reserved }] = [await usage.totals(ws, METRIC, r.periodStart)];
    expect({ used, reserved }).toEqual({ used: 0, reserved: 600 });
  });

  it('refuses work that would exceed the plan, with the numbers that explain it', async () => {
    const ws = await basicWorkspace();
    await usage.reserve({ workspaceId: ws, metric: METRIC, quantity: BASIC_SECONDS - 100, idempotencyKey: key() });
    const err = await usage.reserve({ workspaceId: ws, metric: METRIC, quantity: 200, idempotencyKey: key() }).catch((e) => e);
    expect(err).toMatchObject({ statusCode: 402, code: 'QUOTA_EXCEEDED' });
    expect(err.details).toMatchObject({ metric: METRIC, limit: BASIC_SECONDS, reserved: BASIC_SECONDS - 100, requested: 200 });
  });

  it('allows exactly the remaining quota but not one second more', async () => {
    const ws = await basicWorkspace();
    await usage.reserve({ workspaceId: ws, metric: METRIC, quantity: BASIC_SECONDS - 1, idempotencyKey: key() });
    expect((await usage.reserve({ workspaceId: ws, metric: METRIC, quantity: 1, idempotencyKey: key() })).status).toBe('ACTIVE');
    await expect(usage.reserve({ workspaceId: ws, metric: METRIC, quantity: 1, idempotencyKey: key() })).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
  });

  it('is idempotent: retrying the same job returns the same reservation without holding more', async () => {
    const ws = await basicWorkspace();
    const k = key();
    const a = await usage.reserve({ workspaceId: ws, metric: METRIC, quantity: 900, idempotencyKey: k });
    const b = await usage.reserve({ workspaceId: ws, metric: METRIC, quantity: 900, idempotencyKey: k });
    expect(b.id).toBe(a.id);
    expect((await usage.totals(ws, METRIC, a.periodStart)).reserved).toBe(900);
  });

  it('serialises concurrent reservations: they cannot all squeeze under the same remaining quota', async () => {
    const ws = await basicWorkspace(); // 1800 s available
    const attempts = await Promise.allSettled(
      Array.from({ length: 6 }, () => usage.reserve({ workspaceId: ws, metric: METRIC, quantity: 600, idempotencyKey: key() })),
    );
    const ok = attempts.filter((a) => a.status === 'fulfilled').length;
    const refused = attempts.filter((a) => a.status === 'rejected' && (a.reason as { code?: string }).code === 'QUOTA_EXCEEDED').length;
    expect(ok).toBe(3); // exactly 3 x 600 = 1800
    expect(refused).toBe(3);
    const [{ reserved }] = [await usage.totals(ws, METRIC, new Date((await sequelize.query<{ p: Date }>(`SELECT period_start AS p FROM usage_reservations WHERE workspace_id = :ws LIMIT 1`, { replacements: { ws }, type: QueryTypes.SELECT }))[0]!.p))];
    expect(reserved).toBe(1800);
  });

  it('needs an active subscription and a sane quantity', async () => {
    const stranger = await TestClient.register(buildTestApp());
    await expect(usage.reserve({ workspaceId: stranger.workspaceId, metric: METRIC, quantity: 60, idempotencyKey: key() })).rejects.toMatchObject({ code: 'SUBSCRIPTION_REQUIRED' });
    const ws = await basicWorkspace();
    for (const quantity of [0, -5, 1.5, Number.NaN]) {
      await expect(usage.reserve({ workspaceId: ws, metric: METRIC, quantity, idempotencyKey: key() })).rejects.toMatchObject({ statusCode: 400 });
    }
  });

  it('does not restrict an unlimited plan dimension', async () => {
    const client = await TestClient.register(buildTestApp());
    await sequelize.query(`UPDATE plans SET processing_minutes = NULL WHERE code = 'agency'`);
    try {
      await grantPlan(client.workspaceId, 'agency');
      expect((await usage.reserve({ workspaceId: client.workspaceId, metric: METRIC, quantity: 10_000_000, idempotencyKey: key() })).status).toBe('ACTIVE');
    } finally {
      await sequelize.query(`UPDATE plans SET processing_minutes = 1500 WHERE code = 'agency'`);
    }
  });
});

describe('settling', () => {
  it('records what was really used, once, and returns the unused part of the hold', async () => {
    const ws = await basicWorkspace();
    const r = await usage.reserve({ workspaceId: ws, metric: METRIC, quantity: 1000, idempotencyKey: key() });
    const settled = await usage.settle(ws, r.id, 400); // the job only needed 400 s
    expect(settled).toMatchObject({ status: 'SETTLED', settledQuantity: 400 });
    expect(await usage.totals(ws, METRIC, r.periodStart)).toEqual({ used: 400, reserved: 0 });
    expect((await ledgerRows(ws)).map((l) => Number(l.quantity))).toEqual([400]);
  });

  it('is exactly-once: settling again (a retried job) writes no second ledger entry, even with another number', async () => {
    const ws = await basicWorkspace();
    const r = await usage.reserve({ workspaceId: ws, metric: METRIC, quantity: 500, idempotencyKey: key() });
    await usage.settle(ws, r.id, 300);
    const again = await usage.settle(ws, r.id, 999);
    expect(again.settledQuantity).toBe(300);
    expect(await ledgerRows(ws)).toHaveLength(1);
    expect((await usage.totals(ws, METRIC, r.periodStart)).used).toBe(300);
  });

  it('survives many simultaneous settle calls with exactly one ledger entry', async () => {
    const ws = await basicWorkspace();
    const r = await usage.reserve({ workspaceId: ws, metric: METRIC, quantity: 500, idempotencyKey: key() });
    await Promise.all(Array.from({ length: 8 }, () => usage.settle(ws, r.id, 250)));
    expect(await ledgerRows(ws)).toHaveLength(1);
    expect((await usage.totals(ws, METRIC, r.periodStart)).used).toBe(250);
  });

  it('settled usage keeps counting toward the limit', async () => {
    const ws = await basicWorkspace();
    const r = await usage.reserve({ workspaceId: ws, metric: METRIC, quantity: BASIC_SECONDS, idempotencyKey: key() });
    await usage.settle(ws, r.id, BASIC_SECONDS);
    await expect(usage.reserve({ workspaceId: ws, metric: METRIC, quantity: 1, idempotencyKey: key() })).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
  });

  it('accepts zero usage and rejects nonsense', async () => {
    const ws = await basicWorkspace();
    const r = await usage.reserve({ workspaceId: ws, metric: METRIC, quantity: 100, idempotencyKey: key() });
    await expect(usage.settle(ws, r.id, -1)).rejects.toMatchObject({ statusCode: 400 });
    await expect(usage.settle(ws, r.id, 2.5)).rejects.toMatchObject({ statusCode: 400 });
    expect((await usage.settle(ws, r.id, 0)).settledQuantity).toBe(0);
  });
});

describe('releasing', () => {
  it('frees the hold after a permanent failure, and is idempotent', async () => {
    const ws = await basicWorkspace();
    const r = await usage.reserve({ workspaceId: ws, metric: METRIC, quantity: BASIC_SECONDS, idempotencyKey: key() });
    await expect(usage.reserve({ workspaceId: ws, metric: METRIC, quantity: 60, idempotencyKey: key() })).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });

    expect((await usage.release(ws, r.id)).status).toBe('RELEASED');
    expect((await usage.release(ws, r.id)).status).toBe('RELEASED'); // again: no error, no change
    expect(await usage.totals(ws, METRIC, r.periodStart)).toEqual({ used: 0, reserved: 0 });
    expect(await ledgerRows(ws)).toHaveLength(0); // released work is never billed
    expect((await usage.reserve({ workspaceId: ws, metric: METRIC, quantity: 60, idempotencyKey: key() })).status).toBe('ACTIVE');
  });

  it('cannot release settled work or settle released work', async () => {
    const ws = await basicWorkspace();
    const settled = await usage.reserve({ workspaceId: ws, metric: METRIC, quantity: 100, idempotencyKey: key() });
    await usage.settle(ws, settled.id, 80);
    expect((await usage.release(ws, settled.id)).status).toBe('SETTLED'); // still counted
    expect((await usage.totals(ws, METRIC, settled.periodStart)).used).toBe(80);

    const released = await usage.reserve({ workspaceId: ws, metric: METRIC, quantity: 100, idempotencyKey: key() });
    await usage.release(ws, released.id);
    await expect(usage.settle(ws, released.id, 50)).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe('isolation and periods', () => {
  it("never lets one workspace settle, release or see another's reservation", async () => {
    const a = await basicWorkspace();
    const b = await basicWorkspace();
    const r = await usage.reserve({ workspaceId: a, metric: METRIC, quantity: 100, idempotencyKey: key() });
    await expect(usage.settle(b, r.id, 1)).rejects.toMatchObject({ statusCode: 404 });
    await expect(usage.release(b, r.id)).rejects.toMatchObject({ statusCode: 404 });
    expect((await usage.totals(b, METRIC, r.periodStart)).reserved).toBe(0);
  });

  it('counts usage per billing period: a renewal starts the new period at zero', async () => {
    const ws = await basicWorkspace();
    const first = await usage.reserve({ workspaceId: ws, metric: METRIC, quantity: BASIC_SECONDS, idempotencyKey: key() });
    await usage.settle(ws, first.id, BASIC_SECONDS);
    await expect(usage.reserve({ workspaceId: ws, metric: METRIC, quantity: 60, idempotencyKey: key() })).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });

    // Provider renews: the subscription's period moves forward.
    const nextStart = new Date(Date.now() + 1000);
    await sequelize.query(`UPDATE subscriptions SET current_period_start = :nextStart, current_period_end = :nextEnd WHERE workspace_id = :ws`, {
      replacements: { ws, nextStart, nextEnd: new Date(Date.now() + 30 * 86_400_000) },
    });
    const fresh = await usage.reserve({ workspaceId: ws, metric: METRIC, quantity: 60, idempotencyKey: key() });
    expect(fresh.status).toBe('ACTIVE');
    expect(fresh.periodStart.getTime()).toBe(nextStart.getTime());
  });
});
