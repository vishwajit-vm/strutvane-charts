# @strutvane/charts

## 0.3.1

### Patch Changes

- 387e9f5: Accepts @strutvane/framework 0.8: the peer range and `strutvane.compat` add `^0.8.0` (now `^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0`), so the package installs next to framework 0.8.0 and the 0.8 CLI loads it. The lower bound is unchanged.

## 0.3.0

### Minor Changes

- 226b22c: Charts apply the model's own class policy, on top of the `<resource>.viewAny` permission.
  
  - A metric is shown only when the permission allows it **and** the model's policy allows `viewAny`. The policy's `viewScope` (or `before()`) is added to every aggregate query, and its `readableFields` narrow the fields together with the PermissionProvider's. The policy only ever narrows the permission.
  - A model without a policy shows no chart (deny by default). A policy with `view()` but no `viewScope()` hides its metrics and logs `charts.policy_needs_view_scope` once. A policy that throws or answers a malformed `viewScope` or `readableFields` hides its metric and logs `charts.policy_failed`, never every row, and one broken policy no longer affects the rest of the manifest.
  - `createChartsHandler` takes a required `policies` option (the app's `PolicyRegistry` fits it); the provider passes the app's registry. Without a registry bound, every metric is hidden and `charts.no_policy_registry` is logged. The local no-permission mode (APP_ENV=local, loopback only) now also refuses requests that carry a proxy header (`Forwarded`, `X-Forwarded-For`, `X-Real-IP`).
  - New exports from `@strutvane/charts/server`: `chartPolicyAccess`, `ChartsPolicies`, `ChartPolicyAccess`, `PolicyRefusal`, for custom routes that call `computeMetric`.
  - Upgrade: give every charted model a policy with `viewAny` and `viewScope` (the skeleton's user policy lets nobody list users, so the example users chart stays hidden until you allow it there). The README's "Who sees what" explains how access is decided, and why a role grant alone is not a row rule on a table without a tenant column.

### Patch Changes

- 0191294: Accepts @strutvane/framework 0.7: the peer range and `strutvane.compat` become `^0.5.0 || ^0.6.0 || ^0.7.0`, so the package installs next to framework 0.7.0 and the 0.7 CLI loads it. The lower bound is unchanged.

## 0.2.1

### Patch Changes

- ee337c4: Accepts `@strutvane/framework` 0.6. The peer range and `strutvane.compat` are now `^0.5.0 || ^0.6.0`, so the package installs next to framework 0.6 and the 0.6 CLI loads it (the CLI refuses a package whose compat range does not accept its version). No code change: framework 0.5 keeps working as before.

## 0.2.0

### Minor Changes

- 2b59864: Grouped charts are now aggregated in the database through the framework's `aggregate()` (framework 0.5, RFC-0014) instead of reading up to `maxRows` rows and grouping them in JavaScript. The answers are the same (an equivalence test compares both paths on SQLite, PostgreSQL and MySQL); large tables no longer hit the row cap.
  
  - New setting `maxGroups` (default 10,000; `config/charts.ts`, `createChartsHandler`, `EngineScope`): more groups answer 422 `payload_too_large`, never a truncated chart. `maxRows` stays for the two cases that still read rows: a string group on MySQL/MariaDB (their collations would merge `Ada`, `ada` and `Adá`) and an exact `sum`/`avg` of a decimal over 15 digits on SQLite.
  - A closed request cancels its statement (the request's signal goes to `withSignal()`; `EngineScope.signal`).
  - `Accumulator.fromPartial()` builds a cell from partial aggregates.
  - The framework peer range is now `^0.5.0` (0.4 has no `aggregate()`).

## 0.1.3

### Patch Changes

- 09d3718: `node strut install:charts` now prints the permissions charts checks (`<resource>.viewAny`) and a ready-to-paste `config/auth.ts` team-role line, because a team role's `*` doesn't cover them yet (vishwajit-vm/strutvane-auth#29). New `metricPermissions(metrics)` and `metricResource(metric)` in `@strutvane/charts/server` list the names the endpoint checks. README: "Permissions to grant".

## 0.1.2

### Patch Changes

- 9abd11b: Group by string columns, and one invalid metric no longer stops the app from booting.
  
  - **String (varchar) columns can be a `groupBy`.** `defineMetric({ name: 'posts.by_author', model: Post, aggregate: 'count', groupBy: { field: 'name' }, limit: 10 })` now answers the top `limit` values by the metric's value (1 to 50, default 10, `?limit=` per request), the rest folded into `__other__`, NULL as `__none__`; `meta.groupKind` is `category`. Before, it was refused with "Usable: created_at, updated_at". A string column with a unique index (alone or with the tenant column) is refused with the reason (every group would be one record), as are long text, hidden, secret, id and tenant columns. A string can't be a split or a filter. Stored text that spells a reserved key is counted in `__other__`.
  - **Privacy:** on a metric with `privacy.minGroupSize`, a string or foreign-id value is never named when it has fewer than k rows or when any of its cells would be hidden (for sum and avg, counting rows with a value, per split series): it is counted in `__other__` first (a related id was previously listed with its value hidden). `__other__` itself is always hidden on such a metric, with a complementary cell. Named groups are listed by key, not ranked by value.
  - **Text keys are marked:** a result grouped by a string column carries `meta.openKeys: true`, and the manifest lists such groupings in `openGroupBy` (both optional, so 0.1.x clients are unaffected). A foreign-id grouping whose keys are not whole numbers or UUIDs is marked the same way. The keys are stored text: render them as text and look them up with a `Map` or `Object.hasOwn`.
  - **Column rules follow the framework:** a column the framework keeps out of API output (hidden, secret, or named like a secret) is never usable in any role, charts' own secret-name list is wider (it also covers names such as `*_access_key`, `*_signing_key`, `*_passcode` and `*_digest`), framework bookkeeping tables (`internal`) are refused, and a metric grouped by a string column must use its model's own permission resource. Field rules are always those of the metric's own table: with a `permission` naming another resource, a field must be readable under both.
  - Group keys have a total order (ids above 2^53 included), so a top-N cut-off is stable, and a metric that can't be checked is re-checked only when the schema changes.
  - **An invalid metric is switched off instead of failing the boot.** A metric whose columns don't fit its model (or two metrics with one name) answers exactly like an unknown name (404 signed in, 401 signed out), is left out of the manifest and is logged once as `charts.metric_invalid` with the file and line it was defined at; with `APP_ENV=local` it is also printed to the terminal with how to fix it. The app and every other metric keep working. A metric that can't be checked for another reason (its table missing after a migration) is switched off the same way, logged once as `charts.metric_failed`, and comes back when the schema is registered again with its table; it no longer takes the whole manifest down. Manifest requests count against `rateLimit`. Cached results from earlier versions are not reused. Mistakes in a metric's shape still throw where `defineMetric` runs.

## 0.1.1

### Patch Changes

- Metric names can no longer be probed (acceptance N-08). A metric the caller may not view now answers exactly like a name that doesn't exist: 401 for every name when signed out (previously 401 for a real name and 404 for an unknown one), 404 `not_found` when signed in (previously 403 for a real name). This covers a missing `viewAny`, unreadable aggregated/split/date fields and invalid names alike. The method is checked before the name, so a POST answers 405 for every name.

## 0.1.0

### Minor Changes

- e887f5c: First release line of charts, with stricter defaults for who sees what and how much work one request may cause.
  
  - **Field rules per user.** Every field a metric uses (the aggregated field, groupings, the split, the date field and filters) is checked against `PermissionProvider.filterableFields`. A metric that needs a field the user may not read answers like an unknown metric (404) and is left out of the manifest; groupings and filters are narrowed to readable fields, and refusals only ever name readable ones.
  - **Privacy metrics answer one fixed question per period.** A metric with `privacy.minGroupSize` takes no request parameters (`from`, `to`, `interval`, `groupBy`, `limit` and filters are refused with a 422) and covers the fixed window that contains today, cut from a fixed calendar scale, so two answers never partly overlap. Such a metric may have only one `groupBy` option, and its `range.unit` must equal its date interval. The README lists the limits that remain.
  - **Load limits.** Each user may make 60 chart requests a minute (`rateLimit`, 429 with `Retry-After`), at most 4 computations run at once per process (`maxConcurrent`), results are cached for 60 seconds by default when the app has a cache store (`cacheTtl`), the default row cap is 20,000 (`maxRows`), and grouped computations read only the columns they need from each row.
  - **Local development without a PermissionProvider** is open only to requests from the same computer (a loopback host and a loopback client address); every other request gets 401/403.
  - The `./react` entry is not published in this release; it returns with the React widgets.

### Patch Changes

- First plain 0.x release (no `-next` tag). `@strutvane/framework` is a peer at `^0.4.0 || ^0.5.0` (also `strutvane.compat`, so the 0.4 and 0.5 CLIs accept the package): it works with framework 0.4 or 0.5, and is built and tested against `0.5.0`, the version npm serves as `latest`.
