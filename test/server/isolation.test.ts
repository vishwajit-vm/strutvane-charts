/**
 * One bad metric never breaks the others, at the handler level (the provider's boot check is in
 * `test/provider.test.ts`). A handler can meet an invalid metric lazily: built without the
 * provider, or before the schema was registered.
 *
 * - An invalid metric (a {@link ChartsDefinitionError}) answers exactly like an unknown name,
 *   signed in and signed out, is left out of the manifest, and is logged once, not per request.
 * - A metric that can't be checked for another reason (its table is not in the schema) is switched
 *   off the same way, so its name can't be told from a typo; every other metric, and the
 *   manifest, still work.
 */
import type { Logger } from '@strutvane/framework/contracts'
import { type Connection, Model } from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { createChartsHandler } from '../../src/server/handler.ts'
import { defineMetric } from '../../src/server/metric.ts'
import type { ChartsManifest } from '../../src/shared/contract.ts'
import { Invoice, openEngine, permissions, TENANT_A, USER } from '../support/fixture.ts'
import { call, NOW } from '../support/http.ts'
import { OPEN_POLICIES } from '../support/policies.ts'

const count = defineMetric({
  name: 'invoices.count',
  model: Invoice,
  aggregate: 'count',
  dateField: false,
})
const invalid = defineMetric({
  name: 'invoices.bad',
  model: Invoice,
  aggregate: 'count',
  groupBy: 'internal_note',
})
// A model whose table the registered schema doesn't know: checking it fails, but not as a
// definition mistake (the schema may simply not be registered yet).
const Ghost = Model('ghosts' as 'invoices')
const unknownTable = defineMetric({ name: 'ghosts.count', model: Ghost, aggregate: 'count' })

function recordingLogger(): Logger & { readonly lines: string[] } {
  const lines: string[] = []
  const logger: Logger & { readonly lines: string[] } = {
    lines,
    child: () => logger,
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: (message: string, fields?: Record<string, unknown>) => {
      lines.push(`${message} ${JSON.stringify(fields ?? {})}`)
    },
    fatal: () => undefined,
    isLevelEnabled: () => true,
    flush: async () => undefined,
  }
  return logger
}

describe('an invalid metric in the handler', () => {
  let connection: Connection
  beforeAll(async () => {
    connection = await openEngine('sqlite')
  })
  afterAll(async () => {
    await connection.close()
  })

  test('answers like an unknown name, is left out of the manifest, and is logged once', async () => {
    const logger = recordingLogger()
    const handler = createChartsHandler({
      policies: OPEN_POLICIES,
      metrics: [invalid, count],
      permissions: permissions(),
      logger,
      now: () => NOW,
      rateLimit: false,
    })
    for (const actor of [USER, null]) {
      const ctx = { actor, tenantId: TENANT_A }
      const off = await call(handler, '/metrics/invoices.bad', ctx)
      const unknown = await call(handler, '/metrics/invoices.unknown', ctx)
      expect(off.status).toBe(actor === null ? 401 : 404)
      expect(off.body).toEqual(unknown.body)
    }
    const ctx = { actor: USER, tenantId: TENANT_A }
    expect((await call(handler, '/metrics/invoices.count', ctx)).status).toBe(200)
    const manifest = (await call(handler, '/manifest', ctx)).body as unknown as ChartsManifest
    expect(manifest.metrics.map((metric) => metric.name)).toEqual(['invoices.count'])
    const reports = logger.lines.filter((line) => line.startsWith('charts.metric_invalid'))
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain('invoices.bad')
    expect(reports[0]).toContain('isolation.test.ts')
    // The log names the problem; the client never sees it.
    expect(reports[0]).toContain('internal_note')
  })

  test('a metric that cannot be checked is hidden, and the manifest still answers', async () => {
    const logger = recordingLogger()
    const handler = createChartsHandler({
      policies: OPEN_POLICIES,
      metrics: [unknownTable, count],
      permissions: permissions(),
      logger,
      now: () => NOW,
      rateLimit: false,
    })
    const ctx = { actor: USER, tenantId: TENANT_A }
    const failed = await call(handler, '/metrics/ghosts.count', ctx)
    expect(failed.status).toBe(404)
    expect(failed.body).toEqual((await call(handler, '/metrics/ghosts.other', ctx)).body)
    const manifest = await call(handler, '/manifest', ctx)
    expect(manifest.status).toBe(200)
    expect(
      (manifest.body as unknown as ChartsManifest).metrics.map((metric) => metric.name),
    ).toEqual(['invoices.count'])
    expect(logger.lines.some((line) => line.startsWith('charts.metric_failed'))).toBe(true)
  })
})
