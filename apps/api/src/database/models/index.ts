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

export type AllModels = Models & { OutboxEvent: typeof OutboxEvent };

// Model.init() resets a model's associations, so a given connection must be
// initialised exactly once. Cached per connection; a new connection re-inits and re-associates.
const registry = new WeakMap<Sequelize, AllModels>();

/** Registers every model and association on the given connection. Idempotent per connection. */
export function initModels(sequelize: Sequelize): AllModels {
  const existing = registry.get(sequelize);
  if (existing) return existing;

  const models: AllModels = {
    User: initUser(sequelize),
    Workspace: initWorkspace(sequelize),
    WorkspaceMember: initWorkspaceMember(sequelize),
    Session: initSession(sequelize),
    OutboxEvent: initOutboxEvent(sequelize),
  };
  associate(models);
  registry.set(sequelize, models);
  return models;
}
