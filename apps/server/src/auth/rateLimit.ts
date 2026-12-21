interface Window {
  count: number
  resetAt: number
}

/**
 * Counts events per key in fixed windows. In memory: a restart clears it,
 * which is acceptable for slowing down password and setup-code guessing.
 */
export class FixedWindowLimiter {
  private readonly windows = new Map<string, Window>()

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Seconds until `key` may try again, or 0 if it is under the limit. */
  retryAfter(key: string): number {
    const w = this.current(key)
    if (!w || w.count < this.limit) return 0
    return Math.max(1, Math.ceil((w.resetAt - this.now()) / 1000))
  }

  hit(key: string): void {
    const w = this.current(key)
    if (w) {
      w.count += 1
      return
    }
    this.prune()
    this.windows.set(key, { count: 1, resetAt: this.now() + this.windowMs })
  }

  /** Takes back one hit, for an attempt that turned out fine. */
  undo(key: string): void {
    const w = this.current(key)
    if (w && w.count > 0) w.count -= 1
  }

  reset(key: string): void {
    this.windows.delete(key)
  }

  private current(key: string): Window | undefined {
    const w = this.windows.get(key)
    if (!w) return undefined
    if (w.resetAt <= this.now()) {
      this.windows.delete(key)
      return undefined
    }
    return w
  }

  /** Keeps memory bounded when many addresses fail once and never return. */
  private prune(): void {
    if (this.windows.size < 10_000) return
    const t = this.now()
    for (const [k, w] of this.windows) if (w.resetAt <= t) this.windows.delete(k)
  }
}
