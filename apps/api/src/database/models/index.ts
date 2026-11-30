import type { Sequelize } from 'sequelize';
import { associate, type Models } from '../associations';
import { initUser } from './user.model';
import { initWorkspace } from './workspace.model';
import { initWorkspaceMember } from './workspace-member.model';
import { initSession } from './session.model';
import { initOutboxEvent, OutboxEvent } from './outbox-event.model';

export { User } from './user.model';
export { Workspace } from './workspace.model';
export { WorkspaceMember } from './workspace-member.model';
export { Session } from './session.model';
export { OutboxEvent };

let initialised = false;

/** Registers every model and association on the given connection. Idempotent. */
export function initModels(sequelize: Sequelize): Models & { OutboxEvent: typeof OutboxEvent } {
  const models = {
    User: initUser(sequelize),
    Workspace: initWorkspace(sequelize),
    WorkspaceMember: initWorkspaceMember(sequelize),
    Session: initSession(sequelize),
    OutboxEvent: initOutboxEvent(sequelize),
  };
  if (!initialised) {
    associate(models);
    initialised = true;
  }
  return models;
}
