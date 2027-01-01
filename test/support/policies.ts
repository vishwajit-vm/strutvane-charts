/**
 * Class policies for the suites. Most suites test the grants, fields, limits and the engine, so
 * every model gets an **open** policy that narrows nothing; the policy's own rules are tested in
 * `test/server/policy.test.ts`.
 */
import type { Policy } from '@strutvane/framework'
import type { ChartsPolicies } from '../../src/server/policy.ts'

/** A policy that lists every row: only the grants decide. */
export const OPEN_POLICY: Policy<unknown> = Object.freeze({
  viewAny: () => true,
  view: () => true,
  viewScope: () => true,
})

/** Every model gets {@link OPEN_POLICY}. */
export const OPEN_POLICIES: ChartsPolicies = Object.freeze({ discover: async () => OPEN_POLICY })

/** Policies by model class name; a model not listed has none (deny by default). */
export function policiesOf(byName: Readonly<Record<string, Policy<unknown>>>): ChartsPolicies {
  return {
    discover: async (model) => (Object.hasOwn(byName, model.name) ? byName[model.name] : undefined),
  }
}
