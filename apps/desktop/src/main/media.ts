import fs from 'node:fs'
import path from 'node:path'
import {
  extFor,
  freePath,
  IMAGE_TYPES,
  MEDIA_EXT,
  MEDIA_KINDS,
  MEDIA_MODELS,
  mediaClass,
  mediaFileName,
  mediaTargets,
  mediaVoices,
  runMedia,
  type AccountCooldowns,
  type MediaInput,
  type MediaJob,
  type MediaKind,
  type Settings,
  type UsageRecord,
} from '@harness/core'
import type { MediaCreateRequest, MediaItem, MediaOptions } from '../shared/ipc'
import { AppError } from './i18n'

/** Pictures, speech and videos made in the Media tab, kept in `<data>/media` with an index. */
export class MediaStudio {
  private items: MediaItem[]
  private readonly runs = new Map<string, AbortController>()
  /** Pictures picked from outside the gallery this run; the page may show them. */
  private readonly picked = new Set<string>()

  constructor(
    private readonly dir: string,
    private readonly deps: {
      settings: () => Settings
      key: (keyId: string) => string | undefined
      cooldowns?: AccountCooldowns
      record: (r: UsageRecord) => void
      progress: (runId: string, text: string) => void
      fetch?: typeof fetch
      pollMs?: number
    },
  ) {
    this.items = this.load()
  }

  private get indexFile() {
    return path.join(this.dir, 'index.json')
  }

  private load(): MediaItem[] {
    try {
      const raw = JSON.parse(fs.readFileSync(this.indexFile, 'utf8')) as MediaItem[]
      return Array.isArray(raw) ? raw.filter((i) => i && typeof i.file === 'string' && fs.existsSync(i.file)) : []
    } catch {
      return []
    }
  }

  private save() {
    fs.mkdirSync(this.dir, { recursive: true })
    fs.writeFileSync(this.indexFile, JSON.stringify(this.items, null, 1))
  }

  /** What each kind can be made with now: providers with a key, their models and voices. Keys stay here. */
  options(): MediaOptions {
    const settings = this.deps.settings()
    const out = {} as MediaOptions['kinds']
    for (const kind of MEDIA_KINDS) {
      out[kind] = mediaTargets(settings, kind, this.deps.key, this.deps.cooldowns).map((t) => ({
        providerId: t.providerId,
        providerName: t.providerName,
        provider: t.provider,
        model: t.model,
        models: [...new Set([t.model, ...(MEDIA_MODELS[t.provider][kind] ?? [])])],
        voices: kind === 'speech' ? [...mediaVoices(t.provider)] : [],
      }))
    }
    return { kinds: out, defaults: { voice: settings.media.voice, quality: settings.media.quality, videoSeconds: settings.media.videoSeconds } }
  }

  list(): MediaItem[] {
    return this.items
  }

  /** Whether the page may load this file: one made here or picked this run. */
  owns(file: string): boolean {
    const abs = path.resolve(file)
    const rel = path.relative(this.dir, abs)
    return (!rel.startsWith('..') && !path.isAbsolute(rel)) || this.picked.has(abs)
  }

  /** Remembers pictures the user picked as inputs, so the page can show them. */
  allowPicked(files: string[]): { path: string; name: string }[] {
    return files
      .filter((f) => IMAGE_TYPES[path.extname(f).toLowerCase()] && IMAGE_TYPES[path.extname(f).toLowerCase()] !== 'image/gif')
      .map((f) => {
        const abs = path.resolve(f)
        this.picked.add(abs)
        return { path: abs, name: path.basename(abs) }
      })
  }

  private readImage(file: string): MediaInput {
    const abs = path.resolve(file)
    const mediaType = IMAGE_TYPES[path.extname(abs).toLowerCase()]
    if (!mediaType || !this.owns(abs)) throw new AppError('main.error.mediaInput', { name: path.basename(abs) })
    const data = fs.readFileSync(abs)
    if (data.length > 20 * 1024 * 1024) throw new AppError('main.error.mediaInput', { name: path.basename(abs) })
    return { name: path.basename(abs), mediaType, base64: data.toString('base64') }
  }

  async create(req: MediaCreateRequest): Promise<MediaItem> {
    const kind = req?.kind
    if (!MEDIA_KINDS.includes(kind)) throw new AppError('main.error.mediaKind')
    const text = String(req.prompt ?? '').trim().slice(0, 4000)
    if (!text) throw new AppError('main.error.mediaPrompt')
    const settings = this.deps.settings()
    const targets = mediaTargets(settings, kind, this.deps.key, this.deps.cooldowns)
    const base = (req.providerId && targets.find((t) => t.providerId === req.providerId)) || targets[0]
    if (!base) throw new AppError('main.error.mediaNoProvider')
    const target = { ...base, model: typeof req.model === 'string' && req.model.trim() ? req.model.trim().slice(0, 200) : base.model }
    const images = (Array.isArray(req.images) ? req.images : []).slice(0, 4).map((f) => this.readImage(String(f)))
    const shape = req.shape === 'landscape' || req.shape === 'portrait' || req.shape === 'square' ? req.shape : undefined
    const quality = req.quality === 'low' || req.quality === 'medium' || req.quality === 'high' ? req.quality : settings.media.quality
    let job: MediaJob
    if (kind === 'image') job = { kind, prompt: text, shape: shape ?? 'square', quality, transparent: !!req.transparent }
    else if (kind === 'edit') {
      if (!images.length) throw new AppError('main.error.mediaNeedsImage')
      job = { kind, prompt: text, images, shape, quality }
    } else if (kind === 'speech') job = { kind, text, voice: String(req.voice ?? settings.media.voice ?? '').trim().slice(0, 60) || undefined, style: String(req.style ?? '').trim().slice(0, 600) || undefined }
    else job = { kind, prompt: text, image: images[0], seconds: Number(req.seconds) || settings.media.videoSeconds, shape: shape === 'portrait' ? 'portrait' : 'landscape' }

    const runId = typeof req.runId === 'string' && req.runId ? req.runId.slice(0, 64) : `run-${Date.now()}`
    const ac = new AbortController()
    this.runs.set(runId, ac)
    try {
      const out = await runMedia(target, job, { signal: ac.signal, fetch: this.deps.fetch, pollMs: this.deps.pollMs, progress: (t) => this.deps.progress(runId, t) })
      this.deps.record({ ts: Date.now(), sessionId: 'media', providerId: target.providerId, modelId: out.model, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: out.cost })
      fs.mkdirSync(this.dir, { recursive: true })
      const file = freePath(path.join(this.dir, mediaFileName(text, extFor(out.mediaType))))
      fs.writeFileSync(file, out.bytes)
      const item: MediaItem = {
        id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        kind,
        prompt: text,
        file,
        mediaType: out.mediaType,
        bytes: out.bytes.length,
        provider: target.providerName,
        model: out.model,
        cost: out.cost,
        ...(out.seconds && { seconds: out.seconds }),
        ...(out.note && { note: out.note.slice(0, 1000) }),
        createdAt: Date.now(),
      }
      this.items = [item, ...this.items].slice(0, 500)
      this.save()
      return item
    } catch (e) {
      if (ac.signal.aborted) throw new AppError('main.error.mediaCancelled')
      throw e
    } finally {
      this.runs.delete(runId)
    }
  }

  cancel(runId: string): void {
    this.runs.get(runId)?.abort(new Error('Cancelled'))
  }

  remove(id: string): MediaItem[] {
    const item = this.items.find((i) => i.id === id)
    if (!item) return this.items
    this.items = this.items.filter((i) => i.id !== id)
    if (this.owns(item.file)) fs.rmSync(item.file, { force: true })
    this.save()
    return this.items
  }

  /** Copies an item into a folder (the project's media folder); returns the new path. */
  copyTo(id: string, folder: string): string {
    const item = this.items.find((i) => i.id === id)
    if (!item || !fs.existsSync(item.file)) throw new AppError('main.error.mediaGone')
    fs.mkdirSync(folder, { recursive: true })
    const target = freePath(path.join(folder, path.basename(item.file)))
    fs.copyFileSync(item.file, target)
    return target
  }

  get(id: string): MediaItem | undefined {
    return this.items.find((i) => i.id === id)
  }

  dispose() {
    for (const ac of this.runs.values()) ac.abort(new Error('Closing'))
  }
}

/** Files the media protocol serves: known media types only. */
export function isMediaFile(file: string): boolean {
  const ext = path.extname(file).toLowerCase()
  return Object.values(MEDIA_EXT).includes(ext) && !!mediaClass(Object.entries(MEDIA_EXT).find(([, e]) => e === ext)?.[0] ?? '')
}
