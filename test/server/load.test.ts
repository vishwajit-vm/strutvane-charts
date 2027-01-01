/**
 * Load limits: column selection, the per-actor request budget, the concurrency cap and the
 * default cache TTL.
 */
import { type Connection, runWithTenant } from '@strutvane/framework/database'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  computeMetric,
  DEFAULT_MAX_GROUPS,
  DEFAULT_MAX_ROWS,
  neededColumns,
} from '../../src/server/engine.ts'
import { createChartsHandler, DEFAULT_CACHE_TTL } from '../../src/server/handler.ts'
import {
  createConcurrencyGate,
  createRateLimiter,
  DEFAULT_RATE_LIMIT,
} from '../../src/server/limiter.ts'
import { defineMetric, resolveMetric } from '../../src/server/metric.ts'
import { planRequest } from '../../src/server/request.ts'
import {
  clearTables,
  Invoice,
  openEngine,
  permissions,
  seedInvoices,
  TENANT_A,
  TENANT_B,
  USER,
} from '../support/fixture.ts'
import { call, NOW, result } from '../support/http.ts'
import { OPEN_POLICIES } from '../support/policies.ts'

const revenue = defineMetric({
  name: 'invoices.revenue',
  model: Invoice,
  aggregate: { fn: 'sum', field: 'total' },
  groupBy: [{ field: 'issued_on', interval: 'day' }, 'status', 'customer_id'],
  splitBy: 'paid',
})
const byStatus = defineMetric({
  name: 'invoices.by-status',
  model: Invoice,
  aggregate: 'count',
  groupBy: 'status',
  dateField: false,
})
const total = defineMetric({
  name: 'invoices.total',
  model: Invoice,
  aggregate: 'count',
  dateField: false,
})
const avgDiscount = defineMetric({
  name: 'invoices.discount',
  model: Invoice,
  aggregate: { fn: 'avg', field: 'discount' },
  dateField: false,
})

const NEVER = ['id', 'tenant_id', 'api_token', 'internal_note', 'deleted_at', 'notes']

describe('load limits (sqlite)', () => {
  let connection: Connection
  const ctx = { actor: USER, tenantId: TENANT_A }

  beforeAll(async () => {
    connection = await openEngine('sqlite')
  })
  afterAll(async () => {
    await connection.close()
  })
  beforeEach(async () => {
    await clearTables(connection)
    await seedInvoices(TENANT_A, [
      {
        status: 'paid',
        paid: true,
        total: '10.00',
        discount: 1.5,
        issued_on: '2026-11-17',
        customer_id: 1,
        api_token: 'tok_secret_value', // trufflehog:ignore
        internal_note: 'private remark',
      },
      { status: 'sent', total: '20.00', discount: 2.5, issued_on: '2026-11-18', customer_id: 2 },
    ])
  })

  describe('column selection', () => {
    test('each plan reads exactly the group, the split and the aggregated field', () => {
      const plan = (metric: typeof revenue, query = '') =>
        planRequest(resolveMetric(metric), new URLSearchParams(query), NOW)
      expect(neededColumns(plan(revenue))).toEqual(['issued_on', 'paid', 'total'])
      expect(neededColumns(plan(revenue, 'groupBy=customer_id'))).toEqual([
        'customer_id',
        'paid',
        'total',
      ])
      expect(neededColumns(plan(byStatus))).toEqual(['status'])
      expect(neededColumns(plan(total))).toEqual([])
      expect(neededColumns(plan(avgDiscount))).toEqual(['discount'])
      for (const metric of [revenue, byStatus, total, avgDiscount])
        for (const name of neededColumns(plan(metric))) expect(NEVER).not.toContain(name)
    })

    test('rows are read for those columns only, never serialised whole', async () => {
      const toJSON = vi.spyOn(Invoice.prototype, 'toJSON')
      const answer = await runWithTenant(TENANT_A, () =>
        computeMetric(planRequest(resolveMetric(revenue), new URLSearchParams(), NOW), {
          actor: USER,
          filter: { op: 'true' },
        }),
      )
      expect(toJSON).not.toHaveBeenCalled()
      const days = Object.fromEntries(answer.data.map((point) => [point.key, point.values]))
      expect(days['2026-11-17']).toEqual({ true: 10, false: 0 })
      expect(days['2026-11-18']).toEqual({ true: 0, false: 20 })
      const text = JSON.stringify(answer)
      expect(text).not.toContain('tok_secret_value') // trufflehog:ignore
      expect(text).not.toContain('private remark')
    })

    test('the default group cap is 10,000 and more groups are refused, not truncated', async () => {
      expect(DEFAULT_MAX_GROUPS).toBe(10_000)
      expect(DEFAULT_MAX_ROWS).toBe(20_000)
      const handler = createChartsHandler({
        policies: OPEN_POLICIES,
        metrics: [revenue],
        permissions: permissions(),
        now: () => NOW,
        maxGroups: 1,
        rateLimit: false,
      })
      const answer = await call(handler, '/metrics/invoices.revenue', ctx)
      expect(answer.status).toBe(422)
      expect(answer.body['code']).toBe('payload_too_large')
    })
  })

  describe('request budget', () => {
    test('the 61st request in a minute is 429 with Retry-After; the next window opens again', async () => {
      let now = NOW.getTime()
      const handler = createChartsHandler({
        policies: OPEN_POLICIES,
        metrics: [total],
        permissions: permissions(),
        now: () => new Date(now),
      })
      for (let i = 0; i < DEFAULT_RATE_LIMIT.requests; i += 1)
        expect((await call(handler, '/metrics/invoices.total', ctx)).status).toBe(200)
      const refused = await call(handler, '/metrics/invoices.total', ctx)
      expect(refused.status).toBe(429)
      expect(refused.body['code']).toBe('rate_limited')
      expect(refused.headers.get('retry-after')).toBe('60')
      expect(refused.headers.get('cache-control')).toBe('private, no-store')
      now += 30_000
      expect((await call(handler, '/metrics/invoices.total', ctx)).headers.get('retry-after')).toBe(
        '30',
      )
      now += 30_000
      expect((await call(handler, '/metrics/invoices.total', ctx)).status).toBe(200)
    })

    test('budgets are per actor and per tenant; refusals never cost another actor', async () => {
      const handler = createChartsHandler({
        policies: OPEN_POLICIES,
        metrics: [total],
        permissions: permissions(),
        now: () => NOW,
        rateLimit: { requests: 2, perSeconds: 60 },
      })
      const other = { ...USER, id: '8' }
      for (let i = 0; i < 2; i += 1) await call(handler, '/metrics/invoices.total', ctx)
      expect((await call(handler, '/metrics/invoices.total', ctx)).status).toBe(429)
      expect(
        (await call(handler, '/metrics/invoices.total', { actor: other, tenantId: TENANT_A }))
          .status,
      ).toBe(200)
      expect(
        (await call(handler, '/metrics/invoices.total', { actor: USER, tenantId: TENANT_B }))
          .status,
      ).toBe(200)
    })

    test('a refused permission check does not spend the budget', async () => {
      const handler = createChartsHandler({
        policies: OPEN_POLICIES,
        metrics: [total],
        permissions: permissions({ allow: false }),
        now: () => NOW,
        rateLimit: { requests: 1, perSeconds: 60 },
      })
      for (let i = 0; i < 3; i += 1)
        expect((await call(handler, '/metrics/invoices.total', ctx)).status).toBe(404)
    })
  })

  describe('concurrency', () => {
    test('computations beyond maxConcurrent are refused with 429 while others run', async () => {
      const handler = createChartsHandler({
        policies: OPEN_POLICIES,
        metrics: [revenue],
        permissions: permissions(),
        now: () => NOW,
        rateLimit: false,
        maxConcurrent: 1,
      })
      const answers = await Promise.all(
        [0, 1, 2].map(() => call(handler, '/metrics/invoices.revenue', ctx)),
      )
      const statuses = answers.map((answer) => answer.status).sort()
      expect(statuses[0]).toBe(200)
      expect(statuses).toContain(429)
      const busy = answers.find((answer) => answer.status === 429)
      expect(busy?.headers.get('retry-after')).toBe('1')
      // Every slot is released: a later request runs.
      expect((await call(handler, '/metrics/invoices.revenue', ctx)).status).toBe(200)
    })

    test('a failing computation releases its slot', async () => {
      const handler = createChartsHandler({
        policies: OPEN_POLICIES,
        metrics: [revenue],
        permissions: permissions(),
        now: () => NOW,
        rateLimit: false,
        maxConcurrent: 1,
        maxGroups: 1,
      })
      expect((await call(handler, '/metrics/invoices.revenue', ctx)).status).toBe(422)
      expect((await call(handler, '/metrics/invoices.revenue', ctx)).status).toBe(422)
    })
  })

  describe('cache', () => {
    test('results are cached for 60 seconds by default when a cache is given', async () => {
      const puts: (number | undefined)[] = []
      const store = new Map<string, unknown>()
      const handler = createChartsHandler({
        policies: OPEN_POLICIES,
        metrics: [byStatus],
        permissions: permissions(),
        now: () => NOW,
        rateLimit: false,
        cache: {
          get: async (key) => store.get(key),
          put: async (key, value, ttl) => {
            puts.push(ttl)
            store.set(key, value)
          },
        },
      })
      expect(DEFAULT_CACHE_TTL).toBe(60)
      const first = result(await call(handler, '/metrics/invoices.by-status', ctx))
      await seedInvoices(TENANT_A, [{ status: 'void' }])
      const second = result(await call(handler, '/metrics/invoices.by-status', ctx))
      expect(second).toEqual(first)
      expect(puts).toEqual([60])
    })
  })
})

describe('rate limiter', () => {
  test('fixed windows per key', () => {
    let now = 0
    const limiter = createRateLimiter({ requests: 2, perSeconds: 10 }, () => now)
    expect(limiter.take('a')).toEqual({ allowed: true })
    expect(limiter.take('a')).toEqual({ allowed: true })
    expect(limiter.take('a')).toEqual({ allowed: false, retryAfter: 10 })
    expect(limiter.take('b')).toEqual({ allowed: true })
    now = 9_500
    expect(limiter.take('a')).toEqual({ allowed: false, retryAfter: 1 })
    now = 10_000
    expect(limiter.take('a')).toEqual({ allowed: true })
  })

  test('memory is bounded: expired keys go first, then the oldest', () => {
    let now = 0
    const limiter = createRateLimiter({ requests: 1, perSeconds: 1 }, () => now, 3)
    limiter.take('a')
    limiter.take('b')
    now = 2_000
    limiter.take('c')
    limiter.take('d')
    // a and b expired and were dropped to make room.
    expect(limiter.size).toBe(2)
    limiter.take('e')
    limiter.take('f')
    expect(limiter.size).toBe(3)
    // c (the oldest live key) was dropped, so it starts a fresh window.
    expect(limiter.take('c')).toEqual({ allowed: true })
    expect(limiter.take('f')).toEqual({ allowed: false, retryAfter: 1 })
  })

  test('budgets that are not whole positive numbers fail at boot', () => {
    expect(() => createRateLimiter({ requests: 0, perSeconds: 60 })).toThrow(TypeError)
    expect(() => createRateLimiter({ requests: 5, perSeconds: 1.5 })).toThrow(/whole numbers/)
    expect(() =>
      createChartsHandler({
        policies: OPEN_POLICIES,
        metrics: [],
        permissions: permissions(),
        maxConcurrent: 0,
      }),
    ).toThrow(/maxConcurrent/)
  })

  test('the default clock is the real one', () => {
    expect(createRateLimiter(DEFAULT_RATE_LIMIT).take('x')).toEqual({ allowed: true })
  })
})

describe('concurrency gate', () => {
  test('slots, refusals and idempotent release', () => {
    const gate = createConcurrencyGate(2)
    const one = gate.tryEnter()
    const two = gate.tryEnter()
    expect(gate.tryEnter()).toBeUndefined()
    expect(gate.active).toBe(2)
    one?.()
    one?.()
    expect(gate.active).toBe(1)
    expect(gate.tryEnter()).toBeTypeOf('function')
    two?.()
    expect(gate.active).toBe(1)
  })
})
