/**
 * The model's class policy narrows every chart (the whole class, on a real engine): the
 * PermissionProvider's `<resource>.viewAny` grant stays necessary, and the policy then decides the
 * rows, exactly like the model's list endpoint:
 * - a **global table shared by teams** (no tenant column; rows belong to a branch): a grant has no
 *   row rule there, so the policy's `viewScope` is what keeps one branch's numbers from another's;
 * - a **team (tenant) table**: the tenant scope and the policy both apply;
 * - a `viewScope` that narrows; a policy that refuses; **no policy** (hidden, deny by default);
 * - a **patient-portal** user: counts over their own rows only;
 * - `readableFields`; a policy with `view` but no `viewScope` (hidden, logged once); malformed
 *   rules fail closed.
 */
import type { Policy } from '@strutvane/framework'
import type { Actor, LogFields, Logger } from '@strutvane/framework/contracts'
import {
  type Connection,
  Model,
  registerSchema,
  runWithoutTenant,
  sql,
} from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { createChartsHandler } from '../../src/server/handler.ts'
import { defineMetric } from '../../src/server/metric.ts'
import type { ChartsPolicies } from '../../src/server/policy.ts'
import {
  Invoice,
  openEngine,
  permissions,
  seedInvoices,
  snapshot,
  TENANT_A,
  TENANT_B,
} from '../support/fixture.ts'
import { call, NOW, result, values } from '../support/http.ts'
import { OPEN_POLICY, policiesOf } from '../support/policies.ts'

/** A global table (no tenant column): patients of every branch. */
const patientOptions = {} as const
class Patient extends Model('patients', patientOptions) {}

/**
 * Invoices as an app declares them (`class Invoice extends Model(...)`): policies are found by the
 * model's class name.
 */
class TeamInvoice extends Invoice {}

const patientCount = defineMetric({
  name: 'patients.count',
  model: Patient,
  aggregate: 'count',
  dateField: false,
})
const invoiceCount = defineMetric({
  name: 'invoices.count',
  model: TeamInvoice,
  aggregate: 'count',
  dateField: false,
})
const invoiceRevenue = defineMetric({
  name: 'invoices.revenue',
  model: TeamInvoice,
  aggregate: { fn: 'sum', field: 'total' },
  dateField: false,
})
const metrics = [patientCount, invoiceCount, invoiceRevenue]
const OPEN = policiesOf({ Patient: OPEN_POLICY, TeamInvoice: OPEN_POLICY })

function staff(branch: number): Actor {
  return { id: `staff-${branch}`, type: 'user', roles: ['receptionist'], attrs: { branch } }
}
const portal: Actor = { id: 'p-11', type: 'user', roles: ['patient'], attrs: { userId: 11 } }

/** Rows of the actor's branch only. */
class BranchPolicy implements Policy<unknown> {
  viewAny(user: Actor | null): boolean {
    return user !== null
  }
  viewScope(user: Actor | null) {
    return [{ column: 'branch_id', equals: Number(user?.attrs['branch']) }]
  }
  view(user: Actor | null, row: { branch_id?: unknown }): boolean {
    return user !== null && row.branch_id === user.attrs['branch']
  }
}

/** A portal user counts only their own record. */
class OwnRowsPolicy implements Policy<unknown> {
  viewAny(user: Actor | null): boolean {
    return user !== null
  }
  viewScope(user: Actor | null) {
    return [{ column: 'user_id', equals: Number(user?.attrs['userId']) }]
  }
  view(user: Actor | null, row: { user_id?: unknown }): boolean {
    return user !== null && row.user_id === user.attrs['userId']
  }
}

function handler(
  policies: ChartsPolicies,
  options: { readonly logger?: Logger; readonly allow?: boolean } = {},
) {
  return createChartsHandler({
    metrics,
    permissions: permissions({ allow: options.allow ?? true }),
    policies,
    now: () => NOW,
    rateLimit: false,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })
}

const count = async (
  policies: ChartsPolicies,
  actor: Actor,
  metric = 'patients.count',
  tenantId = TENANT_A,
) => values(await call(handler(policies), `/metrics/${metric}`, { actor, tenantId }))['__total__']

let connection: Connection
beforeAll(async () => {
  connection = await openEngine('sqlite')
  registerSchema({
    ...snapshot,
    tables: {
      ...snapshot.tables,
      patients: {
        name: 'patients',
        global: true,
        columns: [
          { name: 'id', kind: 'id', nullable: false },
          { name: 'branch_id', kind: 'integer', nullable: false },
          { name: 'user_id', kind: 'integer', nullable: true },
          { name: 'created_at', kind: 'timestamp', nullable: true },
          { name: 'updated_at', kind: 'timestamp', nullable: true },
        ],
        indexes: [],
      },
    },
  })
  await runWithoutTenant('test: a global table', async () => {
    await connection.run(sql`CREATE TABLE "patients" (
      "id" INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
      "branch_id" INTEGER NOT NULL,
      "user_id" INTEGER NULL,
      "created_at" TEXT NULL,
      "updated_at" TEXT NULL
    )`)
    for (const [branch, user] of [
      [1, 11],
      [1, 12],
      [2, 13],
    ] as const)
      await Patient.forceCreate({ branch_id: branch, user_id: user })
  })
  await seedInvoices(TENANT_A, [
    { status: 'paid', total: '10.00' },
    { status: 'draft', total: '5.00' },
  ])
  await seedInvoices(TENANT_B, [{ status: 'paid', total: '99.00' }])
})
afterAll(async () => {
  await connection.close()
})

describe('a global table shared by branches', () => {
  const branches = policiesOf({ Patient: new BranchPolicy() })

  test("a branch role counts only its branch's rows, though its grant has no row rule", async () => {
    expect(await count(policiesOf({ Patient: OPEN_POLICY }), staff(1))).toBe(3)
    expect(await count(branches, staff(1))).toBe(2)
    expect(await count(branches, staff(2))).toBe(1)
  })

  test('a patient-portal user counts only their own rows', async () => {
    expect(await count(policiesOf({ Patient: new OwnRowsPolicy() }), portal)).toBe(1)
  })
})

describe('a team table', () => {
  test('an open policy still counts only the current team', async () => {
    expect(await count(OPEN, staff(1), 'invoices.count')).toBe(2)
  })

  test('a viewScope narrows inside the team', async () => {
    const paidOnly = {
      viewAny: () => true,
      viewScope: () => [{ column: 'status', equals: 'paid' }],
    }
    expect(await count(policiesOf({ TeamInvoice: paidOnly }), staff(1), 'invoices.count')).toBe(1)
  })
})

describe('a policy that refuses, or no policy, hides the metric', () => {
  const hidden = async (policies: ChartsPolicies, allow = true) => {
    const charts = handler(policies, { allow })
    const answer = await call(charts, '/metrics/patients.count', {
      actor: staff(1),
      tenantId: TENANT_A,
    })
    const manifest = await charts.manifest({ actor: staff(1), tenantId: TENANT_A })
    return answer.status === 404 && !manifest.metrics.some((m) => m.name === 'patients.count')
  }

  test('viewAny refused, or before() false', async () => {
    expect(
      await hidden(policiesOf({ Patient: { viewAny: () => false, viewScope: () => true } })),
    ).toBe(true)
    expect(await hidden(policiesOf({ Patient: { before: () => false } }))).toBe(true)
  })

  test('a model without a policy (deny by default)', async () => {
    expect(await hidden(policiesOf({ TeamInvoice: OPEN_POLICY }))).toBe(true)
  })

  test('the grant stays necessary: an open policy does not replace it', async () => {
    expect(await hidden(OPEN, false)).toBe(true)
  })

  test('before() true counts every row; an odd before() answer counts none', async () => {
    expect(await count(policiesOf({ Patient: { before: () => true } }), staff(1))).toBe(3)
    const odd = {
      before: (_user: Actor | null, ability: string) => (ability === 'view' ? 1 : undefined),
      viewAny: () => true,
    } as never
    expect(await count(policiesOf({ Patient: odd }), staff(1))).toBe(0)
  })

  test('without view or viewScope no row is counted', async () => {
    expect(await count(policiesOf({ Patient: { viewAny: () => true } }), staff(1))).toBe(0)
  })
})

describe('the rest of the policy applies too', () => {
  test('readableFields hides a metric over a field the policy hides', async () => {
    const noTotal = { ...OPEN_POLICY, readableFields: () => ['id', 'status'] }
    const answer = await call(
      handler(policiesOf({ TeamInvoice: noTotal })),
      '/metrics/invoices.revenue',
      {
        actor: staff(1),
        tenantId: TENANT_A,
      },
    )
    expect(answer.status).toBe(404)
    const allowed = { ...OPEN_POLICY, readableFields: () => ['id', 'total'] }
    expect(
      result(
        await call(handler(policiesOf({ TeamInvoice: allowed })), '/metrics/invoices.revenue', {
          actor: staff(1),
          tenantId: TENANT_A,
        }),
      ).data.length,
    ).toBe(1)
  })

  test('view without viewScope: hidden, and the reason is logged once', async () => {
    const lines: string[] = []
    const logger = memoryLogger(lines)
    const charts = handler(policiesOf({ Patient: { viewAny: () => true, view: () => true } }), {
      logger,
    })
    for (let i = 0; i < 2; i++)
      expect(
        (await call(charts, '/metrics/patients.count', { actor: staff(1), tenantId: TENANT_A }))
          .status,
      ).toBe(404)
    expect(lines.filter((line) => line === 'charts.policy_needs_view_scope')).toHaveLength(1)
  })

  test('every viewScope form: anyOf, an empty anyOf, null', async () => {
    const scoped = (scope: unknown) =>
      policiesOf({ Patient: { viewAny: () => true, viewScope: () => scope } as never })
    expect(
      await count(
        scoped([
          {
            anyOf: [
              { column: 'user_id', equals: 11 },
              { column: 'user_id', equals: 13 },
            ],
          },
        ]),
        staff(1),
      ),
    ).toBe(2)
    expect(await count(scoped([{ anyOf: [] }]), staff(1))).toBe(0)
    expect(await count(scoped([{ column: 'user_id', equals: null }]), staff(1))).toBe(0)
    expect(await count(scoped(false), staff(1))).toBe(0)
  })

  test('a malformed or throwing policy hides the metric (never every row) and is logged', async () => {
    for (const policy of [
      { viewAny: () => true, viewScope: () => 'all' },
      { viewAny: () => true, viewScope: () => [{ column: 'branch_id' }] },
      { viewAny: () => true, viewScope: () => [{ anyOf: 'x', column: 'branch_id', equals: 1 }] },
      { viewAny: () => true, viewScope: () => true, readableFields: () => 'id' },
      {
        viewAny: () => {
          throw new Error('policy bug')
        },
      },
    ]) {
      const lines: string[] = []
      const charts = handler(policiesOf({ Patient: policy as never, TeamInvoice: OPEN_POLICY }), {
        logger: memoryLogger(lines),
      })
      const context = { actor: staff(1), tenantId: TENANT_A }
      // Like an unknown name: a real metric can't be told from a typo.
      const answer = await call(charts, '/metrics/patients.count', context)
      expect(answer.status).toBe(404)
      expect(answer.body).toEqual((await call(charts, '/metrics/patients.nope', context)).body)
      // The manifest still lists the other metrics.
      const manifest = await charts.manifest(context)
      expect(manifest.metrics.map((m) => m.name)).toEqual(['invoices.count', 'invoices.revenue'])
      expect(lines).toContain('charts.policy_failed')
    }
  })

  test('readableFields narrows groupings, filters and splits too', async () => {
    const grouped = defineMetric({
      name: 'invoices.by_status',
      model: TeamInvoice,
      aggregate: 'count',
      groupBy: ['status', 'customer_id'],
      splitBy: 'paid',
      filterable: ['status'],
      dateField: false,
    })
    const charts = createChartsHandler({
      metrics: [grouped],
      permissions: permissions(),
      policies: policiesOf({
        TeamInvoice: { ...OPEN_POLICY, readableFields: () => ['id', 'paid', 'customer_id'] },
      }),
      now: () => NOW,
      rateLimit: false,
    })
    const context = { actor: staff(1), tenantId: TENANT_A }
    const [info] = (await charts.manifest(context)).metrics
    expect(info?.groupByOptions).toEqual(['customer_id'])
    expect(info?.filterable).toEqual([])
    expect((await call(charts, '/metrics/invoices.by_status?groupBy=status', context)).status).toBe(
      422,
    )
    expect(
      (
        await call(
          charts,
          '/metrics/invoices.by_status?groupBy=customer_id&filter[status]=paid',
          context,
        )
      ).status,
    ).toBe(422)
    // The split is unreadable: hidden like an unknown name.
    const noSplit = createChartsHandler({
      metrics: [grouped],
      permissions: permissions(),
      policies: policiesOf({ TeamInvoice: { ...OPEN_POLICY, readableFields: () => ['status'] } }),
      now: () => NOW,
      rateLimit: false,
    })
    expect((await call(noSplit, '/metrics/invoices.by_status', context)).status).toBe(404)
  })

  test('a metric with its own permission still uses its model policy', async () => {
    const custom = defineMetric({
      name: 'patients.custom',
      model: Patient,
      aggregate: 'count',
      permission: 'reports',
      dateField: false,
    })
    const charts = createChartsHandler({
      metrics: [custom],
      permissions: permissions(),
      policies: policiesOf({ Patient: new BranchPolicy() }),
      now: () => NOW,
      rateLimit: false,
    })
    const answer = await call(charts, '/metrics/patients.custom', {
      actor: staff(2),
      tenantId: TENANT_A,
    })
    expect(values(answer)['__total__']).toBe(1)
  })

  test('two users with one grant but different scopes never share a cached result', async () => {
    const store = new Map<string, unknown>()
    const charts = createChartsHandler({
      metrics,
      permissions: permissions(),
      policies: policiesOf({ Patient: new BranchPolicy() }),
      now: () => NOW,
      rateLimit: false,
      cache: {
        get: async (key: string) => store.get(key),
        put: async (key: string, value: unknown) => {
          store.set(key, value)
        },
      },
    })
    const totals: unknown[] = []
    for (const branch of [1, 2, 1])
      totals.push(
        values(
          await call(charts, '/metrics/patients.count', {
            actor: staff(branch),
            tenantId: TENANT_A,
          }),
        )['__total__'],
      )
    expect(totals).toEqual([2, 1, 2])
  })
})

function memoryLogger(lines: string[]): Logger {
  const logger: Logger = {
    child: () => logger,
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: (message: string, _fields?: LogFields) => {
      lines.push(message)
    },
    error: (message: string, _fields?: LogFields) => {
      lines.push(message)
    },
    fatal: () => undefined,
    isLevelEnabled: () => true,
    flush: async () => undefined,
  }
  return logger
}
