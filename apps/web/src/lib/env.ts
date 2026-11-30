import { z } from 'zod';

/**
 * Browser-visible configuration only. NEXT_PUBLIC_* values are inlined at build
 * time and are public - never place secrets here.
 *
 * In development the API runs on :4000; in production the web app and API share
 * an origin behind Nginx, so a relative path is used.
 */
const defaultApiUrl = process.env.NODE_ENV === 'development' ? 'http://localhost:4000/api/v1' : '/api/v1';

const schema = z.object({
  NEXT_PUBLIC_API_URL: z.string().min(1),
});

export const env = schema.parse({
  NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL || defaultApiUrl,
});
