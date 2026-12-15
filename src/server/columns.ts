/**
 * Which columns of a model may be aggregated, and in which role.
 *
 * The facts come from the framework's schema snapshot through the model (`Model.info()`,
 * `Model.settings()`), the same facts the ORM itself enforces. A column is **never** usable by a
 * chart when it is:
 * - the primary key (counting ids is `count`; summing them is meaningless);
 * - the tenant column (grouping by tenant is a cross-tenant report, never a chart);
 * - `deleted_at` (soft deletes are a scope, not data);
 * - hidden (`.hidden()` in the migration or `hidden` on the model) or secret (`.secret()`), or
 *   named like a secret (`password`, `*_token`, `api_key`, …): aggregating a secret leaks it as
 *   surely as returning it (a `min(password_hash)` is a prefix oracle);
 * - free text (`text`, long text), JSON, slugs and UUIDs (no meaningful aggregate or grouping).
 *
 * Roles:
 * - `numeric`: integer, bigInteger, decimal, double: sum, avg, min, max;
 * - `date`: date, timestamp: time buckets and ranges;
 * - `category`: enum and boolean, a fixed, known set of groups; and `string` (varchar), an
 *   **open** set whose values come from the rows, shown as the top N plus "other" (see
 *   {@link isOpenCategory}). An open category can be a grouping only: it can't be a split (a
 *   series needs a known set) or a filter;
 * - `relation`: foreign ids: top N related records.
 *
 * @module
 */
import { ModelBase } from '@strutvane/framework/database'

/** How a column can take part in a chart. */
export type ColumnRole = 'numeric' | 'date' | 'category' | 'relation'

/**
 * One usable column and the facts the engine needs about it.
 *
 * @example
 * const total: ChartColumn = { name: 'total', role: 'numeric', kind: 'decimal', scale: 2, values: [] }
 */
export interface ChartColumn {
  readonly name: string
  readonly role: ColumnRole
  /** The framework column kind (`decimal`, `timestamp`, `enum`, …). */
  readonly kind: string
  /** Digits after the decimal point, for decimals; 0 for integers. */
  readonly scale: number
  /**
   * Enum values in declaration order (`true`/`false` for booleans); empty otherwise, including
   * for a `string` category, whose values are only known from the rows.
   */
  readonly values: readonly string[]
}

/**
 * Is `column` an open category: a `string` column, whose groups are whatever values the rows
 * hold (top N plus "other"), rather than a declared set (enum, boolean)?
 *
 * @example
 * isOpenCategory(chartColumns(Post).get('name')) // true
 * isOpenCategory(chartColumns(Invoice).get('status')) // false (an enum)
 */
export function isOpenCategory(column: ChartColumn | undefined): boolean {
  return column !== undefined && column.role === 'category' && column.kind === 'string'
}

/**
 * Is `model`'s table framework or identity bookkeeping (sessions, tokens, recovery codes…)? The
 * framework flags such tables `internal` in their resource metadata and never serves them from
 * an auto controller; charts never read them either.
 *
 * @example
 * isInternalModel(Session) // true
 */
export function isInternalModel(model: typeof ModelBase): boolean {
  return model.metadata().internal === true
}

/**
 * The columns of `model` that hold a different value in every row: covered by a single-column
 * unique index (per tenant in a tenant table), as the framework's resource metadata reports them.
 * Grouping by one gives one group per record, which is a list, not a chart.
 *
 * @example
 * uniqueColumns(User).has('email') // true
 */
export function uniqueColumns(model: typeof ModelBase): ReadonlySet<string> {
  const unique = new Set<string>()
  for (const field of model.metadata().fields) if (field.unique) unique.add(field.name)
  return unique
}

/**
 * A model class the charts engine can query: any class made with the framework's `Model(…)`.
 * Typed loosely on purpose (an app's model has a precise generated type that differs per table);
 * {@link asModel} checks the real thing at runtime.
 *
 * @example
 * const model: ChartModel = Invoice
 */
export interface ChartModel {
  readonly name: string
  readonly prototype: object
}

/**
 * The framework model class behind a {@link ChartModel}, or a descriptive error. The check is the
 * class chain (`prototype instanceof ModelBase`), so an object that only looks like a model is
 * refused.
 *
 * @example
 * const runtime = asModel(Invoice) // typeof ModelBase
 */
export function asModel(model: ChartModel): typeof ModelBase {
  if (isModelClass(model)) return model
  throw new TypeError(
    `${String(model.name)} is not a Strutvane model. Pass a class made with Model('table') from @strutvane/framework/database.`,
  )
}

function isModelClass(value: unknown): value is typeof ModelBase {
  return (
    typeof value === 'function' &&
    (value === ModelBase || value.prototype instanceof ModelBase) &&
    typeof Reflect.get(value, 'table') === 'string'
  )
}

/**
 * Column names that read as secrets, whatever their kind. A second layer only: the first is the
 * framework's own verdict ({@link chartColumns} drops every column the model's resource metadata
 * marks hidden, which covers the framework's sensitive names and suffixes whatever this list
 * says). It matches any `_`-separated part, so it is broader than the framework's suffix rule
 * (`door_passcode`, `aws_access_key`, `webhook_signing_key`, `token_digest`).
 */
const SECRET_NAME =
  /(^|_)(password|passwd|passcode|secret|token|api_?key|apikey|private_?key|secret_?key|access_?key|signing_?key|encryption_?key|recovery_?codes?|salt|hash|digest|otp|pin|ssn|iban|cvv|card_?number)(_|$)/i

/**
 * Does `name` read as a secret (the local layer of the secret rule)?
 *
 * @example
 * isSecretName('webhook_signing_key') // true
 * isSecretName('display_name') // false
 */
export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name)
}

const ROLE_BY_KIND: Readonly<Record<string, ColumnRole>> = Object.freeze({
  integer: 'numeric',
  bigInteger: 'numeric',
  decimal: 'numeric',
  double: 'numeric',
  date: 'date',
  timestamp: 'date',
  enum: 'category',
  boolean: 'category',
  string: 'category',
  foreignId: 'relation',
})

/** Names the framework treats as tenant columns even when the snapshot doesn't flag them. */
const TENANT_NAMES: ReadonlySet<string> = new Set(['tenant_id', 'team_id'])

/**
 * Every column of `model` a chart may use, by name. Columns that are not here do not exist as far
 * as charts are concerned (error hints list only these).
 *
 * A column the framework keeps out of API output (`Model.metadata()` marks it hidden: `.hidden()`,
 * `.secret()`, the model's `hidden`, or a name the framework treats as sensitive) is never here,
 * so charts can't drift from the framework's rule; {@link isSecretName} is a second layer on top.
 * Failure: when the metadata can't be built (a broken relation declaration), this throws, and
 * the metric is unavailable (fail closed).
 *
 * @example
 * chartColumns(Invoice).get('total')?.role // 'numeric'
 */
export function chartColumns(model: typeof ModelBase): ReadonlyMap<string, ChartColumn> {
  const info = model.info()
  const hidden = new Set(model.settings().hidden)
  for (const field of model.metadata().fields) if (field.hidden) hidden.add(field.name)
  const usable = new Map<string, ChartColumn>()
  for (const column of info.columns.values()) {
    const role = Object.hasOwn(ROLE_BY_KIND, column.kind) ? ROLE_BY_KIND[column.kind] : undefined
    if (role === undefined) continue
    if (column.name === info.primaryKey.name || column.primary === true) continue
    if (column.tenant === true || TENANT_NAMES.has(column.name)) continue
    if (column.name === 'deleted_at') continue
    if (column.hidden === true || column.secret === true || hidden.has(column.name)) continue
    if (isSecretName(column.name)) continue
    usable.set(column.name, {
      name: column.name,
      role,
      kind: column.kind,
      scale: column.kind === 'decimal' ? (column.scale ?? 2) : 0,
      values:
        column.kind === 'boolean'
          ? ['true', 'false']
          : column.kind === 'enum'
            ? [...(column.values ?? [])]
            : [],
    })
  }
  return usable
}
