import { randomString, safeEqual } from './tokens.js'

/** Crockford base32: no I, L, O or U, so the code is easy to read out of a log. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/**
 * One-time code that proves the person claiming a fresh server can read its
 * log. Lives in memory only and is regenerated on every start until claimed.
 */
export class SetupCode {
  private value: string | null

  constructor(value: string | null = randomString(8, ALPHABET)) {
    this.value = value
  }

  /** `XXXX-XXXX`, or null once the server has been claimed. */
  get display(): string | null {
    return this.value ? `${this.value.slice(0, 4)}-${this.value.slice(4)}` : null
  }

  get active(): boolean {
    return this.value !== null
  }

  matches(input: string): boolean {
    if (!this.value) return false
    const normalized = input.toUpperCase().replace(/[\s-]/g, '')
    return safeEqual(normalized, this.value)
  }

  consume(): void {
    this.value = null
  }
}
