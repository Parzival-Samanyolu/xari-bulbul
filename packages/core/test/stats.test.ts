import { describe, expect, it } from 'vitest'
import { badges, computeStats, dayKey, funFacts, streaks, textHeatmap, HEATMAP_DAYS } from '../src/usage/stats.js'
import type { UsageRecord } from '../src/usage/tracker.js'

const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).getTime()
const rec = (ts: number, over: Partial<UsageRecord> = {}): UsageRecord => ({
  ts, sessionId: 's1', providerId: 'openrouter', modelId: 'm1', promptTokens: 1000, completionTokens: 200, cachedTokens: 0, cost: 0.01, ...over,
})

describe('usage stats', () => {
  it('counts streaks; today not used yet keeps the streak', () => {
    const days = new Set(['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-10', '2026-12-11'])
    expect(streaks(days, at(2026, 12, 12))).toEqual({ current: 2, longest: 3 })
    expect(streaks(days, at(2026, 12, 11))).toEqual({ current: 2, longest: 3 })
    expect(streaks(days, at(2026, 12, 13))).toEqual({ current: 0, longest: 3 })
    expect(streaks(new Set(), at(2026, 12, 13))).toEqual({ current: 0, longest: 0 })
  })

  it('streaks cross month and DST boundaries', () => {
    const days = new Set(['2026-03-28', '2026-03-29', '2026-03-30', '2026-03-31', '2026-04-01'])
    expect(streaks(days, at(2026, 4, 1)).longest).toBe(5)
  })

  it('computes totals, habits, heatmap, models and the top chat', () => {
    const now = at(2026, 12, 15, 18)
    const records = [
      rec(at(2026, 12, 14, 2)),
      rec(at(2026, 12, 15, 2), { sessionId: 's2', modelId: 'm2', completionTokens: 5000 }),
      rec(at(2026, 12, 15, 3), { sessionId: 's2', modelId: 'm2' }),
    ]
    const s = computeStats(records, now)
    expect(s.totals.requests).toBe(3)
    expect(s.sessions).toBe(2)
    expect(s.topSession).toEqual({ id: 's2', requests: 2, tokens: 7200 })
    expect(s.currentStreak).toBe(2)
    expect(s.daysActive).toBe(2)
    expect(s.hours[2]).toBe(2)
    expect(s.weekdays[1]).toBe(2) // 2026-12-15 is a Tuesday
    expect(s.heatmap).toHaveLength(HEATMAP_DAYS)
    expect(s.heatmap.at(-1)).toEqual({ day: '2026-12-15', tokens: 7200 })
    expect(s.models.map((m) => m.modelId)).toEqual(['m2', 'm1'])
    expect(s.bestDay).toEqual({ day: '2026-12-15', tokens: 7200 })
    expect(badges(s).map((b) => b.id)).toContain('nightOwl')
    const ids = funFacts(s).map((f) => f.id)
    expect(ids).toContain('favoriteModel')
    expect(ids).toContain('bestDay')
  })

  it('is empty-safe', () => {
    const s = computeStats([], at(2026, 12, 15))
    expect(s.firstTs).toBeNull()
    expect(funFacts(s)).toEqual([])
    expect(badges(s)).toEqual([])
    expect(textHeatmap(s.heatmap)).toHaveLength(7)
  })

  it('picks the biggest book that fits', () => {
    const s = computeStats([rec(at(2026, 12, 15), { completionTokens: 1_000_000 })], at(2026, 12, 15))
    expect(funFacts(s)[0]).toEqual({ id: 'book', times: 1.3, book: 'War and Peace' })
  })

  it('draws a text heatmap with today in the last column', () => {
    const now = at(2026, 12, 15)
    const rows = textHeatmap(computeStats([rec(now)], now).heatmap, 4)
    expect(rows).toHaveLength(7)
    expect(rows[1].at(-1)).toBe('█') // Tuesday row
    expect(dayKey(now)).toBe('2026-12-15')
  })
})

describe('stats words', () => {
  it('every language has every message with the same placeholders', async () => {
    const { STATS_CATALOGS } = await import('../src/usage/stats-text.js')
    const { placeholders } = await import('../src/i18n/index.js')
    const en = STATS_CATALOGS.en
    for (const [lang, cat] of Object.entries(STATS_CATALOGS)) {
      expect(Object.keys(cat).sort(), lang).toEqual(Object.keys(en).sort())
      for (const k of Object.keys(en) as (keyof typeof en)[]) expect(placeholders(cat[k]).sort(), `${lang} ${k}`).toEqual(placeholders(en[k]).sort())
    }
  })

  it('words facts and badges', async () => {
    const { factText, badgeText, weekdayName } = await import('../src/usage/stats-text.js')
    expect(factText('en', { id: 'book', times: 1.3, book: 'War and Peace' })).toBe('Models have written you about 1.3× War and Peace.')
    expect(factText('ru', { id: 'topChat', requests: 5 })).toContain('5 запросов')
    expect(factText('en', { id: 'reading', minutes: 180 })).toContain('3 hours')
    expect(badgeText('tr', { id: 'onFire', emoji: '🔥', n: 9 })).toEqual({ emoji: '🔥', name: 'Alev aldı', why: '9 günlük seri' })
    expect(weekdayName('en', 0)).toBe('Monday')
  })
})

describe('stats words: plurals', () => {
  it('agrees nouns with numbers in Russian', async () => {
    const { factText } = await import('../src/usage/stats-text.js')
    expect(factText('ru', { id: 'coffee', cups: 4 })).toContain('4 чашки')
    expect(factText('ru', { id: 'coffee', cups: 5 })).toContain('5 чашек')
    expect(factText('en', { id: 'coffee', cups: 1 })).toContain('1 cup of')
  })
})
