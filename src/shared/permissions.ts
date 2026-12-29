/**
 * The permission names charts checks, built in one place so the handler, the grants the installer
 * prints and {@link metricPermissions} can never disagree (vishwajit-vm/strutvane-auth#29: a team
 * role's `*` doesn't cover them yet, so the developer has to name each one).
 *
 * Browser-safe.
 *
 * @module
 */

/**
 * The permission that shows a metric: `<resource>.viewAny`, where the resource is the metric's
 * `permission` option or its model's resource name (`Invoice` → `invoice`, as the framework's
 * CRUD API names it). A chart is a list-level read, so it needs the same
 * permission as the resource's list.
 *
 * @example
 * viewAnyPermission('invoice') // 'invoice.viewAny'
 */
export function viewAnyPermission(resource: string): `${string}.viewAny` {
  return `${resource}.viewAny`
}
