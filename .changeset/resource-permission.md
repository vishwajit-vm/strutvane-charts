---
"@strutvane/charts": minor
---

Charts now ask for the permission the framework's CRUD API uses for the model (vishwajit-vm/strutvane-charts#18). The resource is the model's resource name, the framework's name for its table (`Model.metadata().model` in lowerCamel: `invoices` → `invoice.viewAny`, `order_items` → `orderItem.viewAny`, `people` → `person.viewAny`), not the table name (`invoices.viewAny`). Role grants written for a model's API (`'invoice.*'`) now open its charts too, and `@strutvane/dashboards` asks for the same name (dashboards#13). Field rules are read under the same resource. A `permission` option that names something other than a model is asked as written (deny by default). A string group's `permission` must now equal the model's resource name. New export: `modelResource(Model)`.

**Upgrade note:** this changes which grants open a chart. If your roles grant table-named permissions such as `invoices.viewAny` or `'invoices.*'`, rename them to the resource name (`invoice.viewAny`, `'invoice.*'`); until you do, those users get 404 for the chart. A metric with `permission: 'invoices'` on a string grouping now fails its check: remove `permission` or set it to `'invoice'`. `metricPermissions(metrics)` lists the names to grant, and `node strut install:charts` prints them.
