/**
 * Field permissions: every field a metric touches is intersected with the fields the actor may
 * read (`PermissionProvider.filterableFields`).
 *
 * The matrix walks every subset of the six fields the `invoices.revenue` metric uses and checks,
 * for each one, against a small reference model of the rules:
 * - the metric is available iff the aggregated field, the split and the date field are readable
 *   and at least one grouping is; otherwise it answers exactly the unknown-metric 404 and is
 *   missing from the manifest;
 * - each grouping and each filter is accepted iff its field is readable, and a refusal never names
 *   an unreadable field;
 * - the manifest lists only readable groupings and filters.
 */
import type { Connection } from '@strutvane/framework/database'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { createChartsHandler } from '../../src/server/handler.ts'
import { defineMetric } from '../../src/server/metric.ts'
import type { ChartsManifest } from '../../src/shared/contract.ts'
import {
  clearTables,
  Invoice,
  openEngine,
  permissions,
  seedInvoices,
  TENANT_A,
  USER,
} from '../support/fixture.ts'
import { type Answer, call, issueCodes, NOW, result } from '../support/http.ts'
import { OPEN_POLICIES } from '../support/policies.ts'

const revenue = defineMetric({
  name: 'invoices.revenue',
  model: Invoice,
  aggregate: { fn: 'sum', field: 'total' },
  groupBy: [{ field: 'issued_on', interval: 'day' }, 'status', 'customer_id'],
  splitBy: 'paid',
  filterable: ['status', 'total'],
})
const count = defineMetric({
  name: 'invoices.count',
  model: Invoice,
  aggregate: 'count',
  dateField: false,
})

/** The fields `invoices.revenue` touches (created_at is its date field by default). */
const FIELDS = ['total', 'paid', 'created_at', 'issued_on', 'status', 'customer_id'] as const
const REQUIRED = ['total', 'paid', 'created_at'] as const
const GROUPS = ['issued_on', 'status', 'customer_id'] as const
const FILTERS = [
  ['status', 'filter[status][eq]=paid'],
  ['total', 'filter[total][gt]=0'],
] as const

function subsets<T>(items: readonly T[]): T[][] {
  const out: T[][] = []
  for (let mask = 0; mask < 1 << items.length; mask += 1)
    out.push(items.filter((_, index) => (mask & (1 << index)) !== 0))
  return out
}

/** The field names a 422 offers as allowed (what an actor learns from a refusal). */
function allowedHint(answer: Answer): string[] {
  const issues = answer.body['issues']
  if (!Array.isArray(issues)) return []
  return issues.flatMap((item) => {
    const params = (item as { params?: Record<string, unknown> }).params ?? {}
    return String(params['allowed'] ?? '').split(', ')
  })
}

function handlerFor(readable: readonly string[] | undefined) {
  return createChartsHandler({
    policies: OPEN_POLICIES,
    metrics: [revenue, count],
    permissions: permissions(readable === undefined ? {} : { readable }),
    now: () => NOW,
    rateLimit: false,
  })
}

describe('field permissions (sqlite)', () => {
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
      { status: 'paid', paid: true, total: '10.00', issued_on: '2026-11-17', customer_id: 1 },
      { status: 'sent', total: '20.00', issued_on: '2026-11-18', customer_id: 2 },
    ])
  })

  test('the matrix: every subset of readable fields', async () => {
    const unknown = await call(handlerFor([]), '/metrics/no.such-metric', ctx)
    let checked = 0
    for (const readable of subsets(FIELDS)) {
      const handler = handlerFor(readable)
      const can = (field: string): boolean => readable.includes(field as (typeof FIELDS)[number])
      const groups = GROUPS.filter(can)
      const available = REQUIRED.every(can) && groups.length > 0
      const hidden = FIELDS.filter((field) => !can(field))

      const manifest = (await handler.manifest(ctx)) as ChartsManifest
      const info = manifest.metrics.find((metric) => metric.name === 'invoices.revenue')
      // The count metric touches no field: always visible with viewAny.
      expect(manifest.metrics.some((metric) => metric.name === 'invoices.count')).toBe(true)

      const plain = await call(handler, '/metrics/invoices.revenue', ctx)
      if (!available) {
        expect(info, `manifest with ${readable.join(',')}`).toBeUndefined()
        expect(plain.status).toBe(404)
        expect(plain.body).toEqual(unknown.body)
        checked += 1
        continue
      }
      expect(info?.groupByOptions).toEqual(groups)
      expect(info?.filterable).toEqual(FILTERS.map(([field]) => field).filter(can))
      expect(result(plain).meta.groupBy).toBe(groups[0])

      for (const group of GROUPS) {
        const answer = await call(handler, `/metrics/invoices.revenue?groupBy=${group}`, ctx)
        if (can(group)) expect(result(answer).meta.groupBy).toBe(group)
        else {
          expect(answer.status).toBe(422)
          expect(issueCodes(answer)).toEqual(['group_not_allowed'])
          for (const field of hidden) expect(allowedHint(answer)).not.toContain(field)
        }
        checked += 1
      }
      for (const [field, query] of FILTERS) {
        const answer = await call(handler, `/metrics/invoices.revenue?${query}`, ctx)
        if (can(field)) expect(answer.status).toBe(200)
        else {
          expect(answer.status).toBe(422)
          expect(issueCodes(answer)[0]).toMatch(/^filter_not_allowed/)
          for (const name of hidden) expect(allowedHint(answer)).not.toContain(name)
        }
        checked += 1
      }
    }
    expect(checked).toBeGreaterThan(64)
  })

  test('a provider without field rules narrows nothing', async () => {
    const handler = handlerFor(undefined)
    const manifest = await handler.manifest(ctx)
    expect(manifest.metrics.find((m) => m.name === 'invoices.revenue')?.groupByOptions).toEqual([
      ...GROUPS,
    ])
    expect((await call(handler, '/metrics/invoices.revenue?groupBy=status', ctx)).status).toBe(200)
  })

  test('a provider answering something other than a set is treated as "nothing readable"', async () => {
    const provider = permissions()
    const handler = createChartsHandler({
      policies: OPEN_POLICIES,
      metrics: [revenue, count],
      permissions: {
        ...provider,
        // A buggy provider: an array instead of a Set.
        filterableFields: async () => ['total', 'paid'] as unknown as ReadonlySet<string>,
      },
      now: () => NOW,
      rateLimit: false,
    })
    expect((await call(handler, '/metrics/invoices.revenue', ctx)).status).toBe(404)
    expect((await call(handler, '/metrics/invoices.count', ctx)).status).toBe(200)
  })

  test('a provider that fails answers 500 and never opens the metric', async () => {
    const provider = permissions()
    const handler = createChartsHandler({
      policies: OPEN_POLICIES,
      metrics: [revenue],
      permissions: {
        ...provider,
        filterableFields: async () => {
          throw new Error('field rules unavailable')
        },
      },
      now: () => NOW,
      rateLimit: false,
    })
    const answer = await call(handler, '/metrics/invoices.revenue', ctx)
    expect(answer.status).toBe(500)
    await expect(handler.manifest(ctx)).rejects.toThrow('field rules unavailable')
  })

  test('the readable fields are part of the cache key', async () => {
    const store = new Map<string, unknown>()
    const cache = {
      get: async (key: string) => store.get(key),
      put: async (key: string, value: unknown) => {
        store.set(key, value)
      },
    }
    const make = (readable: readonly string[]) =>
      createChartsHandler({
        policies: OPEN_POLICIES,
        metrics: [revenue],
        permissions: permissions({ readable }),
        now: () => NOW,
        rateLimit: false,
        cache,
      })
    await call(make([...FIELDS]), '/metrics/invoices.revenue', ctx)
    await call(
      make(FIELDS.filter((field) => field !== 'customer_id')),
      '/metrics/invoices.revenue',
      ctx,
    )
    // Two field sets, two entries: one never answers for the other.
    expect([...store.keys()].filter((key) => key.startsWith('strutvane:charts:'))).toHaveLength(2)
  })
})
