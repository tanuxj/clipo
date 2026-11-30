import { getLogger } from '../../common/logger/logger';
import type { AuditLog } from '../../database/models';

export interface AuditEntry {
  workspaceId: string | null;
  actorId: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  /** Never put secrets, tokens, card data or signed URLs here. */
  metadata?: Record<string, unknown>;
}

/** Append-only record of sensitive actions (spec section 13: audit admin and billing operations). */
export class AuditService {
  constructor(private readonly model: typeof AuditLog) {}

  /** Auditing must never break the action being audited, but a failure is logged loudly. */
  async record(entry: AuditEntry): Promise<void> {
    try {
      await this.model.create({
        workspaceId: entry.workspaceId,
        actorId: entry.actorId,
        action: entry.action,
        targetType: entry.targetType ?? null,
        targetId: entry.targetId ?? null,
        metadata: entry.metadata ?? {},
      });
    } catch (err) {
      getLogger().error({ err, action: entry.action }, 'failed to write audit log');
    }
  }
}
