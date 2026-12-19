import { Injectable } from '@nestjs/common'

const MAX_RATE_LIMIT_ENTRIES = 10_000

@Injectable()
export class RateLimitService {
  private readonly entries = new Map<string, { count: number; resetAt: number }>()

  constructor() {
    setInterval(() => this.sweep(), 10 * 60_000).unref?.()
  }

  allow(key: string, maximum: number, windowMs: number): boolean {
    const now = Date.now()
    const previous = this.entries.get(key)
    if (!previous || previous.resetAt <= now) {
      if (!previous && this.entries.size >= MAX_RATE_LIMIT_ENTRIES) {
        this.sweep()
        while (this.entries.size >= MAX_RATE_LIMIT_ENTRIES) {
          const oldest = this.entries.keys().next().value
          if (oldest === undefined) break
          this.entries.delete(oldest)
        }
      }
      this.entries.set(key, { count: 1, resetAt: now + windowMs })
      return true
    }
    if (previous.count >= maximum) return false
    previous.count++
    return true
  }

  private sweep() {
    const now = Date.now()
    for (const [key, entry] of this.entries) {
      if (entry.resetAt <= now) this.entries.delete(key)
    }
  }
}
