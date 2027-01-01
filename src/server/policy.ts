/**
 * Chart access through the model's **class policy** (`app/policies/<model>.policy.ts`, or one
 * registered with the framework's `PolicyRegistry`), on top of the PermissionProvider's
 * `<resource>.viewAny` grant.
 *
 * Why both: a role grant carries no row rule on a table without a tenant column, so on its own it
 * would let a chart count every row of every team (or every patient, for a portal role). The rows
 * a user may see are what the model's policy says, the same rule its CRUD API lists with
 * (`ResourceController.index`). So a metric needs the grant **and** the policy, and the policy
 * only ever narrows:
 * - **`viewAny(user)`** must allow (`before()` decides first), or the metric is hidden;
 * - the policy's **list scope** (`before` → `viewScope`) is ANDed into every aggregate query;
 * - **`readableFields(user)`** narrows the fields a metric may aggregate, group or filter by,
 *   together with the provider's readable fields.
 *
 * A model **without a policy** shows no chart (deny by default, as a resource controller without
 * one). A policy whose `view` exists but that has **no `viewScope`** can't be turned into SQL for
 * an aggregate (charts never read rows one by one to check `view`), so such a metric is hidden and
 * the reason is logged once: add `viewScope(user)` to the policy. (The framework's list route
 * asks a record-less `view` once instead; charts refuses it rather than re-implement that probe.)
 *
 * Why these rules are re-stated here instead of imported: the framework applies them in
 * `listScope` / `readableFieldsFor` but doesn't export them (framework#42); `@strutvane/search`
 * and `@strutvane/dashboards` carry the same few lines for the same reason. They fail closed in
 * the same places: a malformed `viewScope()` or `readableFields()` answer throws, never "every
 * row" (the handler hides the metric and logs the error).
 *
 * One difference: charts asks the policy `PolicyRegistry` finds for the model (`register()` or
 * `app/policies/<model>.policy.ts`). A policy a resource controller sets itself (its `policy`
 * property), or route gates such as `can:`/`role:`, are not seen, because the framework doesn't
 * export how it resolves a served model's policy (framework#42). Keep the model's registered
 * policy at least as strict as its controller's.
 *
 * @module
 */
import { type AuthUser, allows, type Policy } from '@strutvane/framework'
import type { Actor, QueryFilter } from '@strutvane/framework/contracts'

/**
 * Where a model's policy comes from: the framework's `PolicyRegistry` satisfies it.
 *
 * @example
 * const policies: ChartsPolicies = app.make(PolicyRegistryToken)
 */
export interface ChartsPolicies {
  discover(model: { readonly name: string }): Promise<Policy<unknown> | undefined>
}

/** What the model's policy lets one actor chart: the row scope and the readable fields. */
export interface ChartPolicyAccess {
  /** The list scope as a row filter (`{ op: 'true' }` for every row). */
  readonly filter: QueryFilter
  /** The fields the actor may read under the policy, or `undefined` for every field. */
  readonly readable: ReadonlySet<string> | undefined
}

/**
 * Why a metric is hidden by the policy (for the handler's log; never sent to the client).
 * `needs_view_scope` is a setup mistake worth logging; the others are plain refusals.
 */
export type PolicyRefusal = 'no_policy' | 'view_any_refused' | 'needs_view_scope'

const TRUE: QueryFilter = Object.freeze({ op: 'true' })
const FALSE: QueryFilter = Object.freeze({ op: 'false' })

/**
 * The class-policy access of `actor` to `model`, or the reason the metric is hidden.
 *
 * @example
 * const access = await chartPolicyAccess(registry, Invoice, actor)
 * if (typeof access === 'string') throw hidden
 */
export async function chartPolicyAccess(
  policies: ChartsPolicies,
  model: { readonly name: string },
  actor: Actor | null,
): Promise<ChartPolicyAccess | PolicyRefusal> {
  const policy = await policies.discover(model)
  if (policy === undefined) return 'no_policy'
  const user: AuthUser | null = actor
  if (!(await allows(policy, 'viewAny', user))) return 'view_any_refused'
  const early = policy.before?.(user, 'view')
  const name = policyName(policy, model.name)
  let filter: QueryFilter
  if (early !== undefined) {
    // Only a literal `true` allows, as in the framework's gate: anything else is "no rows".
    filter = early === true ? TRUE : FALSE
  } else if (typeof policy.viewScope === 'function') {
    filter = scopeFilter(await policy.viewScope(user), name)
  } else if (typeof policy.view === 'function') {
    return 'needs_view_scope'
  } else {
    // Neither view nor viewScope: the policy allows no row (deny by default).
    filter = FALSE
  }
  return { filter, readable: await readableFields(policy, user, early, name) }
}

function scopeFilter(scope: unknown, name: string): QueryFilter {
  if (scope === true) return TRUE
  if (scope === false) return FALSE
  if (Array.isArray(scope))
    return { op: 'and', filters: scope.map((item) => constraintFilter(item, name)) }
  throw new TypeError(`${name}.viewScope() must return true, false or a list of constraints.`)
}

async function readableFields(
  policy: Policy<unknown>,
  user: AuthUser | null,
  early: boolean | undefined,
  name: string,
): Promise<ReadonlySet<string> | undefined> {
  if (early === true || typeof policy.readableFields !== 'function') return undefined
  const fields: unknown = await policy.readableFields(user)
  if (fields === undefined) return undefined
  if (Array.isArray(fields) && fields.every((field) => typeof field === 'string'))
    return new Set(fields)
  throw new TypeError(`${name}.readableFields() must return a list of field names, or undefined.`)
}

/**
 * A `viewScope()` constraint (`{ column, equals }` / `{ anyOf: [...] }`) as a contracts filter, so
 * it binds through `wherePolicy` like the provider's row filter (columns checked by the ORM, values
 * bound). `anyOf: []` matches nothing, as in the framework's list query.
 */
function constraintFilter(value: unknown, name: string): QueryFilter {
  // The framework's check order (gate.ts `isConstraint`): `anyOf` present decides the kind.
  if (typeof value === 'object' && value !== null) {
    if ('anyOf' in value) {
      const anyOf: unknown = value.anyOf
      if (Array.isArray(anyOf)) {
        if (anyOf.length === 0) return FALSE
        return { op: 'or', filters: anyOf.map((member) => constraintFilter(member, name)) }
      }
    } else if ('column' in value && 'equals' in value && typeof value.column === 'string') {
      const column = value.column
      const equals: unknown = value.equals
      if (equals === null) return { op: 'isNull', field: column }
      if (typeof equals === 'string' || typeof equals === 'number' || typeof equals === 'boolean')
        return { op: 'eq', field: column, value: equals }
    }
  }
  throw new TypeError(
    `${name}.viewScope() returned a malformed constraint (use { column, equals } or { anyOf: [...] }).`,
  )
}

function policyName(policy: Policy<unknown>, model: string): string {
  const ctor: unknown = Reflect.get(policy, 'constructor')
  const name = typeof ctor === 'function' ? ctor.name : ''
  return name === '' || name === 'Object' ? `The policy of ${model}` : name
}
