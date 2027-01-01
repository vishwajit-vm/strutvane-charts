/**
 * The provider through the framework's real application and hooks (driven the way the framework's
 * HTTP layer drives them): access without a PermissionProvider (local development: this computer
 * only), the settings, the cache wiring and the metrics token.
 */
import { tmpdir } from 'node:os'
import { CacheManagerToken, PolicyRegistry, PolicyRegistryToken } from '@strutvane/framework'
import type {
  HttpRequestHookPayload,
  Logger,
  PermissionProvider,
} from '@strutvane/framework/contracts'
import {
  createApp,
  HooksToken,
  LoggerToken,
  PermissionProviderToken,
} from '@strutvane/framework/core'
import type { Connection } from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import chartsProvider, {
  ChartsMetricsToken,
  type ChartsProviderOptions,
  createChartsProvider,
  readConfig,
} from '../src/provider.ts'
import { defineMetric } from '../src/server/metric.ts'
import { Invoice, openEngine, Post, permissions, TENANT_A, USER } from './support/fixture.ts'
import { OPEN_POLICY } from './support/policies.ts'

const count = defineMetric({
  name: 'invoices.count',
  model: Invoice,
  aggregate: 'count',
  dateField: false,
})

interface Booted {
  readonly ask: (
    url: string,
    extra?: { clientAddress?: string; host?: string; actor?: typeof USER | null },
  ) => Promise<Response | undefined>
  readonly warnings: string[]
  /** `logger.error` calls: the message and its fields. */
  readonly errors: { readonly message: string; readonly fields: Record<string, unknown> }[]
}

/** A hook answer's JSON body (fails the test when the hook did not answer). */
async function json(response: Response | undefined): Promise<unknown> {
  if (response === undefined) throw new Error('the charts hook did not answer')
  return response.json()
}

async function boot(
  options: ChartsProviderOptions & {
    readonly charts?: Record<string, unknown>
    readonly bind?: (app: ReturnType<typeof createApp>) => void
    /** `none`: no policy for the test models; `unbound`: no registry at all (both deny). */
    readonly policies?: 'none' | 'unbound'
  } = {},
): Promise<Booted> {
  const app = createApp({
    config: options.charts === undefined ? {} : { charts: options.charts },
    providers: [createChartsProvider(options)],
  })
  const warnings: string[] = []
  const errors: Booted['errors'] = []
  const quiet: Logger = {
    child: () => quiet,
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: (message: string, fields?: Record<string, unknown>) => {
      warnings.push(`${message} ${JSON.stringify(fields ?? {})}`)
    },
    error: (message: string, fields?: Record<string, unknown>) => {
      errors.push({ message, fields: fields ?? {} })
    },
    fatal: () => undefined,
    isLevelEnabled: () => true,
    flush: async () => undefined,
  }
  app.container.value(LoggerToken, quiet)
  // The grants and the provider's wiring are under test here: the models' policies are open.
  // (A model without a policy shows no chart: test/server/policy.test.ts.)
  // The framework's Application binds the registry itself; this bare kernel needs one.
  const registry = new PolicyRegistry(tmpdir(), app.container)
  if (options.policies === undefined)
    for (const model of [Invoice, Post]) registry.register(model, OPEN_POLICY)
  if (options.policies !== 'unbound') app.container.value(PolicyRegistryToken, registry)
  options.bind?.(app)
  await app.boot()
  const hooks = app.make(HooksToken)
  return {
    warnings,
    errors,
    async ask(url, extra = {}) {
      const headers = extra.host === undefined ? undefined : { host: extra.host }
      const payload: HttpRequestHookPayload = {
        request: new Request(url, headers === undefined ? {} : { headers }),
        actor: extra.actor === undefined ? USER : extra.actor,
        tenant: { id: TENANT_A, strategy: 'shared' },
        ...(extra.clientAddress === undefined ? {} : { clientAddress: extra.clientAddress }),
      }
      const out = (await hooks.run('http.onRequest', payload)) as HttpRequestHookPayload
      return out.response
    },
  }
}

describe('charts provider', () => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
  })
  afterAll(async () => {
    await connection.close()
  })

  test('the default export is the provider with default options', () => {
    expect(chartsProvider.name).toBe('@strutvane/charts')
  })

  describe('local development without a PermissionProvider', () => {
    const local = { metrics: [count], env: { APP_ENV: 'local' } }

    test('open to this computer: loopback host and loopback peer', async () => {
      const app = await boot(local)
      for (const [url, peer] of [
        ['http://localhost:3000/api/_charts/manifest', '127.0.0.1'],
        ['http://127.0.0.1/api/_charts/manifest', '::1'],
        ['http://[::1]:8080/api/_charts/manifest', '::ffff:127.0.0.1'],
      ] as const) {
        const response = await app.ask(url, { clientAddress: peer })
        expect(response?.status, `${url} from ${peer}`).toBe(200)
      }
      expect(
        (
          await app.ask('http://localhost/api/_charts/metrics/invoices.count', {
            clientAddress: '127.0.0.1',
          })
        )?.status,
      ).toBe(200)
      expect(app.warnings.join('\n')).toContain('this computer only')
    })

    test('closed to everything else: unknown or remote peers, other hosts, lookalikes', async () => {
      const app = await boot(local)
      const cases: [string, { clientAddress?: string; host?: string }][] = [
        ['http://localhost/api/_charts/manifest', {}],
        ['http://localhost/api/_charts/manifest', { clientAddress: '10.0.0.5' }],
        ['http://localhost/api/_charts/manifest', { clientAddress: '192.168.1.20' }],
        ['http://localhost/api/_charts/manifest', { clientAddress: 'localhost' }],
        ['http://app.example.test/api/_charts/manifest', { clientAddress: '127.0.0.1' }],
        ['http://localhost.example.test/api/_charts/manifest', { clientAddress: '127.0.0.1' }],
        ['http://127.0.0.1.nip.io/api/_charts/manifest', { clientAddress: '127.0.0.1' }],
        [
          'http://localhost/api/_charts/manifest',
          { clientAddress: '127.0.0.1', host: 'app.example.test' },
        ],
        ['http://localhost:0/api/_charts/manifest', { clientAddress: '127.0.0.1' }],
      ]
      for (const [url, extra] of cases) {
        const response = await app.ask(url, extra)
        const body = (await response?.json()) as { metrics?: unknown[] }
        // The manifest of a closed provider lists nothing.
        expect(body.metrics, `${url} ${JSON.stringify(extra)}`).toEqual([])
        const metric = await app.ask(url.replace('/manifest', '/metrics/invoices.count'), extra)
        expect(metric?.status).toBe(404) // hidden like an unknown name
      }
      const anonymous = await app.ask(
        'http://app.example.test/api/_charts/metrics/invoices.count',
        {
          clientAddress: '10.0.0.5',
          actor: null,
        },
      )
      expect(anonymous?.status).toBe(401)
    })

    test('outside APP_ENV=local, closed even from this computer', async () => {
      for (const env of [{ APP_ENV: 'production' }, { APP_ENV: 'staging' }, {}]) {
        const app = await boot({ metrics: [count], env })
        const response = await app.ask('http://localhost/api/_charts/metrics/invoices.count', {
          clientAddress: '127.0.0.1',
        })
        expect(response?.status).toBe(404)
        expect(app.warnings.join('\n')).toContain('no chart is visible')
      }
    })

    test('reads APP_ENV from the process by default', async () => {
      vi.stubEnv('APP_ENV', 'production')
      const app = await boot({ metrics: [count] })
      const response = await app.ask('http://localhost/api/_charts/metrics/invoices.count', {
        clientAddress: '127.0.0.1',
      })
      expect(response?.status).toBe(404)
    })
  })

  test('with a PermissionProvider bound, it decides for every client', async () => {
    const bound: PermissionProvider = permissions()
    const app = await boot({
      metrics: [count],
      env: { APP_ENV: 'local' },
      bind: (a) => a.container.value(PermissionProviderToken, bound),
    })
    const response = await app.ask('http://app.example.test/api/_charts/metrics/invoices.count', {
      clientAddress: '203.0.113.9',
    })
    expect(response?.status).toBe(200)
  })

  test('a metric whose model has no policy is hidden, though the permission allows it', async () => {
    const app = await boot({
      metrics: [count],
      env: { APP_ENV: 'production' },
      policies: 'none',
      bind: (a) => a.container.value(PermissionProviderToken, permissions()),
    })
    const response = await app.ask('http://app.example.test/api/_charts/metrics/invoices.count')
    expect(response?.status).toBe(404)
    const manifest = await app.ask('http://app.example.test/api/_charts/manifest')
    expect(((await json(manifest)) as { metrics: unknown[] }).metrics).toEqual([])
    // No PolicyRegistry at all: hidden too, with a warning.
    const unbound = await boot({
      metrics: [count],
      env: { APP_ENV: 'production' },
      policies: 'unbound',
      bind: (a) => a.container.value(PermissionProviderToken, permissions()),
    })
    expect(
      (await unbound.ask('http://app.example.test/api/_charts/metrics/invoices.count'))?.status,
    ).toBe(404)
    expect(unbound.warnings.some((w) => w.startsWith('charts.no_policy_registry'))).toBe(true)
  })

  test('metrics come from the token when no option is given', async () => {
    const app = await boot({
      env: { APP_ENV: 'production' },
      bind: (a) => {
        a.container.value(ChartsMetricsToken, [count])
        a.container.value(PermissionProviderToken, permissions())
      },
    })
    const response = await app.ask('http://app.example.test/api/_charts/manifest')
    expect(((await json(response)) as { metrics: { name: string }[] }).metrics).toEqual([
      expect.objectContaining({ name: 'invoices.count' }),
    ])
    // No metrics bound at all: an empty manifest, not a failure.
    const empty = await boot({
      env: { APP_ENV: 'production' },
      bind: (a) => a.container.value(PermissionProviderToken, permissions()),
    })
    const answer = await empty.ask('http://app.example.test/api/_charts/manifest')
    expect(((await json(answer)) as { metrics: unknown[] }).metrics).toEqual([])
  })

  test('other requests pass through; a disabled provider answers nothing', async () => {
    const app = await boot({ metrics: [count], env: { APP_ENV: 'local' } })
    expect(await app.ask('http://localhost/api/invoices', { clientAddress: '127.0.0.1' })).toBe(
      undefined,
    )
    const off = await boot({
      metrics: [count],
      env: { APP_ENV: 'local' },
      charts: { enabled: false },
    })
    expect(
      await off.ask('http://localhost/api/_charts/manifest', { clientAddress: '127.0.0.1' }),
    ).toBe(undefined)
  })

  test('a custom path, a request budget and no-limit settings are honoured', async () => {
    const app = await boot({
      metrics: [count],
      env: { APP_ENV: 'local' },
      charts: { path: '/charts', rateLimit: 1, maxConcurrent: 2, maxGroups: 10, maxRows: 10 },
    })
    const url = 'http://localhost/charts/metrics/invoices.count'
    expect((await app.ask(url, { clientAddress: '127.0.0.1' }))?.status).toBe(200)
    expect((await app.ask(url, { clientAddress: '127.0.0.1' }))?.status).toBe(429)
    const open = await boot({
      metrics: [count],
      env: { APP_ENV: 'local' },
      charts: { rateLimit: false },
    })
    for (let i = 0; i < 70; i += 1)
      expect(
        (
          await open.ask('http://localhost/api/_charts/metrics/invoices.count', {
            clientAddress: '127.0.0.1',
          })
        )?.status,
      ).toBe(200)
  })

  test('the app cache store is used with a 60-second default TTL, and 0 turns it off', async () => {
    const ttls: (number | undefined)[] = []
    const stores: (string | undefined)[] = []
    const bindCache = (a: ReturnType<typeof createApp>) => {
      const store = {
        get: async () => undefined,
        put: async (_key: string, _value: unknown, ttl?: number) => {
          ttls.push(ttl)
        },
      }
      a.container.value(CacheManagerToken, {
        store: (name?: string) => {
          stores.push(name)
          return store
        },
      } as unknown as never)
    }
    const app = await boot({
      metrics: [count],
      env: { APP_ENV: 'local' },
      charts: { cacheStore: 'charts' },
      bind: bindCache,
    })
    await app.ask('http://localhost/api/_charts/metrics/invoices.count', {
      clientAddress: '127.0.0.1',
    })
    expect(ttls).toEqual([60])
    expect(stores).toEqual(['charts'])
    const off = await boot({
      metrics: [count],
      env: { APP_ENV: 'local' },
      charts: { cacheTtl: 0 },
      bind: bindCache,
    })
    await off.ask('http://localhost/api/_charts/metrics/invoices.count', {
      clientAddress: '127.0.0.1',
    })
    expect(ttls).toEqual([60])
  })

  describe('one invalid metric never takes the app down', () => {
    // The lead's 0.1.1 report: one metric naming a column it can't use failed the whole boot.
    const broken = defineMetric({
      name: 'invoices.secret',
      model: Invoice,
      aggregate: { fn: 'sum', field: 'api_token' },
    })
    const production = { APP_ENV: 'production' }
    const withPermissions = (a: ReturnType<typeof createApp>) =>
      a.container.value(PermissionProviderToken, permissions())
    const base = 'http://app.example.test/api/_charts'

    test('the app boots; the invalid metric answers like an unknown name; the others work', async () => {
      const printed = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const app = await boot({ metrics: [broken, count], env: production, bind: withPermissions })
      expect((await app.ask(`${base}/metrics/invoices.count`))?.status).toBe(200)
      const off = await app.ask(`${base}/metrics/invoices.secret`)
      const unknown = await app.ask(`${base}/metrics/invoices.nothing`)
      expect(off?.status).toBe(404)
      expect(await off?.text()).toBe(await unknown?.text())
      // Signed out it is the same 401 as every other name (no enumeration).
      const guest = await app.ask(`${base}/metrics/invoices.secret`, { actor: null })
      const guestUnknown = await app.ask(`${base}/metrics/invoices.nothing`, { actor: null })
      expect(guest?.status).toBe(401)
      expect(await guest?.text()).toBe(await guestUnknown?.text())
      const manifest = (await json(await app.ask(`${base}/manifest`))) as {
        metrics: { name: string }[]
      }
      expect(manifest.metrics.map((metric) => metric.name)).toEqual(['invoices.count'])
      // Logged once at boot, at error level, with where the metric is defined and the fix.
      expect(app.errors).toHaveLength(1)
      expect(app.errors[0]?.message).toBe('charts.metric_invalid')
      expect(app.errors[0]?.fields).toMatchObject({
        metric: 'invoices.secret',
        definedAt: expect.stringMatching(/^test\/provider\.test\.ts:\d+:\d+$/),
        error: expect.stringContaining('"api_token" is not a usable number'),
        effect: expect.stringContaining('switched off'),
      })
      // Outside local development nothing is printed: the logger is the report.
      expect(printed).not.toHaveBeenCalled()
    })

    test('APP_ENV=local prints a framed report: the metric, the problem, the file and the fix', async () => {
      const printed = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const app = await boot({ metrics: [broken, count], env: { APP_ENV: 'local' } })
      expect(printed).toHaveBeenCalledTimes(1)
      const text = String(printed.mock.calls[0]?.[0])
      expect(text).toContain('metric "invoices.secret" is invalid and has been switched off')
      expect(text).toContain('"api_token" is not a usable number')
      expect(text).toMatch(/Defined at: test\/provider\.test\.ts:\d+:\d+/)
      expect(text).toContain('every other metric keep working')
      expect(text).toContain('Fix:')
      expect(text).toContain('='.repeat(78))
      const local = { clientAddress: '127.0.0.1' }
      expect(
        (await app.ask('http://localhost/api/_charts/metrics/invoices.count', local))?.status,
      ).toBe(200)
      expect(
        (await app.ask('http://localhost/api/_charts/metrics/invoices.secret', local))?.status,
      ).toBe(404)
    })

    test('a metric without a known source still names the usual file', async () => {
      const printed = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const limit = Error.stackTraceLimit
      Error.stackTraceLimit = 0
      let nameless: ReturnType<typeof defineMetric>
      try {
        nameless = defineMetric({
          name: 'invoices.nameless',
          model: Invoice,
          aggregate: { fn: 'sum', field: 'api_token' },
        })
      } finally {
        Error.stackTraceLimit = limit
      }
      const app = await boot({ metrics: [nameless], env: { APP_ENV: 'local' } })
      expect(String(printed.mock.calls[0]?.[0])).toContain(
        'Defined at: app/charts/metrics.ts (or wherever the metric is defined)',
      )
      expect(app.errors[0]?.fields['definedAt']).toBe(null)
    })

    test('two metrics with one name: both are switched off (reported once), the rest work', async () => {
      const twin = defineMetric({
        name: 'invoices.count',
        model: Invoice,
        aggregate: 'count',
        groupBy: 'status',
        dateField: false,
      })
      const other = defineMetric({
        name: 'invoices.by-status',
        model: Invoice,
        aggregate: 'count',
        groupBy: 'status',
        dateField: false,
      })
      const app = await boot({
        metrics: [count, twin, other],
        env: production,
        bind: withPermissions,
      })
      expect((await app.ask(`${base}/metrics/invoices.count`))?.status).toBe(404)
      expect((await app.ask(`${base}/metrics/invoices.by-status`))?.status).toBe(200)
      expect(app.errors).toHaveLength(1)
      expect(String(app.errors[0]?.fields['error'])).toContain(
        '2 metrics are named "invoices.count"',
      )
    })

    test("the lead's string grouping boots and answers", async () => {
      const byAuthor = defineMetric({
        name: 'posts.by_author',
        model: Post,
        aggregate: 'count',
        groupBy: { field: 'name' },
        limit: 10,
      })
      const app = await boot({ metrics: [byAuthor], env: production, bind: withPermissions })
      expect(app.errors).toEqual([])
      const answer = await app.ask(`${base}/metrics/posts.by_author`)
      expect(answer?.status).toBe(200)
      expect(((await json(answer)) as { meta: { groupKind: string } }).meta.groupKind).toBe(
        'category',
      )
    })
  })
})

describe('readConfig', () => {
  const read = (charts: unknown) => readConfig({ settings: { charts } } as never)

  test('absent is the defaults; every known setting is read', () => {
    expect(readConfig({ settings: {} } as never)).toEqual({})
    expect(
      read({
        enabled: false,
        path: '/x',
        cacheTtl: 5,
        cacheStore: 'redis',
        maxGroups: 50,
        maxRows: 100,
        rateLimit: false,
        maxConcurrent: 8,
      }),
    ).toEqual({
      enabled: false,
      path: '/x',
      cacheTtl: 5,
      cacheStore: 'redis',
      maxGroups: 50,
      maxRows: 100,
      rateLimit: false,
      maxConcurrent: 8,
    })
    expect(read({ rateLimit: 120 })).toEqual({ rateLimit: 120 })
  })

  test('a wrong shape or value fails the boot, naming the setting', () => {
    expect(() => read('yes')).toThrow(/must export an object/)
    expect(() => read([])).toThrow(/must export an object/)
    expect(() => read({ cachettl: 5 })).toThrow(/unknown setting "cachettl"/)
    for (const [key, value] of [
      ['enabled', 'yes'],
      ['path', 'no-slash'],
      ['path', 3],
      ['cacheTtl', -1],
      ['cacheTtl', 1.5],
      ['cacheStore', ''],
      ['cacheStore', 1],
      ['maxGroups', 0],
      ['maxGroups', 1_000_001],
      ['maxGroups', 2.5],
      ['maxRows', 0],
      ['rateLimit', 0],
      ['rateLimit', true],
      ['maxConcurrent', 0],
      ['maxConcurrent', 'four'],
    ] as const)
      expect(() => read({ [key]: value }), `${key}=${String(value)}`).toThrow(`"${key}"`)
  })
})
