import type { Sequelize } from 'sequelize';
import { associate, type Models } from '../associations';
import { initUser } from './user.model';
import { initWorkspace } from './workspace.model';
import { initWorkspaceMember } from './workspace-member.model';
import { initSession } from './session.model';
import { initProject } from './project.model';
import { initSourceVideo } from './source-video.model';
import { initVideoUpload } from './video-upload.model';
import { initBillingModels } from './billing.models';
import { initOutboxEvent, OutboxEvent } from './outbox-event.model';

export { User } from './user.model';
export { Workspace } from './workspace.model';
export { WorkspaceMember } from './workspace-member.model';
export { Session } from './session.model';
export { Project } from './project.model';
export { SourceVideo } from './source-video.model';
export { VideoUpload } from './video-upload.model';
export * from './billing.models';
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
    Project: initProject(sequelize),
    SourceVideo: initSourceVideo(sequelize),
    VideoUpload: initVideoUpload(sequelize),
    OutboxEvent: initOutboxEvent(sequelize),
    ...initBillingModels(sequelize),
  };
  associate(models);
  registry.set(sequelize, models);
  return models;
}
