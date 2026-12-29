# NEXT.md: `v2/charts`

## 2026-12-29: permission names are the framework's resource names (`fix/resource-permission`, charts#18)

- **Done:**
  - A metric without `permission` now checks `<modelResource>.viewAny`. `modelResource(Model)` = lowerCamel of `Model.metadata().model` (`invoices` → `invoice`), the name the framework's CRUD API, resource catalog and role map use. Before, charts checked the table name (`invoices.viewAny`), which no framework permission or role grant used.
  - Field rules for the shown table are asked under the same resource (`ResolvedMetric.modelResource`).
  - A string group's `permission` must equal the model's resource.
  - Installer examples print `user.viewAny` / `invoice.viewAny` (`ExampleMetric.resource`).
  - A non-model `permission` is unchanged: asked as written, deny by default.
- **Tests:** `test/server/resource-permission.test.ts`.
  - With a role-grant provider, `'invoice.*'`, `'invoice.viewAny'` and `'*'` open the chart.
  - The lookalikes `'invoices.*'`, `'invoiceLine.*'`, `'invoic.*'` and `'invoice.view'` are refused (404).
  - `billing` is denied even with `'invoice.*'`.
  - The class name doesn't matter (`class Bill extends Model('invoices')` → `invoice`).
  - grants/hardening/security tests were updated to the new names.
- **Upgrade note:** apps with table-named grants (`invoices.viewAny`) must rename them (README "Permissions to grant", changeset).
- **Follow-up (framework):** export `resourceTypeOf(table)` (or a table lookup on `ResourceCatalog`) so add-ons don't rely on `metadata().model`. The two agree today: both are camelCase(singular(table)).
- **Changeset is minor (2026-12-30):** it changes which grants open a chart (table-named grants stop working), so it is a behaviour change with an upgrade note, the same level as dashboards#23, which applies the identical rule (`lowerCamel(Model.metadata().model)` = the framework's `resourceTypeOf(table)` = camelCase(singularize(table))).
- **Merge order with #17 (SQL aggregates, merges first):** checked with `git merge-tree` against `feat/sql-aggregates` on 2026-12-30: the only conflict is this `NEXT.md` (both add a section at the top); `src/server/metric.ts` is not touched by #17's current head, and README, handler, index, installer and messages merge cleanly. Rebase after #17 and keep both NEXT.md sections.
- **How to verify:** `npm ci`, `npm run ci`.

## 2026-12-23: print the team-role grants (`feat/print-team-grants`, vishwajit-vm/strutvane-auth#29)

- **Done:** `node strut install:charts` prints, last, the permission rule (`<resource>.viewAny`),
  the example metric's name (`users.new` checks `users.viewAny`, only when the User example was
  written), a `config/auth.ts` team-role line (`owner: { scope: 'tenant', permissions: ['*',
  'invoices.viewAny'] }`) and a warning to grant team roles only team-data metrics. Sentences in the
  catalog (`charts.install.*`); line built in `src/install/grants.ts`. `metricResource` /
  `metricPermissions` (server, exported) and `viewAnyPermission` (`src/shared/permissions.ts`) are
  the one source for the handler, the templates and the printed names.
- **Why `invoices`, not `users`, in the team-role line:** the skeleton's users table has no tenant
  column, so a team role granted `users.viewAny` would see platform-wide numbers.
- **Not done:** whether `*` should cover these is the lead's decision (auth#29); auth unchanged.
- **Tests:** `test/grants.test.ts` (handler asks exactly `metricPermissions()`, printed text exact).
- **How to verify:** `npm ci`, `npm run ci`.

## 2026-12-15: 0.1.2 string groups + invalid metrics isolated (`fix/0.1.2-category-strings`)

The lead's report: `defineMetric({ name: 'posts.by_author', model: Post, aggregate: 'count',
groupBy: { field: 'name' }, limit: 10 })` on posts (name string, content text, email string unique)
failed the whole boot ("Usable: created_at, updated_at").

- **Done:**
  - string (varchar) columns are open categories (`columns.ts` `isOpenCategory`): groupBy only, top
    `limit` (1–50, default 10, `?limit=`) by value, `__other__`, `__none__`; unique string columns
    (single or with the tenant column, read from `Model.metadata()`) refused with the reason; text,
    hidden, secret, id, tenant refused as before; not a split or filter; text spelling a reserved
    key goes to `__other__`;
  - privacy: ranked (string and relation) groups below k are folded into `__other__` before the
    top N (whole class; relation ids were named with a hidden value before);
  - an invalid metric (or duplicate names) is switched off at boot (provider `usableMetrics`): like
    an unknown name, not in the manifest, logged `charts.metric_invalid` with `definedAt`
    (captured stack in `defineMetric`), framed stderr report in `APP_ENV=local`
    (`src/server/report.ts`, in `strutvane.allowConsole`); handler isolates lazy failures too;
    a non-definition failure no longer takes the manifest down;
  - shape errors still throw in `defineMetric` (decision: like a type error, can't drift);
  - tests: `test/server/strings.test.ts` (sqlite + pglite), `test/server/isolation.test.ts`,
    provider isolation tests; `test:integration` (new) runs `test/integration/string-groups.test.ts`
    on MySQL 8.4 and PostgreSQL 18.7 containers (prefix `CHARTS_IT_PREFIX`, default `sv-charts-it`);
  - README (Grouping, When a metric is wrong, privacy), changeset (patch → 0.1.2).
- **Review follow-up (same branch):** column rules now also drop every column the framework's
  metadata marks hidden (plus a wider local secret-name list, `digest` included; parity test over
  the framework's sensitive names/suffixes), internal tables refused, string groups need the
  model's own permission, privacy folding in the suppression unit (values for sum/avg, per split
  cell) and key order for named groups, `meta.openKeys` / manifest `openGroupBy` (optional),
  failure cache per schema in the handler, total-order `compareKeys`. Tests:
  `test/server/hardening.test.ts`, integration NULL scores under privacy.
- **Second review follow-up (same branch):** `__other__` of a ranked group is always hidden on a
  privacy metric (`suppressSmallGroups` `alwaysHide`, then complementary suppression); any check
  failure answers like an unknown name, logged once per schema (`charts.metric_failed` for a
  non-definition failure); field rules always intersect with the model table's own rules;
  manifest requests count against the rate limit; `resolveMetric` cache keyed by schema token;
  result cache format version 2; relation keys that are not whole numbers/UUIDs set `openKeys`
  (`hasOpenKeys`; the ORM's integer cast makes a text foreign id a 500 today). README "Limits that
  remain": rows a user adds. Tests in `test/server/hardening.test.ts`.
- **Results:** see the PR body (gate numbers, integration).
- **Not done:** dashboards has the same boot-crash behaviour for widgets (reported, not changed).
- **How to verify:** `npm ci`, `npm run ci`, `npm run test:integration` (Docker).

## 2026-12-13: 0.1.1 acceptance fix (`fix/acceptance-1213`, N-08)

- Enumeration fixed in charts: a metric the caller may not view (no `viewAny`, unreadable fields,
  unknown or invalid name) answers one way: 401 signed out, 404 `not_found` signed in. The method is
  checked before the name (405 for every name). Attack test: `test/server/security.test.ts`
  "attack: no metric-name enumeration" (every probe x guest/user x GET/HEAD/POST/DELETE, one answer).
- The admin's 404 is NOT a charts bug: `@strutvane/auth` 0.5.0 `filterableFields` returns an empty
  set for a resource without an auth policy (its provider calls `createPermissionProvider(policies,
  { roles })` without `schemas`), while `can()` allows the admin by role. Charts must keep treating
  an empty set as "nothing readable" (fail closed). Needs an auth fix (see the PR body).
- Residual (low): an unknown name answers without awaiting the permission provider, so a timing
  difference remains; a misconfigured metric answers 500 to everyone.
- Next: coordinator gate 3x, merge, release 0.1.1; auth fix so admins see metrics.

## 2026-12-13: framework 0.4 or 0.5 (`release/0.1.0`, PR #2)

- Framework 0.5.0 is on npm `latest`, so the package now accepts both lines: peer and
  `strutvane.compat` `^0.4.0 || ^0.5.0`, dev `@strutvane/framework` `0.5.0` (tests run on the newest
  line). CHANGELOG 0.1.0 and README ("Needs": framework 0.4 or 0.5) say so. Version stays `0.1.0`,
  no changeset.
- No source or test change was needed. 0.5.0 adds query aggregates and `selectRows()` (RFC-0014),
  which could later replace the package's own grouping and stop the database sending whole rows,
  but the package must keep working on 0.4, so that waits for a later minor.
- README brought up to date: dynamic npm badge, the stale "Roadmap: phase 3, planned" row removed,
  install leads with `node strut add charts` (`node strut install:charts` from framework 0.5).
- Lockfile resolves only from the npm registry; `npm audit --omit=dev --audit-level=high`: 0.
- `npm ci` then `npm run ci` 3x in a row, all exit 0: 8 files, 130 tests, coverage 94.93 / 89.23 /
  100 / 96.07.
- Still not merged: the lead merges once the npm trusted publisher and `RELEASE_ENABLED` are set up.

## 2026-12-12: framework 0.4 (`release/0.1.0`, PR #2)

- `@strutvane/framework` dev `0.4.2` (npm `latest`), peer and `strutvane.compat` `^0.4.0` (the 0.4 CLI
  refuses add-ons that still declare `^0.3.0`). CHANGELOG 0.1.0 and README say so. No source or test
  change was needed: every subpath used (`.`, `/contracts`, `/core`, `/database`, `/devkit`) exists in
  0.4.2, and the query builder, tenancy and permission APIs the metrics use behave as before. The
  routes already sit under the apps' `/api` prefix (`/api/_charts`).
- Synced from strutvane-tooling `origin/main` 5c2946e: `.npmrc` (`min-release-age-exclude` for
  `strutvane`/`create-strutvane`, `prefer-online`) and `ci.yml` (new `integration` job; this repo has
  no `test:integration`, so it passes without running anything).
- Version stays `0.1.0` (already versioned; no pending changeset). Lockfile resolves only from the npm
  registry; `npm audit --omit=dev --audit-level=high`: 0 vulnerabilities.
- `npm ci` then `npm run ci` 3x in a row, all exit 0: 8 files, 130 tests, coverage 94.93 / 89.23 /
  100 / 96.07. `check-code-rules`, `check-deps`, `check-package` (29 files) pass.
- Still open (unchanged): aggregate push-down once framework query aggregates ship (RFC-0014), the
  React widgets, the security re-check. No `CLAUDE.md` in this repo yet.
- Still not merged: the lead merges once the npm trusted publisher and `RELEASE_ENABLED` are set up.

## 2026-12-06: framework 0.3 (plan item 0.4-6, decision #141)

- `@strutvane/framework` dev `0.3.1` (npm `latest`), peer and `strutvane.compat` `^0.3.0` (README too).
  No source change was needed; the typecheck and tests pass against 0.3.1. One test URL follows the
  apps' `/api` prefix (`/api/invoices`, was `/api/v1/invoices`; a pass-through case only). The
  lockfile's own version (still `0.0.0`) is now `0.1.0`. Version stays `0.1.0`.
- `npm ci` then `npm run ci` 3x in a row, all exit 0: 8 files, 130 tests, coverage 94.93 / 89.23 /
  100 / 96.07.
- Still not merged: the lead merges once the npm trusted publisher and `RELEASE_ENABLED` are set up.

## 2026-12-02: release preparation for `0.1.0` (plain 0.x)

- Merged `origin/main` (copyright holder, TRADEMARKS.md, docs link). Changesets pre mode exited; the
  never-released base was reset so `changeset version` gives **0.1.0**.
- `@strutvane/framework`: dev `0.2.0-next.6` (npm `latest` on 2026-12-02), peer and `strutvane.compat`
  `^0.2.0-next.6`. The range does not accept framework 0.3.x: widen it (and re-test) once 0.3.0 is out.
- Two test fixes found by the gate on 2026-12-02 (no change to `src/`):
  - framework next.6 refuses hand-written SQL on tenant tables outside a tenant unless the caller
    declares why: `test/support/fixture.ts` now creates and empties the tables inside
    `runWithoutTenant(reason, ...)`;
  - `test/server/security.test.ts` depended on the wall clock (rows got `created_at` = today, the
    ranges were in November 2026): the seeding now pins `Date` to the handler's `NOW`.
- README status updated (server side released; React widgets not built yet). Example credentials in
  tests carry `// trufflehog:ignore`.
- `npm ci` then `npm run ci` 3x in a row, all exit 0: 8 files, 130 tests, coverage 94.93 / 89.23 /
  100 / 96.07.
- PR to `main` from the single-commit branch `release/0.1.0`; not merged (the lead merges after the npm
  trusted publisher and `RELEASE_ENABLED` are set).

## Earlier (2026-11-27; committed in e887f5c)

## Done
- **Install:** dev dependency `@strutvane/framework` moved from 0.2.0-next.0 (never published) to
  0.2.0-next.2; `allowScripts` pinned like the sibling repos (esbuild x3 allowed, fsevents refused);
  lockfile regenerated from the registry. Plain `npm ci` works.
- **Baseline before the changes:** lint, typecheck and 70 tests passed. Coverage failed (about 64%
  lines) and the build would have failed (`src/react/index.ts` doesn't exist).
- **1. Field permissions** (`src/server/fields.ts`, `handler.ts`, `cache.ts`): each metric is narrowed
  per actor with `PermissionProvider.filterableFields`. If the aggregated field, the split or the date
  field is unreadable, the metric answers the same 404 as an unknown metric and is left out of the
  manifest. Groupings and filters are narrowed, and 422 hints name readable fields only. A provider
  that returns a non-Set is treated as "nothing readable"; one that throws gives a 500. The readable
  set is part of the cache key.
- **2. Privacy metrics** (`request.ts` `planFixed`, `calendar.ts` `fixedWindow`, `metric.ts`): no
  request parameters (`fixed_with_privacy` / `filter_with_privacy` 422). The range is the fixed window
  containing `now`, cut from a fixed scale, so windows are identical or disjoint. A privacy metric
  takes one groupBy option, and `range.unit` must equal the date interval. The manifest offers no
  choices. The remaining limits are in the README.
- **3. Load** (`limiter.ts`, `engine.ts`, `handler.ts`, `provider.ts`, `installer.ts`):
  - a per-actor and per-tenant budget, 60 requests a minute by default (429 with `Retry-After`); it
    is spent only after the permission check;
  - at most 4 computations at once (429);
  - a 60 s default cache TTL (config, `.env` and installer);
  - a default `maxRows` of 20,000;
  - `neededColumns`: rows are read for the group, split and field only, straight from the model
    attributes, with no `toJSON`;
  - the cache key includes the planned window start.
- **4. Local without a PermissionProvider** (`provider.ts`, `server/loopback.ts`): open only when the
  request is addressed to a loopback host and comes from a known loopback `clientAddress`. Everything
  else goes to a deny handler (401/403). Outside `APP_ENV=local`, every request is denied.
- **Build:** the unbuilt `./react` entry was dropped from tsdown and from the exports until `src/react/`
  exists.
- **Docs:** README rewritten (who sees what, privacy limits, load limits, local access). Changeset
  `.changeset/charts-field-rules-and-limits.md` (minor) added, and pre mode entered with tag `next`
  (`.changeset/pre.json`), so the next `changeset version` gives 0.2.0-next.0.

## Results (re-run in this session)
- `npm ci` then `npm run ci` 3 times in a row, all exit 0: 130 tests passed each time. Coverage
  94.93 statements, 89.23 branches, 100 functions and 96.07 lines (thresholds 90/85/90/90). Build
  complete.
- New tests:
  - `test/server/fields.test.ts`: a matrix over all 64 subsets of readable fields, plus a provider
    without field rules, a non-Set answer, a throwing provider and the cache key.
  - `test/server/privacy.test.ts`: every adjacent custom range refused; 200 consecutive days × 3
    metrics, where every visible cell covers 0 or ≥k rows, cells are identical or disjoint, and no
    derived (differenced) cell has 1..k-1 rows; 2,000 random `fixedWindow` pairs. Checked to FAIL
    when `fixedWindow` is swapped back to the sliding `relativeWindow`.
  - `test/server/load.test.ts`: column selection (no `toJSON`, no secret values), the budget, the
    concurrency cap, the cache TTL, and limiter/gate units.
  - `test/provider.test.ts`: loopback-only local access with lookalike hosts, Host-header
    mismatch, unknown and remote peers; settings; the cache store; the metrics token.
  - `test/installer.test.ts` and `test/shared.test.ts`: installer, patcher, URLs, widgets, messages,
    calendar and cache helpers.

## Failures seen and fixed on the way
- The shared test handlers hit the new budget (the clock is fixed in tests), so they now pass
  `rateLimit: false`. Dedicated tests cover the budget.
- Python edits on Windows wrote CRLF line endings; they were normalised to LF (biome is clean).

## Next
1. Commit on `v2/charts` with the personal identity (conventional `fix:`/`feat:` commit, `-s`) and
   push, after `node scripts/identity-check.mjs` prints OK.
2. Framework extension (hub decision needed): a column list (`select`) or aggregate push-down on the
   query builder, so grouped metrics stop fetching whole rows. Then `engine.ts` uses it, and only
   that file changes.
3. Optional: push category-count metrics down to `count()` per declared value. This needs no
   framework change.
4. The React widgets (`src/react/`), then restore the `./react` entry in tsdown and the exports.
   The `react` peer dependency is still declared (optional).
5. The security reviewer re-checks the diff; RELEASE-READINESS rows.

## How to verify
`npm ci` then `npm run ci` (3 times in a row). The privacy suite alone:
`npx vitest run test/server/privacy.test.ts`.
