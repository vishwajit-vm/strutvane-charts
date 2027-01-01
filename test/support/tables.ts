// The generated `.strutvane/types/models.d.ts` of the test app: it tells the framework's typed
// `Model('invoices')` which columns exist (declaration merging into TableRegistry).

/** A row of `invoices`. */
export interface InvoiceRow {
  id: number
  tenant_id: string
  customer_id: number | null
  owner_id: number
  status: 'draft' | 'sent' | 'paid' | 'void'
  paid: boolean
  total: string | null
  discount: number | null
  quantity: number
  issued_on: string | null
  sent_at: Date | null
  api_token: string | null
  internal_note: string | null
  notes: string | null
  created_at: Date | null
  updated_at: Date | null
  deleted_at: Date | null
}

/** What creating an invoice takes. */
export interface NewInvoice {
  customer_id?: number | null
  owner_id?: number
  status?: 'draft' | 'sent' | 'paid' | 'void'
  paid?: boolean
  total?: string | null
  discount?: number | null
  quantity?: number
  issued_on?: string | null
  sent_at?: Date | null
  api_token?: string | null
  internal_note?: string | null
  notes?: string | null
}

/** A row of `employees`. */
export interface EmployeeRow {
  id: number
  tenant_id: string
  department: 'sales' | 'legal' | 'eng' | 'ops'
  remote: boolean
  salary: string
  hired_on: string
  created_at: Date | null
  updated_at: Date | null
}

/** What creating an employee takes. */
export interface NewEmployee {
  department: 'sales' | 'legal' | 'eng' | 'ops'
  remote?: boolean
  salary: string
  hired_on: string
}

/** A row of `posts`. */
export interface PostRow {
  id: number
  tenant_id: string
  name: string | null
  content: string | null
  email: string
  code: string
  views: number
  score: number | null
  published: boolean
  created_at: Date | null
  updated_at: Date | null
}

/** What creating a post takes. */
export interface NewPost {
  name?: string | null
  content?: string | null
  email: string
  code: string
  views?: number
  score?: number | null
  published?: boolean
}

/** A row of `ledger`: a decimal wider than SQLite can sum exactly (the row path). */
export interface LedgerRow {
  id: number
  tenant_id: string
  kind: 'in' | 'out'
  amount: string | null
  booked_on: string | null
}

/** What creating a ledger entry takes. */
export interface NewLedger {
  kind: 'in' | 'out'
  amount?: string | null
  booked_on?: string | null
}

declare module '@strutvane/framework/database' {
  interface TableRegistry {
    invoices: { row: InvoiceRow; insert: NewInvoice; update: Partial<NewInvoice>; json: object }
    employees: {
      row: EmployeeRow
      insert: NewEmployee
      update: Partial<NewEmployee>
      json: object
    }
    posts: { row: PostRow; insert: NewPost; update: Partial<NewPost>; json: object }
    ledger: { row: LedgerRow; insert: NewLedger; update: Partial<NewLedger>; json: object }
    vault: {
      row: { id: number; label: string | null }
      insert: object
      update: object
      json: object
    }
    // A global table (no tenant column), registered by test/server/policy.test.ts only.
    patients: {
      row: { id: number; branch_id: number; user_id: number | null }
      insert: { branch_id: number; user_id?: number | null }
      update: object
      json: object
    }
    // The skeleton's users table, for the installer's example metric (test/grants.test.ts).
    users: {
      row: { id: number; created_at: string | null }
      insert: object
      update: object
      json: object
    }
    audit_trail: {
      row: { id: number; ip_address: string | null; action: string }
      insert: object
      update: object
      json: object
    }
  }
}
