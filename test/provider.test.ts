/**
 * The provider through the framework's real application and hooks (driven the way the framework's
 * HTTP layer drives them): access without a PermissionProvider (local development: this computer
 * only), the settings, the cache wiring and the metrics token.
 */
import { CacheManagerToken } from '@strutvane/framework'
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
import { ChartsDefinitionError } from '../src/shared/widgets.ts'
import { Invoice, openEngine, permissions, TENANT_A, USER } from './support/fixture.ts'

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
  } = {},
): Promise<Booted> {
  const app = createApp({
    config: options.charts === undefined ? {} : { charts: options.charts },
    providers: [createChartsProvider(options)],
  })
  const warnings: string[] = []
  const quiet: Logger = {
    child: () => quiet,
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: (message: string, fields?: Record<string, unknown>) => {
      warnings.push(`${message} ${JSON.stringify(fields ?? {})}`)
    },
    error: () => undefined,
    fatal: () => undefined,
    isLevelEnabled: () => true,
    flush: async () => undefined,
  }
  app.container.value(LoggerToken, quiet)
  options.bind?.(app)
  await app.boot()
  const hooks = app.make(HooksToken)
  return {
    warnings,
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
      charts: { path: '/charts', rateLimit: 1, maxConcurrent: 2, maxRows: 10 },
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

  test('a metric naming an unusable column fails the boot', async () => {
    const broken = defineMetric({
      name: 'invoices.secret',
      model: Invoice,
      aggregate: { fn: 'sum', field: 'api_token' },
    })
    const failure = await boot({ metrics: [broken], env: { APP_ENV: 'local' } }).catch(
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).cause).toBeInstanceOf(ChartsDefinitionError)
    expect(String((failure as Error).cause)).toContain('api_token')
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
        maxRows: 100,
        rateLimit: false,
        maxConcurrent: 8,
      }),
    ).toEqual({
      enabled: false,
      path: '/x',
      cacheTtl: 5,
      cacheStore: 'redis',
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
      ['maxRows', 0],
      ['rateLimit', 0],
      ['rateLimit', true],
      ['maxConcurrent', 0],
      ['maxConcurrent', 'four'],
    ] as const)
      expect(() => read({ [key]: value }), `${key}=${String(value)}`).toThrow(`"${key}"`)
  })
})
