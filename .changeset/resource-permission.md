---
"@strutvane/charts": patch
---

Charts now ask for the permission the framework's CRUD API uses for the model (vishwajit-vm/strutvane-charts#18). The resource is the model's resource name (`invoices` → `invoice.viewAny`), not the table name (`invoices.viewAny`). Role grants written for a model's API (`'invoice.*'`) now open its charts too. Field rules are read under the same resource. A `permission` option that names something other than a model is asked as written (deny by default). New export: `modelResource(Model)`. If your roles grant table-named permissions such as `invoices.viewAny`, rename them to the resource name (`invoice.viewAny`).
