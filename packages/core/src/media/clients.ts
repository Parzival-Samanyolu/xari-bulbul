// The media APIs: OpenAI (Images, Audio, Videos), Google AI Studio (Imagen, Gemini image and
// speech, Veo) and OpenRouter (image models through chat completions). Each call returns the
// file's bytes; saving is the caller's job.

import { imageFromChat } from '../bots/avatar-gen.js'
import { openaiSpeech } from '../voice/openai-tts.js'
import { estimateCost, MEDIA_MODELS, videoSeconds, type MediaInput, type MediaJob, type MediaKind, type MediaOutput, type MediaShape, type MediaTarget } from './types.js'

export interface MediaCallOptions {
  signal?: AbortSignal
  fetch?: typeof fetch
  /** Progress text for long jobs (video). */
  progress?(text: string): void
  /** How often a video job is checked; 10 s by default. */
  pollMs?: number
  /** How long a video job may take; 20 minutes by default. */
  timeoutMs?: number
}

/** A failed media request, with the provider's message. */
export class MediaError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'MediaError'
  }
}

async function errorText(res: Response): Promise<string> {
  const raw = await res.text().catch(() => '')
  try {
    const j = JSON.parse(raw) as { error?: { message?: string } | string; message?: string }
    const m = typeof j.error === 'string' ? j.error : (j.error?.message ?? j.message)
    if (m) return m
  } catch {
    /* not JSON */
  }
  return raw.slice(0, 300) || res.statusText || `HTTP ${res.status}`
}

async function failed(res: Response, who: string): Promise<MediaError> {
  const text = await errorText(res)
  if (res.status === 401 || res.status === 403) return new MediaError(`${who} refused the API key: ${text}`, res.status)
  if (res.status === 429) return new MediaError(`${who} is rate limiting or out of quota: ${text}`, res.status)
  return new MediaError(`${who}: ${text}`, res.status)
}

/** A model that doesn't exist (any more): the next default is tried. */
function missingModel(e: unknown): boolean {
  if (!(e instanceof MediaError)) return false
  return e.status === 404 || (e.status === 400 && /model/i.test(e.message) && /(not found|not exist|does not exist|invalid model|unknown|unsupported|not supported|retired)/i.test(e.message))
}

/** The chosen model, then (when it is one of ours) the defaults after it. */
export function modelCandidates(target: Pick<MediaTarget, 'provider' | 'model'>, kind: MediaKind): string[] {
  const list = MEDIA_MODELS[target.provider][kind] ?? []
  const at = list.indexOf(target.model)
  return at >= 0 ? list.slice(at) : [target.model]
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'))
const blob = (i: MediaInput) => new Blob([unb64(i.base64)], { type: i.mediaType })

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('Interrupted'))
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(signal?.reason ?? new Error('Interrupted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function download(f: typeof fetch, url: string, headers: Record<string, string>, signal: AbortSignal | undefined, what: string): Promise<{ bytes: Uint8Array; mediaType: string }> {
  if (!/^https:\/\//.test(url)) throw new MediaError(`The provider returned the ${what} in an unknown format.`)
  const res = await f(url, { headers, signal })
  if (!res.ok) throw new MediaError(`Couldn't download the ${what} (${res.status}).`, res.status)
  return { bytes: new Uint8Array(await res.arrayBuffer()), mediaType: res.headers.get('content-type')?.split(';')[0].trim() || '' }
}

const DATA_URL = /^data:([\w./+-]+);base64,(.+)$/s

/** Runs the job with the target's provider. Throws a readable MediaError. */
export async function runMedia(target: MediaTarget, job: MediaJob, opts: MediaCallOptions = {}): Promise<MediaOutput> {
  let last: unknown = new MediaError('No model answered.')
  for (const model of modelCandidates(target, job.kind)) {
    try {
      const t = { ...target, model }
      if (target.provider === 'openai') return await openai(t, job, opts)
      if (target.provider === 'google') return await google(t, job, opts)
      return await openrouter(t, job, opts)
    } catch (e) {
      last = e
      if (!missingModel(e)) throw e
    }
  }
  throw last
}

// ---------- OpenAI ----------

const OPENAI_SIZE: Record<MediaShape, string> = { square: '1024x1024', landscape: '1536x1024', portrait: '1024x1536' }

async function openai(t: MediaTarget, job: MediaJob, o: MediaCallOptions): Promise<MediaOutput> {
  const f = o.fetch ?? fetch
  const base = t.baseUrl.replace(/\/+$/, '')
  const auth = { ...t.headers, authorization: `Bearer ${t.apiKey}` }
  const who = t.providerName

  if (job.kind === 'speech') {
    const bytes = await openaiSpeech(
      { provider: { baseUrl: t.baseUrl, headers: t.headers ?? {} }, apiKey: t.apiKey, model: t.model, voice: job.voice, text: job.text, instructions: job.style },
      { signal: o.signal, fetch: f },
    ).catch((e: Error) => {
      const status = Number(/\((\d{3})\)/.exec(e.message)?.[1]) || undefined
      throw new MediaError(`${who}: ${e.message}`, status)
    })
    return { bytes, mediaType: 'audio/mpeg', model: t.model, cost: estimateCost(t, job) }
  }

  if (job.kind === 'image' || job.kind === 'edit') {
    const size = OPENAI_SIZE[job.shape ?? 'square']
    const quality = job.quality ?? 'medium'
    let res: Response
    if (job.kind === 'image') {
      res = await f(`${base}/images/generations`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        signal: o.signal,
        body: JSON.stringify({ model: t.model, prompt: job.prompt, n: 1, size, quality, output_format: 'png', ...(job.transparent && { background: 'transparent' }) }),
      })
    } else {
      const form = new FormData()
      form.set('model', t.model)
      form.set('prompt', job.prompt)
      form.set('size', size)
      form.set('quality', quality)
      const field = job.images.length > 1 ? 'image[]' : 'image'
      for (const img of job.images) form.append(field, blob(img), img.name)
      if (job.mask) form.set('mask', blob(job.mask), job.mask.name)
      res = await f(`${base}/images/edits`, { method: 'POST', headers: auth, signal: o.signal, body: form })
    }
    if (!res.ok) throw await failed(res, who)
    const body = (await res.json()) as { data?: { b64_json?: string; url?: string }[] }
    const item = body.data?.[0]
    if (item?.b64_json) return { bytes: unb64(item.b64_json), mediaType: 'image/png', model: t.model, cost: estimateCost(t, job) }
    if (item?.url) {
      const d = await download(f, item.url, {}, o.signal, 'image')
      return { bytes: d.bytes, mediaType: d.mediaType || 'image/png', model: t.model, cost: estimateCost(t, job) }
    }
    throw new MediaError(`${who} returned no image.`)
  }

  // Video: create a job, check it until it's done, then fetch the file.
  const seconds = videoSeconds(t, job.seconds)
  const form = new FormData()
  form.set('model', t.model)
  form.set('prompt', job.prompt)
  form.set('seconds', String(seconds))
  form.set('size', job.shape === 'portrait' ? '720x1280' : '1280x720')
  if (job.image) form.set('input_reference', blob(job.image), job.image.name)
  const res = await f(`${base}/videos`, { method: 'POST', headers: auth, signal: o.signal, body: form })
  if (!res.ok) throw await failed(res, who)
  let video = (await res.json()) as { id?: string; status?: string; progress?: number; error?: { message?: string } }
  const id = video.id
  if (!id) throw new MediaError(`${who} didn't start the video.`)
  const deadline = Date.now() + (o.timeoutMs ?? 20 * 60_000)
  while (video.status !== 'completed') {
    if (video.status === 'failed') throw new MediaError(`${who} couldn't make the video: ${video.error?.message ?? 'no reason given'}`)
    if (Date.now() > deadline) throw new MediaError(`The video took too long (job ${id}).`)
    o.progress?.(`Making the video with ${t.model}… ${video.progress != null ? `${Math.round(video.progress)}%` : (video.status ?? 'queued')}`)
    await sleep(o.pollMs ?? 10_000, o.signal)
    const r = await f(`${base}/videos/${encodeURIComponent(id)}`, { headers: auth, signal: o.signal })
    if (!r.ok) throw await failed(r, who)
    video = (await r.json()) as typeof video
  }
  const content = await f(`${base}/videos/${encodeURIComponent(id)}/content`, { headers: auth, signal: o.signal })
  if (!content.ok) throw await failed(content, who)
  const bytes = new Uint8Array(await content.arrayBuffer())
  return { bytes, mediaType: 'video/mp4', model: t.model, seconds, cost: estimateCost(t, job, { seconds }) }
}

// ---------- Google AI Studio ----------

const ASPECT: Record<MediaShape, string> = { square: '1:1', landscape: '16:9', portrait: '9:16' }

/** The native Gemini API root, from the OpenAI-compatible address the provider is set up with. */
export function googleRoot(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/openai$/, '')
}

interface GeminiPart {
  text?: string
  inlineData?: { mimeType?: string; data?: string }
  inline_data?: { mime_type?: string; data?: string }
}

function geminiParts(body: unknown): { parts: GeminiPart[]; reason?: string } {
  const b = body as { candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: string }[]; promptFeedback?: { blockReason?: string } }
  const c = b.candidates?.[0]
  return { parts: c?.content?.parts ?? [], reason: b.promptFeedback?.blockReason ?? c?.finishReason }
}

function inline(p: GeminiPart): { mediaType: string; data: string } | null {
  const d = p.inlineData ?? (p.inline_data && { mimeType: p.inline_data.mime_type, data: p.inline_data.data })
  return d?.data ? { mediaType: d.mimeType ?? '', data: d.data } : null
}

/** 16-bit little-endian PCM (what Gemini speech returns) → a WAV file. */
export function pcmToWav(pcm: Uint8Array, sampleRate = 24_000, channels = 1): Uint8Array {
  const out = new Uint8Array(44 + pcm.length)
  const v = new DataView(out.buffer)
  const ascii = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i))
  }
  ascii(0, 'RIFF')
  v.setUint32(4, 36 + pcm.length, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true)
  v.setUint16(22, channels, true)
  v.setUint32(24, sampleRate, true)
  v.setUint32(28, sampleRate * channels * 2, true)
  v.setUint16(32, channels * 2, true)
  v.setUint16(34, 16, true)
  ascii(36, 'data')
  v.setUint32(40, pcm.length, true)
  out.set(pcm, 44)
  return out
}

async function google(t: MediaTarget, job: MediaJob, o: MediaCallOptions): Promise<MediaOutput> {
  const f = o.fetch ?? fetch
  const root = googleRoot(t.baseUrl)
  const headers = { ...t.headers, 'x-goog-api-key': t.apiKey }
  const json = { ...headers, 'content-type': 'application/json' }
  const who = t.providerName
  const post = async (url: string, body: unknown) => {
    const res = await f(url, { method: 'POST', headers: json, signal: o.signal, body: JSON.stringify(body) })
    if (!res.ok) throw await failed(res, who)
    return (await res.json()) as unknown
  }
  const model = `${root}/models/${encodeURIComponent(t.model)}`

  if (job.kind === 'image' && /^imagen/.test(t.model)) {
    const body = (await post(`${model}:predict`, { instances: [{ prompt: job.prompt }], parameters: { sampleCount: 1, aspectRatio: ASPECT[job.shape ?? 'square'] } })) as {
      predictions?: { bytesBase64Encoded?: string; mimeType?: string; raiFilteredReason?: string }[]
    }
    const p = body.predictions?.find((x) => x.bytesBase64Encoded)
    if (!p) throw new MediaError(`${who} returned no image${body.predictions?.[0]?.raiFilteredReason ? `: ${body.predictions[0].raiFilteredReason}` : ' (the prompt may have been filtered)'}.`)
    return { bytes: unb64(p.bytesBase64Encoded!), mediaType: p.mimeType || 'image/png', model: t.model, cost: estimateCost(t, job) }
  }

  if (job.kind === 'image' || job.kind === 'edit') {
    const images = job.kind === 'edit' ? job.images : []
    const parts = [...images.map((i) => ({ inline_data: { mime_type: i.mediaType, data: i.base64 } })), { text: job.prompt }]
    const generationConfig: Record<string, unknown> = { responseModalities: ['TEXT', 'IMAGE'] }
    if (job.shape) generationConfig.imageConfig = { aspectRatio: ASPECT[job.shape] }
    const body = await post(`${model}:generateContent`, { contents: [{ role: 'user', parts }], generationConfig })
    const { parts: out, reason } = geminiParts(body)
    const img = out.map(inline).find((x) => x && /^image\//.test(x.mediaType))
    const note = out.map((p) => p.text ?? '').join('').trim() || undefined
    if (!img) throw new MediaError(`${t.model} answered without an image${note ? `: ${note.slice(0, 300)}` : reason ? ` (${reason})` : ''}.`)
    return { bytes: unb64(img.data), mediaType: img.mediaType, model: t.model, cost: estimateCost(t, job), note }
  }

  if (job.kind === 'speech') {
    const text = job.style?.trim() ? `${job.style.trim()}:\n${job.text}` : job.text
    const body = await post(`${model}:generateContent`, {
      contents: [{ parts: [{ text }] }],
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: job.voice?.trim() || 'Kore' } } } },
    })
    const { parts, reason } = geminiParts(body)
    const audio = parts.map(inline).find((x) => x && /^audio\//.test(x.mediaType))
    if (!audio) throw new MediaError(`${t.model} returned no audio${reason ? ` (${reason})` : ''}.`)
    const raw = unb64(audio.data)
    if (/wav|mpeg|mp3/i.test(audio.mediaType)) return { bytes: raw, mediaType: /wav/i.test(audio.mediaType) ? 'audio/wav' : 'audio/mpeg', model: t.model, cost: null }
    const rate = Number(/rate=(\d+)/.exec(audio.mediaType)?.[1]) || 24_000
    return { bytes: pcmToWav(raw, rate), mediaType: 'audio/wav', model: t.model, cost: null, seconds: Math.round((raw.length / 2 / rate) * 10) / 10 }
  }

  // Veo: a long-running operation, checked until done; the video is a file link that needs the key.
  const seconds = videoSeconds(t, job.seconds)
  const instance: Record<string, unknown> = { prompt: job.prompt }
  if (job.image) instance.image = { bytesBase64Encoded: job.image.base64, mimeType: job.image.mediaType }
  const parameters: Record<string, unknown> = { aspectRatio: job.shape === 'portrait' ? '9:16' : '16:9' }
  // Veo 3.0 makes 8-second clips only; the others take a length.
  if (!/^veo-3\.0/.test(t.model)) parameters.durationSeconds = seconds
  let op = (await post(`${model}:predictLongRunning`, { instances: [instance], parameters })) as VeoOperation
  const opName = op.name
  if (!opName) throw new MediaError(`${who} didn't start the video.`)
  const deadline = Date.now() + (o.timeoutMs ?? 20 * 60_000)
  const started = Date.now()
  while (!op.done) {
    if (Date.now() > deadline) throw new MediaError(`The video took too long (${opName}).`)
    o.progress?.(`Making the video with ${t.model}… ${Math.round((Date.now() - started) / 1000)} s`)
    await sleep(o.pollMs ?? 10_000, o.signal)
    const r = await f(`${root}/${opName.replace(/^\/+/, '')}`, { headers, signal: o.signal })
    if (!r.ok) throw await failed(r, who)
    op = (await r.json()) as VeoOperation
  }
  if (op.error) throw new MediaError(`${who} couldn't make the video: ${op.error.message ?? 'no reason given'}`)
  const res = op.response?.generateVideoResponse ?? op.response
  const sample = res?.generatedSamples?.[0] ?? res?.generatedVideos?.[0]
  const uri = sample?.video?.uri
  if (!uri) {
    const why = res?.raiMediaFilteredReasons?.join(' ')
    throw new MediaError(`${who} returned no video${why ? `: ${why}` : ' (the prompt may have been filtered)'}.`)
  }
  const d = await download(f, uri, headers, o.signal, 'video')
  const made = /^veo-3\.0/.test(t.model) ? 8 : seconds
  return { bytes: d.bytes, mediaType: /^video\//.test(d.mediaType) ? d.mediaType : 'video/mp4', model: t.model, seconds: made, cost: estimateCost(t, job, { seconds: made }) }
}

interface VeoResponse {
  generatedSamples?: { video?: { uri?: string } }[]
  generatedVideos?: { video?: { uri?: string } }[]
  raiMediaFilteredReasons?: string[]
}
interface VeoOperation {
  name?: string
  done?: boolean
  error?: { message?: string }
  response?: VeoResponse & { generateVideoResponse?: VeoResponse }
}

// ---------- OpenRouter ----------

async function openrouter(t: MediaTarget, job: MediaJob, o: MediaCallOptions): Promise<MediaOutput> {
  if (job.kind !== 'image' && job.kind !== 'edit') throw new MediaError(`${t.providerName} can't make ${job.kind === 'speech' ? 'speech' : 'video'}. Choose OpenAI or Google AI Studio in Settings › Media.`)
  const f = o.fetch ?? fetch
  const base = t.baseUrl.replace(/\/+$/, '')
  const content =
    job.kind === 'edit'
      ? [{ type: 'text', text: job.prompt }, ...job.images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mediaType};base64,${i.base64}` } }))]
      : job.prompt
  const res = await f(`${base}/chat/completions`, {
    method: 'POST',
    headers: { ...t.headers, 'content-type': 'application/json', authorization: `Bearer ${t.apiKey}` },
    signal: o.signal,
    body: JSON.stringify({
      model: t.model,
      modalities: ['image', 'text'],
      messages: [{ role: 'user', content }],
      ...(job.shape && { image_config: { aspect_ratio: ASPECT[job.shape] } }),
      usage: { include: true },
    }),
  })
  if (!res.ok) throw await failed(res, t.providerName)
  const body = (await res.json()) as { choices?: { message?: { content?: unknown } }[]; usage?: { cost?: number } }
  const url = imageFromChat(body)
  const text = body.choices?.[0]?.message?.content
  const note = typeof text === 'string' && text.trim() ? text.trim() : undefined
  if (!url) throw new MediaError(`${t.model} answered without an image${note ? `: ${note.slice(0, 300)}` : ''}. Try again, or change the prompt.`)
  const cost = typeof body.usage?.cost === 'number' ? body.usage.cost : estimateCost(t, job)
  const m = DATA_URL.exec(url)
  if (m) return { bytes: unb64(m[2]), mediaType: m[1], model: t.model, cost, note }
  const d = await download(f, url, {}, o.signal, 'image')
  return { bytes: d.bytes, mediaType: d.mediaType || 'image/png', model: t.model, cost, note }
}

export { b64 as toBase64 }
