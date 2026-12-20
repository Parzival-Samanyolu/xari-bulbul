import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { IMAGE_TYPES, MAX_IMAGE_BYTES } from '../attachments/load.js'
import { freePath, mediaFileName } from '../media/index.js'
import { runMedia } from '../media/clients.js'
import { extFor, mediaClass, type MediaInput, type MediaJob, type MediaKind, type MediaOutput, type MediaTarget } from '../media/types.js'
import { defineTool, isInside, resolvePath, toPosix, type ToolContext, type ToolResult } from './types.js'

export const GENERATE_IMAGE_TOOL = 'generate_image'
export const EDIT_IMAGE_TOOL = 'edit_image'
export const GENERATE_SPEECH_TOOL = 'generate_speech'
export const GENERATE_VIDEO_TOOL = 'generate_video'
export const MEDIA_TOOLS = [GENERATE_IMAGE_TOOL, EDIT_IMAGE_TOOL, GENERATE_SPEECH_TOOL, GENERATE_VIDEO_TOOL]
/** The tool for each kind, to hide the ones no provider makes. */
export const MEDIA_TOOL_KIND: Record<string, MediaKind> = {
  [GENERATE_IMAGE_TOOL]: 'image',
  [EDIT_IMAGE_TOOL]: 'edit',
  [GENERATE_SPEECH_TOOL]: 'speech',
  [GENERATE_VIDEO_TOOL]: 'video',
}

/** Input pictures for edits and videos may be larger than chat attachments. */
const MAX_INPUT_BYTES = 20 * 1024 * 1024

const pathField = z
  .string()
  .optional()
  .describe('Where to save the file, relative to the project folder. Omit to save under the media folder with a name from the prompt. The right extension is added.')

const short = (s: string, n = 80) => {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > n ? `${one.slice(0, n - 1)}…` : one
}

function readImage(cwd: string, p: string): MediaInput {
  const abs = resolvePath(cwd, p)
  const mediaType = IMAGE_TYPES[path.extname(abs).toLowerCase()]
  if (!mediaType || mediaType === 'image/gif') throw new Error(`${p} isn't a PNG, JPEG or WebP image.`)
  let stat: fs.Stats
  try {
    stat = fs.statSync(abs)
  } catch {
    throw new Error(`Image not found: ${abs}`)
  }
  if (stat.size > MAX_INPUT_BYTES) throw new Error(`${p} is larger than 20 MB.`)
  return { name: path.basename(abs), mediaType, base64: fs.readFileSync(abs).toString('base64') }
}

/** Where the file goes: the asked path (with the right extension) inside the project, or a new name in the media folder. */
function outputPath(ctx: ToolContext, asked: string | undefined, text: string, ext: string): string {
  let abs: string
  if (asked?.trim()) {
    abs = resolvePath(ctx.cwd, asked.trim())
    if (path.extname(abs).toLowerCase() !== ext) abs = abs.slice(0, abs.length - path.extname(abs).length) + ext
  } else {
    abs = resolvePath(ctx.cwd, path.join(ctx.media!.folder || 'media', mediaFileName(text, ext)))
  }
  if (!isInside(ctx.cwd, abs)) throw new Error(`Media is saved inside the project folder; ${abs} is outside it.`)
  return freePath(abs)
}

const money = (n: number | null) => (n == null ? '' : n < 0.01 ? ', under $0.01' : `, about $${n.toFixed(2)}`)
const size = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)

async function make(ctx: ToolContext, kind: MediaKind, job: MediaJob, text: string, asked: string | undefined): Promise<ToolResult> {
  const media = ctx.media
  if (!media) return { content: 'No provider that makes media has an API key. Add an OpenAI, Google AI Studio or OpenRouter key in Settings › Providers.', isError: true }
  const target: MediaTarget | null = media.target(kind)
  if (!target) {
    const what = { image: 'pictures', edit: 'picture edits', speech: 'speech', video: 'video' }[kind]
    return { content: `None of the providers with a key makes ${what}. ${kind === 'speech' || kind === 'video' ? 'Add an OpenAI or Google AI Studio key' : 'Add an OpenAI, Google AI Studio or OpenRouter key'} in Settings › Providers.`, isError: true }
  }
  ctx.progress(`${target.providerName} · ${target.model}`)
  let out: MediaOutput
  try {
    out = await runMedia(target, job, { signal: ctx.signal, fetch: media.fetch, progress: ctx.progress, pollMs: media.pollMs })
  } catch (e) {
    if (ctx.signal.aborted) return { content: 'Interrupted by user.', isError: true }
    return { content: (e as Error).message, isError: true }
  }
  media.record({ ...target, model: out.model }, out)
  const ext = extFor(out.mediaType)
  let abs: string
  try {
    abs = outputPath(ctx, asked, text, ext)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, out.bytes)
  } catch (e) {
    return { content: `Made the file but couldn't save it: ${(e as Error).message}`, isError: true }
  }
  ctx.checkpoint?.(abs, null)
  const rel = toPosix(path.relative(ctx.cwd, abs))
  const cls = mediaClass(out.mediaType) ?? 'image'
  const lines = [`Saved ${cls === 'audio' ? 'audio' : cls} to ${rel} (${size(out.bytes.length)}${out.seconds ? `, ${out.seconds} s` : ''}; ${out.model} via ${target.providerName}${money(out.cost)}).`]
  if (out.note) lines.push(`The model said: ${short(out.note, 500)}`)
  if (cls === 'image') lines.push(media.vision ? 'The picture is attached so you can check it.' : 'Describe it to the user only from the prompt: this model cannot see images.')
  const showImage = cls === 'image' && media.vision && out.bytes.length <= MAX_IMAGE_BYTES
  return {
    content: lines.join('\n'),
    display: { kind: 'media', media: cls, path: abs, mediaType: out.mediaType, bytes: out.bytes.length, model: out.model, provider: target.providerName, cost: out.cost, ...(out.seconds && { seconds: out.seconds }) },
    ...(showImage && { images: [{ name: path.basename(abs), mediaType: out.mediaType, data: Buffer.from(out.bytes).toString('base64') }] }),
  }
}

const shape = z.enum(['square', 'landscape', 'portrait'])
const quality = z.enum(['low', 'medium', 'high'])

export const generateImageTool = defineTool({
  name: GENERATE_IMAGE_TOOL,
  description:
    'Create a picture from a text description with an AI image model, and save it in the project (PNG). Use it for illustrations, icons, mockups, textures and other artwork the user asks for. ' +
    'Write a detailed prompt: subject, style, colors, composition, and any text that must appear in quotes. Each call costs money, so make one picture at a time and only when asked.',
  input: z.object({
    prompt: z.string().min(1).max(4000).describe('What the picture shows, in detail'),
    shape: shape.default('square'),
    quality: quality.optional().describe('Omit for the user’s default; low is cheapest'),
    transparent: z.boolean().optional().describe('Transparent background (OpenAI only), for icons and sprites'),
    path: pathField,
  }),
  kind: 'network',
  readOnly: false,
  askReason: 'Creates a picture with a paid AI model.',
  subject: (i) => short(i.prompt),
  execute: (i, ctx) =>
    make(ctx, 'image', { kind: 'image', prompt: i.prompt, shape: i.shape, quality: i.quality ?? ctx.media?.defaults.quality, transparent: i.transparent }, i.prompt, i.path),
})

export const editImageTool = defineTool({
  name: EDIT_IMAGE_TOOL,
  description:
    'Change existing pictures with an AI image model: restyle, remove or add things, change the background, combine several pictures. The originals are kept; the result is a new file. ' +
    'Say exactly what to change and what to keep.',
  input: z.object({
    images: z.array(z.string()).min(1).max(4).describe('Paths of the pictures to edit or combine (PNG, JPEG or WebP)'),
    prompt: z.string().min(1).max(4000).describe('What to change'),
    mask: z.string().optional().describe('A PNG the size of the first picture whose transparent areas mark what may change (OpenAI only)'),
    shape: shape.optional(),
    quality: quality.optional(),
    path: pathField,
  }),
  kind: 'network',
  readOnly: false,
  askReason: 'Edits a picture with a paid AI model.',
  subject: (i) => `${i.images.join(', ')}: ${short(i.prompt, 60)}`,
  async execute(i, ctx) {
    let images: MediaInput[]
    let mask: MediaInput | undefined
    try {
      images = i.images.map((p) => readImage(ctx.cwd, p))
      mask = i.mask ? readImage(ctx.cwd, i.mask) : undefined
    } catch (e) {
      return { content: (e as Error).message, isError: true }
    }
    const stem = `${path.basename(i.images[0], path.extname(i.images[0]))} ${i.prompt}`
    return make(ctx, 'edit', { kind: 'edit', prompt: i.prompt, images, mask, shape: i.shape, quality: i.quality ?? ctx.media?.defaults.quality }, stem, i.path)
  },
})

export const generateSpeechTool = defineTool({
  name: GENERATE_SPEECH_TOOL,
  description:
    'Turn text into spoken audio with an AI voice and save it (MP3 from OpenAI, WAV from Google). Use it for voiceovers, narration, announcements and pronunciations. ' +
    'The text is read exactly as written, so write it the way it should be said.',
  input: z.object({
    text: z.string().min(1).max(4000).describe('The words to say'),
    voice: z.string().max(60).optional().describe('A voice name (OpenAI: alloy, coral, nova, onyx, sage…; Google: Kore, Puck, Charon, Aoede…). Omit for the default'),
    style: z.string().max(600).optional().describe('How to say it: tone, pace, accent, emotion (gpt-4o-mini-tts and Gemini)'),
    path: pathField,
  }),
  kind: 'network',
  readOnly: false,
  askReason: 'Creates audio with a paid AI voice.',
  subject: (i) => short(i.text),
  execute: (i, ctx) => make(ctx, 'speech', { kind: 'speech', text: i.text, voice: i.voice?.trim() || ctx.media?.defaults.voice || undefined, style: i.style }, i.text, i.path),
})

export const generateVideoTool = defineTool({
  name: GENERATE_VIDEO_TOOL,
  description:
    'Create a short video clip (4–12 seconds, MP4) from a text description, optionally starting from a picture, with an AI video model (OpenAI Sora or Google Veo). ' +
    'It is slow (minutes) and expensive, and the user approves every call: make one clip only when asked. Describe the scene, the motion, the camera and the sound.',
  input: z.object({
    prompt: z.string().min(1).max(4000).describe('The scene, what moves, the camera, the sound'),
    image: z.string().optional().describe('A picture to start from (its size should match the video’s shape)'),
    seconds: z.number().int().min(4).max(12).optional().describe('Length; rounded to what the model takes'),
    shape: z.enum(['landscape', 'portrait']).default('landscape'),
    path: pathField,
  }),
  kind: 'network',
  readOnly: false,
  alwaysAsk: 'Creates a video with a paid AI model. Videos cost the most, so this asks every time.',
  subject: (i) => short(i.prompt),
  async execute(i, ctx) {
    let image: MediaInput | undefined
    try {
      image = i.image ? readImage(ctx.cwd, i.image) : undefined
    } catch (e) {
      return { content: (e as Error).message, isError: true }
    }
    return make(ctx, 'video', { kind: 'video', prompt: i.prompt, image, seconds: i.seconds ?? ctx.media?.defaults.videoSeconds, shape: i.shape }, i.prompt, i.path)
  },
})
