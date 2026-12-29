/**
 * Equivalence: the SQL aggregate path (`aggregate()`, framework 0.5) answers exactly what the
 * 0.1.3 engine answered by reading the rows and grouping them in JavaScript
 * (`test/support/legacy-engine.ts`, kept verbatim), on the same seeded data, on real engines
 * (node:sqlite and PGlite).
 *
 * The matrix: every function (count, sum, avg, min, max) over a decimal, an integer and a double
 * column (doubles hold binary fractions, so a float sum is exact in any order: the database adds
 * rows in its own order, JavaScript added them in the order the rows came back, and neither order
 * was ever specified), every group kind (date and timestamp buckets by day, week and month,
 * enum, boolean, foreign id with top N, string with top N), with and without a split, ungrouped,
 * with request filters, with a row-level policy filter, soft-deleted rows, another tenant's rows,
 * NULLs in every position, bucket edges (Sunday 23:59:59.999 and Monday 00:00), stored text that
 * spells a reserved key, and privacy metrics (small groups folded and suppressed).
 */
import type { QueryFilter } from '@strutvane/framework/contracts'
import { Builder, type Connection, runWithTenant } from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { computeMetric } from '../../src/server/engine.ts'
import { defineMetric, type Metric, resolveMetric } from '../../src/server/metric.ts'
import { planRequest } from '../../src/server/request.ts'
import {
  Employee,
  ENGINES,
  Invoice,
  openEngine,
  Post,
  seedInvoices,
  seedPosts,
  TENANT_A,
  TENANT_B,
  USER,
} from '../support/fixture.ts'
import { NOW } from '../support/http.ts'
import { computeMetric as legacyComputeMetric } from '../support/legacy-engine.ts'

/** A deterministic pseudo-random sequence (the same data on every run and engine). */
function sequence(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state / 2_147_483_648
  }
}

const STATUSES = ['draft', 'sent', 'paid', 'void'] as const
/** Binary fractions: exact in a double, so sums are order-independent. */
const DISCOUNTS = [0.25, 0.5, 1.75, 2.5, -0.75, 8, 0.125] as const
/** Bucket edges around NOW (Wednesday 2026-11-18): Sunday's last moment, Monday's first. */
const EDGES = [
  new Date('2026-11-15T23:59:59.999Z'),
  new Date('2026-11-16T00:00:00.000Z'),
  new Date('2026-10-31T23:59:59.999Z'),
  new Date('2026-11-01T00:00:00.000Z'),
]

async function seed(): Promise<void> {
  const random = sequence(20261229)
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T
  const day = (offset: number): string =>
    new Date(Date.UTC(2026, 10, 18) - offset * 86_400_000).toISOString().slice(0, 10)
  const rows = Array.from({ length: 140 }, (_, index) => ({
    customer_id: random() < 0.1 ? null : 1 + Math.floor(random() * 9),
    owner_id: random() < 0.5 ? 7 : 1,
    status: pick(STATUSES),
    paid: random() < 0.5,
    total:
      random() < 0.1
        ? null
        : `${random() < 0.1 ? '-' : ''}${Math.floor(random() * 5000)}.${String(Math.floor(random() * 100)).padStart(2, '0')}`,
    discount: random() < 0.15 ? null : pick(DISCOUNTS),
    quantity: Math.floor(random() * 40),
    issued_on: random() < 0.08 ? null : day(Math.floor(random() * 100)),
    sent_at:
      index < EDGES.length
        ? (EDGES[index] ?? null)
        : random() < 0.1
          ? null
          : new Date(NOW.getTime() - Math.floor(random() * 90 * 86_400_000)),
  }))
  const created = await seedInvoices(TENANT_A, rows)
  // Soft-deleted rows are in the table but in no chart.
  await runWithTenant(TENANT_A, async () => {
    for (const model of created.slice(10, 20))
      await (model as { delete(): Promise<unknown> }).delete()
  })
  // Another tenant's rows are never counted.
  await seedInvoices(
    TENANT_B,
    rows.slice(0, 30).map((row) => ({ ...row, total: '99999.99', quantity: 999 })),
  )

  const names = ['Ada', 'Grace', 'Linus', 'Ken', 'Barbara', 'Edsger', 'Alan', 'Margaret']
  await seedPosts(
    TENANT_A,
    Array.from({ length: 90 }, (_, index) => ({
      name:
        index < 3
          ? (['__none__', '__other__', '__total__'][index] ?? null)
          : random() < 0.1
            ? null
            : pick(names),
      views: Math.floor(random() * 500),
      score: random() < 0.2 ? null : Math.floor(random() * 10) - 3,
      published: random() < 0.5,
    })),
  )

  await runWithTenant(TENANT_A, async () => {
    const departments = ['sales', 'legal', 'eng', 'ops'] as const
    for (let index = 0; index < 60; index += 1)
      await Employee.forceCreate({
        department: departments[index % 7 === 0 ? 1 : index % 4] ?? 'sales',
        salary: `${40_000 + Math.floor(random() * 60_000)}.${String(Math.floor(random() * 100)).padStart(2, '0')}`,
        remote: random() < 0.3,
        hired_on: day(Math.floor(random() * 120)),
      })
  })
}

const AGGREGATES = [
  'count',
  { fn: 'sum', field: 'total' },
  { fn: 'avg', field: 'total' },
  { fn: 'min', field: 'total' },
  { fn: 'max', field: 'total' },
  { fn: 'sum', field: 'quantity' },
  { fn: 'avg', field: 'quantity' },
  { fn: 'min', field: 'quantity' },
  { fn: 'sum', field: 'discount' },
  { fn: 'avg', field: 'discount' },
  { fn: 'max', field: 'discount' },
] as const

const RANGE = 'from=2026-08-01&to=2026-12-01'
/** Requests a split metric can answer (its split is `paid`, so `paid` is no group). */
const SPLIT_REQUESTS = [
  ...['day', 'week', 'month'].map((interval) => `groupBy=issued_on&interval=${interval}`),
  ...['day', 'week', 'month'].map((interval) => `groupBy=sent_at&interval=${interval}`),
  'groupBy=status',
  'groupBy=customer_id',
  'groupBy=customer_id&limit=3',
  'groupBy=customer_id&limit=1',
  'groupBy=status&filter[status][in]=paid,sent',
  'groupBy=issued_on&interval=week&filter[quantity][gte]=10',
].map((query) => `${query}&${RANGE}`)
const PLAIN_REQUESTS = ['groupBy=paid', 'groupBy=customer_id&limit=2', 'groupBy=status'].map(
  (query) => `${query}&${RANGE}`,
)

interface Case {
  readonly metric: Metric
  readonly query: string
}

function invoiceCases(): Case[] {
  const cases: Case[] = []
  AGGREGATES.forEach((aggregate, index) => {
    const split = defineMetric({
      name: `invoices.split${String(index)}`,
      model: Invoice,
      aggregate,
      groupBy: ['issued_on', 'sent_at', 'status', 'customer_id'],
      splitBy: 'paid',
      filterable: ['status', 'quantity'],
    })
    const plain = defineMetric({
      name: `invoices.plain${String(index)}`,
      model: Invoice,
      aggregate,
      groupBy: ['paid', 'customer_id', 'status'],
      dateField: 'issued_on',
    })
    const total = defineMetric({
      name: `invoices.total${String(index)}`,
      model: Invoice,
      aggregate,
      dateField: 'sent_at',
      filterable: ['quantity'],
    })
    const splitTotal = defineMetric({
      name: `invoices.splittotal${String(index)}`,
      model: Invoice,
      aggregate,
      splitBy: 'status',
      dateField: false,
    })
    for (const query of SPLIT_REQUESTS) cases.push({ metric: split, query })
    for (const query of PLAIN_REQUESTS) cases.push({ metric: plain, query })
    cases.push({ metric: total, query: RANGE })
    // Nothing matches: the database answers one empty row, JavaScript saw no rows.
    cases.push({ metric: total, query: `${RANGE}&filter[quantity][gte]=100000` })
    cases.push({ metric: split, query: `groupBy=status&${RANGE}&filter[quantity][gte]=100000` })
    cases.push({ metric: splitTotal, query: '' })
  })
  return cases
}

function postCases(): Case[] {
  const metrics = [
    defineMetric({
      name: 'posts.count-by-name',
      model: Post,
      aggregate: 'count',
      groupBy: 'name',
      splitBy: 'published',
      dateField: false,
    }),
    defineMetric({
      name: 'posts.views-by-name',
      model: Post,
      aggregate: { fn: 'sum', field: 'views' },
      groupBy: ['name', 'published'],
      dateField: false,
    }),
    defineMetric({
      name: 'posts.score-by-name',
      model: Post,
      aggregate: { fn: 'avg', field: 'score' },
      groupBy: 'name',
      limit: 4,
      dateField: false,
    }),
    defineMetric({
      name: 'posts.min-score',
      model: Post,
      aggregate: { fn: 'min', field: 'score' },
      groupBy: 'name',
      splitBy: 'published',
      dateField: false,
    }),
  ]
  return metrics.flatMap((metric) =>
    ['', 'limit=1', 'limit=50'].map((query) => ({ metric, query })),
  )
}

/** Privacy metrics answer fixed questions (no request choices). */
function privacyCases(): Case[] {
  const k = { minGroupSize: 3 }
  return [
    defineMetric({
      name: 'employees.by-dept',
      model: Employee,
      aggregate: 'count',
      groupBy: 'department',
      splitBy: 'remote',
      dateField: 'hired_on',
      range: { last: 3, unit: 'month' },
      privacy: k,
    }),
    defineMetric({
      name: 'employees.payroll',
      model: Employee,
      aggregate: { fn: 'sum', field: 'salary' },
      groupBy: { field: 'hired_on', interval: 'week' },
      range: { last: 8, unit: 'week' },
      privacy: k,
    }),
    defineMetric({
      name: 'employees.avg-pay',
      model: Employee,
      aggregate: { fn: 'avg', field: 'salary' },
      groupBy: 'department',
      dateField: 'hired_on',
      range: { last: 4, unit: 'month' },
      privacy: { minGroupSize: 5 },
    }),
    defineMetric({
      name: 'posts.private-by-name',
      model: Post,
      aggregate: { fn: 'sum', field: 'views' },
      groupBy: 'name',
      splitBy: 'published',
      dateField: false,
      limit: 3,
      privacy: { minGroupSize: 6 },
    }),
  ].map((metric) => ({ metric, query: '' }))
}

const SCOPES: readonly { readonly label: string; readonly filter: QueryFilter }[] = [
  { label: 'every row', filter: { op: 'true' } },
  {
    label: 'own rows (policy)',
    filter: { field: 'owner_id', op: 'eq', value: { $actor: 'attrs.ownerId' } },
  },
]

describe.each(ENGINES)(
  'SQL aggregates answer exactly what row grouping answered (%s)',
  (engine) => {
    let connection: Connection

    beforeAll(async () => {
      connection = await openEngine(engine)
      await seed()
    })
    afterAll(async () => {
      await connection.close()
    })

    const compare = async (cases: readonly Case[], filter: QueryFilter): Promise<number> => {
      let compared = 0
      for (const { metric, query } of cases) {
        const plan = planRequest(resolveMetric(metric), new URLSearchParams(query), NOW)
        const scope = { actor: USER, filter }
        const [now, before] = await runWithTenant(TENANT_A, () =>
          Promise.all([computeMetric(plan, scope), legacyComputeMetric(plan, scope)]),
        )
        expect(now, `${metric.name}?${query}`).toEqual(before)
        compared += 1
      }
      return compared
    }

    test.each(SCOPES)(
      'invoices: every function, group, split and filter ($label)',
      async ({ filter }) => {
        const cases = invoiceCases()
        expect(await compare(cases, filter)).toBe(cases.length)
      },
    )

    test('string groups: top N, other, none and reserved spellings', async () => {
      const cases = postCases()
      expect(await compare(cases, { op: 'true' })).toBe(cases.length)
    })

    test('privacy metrics: the same folding and suppression', async () => {
      const cases = privacyCases()
      expect(await compare(cases, { op: 'true' })).toBe(cases.length)
    })

    test('the seeded data really exercises the edges, through SQL only', async () => {
      // Guard against a matrix that passes because it is empty or never left the row path.
      const get = vi.spyOn(Builder.prototype, 'get')
      const aggregate = vi.spyOn(Builder.prototype, 'aggregate')
      try {
        const split = invoiceCases()[0]
        if (split === undefined) throw new Error('no cases')
        const plan = planRequest(
          resolveMetric(split.metric),
          new URLSearchParams(`groupBy=issued_on&interval=day&${RANGE}`),
          NOW,
        )
        const answer = await runWithTenant(TENANT_A, () =>
          computeMetric(plan, { actor: USER, filter: { op: 'true' } }),
        )
        expect(answer.data.length).toBeGreaterThan(100)
        const posts = postCases()[0]
        if (posts === undefined) throw new Error('no cases')
        const named = await runWithTenant(TENANT_A, () =>
          computeMetric(planRequest(resolveMetric(posts.metric), new URLSearchParams(), NOW), {
            actor: USER,
            filter: { op: 'true' },
          }),
        )
        const keys = named.data.map((point) => point.key)
        expect(keys).toContain('__other__')
        expect(keys).toContain('__none__')
        expect(named.series.map((series) => series.key)).toEqual(['true', 'false'])
        expect(aggregate).toHaveBeenCalledTimes(2)
        expect(get).not.toHaveBeenCalled()
      } finally {
        get.mockRestore()
        aggregate.mockRestore()
      }
    })
  },
)
