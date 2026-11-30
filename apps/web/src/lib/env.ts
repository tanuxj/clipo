import { z } from 'zod';

/**
 * Browser-visible configuration only. NEXT_PUBLIC_* values are inlined at build
 * time and are public - never place secrets here.
 */
const schema = z.object({
  NEXT_PUBLIC_API_URL: z.string().min(1).default('/api/v1'),
});

export const env = schema.parse({
  NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL || undefined,
});
