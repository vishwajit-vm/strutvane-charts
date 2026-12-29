/**
 * Server-side metrics: the only things the aggregate endpoint computes.
 *
 * ```ts
 * export const revenue = defineMetric({
 *   name: 'invoices.revenue',
 *   label: 'Revenue',
 *   model: Invoice,
 *   aggregate: { fn: 'sum', field: 'total' },
 *   groupBy: { field: 'issued_on', interval: 'month' },
 *   range: { last: 12, unit: 'month' },
 * })
 * ```
 *
 * A metric fixes **what** is computed (the function, the field, the possible groupings, the
 * filterable fields, the privacy floor); a request may only pick among those options. That is why
 * the browser can never aggregate a column nobody declared.
 *
 * Checking happens in two steps, because model metadata (the schema snapshot) only exists once the
 * app has booted:
 * 1. {@link defineMetric}, at import: the shape (names, functions, numbers), so typos fail at once.
 * 2. {@link resolveMetric}, at boot (the provider calls it for every metric) or on first use:
 *    every field against the model's chart columns (`columns.ts`). A failure is a
 *    {@link ChartsDefinitionError}. The provider switches **that metric** off (it answers like an
 *    unknown name and is left out of the manifest) and reports it, loudly in `APP_ENV=local`; the
 *    app and every other metric keep working. A misconfigured chart never half-works, and it never
 *    takes the app down: a migration that drops or changes a column must not stop the app from
 *    booting because a chart used it.
 *
 * Why the two steps differ: a shape mistake is in the code and shows on the very first run (or
 * test), the way a type error does, so it throws at import. A column mistake depends on the
 * database schema, which changes under the code with every migration, so it is isolated instead.
 *
 * @module
 */

import { isAbsolute, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ModelBase } from '@strutvane/framework/database'
import { type Interval, isInterval, type RelativeRange } from '../shared/calendar.ts'
import { type AggregateFn, type GroupKind, isValidName } from '../shared/contract.ts'
import { viewAnyPermission } from '../shared/permissions.ts'
import { ChartsDefinitionError } from '../shared/widgets.ts'
import {
  asModel,
  type ChartColumn,
  type ChartModel,
  chartColumns,
  isInternalModel,
  isOpenCategory,
  uniqueColumns,
} from './columns.ts'

/**
 * What to aggregate: `'count'` (rows), or a function over a numeric field.
 *
 * @example
 * const sum: MetricAggregate = { fn: 'sum', field: 'total' }
 */
export type MetricAggregate =
  'count' | { readonly fn: Exclude<AggregateFn, 'count'>; readonly field: string }

/**
 * One way to group: a field name, or a date field with its default interval.
 *
 * A field can be a date or timestamp (time buckets), an enum or boolean (every declared value),
 * a foreign id (the top N related records) or a string column (the top N values, e.g. names or
 * cities). A string column with a unique index can't be a group: every group would be one
 * record.
 *
 * @example
 * const monthly: GroupOption = { field: 'issued_on', interval: 'month' }
 */
export type GroupOption = string | { readonly field: string; readonly interval?: Interval }

/**
 * Small-group suppression: groups computed from fewer than `minGroupSize` rows are hidden
 * (with complementary suppression, so totals can't recover them). Turn it on for anything about
 * people: salaries, ages, health, performance.
 *
 * @example
 * const privacy: MetricPrivacy = { minGroupSize: 5 }
 */
export interface MetricPrivacy {
  readonly minGroupSize: number
}

/**
 * A metric as the app writes it.
 *
 * @example
 * defineMetric({ name: 'invoices.count', model: Invoice, aggregate: 'count' })
 */
export interface MetricDefinition {
  /** Unique name, used in the URL: dot-separated lowercase words, e.g. `invoices.revenue`. */
  readonly name: string
  /** Human label (default: the name). */
  readonly label?: string
  /** The model whose rows are aggregated. All reads go through its query builder. */
  readonly model: ChartModel
  /**
   * The permission resource checked for `viewAny` and used for the row filter, e.g. `report`
   * checks `report.viewAny`. Default: the model's own resource name, the one the framework's CRUD
   * API and resource catalog use (`Invoice` on `invoices` checks `invoice.viewAny`), so the same
   * role grants (`'invoice.*'`) open the model's list and its charts.
   */
  readonly permission?: string
  readonly aggregate: MetricAggregate
  /**
   * How results may be grouped. The first option is the default; a request may pick another
   * with `?groupBy=`. Omit for a single number.
   */
  readonly groupBy?: GroupOption | readonly GroupOption[]
  /**
   * A second dimension (stacked or grouped bars): an enum or boolean field. Not a string column:
   * a series needs a known set of values.
   */
  readonly splitBy?: string
  /**
   * The date field that `from`/`to` limit (when not grouping by a date). Default: `created_at`
   * when the table has it. When grouping by a date field, the range always applies to that field.
   */
  readonly dateField?: string | false
  /** The default window when a request gives no range. Default: depends on the interval. */
  readonly range?: RelativeRange
  /** Intervals a request may choose for date groups. Default: day, week and month. */
  readonly intervals?: readonly Interval[]
  /**
   * Fields a request may filter on (`filter[field][op]=value`): numbers, dates, enums, booleans
   * and foreign ids (not string columns). Default: none.
   */
  readonly filterable?: readonly string[]
  /**
   * Top N for groups whose values come from the rows: foreign ids and string columns (1–50).
   * The rest are folded into one "other" group (`__other__`). Default 10; a request may pick
   * another with `?limit=` (not on a privacy metric).
   */
  readonly limit?: number
  /** Hide small groups. Default: off. */
  readonly privacy?: MetricPrivacy | false
  /** Cache results for this many seconds (per tenant, actor and request). Default: the app's setting. */
  readonly cacheTtl?: number
}

/** A grouping, resolved against the model. */
export interface ResolvedGroup {
  readonly column: ChartColumn
  readonly kind: Exclude<GroupKind, 'none'>
  /** The default interval of a date group. */
  readonly interval: Interval | undefined
}

/**
 * A metric checked against its model: every name is a real, usable column.
 *
 * @example
 * const resolved = resolveMetric(revenue)
 */
export interface ResolvedMetric {
  readonly name: string
  readonly label: string
  readonly model: typeof ModelBase
  /** The resource `viewAny` and the row filter are asked for (`permission`, or {@link modelResource}). */
  readonly permission: string
  /** The model's own resource ({@link modelResource}): its field rules decide which fields show. */
  readonly modelResource: string
  readonly fn: AggregateFn
  readonly field: ChartColumn | undefined
  readonly groups: readonly ResolvedGroup[]
  readonly splitBy: ChartColumn | undefined
  readonly dateField: ChartColumn | undefined
  readonly range: RelativeRange | undefined
  readonly intervals: readonly Interval[]
  readonly filterable: ReadonlyMap<string, ChartColumn>
  readonly limit: number
  readonly minGroupSize: number | undefined
  readonly cacheTtl: number | undefined
}

/**
 * A defined metric: the definition (frozen) plus its lazily resolved form.
 *
 * @example
 * const metric: Metric = defineMetric({ name: 'invoices.count', model: Invoice, aggregate: 'count' })
 */
export interface Metric {
  readonly definition: MetricDefinition
  readonly name: string
}

/** The most groups a top N may keep. */
export const MAX_LIMIT = 50
/** The default top N. */
export const DEFAULT_LIMIT = 10
const DEFAULT_INTERVALS: readonly Interval[] = Object.freeze(['day', 'week', 'month'])
const MAX_GROUP_SIZE = 1000
const MAX_CACHE_TTL = 86_400
const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/

/**
 * Check the shape of a metric and freeze it. Field names are checked against the model later
 * ({@link resolveMetric}), once the schema is registered.
 *
 * @throws ChartsDefinitionError naming the problem and the fix.
 *
 * @example
 * export const perMonth = defineMetric({ name: 'invoices.per-month', model: Invoice, aggregate: 'count', groupBy: { field: 'created_at', interval: 'month' } })
 */
export function defineMetric(definition: MetricDefinition): Metric {
  const where = `Metric "${String(definition.name)}"`
  if (typeof definition.name !== 'string' || !isValidName(definition.name))
    fail(`${where}: the name must be dot-separated lowercase words, e.g. "invoices.revenue".`)
  asModelOrFail(where, definition.model)
  const agg = definition.aggregate
  if (agg !== 'count') {
    if (typeof agg !== 'object' || agg === null || !['sum', 'avg', 'min', 'max'].includes(agg.fn))
      fail(`${where}: aggregate must be 'count' or { fn: 'sum' | 'avg' | 'min' | 'max', field }.`)
    checkIdentifier(where, 'aggregate.field', agg.field)
  }
  for (const option of groupOptions(definition)) {
    checkIdentifier(where, 'groupBy', option.field)
    if (option.interval !== undefined && !isInterval(option.interval))
      fail(`${where}: groupBy interval must be day, week or month.`)
  }
  if (definition.splitBy !== undefined) checkIdentifier(where, 'splitBy', definition.splitBy)
  if (typeof definition.dateField === 'string')
    checkIdentifier(where, 'dateField', definition.dateField)
  for (const field of definition.filterable ?? []) checkIdentifier(where, 'filterable', field)
  if (definition.permission !== undefined && !/^[A-Za-z][\w-]{0,63}$/.test(definition.permission))
    fail(`${where}: permission must be a resource name such as "invoice".`)
  if (definition.intervals !== undefined) {
    if (definition.intervals.length === 0 || !definition.intervals.every(isInterval))
      fail(`${where}: intervals must list at least one of day, week and month.`)
  }
  if (definition.range !== undefined) {
    const { last, unit } = definition.range
    if (!Number.isInteger(last) || last < 1 || last > 400 || !isInterval(unit))
      fail(`${where}: range must be { last: 1..400, unit: 'day' | 'week' | 'month' }.`)
  }
  if (definition.limit !== undefined && !isWhole(definition.limit, 1, MAX_LIMIT))
    fail(`${where}: limit must be a whole number from 1 to ${MAX_LIMIT}.`)
  if (definition.cacheTtl !== undefined && !isWhole(definition.cacheTtl, 0, MAX_CACHE_TTL))
    fail(`${where}: cacheTtl must be whole seconds from 0 to ${MAX_CACHE_TTL}.`)
  const privacy = definition.privacy
  if (privacy !== undefined && privacy !== false) {
    if (!isWhole(privacy.minGroupSize, 2, MAX_GROUP_SIZE))
      fail(`${where}: privacy.minGroupSize must be a whole number from 2 to ${MAX_GROUP_SIZE}.`)
    if (agg !== 'count' && (agg.fn === 'min' || agg.fn === 'max'))
      fail(
        `${where}: ${agg.fn} returns one row's exact value, which defeats privacy. Use count, sum or avg, or turn privacy off.`,
      )
    if ((definition.filterable ?? []).length > 0)
      fail(
        `${where}: a metric with privacy can't be filterable: a filter can single out one person when two answers are compared. Remove filterable, or make a separate metric per segment.`,
      )
    if (groupOptions(definition).length > 1)
      fail(
        `${where}: a metric with privacy takes one groupBy option: two groupings of the same people can be compared to single one out. Make a separate metric per grouping.`,
      )
  }
  const metric: Metric = Object.freeze({
    definition: Object.freeze({ ...definition }),
    name: definition.name,
  })
  const source = callerLocation()
  if (source !== undefined) definedAt.set(metric, source)
  return metric
}

const resolvedCache = new WeakMap<
  Metric,
  { readonly schema: object; readonly resolved: ResolvedMetric }
>()

/** Stands for "no schema for this model yet" in schema-keyed caches. */
const NO_SCHEMA: object = Object.freeze({})

/**
 * A token that changes whenever the registered schema of the metric's model does (the framework
 * derives a model's table info once per registered snapshot), or a fixed token while the table
 * is unknown. Caches of checked metrics are keyed by it, so watch mode re-checks after a
 * migration.
 *
 * @example
 * schemaToken(revenue) === schemaToken(revenue) // true until registerSchema() runs again
 */
export function schemaToken(metric: Metric): object {
  try {
    return asModel(metric.definition.model).info()
  } catch {
    return NO_SCHEMA
  }
}
/**
 * A model's permission resource: the framework's resource name for its table (`invoices` →
 * `invoice`, `order_items` → `orderItem`), read from the model's resource metadata
 * (`Model.metadata().model`, what `.strutvane/resources.json` and the resource catalog describe).
 * The framework's CRUD API checks `invoice.viewAny` for the same table, so one role grant
 * (`'invoice.*'`) covers the list and the charts. Earlier versions checked the table name
 * (`invoices.viewAny`), which no framework permission or role grant used
 * (vishwajit-vm/strutvane-charts#18). Needs the schema registered (`registerSchema`, done at boot).
 *
 * @example
 * modelResource(Invoice) // 'invoice'
 */
export function modelResource(model: ChartModel): string {
  const name = asModel(model).metadata().model
  return name.charAt(0).toLowerCase() + name.slice(1)
}

/**
 * The resource a metric's `viewAny` is checked on: its `permission` option, or its model's
 * resource ({@link modelResource}). A `permission` naming something that isn't a model (a
 * `report`) is asked as written: deny by default, the PermissionProvider must grant it.
 *
 * @example
 * metricResource(defineMetric({ name: 'invoices.count', model: Invoice, aggregate: 'count' })) // 'invoice'
 */
export function metricResource(metric: Metric): string {
  return metric.definition.permission ?? modelResource(metric.definition.model)
}

/**
 * Every permission that shows these metrics (`<resource>.viewAny`), sorted and without duplicates:
 * exactly the names the handler checks. Inside a team, a role's `*` doesn't cover them yet
 * (vishwajit-vm/strutvane-auth#29), so these are the names to grant a team role by hand.
 *
 * @example
 * metricPermissions(metrics) // ['invoice.viewAny', 'user.viewAny']
 */
export function metricPermissions(metrics: readonly Metric[]): readonly string[] {
  return Object.freeze(
    [...new Set(metrics.map((metric) => viewAnyPermission(metricResource(metric))))].sort(),
  )
}

const definedAt = new WeakMap<Metric, string>()

/**
 * Where a metric was defined (`app/charts/metrics.ts:12:27`), for boot reports, or `undefined`
 * when the runtime gave no stack (`Error.stackTraceLimit = 0`).
 *
 * @example
 * metricSource(revenue) // 'app/charts/metrics.ts:4:24'
 */
export function metricSource(metric: Metric): string | undefined {
  return definedAt.get(metric)
}

/**
 * The caller of {@link defineMetric} as `file:line:column`, relative to the working directory
 * when inside it. Read from a captured stack (V8), never from user input.
 */
function callerLocation(): string | undefined {
  const holder: { stack?: string } = {}
  Error.captureStackTrace(holder, defineMetric)
  const frame = holder.stack?.split('\n')[1]?.trim()
  if (frame === undefined) return undefined
  const match = /\(?((?:file:\/\/|\/|[A-Za-z]:[\\/])[^()]*?):(\d+):(\d+)\)?$/.exec(frame)
  if (match === null) return undefined
  const [, raw = '', line = '', column = ''] = match
  let file = raw
  try {
    if (raw.startsWith('file://')) file = fileURLToPath(raw)
  } catch {
    return undefined
  }
  const inside = relative(process.cwd(), file)
  const shown = inside === '' || inside.startsWith('..') || isAbsolute(inside) ? file : inside
  return `${shown.replaceAll('\\', '/')}:${line}:${column}`
}

/**
 * Check a metric against its model and return the resolved form (cached per metric and
 * registered schema, see {@link schemaToken}). Call it
 * after the schema snapshot is registered (the provider does, at boot).
 *
 * @throws ChartsDefinitionError when a field is unknown or can't play its role (a string column
 *   anywhere but groupBy, a unique string column as a group); the message says why and lists only
 *   the usable columns (never hidden or secret ones). The provider switches such a metric off
 *   instead of failing the boot.
 *
 * @example
 * const resolved = resolveMetric(revenue)
 * resolved.field?.name // 'total'
 */
export function resolveMetric(metric: Metric): ResolvedMetric {
  const schema = schemaToken(metric)
  const cached = resolvedCache.get(metric)
  if (cached !== undefined && cached.schema === schema) return cached.resolved
  const definition = metric.definition
  const where = `Metric "${metric.name}"`
  const model = asModel(definition.model)
  if (isInternalModel(model))
    fail(
      `${where}: ${model.table} is an internal table (framework or identity bookkeeping, such as sessions or tokens). Charts never read internal tables: chart an app table instead.`,
    )
  const columns = chartColumns(model)
  let unique: ReadonlySet<string> | undefined
  /** A string column with a unique index: one group per record. Read lazily (metadata). */
  const isUnique = (c: ChartColumn): boolean => {
    if (!isOpenCategory(c)) return false
    if (unique === undefined) unique = uniqueColumns(model)
    return unique.has(c.name)
  }
  /**
   * The column `field` names, when it can play the role; otherwise a definition error that says
   * why and lists the columns that can (never hidden or secret ones). `open` admits string
   * categories (groupBy only), except unique ones.
   */
  const pick = (
    field: string,
    roles: readonly string[],
    what: string,
    open: boolean,
    kinds: string,
  ): ChartColumn => {
    const fits = (c: ChartColumn): boolean =>
      roles.includes(c.role) && (open ? !isUnique(c) : !isOpenCategory(c))
    const column = columns.get(field)
    if (column !== undefined && fits(column)) return column
    const allowed = [...columns.values()].filter(fits).map((c) => c.name)
    const usable = allowed.length > 0 ? `Usable: ${allowed.join(', ')}.` : 'This table has none.'
    if (column !== undefined && open && isUnique(column))
      fail(
        `${where}: ${what} "${field}" is unique in ${model.table}, so every group would be one record: a list, not a chart. ` +
          `Group by a column whose values repeat (a status, a category, a city, a related record), or show the records in a list. ${usable}`,
      )
    const why =
      column !== undefined && isOpenCategory(column) && roles.includes('category')
        ? ' A string column has no fixed set of values, so it can only be a groupBy.'
        : ''
    fail(
      `${where}: ${what} "${field}" is not a usable ${kinds} column of ${model.table}.${why} ${usable}` +
        ' Hidden, secret, id, tenant and long-text columns are never usable.',
    )
  }
  const agg = definition.aggregate
  const field =
    agg === 'count'
      ? undefined
      : pick(agg.field, ['numeric'], 'aggregate.field', false, 'number (integer, decimal, double)')
  const groups: ResolvedGroup[] = groupOptions(definition).map((option) => {
    const column = pick(
      option.field,
      ['date', 'category', 'relation'],
      'groupBy',
      true,
      'date, enum, boolean, string or foreign id',
    )
    const kind =
      column.role === 'date' ? 'date' : column.role === 'category' ? 'category' : 'relation'
    if (kind !== 'date' && option.interval !== undefined)
      fail(`${where}: groupBy "${option.field}" is not a date, so it takes no interval.`)
    return { column, kind, interval: kind === 'date' ? (option.interval ?? 'month') : undefined }
  })
  // A string group shows stored values, and the field rules that decide whether the actor may
  // read them are looked up for the metric's permission resource: it must be the model's own.
  const textGroup = groups.find((group) => isOpenCategory(group.column))
  if (
    textGroup !== undefined &&
    definition.permission !== undefined &&
    definition.permission !== modelResource(model)
  )
    fail(
      `${where}: a metric grouped by a string column ("${textGroup.column.name}") must use its model's own permission ("${modelResource(model)}"), because it shows the stored values and their field rules belong to that resource. Remove permission, or set it to "${modelResource(model)}".`,
    )
  const fieldsSeen = new Set<string>()
  for (const group of groups) {
    if (fieldsSeen.has(group.column.name))
      fail(`${where}: groupBy lists "${group.column.name}" twice.`)
    fieldsSeen.add(group.column.name)
  }
  const splitBy =
    definition.splitBy === undefined
      ? undefined
      : pick(definition.splitBy, ['category'], 'splitBy', false, 'enum or boolean')
  if (splitBy !== undefined && groups.some((group) => group.column.name === splitBy.name))
    fail(
      `${where}: splitBy "${splitBy.name}" is also a groupBy option; split by a different field.`,
    )
  const dateField =
    definition.dateField === false
      ? undefined
      : typeof definition.dateField === 'string'
        ? pick(definition.dateField, ['date'], 'dateField', false, 'date or timestamp')
        : columns.get('created_at')?.role === 'date'
          ? columns.get('created_at')
          : undefined
  const filterable = new Map<string, ChartColumn>()
  for (const name of definition.filterable ?? [])
    filterable.set(
      name,
      pick(
        name,
        ['numeric', 'date', 'category', 'relation'],
        'filterable field',
        false,
        'number, date, enum, boolean or foreign id',
      ),
    )
  const intervals = definition.intervals ?? DEFAULT_INTERVALS
  const dateGroup = groups.find((group) => group.kind === 'date')
  if (
    definition.privacy !== undefined &&
    definition.privacy !== false &&
    dateGroup !== undefined &&
    definition.range !== undefined &&
    definition.range.unit !== dateGroup.interval
  )
    fail(
      `${where}: with privacy, range.unit must equal the groupBy interval ("${dateGroup.interval ?? 'month'}"), so every fixed window holds whole buckets.`,
    )
  for (const group of groups) {
    if (group.interval !== undefined && !intervals.includes(group.interval))
      fail(
        `${where}: the default interval "${group.interval}" of "${group.column.name}" is not in intervals.`,
      )
  }
  const resolved: ResolvedMetric = Object.freeze({
    name: metric.name,
    label: definition.label ?? metric.name,
    model,
    permission: metricResource(metric),
    modelResource: modelResource(model),
    fn: agg === 'count' ? 'count' : agg.fn,
    field,
    groups,
    splitBy,
    dateField,
    range: definition.range,
    intervals,
    filterable,
    limit: definition.limit ?? DEFAULT_LIMIT,
    minGroupSize:
      definition.privacy === undefined || definition.privacy === false
        ? undefined
        : definition.privacy.minGroupSize,
    cacheTtl: definition.cacheTtl,
  })
  resolvedCache.set(metric, { schema, resolved })
  return resolved
}

/** The groupBy options of a definition, normalised to objects. */
function groupOptions(
  definition: MetricDefinition,
): { readonly field: string; readonly interval?: Interval }[] {
  const raw = definition.groupBy
  if (raw === undefined) return []
  const list: readonly GroupOption[] = Array.isArray(raw) ? raw : [raw as GroupOption]
  return list.map((option) => (typeof option === 'string' ? { field: option } : option))
}

function asModelOrFail(where: string, model: ChartModel): void {
  try {
    asModel(model)
  } catch (error) {
    fail(`${where}: ${(error as Error).message}`)
  }
}

function checkIdentifier(where: string, what: string, value: unknown): void {
  if (typeof value !== 'string' || !IDENTIFIER.test(value))
    fail(
      `${where}: ${what} must be a column name (lowercase letters, digits and _), got ${JSON.stringify(value)}.`,
    )
}

function isWhole(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

function fail(message: string): never {
  throw new ChartsDefinitionError(message)
}
