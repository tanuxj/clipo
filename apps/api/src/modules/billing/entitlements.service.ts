import { QueryTypes, type Sequelize } from 'sequelize';
import { AppError } from '../../common/errors';
import type { BillingRepository } from './billing.repository';
import { ENTITLED_STATUSES, type PlanRecord, type SubscriptionRecord } from './billing.types';

/** Paid access continues briefly after the paid period ends, covering a delayed renewal webhook. */
const PERIOD_GRACE_MS = 3 * 24 * 3_600_000;
const GIB = 1024 ** 3;

export interface Entitlement {
  entitled: boolean;
  reason: 'NO_SUBSCRIPTION' | 'SUBSCRIPTION_INACTIVE' | null;
  plan: PlanRecord | null;
  subscription: SubscriptionRecord | null;
  /** The billing period usage is counted against. */
  periodStart: Date | null;
  periodEnd: Date | null;
}

export interface WorkspaceCounts {
  projects: number;
  storageBytes: number;
  teamMembers: number;
}

/**
 * Answers "may this workspace do paid things right now, and within what limits?". The answer is derived from
 * the subscription row that webhooks maintain, never from anything the browser says. There is no free plan:
 * a workspace without an active subscription cannot create projects or upload.
 */
export class EntitlementsService {
  constructor(
    private readonly billing: BillingRepository,
    private readonly sequelize: Sequelize,
  ) {}

  async get(workspaceId: string): Promise<Entitlement> {
    const subscription = await this.billing.findCurrentSubscription(workspaceId);
    if (!subscription) {
      return { entitled: false, reason: 'NO_SUBSCRIPTION', plan: null, subscription: null, periodStart: null, periodEnd: null };
    }
    const plan = await this.billing.findPlanById(subscription.planId);
    const withinPeriod =
      !subscription.currentPeriodEnd || Date.now() < subscription.currentPeriodEnd.getTime() + PERIOD_GRACE_MS;
    const entitled = ENTITLED_STATUSES.includes(subscription.status) && withinPeriod;
    return {
      entitled,
      reason: entitled ? null : 'SUBSCRIPTION_INACTIVE',
      plan,
      subscription,
      periodStart: subscription.currentPeriodStart ?? subscription.createdAt,
      periodEnd: subscription.currentPeriodEnd,
    };
  }

  async counts(workspaceId: string): Promise<WorkspaceCounts> {
    const [row] = await this.sequelize.query<{ projects: number; storage: string; members: number }>(
      `SELECT (SELECT count(*) FROM projects WHERE workspace_id = :workspaceId)::int AS projects,
              (SELECT COALESCE(SUM(size_bytes), 0) FROM source_videos
                WHERE workspace_id = :workspaceId AND status IN ('UPLOADING','UPLOADED')) AS storage,
              (SELECT count(*) FROM workspace_members WHERE workspace_id = :workspaceId)::int AS members`,
      { replacements: { workspaceId }, type: QueryTypes.SELECT },
    );
    return { projects: row?.projects ?? 0, storageBytes: Number(row?.storage ?? 0), teamMembers: row?.members ?? 0 };
  }

  /** Throws 402 unless the workspace currently has an active plan. Returns it for further limit checks. */
  async assertEntitled(workspaceId: string): Promise<Entitlement & { plan: PlanRecord }> {
    const ent = await this.get(workspaceId);
    if (!ent.entitled || !ent.plan) {
      throw new AppError(402, 'SUBSCRIPTION_REQUIRED', 'An active plan is required to do this. Choose a plan in Billing.', {
        details: { reason: ent.reason },
      });
    }
    return ent as Entitlement & { plan: PlanRecord };
  }

  async assertCanCreateProject(workspaceId: string): Promise<void> {
    const { plan } = await this.assertEntitled(workspaceId);
    const limit = plan.limits.projects;
    if (limit === null) return;
    const { projects } = await this.counts(workspaceId);
    if (projects >= limit) {
      throw new AppError(402, 'QUOTA_EXCEEDED', `Your ${plan.name} plan allows ${limit} project${limit === 1 ? '' : 's'}. Upgrade to add more.`, {
        details: { metric: 'projects', limit, used: projects },
      });
    }
  }

  async assertStorageAvailable(workspaceId: string, additionalBytes: number): Promise<void> {
    const { plan } = await this.assertEntitled(workspaceId);
    const limitGb = plan.limits.storageGb;
    if (limitGb === null) return;
    const { storageBytes } = await this.counts(workspaceId);
    if (storageBytes + additionalBytes > limitGb * GIB) {
      throw new AppError(402, 'QUOTA_EXCEEDED', `This upload would exceed the ${limitGb} GB of storage in your ${plan.name} plan.`, {
        details: { metric: 'storageBytes', limit: limitGb * GIB, used: storageBytes, requested: additionalBytes },
      });
    }
  }

  /** Why a workspace cannot move to `target` right now (usage above the smaller plan's limits). Empty = fine. */
  async downgradeBlockers(workspaceId: string, target: PlanRecord): Promise<string[]> {
    const counts = await this.counts(workspaceId);
    const problems: string[] = [];
    const { projects, storageGb, teamMembers } = target.limits;
    if (projects !== null && counts.projects > projects) problems.push(`You have ${counts.projects} projects; ${target.name} allows ${projects}.`);
    if (storageGb !== null && counts.storageBytes > storageGb * GIB) problems.push(`You store more than ${storageGb} GB; ${target.name} allows ${storageGb} GB.`);
    if (teamMembers !== null && counts.teamMembers > teamMembers) problems.push(`You have ${counts.teamMembers} team members; ${target.name} allows ${teamMembers}.`);
    return problems;
  }
}
