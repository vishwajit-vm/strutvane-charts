/**
 * What `node strut install:charts` prints after a successful install: which permissions charts
 * checks, and a `config/auth.ts` line that grants them to a team role.
 *
 * Why it exists: inside a team, `@strutvane/auth` doesn't let a role's `*` cover `<table>.viewAny`
 * yet (vishwajit-vm/strutvane-auth#29; whether it should is open), so a team member sees no chart
 * until each permission is named. The names come from {@link viewAnyPermission}, the same function
 * the handler checks with, so the printed grants can't drift from what is enforced.
 *
 * Sentences come from the catalog (RFC-0003); only the `config/auth.ts` line is built here,
 * because it is code, not prose.
 *
 * @module
 */
import { formatMessage } from '../shared/messages.ts'
import { viewAnyPermission } from '../shared/permissions.ts'

/** The issue that decides whether a team role's `*` should cover these permissions. */
export const TEAM_WILDCARD_ISSUE = 'https://github.com/vishwajit-vm/strutvane-auth/issues/29'

/** A metric the installer writes or suggests: its name, its model's table and resource name. */
export interface ExampleMetric {
  readonly name: string
  readonly table: string
  /** The framework's resource name for the table (`users` → `user`), as `modelResource` gives it. */
  readonly resource: string
}

/**
 * The metric the generated `app/charts/metrics.ts` defines when the app has the skeleton's `User`
 * model (whose table is `users`).
 */
export const USERS_EXAMPLE: ExampleMetric = Object.freeze({
  name: 'users.new',
  table: 'users',
  resource: 'user',
})

/**
 * The commented example in `app/charts/metrics.ts` of an app without a `User` model, and the one
 * the printed team-role line uses: it reads an app table, the kind of data a team holds. `users`
 * is no example for a team role, because the skeleton's users table has no tenant column, so its
 * numbers cover every team.
 */
export const TEAM_EXAMPLE: ExampleMetric = Object.freeze({
  name: 'invoices.revenue',
  table: 'invoices',
  resource: 'invoice',
})

/**
 * A team-role line for `config/auth.ts`: the role keeps `*` and names each permission.
 *
 * @example
 * teamRoleLine(['invoice.viewAny'])
 * // "  owner: { scope: 'tenant', permissions: ['*', 'invoice.viewAny'] },"
 */
export function teamRoleLine(grants: readonly string[], role = 'owner'): string {
  const list = ['*', ...grants].map((grant) => `'${grant}'`).join(', ')
  return `  ${role}: { scope: 'tenant', permissions: [${list}] },`
}

/**
 * The permissions message, one line per sentence (plus the `config/auth.ts` line).
 *
 * @param example the metric the installer wrote, if any (`undefined` when it wrote none)
 *
 * @example
 * teamGrantsMessage(USERS_EXAMPLE)
 */
export function teamGrantsMessage(example: ExampleMetric | undefined): string {
  const rule = formatMessage('charts.install.permissions')
  const first =
    example === undefined
      ? rule
      : `${rule} ${formatMessage('charts.install.permissions_example', {
          metric: example.name,
          permission: viewAnyPermission(example.resource),
        })}`
  return [
    first,
    formatMessage('charts.install.team_roles', { issue: TEAM_WILDCARD_ISSUE }),
    teamRoleLine([viewAnyPermission(TEAM_EXAMPLE.resource)]),
    formatMessage('charts.install.team_data_only'),
  ].join('\n')
}
