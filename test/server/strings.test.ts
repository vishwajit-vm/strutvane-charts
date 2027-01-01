/**
 * Grouping by a string column (an open category): the project lead's 0.1.1 report, where
 * `groupBy: { field: 'name' }` on a `posts` table was refused ("Usable: created_at, updated_at").
 *
 * On both in-process engines (node:sqlite and PGlite; MySQL and a PostgreSQL server run the same
 * checks in `test/integration/`):
 * - the lead's exact metric answers the top N values, the rest in "other", NULL as "none";
 * - `limit` (definition and request) bounds the top N; ties are in key order;
 * - sums and averages per value; `maxGroups` refuses instead of truncating;
 * - stored text that spells a reserved key never poses as that group;
 * - with privacy, a value backed by fewer than k rows is never named (folded into "other"), for
 *   string and relation groups alike, and the cells left are suppressed as before;
 * - the definition rules: unique columns (single and per tenant), long text, hidden and secret
 *   columns are refused with a reason; a string can't be a split or a filter.
 */
import type { Connection } from '@strutvane/framework/database'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { asModel, chartColumns, isOpenCategory, uniqueColumns } from '../../src/server/columns.ts'
import { createChartsHandler } from '../../src/server/handler.ts'
import { defineMetric, resolveMetric } from '../../src/server/metric.ts'
import type { ChartsManifest } from '../../src/shared/contract.ts'
import { ChartsDefinitionError } from '../../src/shared/widgets.ts'
import {
  clearTables,
  ENGINES,
  Invoice,
  openEngine,
  Post,
  permissions,
  seedInvoices,
  seedPosts,
  TENANT_A,
  TENANT_B,
  USER,
} from '../support/fixture.ts'
import { call, issueCodes, NOW, result, values } from '../support/http.ts'
import { OPEN_POLICIES } from '../support/policies.ts'

/** The lead's metric, exactly as written (dateField defaults to created_at). */
const byAuthor = defineMetric({
  name: 'posts.by_author',
  model: Post,
  aggregate: 'count',
  groupBy: { field: 'name' },
  limit: 10,
})
const top2 = defineMetric({
  name: 'posts.top2',
  model: Post,
  aggregate: 'count',
  groupBy: 'name',
  limit: 2,
  dateField: false,
})
const viewsByName = defineMetric({
  name: 'posts.views',
  model: Post,
  aggregate: { fn: 'sum', field: 'views' },
  groupBy: ['name', 'published'],
  dateField: false,
})
const avgViews = defineMetric({
  name: 'posts.avg-views',
  model: Post,
  aggregate: { fn: 'avg', field: 'views' },
  groupBy: 'name',
  splitBy: 'published',
  dateField: false,
})
const privateByName = defineMetric({
  name: 'posts.private',
  model: Post,
  aggregate: 'count',
  groupBy: 'name',
  dateField: false,
  privacy: { minGroupSize: 3 },
})
const privateByCustomer = defineMetric({
  name: 'invoices.private-customers',
  model: Invoice,
  aggregate: 'count',
  groupBy: 'customer_id',
  dateField: false,
  privacy: { minGroupSize: 3 },
})

const metrics = [byAuthor, top2, viewsByName, avgViews, privateByName, privateByCustomer]

/** Ada ×4, Grace ×3, Linus ×2, Ken ×1, one without a name (as `seed` writes them). */
const AUTHORS: readonly (string | null)[] = [
  'Ada',
  'Grace',
  'Ada',
  'Linus',
  'Grace',
  'Ada',
  null,
  'Ken',
  'Grace',
  'Linus',
  'Ada',
]

/** Seed with `created_at` = the handler's clock, so default-range metrics see every row. */
async function seedAtNow(tenant: string, rows: Parameters<typeof seedPosts>[1]): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  try {
    await seedPosts(tenant, rows)
  } finally {
    vi.useRealTimers()
  }
}

describe.each(ENGINES)('string groups on %s', (engine) => {
  let connection: Connection
  const handler = createChartsHandler({
    policies: OPEN_POLICIES,
    metrics,
    permissions: permissions(),
    now: () => NOW,
    rateLimit: false,
  })
  const ask = (path: string) => call(handler, path, { actor: USER, tenantId: TENANT_A })

  beforeAll(async () => {
    connection = await openEngine(engine)
  })
  afterAll(async () => {
    await connection.close()
  })
  beforeEach(async () => {
    await clearTables(connection)
    await seedAtNow(
      TENANT_A,
      AUTHORS.map((name, index) => ({ name, views: index + 1, published: index % 2 === 0 })),
    )
    // Another tenant's rows never count.
    await seedAtNow(TENANT_B, [{ name: 'Ada' }, { name: 'Mallory' }, { name: 'Mallory' }])
  })

  test("the lead's metric: top values by count, ties by key, NULL as none, no other below N", async () => {
    const answer = await ask('/metrics/posts.by_author')
    const data = result(answer)
    expect(data.data.map((point) => point.key)).toEqual([
      'Ada',
      'Grace',
      'Linus',
      'Ken',
      '__none__',
    ])
    expect(values(answer)).toEqual({ Ada: 4, Grace: 3, Linus: 2, Ken: 1, __none__: 1 })
    expect(data.meta).toMatchObject({
      groupBy: 'name',
      groupKind: 'category',
      dateField: 'created_at',
      truncated: false,
    })
  })

  test('limit folds the rest into other (definition and request), bounded 1..50', async () => {
    const two = await ask('/metrics/posts.top2')
    expect(result(two).data.map((point) => point.key)).toEqual([
      'Ada',
      'Grace',
      '__other__',
      '__none__',
    ])
    expect(values(two)).toEqual({ Ada: 4, Grace: 3, __other__: 3, __none__: 1 })
    expect(result(two).meta.truncated).toBe(true)
    // Ties keep key order: Linus (2) before Ken (1), and a top 3 keeps Linus.
    expect(values(await ask('/metrics/posts.top2?limit=3'))).toEqual({
      Ada: 4,
      Grace: 3,
      Linus: 2,
      __other__: 1,
      __none__: 1,
    })
    expect(values(await ask('/metrics/posts.top2?limit=1'))).toEqual({
      Ada: 4,
      __other__: 6,
      __none__: 1,
    })
    for (const bad of ['0', '51', 'x', '1.5', '-1']) {
      const answer = await ask(`/metrics/posts.top2?limit=${bad}`)
      expect(answer.status, bad).toBe(422)
      expect(issueCodes(answer)).toEqual(['limit_invalid'])
    }
    // A declared category (boolean) shows every value: no top N.
    const declared = await ask('/metrics/posts.views?groupBy=published&limit=2')
    expect(issueCodes(declared)).toEqual(['limit_not_allowed'])
  })

  test('sums and averages per value; a split by a boolean still works', async () => {
    // views = position + 1: Ada 1+3+6+11, Grace 2+5+9, Linus 4+10, Ken 8, none 7.
    expect(values(await ask('/metrics/posts.views'))).toEqual({
      Ada: 21,
      Grace: 16,
      Linus: 14,
      Ken: 8,
      __none__: 7,
    })
    const split = result(await ask('/metrics/posts.avg-views'))
    expect(split.series.map((series) => series.key)).toEqual(['true', 'false'])
    // published = even position: Ada rows 0,2,5,10 → true 1,3 / 11 ; false 6.
    expect(split.data.find((point) => point.key === 'Ada')?.values).toEqual({
      true: 5,
      false: 6,
    })
  })

  test('maxGroups is a 422, never a truncated answer (counted before the top N)', async () => {
    const small = createChartsHandler({
      policies: OPEN_POLICIES,
      metrics,
      permissions: permissions(),
      now: () => NOW,
      rateLimit: false,
      maxGroups: 3,
    })
    const answer = await call(small, '/metrics/posts.top2', { actor: USER, tenantId: TENANT_A })
    expect(answer.status).toBe(422)
    expect(answer.body['code']).toBe('payload_too_large')
  })

  test('stored text that spells a reserved key is counted in other, never named', async () => {
    await seedAtNow(TENANT_A, [{ name: '__none__' }, { name: '__other__' }, { name: '__total__' }])
    const answer = await ask('/metrics/posts.by_author')
    const keys = result(answer).data.map((point) => point.key)
    expect(keys).toEqual(['Ada', 'Grace', 'Linus', 'Ken', '__other__', '__none__'])
    // The three lookalikes are "other"; "none" is still only the real NULL.
    expect(values(answer)).toMatchObject({ __other__: 3, __none__: 1 })
    expect(result(answer).meta.truncated).toBe(true)
  })

  test('privacy: a value with fewer than k rows is never named, only counted in other', async () => {
    const answer = await ask('/metrics/posts.private')
    const data = result(answer)
    // Ada (4) and Grace (3) reach k = 3; Linus (2) and Ken (1) are folded, so their names never
    // appear. "other" (3 rows) is always hidden on a privacy metric, and "none" (1 row) is below
    // k: two cells hidden in the line, so no partner is needed.
    expect(data.data.map((point) => point.key)).toEqual(['Ada', 'Grace', '__other__', '__none__'])
    expect(JSON.stringify(data)).not.toMatch(/Linus|Ken/)
    expect(data.data.find((point) => point.key === '__none__')?.suppressed).toEqual(['value'])
    expect(data.data.find((point) => point.key === '__other__')?.suppressed).toEqual(['value'])
    expect(data.meta.suppressedCells).toBe(2)
    expect(data.meta.truncated).toBe(true)
    for (const point of data.data)
      if (point.suppressed === undefined) expect(point.values['value']).toBeGreaterThanOrEqual(3)
  })

  test('privacy: the same rule holds for relation groups (ids are never named below k)', async () => {
    await seedInvoices(TENANT_A, [
      { customer_id: 1 },
      { customer_id: 1 },
      { customer_id: 1 },
      { customer_id: 2 },
      { customer_id: 3 },
      { customer_id: 4 },
    ])
    const data = result(await ask('/metrics/invoices.private-customers'))
    expect(data.data.map((point) => point.key)).toEqual(['1', '__other__'])
    // "other" is always hidden on a privacy metric, and customer 1 with it (its partner).
    expect(values(await ask('/metrics/invoices.private-customers'))).toEqual({
      '1': null,
      __other__: null,
    })
  })

  test('the manifest offers the string grouping', async () => {
    const manifest = (await ask('/manifest')).body as unknown as ChartsManifest
    expect(manifest.metrics.find((metric) => metric.name === 'posts.by_author')).toEqual({
      name: 'posts.by_author',
      label: 'posts.by_author',
      fn: 'count',
      groupKind: 'category',
      intervals: [],
      groupByOptions: ['name'],
      filterable: [],
      openGroupBy: ['name'],
    })
    // Declared groupings carry no marker.
    const views = manifest.metrics.find((metric) => metric.name === 'posts.views')
    expect(views?.openGroupBy).toEqual(['name'])
    const customers = manifest.metrics.find((m) => m.name === 'invoices.private-customers')
    expect(customers !== undefined && 'openGroupBy' in customers).toBe(false)
  })

  test('field rules: an unreadable string group is narrowed away like any other field', async () => {
    const narrow = createChartsHandler({
      policies: OPEN_POLICIES,
      metrics: [viewsByName],
      permissions: permissions({ readable: ['views', 'published'] }),
      now: () => NOW,
      rateLimit: false,
    })
    const ctx = { actor: USER, tenantId: TENANT_A }
    expect(issueCodes(await call(narrow, '/metrics/posts.views?groupBy=name', ctx))).toEqual([
      'group_not_allowed',
    ])
    const answer = await call(narrow, '/metrics/posts.views', ctx)
    expect(result(answer).meta.groupBy).toBe('published')
    expect(JSON.stringify(answer.body)).not.toContain('Ada')
  })
})

describe('string columns: definition rules', () => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
  })
  afterAll(async () => {
    await connection.close()
  })

  const resolveError = (definition: Parameters<typeof defineMetric>[0]): string => {
    try {
      resolveMetric(defineMetric(definition))
    } catch (error) {
      expect(error).toBeInstanceOf(ChartsDefinitionError)
      return (error as Error).message
    }
    throw new Error('expected a ChartsDefinitionError')
  }

  test('string columns are open categories; text, unique and secret ones are told apart', () => {
    const columns = chartColumns(asModel(Post))
    expect(columns.get('name')).toEqual({
      name: 'name',
      role: 'category',
      kind: 'string',
      scale: 0,
      values: [],
    })
    expect(isOpenCategory(columns.get('name'))).toBe(true)
    expect(isOpenCategory(columns.get('published'))).toBe(false)
    expect(isOpenCategory(undefined)).toBe(false)
    expect(columns.has('content')).toBe(false)
    expect([...uniqueColumns(asModel(Post))].sort()).toEqual(['code', 'email'])
    // A secret-named string (api_token) is never a column at all.
    expect(chartColumns(asModel(Invoice)).has('api_token')).toBe(false)
  })

  test('a unique column (single or per tenant) is refused: one group per record', () => {
    for (const field of ['email', 'code']) {
      const message = resolveError({
        name: 'posts.unique',
        model: Post,
        aggregate: 'count',
        groupBy: field,
      })
      expect(message).toContain(`groupBy "${field}" is unique in posts`)
      expect(message).toContain('a list, not a chart')
      // The hint lists what can be grouped: name, never the unique or text columns.
      const usable = (message.split('Usable: ')[1] ?? '').split('.')[0]?.split(', ') ?? []
      expect(usable).toContain('name')
      for (const never of ['email', 'code', 'content', 'id', 'tenant_id'])
        expect(usable).not.toContain(never)
    }
  })

  test('long text is refused, naming the usable columns', () => {
    const message = resolveError({
      name: 'posts.content',
      model: Post,
      aggregate: 'count',
      groupBy: 'content',
    })
    expect(message).toContain('"content" is not a usable')
    expect(message).toContain('name')
  })

  test('a string is a groupBy only: not a split, not a filter, not an aggregate', () => {
    expect(
      resolveError({
        name: 'posts.split',
        model: Post,
        aggregate: 'count',
        groupBy: 'published',
        splitBy: 'name',
      }),
    ).toContain('can only be a groupBy')
    expect(
      resolveError({
        name: 'posts.filter',
        model: Post,
        aggregate: 'count',
        filterable: ['name'],
      }),
    ).toContain('can only be a groupBy')
    expect(
      resolveError({
        name: 'posts.sum',
        model: Post,
        aggregate: { fn: 'sum', field: 'name' },
      }),
    ).toContain('"name" is not a usable number')
  })

  test('a string group takes no interval; limit stays 1..50 at definition', () => {
    expect(
      resolveError({
        name: 'posts.interval',
        model: Post,
        aggregate: 'count',
        groupBy: { field: 'name', interval: 'month' },
      }),
    ).toContain('takes no interval')
    for (const limit of [0, 51, 2.5])
      expect(() =>
        defineMetric({
          name: 'posts.limit',
          model: Post,
          aggregate: 'count',
          groupBy: 'name',
          limit,
        }),
      ).toThrow(ChartsDefinitionError)
  })
})
