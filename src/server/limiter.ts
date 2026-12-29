/**
 * Load limits for the charts endpoint: a per-actor request budget and a cap on grouped
 * computations running at once.
 *
 * Why: one grouped chart is an aggregate statement over the whole period (up to `maxGroups`
 * groups, or `maxRows` rows where rows are still read). A dashboard that refreshes in a loop, or a
 * script that asks for every interval of every metric, would otherwise keep the database and the
 * event loop busy for everyone. The budget is per actor (and tenant), so one busy user never slows another one down;
 * the concurrency cap protects the process as a whole.
 *
 * Both are in memory, per process: with several app processes each keeps its own count, so the
 * effective budget is `requests × processes`. That is enough to stop a runaway client; a hard,
 * shared quota belongs in the framework's rate-limiter middleware in front of the app.
 *
 * Memory is bounded: at most {@link MAX_TRACKED_KEYS} actors are tracked; expired windows are
 * dropped first, then the oldest entries.
 *
 * @module
 */

/**
 * A request budget: at most `requests` per `perSeconds` seconds.
 *
 * @example
 * const budget: RateLimit = { requests: 60, perSeconds: 60 }
 */
export interface RateLimit {
  readonly requests: number
  readonly perSeconds: number
}

/** The default budget: 60 chart requests per actor per minute (a dashboard of 12 widgets refreshed every 15 s fits). */
export const DEFAULT_RATE_LIMIT: RateLimit = Object.freeze({ requests: 60, perSeconds: 60 })

/** The default number of grouped computations one process runs at the same time. */
export const DEFAULT_MAX_CONCURRENT = 4

/** The most actors one limiter tracks at once. */
export const MAX_TRACKED_KEYS = 10_000

/**
 * The answer of {@link RateLimiter.take}: allowed, or refused with the seconds to wait.
 *
 * @example
 * const verdict = limiter.take('t1|user:7')
 * if (!verdict.allowed) retryAfter = verdict.retryAfter
 */
export type RateVerdict =
  { readonly allowed: true } | { readonly allowed: false; readonly retryAfter: number }

/**
 * A fixed-window counter per key.
 *
 * @example
 * const limiter = createRateLimiter({ requests: 60, perSeconds: 60 })
 */
export interface RateLimiter {
  take(key: string): RateVerdict
  /** How many keys are tracked (for tests and diagnostics). */
  readonly size: number
}

/**
 * Create a rate limiter.
 *
 * @throws TypeError for a budget that isn't whole positive numbers (a boot-time mistake).
 *
 * @example
 * const limiter = createRateLimiter(DEFAULT_RATE_LIMIT, () => Date.now())
 */
export function createRateLimiter(
  limit: RateLimit,
  clock: () => number = Date.now,
  maxKeys: number = MAX_TRACKED_KEYS,
): RateLimiter {
  if (!isWholePositive(limit.requests) || !isWholePositive(limit.perSeconds))
    throw new TypeError(
      'Charts rateLimit must be { requests, perSeconds } with whole numbers of at least 1, e.g. { requests: 60, perSeconds: 60 }.',
    )
  const windowMs = limit.perSeconds * 1000
  const windows = new Map<string, { start: number; count: number }>()

  const makeRoom = (now: number): void => {
    for (const [key, entry] of windows) if (now - entry.start >= windowMs) windows.delete(key)
    // Still full: drop the oldest entries (Map keeps insertion order).
    for (const key of windows.keys()) {
      if (windows.size < maxKeys) break
      windows.delete(key)
    }
  }

  return {
    get size() {
      return windows.size
    },
    take(key) {
      const now = clock()
      let entry = windows.get(key)
      if (entry === undefined || now - entry.start >= windowMs) {
        if (entry !== undefined) windows.delete(key)
        if (windows.size >= maxKeys) makeRoom(now)
        entry = { start: now, count: 0 }
        windows.set(key, entry)
      }
      if (entry.count >= limit.requests)
        return {
          allowed: false,
          retryAfter: Math.max(1, Math.ceil((entry.start + windowMs - now) / 1000)),
        }
      entry.count += 1
      return { allowed: true }
    },
  }
}

/**
 * A cap on work running at once: `tryEnter` either takes a slot or refuses.
 *
 * @example
 * const gate = createConcurrencyGate(4)
 * const release = gate.tryEnter()
 * if (release === undefined) throw busy
 * try { await work() } finally { release() }
 */
export interface ConcurrencyGate {
  tryEnter(): (() => void) | undefined
  readonly active: number
}

/**
 * Create a concurrency gate with `max` slots.
 *
 * @throws TypeError when `max` isn't a whole number of at least 1.
 *
 * @example
 * const gate = createConcurrencyGate(DEFAULT_MAX_CONCURRENT)
 */
export function createConcurrencyGate(max: number): ConcurrencyGate {
  if (!isWholePositive(max))
    throw new TypeError('Charts maxConcurrent must be a whole number of at least 1, e.g. 4.')
  let active = 0
  return {
    get active() {
      return active
    },
    tryEnter() {
      if (active >= max) return undefined
      active += 1
      let released = false
      // Idempotent: a double release never frees a slot that another request holds.
      return () => {
        if (released) return
        released = true
        active -= 1
      }
    },
  }
}

function isWholePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
}
