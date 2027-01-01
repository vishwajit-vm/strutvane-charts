/**
 * The charts HTTP endpoints, as a plain Web `Request → Response` handler (mounted by the provider
 * through the framework's `http.onRequest` hook, or by any Web-standard server):
 *
 * - `GET {base}/metrics/<name>`: one metric's {@link MetricResult};
 * - `GET {base}/manifest`: the metrics the actor may view ({@link ChartsManifest}).
 *
 * The order of checks is deliberate (spike 16, finding 9):
 * 1. **Method → 405** for anything but GET/HEAD, before the name is looked at, so the answer to a
 *    POST can't tell a real metric from an unknown one.
 * 2. **Unknown or not viewable → one "hidden" answer** ({@link hiddenProblem}), whatever the reason,
 *    so metric names can't be probed: signed out it is always 401 (sign in first), signed in it is
 *    always 404 `not_found`. An unknown name, a metric without `viewAny` and a metric whose fields
 *    the actor can't read all answer exactly the same.
 * 3. **Permission before validation**: a 422 lists allowed field names, which someone without
 *    `viewAny` must not learn. The check matches the framework's list route: allowed when
 *    `can(<permission>.viewAny)` allows it, or when the row filter is not FALSE (conditional rules).
 *    **Then the model's class policy** (`policy.ts`): its `viewAny` must allow too, and its list
 *    scope (`viewScope`) is ANDed into the row filter. The grant alone carries no row rule on a
 *    table without a tenant column; the policy only ever narrows it. No policy: hidden.
 * 4. **Field permissions** (`fields.ts`): the metric is narrowed to the fields the actor may read
 *    (`PermissionProvider.filterableFields`). A metric whose aggregated field, split or date field
 *    is unreadable is hidden like an unknown name; groupings and filters are narrowed.
 * 5. **Request budget → 429** (`limiter.ts`): per actor and tenant, with `Retry-After`.
 * 6. **Validation → 422** with every issue at once.
 * 7. **Compute**, as the request's tenant, through the query builder (`engine.ts`: grouped in
 *    the database, at most `maxGroups` groups, cancelled when the request closes), at most
 *    `maxConcurrent` at once per process (more → 429); results are cached for `cacheTtl` seconds
 *    when a cache is given (default {@link DEFAULT_CACHE_TTL}).
 *
 * Failures: a tenant table queried without a tenant is a 403; a broken policy or an unscopable
 * table is a generic 500 (details go to the logger, never to the client); a cache that fails is a
 * miss. Results are `Cache-Control: private, no-store`.
 *
 * **One bad metric never breaks the others.** A metric whose fields don't fit its model (a
 * {@link ChartsDefinitionError}, e.g. after a migration dropped a column) is switched off: it
 * answers exactly like an unknown name (401/404, so it can't be told apart) and is left out of the
 * manifest, and the reason is logged once (`charts.metric_invalid`, with where it was defined).
 * A metric that can't be checked for another reason (its table is missing after a migration)
 * is switched off the same way, logged once as `charts.metric_failed`: a 500 would tell a real
 * name from a typo. Every other metric keeps answering.
 *
 * @module
 */
import type { Actor, Logger, PermissionProvider, QueryFilter } from '@strutvane/framework/contracts'
import { currentTenant, runWithTenant, TenantRequiredError } from '@strutvane/framework/database'
import {
  type ChartsManifest,
  DEFAULT_BASE_PATH,
  isValidName,
  type MetricInfo,
  type MetricResult,
} from '../shared/contract.ts'
import type { MessageCatalog } from '../shared/messages.ts'
import { viewAnyPermission } from '../shared/permissions.ts'
import { ChartsDefinitionError } from '../shared/widgets.ts'
import {
  type ChartsCache,
  cacheGeneration,
  cacheKey,
  isMetricResult,
  normaliseParams,
} from './cache.ts'
import { isOpenCategory } from './columns.ts'
import { computeMetric, DEFAULT_MAX_GROUPS, DEFAULT_MAX_ROWS, MAX_GROUPS_LIMIT } from './engine.ts'
import { fieldsKey, narrowMetric, readableFields } from './fields.ts'
import {
  createConcurrencyGate,
  createRateLimiter,
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_RATE_LIMIT,
  type RateLimit,
} from './limiter.ts'
import {
  type Metric,
  metricSource,
  type ResolvedMetric,
  resolveMetric,
  schemaToken,
} from './metric.ts'
import {
  type ChartPolicyAccess,
  type ChartsPolicies,
  chartPolicyAccess,
  type PolicyRefusal,
} from './policy.ts'
import { ChartsProblem, jsonResponse, problemResponse } from './problems.ts'
import { planRequest } from './request.ts'

/** The most distinct policy failures logged per handler (a policy message may vary per user). */
const MAX_LOGGED_POLICY_FAILURES = 100

/**
 * How to build the handler.
 *
 * @example
 * createChartsHandler({ metrics: [revenue, perMonth], permissions, policies: app.make(PolicyRegistryToken) })
 */
export interface ChartsHandlerOptions {
  readonly metrics: readonly Metric[]
  /** Decides `viewAny` and supplies the row filter (`@strutvane/auth`, or any implementation). */
  readonly permissions: PermissionProvider
  /**
   * The app's class policies (the framework's `PolicyRegistry`): each metric's model policy must
   * allow `viewAny`, and its `viewScope` narrows the rows (see `policy.ts`). Required: there is no
   * safe default, and a model without a policy shows no chart.
   */
  readonly policies: ChartsPolicies
  /** URL prefix. Default `/api/_charts`. */
  readonly basePath?: string
  readonly logger?: Logger
  /** Where results may be cached; without it nothing is cached. */
  readonly cache?: ChartsCache
  /**
   * Seconds to cache a result when the metric sets no `cacheTtl`. Default
   * {@link DEFAULT_CACHE_TTL}; 0 turns caching off. Only used when `cache` is given.
   */
  readonly cacheTtl?: number
  /**
   * The most groups (group x split cells) one grouped metric may have; more is a 422, never a
   * truncated chart. Default {@link DEFAULT_MAX_GROUPS}.
   */
  readonly maxGroups?: number
  /**
   * The most rows a metric computed from rows may read: a string group on MySQL/MariaDB, or an
   * exact sum of a decimal over 15 digits on SQLite (see `engine.ts`). Default
   * {@link DEFAULT_MAX_ROWS}.
   */
  readonly maxRows?: number
  /**
   * Chart requests one actor (per tenant) may make, or `false` for no budget. Default
   * {@link DEFAULT_RATE_LIMIT}: 60 per minute.
   */
  readonly rateLimit?: RateLimit | false
  /** Computations running at once in this process. Default {@link DEFAULT_MAX_CONCURRENT}. */
  readonly maxConcurrent?: number
  /** The clock, for default ranges (tests pass a fixed one). */
  readonly now?: () => Date
  readonly messages?: MessageCatalog
}

/**
 * Who is asking: the actor the identity layer resolved, and their tenant.
 *
 * @example
 * const ctx: ChartsRequestContext = { actor, tenantId: '0193…' }
 */
export interface ChartsRequestContext {
  readonly actor: Actor | null
  readonly tenantId?: string
}

/**
 * The handler: does a request belong to it, and the answer.
 *
 * @example
 * if (charts.matches(request)) return charts.fetch(request, { actor })
 */
export interface ChartsHandler {
  readonly basePath: string
  matches(request: Request): boolean
  fetch(request: Request, context: ChartsRequestContext): Promise<Response>
  /** The metrics `context.actor` may view (what `GET {base}/manifest` answers). */
  manifest(context: ChartsRequestContext): Promise<ChartsManifest>
}

const BASE_PATH = /^\/[A-Za-z0-9/_-]{0,100}$/

/**
 * The one answer for "there is no metric here for you": an unknown name, a metric the actor may
 * not view, and a metric whose fields the actor can't read are indistinguishable (acceptance
 * N-08: signed out, a real name answered 401 and an unknown one 404, so names could be listed).
 *
 * Signed out it is 401 for every name, so a client whose session expired is still told to sign in;
 * signed in it is 404, so a user without `viewAny` can't tell a real metric from a typo.
 *
 * @example
 * if (metric === undefined) throw hiddenProblem(context.actor)
 */
function hiddenProblem(actor: Actor | null): ChartsProblem {
  return new ChartsProblem(actor === null ? 'unauthenticated' : 'not_found')
}

/** Seconds a result is cached by default (when a cache is given): short enough for dashboards. */
export const DEFAULT_CACHE_TTL = 60

/**
 * Create the charts handler. Metric names must be unique.
 *
 * @throws TypeError for a duplicate metric name or an invalid base path (a boot-time mistake).
 *
 * @example
 * const charts = createChartsHandler({ metrics, permissions, policies: registry, logger })
 */
export function createChartsHandler(options: ChartsHandlerOptions): ChartsHandler {
  const basePath = trimSlash(options.basePath ?? DEFAULT_BASE_PATH)
  if (!BASE_PATH.test(basePath))
    throw new TypeError(
      `Charts basePath "${basePath}" is not a plain path. Use letters, digits, /, _ and -, e.g. "/api/_charts".`,
    )
  const metrics = new Map<string, Metric>()
  for (const metric of options.metrics) {
    if (metrics.has(metric.name))
      throw new TypeError(`Two charts metrics are named "${metric.name}". Names must be unique.`)
    metrics.set(metric.name, metric)
  }
  const now = options.now ?? (() => new Date())
  const logger = options.logger
  const catalog = options.messages
  const limiter =
    options.rateLimit === false
      ? undefined
      : createRateLimiter(options.rateLimit ?? DEFAULT_RATE_LIMIT, () => now().getTime())
  const gate = createConcurrencyGate(options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT)
  const maxGroups = options.maxGroups ?? DEFAULT_MAX_GROUPS
  // The framework's own bounds for maxGroups: refused at boot, not on the first request.
  if (!Number.isSafeInteger(maxGroups) || maxGroups < 1 || maxGroups > MAX_GROUPS_LIMIT)
    throw new TypeError(
      `createChartsHandler: maxGroups must be a whole number from 1 to 1000000; got ${String(maxGroups)}.`,
    )

  /** Metrics already logged as hidden for a policy without `viewScope` (logged once each). */
  const unscoped = new Set<string>()
  /** Policy failures already logged (metric + message), bounded. */
  const failedPolicies = new Set<string>()

  /**
   * The model policy's access, or why the metric is hidden. A policy that throws or answers
   * malformed rules hides the metric like any refusal (never every row), so a real metric name
   * still answers like a typo and one broken policy can't take the whole manifest down. Each
   * metric and message is logged once per process (the check runs before the request budget is
   * spent, so logging every request would let a user flood the log).
   */
  const policyAccess = async (
    metric: ResolvedMetric,
    actor: Actor | null,
  ): Promise<ChartPolicyAccess | PolicyRefusal | 'policy_failed'> => {
    try {
      return await chartPolicyAccess(options.policies, metric.model, actor)
    } catch (error) {
      const seen = `${metric.name}\u0000${error instanceof Error ? error.message : String(error)}`
      if (failedPolicies.has(seen) || failedPolicies.size >= MAX_LOGGED_POLICY_FAILURES)
        return 'policy_failed'
      failedPolicies.add(seen)
      logger?.error('charts.policy_failed', {
        metric: metric.name,
        model: metric.model.name,
        error: describe(error),
        effect: "This metric is hidden: the model's policy threw or returned malformed rules.",
      })
      return 'policy_failed'
    }
  }

  /**
   * `viewAny`, the row filter and the readable fields: the PermissionProvider's grant, then the
   * model's class policy on top. Throws {@link hiddenProblem} when either refuses, or when a field
   * the metric can't do without is unreadable.
   */
  const authorize = async (
    metric: ResolvedMetric,
    actor: Actor | null,
  ): Promise<{ filter: QueryFilter; view: ResolvedMetric; fields: string | null }> => {
    const permission = viewAnyPermission(metric.permission)
    const decision = await options.permissions.can(actor, permission, { type: metric.permission })
    const granted = await options.permissions.filterFor(actor, permission, metric.permission)
    if (!decision.allowed && (granted.op === 'false' || actor === null)) throw hiddenProblem(actor)
    // The grant is necessary, not sufficient: the model's own policy decides the rows, as the
    // model's list endpoint does.
    const policy = await policyAccess(metric, actor)
    if (typeof policy === 'string') {
      if (policy === 'needs_view_scope' && !unscoped.has(metric.name)) {
        unscoped.add(metric.name)
        logger?.warn('charts.policy_needs_view_scope', {
          metric: metric.name,
          model: metric.model.name,
          effect:
            "This metric is hidden: the model's policy has view() but no viewScope(), so an aggregate can't be limited to the rows view() allows. Add viewScope(user) to the policy.",
        })
      }
      throw hiddenProblem(actor)
    }
    const filter = bothFilters(granted, policy.filter)
    // Field rules belong to the table whose values are shown: with a `permission` naming another
    // resource, the fields must be readable under both (that resource only decides viewAny and
    // the row filter). The model's policy narrows them further.
    const readable = intersect(
      intersect(
        await readableFields(options.permissions, actor, metric.permission),
        metric.permission === metric.model.table
          ? undefined
          : await readableFields(options.permissions, actor, metric.model.table),
      ),
      policy.readable,
    )
    const view = narrowMetric(metric, readable)
    if (view === undefined) throw hiddenProblem(actor)
    return { filter, view, fields: fieldsKey(readable) }
  }

  const spend = (context: ChartsRequestContext): void => {
    if (limiter === undefined) return
    const actor = context.actor
    const who = actor === null ? 'anonymous' : `${actor.type}:${actor.id}`
    const verdict = limiter.take(`${currentTenant() ?? context.tenantId ?? ''}|${who}`)
    if (!verdict.allowed)
      throw new ChartsProblem('rate_limited', [], { retryAfter: verdict.retryAfter })
  }

  const throttled = async (work: () => Promise<MetricResult>): Promise<MetricResult> => {
    const release = gate.tryEnter()
    if (release === undefined) throw new ChartsProblem('rate_limited', [], { retryAfter: 1 })
    try {
      return await work()
    } finally {
      release()
    }
  }

  /**
   * The failure of each metric that couldn't be checked, with the schema it failed on. Until the
   * schema changes, a request answers from here without re-checking or logging again, so a broken
   * metric costs no more per request than an unknown name. Both kinds of failure are cached: a
   * check reads only the model and the registered schema, so it fails the same way until the
   * schema changes.
   */
  const failures = new WeakMap<Metric, { readonly schema: object }>()

  /**
   * The metric checked against its model. A metric that fails its check, for any reason, is
   * switched off: it answers exactly like an unknown name (the {@link hiddenProblem} for
   * `actor`, so a 500 can't tell a real name from a typo), and the reason is logged once per
   * schema: `charts.metric_invalid` for a definition mistake, `charts.metric_failed` otherwise.
   * Re-checked when the schema changes (watch mode), so a fixed metric heals without a restart.
   */
  const resolve = (metric: Metric, actor: Actor | null): ResolvedMetric => {
    const schema = schemaToken(metric)
    if (failures.get(metric)?.schema === schema) throw hiddenProblem(actor)
    try {
      const resolved = resolveMetric(metric)
      failures.delete(metric)
      return resolved
    } catch (error) {
      failures.set(metric, { schema })
      if (error instanceof ChartsDefinitionError)
        logger?.error('charts.metric_invalid', {
          metric: metric.name,
          definedAt: metricSource(metric) ?? null,
          error: error.message,
          effect: 'This metric is switched off (404, not in the manifest) until it is fixed.',
        })
      else
        logger?.error('charts.metric_failed', {
          metric: metric.name,
          error: describe(error),
          effect:
            'This metric is switched off (404, not in the manifest) until the schema changes.',
        })
      throw hiddenProblem(actor)
    }
  }

  const cached = async (
    key: () => Promise<string>,
    ttl: number,
    compute: () => Promise<MetricResult>,
  ): Promise<MetricResult> => {
    const cache = options.cache
    if (cache === undefined || ttl <= 0) return compute()
    let entry: string | undefined
    try {
      entry = await key()
      const hit = await cache.get(entry)
      if (isMetricResult(hit)) return hit
    } catch (error) {
      logger?.warn('charts.cache_read_failed', { error: describe(error) })
    }
    const result = await compute()
    if (entry !== undefined) {
      try {
        await cache.put(entry, result, ttl)
      } catch (error) {
        logger?.warn('charts.cache_write_failed', { error: describe(error) })
      }
    }
    return result
  }

  const metricResponse = async (
    request: Request,
    name: string,
    context: ChartsRequestContext,
  ): Promise<Response> => {
    const metric = metrics.get(name)
    if (metric === undefined) throw hiddenProblem(context.actor)
    const resolved = resolve(metric, context.actor)
    return asTenant(context.tenantId, async () => {
      const { filter, view, fields } = await authorize(resolved, context.actor)
      spend(context)
      const params = new URL(request.url).searchParams
      const plan = planRequest(view, params, now(), catalog)
      const ttl = resolved.cacheTtl ?? options.cacheTtl ?? DEFAULT_CACHE_TTL
      const result = await cached(
        async () =>
          cacheKey({
            generation: options.cache === undefined ? 0 : await cacheGeneration(options.cache),
            metric: resolved.name,
            // The planned range, not just the raw parameters: a default or fixed window moves
            // with the clock, so an entry must never be served for a different window.
            params: `${normaliseParams(params)}#${plan.range?.from.toISOString() ?? ''}`,
            tenant: currentTenant() ?? context.tenantId,
            actor: context.actor,
            filter,
            fields,
          }),
        ttl,
        () =>
          throttled(() =>
            computeMetric(plan, {
              actor: context.actor,
              filter,
              maxGroups,
              maxRows: options.maxRows ?? DEFAULT_MAX_ROWS,
              // A closed request stops its statements (RFC-0014 §4).
              signal: request.signal,
            }),
          ),
      )
      return jsonResponse(result, request.method === 'HEAD')
    })
  }

  const manifest = async (context: ChartsRequestContext): Promise<ChartsManifest> => {
    const visible: MetricInfo[] = []
    for (const metric of metrics.values()) {
      let resolved: ResolvedMetric
      try {
        resolved = resolve(metric, context.actor)
      } catch {
        // One metric that can't be checked must not take the whole manifest down: leave it out
        // (`resolve` logged why, once).
        continue
      }
      let view: ResolvedMetric
      try {
        view = (await authorize(resolved, context.actor)).view
      } catch (error) {
        if (error instanceof ChartsProblem && error.code !== 'internal_error') continue
        throw error
      }
      // A privacy metric answers one fixed question per window: it offers no choices.
      const fixed = view.minGroupSize !== undefined
      const openGroupBy = view.groups
        .filter((group) => isOpenCategory(group.column))
        .map((group) => group.column.name)
      visible.push({
        name: view.name,
        label: view.label,
        fn: view.fn,
        groupKind: view.groups[0]?.kind ?? 'none',
        intervals:
          !fixed && view.groups.some((group) => group.kind === 'date') ? view.intervals : [],
        groupByOptions: view.groups.map((group) => group.column.name),
        filterable: [...view.filterable.keys()],
        ...(openGroupBy.length === 0 ? {} : { openGroupBy }),
      })
    }
    return { version: 1, metrics: visible }
  }

  const route = (request: Request): string | undefined => {
    const path = new URL(request.url).pathname
    if (path !== basePath && !path.startsWith(`${basePath}/`)) return undefined
    return path.slice(basePath.length)
  }

  return {
    basePath,
    matches: (request) => route(request) !== undefined,
    manifest,
    async fetch(request, context) {
      const rest = route(request) ?? ''
      try {
        if (rest === '/manifest') {
          if (request.method !== 'GET' && request.method !== 'HEAD')
            throw new ChartsProblem('method_not_allowed')
          return jsonResponse(
            await asTenant(context.tenantId, () => {
              // A manifest checks every metric: it counts against the request budget too.
              spend(context)
              return manifest(context)
            }),
            request.method === 'HEAD',
          )
        }
        // The method first, before the name is looked at (see the module docs: no probing).
        if (request.method !== 'GET' && request.method !== 'HEAD')
          throw new ChartsProblem('method_not_allowed')
        const match = /^\/metrics\/([^/]+)$/.exec(rest)
        const name = match?.[1]
        if (name === undefined || !isValidName(name)) throw hiddenProblem(context.actor)
        return await metricResponse(request, name, context)
      } catch (error) {
        return problemResponse(toProblem(error, logger, rest), catalog)
      }
    },
  }
}

/** Rows allowed by both filters (`true` restricts nothing). */
function bothFilters(a: QueryFilter, b: QueryFilter): QueryFilter {
  if (a.op === 'true') return b
  if (b.op === 'true') return a
  return { op: 'and', filters: [a, b] }
}

/** The fields readable under both rules; `undefined` (no rule) restricts nothing. */
function intersect(
  a: ReadonlySet<string> | undefined,
  b: ReadonlySet<string> | undefined,
): ReadonlySet<string> | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return new Set([...a].filter((name) => b.has(name)))
}

/** Run as the request's tenant, unless a tenant context is already active. */
function asTenant<T>(tenantId: string | undefined, work: () => Promise<T>): Promise<T> {
  if (tenantId === undefined || currentTenant() !== undefined) return work()
  return runWithTenant(tenantId, work)
}

/** Map any failure to the problem the client sees; log what the client must not see. */
function toProblem(error: unknown, logger: Logger | undefined, path: string): ChartsProblem {
  if (error instanceof ChartsProblem) {
    if (error.code === 'internal_error')
      logger?.error('charts.metric_failed', { path: safePath(path), error: describe(error.cause) })
    return error
  }
  if (error instanceof TenantRequiredError) return new ChartsProblem('forbidden')
  logger?.error('charts.metric_failed', { path: safePath(path), error: describe(error) })
  return new ChartsProblem('internal_error')
}

function describe(error: unknown): { readonly name: string; readonly message: string } {
  return error instanceof Error
    ? { name: error.name, message: error.message }
    : { name: 'Error', message: String(error) }
}

/** The request path for a log line: printable ASCII only, bounded. */
function safePath(path: string): string {
  return path.replace(/[^\x20-\x7e]/g, '?').slice(0, 200)
}

function trimSlash(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
}
