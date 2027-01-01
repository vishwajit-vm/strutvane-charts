/**
 * The SQL aggregate path's edges:
 * - **the row path**: a `sum`/`avg` of a decimal with more digits than SQLite can sum exactly is
 *   refused by the framework (`not_aggregatable`), so charts reads the rows as before (bounded by
 *   `maxRows`); PostgreSQL aggregates the same metric in SQL; both answer what 0.1.3 answered;
 * - **cancellation**: the request's signal reaches the builder (`withSignal`), and an aborted
 *   signal stops the computation with the framework's `QueryAbortedError`;
 * - **limits**: `maxGroups` is checked at boot; `aggregate_too_many_groups` is a 422;
 * - **partials**: `Accumulator.fromPartial` refuses values in an unexpected format.
 */
import {
  Builder,
  type Connection,
  QueryAbortedError,
  registerSchema,
  runWithTenant,
} from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { computeMetric, groupsByCollation, MAX_GROUPS_LIMIT } from '../../src/server/engine.ts'
import { createChartsHandler } from '../../src/server/handler.ts'
import { defineMetric, resolveMetric } from '../../src/server/metric.ts'
import { Accumulator } from '../../src/server/numbers.ts'
import { planRequest } from '../../src/server/request.ts'
import {
  ENGINES,
  Invoice,
  Ledger,
  openEngine,
  Post,
  permissions,
  seedInvoices,
  snapshot,
  TENANT_A,
  USER,
} from '../support/fixture.ts'
import { call, NOW } from '../support/http.ts'
import { computeMetric as legacyComputeMetric } from '../support/legacy-engine.ts'
import { OPEN_POLICIES } from '../support/policies.ts'

const ledgerMetrics = (['sum', 'avg', 'min', 'max'] as const).map((fn) =>
  defineMetric({
    name: `ledger.${fn}`,
    model: Ledger,
    aggregate: { fn, field: 'amount' },
    groupBy: ['kind', { field: 'booked_on', interval: 'week' }],
    dateField: 'booked_on',
  }),
)
const RANGE = 'from=2026-10-01&to=2026-12-01'
const OPEN = { actor: USER, filter: { op: 'true' } } as const

describe.each(ENGINES)('the row path for big decimals (%s)', (engine) => {
  let connection: Connection

  beforeAll(async () => {
    connection = await openEngine(engine)
    await runWithTenant(TENANT_A, async () => {
      const amounts = ['1234567890123.45', '0.10', '0.20', null, '-5.55', '999999999999.99']
      for (const [index, amount] of amounts.entries())
        await Ledger.forceCreate({
          kind: index % 2 === 0 ? 'in' : 'out',
          amount,
          booked_on: `2026-11-${String(2 + index * 3).padStart(2, '0')}`,
        })
    })
  })
  afterAll(async () => {
    await connection.close()
  })

  test('every function answers what 0.1.3 answered; sum and avg read rows only on SQLite', async () => {
    for (const metric of ledgerMetrics)
      for (const query of [`groupBy=kind&${RANGE}`, `groupBy=booked_on&${RANGE}`]) {
        const get = vi.spyOn(Builder.prototype, 'get')
        try {
          const plan = planRequest(resolveMetric(metric), new URLSearchParams(query), NOW)
          const [now, before] = await runWithTenant(TENANT_A, async () => [
            await computeMetric(plan, OPEN),
            await legacyComputeMetric(plan, OPEN),
          ])
          expect(now, `${metric.name}?${query}`).toEqual(before)
          // The legacy engine reads rows once; the new one only on SQLite's exact sums.
          const rowReads = engine === 'sqlite' && /\.(sum|avg)$/.test(metric.name) ? 2 : 1
          expect(get).toHaveBeenCalledTimes(rowReads)
        } finally {
          get.mockRestore()
        }
      }
  })

  test.runIf(engine === 'sqlite')('the row path still refuses more than maxRows', async () => {
    const [sum] = ledgerMetrics
    if (sum === undefined) throw new Error('no ledger metric')
    const plan = planRequest(resolveMetric(sum), new URLSearchParams(RANGE), NOW)
    await expect(
      runWithTenant(TENANT_A, () => computeMetric(plan, { ...OPEN, maxRows: 2 })),
    ).rejects.toMatchObject({ code: 'payload_too_large' })
  })
})

describe('cancellation and limits (sqlite)', () => {
  let connection: Connection
  const byStatus = defineMetric({
    name: 'invoices.by-status',
    model: Invoice,
    aggregate: { fn: 'sum', field: 'total' },
    groupBy: 'status',
    dateField: false,
  })
  const count = defineMetric({
    name: 'invoices.count',
    model: Invoice,
    aggregate: 'count',
    dateField: false,
  })

  beforeAll(async () => {
    connection = await openEngine('sqlite')
    await seedInvoices(TENANT_A, [
      { status: 'paid', total: '10.00' },
      { status: 'sent', total: '2.50' },
      { status: 'draft', total: null },
    ])
  })
  afterAll(async () => {
    await connection.close()
  })

  test('an aborted signal stops grouped and ungrouped computations', async () => {
    const controller = new AbortController()
    controller.abort()
    for (const metric of [byStatus, count]) {
      const plan = planRequest(resolveMetric(metric), new URLSearchParams(), NOW)
      const error = await runWithTenant(TENANT_A, () =>
        computeMetric(plan, { ...OPEN, signal: controller.signal }),
      ).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(QueryAbortedError)
    }
  })

  test("the handler passes the request's signal to the builder", async () => {
    const withSignal = vi.spyOn(Builder.prototype, 'withSignal')
    try {
      const handler = createChartsHandler({
        policies: OPEN_POLICIES,
        metrics: [byStatus],
        permissions: permissions(),
        now: () => NOW,
        rateLimit: false,
      })
      const answer = await call(handler, '/metrics/invoices.by-status', {
        actor: USER,
        tenantId: TENANT_A,
      })
      expect(answer.status).toBe(200)
      expect(withSignal).toHaveBeenCalledTimes(1)
      expect(withSignal.mock.calls[0]?.[0]).toBeInstanceOf(AbortSignal)
    } finally {
      withSignal.mockRestore()
    }
  })

  test('maxGroups outside the framework bounds fails at boot', () => {
    for (const maxGroups of [0, -1, 1.5, MAX_GROUPS_LIMIT + 1, Number.NaN])
      expect(
        () =>
          createChartsHandler({
            policies: OPEN_POLICIES,
            metrics: [byStatus],
            permissions: permissions(),
            maxGroups,
          }),
        String(maxGroups),
      ).toThrow(/maxGroups must be a whole number from 1 to 1000000/)
    expect(() =>
      createChartsHandler({
        policies: OPEN_POLICIES,
        metrics: [byStatus],
        permissions: permissions(),
        maxGroups: MAX_GROUPS_LIMIT,
      }),
    ).not.toThrow()
  })

  test('too many groups is a 422 payload_too_large with the catalog message', async () => {
    const handler = createChartsHandler({
      policies: OPEN_POLICIES,
      metrics: [byStatus],
      permissions: permissions(),
      now: () => NOW,
      rateLimit: false,
      maxGroups: 2,
    })
    const answer = await call(handler, '/metrics/invoices.by-status', {
      actor: USER,
      tenantId: TENANT_A,
    })
    expect(answer.status).toBe(422)
    expect(answer.body['code']).toBe('payload_too_large')
    expect(answer.body['detail']).toMatch(/too many/)
  })
})

describe('string groups follow the stored value, not the collation', () => {
  const byName = defineMetric({
    name: 'posts.by-name',
    model: Post,
    aggregate: 'count',
    groupBy: ['name', 'published'],
    dateField: false,
  })
  beforeAll(() => {
    registerSchema(snapshot)
  })
  const on = (dialect: string, query: string): boolean => {
    const real = Post.connection
    const connection = vi
      .spyOn(Post, 'connection')
      .mockReturnValue({ grammar: { dialect } } as unknown as ReturnType<typeof real>)
    try {
      return groupsByCollation(planRequest(resolveMetric(byName), new URLSearchParams(query), NOW))
    } finally {
      connection.mockRestore()
    }
  }

  test('only a string group on MySQL or MariaDB reads rows', () => {
    expect(on('mysql', '')).toBe(true)
    expect(on('mariadb', '')).toBe(true)
    expect(on('postgres', '')).toBe(false)
    expect(on('sqlite', '')).toBe(false)
    expect(on('mysql', 'groupBy=published')).toBe(false)
  })
})

describe('Accumulator.fromPartial', () => {
  test('converts exactly like add() and refuses values in an unexpected format', () => {
    const fromRows = new Accumulator(2)
    for (const value of ['1.25', '2.50', null]) fromRows.add(value)
    const fromSql = Accumulator.fromPartial(2, false, {
      rows: 3,
      count: 2,
      sum: '3.75',
      min: '1.25',
      max: '2.50',
    })
    expect([fromSql.rows, fromSql.count, fromSql.sum(), fromSql.avg()]).toEqual([
      fromRows.rows,
      fromRows.count,
      fromRows.sum(),
      fromRows.avg(),
    ])
    expect([fromSql.min(), fromSql.max()]).toEqual([1.25, 2.5])
    const doubles = Accumulator.fromPartial(0, true, { rows: 2, count: 2, sum: 0.75, max: 0.5 })
    expect([doubles.sum(), doubles.avg(), doubles.max(), doubles.min()]).toEqual([
      0.75, 0.375, 0.5, 0.5,
    ])
    const empty = Accumulator.fromPartial(2, false, { rows: 0, count: 0, sum: null })
    expect([empty.sum(), empty.avg(), empty.min()]).toEqual([0, null, null])
    expect(() => Accumulator.fromPartial(2, false, { rows: 1, count: 1, sum: '1e5' })).toThrow(
      /unexpected format/,
    )
    expect(() => Accumulator.fromPartial(0, true, { rows: 1, count: 1, max: 'x' })).toThrow(
      /unexpected format/,
    )
  })
})
