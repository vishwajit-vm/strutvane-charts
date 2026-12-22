---
"@strutvane/charts": patch
---

`node strut install:charts` now prints the permissions charts checks (`<resource>.viewAny`) and a ready-to-paste `config/auth.ts` team-role line, because a team role's `*` doesn't cover them yet (vishwajit-vm/strutvane-auth#29). New `metricPermissions(metrics)` and `metricResource(metric)` in `@strutvane/charts/server` list the names the endpoint checks. README: "Permissions to grant".
