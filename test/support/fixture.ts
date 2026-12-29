/**
 * The test app: two tenant-scoped tables on real engines (node:sqlite and PGlite, in process),
 * reached only through the framework's ORM, exactly as an app would.
 *
 * - `invoices`: every column kind charts care about, plus columns charts must never touch
 *   (`api_token`, secret by name; `internal_note`, hidden by the model; `tenant_id`; `id`;
 *   `deleted_at`).
 * - `employees`: people data for the privacy (small-group suppression) tests.
 * - `posts`: the project lead's 0.1.1 report (a `name` string, a `content` text and a unique
 *   `email`), plus a per-tenant unique `code`, for grouping by string columns.
 * - `ledger`: a `decimal(18, 2)` amount, more digits than SQLite (floating point storage) can sum
 *   exactly, so the framework refuses `sum`/`avg` there and charts uses its row path.
 */
import { PGlite } from '@electric-sql/pglite'
import type {
  Actor,
  Decision,
  PermissionProvider,
  QueryFilter,
} from '@strutvane/framework/contracts'
import {
  Connection,
  configureOrm,
  Model,
  type ModelClass,
  pgliteDriver,
  registerSchema,
  runWithoutTenant,
  runWithTenant,
  type SchemaSnapshot,
  sql,
  sqliteDriver,
  useConnection,
} from '@strutvane/framework/database'
import './tables.ts'

export const TENANT_A = '0193a0b2-0000-7000-8000-00000000000a'
export const TENANT_B = '0193a0b2-0000-7000-8000-00000000000b'

/**
 * The framework's sensitive column names and `x_<suffix>` for each sensitive suffix
 * (`isSensitiveColumn` in @strutvane/framework 0.5.0, read 2026-12-15), plus names only charts'
 * own layer catches. A parity test checks none of them is ever usable.
 */
export const FRAMEWORK_SENSITIVE_NAMES = [
  'password',
  'password_hash',
  'passwd',
  'passcode',
  'pin_hash',
  'token',
  'secret',
  'salt',
  'api_key',
  'apikey',
  'private_key',
  'secret_key',
  'access_key',
  'signing_key',
  'encryption_key',
  'recovery_codes',
  'otp',
  'remember_token',
  'two_factor_secret',
  'two_factor_recovery_codes',
] as const
export const FRAMEWORK_SENSITIVE_SUFFIXES = [
  'password',
  'password_hash',
  'passwd',
  'token',
  'secret',
  'api_key',
  'apikey',
  'private_key',
  'secret_key',
  'access_key',
  'signing_key',
  'encryption_key',
  'recovery_codes',
] as const
export const CHARTS_ONLY_SECRETS = [
  'aws_access_key',
  'webhook_signing_key',
  'door_passcode',
  'token_digest',
  'digest',
] as const
const VAULT_SECRETS: readonly string[] = [
  ...FRAMEWORK_SENSITIVE_NAMES,
  ...FRAMEWORK_SENSITIVE_SUFFIXES.map((suffix) => `x_${suffix}`),
  ...CHARTS_ONLY_SECRETS,
]

const timestamps = [
  { name: 'created_at', kind: 'timestamp', nullable: true },
  { name: 'updated_at', kind: 'timestamp', nullable: true },
] as const
const tenant = { name: 'tenant_id', kind: 'uuid', nullable: false, tenant: true } as const

/** The schema the migrations would leave behind. */
export const snapshot: SchemaSnapshot = {
  version: 1,
  tables: {
    invoices: {
      name: 'invoices',
      columns: [
        { name: 'id', kind: 'id', nullable: false },
        tenant,
        { name: 'customer_id', kind: 'foreignId', nullable: true },
        { name: 'owner_id', kind: 'integer', nullable: false },
        {
          name: 'status',
          kind: 'enum',
          nullable: false,
          values: ['draft', 'sent', 'paid', 'void'],
        },
        { name: 'paid', kind: 'boolean', nullable: false },
        { name: 'total', kind: 'decimal', nullable: true, precision: 12, scale: 2 },
        { name: 'discount', kind: 'double', nullable: true },
        { name: 'quantity', kind: 'integer', nullable: false },
        { name: 'issued_on', kind: 'date', nullable: true },
        { name: 'sent_at', kind: 'timestamp', nullable: true },
        { name: 'api_token', kind: 'string', nullable: true, length: 80 },
        { name: 'internal_note', kind: 'text', nullable: true },
        { name: 'notes', kind: 'text', nullable: true },
        ...timestamps,
        { name: 'deleted_at', kind: 'timestamp', nullable: true },
      ],
      indexes: [],
    },
    employees: {
      name: 'employees',
      columns: [
        { name: 'id', kind: 'id', nullable: false },
        tenant,
        {
          name: 'department',
          kind: 'enum',
          nullable: false,
          values: ['sales', 'legal', 'eng', 'ops'],
        },
        { name: 'remote', kind: 'boolean', nullable: false },
        { name: 'salary', kind: 'decimal', nullable: false, precision: 12, scale: 2 },
        { name: 'hired_on', kind: 'date', nullable: false },
        ...timestamps,
      ],
      indexes: [],
    },
    posts: {
      name: 'posts',
      columns: [
        { name: 'id', kind: 'id', nullable: false },
        tenant,
        { name: 'name', kind: 'string', nullable: true, length: 255 },
        { name: 'content', kind: 'text', nullable: true },
        { name: 'email', kind: 'string', nullable: false, length: 255 },
        { name: 'code', kind: 'string', nullable: false, length: 40 },
        { name: 'views', kind: 'integer', nullable: false },
        { name: 'score', kind: 'integer', nullable: true },
        { name: 'published', kind: 'boolean', nullable: false },
        ...timestamps,
      ],
      indexes: [
        { name: 'posts_email_unique', columns: ['email'], unique: true },
        { name: 'posts_tenant_id_code_unique', columns: ['tenant_id', 'code'], unique: true },
      ],
    },
    ledger: {
      name: 'ledger',
      columns: [
        { name: 'id', kind: 'id', nullable: false },
        tenant,
        { name: 'kind', kind: 'enum', nullable: false, values: ['in', 'out'] },
        { name: 'amount', kind: 'decimal', nullable: true, precision: 18, scale: 2 },
        { name: 'booked_on', kind: 'date', nullable: true },
      ],
      indexes: [],
    },
    // Only in the snapshot (never queried): every secret name the framework knows, as varchar.
    vault: {
      name: 'vault',
      columns: [
        { name: 'id', kind: 'id', nullable: false },
        tenant,
        { name: 'label', kind: 'string', nullable: true, length: 80 },
        ...VAULT_SECRETS.map((name) => ({
          name,
          kind: 'string' as const,
          nullable: true,
          length: 80,
        })),
      ],
      indexes: [],
    },
    // Only in the snapshot: framework bookkeeping, flagged internal.
    audit_trail: {
      name: 'audit_trail',
      internal: true,
      columns: [
        { name: 'id', kind: 'id', nullable: false },
        { name: 'ip_address', kind: 'string', nullable: true, length: 45 },
        { name: 'action', kind: 'string', nullable: false, length: 40 },
      ],
      indexes: [],
    },
  },
}

// No fillable list: tests seed with forceCreate (owner_id and sent_at are privilege-looking
// columns the ORM would refuse to make fillable).
const invoiceOptions = { hidden: ['internal_note'] } as const

const employeeOptions = {} as const

/** Invoices: tenant-scoped, soft-deleting, with a hidden note. */
export const Invoice: ModelClass<'invoices', typeof invoiceOptions> = Model(
  'invoices',
  invoiceOptions,
)

/** Employees: tenant-scoped people data. */
export const Employee: ModelClass<'employees', typeof employeeOptions> = Model(
  'employees',
  employeeOptions,
)

const postOptions = {} as const
const vaultOptions = {} as const
const auditOptions = {} as const

/** Snapshot-only: every framework secret name as a varchar column, plus `label`. */
export const Vault: ModelClass<'vault', typeof vaultOptions> = Model('vault', vaultOptions)

/** Snapshot-only: an internal (framework bookkeeping) table. */
export const AuditTrail: ModelClass<'audit_trail', typeof auditOptions> = Model(
  'audit_trail',
  auditOptions,
)

const ledgerOptions = {} as const

/** Ledger entries: a decimal(18, 2) amount (the row path on SQLite). */
export const Ledger: ModelClass<'ledger', typeof ledgerOptions> = Model('ledger', ledgerOptions)

/** Posts: the lead's table (a `name` string, a `content` text, a unique `email`). */
export const Post: ModelClass<'posts', typeof postOptions> = Model('posts', postOptions)

/** The in-process engines every data test runs on. */
export const ENGINES = ['sqlite', 'pglite'] as const
export type EngineName = (typeof ENGINES)[number]

/**
 * Open a fresh database on `engine`, create the tables, and point the ORM at it.
 *
 * @example
 * const connection = await openEngine('sqlite')
 */
export async function openEngine(engine: EngineName): Promise<Connection> {
  registerSchema(snapshot)
  configureOrm({ tenancy: { column: 'tenant_id' }, onUnsafeTenancy: () => undefined })
  const connection =
    engine === 'sqlite'
      ? new Connection(sqliteDriver(':memory:'))
      : new Connection(pgliteDriver(await PGlite.create()))
  // The tables are tenant-scoped, and the framework refuses hand-written SQL on them outside a
  // tenant unless the caller says why (runWithoutTenant), exactly like a migration does.
  await runWithoutTenant('test fixture: create the tables', async () => {
    if (engine === 'sqlite') {
      await connection.run(sql`CREATE TABLE "invoices" (
      "id" INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
      "tenant_id" CHAR(36) NOT NULL,
      "customer_id" INTEGER NULL,
      "owner_id" INTEGER NOT NULL DEFAULT 0,
      "status" VARCHAR(20) NOT NULL DEFAULT 'draft',
      "paid" INTEGER NOT NULL DEFAULT 0,
      "total" NUMERIC NULL,
      "discount" REAL NULL,
      "quantity" INTEGER NOT NULL DEFAULT 0,
      "issued_on" DATE NULL,
      "sent_at" TEXT NULL,
      "api_token" VARCHAR(80) NULL,
      "internal_note" TEXT NULL,
      "notes" TEXT NULL,
      "created_at" TEXT NULL,
      "updated_at" TEXT NULL,
      "deleted_at" TEXT NULL
    )`)
      await connection.run(sql`CREATE TABLE "employees" (
      "id" INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
      "tenant_id" CHAR(36) NOT NULL,
      "department" VARCHAR(20) NOT NULL,
      "remote" INTEGER NOT NULL DEFAULT 0,
      "salary" NUMERIC NOT NULL,
      "hired_on" DATE NOT NULL,
      "created_at" TEXT NULL,
      "updated_at" TEXT NULL
    )`)
      await connection.run(sql`CREATE TABLE "ledger" (
      "id" INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
      "tenant_id" CHAR(36) NOT NULL,
      "kind" VARCHAR(10) NOT NULL,
      "amount" NUMERIC NULL,
      "booked_on" DATE NULL
    )`)
    } else {
      await connection.run(sql`CREATE TABLE "invoices" (
      "id" BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      "tenant_id" UUID NOT NULL,
      "customer_id" BIGINT NULL,
      "owner_id" INTEGER NOT NULL DEFAULT 0,
      "status" VARCHAR(20) NOT NULL DEFAULT 'draft',
      "paid" BOOLEAN NOT NULL DEFAULT FALSE,
      "total" DECIMAL(12, 2) NULL,
      "discount" DOUBLE PRECISION NULL,
      "quantity" INTEGER NOT NULL DEFAULT 0,
      "issued_on" DATE NULL,
      "sent_at" TIMESTAMP(3) WITH TIME ZONE NULL,
      "api_token" VARCHAR(80) NULL,
      "internal_note" TEXT NULL,
      "notes" TEXT NULL,
      "created_at" TIMESTAMP(3) WITH TIME ZONE NULL,
      "updated_at" TIMESTAMP(3) WITH TIME ZONE NULL,
      "deleted_at" TIMESTAMP(3) WITH TIME ZONE NULL
    )`)
      await connection.run(sql`CREATE TABLE "employees" (
      "id" BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      "tenant_id" UUID NOT NULL,
      "department" VARCHAR(20) NOT NULL,
      "remote" BOOLEAN NOT NULL DEFAULT FALSE,
      "salary" DECIMAL(12, 2) NOT NULL,
      "hired_on" DATE NOT NULL,
      "created_at" TIMESTAMP(3) WITH TIME ZONE NULL,
      "updated_at" TIMESTAMP(3) WITH TIME ZONE NULL
    )`)
      await connection.run(sql`CREATE TABLE "ledger" (
      "id" BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      "tenant_id" UUID NOT NULL,
      "kind" VARCHAR(10) NOT NULL,
      "amount" DECIMAL(18, 2) NULL,
      "booked_on" DATE NULL
    )`)
    }
    await createPosts(connection, engine === 'sqlite' ? 'sqlite' : 'postgres')
  })
  // biome-ignore lint/correctness/useHookAtTopLevel: the ORM's connection setter, not a React hook
  useConnection(connection)
  return connection
}

/**
 * Delete every row (inside a declared no-tenant scope, so the statement guard allows it).
 *
 * @example
 * await clearTables(connection)
 */
export async function clearTables(connection: Connection): Promise<void> {
  await runWithoutTenant('test fixture: empty the tables', async () => {
    await connection.run(sql`DELETE FROM "invoices"`)
    await connection.run(sql`DELETE FROM "employees"`)
    await connection.run(sql`DELETE FROM "posts"`)
    await connection.run(sql`DELETE FROM "ledger"`)
  })
}

/**
 * Point the ORM at a server `connection` (MySQL or PostgreSQL) and create only the `posts` table
 * there: what the integration suite needs to check string grouping on real servers.
 *
 * @example
 * await openPostsOn(new Connection(await connectMysqlFamily({ uri })), 'mysql')
 */
export async function openPostsOn(connection: Connection, dialect: PostsDialect): Promise<void> {
  registerSchema(snapshot)
  configureOrm({ tenancy: { column: 'tenant_id' }, onUnsafeTenancy: () => undefined })
  await runWithoutTenant('test fixture: create the posts table', () =>
    createPosts(connection, dialect),
  )
  // biome-ignore lint/correctness/useHookAtTopLevel: the ORM's connection setter, not a React hook
  useConnection(connection)
}

/** The SQL dialects the `posts` table is created on (in process and on real servers). */
export type PostsDialect = 'sqlite' | 'postgres' | 'mysql'

/**
 * Create the `posts` table on `dialect`, as its migration would (call inside a declared
 * no-tenant scope: the statement guard refuses DDL on a tenant table otherwise).
 *
 * @example
 * await runWithoutTenant('fixture', () => createPosts(connection, 'mysql'))
 */
export async function createPosts(connection: Connection, dialect: PostsDialect): Promise<void> {
  if (dialect === 'sqlite') {
    await connection.run(sql`CREATE TABLE "posts" (
      "id" INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
      "tenant_id" CHAR(36) NOT NULL,
      "name" VARCHAR(255) NULL,
      "content" TEXT NULL,
      "email" VARCHAR(255) NOT NULL,
      "code" VARCHAR(40) NOT NULL,
      "views" INTEGER NOT NULL DEFAULT 0,
      "score" INTEGER NULL,
      "published" INTEGER NOT NULL DEFAULT 0,
      "created_at" TEXT NULL,
      "updated_at" TEXT NULL
    )`)
    await connection.run(sql`CREATE UNIQUE INDEX "posts_email_unique" ON "posts" ("email")`)
    await connection.run(
      sql`CREATE UNIQUE INDEX "posts_tenant_id_code_unique" ON "posts" ("tenant_id", "code")`,
    )
  } else if (dialect === 'postgres') {
    await connection.run(sql`CREATE TABLE "posts" (
      "id" BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      "tenant_id" UUID NOT NULL,
      "name" VARCHAR(255) NULL,
      "content" TEXT NULL,
      "email" VARCHAR(255) NOT NULL,
      "code" VARCHAR(40) NOT NULL,
      "views" INTEGER NOT NULL DEFAULT 0,
      "score" INTEGER NULL,
      "published" BOOLEAN NOT NULL DEFAULT FALSE,
      "created_at" TIMESTAMP(3) WITH TIME ZONE NULL,
      "updated_at" TIMESTAMP(3) WITH TIME ZONE NULL,
      CONSTRAINT "posts_email_unique" UNIQUE ("email"),
      CONSTRAINT "posts_tenant_id_code_unique" UNIQUE ("tenant_id", "code")
    )`)
  } else {
    await connection.run(sql`CREATE TABLE \`posts\` (
      \`id\` BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      \`tenant_id\` CHAR(36) NOT NULL,
      \`name\` VARCHAR(255) NULL,
      \`content\` TEXT NULL,
      \`email\` VARCHAR(255) NOT NULL,
      \`code\` VARCHAR(40) NOT NULL,
      \`views\` INT NOT NULL DEFAULT 0,
      \`score\` INT NULL,
      \`published\` TINYINT(1) NOT NULL DEFAULT 0,
      \`created_at\` DATETIME(3) NULL,
      \`updated_at\` DATETIME(3) NULL,
      UNIQUE KEY \`posts_email_unique\` (\`email\`),
      UNIQUE KEY \`posts_tenant_id_code_unique\` (\`tenant_id\`, \`code\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`)
  }
}

/** Fields a post row may be seeded with (`email` and `code` default to unique values). */
export interface PostSeed {
  readonly name?: string | null
  readonly content?: string | null
  readonly email?: string
  readonly code?: string
  readonly views?: number
  readonly score?: number | null
  readonly published?: boolean
}

let postSerial = 0

/**
 * Create posts as `tenantId`.
 *
 * @example
 * await seedPosts(TENANT_A, [{ name: 'Ada', views: 3 }])
 */
export async function seedPosts(tenantId: string, rows: readonly PostSeed[]): Promise<void> {
  await runWithTenant(tenantId, async () => {
    for (const row of rows) {
      postSerial += 1
      await Post.forceCreate({
        email: `author-${postSerial}@example.test`,
        code: `p-${postSerial}`,
        views: 0,
        published: false,
        ...row,
      })
    }
  })
}

/** Fields an invoice row may be seeded with. */
export interface InvoiceSeed {
  readonly customer_id?: number | null
  readonly owner_id?: number
  readonly status?: 'draft' | 'sent' | 'paid' | 'void'
  readonly paid?: boolean
  readonly total?: string | null
  readonly discount?: number | null
  readonly quantity?: number
  readonly issued_on?: string | null
  readonly sent_at?: Date | null
  readonly api_token?: string | null
  readonly internal_note?: string | null
}

/**
 * Create invoices as `tenantId`.
 *
 * @example
 * await seedInvoices(TENANT_A, [{ status: 'paid', total: '10.00' }])
 */
export async function seedInvoices(
  tenantId: string,
  rows: readonly InvoiceSeed[],
): Promise<unknown[]> {
  return runWithTenant(tenantId, async () => {
    const created: unknown[] = []
    for (const row of rows)
      created.push(await Invoice.forceCreate({ owner_id: 1, quantity: 1, ...row }))
    return created
  })
}

/**
 * Create employees as `tenantId`.
 *
 * @example
 * await seedEmployees(TENANT_A, [['legal', '90000.00']])
 */
export async function seedEmployees(
  tenantId: string,
  rows: readonly (readonly [
    department: 'sales' | 'legal' | 'eng' | 'ops',
    salary: string,
    remote?: boolean,
  ])[],
): Promise<void> {
  await runWithTenant(tenantId, async () => {
    for (const [department, salary, remote] of rows)
      await Employee.forceCreate({
        department,
        salary,
        remote: remote ?? false,
        hired_on: '2026-01-15',
      })
  })
}

/**
 * A PermissionProvider for tests: allow or deny `viewAny`, with an optional row filter.
 *
 * @example
 * permissions({ allow: true, filter: { field: 'owner_id', op: 'eq', value: { $actor: 'attrs.ownerId' } } })
 */
export function permissions(
  options: {
    readonly allow?: boolean
    readonly filter?: QueryFilter
    /** The fields `filterableFields` returns; omit for a provider without field rules. */
    readonly readable?: readonly string[]
  } = {},
): PermissionProvider & { readonly calls: string[] } {
  const calls: string[] = []
  const allow = options.allow ?? true
  const readable = options.readable
  return {
    calls,
    ...(readable === undefined
      ? {}
      : {
          async filterableFields(): Promise<ReadonlySet<string>> {
            calls.push('fields')
            return new Set(readable)
          },
        }),
    async can(_actor: Actor | null, action: string): Promise<Decision> {
      calls.push(`can:${action}`)
      return { allowed: allow, reason: allow ? 'allow:test' : 'default-deny' }
    },
    async filterFor(_actor: Actor | null, action: string): Promise<QueryFilter> {
      calls.push(`filter:${action}`)
      if (!allow) return { op: 'false' }
      return options.filter ?? { op: 'true' }
    },
  }
}

/** A signed-in user. */
export const USER: Actor = { id: '7', type: 'user', roles: ['member'], attrs: { ownerId: 7 } }
