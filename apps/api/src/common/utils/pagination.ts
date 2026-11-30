import { z } from 'zod';

export const paginationQuery = {
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
};

export const offsetOf = (page: number, pageSize: number): number => (page - 1) * pageSize;

/** Escapes LIKE/ILIKE wildcards so user search text is matched literally. */
export const escapeLike = (text: string): string => text.replace(/[\\%_]/g, (c) => `\\${c}`);
