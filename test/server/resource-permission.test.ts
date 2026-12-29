/**
 * Charts ask the PermissionProvider for the same permission the framework's CRUD API uses for the
 * model (vishwajit-vm/strutvane-charts#18): the model's resource name from its resource metadata
 * (`invoices` → `invoice`), never the table name. So a role grant written for the CRUD API
 * (`'invoice.*'`) opens the model's charts, and nothing that merely looks like it does:
 *
 * - `'invoice.*'` and `'invoice.viewAny'` open an invoices chart;
 * - the table-named `'invoices.*'` (what 0.1.3 asked), `'invoiceLine.*'`, `'invoic.*'` and
 *   `'invoice.view'` don't;
 * - a `permission` naming something that isn't a model (`billing`) is asked as written: denied
 *   by default, even to a user holding `'invoice.*'`;
 * - the resource comes from the table, not the class name (`class Bill extends Model('invoices')`
 *   is still `invoice`, as the CRUD API and the resource catalog name it).
 */
import type {
  Actor,
  Decision,
  PermissionProvider,
  QueryFilter,
} from '@strutvane/framework/contracts'
import { type Connection, Model } from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { createChartsHandler } from '../../src/server/handler.ts'
import { defineMetric, metricPermissions, modelResource } from '../../src/server/metric.ts'
import {
  Employee,
  Invoice,
  openEngine,
  Post,
  seedInvoices,
  TENANT_A,
  USER,
} from '../support/fixture.ts'
import { call, NOW } from '../support/http.ts'

/**
 * A provider granting exactly `grants`, matched the way `@strutvane/auth`'s role map matches them:
 * the whole permission, `*`, or `<resource>.*` for that exact resource.
 */
function roleGrants(grants: readonly string[]): PermissionProvider {
  const allows = (permission: string): boolean =>
    grants.some((grant) => {
      if (grant === '*' || grant === permission) return true
      if (!grant.endsWith('.*')) return false
      return permission.slice(0, permission.lastIndexOf('.')) === grant.slice(0, -2)
    })
  return {
    async can(_actor: Actor | null, action: string): Promise<Decision> {
      const allowed = allows(action)
      return { allowed, reason: allowed ? 'allow:grant' : 'default-deny' }
    },
    async filterFor(_actor: Actor | null, action: string): Promise<QueryFilter> {
      return allows(action) ? { op: 'true' } : { op: 'false' }
    },
  }
}

const revenue = defineMetric({
  name: 'invoices.revenue',
  model: Invoice,
  aggregate: { fn: 'sum', field: 'total' },
  groupBy: 'status',
  dateField: false,
})
const billing = defineMetric({
  name: 'billing.count',
  model: Invoice,
  aggregate: 'count',
  permission: 'billing',
  dateField: false,
})

describe('charts ask for the framework resource name of the model (charts#18)', () => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
    await seedInvoices(TENANT_A, [{ status: 'paid', total: '10.00' }])
  })
  afterAll(async () => {
    await connection.close()
  })

  const status = async (grants: readonly string[], metric = revenue): Promise<number> => {
    const handler = createChartsHandler({
      metrics: [revenue, billing],
      permissions: roleGrants(grants),
      now: () => NOW,
      rateLimit: false,
    })
    return (await call(handler, `/metrics/${metric.name}`, { actor: USER, tenantId: TENANT_A }))
      .status
  }

  test("a CRUD role grant ('invoice.*' or 'invoice.viewAny') opens the model's chart", async () => {
    expect(await status(['invoice.*'])).toBe(200)
    expect(await status(['invoice.viewAny'])).toBe(200)
    expect(await status(['*'])).toBe(200)
  })

  test.each([
    [['invoices.*']],
    [['invoices.viewAny']],
    [['invoiceLine.*']],
    [['invoic.*']],
    [['invoice.view', 'invoice.create']],
    [['post.*', 'employee.*']],
  ])('a lookalike grant %j is refused (404, like an unknown metric)', async (grants) => {
    expect(await status(grants)).toBe(404)
  })

  test('a permission that is not a model is asked as written: denied by default', async () => {
    expect(await status(['invoice.*'], billing)).toBe(404)
    expect(await status(['billing.*'], billing)).toBe(200)
    expect(await status(['billing.*'])).toBe(404)
  })

  test('the names match metricPermissions() and come from the table, not the class name', () => {
    class Bill extends Model('invoices') {}
    expect(modelResource(Invoice)).toBe('invoice')
    expect(modelResource(Bill)).toBe('invoice')
    expect(modelResource(Post)).toBe('post')
    expect(modelResource(Employee)).toBe('employee')
    expect(metricPermissions([revenue, billing])).toEqual(['billing.viewAny', 'invoice.viewAny'])
  })
})
