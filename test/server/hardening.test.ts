/**
 * Regression tests for the 0.1.2 hardening of string groups, each for the whole class:
 * - every column the framework treats as sensitive, and every secret-like name charts knows, is
 *   unusable in every role and never named in a hint (parity with the framework's rule);
 * - internal (framework bookkeeping) tables are refused;
 * - a string group needs the model's own permission resource;
 * - privacy: a group is never named when any of its cells would be suppressed (in the unit
 *   suppression uses: values for sum and avg, per split series), and named groups are listed by
 *   key, never ranked by the protected value;
 * - results mark stored-text keys (`meta.openKeys`), and such keys are plain data;
 * - a metric that can't be checked is re-checked only when the schema changes;
 * - group keys have a total order (ids beyond 2^53, leading zeros);
 * - privacy: "other" of a top N is never shown, so rows someone adds can't be subtracted from it;
 * - a metric that fails its check for any reason answers like an unknown name and is logged once;
 * - field rules are those of the metric's own model resource, even with a foreign `permission`;
 * - relation keys that are not whole numbers or UUIDs are marked like stored text.
 */
import type { Logger } from '@strutvane/framework/contracts'
import {
  type Connection,
  Model,
  registerSchema,
  runWithoutTenant,
  sql,
} from '@strutvane/framework/database'
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { asModel, chartColumns, isSecretName } from '../../src/server/columns.ts'
import { compareKeys, hasOpenKeys } from '../../src/server/engine.ts'
import { createChartsHandler } from '../../src/server/handler.ts'
import { defineMetric, type MetricDefinition, resolveMetric } from '../../src/server/metric.ts'
import { ChartsDefinitionError } from '../../src/shared/widgets.ts'
import {
  AuditTrail,
  CHARTS_ONLY_SECRETS,
  clearTables,
  ENGINES,
  FRAMEWORK_SENSITIVE_NAMES,
  FRAMEWORK_SENSITIVE_SUFFIXES,
  Invoice,
  openEngine,
  Post,
  permissions,
  seedInvoices,
  seedPosts,
  snapshot,
  TENANT_A,
  USER,
  Vault,
} from '../support/fixture.ts'
import { call, issueCodes, NOW, result, values } from '../support/http.ts'

const SECRETS = [
  ...FRAMEWORK_SENSITIVE_NAMES,
  ...FRAMEWORK_SENSITIVE_SUFFIXES.map((suffix) => `x_${suffix}`),
  ...CHARTS_ONLY_SECRETS,
]

function definitionError(definition: MetricDefinition): string {
  try {
    resolveMetric(defineMetric(definition))
  } catch (error) {
    expect(error).toBeInstanceOf(ChartsDefinitionError)
    return (error as Error).message
  }
  throw new Error(`expected ${definition.name} to be refused`)
}

describe('definition hardening', () => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
  })
  afterAll(async () => {
    await connection.close()
  })

  test('parity: no column the framework treats as sensitive is ever usable, or named', () => {
    expect([...chartColumns(asModel(Vault)).keys()]).toEqual(['label'])
    for (const name of SECRETS) {
      // The local layer alone catches every one of them too.
      expect(isSecretName(name), name).toBe(true)
      for (const role of ['groupBy', 'filterable', 'splitBy'] as const) {
        const message = definitionError({
          name: 'vault.leak',
          model: Vault,
          aggregate: 'count',
          ...(role === 'groupBy'
            ? { groupBy: name }
            : role === 'filterable'
              ? { filterable: [name] }
              : { splitBy: name }),
        })
        expect(message, `${role} ${name}`).not.toMatch(new RegExp(`Usable:[^.]*\\b${name}\\b`))
      }
    }
    // Names that merely contain a secret word are not secrets.
    for (const plain of ['label', 'display_name', 'pinned_note', 'tokenizer', 'hashtags'])
      expect(isSecretName(plain), plain).toBe(false)
  })

  test('internal tables are refused, whatever the column', () => {
    for (const groupBy of ['ip_address', 'action'])
      expect(
        definitionError({ name: 'audit.by', model: AuditTrail, aggregate: 'count', groupBy }),
      ).toContain('audit_trail is an internal table')
  })

  test("a string group needs the model's own permission resource", () => {
    expect(
      definitionError({
        name: 'posts.other-permission',
        model: Post,
        permission: 'invoice',
        aggregate: 'count',
        groupBy: 'name',
      }),
    ).toContain('must use its model\'s own permission ("post")')
    // The table name is not the resource name (charts#18).
    expect(
      definitionError({
        name: 'posts.table-permission',
        model: Post,
        permission: 'posts',
        aggregate: 'count',
        groupBy: 'name',
      }),
    ).toContain('must use its model\'s own permission ("post")')
    // Its own resource, or other groupings with another resource, stay allowed.
    expect(() =>
      resolveMetric(
        defineMetric({
          name: 'posts.own-permission',
          model: Post,
          permission: 'post',
          aggregate: 'count',
          groupBy: 'name',
        }),
      ),
    ).not.toThrow()
    expect(() =>
      resolveMetric(
        defineMetric({
          name: 'invoices.shared-permission',
          model: Invoice,
          permission: 'billing',
          aggregate: 'count',
          groupBy: 'status',
        }),
      ),
    ).not.toThrow()
  })
})

describe('compareKeys is a total order', () => {
  test('ids beyond 2^53, leading zeros, text, and the same answer for every input order', () => {
    const keys = [
      'b',
      '10',
      '9007199254740993',
      'a',
      '9',
      '007',
      '7',
      '9007199254740992',
      'A',
      '10a',
    ]
    const expected = [
      '007',
      '7',
      '9',
      '10',
      '9007199254740992',
      '9007199254740993',
      '10a',
      'A',
      'a',
      'b',
    ]
    expect([...keys].sort(compareKeys)).toEqual(expected)
    expect([...keys].reverse().sort(compareKeys)).toEqual(expected)
    expect(compareKeys('9007199254740993', '9007199254740992')).toBeGreaterThan(0)
    expect(compareKeys('7', '7')).toBe(0)
  })
})

describe.each(ENGINES)('privacy and text keys on %s', (engine) => {
  let connection: Connection
  const K = 3
  const metrics = [
    defineMetric({
      name: 'posts.avg-score',
      model: Post,
      aggregate: { fn: 'avg', field: 'score' },
      groupBy: 'name',
      dateField: false,
      privacy: { minGroupSize: K },
    }),
    defineMetric({
      name: 'posts.split-count',
      model: Post,
      aggregate: 'count',
      groupBy: 'name',
      splitBy: 'published',
      dateField: false,
      privacy: { minGroupSize: K },
    }),
    defineMetric({
      name: 'posts.sum-views',
      model: Post,
      aggregate: { fn: 'sum', field: 'views' },
      groupBy: 'name',
      dateField: false,
      privacy: { minGroupSize: K },
    }),
    defineMetric({
      name: 'posts.count',
      model: Post,
      aggregate: 'count',
      groupBy: 'name',
      dateField: false,
    }),
  ]
  const handler = createChartsHandler({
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
  })

  test('avg: rows without a value do not count towards naming a group', async () => {
    await seedPosts(TENANT_A, [
      // Ada: 4 rows but only 2 scores (suppression would hide her cell): never named.
      { name: 'Ada', score: 50 },
      { name: 'Ada', score: 70 },
      { name: 'Ada', score: null },
      { name: 'Ada', score: null },
      // Grace and Linus: 3 scores each, named.
      { name: 'Grace', score: 10 },
      { name: 'Grace', score: 20 },
      { name: 'Grace', score: 30 },
      { name: 'Linus', score: 1 },
      { name: 'Linus', score: 2 },
      { name: 'Linus', score: 3 },
    ])
    const data = result(await ask('/metrics/posts.avg-score'))
    expect(data.data.map((point) => point.key)).toEqual(['Grace', 'Linus', '__other__'])
    expect(JSON.stringify(data)).not.toContain('Ada')
  })

  test('a split cell below k folds the whole group, even with k rows in all', async () => {
    await seedPosts(TENANT_A, [
      // Ada: 4 rows, split 3 published / 1 not: one cell would be suppressed.
      { name: 'Ada', published: true },
      { name: 'Ada', published: true },
      { name: 'Ada', published: true },
      { name: 'Ada', published: false },
      // Grace: 3 + 3.
      ...Array.from({ length: 6 }, (_, i) => ({ name: 'Grace', published: i % 2 === 0 })),
    ])
    const data = result(await ask('/metrics/posts.split-count'))
    expect(data.data.map((point) => point.key)).toEqual(['Grace', '__other__'])
    expect(JSON.stringify(data)).not.toContain('Ada')
  })

  test('named groups are listed by key, never ranked by the protected value', async () => {
    await seedPosts(TENANT_A, [
      ...Array.from({ length: 3 }, () => ({ name: 'Zed', views: 1000 })),
      ...Array.from({ length: 3 }, () => ({ name: 'Mia', views: 5 })),
      ...Array.from({ length: 3 }, () => ({ name: 'Bo', views: 300 })),
    ])
    expect(result(await ask('/metrics/posts.sum-views')).data.map((p) => p.key)).toEqual([
      'Bo',
      'Mia',
      'Zed',
    ])
    // Without privacy the same groups are ranked by value.
    await seedPosts(TENANT_A, [{ name: 'Zed' }])
    expect(result(await ask('/metrics/posts.count')).data.map((p) => p.key)).toEqual([
      'Zed',
      'Bo',
      'Mia',
    ])
  })

  test('"other" is never shown: rows added to it cannot be subtracted', async () => {
    // Grace is named; Victim (1 row) is folded. Two padding rows of a known value bring "other"
    // to k rows: were it shown, other - 2 x 10 would be Victim's value.
    await seedPosts(TENANT_A, [
      { name: 'Grace', views: 33 },
      { name: 'Grace', views: 33 },
      { name: 'Grace', views: 34 },
      { name: 'Victim', views: 777 },
      { name: 'Pad', views: 10 },
      { name: 'Pad', views: 10 },
    ])
    const answer = await ask('/metrics/posts.sum-views')
    const data = result(answer)
    expect(data.data.map((point) => point.key)).toEqual(['Grace', '__other__'])
    // "other" is hidden, and its partner in the line with it (complementary suppression).
    expect(values(answer)).toEqual({ Grace: null, __other__: null })
    for (const point of data.data) expect(point.suppressed).toEqual(['value'])
    const text = JSON.stringify(data)
    for (const leak of ['777', '797', '100', 'Victim', 'Pad']) expect(text).not.toContain(leak)
  })

  test('"other" stays hidden however many rows it holds', async () => {
    await seedPosts(TENANT_A, [
      ...Array.from({ length: 3 }, () => ({ name: 'Grace', views: 1 })),
      ...Array.from({ length: 3 }, () => ({ name: 'Linus', views: 2 })),
      ...Array.from({ length: 5 }, (_, i) => ({ name: `Solo ${i}`, views: 100 })),
    ])
    const answer = await ask('/metrics/posts.sum-views')
    expect(values(answer)['__other__']).toBeNull()
    expect(JSON.stringify(result(answer))).not.toContain('500')
  })

  test('stored-text keys are marked and stay plain data (__proto__, constructor)', async () => {
    await seedPosts(TENANT_A, [
      { name: '__proto__' },
      { name: 'constructor' },
      { name: 'toString' },
    ])
    const answer = await ask('/metrics/posts.count')
    expect(result(answer).meta.openKeys).toBe(true)
    expect(values(answer)).toEqual({ __proto__: 1, constructor: 1, toString: 1 })
    expect(result(answer).data.map((point) => point.key)).toEqual([
      '__proto__',
      'constructor',
      'toString',
    ])
    // Declared groupings carry no marker.
    const declared = createChartsHandler({
      metrics: [
        defineMetric({
          name: 'posts.published',
          model: Post,
          aggregate: 'count',
          groupBy: 'published',
          dateField: false,
        }),
      ],
      permissions: permissions(),
      rateLimit: false,
    })
    const meta = result(
      await call(declared, '/metrics/posts.published', { actor: USER, tenantId: TENANT_A }),
    ).meta
    expect('openKeys' in meta).toBe(false)
  })
})

describe('a metric that cannot be checked is re-checked only when the schema changes', () => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
  })
  afterAll(async () => {
    await connection.close()
  })

  test('repeated requests answer from the cached failure; a new schema re-checks', async () => {
    const invalid = defineMetric({
      name: 'invoices.bad',
      model: Invoice,
      aggregate: 'count',
      groupBy: 'internal_note',
    })
    const handler = createChartsHandler({
      metrics: [invalid],
      permissions: permissions(),
      rateLimit: false,
    })
    const spy = vi.spyOn(asModel(Invoice), 'metadata')
    const ctx = { actor: USER, tenantId: TENANT_A }
    for (let i = 0; i < 5; i += 1)
      expect((await call(handler, '/metrics/invoices.bad', ctx)).status).toBe(404)
    const afterFirst = spy.mock.calls.length
    expect(afterFirst).toBeGreaterThan(0)
    for (let i = 0; i < 5; i += 1) await call(handler, '/metrics/invoices.bad', ctx)
    expect(spy.mock.calls.length).toBe(afterFirst)
    // Watch mode re-registers the schema: the metric is checked again (and still refused).
    registerSchema(snapshot)
    expect((await call(handler, '/metrics/invoices.bad', ctx)).status).toBe(404)
    expect(spy.mock.calls.length).toBeGreaterThan(afterFirst)
  })
})

function recordingLogger(): Logger & { readonly lines: string[] } {
  const lines: string[] = []
  const logger: Logger & { readonly lines: string[] } = {
    lines,
    child: () => logger,
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: (message: string, fields?: Record<string, unknown>) => {
      lines.push(`${message} ${JSON.stringify(fields ?? {})}`)
    },
    fatal: () => undefined,
    isLevelEnabled: () => true,
    flush: async () => undefined,
  }
  return logger
}

describe('a metric whose table is missing', () => {
  // The schema doesn't know this table: checking fails, but not as a definition mistake (a
  // migration dropped or renamed it).
  const Ghost = Model('ghosts' as 'invoices')
  const ghost = defineMetric({ name: 'ghosts.count', model: Ghost, aggregate: 'count' })
  const count = defineMetric({
    name: 'invoices.count',
    model: Invoice,
    aggregate: 'count',
    dateField: false,
  })
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
  })
  afterAll(async () => {
    await connection.close()
  })

  test('answers exactly like an unknown name, signed in and out, and is logged once', async () => {
    const logger = recordingLogger()
    const handler = createChartsHandler({
      metrics: [ghost, count],
      permissions: permissions(),
      logger,
      now: () => NOW,
      rateLimit: false,
    })
    for (const actor of [null, USER]) {
      const ctx = { actor, tenantId: TENANT_A }
      for (let i = 0; i < 3; i += 1) {
        const off = await call(handler, '/metrics/ghosts.count', ctx)
        const unknown = await call(handler, '/metrics/ghosts.unknown', ctx)
        expect(off.status).toBe(actor === null ? 401 : 404)
        expect(off.body).toEqual(unknown.body)
        await call(handler, '/manifest', ctx)
      }
    }
    const failed = () => logger.lines.filter((line) => line.startsWith('charts.metric_failed'))
    expect(failed()).toHaveLength(1)
    expect(failed()[0]).toContain('ghosts.count')
    // A schema that still lacks the table changes nothing: no re-check, no new log line.
    registerSchema(snapshot)
    await call(handler, '/metrics/ghosts.count', { actor: USER, tenantId: TENANT_A })
    expect(failed()).toHaveLength(1)
    // Once the table is back, the metric answers again, without a restart.
    registerSchema({
      ...snapshot,
      tables: { ...snapshot.tables, ghosts: { ...snapshot.tables['invoices'], name: 'ghosts' } },
    } as typeof snapshot)
    try {
      expect(asModel(Ghost).info().name).toBe('ghosts')
      const healed = await call(handler, '/manifest', { actor: USER, tenantId: TENANT_A })
      expect(JSON.stringify(healed.body)).toContain('ghosts.count')
    } finally {
      registerSchema(snapshot)
    }
    expect(
      (await call(handler, '/metrics/invoices.count', { actor: USER, tenantId: TENANT_A })).status,
    ).toBe(200)
  })

  test('the manifest counts against the request budget', async () => {
    const handler = createChartsHandler({
      metrics: [ghost, count],
      permissions: permissions(),
      now: () => NOW,
      rateLimit: { requests: 2, perSeconds: 60 },
    })
    const ctx = { actor: USER, tenantId: TENANT_A }
    expect((await call(handler, '/manifest', ctx)).status).toBe(200)
    expect((await call(handler, '/manifest', ctx)).status).toBe(200)
    expect((await call(handler, '/manifest', ctx)).status).toBe(429)
  })
})

describe("field rules come from the metric's own table", () => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
  })
  afterAll(async () => {
    await connection.close()
  })
  beforeEach(async () => {
    await clearTables(connection)
    await seedInvoices(TENANT_A, [{ status: 'paid', total: '10.00', customer_id: 1 }])
  })

  test('a foreign permission resource cannot open fields the table hides', async () => {
    const metric = defineMetric({
      name: 'invoices.by-status',
      model: Invoice,
      permission: 'billing',
      aggregate: { fn: 'sum', field: 'total' },
      groupBy: 'customer_id',
      dateField: false,
    })
    const provider = permissions()
    const rules: Record<string, readonly string[]> = {
      // The foreign resource allows everything; the table's own rules hide `status`.
      billing: ['total', 'status', 'customer_id', 'created_at'],
      invoice: ['total', 'customer_id', 'created_at'],
    }
    const asked: string[] = []
    const handler = createChartsHandler({
      metrics: [metric],
      permissions: {
        ...provider,
        filterableFields: async (_actor, resource) => {
          asked.push(resource)
          return new Set(rules[resource] ?? [])
        },
      },
      now: () => NOW,
      rateLimit: false,
    })
    const ctx = { actor: USER, tenantId: TENANT_A }
    expect((await call(handler, '/metrics/invoices.by-status', ctx)).status).toBe(200)
    expect(asked).toEqual(expect.arrayContaining(['billing', 'invoice']))
    const refused = await call(handler, '/metrics/invoices.by-status?groupBy=status', ctx)
    expect(refused.status).toBe(422)
    expect(issueCodes(refused).length).toBeGreaterThan(0)
    expect(JSON.stringify(refused.body)).not.toContain('status,')
    const filtered = await call(handler, '/metrics/invoices.by-status?filter[status]=paid', ctx)
    expect(filtered.status).toBe(422)
    // Neither resource allowing it closes the field, as before.
    rules['billing'] = ['status', 'customer_id', 'created_at']
    const narrowed = createChartsHandler({
      metrics: [metric],
      permissions: {
        ...provider,
        filterableFields: async (_actor, resource) => new Set(rules[resource] ?? []),
      },
      now: () => NOW,
      rateLimit: false,
    })
    expect((await call(narrowed, '/metrics/invoices.by-status', ctx)).status).toBe(404)
  })
})

describe('relation keys that are not ids', () => {
  test('are marked as stored text; numeric and UUID ids are not', async () => {
    // Opening an engine registers the fixture schema the metrics are checked against.
    const connection = await openEngine('sqlite')
    await connection.close()
    const byCustomer = resolveMetric(
      defineMetric({
        name: 'invoices.by-customer',
        model: Invoice,
        aggregate: 'count',
        groupBy: 'customer_id',
        dateField: false,
      }),
    ).groups[0]
    const byStatus = resolveMetric(
      defineMetric({
        name: 'invoices.by-status',
        model: Invoice,
        aggregate: 'count',
        groupBy: 'status',
      }),
    ).groups[0]
    expect(byCustomer?.kind).toBe('relation')
    const uuid = '0193a0b2-0000-7000-8000-00000000000a'
    expect(hasOpenKeys(byCustomer, ['1', '90071992547409930', uuid, '__other__', '__none__'])).toBe(
      false,
    )
    for (const key of ['acme', '<b>1</b>', '1.5', '-1', ' 1', '']) {
      expect(hasOpenKeys(byCustomer, ['1', key])).toBe(true)
    }
    // Declared groupings never carry the marker.
    expect(hasOpenKeys(byStatus, ['anything'])).toBe(false)
    expect(hasOpenKeys(undefined, ['anything'])).toBe(false)
  })

  test('a text value in a foreign id column fails closed, never named', async () => {
    const connection = await openEngine('sqlite')
    try {
      await clearTables(connection)
      const handler = createChartsHandler({
        metrics: [
          defineMetric({
            name: 'invoices.by-customer',
            model: Invoice,
            aggregate: 'count',
            groupBy: 'customer_id',
            dateField: false,
          }),
        ],
        permissions: permissions(),
        now: () => NOW,
        rateLimit: false,
      })
      await seedInvoices(TENANT_A, [{ customer_id: 1 }, { customer_id: 2 }])
      await runWithoutTenant('test: a text value in a foreign id column', async () => {
        await connection.run(
          sql`UPDATE "invoices" SET "customer_id" = '<b>acme</b>' WHERE "customer_id" = 2`,
        )
      })
      const answer = await call(handler, '/metrics/invoices.by-customer', {
        actor: USER,
        tenantId: TENANT_A,
      })
      expect(answer.status).toBe(500)
      expect(JSON.stringify(answer.body)).not.toContain('acme')
    } finally {
      await connection.close()
    }
  })
})
