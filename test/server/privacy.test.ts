/**
 * Privacy metrics and differencing: two answers must never be subtractable into a number about
 * fewer than `minGroupSize` people.
 *
 * - Every request choice is refused on a privacy metric (`from`/`to`, `interval`, `groupBy`,
 *   `limit`, filters), including every adjacent pair of custom ranges.
 * - The suite then asks every metric on every day of a 200-day stretch (the only thing that still
 *   varies is the clock) and checks, against an independent model of the seeded rows:
 *   1. every visible cell covers 0 or at least k rows;
 *   2. any two cells of one metric are identical or disjoint row sets, and for every pair where one
 *      contains the other, the difference (the "derived cell") is empty or has at least k rows.
 * - `fixedWindow` itself: windows of one size are identical or disjoint for any two moments.
 */
import type { Connection } from '@strutvane/framework/database'
import { runWithTenant } from '@strutvane/framework/database'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { createChartsHandler } from '../../src/server/handler.ts'
import { defineMetric, resolveMetric } from '../../src/server/metric.ts'
import {
  addBuckets,
  dateKey,
  fixedWindow,
  type Interval,
  startOfBucket,
} from '../../src/shared/calendar.ts'
import type { MetricResult } from '../../src/shared/contract.ts'
import {
  clearTables,
  Employee,
  openEngine,
  permissions,
  TENANT_A,
  USER,
} from '../support/fixture.ts'
import { call, issueCodes, result } from '../support/http.ts'
import { OPEN_POLICIES } from '../support/policies.ts'

const K = 3
const DEPARTMENTS = ['sales', 'legal', 'eng', 'ops'] as const

const metrics = [
  defineMetric({
    name: 'employees.hires',
    model: Employee,
    aggregate: 'count',
    groupBy: { field: 'hired_on', interval: 'week' },
    range: { last: 4, unit: 'week' },
    privacy: { minGroupSize: K },
  }),
  defineMetric({
    name: 'employees.payroll',
    model: Employee,
    aggregate: { fn: 'sum', field: 'salary' },
    dateField: 'hired_on',
    range: { last: 1, unit: 'month' },
    privacy: { minGroupSize: K },
  }),
  defineMetric({
    name: 'employees.by-dept',
    model: Employee,
    aggregate: 'count',
    groupBy: 'department',
    dateField: 'hired_on',
    range: { last: 3, unit: 'month' },
    privacy: { minGroupSize: K },
  }),
]

interface Person {
  readonly index: number
  readonly department: (typeof DEPARTMENTS)[number]
  readonly hired: string
  readonly salary: number
}

/** A deterministic population: bursts and quiet weeks, so small groups really occur. */
function population(): Person[] {
  let seed = 20261127
  const random = (): number => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
    return seed / 2_147_483_648
  }
  const people: Person[] = []
  const start = Date.UTC(2025, 9, 1)
  for (let index = 0; index < 160; index += 1) {
    const day = Math.floor(random() * random() * 300)
    people.push({
      index,
      department: DEPARTMENTS[Math.floor(random() * DEPARTMENTS.length)] ?? 'ops',
      hired: dateKey(new Date(start + day * 86_400_000)),
      salary: 40_000 + Math.floor(random() * 60) * 1000,
    })
  }
  return people
}

/** The rows behind one cell of an answer, from the model of the seed (not from the engine). */
function cellRows(
  people: readonly Person[],
  name: string,
  answer: MetricResult,
  key: string,
): number[] {
  const from = answer.meta.from ?? ''
  const to = answer.meta.to ?? ''
  const inWindow = people.filter((p) => p.hired >= from.slice(0, 10) && p.hired < to.slice(0, 10))
  if (name === 'employees.hires') {
    const interval = answer.meta.interval as Interval
    return inWindow
      .filter((p) => dateKey(startOfBucket(new Date(`${p.hired}T00:00:00Z`), interval)) === key)
      .map((p) => p.index)
  }
  if (name === 'employees.by-dept')
    return inWindow.filter((p) => p.department === key).map((p) => p.index)
  return inWindow.map((p) => p.index)
}

describe('privacy metrics on sqlite', () => {
  let connection: Connection
  const people = population()
  let today = new Date('2026-01-01T12:00:00Z')
  const handler = createChartsHandler({
    policies: OPEN_POLICIES,
    metrics,
    permissions: permissions(),
    now: () => today,
    rateLimit: false,
  })
  const ask = (path: string) => call(handler, path, { actor: USER, tenantId: TENANT_A })

  beforeAll(async () => {
    connection = await openEngine('sqlite')
    await clearTables(connection)
    await runWithTenant(TENANT_A, async () => {
      for (const person of people)
        await Employee.forceCreate({
          department: person.department,
          salary: `${person.salary}.00`,
          hired_on: person.hired,
        })
    })
  })
  afterAll(async () => {
    await connection.close()
  })

  test('every request choice is refused, including every adjacent pair of custom ranges', async () => {
    for (const metric of metrics) {
      for (let day = 0; day < 40; day += 1) {
        const a = dateKey(new Date(Date.UTC(2025, 11, 1 + day)))
        const b = dateKey(new Date(Date.UTC(2025, 11, 2 + day)))
        const c = dateKey(new Date(Date.UTC(2025, 11, 3 + day)))
        for (const query of [`from=${a}&to=${b}`, `from=${a}&to=${c}`, `from=${b}`, `to=${c}`]) {
          const answer = await ask(`/metrics/${metric.name}?${query}`)
          expect(answer.status, `${metric.name}?${query}`).toBe(422)
          expect(new Set(issueCodes(answer))).toEqual(new Set(['fixed_with_privacy']))
        }
      }
      for (const query of [
        'interval=day',
        'groupBy=department',
        'limit=1',
        'filter[department][eq]=legal',
      ]) {
        const answer = await ask(`/metrics/${metric.name}?${query}`)
        expect(answer.status).toBe(422)
        expect(issueCodes(answer)[0]).toMatch(/_with_privacy$/)
      }
    }
    const manifest = await handler.manifest({ actor: USER, tenantId: TENANT_A })
    for (const info of manifest.metrics) {
      expect(info.intervals).toEqual([])
      expect(info.filterable).toEqual([])
      expect(info.groupByOptions.length).toBeLessThanOrEqual(1)
    }
  })

  test('200 consecutive days: no visible or derived cell covers 1..k-1 people', async () => {
    const cells = new Map<string, { key: string; rows: number[]; value: number }[]>()
    let suppressed = 0
    for (let day = 0; day < 200; day += 1) {
      today = new Date(Date.UTC(2025, 9, 1 + day, 9))
      for (const metric of metrics) {
        const answer = result(await ask(`/metrics/${metric.name}`))
        const seen = cells.get(metric.name) ?? []
        cells.set(metric.name, seen)
        for (const point of answer.data) {
          const value = point.values['value'] ?? null
          const rows = cellRows(people, metric.name, answer, point.key)
          if (value === null) {
            suppressed += 1
            continue
          }
          // 1. Visible: zero or at least k rows, and the value is what the rows give.
          expect(rows.length === 0 || rows.length >= K, `${metric.name} ${point.key}`).toBe(true)
          if (metric.name !== 'employees.payroll') expect(value).toBe(rows.length)
          else
            expect(value).toBe(
              people.filter((p) => rows.includes(p.index)).reduce((sum, p) => sum + p.salary, 0),
            )
          const window = `${answer.meta.from}|${point.key}`
          if (!seen.some((cell) => cell.key === window)) seen.push({ key: window, rows, value })
        }
      }
    }
    // The population really has small groups: suppression happened.
    expect(suppressed).toBeGreaterThan(0)
    // 2. Pairwise: identical or disjoint, and no derived cell under k.
    let pairs = 0
    for (const [name, list] of cells) {
      for (const [i, a] of list.entries()) {
        for (const b of list.slice(i + 1)) {
          const setA = new Set(a.rows)
          const shared = b.rows.filter((row) => setA.has(row)).length
          const partial = shared > 0 && (shared !== a.rows.length || shared !== b.rows.length)
          expect(partial, `${name}: ${a.key} vs ${b.key}`).toBe(false)
          for (const [small, big] of [
            [a, b],
            [b, a],
          ] as const) {
            const inSmall = new Set(small.rows)
            if (!small.rows.every((row) => big.rows.includes(row))) continue
            const derived = big.rows.filter((row) => !inSmall.has(row)).length
            expect(derived === 0 || derived >= K, `${name}: ${big.key} - ${small.key}`).toBe(true)
          }
          pairs += 1
        }
      }
    }
    expect(pairs).toBeGreaterThan(100)
  })

  test('the window is fixed: asked any day of a quarter, by-dept answers the same quarter', async () => {
    const froms = new Set<string>()
    for (let day = 0; day < 90; day += 1) {
      today = new Date(Date.UTC(2026, 0, 1 + day, 23, 59))
      const answer = result(await ask('/metrics/employees.by-dept'))
      froms.add(`${answer.meta.from}..${answer.meta.to}`)
    }
    expect([...froms]).toEqual(['2026-01-01T00:00:00.000Z..2026-04-01T00:00:00.000Z'])
  })
})

describe('privacy definitions', () => {
  test('a privacy metric takes one groupBy option', () => {
    expect(() =>
      defineMetric({
        name: 'employees.two',
        model: Employee,
        aggregate: 'count',
        groupBy: ['department', 'remote'],
        privacy: { minGroupSize: 5 },
      }),
    ).toThrow(/one groupBy option/)
  })

  test("a privacy metric's range unit must match its date interval", async () => {
    const connection = await openEngine('sqlite')
    try {
      const metric = defineMetric({
        name: 'employees.mixed',
        model: Employee,
        aggregate: 'count',
        groupBy: { field: 'hired_on', interval: 'week' },
        range: { last: 3, unit: 'month' },
        privacy: { minGroupSize: 5 },
      })
      expect(() => resolveMetric(metric)).toThrow(/range.unit must equal/)
    } finally {
      await connection.close()
    }
  })
})

describe('fixedWindow', () => {
  const units: readonly Interval[] = ['day', 'week', 'month']

  test('calendar shapes: years, quarters, ISO weeks, days', () => {
    const at = new Date('2026-11-14T10:00:00Z')
    expect(fixedWindow({ last: 12, unit: 'month' }, at)).toEqual({
      from: new Date('2026-01-01T00:00:00Z'),
      to: new Date('2027-01-01T00:00:00Z'),
    })
    expect(fixedWindow({ last: 3, unit: 'month' }, at)).toEqual({
      from: new Date('2026-10-01T00:00:00Z'),
      to: new Date('2027-01-01T00:00:00Z'),
    })
    expect(fixedWindow({ last: 1, unit: 'week' }, at)).toEqual({
      from: new Date('2026-11-09T00:00:00Z'),
      to: new Date('2026-11-16T00:00:00Z'),
    })
    expect(fixedWindow({ last: 1, unit: 'day' }, at)).toEqual({
      from: new Date('2026-11-14T00:00:00Z'),
      to: new Date('2026-11-15T00:00:00Z'),
    })
    // Before 1970 the scale still works (floor, not truncation).
    expect(fixedWindow({ last: 12, unit: 'month' }, new Date('1969-07-20T20:17:00Z'))).toEqual({
      from: new Date('1969-01-01T00:00:00Z'),
      to: new Date('1970-01-01T00:00:00Z'),
    })
  })

  test('any two moments give identical or disjoint windows that contain them', () => {
    let seed = 7
    const random = (): number => {
      seed = (seed * 48_271) % 2_147_483_647
      return seed / 2_147_483_647
    }
    for (let i = 0; i < 2000; i += 1) {
      const unit = units[i % 3] ?? 'day'
      const last = 1 + Math.floor(random() * 14)
      const a = new Date(Date.UTC(2020, 0, 1) + Math.floor(random() * 3000 * 86_400_000))
      const b = new Date(a.getTime() + Math.floor((random() - 0.5) * 400 * 86_400_000))
      const wa = fixedWindow({ last, unit }, a)
      const wb = fixedWindow({ last, unit }, b)
      expect(wa.from <= a && a < wa.to).toBe(true)
      expect(addBuckets(wa.from, unit, last)).toEqual(wa.to)
      expect(startOfBucket(wa.from, unit)).toEqual(wa.from)
      const same = wa.from.getTime() === wb.from.getTime() && wa.to.getTime() === wb.to.getTime()
      const disjoint = wa.to <= wb.from || wb.to <= wa.from
      expect(same || disjoint).toBe(true)
    }
  })
})
