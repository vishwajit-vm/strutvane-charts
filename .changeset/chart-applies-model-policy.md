---
"@strutvane/charts": minor
---

Charts apply the model's own class policy, on top of the `<resource>.viewAny` permission.

- A metric is shown only when the permission allows it **and** the model's policy allows `viewAny`. The policy's `viewScope` (or `before()`) is added to every aggregate query, and its `readableFields` narrow the fields together with the PermissionProvider's. The policy only ever narrows the permission.
- A model without a policy shows no chart (deny by default). A policy with `view()` but no `viewScope()` hides its metrics and logs `charts.policy_needs_view_scope` once. A policy that throws or answers a malformed `viewScope` or `readableFields` hides its metric and logs `charts.policy_failed`, never every row, and one broken policy no longer affects the rest of the manifest.
- `createChartsHandler` takes a required `policies` option (the app's `PolicyRegistry` fits it); the provider passes the app's registry. Without a registry bound, every metric is hidden and `charts.no_policy_registry` is logged. The local no-permission mode (APP_ENV=local, loopback only) now also refuses requests that carry a proxy header (`Forwarded`, `X-Forwarded-For`, `X-Real-IP`).
- New exports from `@strutvane/charts/server`: `chartPolicyAccess`, `ChartsPolicies`, `ChartPolicyAccess`, `PolicyRefusal`, for custom routes that call `computeMetric`.
- Upgrade: give every charted model a policy with `viewAny` and `viewScope` (the skeleton's user policy lets nobody list users, so the example users chart stays hidden until you allow it there). The README's "Who sees what" explains how access is decided, and why a role grant alone is not a row rule on a table without a tenant column.
