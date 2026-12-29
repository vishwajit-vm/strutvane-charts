/**
 * The grants `node strut install:charts` prints (vishwajit-vm/strutvane-auth#29: a team role's `*`
 * doesn't cover `<table>.viewAny` yet). Every printed name is derived from the function the handler
 * checks with, and these tests prove both ends: the handler asks for exactly
 * `metricPermissions(metrics)`, and the installer prints exactly those names for the metrics it
 * writes, so the two can't drift apart.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Connection } from '@strutvane/framework/database'
import { Model, registerSchema } from '@strutvane/framework/database'
import { runInstaller } from '@strutvane/framework/devkit'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import {
  TEAM_EXAMPLE,
  TEAM_WILDCARD_ISSUE,
  teamGrantsMessage,
  teamRoleLine,
  USERS_EXAMPLE,
} from '../src/install/grants.ts'
import {
  EMPTY_METRICS_TEMPLATE,
  INSTALL_PATHS,
  installer,
  METRICS_TEMPLATE,
} from '../src/installer.ts'
import { createChartsHandler } from '../src/server/handler.ts'
import { defineMetric, metricPermissions, metricResource } from '../src/server/metric.ts'
import { formatMessage } from '../src/shared/messages.ts'
import { viewAnyPermission } from '../src/shared/permissions.ts'
import { Invoice, openEngine, permissions, snapshot, TENANT_A, USER } from './support/fixture.ts'
import { call, NOW } from './support/http.ts'

/** The skeleton's `User` model, as the generated metrics file imports it. */
class User extends Model('users') {}

/** The fixture schema plus the skeleton's `users` table (resource names come from the schema). */
const withUsers = {
  ...snapshot,
  tables: {
    ...snapshot.tables,
    users: {
      name: 'users',
      columns: [
        { name: 'id', kind: 'id', nullable: false },
        { name: 'name', kind: 'string', nullable: false, length: 255 },
        { name: 'created_at', kind: 'timestamp', nullable: true },
      ],
      indexes: [],
    },
  },
} as const satisfies typeof snapshot
// Before every test: opening an engine registers the fixture schema alone.
beforeEach(() => {
  registerSchema(withUsers)
})

/** The metric the generated file defines, exactly as METRICS_TEMPLATE writes it. */
const usersNew = defineMetric({
  name: USERS_EXAMPLE.name,
  label: 'New users',
  model: User,
  aggregate: 'count',
  groupBy: { field: 'created_at', interval: 'week' },
})

/** The commented example of EMPTY_METRICS_TEMPLATE, switched on. */
const revenue = defineMetric({
  name: TEAM_EXAMPLE.name,
  model: Invoice,
  aggregate: { fn: 'sum', field: 'total' },
  groupBy: { field: 'issued_on', interval: 'month' },
})

const temps: string[] = []
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function app(options: { readonly user: boolean }): string {
  const root = mkdtempSync(join(tmpdir(), 'charts-grants-'))
  temps.push(root)
  mkdirSync(join(root, 'app', 'models'), { recursive: true })
  if (options.user) writeFileSync(join(root, INSTALL_PATHS.userModel), '// user\n')
  writeFileSync(join(root, '.env'), 'APP_NAME=Blog\n')
  writeFileSync(join(root, 'package.json'), '{ "name": "blog", "private": true }\n')
  return root
}

describe('the permission names', () => {
  test("a metric checks <permission option or the model's resource>.viewAny", () => {
    expect(viewAnyPermission('invoice')).toBe('invoice.viewAny')
    expect(metricResource(revenue)).toBe('invoice')
    expect(metricResource(usersNew)).toBe(USERS_EXAMPLE.resource)
    expect(metricResource(revenue)).toBe(TEAM_EXAMPLE.resource)
    const billing = defineMetric({
      name: 'billing.total',
      model: Invoice,
      aggregate: 'count',
      permission: 'billing',
    })
    expect(metricResource(billing)).toBe('billing')
    expect(metricPermissions([usersNew, billing, revenue, revenue])).toEqual([
      'billing.viewAny',
      'invoice.viewAny',
      'user.viewAny',
    ])
  })

  describe('the handler asks for exactly metricPermissions()', () => {
    let connection: Connection
    beforeAll(async () => {
      connection = await openEngine('sqlite')
    })
    afterAll(async () => {
      await connection.close()
    })

    test.each([
      ['the model resource', revenue],
      [
        'a permission option',
        defineMetric({
          name: 'billing.count',
          model: Invoice,
          aggregate: 'count',
          dateField: false,
          permission: 'billing',
        }),
      ],
    ])('%s', async (_, metric) => {
      const access = permissions()
      const handler = createChartsHandler({
        metrics: [metric],
        permissions: access,
        now: () => NOW,
      })
      await call(handler, `/metrics/${metric.name}`, { actor: USER, tenantId: TENANT_A })
      const asked = new Set(
        access.calls.filter((c) => c.startsWith('can:')).map((c) => c.slice('can:'.length)),
      )
      expect([...asked]).toEqual(metricPermissions([metric]))
    })
  })
})

describe('what install:charts prints', () => {
  test('the generated metrics file defines the example the message names', () => {
    expect(METRICS_TEMPLATE).toContain(`name: '${USERS_EXAMPLE.name}',`)
    expect(METRICS_TEMPLATE).toContain('model: User,')
    expect(METRICS_TEMPLATE).toContain(metricPermissions([usersNew])[0])
    expect(EMPTY_METRICS_TEMPLATE).toContain(`name: '${TEAM_EXAMPLE.name}', model: Invoice,`)
  })

  test('with a User model: the rule, the example metric, the team-role line, the scope warning', async () => {
    const result = await runInstaller(installer, { projectRoot: app({ user: true }) })
    expect(result.committed).toBe(true)
    const printed = result.messages.map((message) => message.message)
    // The last thing printed, so it only appears once every step succeeded.
    expect(printed.at(-1)).toBe(teamGrantsMessage(USERS_EXAMPLE))
    expect(printed.at(-1)).toBe(
      [
        "Permissions: a metric shows to users with <resource>.viewAny, where the resource is the metric's permission option or its model's resource name (Invoice: invoice). Your example metric users.new checks user.viewAny.",
        "Team roles: inside a team, '*' doesn't cover these yet (https://github.com/vishwajit-vm/strutvane-auth/issues/29), so name each one in config/auth.ts, for example:",
        "  owner: { scope: 'tenant', permissions: ['*', 'invoice.viewAny'] },",
        'Grant a team role only metrics on team data (models with a tenantId column): on any other model, users included, the numbers cover every team.',
      ].join('\n'),
    )
  })

  test('the printed names are the ones the handler checks', () => {
    const message = teamGrantsMessage(USERS_EXAMPLE)
    for (const name of metricPermissions([usersNew])) expect(message).toContain(` ${name}.`)
    expect(message).toContain(teamRoleLine(metricPermissions([revenue])))
    expect(message).toContain(TEAM_WILDCARD_ISSUE)
  })

  test('without a User model there is no example metric to name', async () => {
    const result = await runInstaller(installer, { projectRoot: app({ user: false }) })
    const last = result.messages.at(-1)?.message ?? ''
    expect(last).toBe(teamGrantsMessage(undefined))
    expect(last).not.toContain(formatMessage('charts.install.permissions_example'))
    expect(last).not.toContain('user.viewAny')
    expect(last).toContain(teamRoleLine(['invoice.viewAny']))
  })

  test('the team-role line keeps * and quotes every name', () => {
    expect(teamRoleLine([])).toBe("  owner: { scope: 'tenant', permissions: ['*'] },")
    expect(teamRoleLine(['a.viewAny', 'b.viewAny'], 'member')).toBe(
      "  member: { scope: 'tenant', permissions: ['*', 'a.viewAny', 'b.viewAny'] },",
    )
  })
})
