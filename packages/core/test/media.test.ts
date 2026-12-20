import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Agent, type AgentEvent } from '../src/loop/agent.js'
import { estimateCost, extFor, mediaFileName, mediaProviderKind, mediaTargets, modelCandidates, pcmToWav, pickMediaTarget, runMedia, videoSeconds, type MediaTarget } from '../src/media/index.js'
import { Permissions } from '../src/permissions/permissions.js'
import { ProviderRegistry } from '../src/providers/registry.js'
import type { StreamEvent } from '../src/providers/types.js'
import { newSession } from '../src/sessions/store.js'
import { defaultSettings } from '../src/settings/schema.js'
import { builtinTools } from '../src/tools/index.js'
import { editImageTool, generateImageTool, generateSpeechTool, generateVideoTool } from '../src/tools/media.js'
import type { MediaAccess } from '../src/tools/types.js'
import { UsageTracker } from '../src/usage/tracker.js'
import { ctx, MockProvider, tmpDir } from './helpers.js'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const MP4 = Buffer.from('fake-mp4-bytes')

interface Seen {
  url: string
  method: string
  headers: Record<string, string>
  body: unknown
}

/** A fetch that answers from a list of handlers and records each request. */
function fakeFetch(handler: (url: string, init: RequestInit, n: number) => Response | Promise<Response>) {
  const seen: Seen[] = []
  const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input)
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]))
    let body: unknown = init.body
    if (typeof body === 'string') body = JSON.parse(body)
    else if (body instanceof FormData) body = Object.fromEntries([...body.keys()].map((k) => [k, body instanceof FormData ? body.getAll(k).map((v) => (typeof v === 'string' ? v : `<file ${(v as File).name} ${(v as File).type}>`)) : []]))
    seen.push({ url, method: init.method ?? 'GET', headers, body })
    return handler(url, init, seen.length - 1)
  }) as typeof fetch
  return { f, seen }
}

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } })

const target = (provider: MediaTarget['provider'], model: string): MediaTarget => ({
  provider,
  providerId: provider,
  providerName: provider === 'google' ? 'Google AI Studio' : provider === 'openai' ? 'OpenAI' : 'OpenRouter',
  baseUrl: provider === 'openai' ? 'https://api.openai.com/v1' : provider === 'google' ? 'https://generativelanguage.googleapis.com/v1beta/openai' : 'https://openrouter.ai/api/v1',
  apiKey: 'sk-test',
  model,
})

describe('media providers and models', () => {
  it('knows which providers make media, from their address', () => {
    expect(mediaProviderKind({ baseUrl: 'https://api.openai.com/v1', api: 'openai' })).toBe('openai')
    expect(mediaProviderKind({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', api: 'openai' })).toBe('google')
    expect(mediaProviderKind({ baseUrl: 'https://openrouter.ai/api/v1', api: 'openai' })).toBe('openrouter')
    expect(mediaProviderKind({ baseUrl: 'https://api.anthropic.com/v1', api: 'anthropic' })).toBeNull()
    expect(mediaProviderKind({ baseUrl: 'https://api.openai.com/v1', api: 'openai-responses' })).toBeNull()
  })

  it('picks the chosen provider, else OpenAI, Google, OpenRouter, only with a key', () => {
    const s = defaultSettings()
    const keys: Record<string, string> = { openrouter: 'or', google: 'g' }
    const get = (id: string) => keys[id]
    expect(pickMediaTarget(s, 'image', get)).toMatchObject({ provider: 'google', model: 'imagen-4.0-generate-001', apiKey: 'g' })
    expect(pickMediaTarget(s, 'video', get)).toMatchObject({ provider: 'google' })
    keys.openai = 'oa'
    expect(pickMediaTarget(s, 'image', get)).toMatchObject({ provider: 'openai', model: 'gpt-image-1', apiKey: 'oa' })
    s.media.image = { providerId: 'openrouter', modelId: 'black-forest-labs/flux' }
    expect(pickMediaTarget(s, 'image', get)).toMatchObject({ provider: 'openrouter', model: 'black-forest-labs/flux' })
    // OpenRouter makes no speech, so the choice is passed over.
    s.media.speech = { providerId: 'openrouter', modelId: 'x' }
    expect(pickMediaTarget(s, 'speech', get)).toMatchObject({ provider: 'openai', model: 'gpt-4o-mini-tts' })
    expect(mediaTargets(s, 'speech', get).map((t) => t.provider)).toEqual(['openai', 'google'])
    expect(pickMediaTarget(s, 'image', () => undefined)).toBeNull()
  })

  it('falls back through retired default models only', () => {
    expect(modelCandidates({ provider: 'google', model: 'veo-3.0-generate-001' }, 'video')).toEqual(['veo-3.0-generate-001', 'veo-3.1-generate-preview', 'veo-2.0-generate-001'])
    expect(modelCandidates({ provider: 'openai', model: 'my-model' }, 'image')).toEqual(['my-model'])
  })

  it('rounds video lengths and estimates prices', () => {
    expect(videoSeconds({ provider: 'openai', model: 'sora-2' }, 10)).toBe(8)
    expect(videoSeconds({ provider: 'openai', model: 'sora-2' }, 12)).toBe(12)
    expect(videoSeconds({ provider: 'google', model: 'veo-3.1-generate-preview' }, 5)).toBe(4)
    expect(estimateCost({ provider: 'openai', model: 'sora-2' }, { kind: 'video', prompt: 'x' }, { seconds: 8 })).toBeCloseTo(0.8)
    expect(estimateCost({ provider: 'openai', model: 'gpt-image-1' }, { kind: 'image', prompt: 'x', quality: 'low' })).toBeCloseTo(0.011)
    expect(estimateCost({ provider: 'openrouter', model: 'google/gemini-2.5-flash-image' }, { kind: 'image', prompt: 'x' })).toBeCloseTo(0.039)
    expect(estimateCost({ provider: 'openai', model: 'unknown' }, { kind: 'image', prompt: 'x' })).toBeNull()
  })

  it('names files from the prompt', () => {
    expect(mediaFileName('A sunset over Bakı, oil painting!', '.png', 0)).toBe('a-sunset-over-baki-oil-painting-0.png')
    expect(mediaFileName('???', '.mp3', 36)).toBe('media-10.mp3')
    expect(extFor('audio/mpeg')).toBe('.mp3')
    expect(extFor('image/png; q=1')).toBe('.png')
  })

  it('wraps PCM in a WAV header', () => {
    const wav = pcmToWav(new Uint8Array(480), 24_000)
    expect(wav.length).toBe(524)
    expect(Buffer.from(wav.subarray(0, 4)).toString()).toBe('RIFF')
    expect(new DataView(wav.buffer).getUint32(24, true)).toBe(24_000)
  })
})

describe('media clients', () => {
  it('OpenAI: generates a picture', async () => {
    const { f, seen } = fakeFetch(() => json({ data: [{ b64_json: PNG.toString('base64') }] }))
    const out = await runMedia(target('openai', 'gpt-image-1'), { kind: 'image', prompt: 'a cat', shape: 'landscape', quality: 'low', transparent: true }, { fetch: f })
    expect(seen[0]).toMatchObject({ url: 'https://api.openai.com/v1/images/generations', headers: { authorization: 'Bearer sk-test' } })
    expect(seen[0].body).toMatchObject({ model: 'gpt-image-1', prompt: 'a cat', size: '1536x1024', quality: 'low', background: 'transparent' })
    expect(Buffer.from(out.bytes).equals(PNG)).toBe(true)
    expect(out).toMatchObject({ mediaType: 'image/png', model: 'gpt-image-1' })
    expect(out.cost).toBeCloseTo(0.0165)
  })

  it('OpenAI: edits pictures as a form upload', async () => {
    const { f, seen } = fakeFetch(() => json({ data: [{ b64_json: PNG.toString('base64') }] }))
    const img = { name: 'a.png', mediaType: 'image/png', base64: PNG.toString('base64') }
    await runMedia(target('openai', 'gpt-image-1'), { kind: 'edit', prompt: 'make it blue', images: [img, { ...img, name: 'b.png' }] }, { fetch: f })
    expect(seen[0].url).toBe('https://api.openai.com/v1/images/edits')
    expect(seen[0].body).toMatchObject({ model: ['gpt-image-1'], prompt: ['make it blue'], 'image[]': ['<file a.png image/png>', '<file b.png image/png>'] })
  })

  it('OpenAI: speech through /audio/speech', async () => {
    const { f, seen } = fakeFetch(() => new Response(new Uint8Array([1, 2, 3])))
    const out = await runMedia(target('openai', 'gpt-4o-mini-tts'), { kind: 'speech', text: 'Salam', voice: 'nova', style: 'cheerful' }, { fetch: f })
    expect(seen[0].url).toBe('https://api.openai.com/v1/audio/speech')
    expect(seen[0].body).toMatchObject({ model: 'gpt-4o-mini-tts', voice: 'nova', input: 'Salam', instructions: 'cheerful' })
    expect(out).toMatchObject({ mediaType: 'audio/mpeg' })
  })

  it('OpenAI: a video job is checked until done, then downloaded', async () => {
    const progress: string[] = []
    const { f, seen } = fakeFetch((url, _init, n) => {
      if (url.endsWith('/content')) return new Response(MP4)
      if (n === 0) return json({ id: 'vid_1', status: 'queued' })
      return json(n === 1 ? { id: 'vid_1', status: 'in_progress', progress: 40 } : { id: 'vid_1', status: 'completed' })
    })
    const out = await runMedia(target('openai', 'sora-2'), { kind: 'video', prompt: 'waves', seconds: 7, shape: 'portrait' }, { fetch: f, pollMs: 1, progress: (t) => progress.push(t) })
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'POST https://api.openai.com/v1/videos',
      'GET https://api.openai.com/v1/videos/vid_1',
      'GET https://api.openai.com/v1/videos/vid_1',
      'GET https://api.openai.com/v1/videos/vid_1/content',
    ])
    expect(seen[0].body).toMatchObject({ model: ['sora-2'], seconds: ['8'], size: ['720x1280'] })
    expect(progress.some((p) => p.includes('40%'))).toBe(true)
    expect(out).toMatchObject({ mediaType: 'video/mp4', seconds: 8 })
    expect(out.cost).toBeCloseTo(0.8)
  })

  it('OpenAI: a failed video says why', async () => {
    const { f } = fakeFetch((_u, _i, n) => (n === 0 ? json({ id: 'v', status: 'queued' }) : json({ id: 'v', status: 'failed', error: { message: 'moderation' } })))
    await expect(runMedia(target('openai', 'sora-2'), { kind: 'video', prompt: 'x' }, { fetch: f, pollMs: 1 })).rejects.toThrow(/moderation/)
  })

  it('reports refused keys plainly and tries the next model when one is retired', async () => {
    const refused = fakeFetch(() => json({ error: { message: 'Incorrect API key' } }, 401))
    await expect(runMedia(target('openai', 'gpt-image-1'), { kind: 'image', prompt: 'x' }, { fetch: refused.f })).rejects.toThrow(/refused the API key: Incorrect API key/)
    const retired = fakeFetch((_u, _i, n) => (n === 0 ? json({ error: { message: 'model not found' } }, 404) : json({ data: [{ b64_json: PNG.toString('base64') }] })))
    const out = await runMedia(target('openai', 'gpt-image-1'), { kind: 'image', prompt: 'x' }, { fetch: retired.f })
    expect(out.model).toBe('gpt-image-1-mini')
  })

  it('Google: Imagen through :predict with the key header', async () => {
    const { f, seen } = fakeFetch(() => json({ predictions: [{ bytesBase64Encoded: PNG.toString('base64'), mimeType: 'image/png' }] }))
    const out = await runMedia(target('google', 'imagen-4.0-generate-001'), { kind: 'image', prompt: 'a cat', shape: 'portrait' }, { fetch: f })
    expect(seen[0].url).toBe('https://generativelanguage.googleapis.com/v1beta/models/imagen-4.0-generate-001:predict')
    expect(seen[0].headers['x-goog-api-key']).toBe('sk-test')
    expect(seen[0].body).toMatchObject({ instances: [{ prompt: 'a cat' }], parameters: { aspectRatio: '9:16' } })
    expect(out.cost).toBeCloseTo(0.04)
  })

  it('Google: Gemini edits a picture and keeps its words', async () => {
    const { f, seen } = fakeFetch(() => json({ candidates: [{ content: { parts: [{ text: 'Here you go' }, { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } }] } }] }))
    const img = { name: 'a.png', mediaType: 'image/png', base64: 'AAAA' }
    const out = await runMedia(target('google', 'gemini-2.5-flash-image'), { kind: 'edit', prompt: 'add a hat', images: [img] }, { fetch: f })
    expect(seen[0].url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent')
    expect(seen[0].body).toMatchObject({ contents: [{ parts: [{ inline_data: { mime_type: 'image/png', data: 'AAAA' } }, { text: 'add a hat' }] }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } })
    expect(out).toMatchObject({ mediaType: 'image/png', note: 'Here you go' })
  })

  it('Google: speech comes back as PCM and is saved as WAV', async () => {
    const pcm = Buffer.alloc(48_000) // one second at 24 kHz
    const { f, seen } = fakeFetch(() => json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: pcm.toString('base64') } }] } }] }))
    const out = await runMedia(target('google', 'gemini-2.5-flash-preview-tts'), { kind: 'speech', text: 'Merhaba', voice: 'Puck', style: 'Say warmly' }, { fetch: f })
    expect(seen[0].body).toMatchObject({
      contents: [{ parts: [{ text: 'Say warmly:\nMerhaba' }] }],
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } } },
    })
    expect(out).toMatchObject({ mediaType: 'audio/wav', seconds: 1 })
    expect(out.bytes.length).toBe(48_044)
  })

  it('Google: Veo runs as an operation and the video is downloaded with the key', async () => {
    const { f, seen } = fakeFetch((url, _i, n) => {
      if (url.includes(':download')) return new Response(MP4, { headers: { 'content-type': 'video/mp4' } })
      if (n === 0) return json({ name: 'models/veo-3.1-generate-preview/operations/op1' })
      return json(n === 1 ? { name: 'x', done: false } : { done: true, response: { generateVideoResponse: { generatedSamples: [{ video: { uri: 'https://generativelanguage.googleapis.com/v1beta/files/f1:download?alt=media' } }] } } })
    })
    const img = { name: 'start.png', mediaType: 'image/png', base64: 'AAAA' }
    const out = await runMedia(target('google', 'veo-3.1-generate-preview'), { kind: 'video', prompt: 'a bird', image: img, seconds: 6 }, { fetch: f, pollMs: 1 })
    expect(seen[0].url).toBe('https://generativelanguage.googleapis.com/v1beta/models/veo-3.1-generate-preview:predictLongRunning')
    expect(seen[0].body).toEqual({ instances: [{ prompt: 'a bird', image: { bytesBase64Encoded: 'AAAA', mimeType: 'image/png' } }], parameters: { aspectRatio: '16:9', durationSeconds: 6 } })
    expect(seen[1].url).toBe('https://generativelanguage.googleapis.com/v1beta/models/veo-3.1-generate-preview/operations/op1')
    expect(seen.at(-1)!.headers['x-goog-api-key']).toBe('sk-test')
    expect(out).toMatchObject({ mediaType: 'video/mp4', seconds: 6 })
  })

  it('OpenRouter: an image model through chat, with its reported cost', async () => {
    const { f, seen } = fakeFetch(() =>
      json({ choices: [{ message: { content: 'Done', images: [{ image_url: { url: `data:image/png;base64,${PNG.toString('base64')}` } }] } }], usage: { cost: 0.0312 } }),
    )
    const out = await runMedia(target('openrouter', 'google/gemini-2.5-flash-image'), { kind: 'image', prompt: 'a cat', shape: 'landscape' }, { fetch: f })
    expect(seen[0].url).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(seen[0].body).toMatchObject({ modalities: ['image', 'text'], image_config: { aspect_ratio: '16:9' }, usage: { include: true } })
    expect(out).toMatchObject({ cost: 0.0312, note: 'Done', mediaType: 'image/png' })
    await expect(runMedia(target('openrouter', 'x'), { kind: 'video', prompt: 'x' }, { fetch: f })).rejects.toThrow(/can't make video/)
  })
})

function media(f: typeof fetch, over: Partial<MediaAccess> = {}) {
  const recorded: { model: string; cost: number | null }[] = []
  const access: MediaAccess = {
    target: () => target('openai', 'gpt-image-1'),
    folder: 'media',
    vision: true,
    defaults: { voice: '', quality: 'medium', videoSeconds: 8 },
    record: (t, out) => recorded.push({ model: t.model, cost: out.cost }),
    fetch: f,
    pollMs: 1,
    ...over,
  }
  return { access, recorded }
}

describe('media tools', () => {
  it('generate_image saves a PNG in the media folder and shows it to the model', async () => {
    const dir = tmpDir()
    const { f } = fakeFetch(() => json({ data: [{ b64_json: PNG.toString('base64') }] }))
    const { access, recorded } = media(f)
    const checkpoints: [string, string | null][] = []
    const res = await generateImageTool.execute(generateImageTool.parse({ prompt: 'Red fox logo' }), ctx(dir, { media: access, checkpoint: (a, b) => checkpoints.push([a, b]) }))
    expect(res.isError).toBeFalsy()
    const files = fs.readdirSync(path.join(dir, 'media'))
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(/^red-fox-logo-\w+\.png$/)
    expect(res.content).toContain(`media/${files[0]}`)
    expect(res.display).toMatchObject({ kind: 'media', media: 'image', mediaType: 'image/png', model: 'gpt-image-1' })
    expect(res.images?.[0]).toMatchObject({ mediaType: 'image/png', data: PNG.toString('base64') })
    expect(recorded).toEqual([{ model: 'gpt-image-1', cost: expect.closeTo(0.042) }])
    expect(checkpoints).toEqual([[path.join(dir, 'media', files[0]), null]])
  })

  it('keeps the asked path, fixes its extension and never overwrites', async () => {
    const dir = tmpDir()
    fs.mkdirSync(path.join(dir, 'assets'))
    fs.writeFileSync(path.join(dir, 'assets', 'hero.png'), 'old')
    const { f } = fakeFetch(() => json({ data: [{ b64_json: PNG.toString('base64') }] }))
    const res = await generateImageTool.execute(generateImageTool.parse({ prompt: 'x', path: 'assets/hero.jpg' }), ctx(dir, { media: media(f, { vision: false }).access }))
    expect(res.content).toContain('assets/hero-2.png')
    expect(res.images).toBeUndefined()
    expect(fs.readFileSync(path.join(dir, 'assets', 'hero.png'), 'utf8')).toBe('old')
    const outside = await generateImageTool.execute(generateImageTool.parse({ prompt: 'x', path: '../elsewhere.png' }), ctx(dir, { media: media(f).access }))
    expect(outside).toMatchObject({ isError: true })
    expect(outside.content).toMatch(/outside/)
  })

  it('edit_image reads the pictures and refuses other files', async () => {
    const dir = tmpDir()
    fs.writeFileSync(path.join(dir, 'cat.png'), PNG)
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'hi')
    const { f, seen } = fakeFetch(() => json({ data: [{ b64_json: PNG.toString('base64') }] }))
    const res = await editImageTool.execute(editImageTool.parse({ images: ['cat.png'], prompt: 'add a hat' }), ctx(dir, { media: media(f).access }))
    expect(res.content).toMatch(/Saved image to media\/cat-add-a-hat-\w+\.png/)
    expect(seen[0].body).toMatchObject({ image: ['<file cat.png image/png>'] })
    const bad = await editImageTool.execute(editImageTool.parse({ images: ['notes.txt'], prompt: 'x' }), ctx(dir, { media: media(f).access }))
    expect(bad).toMatchObject({ isError: true })
    const missing = await editImageTool.execute(editImageTool.parse({ images: ['nope.png'], prompt: 'x' }), ctx(dir, { media: media(f).access }))
    expect(missing.content).toMatch(/not found/)
  })

  it('generate_speech uses the default voice and saves MP3', async () => {
    const dir = tmpDir()
    const { f, seen } = fakeFetch(() => new Response(new Uint8Array([9, 9])))
    const { access } = media(f, { target: () => target('openai', 'gpt-4o-mini-tts'), defaults: { voice: 'coral', quality: 'medium', videoSeconds: 8 } })
    const res = await generateSpeechTool.execute(generateSpeechTool.parse({ text: 'Welcome aboard', path: 'audio/welcome' }), ctx(dir, { media: access }))
    expect(res.content).toContain('Saved audio to audio/welcome.mp3')
    expect(seen[0].body).toMatchObject({ voice: 'coral' })
    expect(res.display).toMatchObject({ media: 'audio', mediaType: 'audio/mpeg' })
  })

  it('generate_video waits for the job and saves MP4', async () => {
    const dir = tmpDir()
    const { f } = fakeFetch((url, _i, n) => (url.endsWith('/content') ? new Response(MP4) : json(n === 0 ? { id: 'v', status: 'queued' } : { id: 'v', status: 'completed' })))
    const res = await generateVideoTool.execute(generateVideoTool.parse({ prompt: 'Drone shot of mountains' }), ctx(dir, { media: media(f, { target: () => target('openai', 'sora-2') }).access }))
    expect(res.content).toMatch(/Saved video to media\/drone-shot-of-mountains-\w+\.mp4 \(1 KB, 8 s; sora-2 via OpenAI, about \$0\.80\)/)
  })

  it('says what to set up when nothing makes that kind', async () => {
    const dir = tmpDir()
    const none = await generateVideoTool.execute(generateVideoTool.parse({ prompt: 'x' }), ctx(dir))
    expect(none.content).toMatch(/Settings › Providers/)
    const noVideo = await generateVideoTool.execute(generateVideoTool.parse({ prompt: 'x' }), ctx(dir, { media: media(fetch, { target: () => null }).access }))
    expect(noVideo.content).toMatch(/makes video\. Add an OpenAI or Google AI Studio key/)
  })
})

describe('media permissions', () => {
  const cwd = '/proj'
  const base = { allow: [], deny: [], allowOutsideWorkspace: false }

  it('pictures and speech ask with their own reason, except in Full auto; acceptEdits still asks', () => {
    expect(new Permissions({ ...base, mode: 'ask' }, cwd).check(generateImageTool, 'x')).toEqual({ decision: 'ask', reason: 'Creates a picture with a paid AI model.' })
    expect(new Permissions({ ...base, mode: 'acceptEdits' }, cwd).check(generateSpeechTool, 'x')).toMatchObject({ decision: 'ask' })
    expect(new Permissions({ ...base, mode: 'auto' }, cwd).check(generateImageTool, 'x')).toEqual({ decision: 'allow' })
    expect(new Permissions({ ...base, mode: 'plan' }, cwd).check(generateImageTool, 'x')).toMatchObject({ decision: 'deny' })
  })

  it('video asks every time, even in Full auto and with allow rules, and offers no "always allow"', () => {
    const p = new Permissions({ ...base, mode: 'auto', allow: ['generate_video'] }, cwd)
    expect(p.check(generateVideoTool, 'x')).toMatchObject({ decision: 'ask', reason: expect.stringContaining('asks every time') })
    expect(p.suggestRule(generateVideoTool, 'x')).toBe('')
    p.remember(generateVideoTool, 'x')
    expect(p.sessionAllow).toEqual([])
    expect(p.check(generateVideoTool, 'x')).toMatchObject({ decision: 'ask' })
    expect(new Permissions({ ...base, mode: 'plan' }, cwd).check(generateVideoTool, 'x')).toMatchObject({ decision: 'deny' })
    // Deny rules still win.
    expect(new Permissions({ ...base, mode: 'auto', deny: ['generate_video'] }, cwd).check(generateVideoTool, 'x')).toMatchObject({ decision: 'deny' })
  })

  it('AFK mode refuses video instead of asking', () => {
    const p = new Permissions({ ...base, mode: 'auto' }, cwd)
    p.setAfk(true)
    expect(p.check(generateVideoTool, 'x')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('nobody is watching') })
  })
})

describe('media in the agent', () => {
  const call = (id: string, name: string, args: object): StreamEvent => ({ type: 'tool_call', call: { id, name, arguments: JSON.stringify(args) } })

  async function setup(script: ConstructorParameters<typeof MockProvider>[0], keys: Record<string, string>, f?: typeof fetch) {
    const dir = tmpDir()
    const provider = new MockProvider(script)
    const registry = new ProviderRegistry([], () => undefined)
    registry.register(provider)
    registry.seedCache('mock', await provider.listModels())
    const settings = defaultSettings()
    settings.permissions.mode = 'auto'
    const asked: string[] = []
    const events: AgentEvent[] = []
    const usage = new UsageTracker(null)
    const agent = new Agent({
      session: newSession(dir, { providerId: 'mock', modelId: 'm' }),
      registry,
      tools: builtinTools(),
      settings,
      usage,
      permissions: new Permissions(settings.permissions, dir),
      askPermission: async (req) => {
        asked.push(req.tool)
        return { type: 'allow' }
      },
      onEvent: (e) => events.push(e),
      secret: (id) => keys[id],
      mediaFetch: f,
      mediaPollMs: 1,
    })
    return { dir, agent, provider, asked, usage, settings, events }
  }

  const names = (p: MockProvider, i = 0) => (p.requests[i].tools ?? []).map((t) => t.name)

  it('offers only the media tools some provider with a key makes', async () => {
    const none = await setup([[{ type: 'text', delta: 'hi' }]], {})
    await none.agent.send('hi')
    expect(names(none.provider).filter((n) => /image|speech|video/.test(n))).toEqual([])

    const or = await setup([[{ type: 'text', delta: 'hi' }]], { openrouter: 'k' })
    await or.agent.send('hi')
    expect(names(or.provider).filter((n) => /image|speech|video/.test(n))).toEqual(['generate_image', 'edit_image'])

    const off = await setup([[{ type: 'text', delta: 'hi' }]], { openai: 'k' })
    off.settings.media.enabled = false
    await off.agent.send('hi')
    expect(names(off.provider).filter((n) => /image|speech|video/.test(n))).toEqual([])
  })

  it('runs a picture in Full auto without asking, counts its cost, and asks for video', async () => {
    const { f } = fakeFetch((url, _i, n) => {
      if (url.includes('/images/')) return json({ data: [{ b64_json: PNG.toString('base64') }] })
      if (url.endsWith('/content')) return new Response(MP4)
      return json(n === 1 ? { id: 'v', status: 'queued' } : { id: 'v', status: 'completed' })
    })
    const { agent, provider, asked, usage, dir, events } = await setup(
      [[call('1', 'generate_image', { prompt: 'logo', quality: 'low' })], [call('2', 'generate_video', { prompt: 'intro' })], [{ type: 'text', delta: 'Done.' }]],
      { openai: 'k' },
      f,
    )
    await agent.send('make a logo and an intro')
    expect(asked).toEqual(['generate_video'])
    expect(fs.readdirSync(path.join(dir, 'media')).map((n) => path.extname(n)).sort()).toEqual(['.mp4', '.png'])
    const records = usage.all().filter((r) => r.providerId === 'openai')
    expect(records.map((r) => r.modelId)).toEqual(['gpt-image-1', 'sora-2'])
    expect(records[0].cost).toBeCloseTo(0.011)
    // The picture went back to the model.
    const toolMsg = provider.requests[1].messages.find((m) => m.role === 'tool')
    expect(toolMsg).toMatchObject({ images: [{ mediaType: 'image/png' }] })
    expect(events.some((e) => e.type === 'tool_end' && e.result.display?.kind === 'media')).toBe(true)
  })
})
