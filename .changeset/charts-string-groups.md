---
"@strutvane/charts": patch
---

Group by string columns, and one invalid metric no longer stops the app from booting.

- **String (varchar) columns can be a `groupBy`.** `defineMetric({ name: 'posts.by_author', model: Post, aggregate: 'count', groupBy: { field: 'name' }, limit: 10 })` now answers the top `limit` values by the metric's value (1 to 50, default 10, `?limit=` per request), the rest folded into `__other__`, NULL as `__none__`; `meta.groupKind` is `category`. Before, it was refused with "Usable: created_at, updated_at". A string column with a unique index (alone or with the tenant column) is refused with the reason (every group would be one record), as are long text, hidden, secret, id and tenant columns. A string can't be a split or a filter. Stored text that spells a reserved key is counted in `__other__`.
- **Privacy:** on a metric with `privacy.minGroupSize`, a string or foreign-id value backed by fewer than k rows is never named: it is counted in `__other__` before the top N is taken (a related id was previously listed with its value hidden).
- **An invalid metric is switched off instead of failing the boot.** A metric whose columns don't fit its model (or two metrics with one name) answers exactly like an unknown name (404 signed in, 401 signed out), is left out of the manifest and is logged once as `charts.metric_invalid` with the file and line it was defined at; with `APP_ENV=local` it is also printed to the terminal with how to fix it. The app and every other metric keep working. A metric that can't be checked for another reason no longer takes the whole manifest down. Mistakes in a metric's shape still throw where `defineMetric` runs.
