import { canMake, MEDIA_KINDS, MEDIA_MODELS, MEDIA_PROVIDER_ORDER, mediaProviderKind, mediaVoices, type MediaKind } from '@harness/core/media'
import type { MessageKey } from '../../../../../shared/i18n/catalog'
import { useT } from '../../../lib/i18n'
import { NumberField, Row, Section, Select, TextField, Toggle } from '../../fields'
import type { PageProps } from '../common'

const LABEL: Record<MediaKind, MessageKey> = {
  image: 'settings.media.image',
  edit: 'settings.media.edit',
  speech: 'settings.media.speech',
  video: 'settings.media.video',
}

/** Settings › Media: whether the agent may make media, where files go, and the model for each kind. */
export function MediaPage({ app, save, go }: PageProps) {
  const { t } = useT()
  const m = app.settings.media
  // Providers with a key that make media, in the order the automatic choice tries them.
  const ready = app.settings.providers
    .filter((p) => p.enabled && p.auth === 'key' && app.ready[p.id] && mediaProviderKind(p))
    .sort((a, b) => MEDIA_PROVIDER_ORDER.indexOf(mediaProviderKind(a)!) - MEDIA_PROVIDER_ORDER.indexOf(mediaProviderKind(b)!))

  const modelRow = (kind: MediaKind) => {
    const makers = ready.filter((p) => canMake(mediaProviderKind(p)!, kind))
    const auto = makers[0]
    const chosen = m[kind]
    const options = [
      { value: '', label: auto ? t('settings.media.auto', { name: `${auto.name} · ${MEDIA_MODELS[mediaProviderKind(auto)!][kind]![0]}` }) : t('settings.media.none') },
      ...makers.flatMap((p) => (MEDIA_MODELS[mediaProviderKind(p)!][kind] ?? []).map((model) => ({ value: `${p.id}\n${model}`, label: `${p.name} · ${model}` }))),
    ]
    const value = chosen ? `${chosen.providerId}\n${chosen.modelId}` : ''
    // A model typed into the settings file, or one whose key is gone, stays shown.
    if (chosen && !options.some((o) => o.value === value)) options.push({ value, label: `${chosen.providerId} · ${chosen.modelId}` })
    return (
      <Row key={kind} label={t(LABEL[kind])} hint={kind === 'video' ? t('settings.media.videoHint') : undefined}>
        <Select
          label={t(LABEL[kind])}
          value={value}
          options={options}
          onChange={(v) =>
            save((s) => {
              const [providerId, modelId] = v.split('\n')
              s.media[kind] = v ? { providerId, modelId } : null
              return s
            })
          }
        />
      </Row>
    )
  }

  const speaker = (m.speech && ready.find((p) => p.id === m.speech!.providerId)) || ready.find((p) => canMake(mediaProviderKind(p)!, 'speech'))
  const voices = speaker ? mediaVoices(mediaProviderKind(speaker)!) : []

  return (
    <>
      <Section>
        <Row label={t('settings.media.enabled')} hint={t('settings.media.enabledHint')}>
          <Toggle label={t('settings.media.enabled')} value={m.enabled} onChange={(x) => save((s) => ((s.media.enabled = x), s))} />
        </Row>
        <Row label={t('settings.media.folder')} hint={t('settings.media.folderHint')}>
          <TextField label={t('settings.media.folder')} mono value={m.folder} placeholder="media" onChange={(x) => save((s) => ((s.media.folder = x.trim() || 'media'), s))} />
        </Row>
      </Section>
      <Section
        title={t('settings.media.models')}
        description={
          ready.length ? (
            t('settings.media.modelsHint')
          ) : (
            <>
              {t('settings.media.noKeys')}{' '}
              <button className="link small" onClick={() => go('providers.keys')}>
                {t('settings.media.addKey')}
              </button>
            </>
          )
        }
      >
        {MEDIA_KINDS.map(modelRow)}
      </Section>
      <Section title={t('settings.media.defaults')}>
        <Row label={t('settings.media.quality')} hint={t('settings.media.qualityHint')}>
          <Select
            label={t('settings.media.quality')}
            value={m.quality}
            options={[
              { value: 'low', label: t('media.quality.low') },
              { value: 'medium', label: t('media.quality.medium') },
              { value: 'high', label: t('media.quality.high') },
            ]}
            onChange={(x) => save((s) => ((s.media.quality = x), s))}
          />
        </Row>
        <Row label={t('settings.media.voice')}>
          <Select
            label={t('settings.media.voice')}
            value={m.voice}
            options={[{ value: '', label: t('media.voice.default') }, ...(m.voice && !voices.includes(m.voice) ? [{ value: m.voice, label: m.voice }] : []), ...voices.map((v) => ({ value: v, label: v }))]}
            onChange={(x) => save((s) => ((s.media.voice = x), s))}
          />
        </Row>
        <Row label={t('settings.media.videoSeconds')} hint={t('settings.media.videoSecondsHint')}>
          <NumberField label={t('settings.media.videoSeconds')} value={m.videoSeconds} min={4} max={12} step={1} suffix="s" onChange={(x) => x != null && save((s) => ((s.media.videoSeconds = x), s))} />
        </Row>
      </Section>
    </>
  )
}
