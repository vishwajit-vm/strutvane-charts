# strutvane-charts

[![npm](https://img.shields.io/npm/v/@strutvane/charts)](https://www.npmjs.com/package/@strutvane/charts)

**npm:** [`@strutvane/charts`](https://www.npmjs.com/package/@strutvane/charts) · **Changelog:** [CHANGELOG.md](CHANGELOG.md) · **Docs:** [strutvane-docs.vercel.app](https://strutvane-docs.vercel.app/)

> **Status: `0.1.x`, server side only.** Metrics, the aggregate endpoint, the provider and the installer are released and tested; the React widgets are not built yet, so your UI calls the endpoint itself for now.

**Charts**: KPI and chart widgets for your dashboards, computed on the server from named metrics.

| | |
|---|---|
| Package | `@strutvane/charts` (`0.1.x`) |
| Needs | `@strutvane/framework` 0.5, 0.6, 0.7 or 0.8 (peer: `^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0`, for its SQL aggregates); `react` `^19.2.0` is an optional peer for the widgets to come |
| Part of | [Strutvane](https://github.com/vishwajit-vm/strutvane), a TypeScript framework and package ecosystem for B2B apps, in the spirit of Laravel |
| Docs | https://strutvane-docs.vercel.app/ |
| License | MIT © Vishwajit Mall |

It installs itself into a Strutvane app with `node strut add charts`, which installs the package and runs its installer. If you installed the package yourself (`npm install @strutvane/charts`), `node strut install:charts` runs the same installer (framework 0.5 or later).

## How a chart is computed

A metric (`defineMetric` in `app/charts/metrics.ts`) fixes the model, the function, the fields and the possible groupings. The browser only names a metric and picks among the options the metric allows. Every read goes through the framework's query builder, so the tenant scope, soft deletes, the user's `<resource>.viewAny` row filter and the model policy's `viewScope` apply to every number.

**Grouping happens in the database.** A grouped chart is one `aggregate()` statement through the framework's query builder (framework 0.5, RFC-0014): grouped by the time bucket (UTC, weeks start on Monday) or the category, plus the split, with the row count and the sum, minimum or maximum per group. The scopes above are part of the same statement, so they apply before grouping. Sums of integer and decimal columns are exact (the database returns them as text). Ordering, the top `limit` with `__other__`, privacy folding and suppression then run in charts, exactly as before; the answers are the same as when charts grouped the rows itself (an equivalence test compares both on SQLite, PostgreSQL and MySQL).

Two cases still read the rows (only the grouping, split and aggregated columns, at most `maxRows`):

- **a string group on MySQL or MariaDB**: their default collations compare `Ada`, `ada` and `Adá` as equal, so SQL grouping would merge values that charts keeps apart;
- **`sum` or `avg` of a decimal with more than 15 digits on SQLite**: SQLite stores decimals as floating point, so the framework refuses an exact sum there. PostgreSQL and MySQL aggregate it in SQL.

A closed request cancels its statement (the request's `AbortSignal` goes to the query builder).

## Grouping

`groupBy` takes one field or a list (the first is the default; a request picks another with `?groupBy=`):

| Column | Groups | Order |
|---|---|---|
| date, timestamp | time buckets (`interval`: day, week, month) | every bucket of the range, empty ones too |
| enum, boolean | every declared value (`true`/`false`) | declaration order, then `__none__` for NULL |
| string (varchar) | the values stored in the rows, e.g. names or cities | the top `limit` by the metric's value, the rest folded into `__other__`, then `__none__` |
| foreign id | the related records' ids | the same top `limit`, `__other__`, `__none__` |

```ts
defineMetric({ name: 'posts.by_author', model: Post, aggregate: 'count', groupBy: { field: 'name' }, limit: 10 })
```

- **`limit`** (1 to 50, default 10) applies to string and foreign-id groups; a request may ask `?limit=` within that range. Ties are broken by key, so the order is stable. `meta.truncated` is `true` when anything was folded into `__other__`.
- **A string column can only be a grouping.** A split needs a known set of values (an enum or a boolean), and filters stay on numbers, dates, enums, booleans and ids.
- **Refused, with the reason:** a string column with a unique index (alone, or with the tenant column): every group would be one record, which is a list, not a chart; long text (`text`); and, as for every role, hidden, secret, id and tenant columns. Stored text that happens to spell a reserved key (`__none__`, `__other__`, `__total__`) is counted in `__other__`, never shown as that key.
- Values are grouped exactly as stored: `Ada`, `ada` and `Adá` are three groups on every database, even where the column's collation compares them as equal (MySQL's default).
- **The keys are untrusted text.** A result grouped by a string column carries `meta.openKeys: true`, and the manifest lists such groupings in `openGroupBy`. The keys are whatever was stored (`<script>`, `__proto__`…): render them as text, never as HTML, and look them up with a `Map` or `Object.hasOwn`, never as bare object properties.
- A metric grouped by a string column uses its model's own permission resource (`permission` may be omitted or set to the table name), because the stored values are shown and the field rules that allow reading them belong to that resource.
- Framework bookkeeping tables (flagged `internal`, such as sessions and tokens) are never charted, and a column the framework keeps out of API output (hidden, secret, or named like a secret) is never usable in any role.

## When a metric is wrong

A metric is checked twice:

- **Its shape, where `defineMetric` runs** (a bad name, `limit: 100`, `min` with privacy): it throws a `ChartsDefinitionError` at import, like a type error, so you see it on the first run or test.
- **Its columns, against the database schema, at boot.** Columns change with migrations, so a metric that no longer fits its model (a dropped or renamed column, a text column, a unique column as a group) **never stops the app from booting**. That metric alone is switched off: it answers like an unknown name (404 signed in, 401 signed out) and is left out of the manifest, while the app and every other metric keep working. Two metrics with the same name are both switched off.
- **The report:** `charts.metric_invalid` at error level in your logs, with the metric, the problem and the file and line it was defined at. With `APP_ENV=local` it is also printed to the terminal in a frame, with how to fix it. Fix the metric and restart.
- **A metric that can't be checked for another reason** (its table is missing after a migration) is switched off the same way and logged once as `charts.metric_failed`. It is checked again whenever the schema is registered again (watch mode), so it comes back without a restart once its table does.

## Who sees what

> **Global tables: the permission alone is not a row rule.** On a table without a tenant (team) column, a role grant such as `patients.viewAny` covers every row of every team. Which rows a chart counts is decided by the **model's own policy** (`app/policies/<model>.policy.ts`, or one registered with `PolicyRegistry`). Give every charted model a policy with `viewScope()` (for example "rows of my branch" or "my own rows"), and check each role's numbers before you go live.

- **How access is decided.** A user needs **both** the permission `<resource>.viewAny` (below) **and** the model's class policy, which then narrows it: the policy's `viewAny` must allow, its `viewScope` (or `before()`) is added to every query, and its `readableFields` narrow the fields like the provider's. The policy never widens the permission. A metric whose model has **no policy** is hidden (deny by default). A policy with `view()` but **no `viewScope()`** can't limit an aggregate, so its metrics are hidden and `charts.policy_needs_view_scope` is logged once: add `viewScope(user)`. A policy that throws, or answers a malformed `viewScope` or `readableFields`, hides its metric and logs `charts.policy_failed`, never "every row". The policies come from the app's `PolicyRegistry`; `createChartsHandler` takes them as the required `policies` option, and a custom route calling `computeMetric` must AND `chartPolicyAccess(...)`'s filter into its scope the same way.
- **Controller policies and route gates are not seen.** Charts ask the policy the registry finds for the model. A policy a resource controller sets itself (its `policy` property), or route middleware such as `can:` or `role:`, only protect that controller's routes. Keep the model's registered policy at least as strict as them.
- **Large scopes.** A `viewScope` with a very long `anyOf` (hundreds of members) can exceed the query builder's filter limits; the chart then fails closed (an error, never more rows).
- **`viewAny`** decides whether a user may see a metric at all. A metric someone may not view answers exactly like a name that doesn't exist, so metric names can't be probed: **401** for every name when signed out (sign in first), **404** `not_found` when signed in. A metric whose aggregated, split or date field the user can't read is hidden the same way.
- **Field rules**: when the app's PermissionProvider implements `filterableFields(actor, resource)` (as `@strutvane/auth` does), every field a metric uses is checked against it for each user, under the metric's own table. With a `permission` naming another resource, a field must be readable under both: that resource decides `viewAny` and the row filter, never which of the table's fields show. A metric whose aggregated field, split or date field the user may not read answers exactly like an unknown metric (404) and is left out of the manifest. Groupings and filters are narrowed to readable fields; a refused one gets the same 422 as one that doesn't exist, naming only readable fields.
- Hidden, secret, id and tenant columns are never usable in any metric.
- A metric that is switched off (invalid, or its table missing) answers exactly like an unknown name, so it reveals nothing either.

## Permissions to grant

Charts check one permission per metric: **`<resource>.viewAny`**, where the resource is the metric's `permission` option or, by default, its model's table (`users.new` on `User` checks `users.viewAny`; `invoices.revenue` on `Invoice` checks `invoices.viewAny`). `metricPermissions(metrics)` from `@strutvane/charts/server` lists them for your own metrics, computed the same way the endpoint checks them. `node strut install:charts` prints this too.

**Team roles:** inside a team, a role's `*` doesn't cover these yet ([vishwajit-vm/strutvane-auth#29](https://github.com/vishwajit-vm/strutvane-auth/issues/29)), so name each one in `config/auth.ts`:

```ts
roles: {
  owner: { scope: 'tenant', permissions: ['*', 'invoices.viewAny'] },
},
```

Grant a team role only metrics on team data (models with a `tenantId` column). On any other model, `users` included, the numbers cover every team.

## Privacy metrics (`privacy: { minGroupSize: k }`)

For anything about people (salaries, ages, performance), turn on small-group suppression. Cells computed from 1 to k-1 rows are hidden, together with a complementary cell so totals can't recover them.

Comparing two answers could otherwise isolate a few people: "the last 30 days" asked today and yesterday differ by the rows of one day at each end. So a privacy metric **answers one fixed question per period**:

- It takes **no request parameters**. `from`, `to`, `interval`, `groupBy`, `limit` and every filter get a 422.
- Its range is the **fixed window that contains today**, cut from a fixed calendar scale (days, ISO weeks or months counted from 1970). `{ last: 12, unit: 'month' }` is the calendar year, `{ last: 3, unit: 'month' }` the calendar quarter. Two windows of one metric are always identical or disjoint.
- It may have **one `groupBy` option**, and with a date grouping its `range.unit` must equal the interval, so each window holds whole buckets.
- With a string or foreign-id grouping, a value is **never named** when it has fewer than k rows or when any of its cells would be hidden (for `sum` and `avg`, rows *with a value* are what count, per split series too): it is counted in `__other__` first, because the key itself (a name, a customer) would say that someone with that value exists. Declared values (enum values, booleans, dates) are public, so their small cells stay listed and are hidden instead.
- The named groups are the first `limit` **by key**, not the largest: ranked by value, a hidden cell would be bounded by its visible neighbours.
- `__other__` of such a grouping is **always hidden** (with a complementary cell), however many rows it holds: its members are open values, so it could otherwise hold one small group plus rows someone knows.
- `min` and `max` are refused (they return one row's value), and so is `filterable`.

**Limits that remain** (the app's responsibility):

- **Data changing over time.** The current window grows as rows are added. Two answers taken before and after a single new row differ by that row. Caching (60 s by default) smooths this but doesn't prevent it. For very sensitive figures, use a window that has already ended, or report on snapshots.
- **Several metrics over the same rows.** Each metric is protected on its own. Two privacy metrics that group the same people differently (by department, by office) can be cross-tabulated. Define one privacy metric per question, and don't add a non-private metric over the same people.
- **Edits to past rows** (back-dated rows, deletions) change a closed window's answer in the same way.
- **Rows a user adds.** Anyone who can insert rows into the metric's table (a sign-up form, a comment box) can add rows with known values next to a small group. Charts never shows `__other__` on a privacy metric for this reason, but a named group or a declared value (an enum, a date) that someone pads to k rows still shows, and its value minus the known rows is what the others contribute. Only aggregate tables users can't write to, or that you moderate, when the values matter.
- Suppression hides cells; it is not differential privacy. Choose k with that in mind (5 or more for people data).

## Load limits

Grouped metrics are aggregated in the database; what comes back is bounded, and so is how often it runs:

| Setting (`config/charts.ts`) | Default | What it does |
|---|---|---|
| `maxGroups` | 10,000 | Most groups (group × split cells, counted before the top `limit`) one grouped metric may have; above it the chart answers 422 and asks for a shorter period. Never truncated silently. 1 to 1,000,000. |
| `maxRows` | 20,000 | Most rows a metric computed from rows may read (the two cases above); above it, the same 422. |
| `rateLimit` | 60 | Chart and manifest requests per user (and tenant) per minute. Beyond it: 429 with `Retry-After`. `false` turns it off. |
| `maxConcurrent` | 4 | Computations running at once in one process; more get 429 with `Retry-After: 1`. |
| `cacheTtl` | 60 | Seconds a result is cached per tenant, user, field rules and request, when the app has a cache store. 0 turns it off. |

When rows are read, only the columns a computation needs (the grouping, the split and the aggregated field) are taken from each row; no other column's value enters the computation (the database still sends whole rows there). The limits are per process: with several processes, put the framework's rate-limiter middleware in front for a shared quota.

## Local development without a PermissionProvider

With `APP_ENV=local` and no PermissionProvider bound, charts are open **only to requests from the same computer**: addressed to `localhost`, `127.0.0.1` or `[::1]`, from a loopback client address (the socket peer, never a forwarded header), and carrying no proxy header (`Forwarded`, `X-Forwarded-For`, `X-Real-IP`: a reverse proxy on the same machine would otherwise make every request look local). A proxy that adds none of these headers can't be told apart: never run this mode behind a reverse proxy, and never leave `APP_ENV=local` on a server. Every other request, and every request outside `APP_ENV=local`, gets 401 (signed out) or 404 (signed in). Install `@strutvane/auth` or bind a PermissionProvider for real access rules. In this mode no one is signed in, so model policies are not asked; they apply as soon as a PermissionProvider is bound.

## Author

Strutvane is created and maintained by **Vishwajit Mall** — [@vishwajitvm](https://github.com/vishwajitvm) · vishwajitmall50@gmail.com

Trademarks: see [TRADEMARKS.md](TRADEMARKS.md).
