// AI media: pictures, picture edits, speech and video, through providers the user already set up
// (OpenAI, Google AI Studio, OpenRouter). No Node imports, so the renderer can use the lists,
// provider checks and price estimates too.

import type { ProviderConfig } from '../settings/schema.js'

export const MEDIA_KINDS = ['image', 'edit', 'speech', 'video'] as const
export type MediaKind = (typeof MEDIA_KINDS)[number]

export type MediaProviderKind = 'openai' | 'google' | 'openrouter'

/** Which media API a provider speaks, from its address; null when it makes no media. */
export function mediaProviderKind(p: Pick<ProviderConfig, 'baseUrl' | 'api'>): MediaProviderKind | null {
  if (p.api !== 'openai') return null
  let host = ''
  try {
    host = new URL(p.baseUrl).hostname
  } catch {
    return null
  }
  if (host === 'api.openai.com') return 'openai'
  if (host === 'generativelanguage.googleapis.com') return 'google'
  if (host === 'openrouter.ai') return 'openrouter'
  return null
}

/**
 * Models offered per provider and kind, the default first. Others can be typed in Settings;
 * when a default is retired, the next one is tried.
 */
export const MEDIA_MODELS: Record<MediaProviderKind, Partial<Record<MediaKind, string[]>>> = {
  openai: {
    image: ['gpt-image-1', 'gpt-image-1-mini'],
    edit: ['gpt-image-1', 'gpt-image-1-mini'],
    speech: ['gpt-4o-mini-tts', 'tts-1', 'tts-1-hd'],
    video: ['sora-2', 'sora-2-pro'],
  },
  google: {
    image: ['imagen-4.0-generate-001', 'imagen-4.0-fast-generate-001', 'imagen-4.0-ultra-generate-001', 'gemini-2.5-flash-image'],
    edit: ['gemini-2.5-flash-image', 'gemini-2.5-flash-image-preview'],
    speech: ['gemini-2.5-flash-preview-tts', 'gemini-2.5-pro-preview-tts'],
    video: ['veo-3.0-fast-generate-001', 'veo-3.0-generate-001', 'veo-3.1-generate-preview', 'veo-2.0-generate-001'],
  },
  openrouter: {
    image: ['google/gemini-2.5-flash-image', 'google/gemini-2.5-flash-image-preview'],
    edit: ['google/gemini-2.5-flash-image', 'google/gemini-2.5-flash-image-preview'],
  },
}

/** Which provider is picked when none is chosen, per kind. */
export const MEDIA_PROVIDER_ORDER: MediaProviderKind[] = ['openai', 'google', 'openrouter']

export function canMake(kind: MediaProviderKind, media: MediaKind): boolean {
  return !!MEDIA_MODELS[kind][media]?.length
}

export const OPENAI_VOICES = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse'] as const
export const GOOGLE_VOICES = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede', 'Leda', 'Orus', 'Zephyr', 'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus'] as const

/** Voices to offer for a provider (any other name is passed through). */
export function mediaVoices(kind: MediaProviderKind): readonly string[] {
  return kind === 'openai' ? OPENAI_VOICES : kind === 'google' ? GOOGLE_VOICES : []
}

export type MediaShape = 'square' | 'landscape' | 'portrait'
export type MediaQuality = 'low' | 'medium' | 'high'

/** What to make. Images are passed as base64 with their type. */
export type MediaJob =
  | { kind: 'image'; prompt: string; shape?: MediaShape; quality?: MediaQuality; transparent?: boolean }
  | { kind: 'edit'; prompt: string; images: MediaInput[]; mask?: MediaInput; shape?: MediaShape; quality?: MediaQuality }
  | { kind: 'speech'; text: string; voice?: string; style?: string }
  | { kind: 'video'; prompt: string; image?: MediaInput; seconds?: number; shape?: Exclude<MediaShape, 'square'> }

export interface MediaInput {
  name: string
  mediaType: string
  base64: string
}

/** A provider and model, with the key to call it. */
export interface MediaTarget {
  provider: MediaProviderKind
  providerId: string
  providerName: string
  baseUrl: string
  headers?: Record<string, string>
  apiKey: string
  model: string
}

export interface MediaOutput {
  bytes: Uint8Array
  mediaType: string
  /** The model that answered (a fallback when the chosen one was retired). */
  model: string
  /** USD; the provider's figure when it reports one, else an estimate from list prices. Null = unknown. */
  cost: number | null
  /** Seconds of audio or video, when known. */
  seconds?: number
  /** Text the model sent with the picture, if any. */
  note?: string
}

export const MEDIA_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
}

export function extFor(mediaType: string): string {
  return MEDIA_EXT[mediaType.split(';')[0].trim().toLowerCase()] ?? '.bin'
}

/** Which player shows a file of this type. */
export function mediaClass(mediaType: string): 'image' | 'audio' | 'video' | null {
  const m = /^(image|audio|video)\//.exec(mediaType)
  return (m?.[1] as 'image' | 'audio' | 'video' | undefined) ?? null
}

/** Video lengths each video API accepts (seconds); requests are rounded to the nearest. */
export function videoSeconds(target: Pick<MediaTarget, 'provider' | 'model'>, wanted = 8): number {
  const allowed = target.provider === 'openai' ? [4, 8, 12] : /^veo-2/.test(target.model) ? [5, 6, 7, 8] : [4, 6, 8]
  return allowed.reduce((best, s) => (Math.abs(s - wanted) < Math.abs(best - wanted) ? s : best), allowed[0])
}

/** Rough list prices in USD, for the usage meter when the provider reports no cost. Null = unknown. */
export function estimateCost(target: Pick<MediaTarget, 'provider' | 'model'>, job: MediaJob, out: { seconds?: number; chars?: number } = {}): number | null {
  const m = target.model.replace(/^[\w-]+\//, '')
  if (job.kind === 'image' || job.kind === 'edit') {
    const q = job.quality ?? 'medium'
    const big = (job.shape ?? 'square') !== 'square'
    if (/^gpt-image-1-mini/.test(m)) return { low: 0.005, medium: 0.011, high: 0.036 }[q] * (big ? 1.5 : 1)
    if (/^gpt-image-1/.test(m)) return { low: 0.011, medium: 0.042, high: 0.167 }[q] * (big ? 1.5 : 1)
    if (/^imagen-4.0-fast/.test(m)) return 0.02
    if (/^imagen-4.0-ultra/.test(m)) return 0.06
    if (/^imagen/.test(m)) return 0.04
    if (/^gemini-2.5-flash-image/.test(m)) return 0.039
    return null
  }
  if (job.kind === 'speech') {
    const chars = out.chars ?? job.text.length
    if (/^tts-1-hd/.test(m)) return (chars / 1e6) * 30
    if (/^tts-1/.test(m)) return (chars / 1e6) * 15
    // About 15 characters a second of speech.
    if (/^gpt-4o-mini-tts/.test(m)) return (chars / 15 / 60) * 0.015
    return null
  }
  const s = out.seconds ?? job.seconds ?? 8
  if (/^sora-2-pro/.test(m)) return s * 0.3
  if (/^sora-2/.test(m)) return s * 0.1
  if (/^veo-3.*fast/.test(m)) return s * 0.15
  if (/^veo-3/.test(m)) return s * 0.4
  if (/^veo-2/.test(m)) return s * 0.35
  return null
}
