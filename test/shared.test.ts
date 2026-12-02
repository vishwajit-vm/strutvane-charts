/**
 * The browser-safe core (URLs, widgets, dashboards, messages, calendar) and the cache helpers.
 */
import { describe, expect, test } from 'vitest'
import {
  cacheGeneration,
  cacheKey,
  clearChartsCache,
  GENERATION_KEY,
  isMetricResult,
  normaliseParams,
} from '../src/server/cache.ts'
import {
  countBuckets,
  parseUtcDate,
  previousWindow,
  relativeWindow,
} from '../src/shared/calendar.ts'
import { CHARTS_MESSAGES_EN, formatMessage } from '../src/shared/messages.ts'
import { manifestUrl, metricUrl, toSearchParams } from '../src/shared/query.ts'
import {
  ChartsDefinitionError,
  defineDashboard,
  defineWidget,
  type WidgetDefinition,
} from '../src/shared/widgets.ts'
import { USER } from './support/fixture.ts'

describe('query', () => {
  test('parameters are written in a stable order, filters sorted', () => {
    expect(
      toSearchParams({
        from: '2026-01-01',
        to: '2026-02-01',
        interval: 'week',
        groupBy: 'status',
        limit: 5,
        filters: [
          { field: 'total', op: 'gt', value: '1' },
          { field: 'status', op: 'in', value: 'paid,sent' },
          { field: 'status', op: 'eq', value: 'paid' },
        ],
      }).toString(),
    ).toBe(
      'from=2026-01-01&to=2026-02-01&interval=week&groupBy=status&limit=5&filter%5Bstatus%5D%5Beq%5D=paid&filter%5Bstatus%5D%5Bin%5D=paid%2Csent&filter%5Btotal%5D%5Bgt%5D=1',
    )
    expect(toSearchParams({}).toString()).toBe('')
  })

  test('metric and manifest URLs', () => {
    expect(metricUrl('invoices.revenue')).toBe('/api/_charts/metrics/invoices.revenue')
    expect(metricUrl('invoices.revenue', { interval: 'month' }, '/charts/')).toBe(
      '/charts/metrics/invoices.revenue?interval=month',
    )
    expect(() => metricUrl('../admin')).toThrow(TypeError)
    expect(manifestUrl()).toBe('/api/_charts/manifest')
    expect(manifestUrl('/charts/')).toBe('/charts/manifest')
  })
})

describe('widgets and dashboards', () => {
  const kpi: WidgetDefinition = {
    id: 'revenue',
    kind: 'kpi',
    metric: 'invoices.revenue',
    title: 'Revenue',
  }

  test('a valid widget is returned frozen', () => {
    const widget = defineWidget({
      ...kpi,
      size: 'md',
      format: { style: 'currency', currency: 'EUR', maximumFractionDigits: 2 },
    })
    expect(Object.isFrozen(widget)).toBe(true)
    expect(Object.isFrozen(widget.format)).toBe(true)
    expect(
      defineWidget({
        id: 'trend',
        kind: 'line',
        metric: 'invoices.revenue',
        title: 'Trend',
        intervals: ['day', 'week'],
      }).kind,
    ).toBe('line')
  })

  test('every mistake fails with a ChartsDefinitionError that names the fix', () => {
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ id: 'Bad Id' }, /the id must be/],
      [{ kind: 'radar' }, /kind must be one of/],
      [{ metric: 'No Such' }, /metric must name a server metric/],
      [{ title: '  ' }, /give it a title/],
      [{ size: 'xl' }, /size must be/],
      [{ format: { style: 'currency' } }, /three-letter ISO code/],
      [{ format: { style: 'currency', currency: 'eur' } }, /three-letter ISO code/],
      [{ format: { minimumFractionDigits: 7 } }, /fraction digits/],
      [{ format: { maximumFractionDigits: 1.5 } }, /fraction digits/],
      [{ kind: 'bar', intervals: ['year'] }, /intervals may only contain/],
      [{ kind: 'bar', horizontal: true, stacked: true }, /can't be stacked/],
    ]
    for (const [change, message] of bad) {
      const attempt = () => defineWidget({ ...kpi, ...change } as unknown as WidgetDefinition)
      expect(attempt, JSON.stringify(change)).toThrow(ChartsDefinitionError)
      expect(attempt).toThrow(message)
    }
  })

  test('dashboards check their name, label and unique widget ids', () => {
    const board = defineDashboard({ name: 'sales', label: 'Sales', widgets: [kpi] })
    expect(Object.isFrozen(board.widgets)).toBe(true)
    expect(() => defineDashboard({ name: 'Sales!', label: 'x', widgets: [] })).toThrow(
      /the name must be/,
    )
    expect(() => defineDashboard({ name: 'sales', label: '', widgets: [] })).toThrow(
      /give it a label/,
    )
    expect(() => defineDashboard({ name: 'sales', label: 'Sales', widgets: [kpi, kpi] })).toThrow(
      /two widgets have the id "revenue"/,
    )
  })
})

describe('messages', () => {
  test('placeholders, overrides and fallbacks', () => {
    expect(formatMessage('charts.issue.limit_invalid', { max: 50 })).toBe(
      'limit must be a whole number from 1 to 50.',
    )
    // A missing parameter stays visible.
    expect(formatMessage('charts.issue.limit_invalid')).toContain('{max}')
    // A partial catalog overrides; other keys fall back to English; unknown keys show the key.
    const de = { 'charts.ui.retry': 'Erneut versuchen' }
    expect(formatMessage('charts.ui.retry', {}, de)).toBe('Erneut versuchen')
    expect(formatMessage('charts.ui.loading', {}, de)).toBe(CHARTS_MESSAGES_EN['charts.ui.loading'])
    expect(formatMessage('charts.nope', {}, de)).toBe('charts.nope')
    // An inherited property name is not a message.
    expect(formatMessage('toString')).toBe('toString')
  })
})

describe('calendar', () => {
  test('previous windows: calendar months, or the same length just before', () => {
    expect(
      previousWindow(new Date('2026-11-01T00:00:00Z'), new Date('2026-12-01T00:00:00Z')),
    ).toEqual({ from: new Date('2026-10-01T00:00:00Z'), to: new Date('2026-11-01T00:00:00Z') })
    expect(
      previousWindow(new Date('2026-01-01T00:00:00Z'), new Date('2026-04-01T00:00:00Z')),
    ).toEqual({ from: new Date('2025-10-01T00:00:00Z'), to: new Date('2026-01-01T00:00:00Z') })
    expect(
      previousWindow(new Date('2026-11-10T00:00:00Z'), new Date('2026-11-17T00:00:00Z')),
    ).toEqual({ from: new Date('2026-11-03T00:00:00Z'), to: new Date('2026-11-10T00:00:00Z') })
  })

  test('strict dates and bounded bucket counts', () => {
    expect(parseUtcDate('2026-02-30')).toBeUndefined()
    expect(parseUtcDate('1899-12-31')).toBeUndefined()
    expect(parseUtcDate('2026-11-14T10:00:00.5Z')).toEqual(new Date('2026-11-14T10:00:00.500Z'))
    expect(parseUtcDate('x'.repeat(30))).toBeUndefined()
    const window = relativeWindow({ last: 3, unit: 'month' }, new Date('2026-11-14T10:00:00Z'))
    expect(countBuckets(window.from, window.to, 'month', 400)).toBe(3)
    expect(
      countBuckets(new Date('1900-01-01T00:00:00Z'), new Date('9000-01-01T00:00:00Z'), 'day', 400),
    ).toBe(401)
  })
})

describe('cache helpers', () => {
  const store = () => {
    const map = new Map<string, unknown>()
    return {
      map,
      get: async (key: string) => map.get(key),
      put: async (key: string, value: unknown) => {
        map.set(key, value)
      },
    }
  }

  test('generations start at 0, ignore junk, and clearing moves to the next one', async () => {
    const cache = store()
    expect(await cacheGeneration(cache)).toBe(0)
    cache.map.set(GENERATION_KEY, 'junk')
    expect(await cacheGeneration(cache)).toBe(0)
    expect(await clearChartsCache(cache)).toBe(1)
    expect(await clearChartsCache(cache)).toBe(2)
    expect(await cacheGeneration(cache)).toBe(2)
  })

  test('keys differ by everything that decides the rows, and hide ids', () => {
    const base = {
      generation: 0,
      metric: 'invoices.count',
      params: normaliseParams(new URLSearchParams('b=2&a=1')),
      tenant: 't1',
      actor: USER,
      filter: { op: 'true' } as const,
    }
    expect(base.params).toBe('a=1&b=2')
    const key = cacheKey(base)
    expect(key).toMatch(/^strutvane:charts:[0-9a-f]{64}$/)
    expect(key).not.toContain('t1')
    for (const change of [
      { generation: 1 },
      { metric: 'invoices.other' },
      { params: 'a=2' },
      { tenant: undefined },
      { actor: null },
      { actor: { ...USER, roles: ['admin'] } },
      { filter: { op: 'false' } as const },
      { fields: 'status,total' },
    ])
      expect(cacheKey({ ...base, ...change }), JSON.stringify(change)).not.toBe(key)
    expect(
      cacheKey({ ...base, actor: { ...USER, permissions: ['invoices.update', 'invoices.view'] } }),
    ).toBe(
      cacheKey({ ...base, actor: { ...USER, permissions: ['invoices.view', 'invoices.update'] } }),
    )
  })

  test('only well-formed results count as hits', () => {
    expect(isMetricResult({ data: [], series: [], meta: {} })).toBe(true)
    for (const junk of [
      null,
      'x',
      {},
      { data: [], series: [] },
      { data: [], series: [], meta: null },
    ])
      expect(isMetricResult(junk)).toBe(false)
  })
})
