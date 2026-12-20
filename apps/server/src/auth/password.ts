import { hash, verify } from '@node-rs/argon2'

export const PASSWORD_MIN = 8
/** Upper bound so a huge body can't make hashing expensive. */
export const PASSWORD_MAX = 256

/** Argon2id (the library default) at the OWASP baseline: 19 MiB, 2 passes, 1 lane. */
const OPTIONS = { memoryCost: 19456, timeCost: 2, parallelism: 1 }

export function hashPassword(password: string): Promise<string> {
  return hash(password, OPTIONS)
}

export async function verifyPassword(stored: string, password: string): Promise<boolean> {
  try {
    return await verify(stored, password)
  } catch {
    return false
  }
}

/**
 * Verified against when the account doesn't exist, so a failed sign-in takes
 * the same time whether or not the name is right.
 */
let dummyHash: Promise<string> | undefined
export function dummyPasswordHash(): Promise<string> {
  dummyHash ??= hash('not-a-real-password', OPTIONS)
  return dummyHash
}
