import { useEffect, useMemo, useRef, useState } from 'react'
import { badges, badgeText, busiest, factText, funFacts, hourName, statsDate, statsT, weekdayName } from '@harness/core/stats'
import type { UsageStatsView } from '../../../../../shared/ipc'
import { api } from '../../../lib/api'
import { tokens } from '../../../lib/format'
import { useT } from '../../../lib/i18n'
import { Section } from '../../fields'
import type { PageProps } from '../common'

// ---------------------------------------------------------------- Stats
// The fun page next to Usage: streaks, a calendar of the year, habits, badges, models and fun facts.

const SHADES = [0, 0.3, 0.5, 0.75, 1]

function Heatmap({ days, lang }: { days: UsageStatsView['stats']['heatmap']; lang: Parameters<typeof statsT>[0] }) {
  const st = statsT(lang)
  const [hover, setHover] = useState<{ day: string; tokens: number } | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  // Narrow windows show today first.
  useEffect(() => {
    if (scroller.current) scroller.current.scrollLeft = scroller.current.scrollWidth
  }, [])
  const max = Math.max(1, ...days.map((d) => d.tokens))
  const level = (v: number) => (v <= 0 ? 0 : Math.min(4, 1 + Math.floor(Math.sqrt(v / max) * 3.999)))
  const lead = (new Date(days[0].day + 'T12:00').getDay() + 6) % 7 // Monday = 0
  const cells = [...Array<null>(lead).fill(null), ...days]
  const weeks: (typeof cells)[] = []
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7))
  const C = 10
  const G = 2
  const L = 0
  return (
    <div>
      <div className="stats-heat-row">
        {/* Day names stay put while the calendar scrolls. */}
        <div className="stats-heat-days" aria-hidden>
          {[0, 1, 2, 3, 4, 5, 6].map((d) => (
            <span key={d} style={{ height: C + G }}>
              {d % 2 === 0 && d < 6 ? weekdayName(lang, d, 'short') : ''}
            </span>
          ))}
        </div>
        <div className="stats-heat" ref={scroller}>
          <svg width={L + weeks.length * (C + G)} height={7 * (C + G)} role="img" aria-label={st('stats.year')}>
            {weeks.map((w, x) =>
              w.map(
                (d, y) =>
                  d && (
                    <rect
                      key={d.day}
                      x={L + x * (C + G)}
                      y={y * (C + G)}
                      width={C}
                      height={C}
                      rx={2.5}
                      className={level(d.tokens) ? 'stats-cell on' : 'stats-cell'}
                      style={level(d.tokens) ? { opacity: SHADES[level(d.tokens)] } : undefined}
                      onMouseEnter={() => setHover(d)}
                      onMouseLeave={() => setHover(null)}
                    >
                      <title>{`${statsDate(lang, d.day)}: ${tokens(lang, d.tokens)}`}</title>
                    </rect>
                  ),
              ),
            )}
          </svg>
        </div>
      </div>
      <div className="stats-heat-foot muted small">
        <span>{hover ? `${statsDate(lang, hover.day, { weekday: 'short', day: 'numeric', month: 'short' })}: ${tokens(lang, hover.tokens)}` : ' '}</span>
        <span className="stats-legend">
          {st('stats.less')}
          {SHADES.map((o, i) => (
            <span key={i} className={i ? 'stats-cell on' : 'stats-cell'} style={i ? { opacity: o } : undefined} />
          ))}
          {st('stats.more')}
        </span>
      </div>
    </div>
  )
}

/** One-series bars (hour of day, weekday); the busiest one is solid, hover names the count. */
function Bars({ values, labels, every = 1, lang }: { values: number[]; labels: string[]; every?: number; lang: Parameters<typeof statsT>[0] }) {
  const st = statsT(lang)
  const [hover, setHover] = useState<number | null>(null)
  const max = Math.max(1, ...values)
  const top = values.indexOf(max)
  return (
    <div>
      <div className="stats-bars">
        {values.map((v, i) => (
          <div
            key={i}
            className="stats-bar-hit"
            onMouseEnter={() => setHover(i)}
            onMouseLeave={() => setHover(null)}
            title={`${labels[i]}: ${st('stats.requests', { count: v })}`}
          >
            <div
              className="stats-bar"
              style={{
                height: `${Math.max(v ? 3 : 0, (v / max) * 100)}%`,
                opacity: hover === null ? (i === top ? 1 : 0.55) : hover === i ? 1 : 0.35,
              }}
            />
          </div>
        ))}
      </div>
      <div className="stats-bar-labels muted">
        {labels.map((l, i) => (
          <span key={i}>{i % every === 0 ? l : ''}</span>
        ))}
      </div>
      <div className="muted small stats-bar-hover">{hover !== null ? `${labels[hover]}: ${st('stats.requests', { count: values[hover] })}` : ' '}</div>
    </div>
  )
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="stats-tile">
      <div className="muted small">{label}</div>
      <div className="stats-tile-value">{value}</div>
      {sub && <div className="muted small">{sub}</div>}
    </div>
  )
}

export function StatsPage({ onError }: PageProps) {
  const { lang } = useT()
  const st = statsT(lang)
  const [view, setView] = useState<UsageStatsView | null>(null)
  const [factIdx, setFactIdx] = useState(0)
  useEffect(() => {
    api.usage.stats().then(setView, onError)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps -- load once when the tab opens
  const s = view?.stats
  const facts = useMemo(() => (s ? funFacts(s).map((f) => factText(lang, f, st)) : []), [s, lang]) // eslint-disable-line react-hooks/exhaustive-deps
  const earned = useMemo(() => (s ? badges(s).map((b) => badgeText(lang, b, st)) : []), [s, lang]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!s) return <p className="muted small">…</p>
  if (!s.totals.requests) return <p className="muted">{st('stats.empty')}</p>

  const t = s.totals
  const b = busiest(s)!
  const modelMax = Math.max(1, ...s.models.map((m) => m.totals.promptTokens + m.totals.completionTokens))
  const hours = s.hours.map((_, h) => hourName(lang, h))
  return (
    <div className="stats">
      <div className="stats-tiles">
        <Tile
          label={st('stats.streak')}
          value={`${s.currentStreak ? '🔥 ' : ''}${st('stats.days', { count: s.currentStreak })}`}
          sub={st(s.currentStreak ? 'stats.keepGoing' : 'stats.startOne')}
        />
        <Tile label={st('stats.longest')} value={st('stats.days', { count: s.longestStreak })} sub={st('stats.activeDays', { count: s.daysActive })} />
        <Tile label={st('stats.tokens')} value={tokens(lang, t.promptTokens + t.completionTokens)} sub={st('stats.requests', { count: t.requests })} />
        <Tile label={st('stats.chats')} value={s.sessions.toLocaleString(lang)} sub={t.cost > 0 ? `${st('stats.spent')}: $${t.cost.toFixed(2)}` : undefined} />
      </div>

      {facts.length > 0 && (
        <div className="stats-fact">
          <span aria-hidden>✨</span>
          <div>
            <div className="muted small">
              {st('stats.funFactOf', {
                n: (factIdx % facts.length) + 1,
                count: facts.length,
              })}
            </div>
            <p aria-live="polite">{facts[factIdx % facts.length]}</p>
          </div>
          {facts.length > 1 && (
            <button className="btn" onClick={() => setFactIdx((i) => i + 1)}>
              {st('stats.another')}
            </button>
          )}
        </div>
      )}

      <Section
        title={st('stats.year')}
        description={
          s.firstTs
            ? st('stats.since', {
                date: statsDate(lang, new Date(s.firstTs).toISOString().slice(0, 10)),
              })
            : undefined
        }
      >
        <Heatmap days={s.heatmap} lang={lang} />
      </Section>

      <div className="stats-two">
        <Section title={st('stats.hours')} description={st('stats.hoursDesc', { hour: hourName(lang, b.hour) })}>
          <Bars values={s.hours} labels={hours} every={6} lang={lang} />
        </Section>
        <Section
          title={st('stats.weekdays')}
          description={st('stats.weekdaysDesc', {
            day: weekdayName(lang, b.weekday),
          })}
        >
          <Bars values={s.weekdays} labels={s.weekdays.map((_, i) => weekdayName(lang, i, 'short'))} lang={lang} />
        </Section>
      </div>

      {earned.length > 0 && (
        <Section title={st('stats.badges')}>
          <div className="stats-badges">
            {earned.map((x) => (
              <span key={x.name} className="stats-badge" title={x.why}>
                <span aria-hidden>{x.emoji}</span> {x.name} <span className="muted small">· {x.why}</span>
              </span>
            ))}
          </div>
        </Section>
      )}

      <Section title={st('stats.models')} description={st('stats.modelsCount', { count: s.models.length })}>
        <div className="stats-models">
          {s.models.slice(0, 12).map((m) => {
            const n = m.totals.promptTokens + m.totals.completionTokens
            return (
              <div key={`${m.providerId}:${m.modelId}`}>
                <div className="stats-model-head">
                  <span className="stats-model-name" title={`${m.providerId}/${m.modelId}`}>
                    {m.modelId}
                  </span>
                  <span className="muted small">
                    {tokens(lang, n)} · {st('stats.requests', { count: m.totals.requests })}
                  </span>
                </div>
                <div className="stats-meter">
                  <div style={{ width: `${(n / modelMax) * 100}%` }} />
                </div>
              </div>
            )
          })}
        </div>
      </Section>

      <Section title={st('stats.records')}>
        <table className="usage-table">
          <tbody>
            {s.bestDay && (
              <tr>
                <th>{st('stats.bestDay')}</th>
                <td>
                  {statsDate(lang, s.bestDay.day)} · {tokens(lang, s.bestDay.tokens)}
                </td>
              </tr>
            )}
            {s.topSession && (
              <tr>
                <th>{st('stats.topChat')}</th>
                <td>
                  {view.topChatTitle ? `${view.topChatTitle} · ` : ''}
                  {st('stats.requests', { count: s.topSession.requests })}
                </td>
              </tr>
            )}
            <tr>
              <th>{st('stats.tokens')}</th>
              <td>
                {st('stats.tokensValue', {
                  total: tokens(lang, t.promptTokens + t.completionTokens),
                  input: tokens(lang, t.promptTokens),
                  output: tokens(lang, t.completionTokens),
                })}
              </td>
            </tr>
          </tbody>
        </table>
      </Section>
    </div>
  )
}
