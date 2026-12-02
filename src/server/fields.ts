/**
 * Field-level permissions: what one actor may see of a metric.
 *
 * A metric names fields at definition time (the aggregated field, the groupings, the split, the
 * date field and the filterable fields). The model's own rules already keep hidden, secret, id and
 * tenant columns out (`columns.ts`). On top of that, a PermissionProvider may restrict fields **per
 * actor** with `filterableFields(actor, resource)`: the fields that actor may read, and so filter,
 * group and aggregate on. Aggregating a field the actor cannot read would show its values in
 * summed form; grouping by it would show its distribution; filtering on it would let them infer
 * values from which rows match. So charts intersect every field of a metric with that set, exactly
 * as the framework's list route does for filters and sorts.
 *
 * The result, {@link narrowMetric}:
 * - the **aggregated field, the split or the date field** unreadable → the metric is unavailable
 *   to this actor (`undefined`), answered like an unknown metric (404) and left out of the
 *   manifest, so the actor learns nothing about the field;
 * - **groupings** narrowed to the readable ones (none left while the metric had some →
 *   unavailable); a request for another one gets the same 422 as a grouping that doesn't exist,
 *   listing only the readable ones;
 * - **filterable fields** narrowed to the readable ones.
 *
 * A provider without `filterableFields` narrows nothing (the framework's fallback: the model's
 * client-queryable fields, which `columns.ts` already enforces).
 *
 * @module
 */
import type { Actor, PermissionProvider } from '@strutvane/framework/contracts'
import type { ChartColumn } from './columns.ts'
import type { ResolvedMetric } from './metric.ts'

/**
 * The fields `actor` may read on the metric's permission resource, or `undefined` when the
 * provider does not restrict fields.
 *
 * Failure: a provider that throws propagates (the handler answers 500 and logs it): a broken field
 * rule must fail closed, never open.
 *
 * @example
 * const readable = await readableFields(permissions, actor, 'invoices')
 */
export async function readableFields(
  permissions: PermissionProvider,
  actor: Actor | null,
  resource: string,
): Promise<ReadonlySet<string> | undefined> {
  if (permissions.filterableFields === undefined) return undefined
  const fields = await permissions.filterableFields(actor, resource)
  // Anything but a set is a provider bug: treat it as "nothing readable" (fail closed).
  return fields instanceof Set ? fields : new Set<string>()
}

/**
 * The metric as `readable` allows it, or `undefined` when the actor may not see it at all.
 *
 * @example
 * const view = narrowMetric(resolved, new Set(['status', 'total', 'created_at']))
 * if (view === undefined) throw new ChartsProblem('not_found')
 */
export function narrowMetric(
  metric: ResolvedMetric,
  readable: ReadonlySet<string> | undefined,
): ResolvedMetric | undefined {
  if (readable === undefined) return metric
  const can = (column: ChartColumn | undefined): boolean =>
    column === undefined || readable.has(column.name)
  if (!can(metric.field) || !can(metric.splitBy) || !can(metric.dateField)) return undefined
  const groups = metric.groups.filter((group) => readable.has(group.column.name))
  if (metric.groups.length > 0 && groups.length === 0) return undefined
  const filterable = new Map<string, ChartColumn>()
  for (const [name, column] of metric.filterable)
    if (readable.has(name)) filterable.set(name, column)
  if (groups.length === metric.groups.length && filterable.size === metric.filterable.size)
    return metric
  return Object.freeze({ ...metric, groups, filterable })
}

/**
 * The readable set as a stable string, for cache keys (so a change of field rules never serves an
 * entry computed under the old rules).
 *
 * @example
 * fieldsKey(new Set(['b', 'a'])) // 'a,b'
 */
export function fieldsKey(readable: ReadonlySet<string> | undefined): string | null {
  return readable === undefined ? null : [...readable].sort().join(',')
}
