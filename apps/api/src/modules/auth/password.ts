import { hash, verify } from '@node-rs/argon2';

// Argon2id (the library default) with OWASP-recommended minimum parameters.
const OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export const hashPassword = (password: string): Promise<string> => hash(password, OPTIONS);

export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await verify(passwordHash, password);
  } catch {
    // Malformed hash must behave like a wrong password, never a 500.
    return false;
  }
}

let dummyHash: Promise<string> | undefined;

/**
 * Burns the same CPU as a real verification so that "unknown email" and "wrong
 * password" are indistinguishable by response time.
 */
export async function verifyAgainstDummy(password: string): Promise<void> {
  dummyHash ??= hashPassword('clipo-timing-equalizer');
  await verifyPassword(await dummyHash, password);
}
