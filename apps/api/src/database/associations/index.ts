import type { User } from '../models/user.model';
import type { Workspace } from '../models/workspace.model';
import type { WorkspaceMember } from '../models/workspace-member.model';
import type { Session } from '../models/session.model';
import type { Project } from '../models/project.model';
import type { SourceVideo } from '../models/source-video.model';
import type { VideoUpload } from '../models/video-upload.model';

export interface Models {
  User: typeof User;
  Workspace: typeof Workspace;
  WorkspaceMember: typeof WorkspaceMember;
  Session: typeof Session;
  Project: typeof Project;
  SourceVideo: typeof SourceVideo;
  VideoUpload: typeof VideoUpload;
}

/** Explicit associations. Foreign keys live in the migrations; these mirror them. */
export function associate(m: Models): void {
  m.User.hasMany(m.Session, { foreignKey: 'userId', as: 'sessions', onDelete: 'CASCADE' });
  m.Session.belongsTo(m.User, { foreignKey: 'userId', as: 'user' });

  m.User.hasMany(m.Workspace, { foreignKey: 'ownerId', as: 'ownedWorkspaces' });
  m.Workspace.belongsTo(m.User, { foreignKey: 'ownerId', as: 'owner' });

  m.Workspace.hasMany(m.WorkspaceMember, { foreignKey: 'workspaceId', as: 'members', onDelete: 'CASCADE' });
  m.WorkspaceMember.belongsTo(m.Workspace, { foreignKey: 'workspaceId', as: 'workspace' });

  m.User.hasMany(m.WorkspaceMember, { foreignKey: 'userId', as: 'memberships', onDelete: 'CASCADE' });
  m.WorkspaceMember.belongsTo(m.User, { foreignKey: 'userId', as: 'user' });

  m.Workspace.hasMany(m.Project, { foreignKey: 'workspaceId', as: 'projects', onDelete: 'CASCADE' });
  m.Project.belongsTo(m.Workspace, { foreignKey: 'workspaceId', as: 'workspace' });

  m.Project.hasMany(m.SourceVideo, { foreignKey: 'projectId', as: 'videos', onDelete: 'CASCADE' });
  m.SourceVideo.belongsTo(m.Project, { foreignKey: 'projectId', as: 'project' });

  m.SourceVideo.hasOne(m.VideoUpload, { foreignKey: 'sourceVideoId', as: 'upload', onDelete: 'CASCADE' });
  m.VideoUpload.belongsTo(m.SourceVideo, { foreignKey: 'sourceVideoId', as: 'video' });
}
