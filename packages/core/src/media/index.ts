// Picks the provider and model for a media job from settings and keys, and names output files.

import fs from 'node:fs'
import path from 'node:path'
import { activeAccountKey, type AccountCooldowns } from '../providers/accounts.js'
import type { Settings } from '../settings/schema.js'
import { canMake, MEDIA_MODELS, MEDIA_PROVIDER_ORDER, mediaProviderKind, type MediaKind, type MediaTarget } from './types.js'

export * from './types.js'
export { runMedia, MediaError, modelCandidates, pcmToWav, googleRoot, type MediaCallOptions } from './clients.js'

type KeyGet = (keyId: string) => string | undefined

/** Every enabled provider with a key that can make `kind`, the chosen one first. */
export function mediaTargets(settings: Pick<Settings, 'providers' | 'media'>, kind: MediaKind, getKey: KeyGet, cooldowns?: AccountCooldowns): MediaTarget[] {
  const chosen = settings.media[kind]
  const out: MediaTarget[] = []
  for (const p of settings.providers) {
    const provider = mediaProviderKind(p)
    if (!p.enabled || p.auth !== 'key' || !provider || !canMake(provider, kind)) continue
    const apiKey = activeAccountKey(p, getKey, cooldowns)
    if (!apiKey) continue
    const model = chosen?.providerId === p.id && chosen.modelId.trim() ? chosen.modelId.trim() : MEDIA_MODELS[provider][kind]![0]
    out.push({ provider, providerId: p.id, providerName: p.name, baseUrl: p.baseUrl, headers: p.headers, apiKey, model })
  }
  const rank = (t: MediaTarget) => (t.providerId === chosen?.providerId ? -1 : MEDIA_PROVIDER_ORDER.indexOf(t.provider))
  return out.sort((a, b) => rank(a) - rank(b))
}

/** The provider and model a job of this kind uses, or null when no provider with a key makes it. */
export function pickMediaTarget(settings: Pick<Settings, 'providers' | 'media'>, kind: MediaKind, getKey: KeyGet, cooldowns?: AccountCooldowns): MediaTarget | null {
  return mediaTargets(settings, kind, getKey, cooldowns)[0] ?? null
}

/** A short file name from the prompt: `sunset-over-baku-mh3k2a.png`. */
export function mediaFileName(text: string, ext: string, now = Date.now()): string {
  const words = text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/ı/g, 'i')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .slice(0, 6)
  const stem = words.join('-').slice(0, 48).replace(/-+$/, '') || 'media'
  return `${stem}-${now.toString(36)}${ext}`
}

/** `file` with a number added before the extension until no such file exists. */
export function freePath(file: string): string {
  if (!fs.existsSync(file)) return file
  const ext = path.extname(file)
  const stem = file.slice(0, file.length - ext.length)
  for (let i = 2; ; i++) {
    const next = `${stem}-${i}${ext}`
    if (!fs.existsSync(next)) return next
  }
}
