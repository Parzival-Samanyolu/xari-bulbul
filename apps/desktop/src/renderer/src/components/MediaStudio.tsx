import { useEffect, useMemo, useRef, useState } from 'react'
import { estimateCost, MEDIA_KINDS, videoSeconds } from '@harness/core/media'
import type { AppState, MediaItem, MediaKind, MediaOptions, MediaQuality, MediaShape } from '../../../shared/ipc'
import { mediaUrl } from '../../../shared/ipc'
import type { MessageKey } from '../../../shared/i18n/catalog'
import { api } from '../lib/api'
import { attachToComposer } from '../lib/attach'
import { useFormat, useT } from '../lib/i18n'
import { MediaPreview } from './MediaPreview'

const KIND_LABEL: Record<MediaKind, MessageKey> = { image: 'media.kind.image', edit: 'media.kind.edit', speech: 'media.kind.speech', video: 'media.kind.video' }
const PROMPT_LABEL: Record<MediaKind, MessageKey> = { image: 'media.prompt.image', edit: 'media.prompt.edit', speech: 'media.prompt.speech', video: 'media.prompt.video' }
const PROMPT_HINT: Record<MediaKind, MessageKey> = { image: 'media.hint.image', edit: 'media.hint.edit', speech: 'media.hint.speech', video: 'media.hint.video' }

interface Props {
  app: AppState
  /** The kind on screen (the sidebar's Media tab can switch it). */
  kind: MediaKind
  onKind: (k: MediaKind) => void
  onClose: () => void
  onSettings: (page: string) => void
  onError: (e: unknown) => void
}

export function MediaStudio({ app, kind, onKind, onClose, onSettings, onError }: Props) {
  const { t } = useT()
  const fmt = useFormat()
  const [options, setOptions] = useState<MediaOptions | null>(null)
  const [items, setItems] = useState<MediaItem[]>([])
  const [providerId, setProviderId] = useState('')
  const [model, setModel] = useState('')
  const [prompt, setPrompt] = useState<Record<MediaKind, string>>({ image: '', edit: '', speech: '', video: '' })
  const [shape, setShape] = useState<MediaShape>('square')
  const [quality, setQuality] = useState<MediaQuality | null>(null)
  const [transparent, setTransparent] = useState(false)
  const [voice, setVoice] = useState('')
  const [style, setStyle] = useState('')
  const [seconds, setSeconds] = useState<number | null>(null)
  const [inputs, setInputs] = useState<{ path: string; name: string }[]>([])
  const [run, setRun] = useState<{ id: string; text: string } | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [saved, setSaved] = useState<{ id: string; path: string } | null>(null)
  const runRef = useRef<string | null>(null)

  const refresh = () => Promise.all([api.media.options(), api.media.list()]).then(([o, l]) => (setOptions(o), setItems(l)), onError)
  // Keys may have been added since the tab opened.
  useEffect(() => {
    void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.ready])
  useEffect(
    () =>
      api.onEvent((e) => {
        if (e.type === 'media_progress' && e.runId === runRef.current) setRun({ id: e.runId, text: e.text })
      }),
    [],
  )
  useEffect(() => () => void (runRef.current && api.media.cancel(runRef.current)), [])

  const targets = options?.kinds[kind] ?? []
  const target = targets.find((x) => x.providerId === providerId) ?? targets[0]
  const chosenModel = target && target.models.includes(model) ? model : (target?.model ?? '')
  const q = quality ?? options?.defaults.quality ?? 'medium'
  const secs = seconds ?? options?.defaults.videoSeconds ?? 8
  const text = prompt[kind]
  const videoShape = shape === 'portrait' ? 'portrait' : 'landscape'
  const madeSeconds = target ? videoSeconds({ provider: target.provider, model: chosenModel }, secs) : secs
  const estimate = useMemo(() => {
    if (!target) return null
    const job =
      kind === 'speech'
        ? { kind, text: text || ' ' }
        : kind === 'video'
          ? { kind, prompt: text, seconds: madeSeconds }
          : kind === 'edit'
            ? { kind, prompt: text, images: [], shape, quality: q }
            : { kind, prompt: text, shape, quality: q }
    return estimateCost({ provider: target.provider, model: chosenModel }, job, { seconds: madeSeconds })
  }, [target, kind, text, chosenModel, shape, q, madeSeconds])

  // A new kind starts with its own provider default and a shape it takes.
  useEffect(() => {
    setProblem(null)
    setProviderId('')
    setModel('')
    setInputs((cur) => (kind === 'video' ? cur.slice(0, 1) : kind === 'edit' ? cur : []))
    if (kind === 'video') setShape((s) => (s === 'square' ? 'landscape' : s))
  }, [kind])
  const pickKind = (k: MediaKind) => onKind(k)

  const addImages = () =>
    api.media.pickImages().then((picked) => setInputs((cur) => [...cur, ...picked.filter((p) => !cur.some((c) => c.path === p.path))].slice(0, kind === 'video' ? 1 : 4)), onError)

  const create = async () => {
    if (!target || !text.trim() || run) return
    if (kind === 'edit' && !inputs.length) return setProblem(t('media.needsImage'))
    if (kind === 'video' && !confirm(t('media.videoConfirm', { seconds: madeSeconds, cost: estimate != null ? `$${estimate.toFixed(2)}` : t('media.costUnknown') }))) return
    const id = `run-${Date.now().toString(36)}`
    runRef.current = id
    setRun({ id, text: t('media.creating') })
    setProblem(null)
    try {
      const item = await api.media.create({
        kind,
        runId: id,
        providerId: target.providerId,
        model: chosenModel,
        prompt: text,
        shape: kind === 'video' ? videoShape : shape,
        quality: q,
        transparent: kind === 'image' && transparent,
        voice: voice || undefined,
        style: style || undefined,
        seconds: secs,
        images: kind === 'edit' || kind === 'video' ? inputs.map((i) => i.path) : undefined,
      })
      setItems((cur) => [item, ...cur.filter((x) => x.id !== item.id)])
    } catch (e) {
      setProblem((e as Error).message.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, ''))
    } finally {
      runRef.current = null
      setRun(null)
    }
  }

  const cancel = () => run && api.media.cancel(run.id)
  const startFrom = (k: MediaKind, item: MediaItem) => {
    pickKind(k)
    // After the kind's reset above has run.
    setTimeout(() => setInputs([{ path: item.file, name: item.file.split(/[\\/]/).pop() ?? item.id }]))
  }
  const useInChat = (item: MediaItem) => {
    attachToComposer({ name: item.file.split(/[\\/]/).pop() ?? 'image.png', path: item.file })
    onClose()
  }
  const saveToProject = (item: MediaItem) =>
    api.media.saveToProject(item.id).then(
      (p) => setSaved({ id: item.id, path: p }),
      (e) => setProblem((e as Error).message.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '')),
    )
  const remove = (item: MediaItem) => confirm(t('media.confirmDelete')) && api.media.remove(item.id).then(setItems, onError)

  const voices = target?.voices ?? []

  return (
    <section className="media-studio" aria-labelledby="media-title">
      <header className="media-head">
        <h1 id="media-title">{t('media.title')}</h1>
        <div className="media-kinds" role="tablist" aria-label={t('media.kinds')}>
          {MEDIA_KINDS.map((k) => (
            <button key={k} role="tab" aria-selected={kind === k} className={`chip ${kind === k ? 'on' : ''}`} onClick={() => pickKind(k)}>
              {t(KIND_LABEL[k])}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <button className="btn ghost" onClick={onClose}>
          {t('media.close')}
        </button>
      </header>

      <div className="media-body">
        <div className="media-form" role="tabpanel">
          {options && !targets.length ? (
            <div className="media-empty">
              <p>{t(kind === 'speech' || kind === 'video' ? 'media.noProvider.av' : 'media.noProvider.image')}</p>
              <button className="btn primary" onClick={() => onSettings('providers.keys')}>
                {t('media.addKey')}
              </button>
            </div>
          ) : (
            <>
              <label className="media-field">
                <span>{t(PROMPT_LABEL[kind])}</span>
                <textarea rows={kind === 'speech' ? 6 : 4} value={text} maxLength={4000} placeholder={t(PROMPT_HINT[kind])} onChange={(e) => setPrompt({ ...prompt, [kind]: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && (e.metaKey || e.ctrlKey) && (e.preventDefault(), void create())} />
              </label>

              {(kind === 'edit' || kind === 'video') && (
                <div className="media-field">
                  <span>{t(kind === 'edit' ? 'media.images' : 'media.startImage')}</span>
                  <div className="media-inputs">
                    {inputs.map((i) => (
                      <span key={i.path} className="media-input" title={i.path}>
                        <img src={mediaUrl(i.path)} alt="" />
                        <span className="ellipsis">{i.name}</span>
                        <button className="link small" aria-label={t('media.removeImage', { name: i.name })} onClick={() => setInputs(inputs.filter((x) => x.path !== i.path))}>
                          ×
                        </button>
                      </span>
                    ))}
                    {inputs.length < (kind === 'video' ? 1 : 4) && (
                      <button className="btn" onClick={addImages}>
                        {t('media.addImage')}
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div className="media-options">
                {targets.length > 1 && (
                  <label>
                    <span>{t('media.provider')}</span>
                    <select value={target?.providerId} onChange={(e) => (setProviderId(e.target.value), setModel(''))}>
                      {targets.map((x) => (
                        <option key={x.providerId} value={x.providerId}>
                          {x.providerName}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {target && (
                  <label>
                    <span>{t('media.model')}</span>
                    <select value={chosenModel} onChange={(e) => setModel(e.target.value)}>
                      {target.models.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {(kind === 'image' || kind === 'edit' || kind === 'video') && (
                  <label>
                    <span>{t('media.shape')}</span>
                    <select value={kind === 'video' ? videoShape : shape} onChange={(e) => setShape(e.target.value as MediaShape)}>
                      {kind !== 'video' && <option value="square">{t('media.shape.square')}</option>}
                      <option value="landscape">{t('media.shape.landscape')}</option>
                      <option value="portrait">{t('media.shape.portrait')}</option>
                    </select>
                  </label>
                )}
                {(kind === 'image' || kind === 'edit') && target?.provider === 'openai' && (
                  <label>
                    <span>{t('media.quality')}</span>
                    <select value={q} onChange={(e) => setQuality(e.target.value as MediaQuality)}>
                      <option value="low">{t('media.quality.low')}</option>
                      <option value="medium">{t('media.quality.medium')}</option>
                      <option value="high">{t('media.quality.high')}</option>
                    </select>
                  </label>
                )}
                {kind === 'image' && target?.provider === 'openai' && (
                  <label className="media-check">
                    <input type="checkbox" checked={transparent} onChange={(e) => setTransparent(e.target.checked)} />
                    <span>{t('media.transparent')}</span>
                  </label>
                )}
                {kind === 'speech' && (
                  <label>
                    <span>{t('media.voice')}</span>
                    <select value={voice} onChange={(e) => setVoice(e.target.value)}>
                      <option value="">{options?.defaults.voice ? t('media.voice.saved', { name: options.defaults.voice }) : t('media.voice.default')}</option>
                      {voices.map((v) => (
                        <option key={v} value={v}>
                          {v}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {kind === 'video' && (
                  <label>
                    <span>{t('media.seconds')}</span>
                    <select value={secs} onChange={(e) => setSeconds(Number(e.target.value))}>
                      {[4, 6, 8, 10, 12].map((n) => (
                        <option key={n} value={n}>
                          {t('media.secondsN', { count: n })}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
              {kind === 'speech' && (
                <label className="media-field">
                  <span>{t('media.style')}</span>
                  <input value={style} maxLength={600} placeholder={t('media.styleHint')} onChange={(e) => setStyle(e.target.value)} />
                </label>
              )}

              <div className="media-go">
                {run ? (
                  <>
                    <button className="btn stop" onClick={cancel}>
                      {t('media.cancel')}
                    </button>
                    <span className="muted small" role="status">
                      {run.text}
                    </span>
                  </>
                ) : (
                  <>
                    <button className="btn primary" disabled={!target || !text.trim()} onClick={() => void create()}>
                      {t('media.create')}
                    </button>
                    <span className="muted small">
                      {estimate != null ? t('media.estimate', { cost: estimate < 0.01 ? '<$0.01' : `$${estimate.toFixed(2)}` }) : t('media.costUnknown')}
                      {kind === 'video' && ` · ${t('media.videoAsks')}`}
                    </span>
                  </>
                )}
              </div>
              {problem && (
                <p className="media-problem danger small" role="alert">
                  {problem}
                </p>
              )}
            </>
          )}
        </div>

        <div className="media-gallery">
          <h2>{t('media.gallery')}</h2>
          {!items.length ? (
            <p className="muted small">{t('media.gallery.empty')}</p>
          ) : (
            <ul>
              {items.map((item) => (
                <li key={item.id}>
                  <MediaPreview view={{ media: item.mediaType.startsWith('image/') ? 'image' : item.mediaType.startsWith('audio/') ? 'audio' : 'video', path: item.file, bytes: item.bytes, model: item.model, provider: item.provider, cost: item.cost, seconds: item.seconds }} compact>
                    {item.mediaType.startsWith('image/') && (
                      <>
                        <button className="link small" onClick={() => startFrom('edit', item)}>
                          {t('media.edit')}
                        </button>
                        <button className="link small" onClick={() => startFrom('video', item)}>
                          {t('media.animate')}
                        </button>
                        {app.session && (
                          <button className="link small" onClick={() => useInChat(item)}>
                            {t('media.useInChat')}
                          </button>
                        )}
                      </>
                    )}
                    {app.workspace && (
                      <button className="link small" onClick={() => saveToProject(item)}>
                        {t('media.saveToProject')}
                      </button>
                    )}
                    <button className="link small danger" onClick={() => remove(item)}>
                      {t('media.delete')}
                    </button>
                  </MediaPreview>
                  <p className="media-prompt small" title={item.prompt}>
                    {item.prompt}
                  </p>
                  <p className="muted small">{fmt.ago(item.createdAt)}</p>
                  {saved?.id === item.id && (
                    <p className="okc small" role="status">
                      {t('media.saved', { path: saved.path })}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  )
}
