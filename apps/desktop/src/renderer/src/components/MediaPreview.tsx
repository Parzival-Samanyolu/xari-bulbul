import { useState } from 'react'
import { mediaUrl } from '../../../shared/ipc'
import { api } from '../lib/api'
import { useFormat, useT } from '../lib/i18n'

export interface MediaView {
  media: 'image' | 'audio' | 'video'
  path: string
  bytes: number
  model: string
  provider: string
  cost: number | null
  seconds?: number
}

/** "1.2 MB · 8 s · sora-2 · OpenAI · ~$0.80" */
export function useMediaFacts() {
  const fmt = useFormat()
  return (m: Pick<MediaView, 'bytes' | 'model' | 'provider' | 'cost' | 'seconds'>) =>
    [fmt.bytes(m.bytes), m.seconds ? `${fmt.num(m.seconds)} s` : '', m.model, m.provider, m.cost != null ? (m.cost < 0.01 ? '<$0.01' : `~$${m.cost.toFixed(2)}`) : ''].filter(Boolean).join(' · ')
}

/** A made picture, sound or video, with buttons to open it or show it in its folder. */
export function MediaPreview({ view, compact, children }: { view: MediaView; compact?: boolean; children?: React.ReactNode }) {
  const { t } = useT()
  const facts = useMediaFacts()
  const [broken, setBroken] = useState(false)
  const src = mediaUrl(view.path)
  const name = view.path.split(/[\\/]/).pop() ?? view.path
  return (
    <figure className={`media-preview is-${view.media}${compact ? ' compact' : ''}`}>
      {broken ? (
        <div className="media-missing muted small">{t('media.missing')}</div>
      ) : view.media === 'image' ? (
        <button className="media-image" onClick={() => api.app.openPath(view.path)} title={t('media.open')}>
          <img src={src} alt={name} onError={() => setBroken(true)} />
        </button>
      ) : view.media === 'audio' ? (
        <audio controls preload="metadata" src={src} onError={() => setBroken(true)} aria-label={name} />
      ) : (
        <video controls preload="metadata" src={src} onError={() => setBroken(true)} aria-label={name} />
      )}
      <figcaption>
        <span className="media-name ellipsis" title={view.path}>
          {name}
        </span>
        <span className="muted small ellipsis">{facts(view)}</span>
        <span className="media-actions">
          <button className="link small" onClick={() => api.app.openPath(view.path)}>
            {t('media.open')}
          </button>
          <button className="link small" onClick={() => api.app.showItem(view.path)}>
            {t('media.showInFolder')}
          </button>
          {children}
        </span>
      </figcaption>
    </figure>
  )
}
