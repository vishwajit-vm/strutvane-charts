/**
 * The charts engine as it was before the SQL aggregate path (0.1.3 `src/server/engine.ts`, read
 * whole rows through the builder and group them in JavaScript), kept as the reference for the
 * equivalence tests (`test/server/equivalence.test.ts`). Never imported by `src/`.
 *
 * Only the module comment and the import paths changed; the code is the 0.1.3 code.
 *
 * @module
 */
import type { Actor, QueryFilter } from '@strutvane/framework/contracts'
import type { ModelBase } from '@strutvane/framework/database'
import { type ChartColumn, isOpenCategory } from '../../src/server/columns.ts'
import type { ResolvedGroup } from '../../src/server/metric.ts'
import { Accumulator } from '../../src/server/numbers.ts'
import { ChartsProblem } from '../../src/server/problems.ts'
import { type AggregatePlan, isRanked } from '../../src/server/request.ts'
import { type Cell, suppressSmallGroups } from '../../src/server/suppress.ts'
import { bucketKeys, dateKey, startOfBucket } from '../../src/shared/calendar.ts'
import {
  type MetricPoint,
  type MetricResult,
  NONE_KEY,
  OTHER_KEY,
  TOTAL_KEY,
  VALUE_SERIES,
} from '../../src/shared/contract.ts'

/** The most rows one grouped metric reads by default (config `maxRows` raises it). */
export const DEFAULT_MAX_ROWS = 20_000

/**
 * Who is asking, and the row filter their permission allows.
 *
 * @example
 * const scope: EngineScope = { actor, filter: { op: 'true' }, maxRows: 20_000 }
 */
export interface EngineScope {
  readonly actor: Actor | null
  /** The `viewAny` row filter from the PermissionProvider. */
  readonly filter: QueryFilter
  readonly maxRows?: number
}

type Query = ReturnType<typeof ModelBase.query>

/**
 * Compute a metric. Throws {@link ChartsProblem} `payload_too_large` when more than `maxRows`
 * rows match; any other error (tenancy, a broken policy) propagates for the handler to map.
 *
 * @example
 * const result = await computeMetric(plan, { actor, filter })
 */
export async function computeMetric(
  plan: AggregatePlan,
  scope: EngineScope,
): Promise<MetricResult> {
  const query = scopedQuery(plan, scope)
  const metric = plan.metric
  const field = metric.field
  const newAcc = (): Accumulator =>
    new Accumulator(field?.scale ?? 0, field !== undefined && field.kind === 'double')

  const groups = new Map<string, Map<string, Accumulator>>()
  const seriesSeen = new Set<string>()
  const groupsSeen = new Set<string>()

  if (plan.group === undefined && metric.fn === 'count') {
    // Ungrouped count: one COUNT(*) through the builder, whatever the table size.
    const total = await query.count()
    const acc = newAcc()
    acc.rows = total
    groups.set(TOTAL_KEY, new Map([[VALUE_SERIES, acc]]))
  } else {
    const maxRows = scope.maxRows ?? DEFAULT_MAX_ROWS
    const rows = await query.limit(maxRows + 1).get()
    if (rows.length > maxRows) throw new ChartsProblem('payload_too_large')
    const columns = neededColumns(plan)
    for (const row of rows) {
      const json = readColumns(row, columns)
      const groupKey = plan.group === undefined ? TOTAL_KEY : keyOf(plan, plan.group.column, json)
      if (groupKey === undefined) continue
      const seriesKey =
        metric.splitBy === undefined ? VALUE_SERIES : categoryKey(json[metric.splitBy.name])
      groupsSeen.add(groupKey)
      seriesSeen.add(seriesKey)
      let cells = groups.get(groupKey)
      if (cells === undefined) {
        cells = new Map()
        groups.set(groupKey, cells)
      }
      let acc = cells.get(seriesKey)
      if (acc === undefined) {
        acc = newAcc()
        cells.set(seriesKey, acc)
      }
      acc.add(field === undefined ? null : json[field.name])
    }
  }

  const seriesKeys =
    metric.splitBy === undefined
      ? [VALUE_SERIES]
      : withNone(metric.splitBy.values, seriesSeen.has(NONE_KEY))
  const { keys: groupKeys, truncated } = orderGroups(plan, groups, groupsSeen, seriesKeys, newAcc)

  const grid: Cell[][] = groupKeys.map((key) =>
    seriesKeys.map((series) => {
      const acc = groups.get(key)?.get(series) ?? newAcc()
      return {
        rows: metric.fn === 'count' ? acc.rows : acc.count,
        value: cellValue(metric.fn, acc),
        suppressed: false,
      }
    }),
  )
  // On a privacy metric, "other" of a top N is always hidden (see suppressSmallGroups):
  // complementary suppression then hides a partner in its lines.
  const other = isRanked(plan.group) ? groupKeys.indexOf(OTHER_KEY) : -1
  const suppressedCells =
    metric.minGroupSize === undefined
      ? 0
      : suppressSmallGroups(grid, metric.minGroupSize, new Set(other < 0 ? [] : [other]))

  const data: MetricPoint[] = groupKeys.map((key, g) => {
    const values: Record<string, number | null> = {}
    const hidden: string[] = []
    seriesKeys.forEach((series, s) => {
      const cell = grid[g]?.[s]
      values[series] = cell?.value ?? null
      if (cell?.suppressed === true) hidden.push(series)
    })
    return hidden.length > 0 ? { key, values, suppressed: hidden } : { key, values }
  })

  return {
    data,
    series: seriesKeys.map((key) => ({ key })),
    meta: {
      name: metric.name,
      label: metric.label,
      fn: metric.fn,
      field: field?.name ?? null,
      groupBy: plan.group?.column.name ?? null,
      groupKind: plan.group?.kind ?? 'none',
      interval: plan.interval ?? null,
      splitBy: metric.splitBy?.name ?? null,
      dateField: plan.rangeColumn?.name ?? null,
      from: plan.range?.from.toISOString() ?? null,
      to: plan.range?.to.toISOString() ?? null,
      timezone: 'UTC',
      minGroupSize: metric.minGroupSize ?? null,
      suppressedCells,
      truncated,
      ...(hasOpenKeys(plan.group, groupKeys) ? { openKeys: true as const } : {}),
    },
  }
}

/**
 * The columns a grouped computation reads from each row: the group, the split and the
 * aggregated field. Never a hidden, secret, id or tenant column (`columns.ts` keeps those out of
 * every metric), and never a column the actor may not read (`fields.ts` narrows the metric first).
 *
 * @example
 * neededColumns(plan) // ['issued_on', 'paid', 'total']
 */
export function neededColumns(plan: AggregatePlan): readonly string[] {
  const names = new Set<string>()
  if (plan.group !== undefined) names.add(plan.group.column.name)
  if (plan.metric.splitBy !== undefined) names.add(plan.metric.splitBy.name)
  if (plan.metric.field !== undefined) names.add(plan.metric.field.name)
  return [...names]
}

/** The listed attributes of a model row (own data properties), nothing else. */
function readColumns(row: object, columns: readonly string[]): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {}
  for (const name of columns) out[name] = Object.hasOwn(row, name) ? Reflect.get(row, name) : null
  return out
}

/** The builder query with every scope applied: tenant (by the ORM), policy, range, filters. */
function scopedQuery(plan: AggregatePlan, scope: EngineScope): Query {
  const query = plan.metric.model.query()
  query.wherePolicy(scope.filter, { actor: scope.actor })
  if (plan.range !== undefined && plan.rangeColumn !== undefined) {
    const column = plan.rangeColumn
    query.filter(column.name, 'gte', bound(column, plan.range.from))
    query.filter(column.name, 'lt', bound(column, plan.range.to))
  }
  for (const filter of plan.filters) query.filter(filter.column.name, filter.op, filter.value)
  return query
}

/** A range bound in the form the column stores: a `YYYY-MM-DD` string for DATE, a Date otherwise. */
function bound(column: ChartColumn, at: Date): unknown {
  return column.kind === 'date' ? dateKey(at) : at
}

/** The group key of a row, or `undefined` when its date is missing (outside every bucket). */
function keyOf(
  plan: AggregatePlan,
  column: ChartColumn,
  json: Readonly<Record<string, unknown>>,
): string | undefined {
  const value = json[column.name]
  if (column.role === 'date') {
    const date = toDate(value)
    if (date === undefined || plan.interval === undefined) return undefined
    return dateKey(startOfBucket(date, plan.interval))
  }
  const key = categoryKey(value)
  // A stored text that happens to spell a reserved key ("__none__", "__other__", "__total__")
  // must not merge with that group or pose as it: it is counted in "other", never named.
  if (isRanked(plan.group) && value !== null && value !== undefined && RESERVED.has(key))
    return OTHER_KEY
  return key
}

/** A record id as charts expects one: a whole number or a UUID. */
const ID_KEY =
  /^(\d{1,30}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/

/**
 * Are a result's keys stored values a client must treat as untrusted text (`meta.openKeys`)?
 * Always for a string group. For a relation group, when any key is not a whole number or a UUID:
 * the ORM reads foreign ids as integers today, but the marker must not depend on that.
 *
 * @example
 * hasOpenKeys(relationGroup, ['1', '2', '__other__']) // false
 * hasOpenKeys(relationGroup, ['acme'])                // true
 */
export function hasOpenKeys(group: ResolvedGroup | undefined, keys: readonly string[]): boolean {
  if (isOpenCategory(group?.column)) return true
  if (group?.kind !== 'relation') return false
  return keys.some((key) => !RESERVED.has(key) && !ID_KEY.test(key))
}

const RESERVED: ReadonlySet<string> = new Set([NONE_KEY, OTHER_KEY, TOTAL_KEY])

function categoryKey(value: unknown): string {
  if (value === null || value === undefined) return NONE_KEY
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return String(value)
}

function toDate(value: unknown): Date | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value
  if (typeof value !== 'string') return undefined
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z` : value)
  return Number.isNaN(date.getTime()) ? undefined : date
}

function withNone(values: readonly string[], none: boolean): string[] {
  return none ? [...values, NONE_KEY] : [...values]
}

function cellValue(fn: AggregatePlan['metric']['fn'], acc: Accumulator): number | null {
  switch (fn) {
    case 'count':
      return acc.rows
    case 'sum':
      return acc.sum()
    case 'avg':
      return acc.avg()
    case 'min':
      return acc.min()
    case 'max':
      return acc.max()
  }
}

/**
 * The groups to show, in order:
 * - dates: every bucket of the range (empty ones too);
 * - enum and boolean categories: every declared value in declaration order, then "none" if any
 *   row had no value;
 * - relations and string categories (values from the rows): the top N by the metric's value
 *   (ties by key), the rest folded into "other", then "none".
 *
 * With privacy (`minGroupSize` k), ranked groups follow two more rules:
 * - **Never name a small group.** A group is folded into "other" when it has fewer than k rows,
 *   or when any of its cells would be suppressed (fewer than k rows *with a value* for sum and
 *   avg, the unit suppression uses, per split series too): for a string or an id, the key
 *   itself says that someone with that value exists (a name, a customer), even with its number
 *   hidden.
 * - **Never order by the protected value.** The named groups are the first N **by key**: ranked
 *   by value, a hidden cell (complementary suppression) would be bounded by its visible
 *   neighbours ("between 52,000 and 61,000").
 * Declared values (enums, booleans, dates) are public knowledge, so their small cells stay
 * listed and are suppressed instead.
 */
function orderGroups(
  plan: AggregatePlan,
  groups: Map<string, Map<string, Accumulator>>,
  seen: ReadonlySet<string>,
  seriesKeys: readonly string[],
  newAcc: () => Accumulator,
): { readonly keys: string[]; readonly truncated: boolean } {
  const group = plan.group
  if (group === undefined) return { keys: [TOTAL_KEY], truncated: false }
  if (group.kind === 'date') {
    const range = plan.range
    const interval = plan.interval
    if (range === undefined || interval === undefined) return { keys: [], truncated: false }
    return { keys: bucketKeys(range.from, range.to, interval), truncated: false }
  }
  if (!isRanked(group))
    return { keys: withNone(group.column.values, seen.has(NONE_KEY)), truncated: false }

  const floor = plan.metric.minGroupSize
  const folded: string[] = seen.has(OTHER_KEY) ? [OTHER_KEY] : []
  const candidates: string[] = []
  for (const key of seen) {
    if (key === NONE_KEY || key === OTHER_KEY) continue
    if (floor !== undefined && tooSmallToName(plan, groups.get(key), floor)) folded.push(key)
    else candidates.push(key)
  }
  const ordered =
    floor === undefined
      ? candidates
          .map((key) => ({ key, score: totalOf(plan, groups.get(key), newAcc) }))
          .sort((a, b) => b.score - a.score || compareKeys(a.key, b.key))
          .map((entry) => entry.key)
      : [...candidates].sort(compareKeys)
  const kept = ordered.slice(0, plan.limit)
  for (const key of ordered.slice(plan.limit)) folded.push(key)
  if (folded.length > 0) {
    const other = new Map<string, Accumulator>()
    for (const series of seriesKeys) {
      const acc = newAcc()
      for (const key of folded) {
        const cell = groups.get(key)?.get(series)
        if (cell !== undefined) acc.merge(cell)
      }
      other.set(series, acc)
    }
    groups.set(OTHER_KEY, other)
    kept.push(OTHER_KEY)
  }
  if (seen.has(NONE_KEY)) kept.push(NONE_KEY)
  return { keys: kept, truncated: folded.length > 0 }
}

/**
 * May this group not be named on a privacy metric? Fewer than `floor` rows in all, or any cell
 * that suppression would hide: 1..floor-1 rows for count, 1..floor-1 values for sum and avg
 * (rows whose value is NULL don't count there, exactly as in the result grid).
 */
function tooSmallToName(
  plan: AggregatePlan,
  cells: Map<string, Accumulator> | undefined,
  floor: number,
): boolean {
  let rows = 0
  for (const acc of cells?.values() ?? []) {
    rows += acc.rows
    const backing = plan.metric.fn === 'count' ? acc.rows : acc.count
    if (backing > 0 && backing < floor) return true
  }
  return rows < floor
}

/** A group's value across all its series, for ranking. */
function totalOf(
  plan: AggregatePlan,
  cells: Map<string, Accumulator> | undefined,
  newAcc: () => Accumulator,
): number {
  const total = newAcc()
  for (const acc of cells?.values() ?? []) total.merge(acc)
  return cellValue(plan.metric.fn, total) ?? Number.NEGATIVE_INFINITY
}

/**
 * A total order on group keys: whole numbers (ids) first, by value at any size (no `Number`
 * rounding above 2^53: shorter first after leading zeros, then digit by digit), then everything
 * else by code unit, with the raw strings as the last tie-break, so a top-N cut-off never
 * depends on input order.
 *
 * @example
 * ['10', '9', 'b', 'a'].sort(compareKeys) // ['9', '10', 'a', 'b']
 */
export function compareKeys(a: string, b: string): number {
  const numericA = DIGITS.test(a)
  const numericB = DIGITS.test(b)
  // Whole numbers before everything else: mixing the two rules pairwise would not be transitive.
  if (numericA !== numericB) return numericA ? -1 : 1
  if (numericA) {
    const x = a.replace(LEADING_ZEROS, '')
    const y = b.replace(LEADING_ZEROS, '')
    if (x.length !== y.length) return x.length - y.length
    if (x !== y) return x < y ? -1 : 1
  }
  return a < b ? -1 : a > b ? 1 : 0
}

const DIGITS = /^\d+$/
const LEADING_ZEROS = /^0+(?=\d)/
