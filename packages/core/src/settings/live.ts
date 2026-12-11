import { z } from 'zod'
import { BOT_PETS, BOT_SHAPES } from '../bots/faces.js'
import { BotSchema, SettingsSchema, type Bot, type Settings } from './schema.js'

// A small, fixed slice of settings that an outside caller (a remote control, a plugin, a model)
// may read and change while the app runs. It is an allowlist: a field that is not named here is
// unreachable, whatever the schema says about it. Nothing here is a secret, a path, a command, a
// URL, a permission rule, a budget or a credential-bearing option, and a bot can be created or
// edited but never deleted, replaced, or given more reach than a new bot has. A bot that already
// has more reach than a new one (see `botIsPrivileged`) keeps its persona and name: they are
// prompt text, so editing them would steer a bot that can act.

const MAX_BOTS = 50
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i
const BOT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const RESERVED_IDS = ['constructor', 'prototype']

/** An own `__proto__` key (only JSON.parse makes one) is dropped silently by the schema, so look for it first. */
function protoKeyPath(v: unknown, path: string[] = []): string[] | undefined {
  if (!v || typeof v !== 'object') return undefined
  for (const k of Object.getOwnPropertyNames(v)) {
    if (k === '__proto__') return [...path, k]
    const hit = protoKeyPath((v as Record<string, unknown>)[k], [...path, k])
    if (hit) return hit
  }
  return undefined
}

const AppearancePatch = z
  .object({
    theme: z.enum(['system', 'dark', 'light', 'oled', 'sepia', 'contrast']),
    fontSize: z.number().int().min(10).max(24),
    density: z.enum(['comfortable', 'compact']),
    expandToolCalls: z.boolean(),
    showReasoning: z.boolean(),
    sendWithEnter: z.boolean(),
    layout: z.enum(['basic', 'elite']),
    language: z.enum(['system', 'en', 'az', 'tr', 'ru']),
  })
  .partial()
  .strict()

const AppPatch = z
  .object({
    notifications: z.boolean(),
    notify: z
      .object({ finished: z.boolean(), failed: z.boolean(), approval: z.boolean(), question: z.boolean() })
      .partial()
      .strict(),
    resumeLastChat: z.boolean(),
    showResources: z.boolean(),
  })
  .partial()
  .strict()

const UsagePatch = z.object({ showCost: z.boolean(), showPerMessageUsage: z.boolean() }).partial().strict()

const ModelsPatch = z
  .object({
    picker: z
      .object({
        freeOnly: z.boolean(),
        toolsOnly: z.boolean(),
        sort: z.enum(['newest', 'name', 'context', 'price']),
      })
      .partial()
      .strict(),
  })
  .partial()
  .strict()

const BotOptionsPatch = z.object({ enabled: z.boolean(), muted: z.boolean() }).partial().strict()

/** Only drawn faces: `image` and `pixel` avatars point at files, which this contract never sets. */
const AvatarPatch = z
  .object({
    kind: z.enum(['shape', 'pet']),
    shape: z.enum(BOT_SHAPES),
    pet: z.enum(BOT_PETS),
    color: z.string().regex(HEX_COLOR),
    locked: z.boolean(),
  })
  .partial()
  .strict()

/** No `mode`, `tools`, `skills`, `memory`, `model`, `cwd`, `voice` or `thinking`: those decide what a bot may do or where it sends data. */
const BotPatch = z
  .object({
    enabled: z.boolean(),
    muted: z.boolean(),
    name: z.string().trim().min(1).max(80),
    tagline: z.string().max(200),
    persona: z.string().max(4000),
    greeting: z.string().max(1000),
    avatar: AvatarPatch,
  })
  .partial()
  .strict()

export const LivePatchSchema = z
  .object({
    appearance: AppearancePatch,
    app: AppPatch,
    usage: UsagePatch,
    models: ModelsPatch,
    botOptions: BotOptionsPatch,
    /** Keyed by bot id. An unknown id creates a bot; a known one is updated field by field. */
    bots: z.record(z
        .string()
        .regex(BOT_ID, 'bot id must be lowercase letters, digits and dashes')
        .refine((id) => !RESERVED_IDS.includes(id), 'reserved bot id'), BotPatch),
  })
  .partial()
  .strict()

type Mutable<T> = { -readonly [K in keyof T]: T[K] }
export type LivePatch = z.infer<typeof LivePatchSchema>

export interface LiveBot {
  enabled: boolean
  muted: boolean
  name: string
  tagline: string
  persona: string
  greeting?: string
  avatar: { kind: Bot['avatar']['kind']; shape?: Bot['avatar']['shape']; pet?: Bot['avatar']['pet']; color: string; locked: boolean }
}

export interface LiveSettings {
  appearance: Pick<Settings['appearance'], 'theme' | 'fontSize' | 'density' | 'expandToolCalls' | 'showReasoning' | 'sendWithEnter' | 'layout' | 'language'>
  app: Pick<Settings['app'], 'notifications' | 'notify' | 'resumeLastChat' | 'showResources'>
  usage: Pick<Settings['usage'], 'showCost' | 'showPerMessageUsage'>
  models: { picker: Pick<Settings['models']['picker'], 'freeOnly' | 'toolsOnly' | 'sort'> }
  botOptions: Pick<Settings['botOptions'], 'enabled' | 'muted'>
  bots: Record<string, LiveBot>
}

/** Thrown by `patchLiveSettings` when the patch is not allowed or not valid. Nothing is applied. */
export class LiveSettingsError extends Error {
  constructor(readonly issues: string[]) {
    super(`Settings change rejected: ${issues.join('; ')}`)
    this.name = 'LiveSettingsError'
  }
}

function liveBot(b: Bot): LiveBot {
  const out: LiveBot = {
    enabled: b.enabled,
    muted: b.muted,
    name: b.name,
    tagline: b.tagline,
    persona: b.persona,
    avatar: { kind: b.avatar.kind, color: b.avatar.color, locked: b.avatar.locked },
  }
  if (b.greeting !== undefined) out.greeting = b.greeting
  if (b.avatar.shape) out.avatar.shape = b.avatar.shape
  if (b.avatar.pet) out.avatar.pet = b.avatar.pet
  return out
}

/** The safe slice of the settings, as plain data. Never includes anything outside the allowlist. */
export function readLiveSettings(settings: Settings): LiveSettings {
  const { appearance: a, app, usage, models, botOptions } = settings
  return structuredClone({
    appearance: {
      theme: a.theme,
      fontSize: a.fontSize,
      density: a.density,
      expandToolCalls: a.expandToolCalls,
      showReasoning: a.showReasoning,
      sendWithEnter: a.sendWithEnter,
      layout: a.layout,
      language: a.language,
    },
    app: { notifications: app.notifications, notify: app.notify, resumeLastChat: app.resumeLastChat, showResources: app.showResources },
    usage: { showCost: usage.showCost, showPerMessageUsage: usage.showPerMessageUsage },
    models: { picker: { freeOnly: models.picker.freeOnly, toolsOnly: models.picker.toolsOnly, sort: models.picker.sort } },
    botOptions: { enabled: botOptions.enabled, muted: botOptions.muted },
    bots: Object.fromEntries(settings.bots.map((b) => [b.id, liveBot(b)])),
  })
}

/** What a created bot may do: ask before acting, no tools beyond memory/skills (both off), no model or folder of its own. */
function newBot(id: string): Bot {
  return BotSchema.parse({ id, mode: 'ask', tools: [], skills: [], memory: 'off' })
}

/**
 * True when a bot can do more than a bot created through this contract (ask mode, no tools, no
 * skills, no memory) or is answering messages from outside the app through a gateway.
 */
export function botIsPrivileged(settings: Settings, bot: Bot): boolean {
  if (bot.mode === 'auto' || bot.mode === 'acceptEdits') return true
  if (bot.tools === 'all' || bot.tools.length > 0) return true
  if (bot.skills === undefined || bot.skills.length > 0) return true
  if (bot.memory !== 'off') return true
  return Object.values(settings.gateways).some((g) => g.botId === bot.id)
}

/** What a patch may not change on a privileged bot: its prompt text, and turning it back on. */
function privilegedBotIssues(id: string, base: Bot, patch: z.infer<typeof BotPatch>): string[] {
  const out: string[] = []
  const why = 'this bot has tools, skills, memory, an automatic mode or a gateway, so it is changed in the Bots tab'
  if (patch.persona !== undefined && patch.persona !== base.persona) out.push(issue(['bots', id, 'persona'], `not allowed: ${why}`))
  if (patch.name !== undefined && patch.name !== base.name) out.push(issue(['bots', id, 'name'], `not allowed: ${why}`))
  if (patch.enabled === true && !base.enabled) out.push(issue(['bots', id, 'enabled'], `not allowed: ${why}`))
  return out
}

function mergeBot(base: Bot, patch: z.infer<typeof BotPatch>): Bot {
  const { avatar, ...rest } = patch
  const next: Mutable<Bot> = { ...base, ...rest }
  if (avatar) next.avatar = { ...base.avatar, ...avatar }
  return next
}

function issue(path: PropertyKey[], message: string): string {
  return `${path.map(String).join('.') || 'patch'}: ${message}`
}

/**
 * Applies a patch to the allowlisted settings and returns new settings; `settings` is not changed.
 * The whole patch is checked first: an unknown or blocked key, a bad value or a non-object throws a
 * `LiveSettingsError` and nothing is applied. Every touched section is then checked again against
 * the real schema. Settings outside the allowlist are carried over untouched.
 */
export function patchLiveSettings(settings: Settings, patch: unknown): Settings {
  const proto = protoKeyPath(patch)
  if (proto) throw new LiveSettingsError([issue(proto, 'not allowed')])
  const parsed = LivePatchSchema.safeParse(patch)
  if (!parsed.success) throw new LiveSettingsError(parsed.error.issues.slice(0, 8).map((i) => issue(i.path, i.code === 'unrecognized_keys' ? `not allowed (${i.keys.join(', ')})` : i.message)))
  const p = parsed.data

  const next = structuredClone(settings) as Mutable<Settings>
  const issues: string[] = []
  const check = <T>(path: string, run: () => T): T | undefined => {
    try {
      return run()
    } catch (e) {
      issues.push(issue([path], e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join('.')} ${i.message}`).join(', ') : String(e)))
      return undefined
    }
  }

  if (p.appearance) next.appearance = check('appearance', () => SettingsSchema.shape.appearance.parse({ ...next.appearance, ...p.appearance })) ?? next.appearance
  if (p.app) {
    const { notify, ...flat } = p.app
    next.app = check('app', () => SettingsSchema.shape.app.parse({ ...next.app, ...flat, notify: { ...next.app.notify, ...notify } })) ?? next.app
  }
  if (p.usage) next.usage = check('usage', () => SettingsSchema.shape.usage.parse({ ...next.usage, ...p.usage })) ?? next.usage
  if (p.models?.picker) {
    const picker = { ...next.models.picker, ...p.models.picker }
    next.models = check('models', () => SettingsSchema.shape.models.parse({ ...next.models, picker })) ?? next.models
  }
  if (p.botOptions) next.botOptions = check('botOptions', () => SettingsSchema.shape.botOptions.parse({ ...next.botOptions, ...p.botOptions })) ?? next.botOptions

  if (p.bots) {
    const bots = [...next.bots]
    for (const [id, bp] of Object.entries(p.bots)) {
      const at = bots.findIndex((b) => b.id === id)
      if (at < 0 && bots.length >= MAX_BOTS) {
        issues.push(issue(['bots', id], `at most ${MAX_BOTS} bots`))
        continue
      }
      if (at >= 0 && botIsPrivileged(settings, bots[at])) {
        const blocked = privilegedBotIssues(id, bots[at], bp)
        if (blocked.length) {
          issues.push(...blocked)
          continue
        }
      }
      const merged = mergeBot(at < 0 ? newBot(id) : bots[at], bp)
      const ok = check(`bots.${id}`, () => BotSchema.parse(merged))
      if (!ok) continue
      if (at < 0) bots.push(ok)
      else bots[at] = ok
    }
    next.bots = bots
  }

  if (issues.length) throw new LiveSettingsError(issues)
  return next
}
