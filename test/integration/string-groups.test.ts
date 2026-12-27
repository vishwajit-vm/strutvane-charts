/**
 * Grouping by a string column on real MySQL 8.4 and PostgreSQL 18 servers: the same numbers as
 * node:sqlite and PGlite (`test/server/strings.test.ts`), through the framework's query builder.
 *
 * Why real servers: the grouping happens in JavaScript over the values each driver returns, so
 * what matters is that every driver hands back the stored text unchanged. MySQL's default
 * collation (`utf8mb4_0900_ai_ci`) treats `Ada`, `ada` and `Adá` as equal in SQL comparisons;
 * charts must still keep them apart, exactly as on the other engines, and never merge two
 * tenants' rows.
 *
 * Each server is a throwaway container with a unique name, bound to 127.0.0.1 on a random port
 * and removed afterwards (also on failure). No Docker files are written (ADR-0006). Without
 * Docker the suite is skipped, unless `STRUTVANE_TEST_DOCKER=require` (CI), where it fails.
 * `CHARTS_IT_PREFIX` sets the container name prefix (default `sv-charts-it`).
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { Connection, connectMysqlFamily, pgDriver, sql } from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { createChartsHandler } from '../../src/server/handler.ts'
import { defineMetric } from '../../src/server/metric.ts'
import {
  openPostsOn,
  Post,
  type PostsDialect,
  permissions,
  seedPosts,
  TENANT_A,
  TENANT_B,
  USER,
} from '../support/fixture.ts'
import { call, NOW, result, values } from '../support/http.ts'

function docker(...args: string[]): string {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function dockerAvailable(): boolean {
  try {
    docker('version', '--format', '{{.Server.Version}}')
    return true
  } catch {
    return false
  }
}

const required = process.env['STRUTVANE_TEST_DOCKER'] === 'require'
const available = dockerAvailable()
if (required && !available)
  throw new Error('STRUTVANE_TEST_DOCKER=require, but Docker is not reachable. Start Docker.')

interface ServerEngine {
  readonly label: string
  readonly dialect: PostsDialect
  readonly image: string
  readonly port: string
  readonly env: (password: string) => string[]
  readonly open: (port: string, password: string) => Promise<Connection>
}

const ENGINES: readonly ServerEngine[] = [
  {
    label: 'MySQL 8.4',
    dialect: 'mysql',
    image: 'mysql:8.4',
    port: '3306',
    env: (password) => ['MYSQL_ROOT_PASSWORD', password, 'MYSQL_DATABASE', 'app'],
    open: async (port, password) =>
      new Connection(
        await connectMysqlFamily({
          uri: `mysql://root:${password}@127.0.0.1:${port}/app`,
          // MySQL 8 signs root in with caching_sha2_password, which needs the server's RSA public
          // key on a connection without TLS. Since 3.26 mysql2 refuses to fetch that key unless
          // asked (GHSA-f763-mv98-7rv9), because anyone on the network path could substitute
          // their own key and recover the password. No such path exists here: the server is a
          // container this run created, bound to 127.0.0.1 on a random port, with a random
          // password that dies with it. Test-only; the package's own code opens no connection.
          allowPublicKeyRetrieval: true,
        }),
      ),
  },
  {
    label: 'PostgreSQL 18',
    dialect: 'postgres',
    image: 'postgres:18.7-alpine',
    port: '5432',
    env: (password) => ['POSTGRES_PASSWORD', password, 'POSTGRES_DB', 'app'],
    open: async (port, password) =>
      new Connection(
        pgDriver({ connectionString: `postgres://postgres:${password}@127.0.0.1:${port}/app` }),
      ),
  },
]

/** Retry `open` until the server accepts a query (a fresh container takes a few seconds). */
async function connectWhenReady(
  open: () => Promise<Connection>,
  timeoutMs: number,
): Promise<Connection> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  while (Date.now() < deadline) {
    let connection: Connection | undefined
    try {
      connection = await open()
      await connection.run(sqlSelectOne)
      return connection
    } catch (error) {
      last = error
      await connection?.close().catch(() => undefined)
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }
  throw new Error(`the server did not become ready: ${String(last)}`)
}

const sqlSelectOne = sql`SELECT 1`

const byAuthor = defineMetric({
  name: 'posts.by_author',
  model: Post,
  aggregate: 'count',
  groupBy: { field: 'name' },
  limit: 10,
})
const top2 = defineMetric({
  name: 'posts.top2',
  model: Post,
  aggregate: 'count',
  groupBy: 'name',
  limit: 2,
  dateField: false,
})
const views = defineMetric({
  name: 'posts.views',
  model: Post,
  aggregate: { fn: 'sum', field: 'views' },
  groupBy: 'name',
  dateField: false,
})
const privateByName = defineMetric({
  name: 'posts.private',
  model: Post,
  aggregate: 'count',
  groupBy: 'name',
  dateField: false,
  privacy: { minGroupSize: 3 },
})

const privateScore = defineMetric({
  name: 'posts.private-score',
  model: Post,
  aggregate: { fn: 'avg', field: 'score' },
  groupBy: 'name',
  dateField: false,
  privacy: { minGroupSize: 3 },
})

const AUTHORS: readonly (string | null)[] = [
  'Ada',
  'Grace',
  'Ada',
  'Linus',
  'Grace',
  'Ada',
  null,
  'Ken',
  'Grace',
  'Linus',
  'Ada',
  // Equal under MySQL's accent- and case-insensitive collation; distinct values for charts.
  'ada',
  'Adá',
]

const prefix = process.env['CHARTS_IT_PREFIX'] ?? 'sv-charts-it'

describe.skipIf(!available).each(ENGINES)('string groups on $label', (engine) => {
  const name = `${prefix}-${engine.dialect}-${randomBytes(4).toString('hex')}`
  let connection: Connection | undefined
  const remove = (): void => {
    try {
      docker('rm', '-f', '-v', name)
    } catch {
      // already gone
    }
  }
  const handler = createChartsHandler({
    metrics: [byAuthor, top2, views, privateByName, privateScore],
    permissions: permissions(),
    now: () => NOW,
    rateLimit: false,
  })
  const ask = (path: string) => call(handler, path, { actor: USER, tenantId: TENANT_A })

  beforeAll(async () => {
    const password = randomBytes(12).toString('hex')
    const env = engine.env(password)
    const flags: string[] = []
    for (let i = 0; i < env.length; i += 2) flags.push('-e', `${env[i]}=${env[i + 1]}`)
    docker(
      'run',
      '--rm',
      '-d',
      '--name',
      name,
      ...flags,
      '-p',
      `127.0.0.1::${engine.port}`,
      engine.image,
    )
    try {
      const port = docker('port', name, `${engine.port}/tcp`).split('\n')[0]?.split(':').pop()
      if (port === undefined || port === '') throw new Error('could not read the mapped port')
      connection = await connectWhenReady(() => engine.open(port, password), 180_000)
      await openPostsOn(connection, engine.dialect)
      vi.useFakeTimers({ toFake: ['Date'], now: NOW })
      try {
        await seedPosts(
          TENANT_A,
          AUTHORS.map((author, index) => ({
            name: author,
            views: index + 1,
            // Every fourth score is NULL, as the driver returns it.
            score: index % 4 === 0 ? null : index,
          })),
        )
        await seedPosts(TENANT_B, [{ name: 'Ada' }, { name: 'Mallory' }, { name: 'Mallory' }])
      } finally {
        vi.useRealTimers()
      }
    } catch (error) {
      await connection?.close().catch(() => undefined)
      remove()
      throw error
    }
  }, 240_000)

  afterAll(async () => {
    await connection?.close().catch(() => undefined)
    remove()
  })

  test("the lead's metric: exact values, case and accents kept apart, one tenant only", async () => {
    const answer = await ask('/metrics/posts.by_author')
    expect(result(answer).data.map((point) => point.key)).toEqual([
      'Ada',
      'Grace',
      'Linus',
      'Adá',
      'Ken',
      'ada',
      '__none__',
    ])
    expect(values(answer)).toEqual({
      Ada: 4,
      Grace: 3,
      Linus: 2,
      Adá: 1,
      Ken: 1,
      ada: 1,
      __none__: 1,
    })
  })

  test('top N with other, sums per value, privacy folding', async () => {
    expect(values(await ask('/metrics/posts.top2'))).toEqual({
      Ada: 4,
      Grace: 3,
      __other__: 5,
      __none__: 1,
    })
    // views = position + 1: Ada 1+3+6+11, Grace 2+5+9, Linus 4+10, Ken 8, ada 12, Adá 13, none 7.
    expect(values(await ask('/metrics/posts.views'))).toEqual({
      Ada: 21,
      Grace: 16,
      Linus: 14,
      Adá: 13,
      ada: 12,
      Ken: 8,
      __none__: 7,
    })
    const hidden = result(await ask('/metrics/posts.private'))
    expect(hidden.data.map((point) => point.key)).toEqual(['Ada', 'Grace', '__other__', '__none__'])
    expect(JSON.stringify(hidden)).not.toMatch(/Linus|Ken|ada|Adá/)
    // avg: Ada has 3 scores (named); Grace has 3 rows but 2 scores, so she is never named.
    const scores = result(await ask('/metrics/posts.private-score'))
    expect(scores.data.map((point) => point.key)).toEqual(['Ada', '__other__', '__none__'])
    expect(JSON.stringify(scores)).not.toMatch(/Grace|Linus|Ken/)
    expect(scores.meta.openKeys).toBe(true)
  })
})
