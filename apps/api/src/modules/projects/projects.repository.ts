import { QueryTypes, type Sequelize } from 'sequelize';
import type { Page, ProjectDto } from '@clipo/shared-types';
import { escapeLike, offsetOf } from '../../common/utils/pagination';
import type { Project } from '../../database/models';

interface Row {
  id: string;
  workspace_id: string;
  name: string;
  description: string | null;
  created_at: Date;
  updated_at: Date;
  video_count: number;
}

const toDto = (r: Row): ProjectDto => ({
  id: r.id,
  workspaceId: r.workspace_id,
  name: r.name,
  description: r.description,
  videoCount: r.video_count,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

// Only fully uploaded videos count; in-progress and failed uploads are not "in" the project yet.
const SELECT = `
  SELECT p.id, p.workspace_id, p.name, p.description, p.created_at, p.updated_at,
         (SELECT count(*) FROM source_videos v
           WHERE v.project_id = p.id AND v.status = 'UPLOADED')::int AS video_count
    FROM projects p`;

/** Every query is scoped by workspace_id: a project id alone never grants access. */
export class ProjectsRepository {
  constructor(
    private readonly model: typeof Project,
    private readonly sequelize: Sequelize,
  ) {}

  async create(input: {
    workspaceId: string;
    name: string;
    description: string | null;
    createdBy: string;
  }): Promise<ProjectDto> {
    const row = await this.model.create({ ...input });
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      name: row.name,
      description: row.description,
      videoCount: 0,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async list(
    workspaceId: string,
    options: { q?: string; page: number; pageSize: number },
  ): Promise<Page<ProjectDto>> {
    const like = options.q ? `%${escapeLike(options.q)}%` : null;
    const replacements = {
      workspaceId,
      like,
      limit: options.pageSize,
      offset: offsetOf(options.page, options.pageSize),
    };
    const where = `WHERE p.workspace_id = :workspaceId AND (:like::text IS NULL OR p.name ILIKE :like::text)`;

    const rows = await this.sequelize.query<Row>(
      `${SELECT} ${where} ORDER BY p.created_at DESC, p.id LIMIT :limit OFFSET :offset`,
      { replacements, type: QueryTypes.SELECT },
    );
    const [{ total }] = await this.sequelize.query<{ total: number }>(
      `SELECT count(*)::int AS total FROM projects p ${where}`,
      { replacements, type: QueryTypes.SELECT },
    ) as [{ total: number }];

    return { items: rows.map(toDto), page: options.page, pageSize: options.pageSize, total };
  }

  async findById(workspaceId: string, projectId: string): Promise<ProjectDto | null> {
    const rows = await this.sequelize.query<Row>(
      `${SELECT} WHERE p.workspace_id = :workspaceId AND p.id = :projectId`,
      { replacements: { workspaceId, projectId }, type: QueryTypes.SELECT },
    );
    return rows[0] ? toDto(rows[0]) : null;
  }

  async update(
    workspaceId: string,
    projectId: string,
    patch: { name?: string; description?: string | null },
  ): Promise<boolean> {
    const [affected] = await this.model.update(patch, { where: { id: projectId, workspaceId } });
    return affected > 0;
  }

  async delete(workspaceId: string, projectId: string): Promise<boolean> {
    return (await this.model.destroy({ where: { id: projectId, workspaceId } })) > 0;
  }
}
