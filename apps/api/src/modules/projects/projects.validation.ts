import { z } from 'zod';
import { paginationQuery } from '../../common/utils/pagination';

const name = z.string().trim().min(1, 'Name is required').max(120);
const description = z
  .string()
  .trim()
  .max(2000)
  .transform((v) => (v === '' ? null : v))
  .nullable();

export const createProjectBody = z.object({ name, description: description.optional().default(null) });

export const updateProjectBody = z
  .object({ name: name.optional(), description: description.optional() })
  .refine((v) => v.name !== undefined || v.description !== undefined, { message: 'Provide a name or description' });

export const projectParams = z.object({ workspaceId: z.uuid(), projectId: z.uuid() });

export const listProjectsQuery = z.object({
  ...paginationQuery,
  q: z.string().trim().max(120).optional(),
});

export type CreateProjectBody = z.infer<typeof createProjectBody>;
export type UpdateProjectBody = z.infer<typeof updateProjectBody>;
export type ListProjectsQuery = z.infer<typeof listProjectsQuery>;
