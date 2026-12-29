---
"@strutvane/charts": minor
---

Grouped charts are now aggregated in the database through the framework's `aggregate()` (framework 0.5, RFC-0014) instead of reading up to `maxRows` rows and grouping them in JavaScript. The answers are the same (an equivalence test compares both paths on SQLite, PostgreSQL and MySQL); large tables no longer hit the row cap.

- New setting `maxGroups` (default 10,000; `config/charts.ts`, `createChartsHandler`, `EngineScope`): more groups answer 422 `payload_too_large`, never a truncated chart. `maxRows` stays for the two cases that still read rows: a string group on MySQL/MariaDB (their collations would merge `Ada`, `ada` and `Adá`) and an exact `sum`/`avg` of a decimal over 15 digits on SQLite.
- A closed request cancels its statement (the request's signal goes to `withSignal()`; `EngineScope.signal`).
- `Accumulator.fromPartial()` builds a cell from partial aggregates.
- The framework peer range is now `^0.5.0` (0.4 has no `aggregate()`).
