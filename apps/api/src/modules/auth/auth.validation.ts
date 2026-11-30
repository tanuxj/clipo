import { z } from 'zod';

const email = z.string().trim().toLowerCase().pipe(z.email('Enter a valid email').max(320));

export const registerBody = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120),
  email,
  // Length over composition rules (NIST 800-63B); the cap bounds hashing cost.
  password: z.string().min(10, 'Use at least 10 characters').max(128),
});

export const loginBody = z.object({
  email,
  password: z.string().min(1, 'Password is required').max(128),
});

export type RegisterBody = z.infer<typeof registerBody>;
export type LoginBody = z.infer<typeof loginBody>;
