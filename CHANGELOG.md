# @strutvane/charts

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
