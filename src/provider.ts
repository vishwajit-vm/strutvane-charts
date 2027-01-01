/**
 * `@strutvane/charts/provider`: the provider an app lists in `bootstrap/providers.ts` (the
 * installer adds it). It serves the charts endpoints (`/api/_charts/metrics/<name>`,
 * `/api/_charts/manifest`) for the metrics the app binds.
 *
 * It connects to the app only through the framework's public seams (integration map: container
 * tokens and hooks), never through another add-on:
 * - **`ChartsMetricsToken`**: the app binds its metrics in its own service provider:
 *   ```ts
 *   import { ChartsMetricsToken } from '@strutvane/charts/provider'
 *   import { metrics } from '../charts/metrics.ts'
 *   app.container.value(ChartsMetricsToken, metrics)
 *   ```
 * - **`PolicyRegistryToken`**: the app's class policies. Each metric's model policy must allow
 *   `viewAny` and its `viewScope` narrows the rows, on top of the permission below (a role grant
 *   carries no row rule on a table without a tenant column). A model without a policy shows no
 *   chart. In the local no-permission mode below, policies are not asked (no one is signed in).
 * - **`PermissionProviderToken`**: `viewAny`, the row filter and the readable fields (bound by
 *   `@strutvane/auth` or any implementation). Without one, charts are open only while
 *   `APP_ENV=local` **and** only to requests from this computer (addressed to a loopback host from
 *   a loopback peer, `server/loopback.ts`), with a warning; every other request, and every request
 *   outside `APP_ENV=local`, is answered 401 (signed out) or 404 (signed in), like an unknown metric.
 * - **`http.onRequest`** (handler `charts.serve`, after `auth.identity`): requests under the charts
 *   path are answered here with the actor and tenant the identity layer resolved; every other
 *   request passes through untouched.
 * - **`LoggerToken`** for failures and **`CacheManagerToken`** when caching is on.
 *
 * Settings come from `config/charts.ts` (key `charts`): `enabled`, `path`, `cacheTtl`,
 * `cacheStore`, `maxGroups`, `maxRows`, `rateLimit`, `maxConcurrent`. Metrics are code (they hold model classes), so they come from the
 * token, never from a config file (config may be cached as JSON).
 *
 * Failure scenarios:
 * - **No `config/charts.ts`:** the defaults (enabled, `/api/_charts`, a 60-second cache when the
 *   app has a cache store, 10,000 groups, 60 requests per actor per minute, 4 computations at once).
 * - **An invalid setting:** the boot fails naming it; a typo must never silently change limits.
 * - **A metric that doesn't fit its model** (an unusable or missing column, a unique column as a
 *   group, two metrics with one name): **that metric is switched off and the app boots.** It
 *   answers exactly like an unknown name (401 signed out, 404 signed in) and is left out of the
 *   manifest; every other metric keeps working. The reason is logged as `charts.metric_invalid`
 *   (error level) with the file and line the metric was defined at, and in `APP_ENV=local` it is
 *   also printed to the terminal, framed, with how to fix it. Why not fail the boot: columns
 *   change with every migration, so a chart must never be able to take a whole app down (the
 *   0.1.1 behaviour). Mistakes in a metric's *shape* (a bad name, `limit: 100`) still throw where
 *   `defineMetric` is called, like a type error, because they show on the very first run.
 * - **A metric whose model's schema isn't registered yet** (some test setups): checked on its
 *   first request instead.
 *
 * @module
 */
import {
  allowAllPermissions,
  CacheManagerToken,
  denyAllPermissions,
  PolicyRegistryToken,
} from '@strutvane/framework'
import {
  HTTP_HOOKS,
  type HttpRequestHookPayload,
  type Logger,
  type PermissionProvider,
} from '@strutvane/framework/contracts'
import {
  type Application,
  defineProvider,
  HooksToken,
  LoggerToken,
  PermissionProviderToken,
  type Provider,
  type Token,
  token,
} from '@strutvane/framework/core'
import type { ChartsCache } from './server/cache.ts'
import { DEFAULT_MAX_GROUPS, DEFAULT_MAX_ROWS, MAX_GROUPS_LIMIT } from './server/engine.ts'
import { type ChartsHandler, createChartsHandler, DEFAULT_CACHE_TTL } from './server/handler.ts'
import { DEFAULT_MAX_CONCURRENT, DEFAULT_RATE_LIMIT } from './server/limiter.ts'
import { isLocalRequest } from './server/loopback.ts'
import { type Metric, metricSource, resolveMetric } from './server/metric.ts'
import type { ChartsPolicies } from './server/policy.ts'
import { printBootReport } from './server/report.ts'
import { DEFAULT_BASE_PATH } from './shared/contract.ts'
import { ChartsDefinitionError } from './shared/widgets.ts'

/**
 * The app's metrics: bind them in your service provider.
 *
 * @example
 * app.container.value(ChartsMetricsToken, [revenue, perMonth])
 */
export const ChartsMetricsToken: Token<readonly Metric[]> = token<readonly Metric[]>(
  'strutvane.charts.metrics',
)

/**
 * `config/charts.ts`: the data-only settings.
 *
 * @example
 * export default defineConfig((env) => ({ enabled: true, cacheTtl: env.integer('CHARTS_CACHE_TTL', 0) }))
 */
export interface ChartsConfig {
  /** Serve the endpoints at all. Default `true`. */
  readonly enabled?: boolean
  /** URL prefix. Default `/api/_charts`. */
  readonly path?: string
  /** Seconds to cache a result (per tenant, user and request). Default 60; 0 turns it off. */
  readonly cacheTtl?: number
  /** Which framework cache store to use. Default: the app's default store. */
  readonly cacheStore?: string
  /**
   * The most groups (group x split cells) one grouped metric may have; more is a 422 that asks
   * for a shorter period. Default 10,000.
   */
  readonly maxGroups?: number
  /**
   * The most rows a metric computed from rows may read: a string group on MySQL/MariaDB, or an
   * exact sum of a decimal over 15 digits on SQLite. Default 20,000.
   */
  readonly maxRows?: number
  /** Chart and manifest requests per actor per minute, or `false` for no limit. Default 60. */
  readonly rateLimit?: number | false
  /** Chart computations running at once in this process. Default 4. */
  readonly maxConcurrent?: number
}

/** Options for {@link createChartsProvider}. */
export interface ChartsProviderOptions {
  /** Metrics, instead of (and overriding) the ones bound with {@link ChartsMetricsToken}. */
  readonly metrics?: readonly Metric[]
  /** Environment to read `APP_ENV` from. Default: `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>
}

/** The config key the installer registers `config/charts.ts` under. */
export const CONFIG_KEY = 'charts'

/** Name of the `http.onRequest` handler, for other packages' ordering hints. */
export const HOOK_NAME = 'charts.serve'

/**
 * Create the charts provider (a factory, so every app and test gets fresh state).
 *
 * @example
 * // bootstrap/providers.ts
 * import { createChartsProvider } from '@strutvane/charts/provider'
 * export default [AppServiceProvider, createChartsProvider()]
 */
export function createChartsProvider(options: ChartsProviderOptions = {}): Provider {
  return defineProvider({
    name: '@strutvane/charts',
    register() {
      // Nothing to bind: the metrics token is the app's to bind.
    },
    boot(app) {
      const cfg = readConfig(app)
      if (cfg.enabled === false) return
      const logger = app.container.has(LoggerToken)
        ? app.make(LoggerToken).child({ component: 'charts' })
        : undefined
      const env = options.env ?? process.env
      const metrics = usableMetrics(
        options.metrics ??
          (app.container.has(ChartsMetricsToken) ? app.make(ChartsMetricsToken) : []),
        logger,
        env['APP_ENV'] === 'local',
      )
      const access = permissionsFor(app, env, logger)
      const cache = cacheFor(app, cfg)
      const policies = policiesFor(app, logger)
      const build = (
        permissions: PermissionProvider,
        chartPolicies: ChartsPolicies,
      ): ChartsHandler =>
        createChartsHandler({
          metrics,
          permissions,
          policies: chartPolicies,
          basePath: cfg.path ?? DEFAULT_BASE_PATH,
          ...(logger === undefined ? {} : { logger }),
          ...(cache === undefined ? {} : { cache, cacheTtl: cfg.cacheTtl ?? DEFAULT_CACHE_TTL }),
          maxGroups: cfg.maxGroups ?? DEFAULT_MAX_GROUPS,
          maxRows: cfg.maxRows ?? DEFAULT_MAX_ROWS,
          rateLimit:
            cfg.rateLimit === false
              ? false
              : { requests: cfg.rateLimit ?? DEFAULT_RATE_LIMIT.requests, perSeconds: 60 },
          maxConcurrent: cfg.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
        })
      // Local development without a PermissionProvider: open to this computer only, and then no
      // one is signed in for a policy to ask about.
      const charts = build(access.permissions, access.localOnly ? OPEN_LOCALLY : policies)
      const closed = access.localOnly ? build(denyAllPermissions(), NO_POLICIES) : charts
      app.make(HooksToken).on(
        HTTP_HOOKS.request,
        async (payload, control) => {
          const p = payload as HttpRequestHookPayload
          if (!charts.matches(p.request)) return undefined
          control.stop()
          const handler =
            access.localOnly && !isLocalRequest(p.request, p.clientAddress) ? closed : charts
          const answered: HttpRequestHookPayload = {
            ...p,
            response: await handler.fetch(p.request, {
              actor: p.actor,
              ...(p.tenant === undefined ? {} : { tenantId: p.tenant.id }),
            }),
          }
          return answered
        },
        { name: HOOK_NAME, after: ['auth.identity'] },
      )
    },
  })
}

/**
 * The metrics to serve: every metric checked against its model now, and the invalid ones left
 * out (fail closed for that metric only) and reported (see the module docs). Metrics sharing a
 * name are all left out: which one was meant can't be known. A metric whose model's schema isn't
 * registered yet (some test setups) is kept and checked on its first request instead.
 */
function usableMetrics(
  metrics: readonly Metric[],
  logger: Logger | undefined,
  local: boolean,
): Metric[] {
  const named = new Map<string, number>()
  for (const metric of metrics) named.set(metric.name, (named.get(metric.name) ?? 0) + 1)
  const usable: Metric[] = []
  const duplicatesReported = new Set<string>()
  for (const metric of metrics) {
    if ((named.get(metric.name) ?? 0) > 1) {
      if (!duplicatesReported.has(metric.name)) {
        duplicatesReported.add(metric.name)
        reportInvalid(
          metric,
          `${named.get(metric.name)} metrics are named "${metric.name}". Names must be unique: rename all but one.`,
          logger,
          local,
        )
      }
      continue
    }
    try {
      resolveMetric(metric)
    } catch (error) {
      if (error instanceof ChartsDefinitionError) {
        reportInvalid(metric, error.message, logger, local)
        continue
      }
      logger?.debug('charts.metric_check_deferred', {
        metric: metric.name,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
    usable.push(metric)
  }
  return usable
}

/** Log an invalid metric (error level), and in local development also print it, framed. */
function reportInvalid(
  metric: Metric,
  problem: string,
  logger: Logger | undefined,
  local: boolean,
): void {
  const source = metricSource(metric)
  logger?.error('charts.metric_invalid', {
    metric: metric.name,
    definedAt: source ?? null,
    error: problem,
    effect: SWITCHED_OFF,
  })
  if (local) printBootReport(invalidMetricReport(metric.name, problem, source))
}

const SWITCHED_OFF =
  'This metric is switched off: it answers 404 (401 signed out) and is left out of the manifest. The app and every other metric keep working.'

/**
 * The lines of the local-development report for an invalid metric: what is wrong, where the
 * metric is defined, the effect, and how to fix it.
 */
function invalidMetricReport(name: string, problem: string, source: string | undefined): string[] {
  return [
    `@strutvane/charts: metric "${name}" is invalid and has been switched off.`,
    '',
    `  Problem:    ${problem}`,
    `  Defined at: ${source ?? 'app/charts/metrics.ts (or wherever the metric is defined)'}`,
    `  Effect:     ${SWITCHED_OFF}`,
    '  Fix:        change the metric as the problem says (or remove it), then restart the app.',
  ]
}

/**
 * The app's PermissionProvider. Without one: in local development, open to requests from this
 * computer only (`localOnly`: the hook checks each request); anywhere else, closed (fail closed).
 */
function permissionsFor(
  app: Pick<Application, 'container' | 'make'>,
  env: Readonly<Record<string, string | undefined>>,
  logger: Logger | undefined,
): { readonly permissions: PermissionProvider; readonly localOnly: boolean } {
  if (app.container.has(PermissionProviderToken))
    return { permissions: app.make(PermissionProviderToken), localOnly: false }
  if (env['APP_ENV'] === 'local') {
    logger?.warn('charts.no_permission_provider', {
      detail:
        'No PermissionProvider is bound, so charts are open to requests from this computer only (APP_ENV=local). Install @strutvane/auth or bind one.',
    })
    return { permissions: allowAllPermissions(), localOnly: true }
  }
  logger?.warn('charts.no_permission_provider', {
    detail:
      'No PermissionProvider is bound, so no chart is visible (401 signed out, 404 signed in). Install @strutvane/auth or bind one.',
  })
  return { permissions: denyAllPermissions(), localOnly: false }
}

/** Every model's policy allows everything: only the local, loopback-only open mode uses it. */
const OPEN_LOCALLY: ChartsPolicies = Object.freeze({
  discover: async () => Object.freeze({ before: () => true }),
})

/** No model has a policy: every metric hidden. */
const NO_POLICIES: ChartsPolicies = Object.freeze({ discover: async () => undefined })

/** The app's class policies, or none with a warning (every metric is then hidden: fail closed). */
function policiesFor(
  app: Pick<Application, 'container' | 'make'>,
  logger: Logger | undefined,
): ChartsPolicies {
  if (app.container.has(PolicyRegistryToken)) return app.make(PolicyRegistryToken)
  logger?.warn('charts.no_policy_registry', {
    detail:
      "No PolicyRegistry is bound, so no chart is visible: each metric's model policy decides its rows.",
  })
  return NO_POLICIES
}

/** The framework cache store, when caching is on and the app has a cache. */
function cacheFor(
  app: Pick<Application, 'container' | 'make'>,
  cfg: ChartsConfig,
): ChartsCache | undefined {
  if ((cfg.cacheTtl ?? DEFAULT_CACHE_TTL) <= 0 || !app.container.has(CacheManagerToken))
    return undefined
  return app.make(CacheManagerToken).store(cfg.cacheStore)
}

/**
 * Read and check `config('charts')`. Absent is fine (the defaults); a wrong type is a boot error
 * naming the setting.
 *
 * @example
 * readConfig({ settings: { charts: { cacheTtl: 60 } } }) // { cacheTtl: 60 }
 */
export function readConfig(app: Pick<Application, 'settings'>): ChartsConfig {
  const value: unknown = Reflect.get(app.settings, CONFIG_KEY)
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError('config/charts.ts must export an object (use defineConfig).')
  const raw = value as Readonly<Record<string, unknown>>
  const known = new Set([
    'enabled',
    'path',
    'cacheTtl',
    'cacheStore',
    'maxGroups',
    'maxRows',
    'rateLimit',
    'maxConcurrent',
  ])
  for (const key of Object.keys(raw))
    if (!known.has(key))
      throw new TypeError(
        `config/charts.ts: unknown setting "${key}". Known: ${[...known].join(', ')}.`,
      )
  const out: { -readonly [K in keyof ChartsConfig]: ChartsConfig[K] } = {}
  if (raw['enabled'] !== undefined) {
    if (typeof raw['enabled'] !== 'boolean') throw setting('enabled', 'true or false')
    out.enabled = raw['enabled']
  }
  if (raw['path'] !== undefined) {
    if (typeof raw['path'] !== 'string' || !/^\/[A-Za-z0-9/_-]{0,100}$/.test(raw['path']))
      throw setting('path', 'a path such as /api/_charts (letters, digits, /, _ and -)')
    out.path = raw['path']
  }
  if (raw['cacheTtl'] !== undefined) {
    if (!isWhole(raw['cacheTtl'], 0, 86_400)) throw setting('cacheTtl', 'whole seconds, 0 to 86400')
    out.cacheTtl = raw['cacheTtl']
  }
  if (raw['cacheStore'] !== undefined) {
    if (typeof raw['cacheStore'] !== 'string' || raw['cacheStore'] === '')
      throw setting('cacheStore', 'the name of a cache store in config/cache.ts')
    out.cacheStore = raw['cacheStore']
  }
  if (raw['maxGroups'] !== undefined) {
    if (!isWhole(raw['maxGroups'], 1, MAX_GROUPS_LIMIT))
      throw setting('maxGroups', 'a whole number, 1 to 1000000')
    out.maxGroups = raw['maxGroups']
  }
  if (raw['maxRows'] !== undefined) {
    if (!isWhole(raw['maxRows'], 1, 5_000_000))
      throw setting('maxRows', 'a whole number, 1 to 5000000')
    out.maxRows = raw['maxRows']
  }
  if (raw['rateLimit'] !== undefined) {
    if (raw['rateLimit'] !== false && !isWhole(raw['rateLimit'], 1, 100_000))
      throw setting('rateLimit', 'requests per actor per minute, 1 to 100000, or false')
    out.rateLimit = raw['rateLimit']
  }
  if (raw['maxConcurrent'] !== undefined) {
    if (!isWhole(raw['maxConcurrent'], 1, 1000))
      throw setting('maxConcurrent', 'a whole number, 1 to 1000')
    out.maxConcurrent = raw['maxConcurrent']
  }
  return out
}

function isWhole(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

function setting(name: string, expected: string): TypeError {
  return new TypeError(`config/charts.ts: "${name}" must be ${expected}.`)
}

/** The provider with default options: what the installer registers. */
const chartsProvider: Provider = createChartsProvider()
export default chartsProvider
