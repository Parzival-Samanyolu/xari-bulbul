import type { UsageRecord, UsageTotals } from './tracker.js'

// No runtime imports: the desktop's renderer loads this file (through @harness/core/stats), where Node's fs isn't available.
const emptyTotals = (): UsageTotals => ({ requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, costPartial: false, apiCost: 0 })

/**
 * The fun numbers behind /stats (CLI) and Settings > Stats (desktop): streaks, a year of days,
 * habits, models and records, all from the usage log. Fun facts and badges come back as ids and
 * numbers; each app words them in its own language.
 */

export const HEATMAP_DAYS = 371 // 53 weeks

export interface ModelStats {
  providerId: string
  modelId: string
  totals: UsageTotals
}

export interface UsageStats {
  /** First request ever (ms), or null for an empty log. */
  firstTs: number | null
  totals: UsageTotals
  /** Chats that made at least one request. */
  sessions: number
  daysActive: number
  currentStreak: number
  longestStreak: number
  bestDay: { day: string; tokens: number } | null
  /** The chat with the most requests. */
  topSession: { id: string; requests: number; tokens: number } | null
  /** Requests per local hour, 0-23. */
  hours: number[]
  /** Requests per weekday, Monday first. */
  weekdays: number[]
  /** Tokens per local day for the last HEATMAP_DAYS days, oldest first, today last. */
  heatmap: { day: string; tokens: number }[]
  /** Most tokens first. */
  models: ModelStats[]
}

export type FunFact =
  | { id: 'book'; times: number; book: string }
  | { id: 'bookShare'; percent: number; book: string }
  | { id: 'reading'; minutes: number }
  | { id: 'readRatio'; ratio: number }
  | { id: 'cache'; percent: number }
  | { id: 'steps'; km: number }
  | { id: 'bestDay'; day: string; tokens: number }
  | { id: 'favoriteModel'; model: string; percent: number }
  | { id: 'topChat'; requests: number }
  | { id: 'coffee'; cups: number }

export type BadgeId = 'nightOwl' | 'earlyBird' | 'nineToFive' | 'evening' | 'weekend' | 'onFire' | 'modelHopper' | 'loyal'

export interface Badge {
  id: BadgeId
  emoji: string
  /** The number in its reason (a percent, a streak, a model count). */
  n: number
}

/** Word counts of well-known books, for the fun facts. */
export const BOOKS = [
  { name: 'The Great Gatsby', words: 47_094 },
  { name: "Harry Potter and the Philosopher's Stone", words: 76_944 },
  { name: 'The Hobbit', words: 95_356 },
  { name: 'Moby-Dick', words: 206_052 },
  { name: 'The Lord of the Rings', words: 481_103 },
  { name: 'War and Peace', words: 587_287 },
] as const

const WORDS_PER_TOKEN = 0.75
const DAY_MS = 86_400_000

export function dayKey(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function addTo(t: UsageTotals, r: UsageRecord) {
  t.requests++
  t.promptTokens += r.promptTokens
  t.completionTokens += r.completionTokens
  t.cachedTokens += r.cachedTokens
  if (r.cost == null) t.costPartial = true
  else t.cost += r.cost
  t.apiCost += r.apiCost ?? 0
}

/** Local midnight `n` days before `ts`'s day (DST-safe: steps by calendar day, not 24h). */
function daysBefore(ts: number, n: number): Date {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() - n)
  return d
}

/** (current, longest) streak of consecutive active days. Today not being active yet doesn't break the current one. */
export function streaks(active: ReadonlySet<string>, now = Date.now()): { current: number; longest: number } {
  const days = [...active].sort()
  let longest = 0
  let run = 0
  let prev: string | null = null
  for (const day of days) {
    run = prev && dayKey(new Date(prev + 'T12:00').getTime() + DAY_MS) === day ? run + 1 : 1
    longest = Math.max(longest, run)
    prev = day
  }
  let current = 0
  let i = active.has(dayKey(now)) ? 0 : 1
  while (active.has(dayKey(daysBefore(now, i).getTime()))) {
    current++
    i++
  }
  return { current, longest }
}

export function computeStats(records: readonly UsageRecord[], now = Date.now()): UsageStats {
  const totals = emptyTotals()
  const perDay = new Map<string, number>()
  const perSession = new Map<string, { requests: number; tokens: number }>()
  const models = new Map<string, ModelStats>()
  const hours = Array<number>(24).fill(0)
  const weekdays = Array<number>(7).fill(0)
  let firstTs: number | null = null
  for (const r of records) {
    const tokens = r.promptTokens + r.completionTokens
    addTo(totals, r)
    const day = dayKey(r.ts)
    perDay.set(day, (perDay.get(day) ?? 0) + tokens)
    const d = new Date(r.ts)
    hours[d.getHours()]++
    weekdays[(d.getDay() + 6) % 7]++
    const s = perSession.get(r.sessionId) ?? { requests: 0, tokens: 0 }
    s.requests++
    s.tokens += tokens
    perSession.set(r.sessionId, s)
    const key = `${r.providerId}:${r.modelId}`
    if (!models.has(key)) models.set(key, { providerId: r.providerId, modelId: r.modelId, totals: emptyTotals() })
    addTo(models.get(key)!.totals, r)
    if (firstTs == null || r.ts < firstTs) firstTs = r.ts
  }
  const active = new Set([...perDay].filter(([, v]) => v > 0).map(([k]) => k))
  const { current, longest } = streaks(active, now)
  let bestDay: UsageStats['bestDay'] = null
  for (const [day, tokens] of perDay) if (tokens > 0 && (!bestDay || tokens > bestDay.tokens)) bestDay = { day, tokens }
  let topSession: UsageStats['topSession'] = null
  for (const [id, s] of perSession) if (!topSession || s.requests > topSession.requests) topSession = { id, ...s }
  const heatmap = Array.from({ length: HEATMAP_DAYS }, (_, i) => {
    const day = dayKey(daysBefore(now, HEATMAP_DAYS - 1 - i).getTime())
    return { day, tokens: perDay.get(day) ?? 0 }
  })
  const tok = (m: ModelStats) => m.totals.promptTokens + m.totals.completionTokens
  return {
    firstTs,
    totals,
    sessions: perSession.size,
    daysActive: active.size,
    currentStreak: current,
    longestStreak: longest,
    bestDay,
    topSession,
    hours,
    weekdays,
    heatmap,
    models: [...models.values()].sort((a, b) => tok(b) - tok(a)),
  }
}

const round1 = (n: number) => (n >= 10 ? Math.round(n) : Math.round(n * 10) / 10)

/** Fun facts that apply, most striking first. */
export function funFacts(s: UsageStats): FunFact[] {
  const out: FunFact[] = []
  const t = s.totals
  const words = t.completionTokens * WORDS_PER_TOKEN
  const book = [...BOOKS].reverse().find((b) => words >= b.words)
  if (book) out.push({ id: 'book', times: round1(words / book.words), book: book.name })
  else if (words >= 500) out.push({ id: 'bookShare', percent: Math.max(1, Math.round((words / BOOKS[0].words) * 100)), book: BOOKS[0].name })
  if (words >= 300) out.push({ id: 'reading', minutes: Math.max(1, Math.round(words / 238)) })
  if (t.completionTokens > 0 && t.promptTokens > t.completionTokens) out.push({ id: 'readRatio', ratio: round1(t.promptTokens / t.completionTokens) })
  if (t.cachedTokens > 0 && t.promptTokens > 0) out.push({ id: 'cache', percent: Math.round((t.cachedTokens / t.promptTokens) * 100) })
  const all = t.promptTokens + t.completionTokens
  if (all >= 2000) out.push({ id: 'steps', km: round1((all * 0.75) / 1000) })
  if (s.bestDay) out.push({ id: 'bestDay', ...s.bestDay })
  const fav = s.models[0]
  if (fav && s.models.length > 1 && t.requests > 0)
    out.push({ id: 'favoriteModel', model: fav.modelId, percent: Math.round((fav.totals.requests / t.requests) * 100) })
  if (s.topSession && s.topSession.requests >= 10) out.push({ id: 'topChat', requests: s.topSession.requests })
  if (t.cost >= 4) out.push({ id: 'coffee', cups: round1(t.cost / 4) })
  return out
}

/** Badges earned from habits. */
export function badges(s: UsageStats): Badge[] {
  const total = s.hours.reduce((a, b) => a + b, 0)
  if (!total) return []
  const share = (from: number, to: number) => s.hours.slice(from, to).reduce((a, b) => a + b, 0) / total
  const pct = (x: number) => Math.round(x * 100)
  const out: Badge[] = []
  if (share(0, 5) >= 0.25) out.push({ id: 'nightOwl', emoji: '🦉', n: pct(share(0, 5)) })
  if (share(5, 9) >= 0.25) out.push({ id: 'earlyBird', emoji: '🐦', n: pct(share(5, 9)) })
  if (share(9, 18) >= 0.7) out.push({ id: 'nineToFive', emoji: '💼', n: pct(share(9, 18)) })
  if (share(18, 24) >= 0.5) out.push({ id: 'evening', emoji: '🌙', n: pct(share(18, 24)) })
  const weekend = (s.weekdays[5] + s.weekdays[6]) / total
  if (weekend >= 0.4) out.push({ id: 'weekend', emoji: '🏖️', n: pct(weekend) })
  if (s.longestStreak >= 7) out.push({ id: 'onFire', emoji: '🔥', n: s.longestStreak })
  if (s.models.length >= 5) out.push({ id: 'modelHopper', emoji: '🐇', n: s.models.length })
  else if (s.models[0] && total >= 50 && s.models[0].totals.requests / total >= 0.9) out.push({ id: 'loyal', emoji: '💍', n: pct(s.models[0].totals.requests / total) })
  return out
}

/** A text heatmap for terminals: 7 rows (Mon-Sun) of `weeks` columns, one block per day. */
export function textHeatmap(heatmap: UsageStats['heatmap'], weeks = 26): string[] {
  const days = heatmap.slice(-weeks * 7 - 6)
  const lead = (new Date(days[0].day + 'T12:00').getDay() + 6) % 7
  const cells: ({ tokens: number } | null)[] = [...Array<null>(lead).fill(null), ...days]
  const max = Math.max(1, ...days.map((d) => d.tokens))
  const shade = (v: number) => (v <= 0 ? '·' : ['░', '▒', '▓', '█'][Math.min(3, Math.floor(Math.sqrt(v / max) * 3.999))])
  const rows: string[] = []
  for (let y = 0; y < 7; y++) {
    let line = ''
    for (let x = y; x < cells.length; x += 7) {
      const c = cells[x]
      line += c ? shade(c.tokens) : ' '
    }
    rows.push(line)
  }
  return rows
}
