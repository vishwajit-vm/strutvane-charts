# strutvane-charts

[![npm](https://img.shields.io/npm/v/@strutvane/charts)](https://www.npmjs.com/package/@strutvane/charts)

> **Status: `0.1.0`, server side only.** Metrics, the aggregate endpoint, the provider and the installer are released and tested; the React widgets are not built yet, so your UI calls the endpoint itself for now.

**Charts**: KPI and chart widgets for your dashboards, computed on the server from named metrics.

| | |
|---|---|
| Package | `@strutvane/charts` (`0.1.0`) |
| Needs | `@strutvane/framework` 0.4 or 0.5 (peer); `react` `^19.2.0` is an optional peer for the widgets to come |
| Part of | [Strutvane](https://github.com/vishwajit-vm/strutvane), a TypeScript framework and package ecosystem for B2B apps, in the spirit of Laravel |
| Docs | https://strutvane-docs.vercel.app/ |
| License | MIT |

It installs itself into a Strutvane app with `node strut add charts`, which installs the package and runs its installer. If you installed the package yourself (`npm install @strutvane/charts`), `node strut install:charts` runs the same installer (framework 0.5 or later).

## How a chart is computed

A metric (`defineMetric` in `app/charts/metrics.ts`) fixes the model, the function, the fields and the possible groupings. The browser only names a metric and picks among the options the metric allows. Every read goes through the framework's query builder, so the tenant scope, soft deletes and the user's `<resource>.viewAny` row filter apply to every number.

## Who sees what

- **`viewAny`** decides whether a user may see a metric at all. A metric someone may not view answers exactly like a name that doesn't exist, so metric names can't be probed: **401** for every name when signed out (sign in first), **404** `not_found` when signed in. A metric whose aggregated, split or date field the user can't read is hidden the same way.
- **Field rules**: when the app's PermissionProvider implements `filterableFields(actor, resource)` (as `@strutvane/auth` does), every field a metric uses is checked against it for each user. A metric whose aggregated field, split or date field the user may not read answers exactly like an unknown metric (404) and is left out of the manifest. Groupings and filters are narrowed to readable fields; a refused one gets the same 422 as one that doesn't exist, naming only readable fields.
- Hidden, secret, id and tenant columns are never usable in any metric.

## Privacy metrics (`privacy: { minGroupSize: k }`)

For anything about people (salaries, ages, performance), turn on small-group suppression. Cells computed from 1 to k-1 rows are hidden, together with a complementary cell so totals can't recover them.

Comparing two answers could otherwise isolate a few people: "the last 30 days" asked today and yesterday differ by the rows of one day at each end. So a privacy metric **answers one fixed question per period**:

- It takes **no request parameters**. `from`, `to`, `interval`, `groupBy`, `limit` and every filter get a 422.
- Its range is the **fixed window that contains today**, cut from a fixed calendar scale (days, ISO weeks or months counted from 1970). `{ last: 12, unit: 'month' }` is the calendar year, `{ last: 3, unit: 'month' }` the calendar quarter. Two windows of one metric are always identical or disjoint.
- It may have **one `groupBy` option**, and with a date grouping its `range.unit` must equal the interval, so each window holds whole buckets.
- `min` and `max` are refused (they return one row's value), and so is `filterable`.

**Limits that remain** (the app's responsibility):

- **Data changing over time.** The current window grows as rows are added. Two answers taken before and after a single new row differ by that row. Caching (60 s by default) smooths this but doesn't prevent it. For very sensitive figures, use a window that has already ended, or report on snapshots.
- **Several metrics over the same rows.** Each metric is protected on its own. Two privacy metrics that group the same people differently (by department, by office) can be cross-tabulated. Define one privacy metric per question, and don't add a non-private metric over the same people.
- **Edits to past rows** (back-dated rows, deletions) change a closed window's answer in the same way.
- Suppression hides cells; it is not differential privacy. Choose k with that in mind (5 or more for people data).

## Load limits

The 0.2 query builder has no `GROUP BY` and no column list, so grouped metrics read rows and bucket them in JavaScript. To keep that bounded:

| Setting (`config/charts.ts`) | Default | What it does |
|---|---|---|
| `maxRows` | 20,000 | Most rows one grouped metric may read; above it the chart answers 422 and asks for a shorter period. Never truncated silently. |
| `rateLimit` | 60 | Chart requests per user (and tenant) per minute. Beyond it: 429 with `Retry-After`. `false` turns it off. |
| `maxConcurrent` | 4 | Computations running at once in one process; more get 429 with `Retry-After: 1`. |
| `cacheTtl` | 60 | Seconds a result is cached per tenant, user, field rules and request, when the app has a cache store. 0 turns it off. |

Only the columns a computation needs (the grouping, the split and the aggregated field) are read from each row; no other column's value enters the computation. The database still sends whole rows until the framework's query builder can select columns. The limits are per process: with several processes, put the framework's rate-limiter middleware in front for a shared quota.

## Local development without a PermissionProvider

With `APP_ENV=local` and no PermissionProvider bound, charts are open **only to requests from the same computer**: addressed to `localhost`, `127.0.0.1` or `[::1]`, from a loopback client address (the socket peer, never a forwarded header). Every other request, and every request outside `APP_ENV=local`, gets 401 (signed out) or 404 (signed in). Install `@strutvane/auth` or bind a PermissionProvider for real access rules.
