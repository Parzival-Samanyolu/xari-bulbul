import { z } from 'zod'
import { EFFORT_LEVELS } from '../providers/effort.js'
import { PROFILE_EXPERIENCE, PROFILE_ROLES, PROFILE_USES } from './profile.js'
import { OPENAI_TTS_MODELS, TTS_PROVIDERS } from '../voice/speech-text.js'
import { BOT_AVATAR_KINDS, BOT_PETS, BOT_SHAPES, DEFAULT_BOT_COLOR, faceForName } from '../bots/faces.js'

export { PROFILE_EXPERIENCE, PROFILE_ROLES, PROFILE_USES } from './profile.js'

/** Upper limit for `agent.maxStepsPerTurn`. */
export const MAX_STEPS_PER_TURN = 500

// Every user-facing setting lives here, with defaults. Secrets (API keys) are NOT
// part of settings; hosts store them separately (desktop: OS-encrypted via safeStorage).

export const ProviderAccountSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  label: z.string().min(1),
  /** Off: kept, but never used or rotated to. */
  enabled: z.boolean().default(true),
})
export type ProviderAccount = z.infer<typeof ProviderAccountSchema>

export const ProviderConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  baseUrl: z.string().url(),
  enabled: z.boolean().default(true),
  /** Extra headers sent with every request (e.g. OpenRouter attribution). */
  headers: z.record(z.string(), z.string()).default({}),
  /** Ask the provider to report cost inside `usage` (OpenRouter supports this). */
  requestUsageCost: z.boolean().default(false),
  /** Local servers (Ollama, LM Studio, vLLM) usually need no key. */
  requiresKey: z.boolean().default(true),
  /** Wire protocol: OpenAI chat completions, Anthropic's Messages API, or OpenAI's Responses API. */
  api: z.enum(['openai', 'anthropic', 'openai-responses']).default('openai'),
  /** How requests are paid for: an API key, or the user's ChatGPT plan through "Continue with ChatGPT". */
  auth: z.enum(['key', 'chatgpt']).default('key'),
  /**
   * Named accounts, each with its own key (stored as `<providerId>#<accountId>`; the `default`
   * account uses the plain `<providerId>` id). Order is the rotation order. Unset or empty: one
   * implicit default account, which is how single-key setups keep working.
   */
  accounts: z.array(ProviderAccountSchema).optional(),
  /** The account tried first. Unset: the first enabled one. */
  activeAccount: z.string().optional(),
})
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>

/** The built-in provider paid for by the user's ChatGPT plan. */
export const CHATGPT_PROVIDER_ID = 'chatgpt'

const BUILTINS: (Omit<ProviderConfig, 'auth'> & { auth?: ProviderConfig['auth'] })[] = [
  {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    enabled: true,
    headers: { 'HTTP-Referer': 'https://github.com/Parzival-Samanyolu/xari-bulbul', 'X-Title': 'Xari Bulbul' },
    requestUsageCost: true,
    requiresKey: true,
    api: 'openai',
  },
  {
    id: 'ollama-cloud',
    name: 'Ollama Cloud',
    baseUrl: 'https://ollama.com/v1',
    enabled: true,
    headers: {},
    requestUsageCost: false,
    requiresKey: true,
    api: 'openai',
  },
  {
    id: 'google',
    name: 'Google AI Studio',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    enabled: true,
    headers: {},
    requestUsageCost: false,
    requiresKey: true,
    api: 'openai',
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    enabled: true,
    headers: {},
    requestUsageCost: false,
    requiresKey: true,
    api: 'anthropic',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    enabled: true,
    headers: {},
    requestUsageCost: false,
    requiresKey: true,
    api: 'openai',
  },
  {
    id: 'mistral',
    name: 'Mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    enabled: true,
    headers: {},
    requestUsageCost: false,
    requiresKey: true,
    api: 'openai',
  },
  {
    id: 'xai',
    name: 'xAI',
    baseUrl: 'https://api.x.ai/v1',
    enabled: true,
    headers: {},
    requestUsageCost: false,
    requiresKey: true,
    api: 'openai',
  },
  {
    id: 'groq',
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    enabled: true,
    headers: {},
    requestUsageCost: false,
    requiresKey: true,
    api: 'openai',
  },
  {
    id: 'cerebras',
    name: 'Cerebras',
    baseUrl: 'https://api.cerebras.ai/v1',
    enabled: true,
    headers: {},
    requestUsageCost: false,
    requiresKey: true,
    api: 'openai',
  },
  {
    id: 'nvidia',
    name: 'NVIDIA',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    enabled: true,
    headers: {},
    requestUsageCost: false,
    requiresKey: true,
    api: 'openai',
  },
  {
    id: 'zai',
    name: 'Z.ai',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    enabled: true,
    headers: {},
    requestUsageCost: false,
    requiresKey: true,
    api: 'openai',
  },
  {
    id: 'synapse',
    name: 'Samanyolu AI Synapse',
    baseUrl: 'https://samanyoluai.duckdns.org/v1',
    enabled: true,
    headers: {},
    requestUsageCost: false,
    requiresKey: true,
    api: 'openai',
  },
  {
    id: CHATGPT_PROVIDER_ID,
    name: 'ChatGPT plan',
    baseUrl: 'https://api.openai.com/v1',
    enabled: true,
    headers: {},
    requestUsageCost: false,
    requiresKey: true,
    api: 'openai-responses',
    auth: 'chatgpt',
  },
]

export const BUILTIN_PROVIDERS: ProviderConfig[] = BUILTINS.map((p) => ({ ...p, auth: p.auth ?? 'key' }))

/** One-click presets for common OpenAI-compatible servers. */
export const PROVIDER_PRESETS: Omit<ProviderConfig, 'enabled' | 'headers' | 'requestUsageCost' | 'api' | 'auth'>[] = [
  { id: 'ollama-local', name: 'Ollama (local)', baseUrl: 'http://localhost:11434/v1', requiresKey: false },
  { id: 'lmstudio', name: 'LM Studio', baseUrl: 'http://localhost:1234/v1', requiresKey: false },
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', requiresKey: true },
]

/** Google's native API root 404s for OpenAI-style requests; only its `/v1beta/openai` path speaks that protocol. */
function fixGoogleUrl(p: ProviderConfig): ProviderConfig {
  const google = 'https://generativelanguage.googleapis.com'
  return p.baseUrl.startsWith(google) && !/\/openai\/?$/.test(p.baseUrl) ? { ...p, baseUrl: `${google}/v1beta/openai` } : p
}

/** Guess the wire protocol of an endpoint from its URL: Anthropic's Messages API, else OpenAI chat completions. */
export function guessProviderApi(baseUrl: string): 'openai' | 'anthropic' {
  return /anthropic|\/messages\/?$/i.test(baseUrl) ? 'anthropic' : 'openai'
}

/** A provider can be used when it's enabled and either has a key or doesn't need one. */
export function providerReady(config: ProviderConfig | undefined, hasKey: boolean): boolean {
  return !!config && config.enabled && (hasKey || !config.requiresKey)
}

const McpBase = {
  /** Stable id; also where a bearer token is stored (secret key `mcp:<id>`). */
  id: z.string().min(1),
  /** Shown in the UI and used in tool names (`mcp__<name>__<tool>`). */
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  /** Set for servers a plugin added; removing the plugin removes them. */
  plugin: z.string().optional(),
}

export const McpServerSchema = z.discriminatedUnion('transport', [
  z.object({
    ...McpBase,
    transport: z.literal('stdio'),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
  }),
  z.object({
    ...McpBase,
    transport: z.literal('http'),
    url: z.string().url(),
    /** Non-secret headers. A bearer token is stored with the API keys instead. */
    headers: z.record(z.string(), z.string()).default({}),
  }),
])
export type McpServerConfig = z.infer<typeof McpServerSchema>

const ModelRefSchema = z.object({ providerId: z.string(), modelId: z.string() })

export const ModelOverrideSchema = z.object({
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  reasoningEffort: z.enum(EFFORT_LEVELS).optional(),
  /** fast = the provider's fast option (Anthropic fast mode, OpenAI priority, OpenRouter throughput). batch = its Batch API. */
  speed: z.enum(['standard', 'fast', 'batch']).optional(),
  contextLength: z.number().int().positive().optional(),
  /** Send reasoning back on the current tool loop's assistant messages. Unset = on, except api.openai.com. */
  replayReasoning: z.boolean().optional(),
  /** Unset = the agent setting. */
  promptStyle: z.enum(['full', 'lean']).optional(),
})

/** A shell command run before or after tool calls whose subject matches `match` (permission-rule syntax). */
export const HookRuleSchema = z.object({
  match: z.string().min(1),
  command: z.string().min(1),
  timeoutSec: z.number().int().min(1).max(600).default(30),
  enabled: z.boolean().default(true),
})
export type HookRule = z.infer<typeof HookRuleSchema>

const PERMISSION_MODES = ['ask', 'acceptEdits', 'plan', 'auto'] as const

/** A prompt run in a new chat on a timer, while the app is open. Run times live in `<data>/schedules.json`. */
export const ScheduleSchema = z.object({
  id: z.string().min(1),
  name: z.string().default('Automation'),
  enabled: z.boolean().default(true),
  /** Folder the chat runs in. */
  cwd: z.string().default(''),
  prompt: z.string().default(''),
  when: z
    .object({
      kind: z.enum(['daily', 'weekly', 'interval']).default('daily'),
      /** "HH:MM", local time (daily, weekly). Not validated here so one bad value can't drop every schedule. */
      time: z.string().default('09:00'),
      /** 0 = Sunday … 6 = Saturday (weekly). */
      weekday: z.number().int().min(0).max(6).default(1),
      /** Hours between runs (interval). */
      hours: z.number().positive().default(24),
    })
    .prefault({}),
  /** null = the default model. */
  model: ModelRefSchema.nullable().default(null),
  /** The permission mode its chats run in. auto lets it run unattended; destructive commands and writes outside the folder still ask. */
  mode: z.enum(PERMISSION_MODES).default('ask'),
  /** What starts a run: the timer in `when`, or new mail in `mailTrigger.account`. "Run now" works for both. */
  trigger: z.enum(['time', 'mail']).default('time'),
  mailTrigger: z
    .object({
      /** Mail account id whose new messages start a run. */
      account: z.string().default(''),
      folder: z.string().default('INBOX'),
      /** Only messages whose sender contains this text ('' = any). */
      from: z.string().default(''),
      /** How often the account is checked. */
      everyMinutes: z.number().int().min(1).max(1440).default(5),
    })
    .prefault({}),
  /** Mail accounts the run may read and write from (ids; empty = all of them). */
  mailAccounts: z.array(z.string()).default([]),
  /** Notes sources the run may read (ids; empty = all of them). */
  notes: z.array(z.string()).default([]),
  /** What happens to emails the run writes: "review" waits in the Automations inbox for Send; "auto" sends them right away. */
  send: z
    .object({
      mode: z.enum(['review', 'auto']).default('review'),
      /** Most emails one run may send automatically; the rest wait for review. */
      maxPerRun: z.number().int().min(1).max(500).default(10),
      /** Most emails all automatic runs together may send in a day. */
      maxPerDay: z.number().int().min(1).max(2000).default(50),
      /** Adds the AI disclosure (`mail.aiDisclosure`) to the emails this automation writes; each draft can still be switched. */
      discloseAi: z.boolean().default(false),
    })
    .prefault({}),
  /** Chained actions once a run ends. */
  after: z
    .object({
      /** Where the run's summary goes: a desktop notification, a WhatsApp or iMessage text to you, or nowhere. */
      notify: z.enum(['none', 'desktop', 'whatsapp', 'imessage']).default('desktop'),
      /** Another automation's id to start when this run finishes without an error ('' = none). */
      runNext: z.string().default(''),
    })
    .prefault({}),
})
export type Schedule = z.infer<typeof ScheduleSchema>

/** An email account the mail tools read (IMAP) and send from (SMTP). Its password lives in the keychain as `mail:<id>`. */
export const MailAccountSchema = z.object({
  id: z.string().min(1),
  name: z.string().default('Mail'),
  enabled: z.boolean().default(true),
  /** Fills in the servers; "custom" is your own domain or any other host. */
  provider: z.enum(['gmail', 'outlook', 'custom']).default('custom'),
  address: z.string().default(''),
  /** The name customers see next to the address. */
  fromName: z.string().default(''),
  /** Login name, when it isn't the address. */
  username: z.string().default(''),
  imap: z.object({ host: z.string().default(''), port: z.number().int().min(1).max(65535).default(993), secure: z.boolean().default(true) }).prefault({}),
  smtp: z.object({ host: z.string().default(''), port: z.number().int().min(1).max(65535).default(465), secure: z.boolean().default(true) }).prefault({}),
  /** Added under every email written from this account. */
  signature: z.string().default(''),
})
export type MailAccount = z.infer<typeof MailAccountSchema>

/** Where notes come from: an Obsidian vault folder, Apple Notes (macOS), or Notion (token in the keychain as `notes:<id>`). */
export const NotesSourceSchema = z.object({
  id: z.string().min(1),
  name: z.string().default('Notes'),
  enabled: z.boolean().default(true),
  kind: z.enum(['obsidian', 'apple', 'notion']).default('obsidian'),
  /** The vault folder (Obsidian). */
  path: z.string().default(''),
  /** Apple Notes folder to read ('' = all folders). */
  folder: z.string().default(''),
})
export type NotesSource = z.infer<typeof NotesSourceSchema>

/** A bot's face: a drawn shape or animal, a picture, pixel art, or (from older versions) an emoji. Unknown kinds fall back to a shape. */
export const BotAvatarSchema = z.object({
  kind: z.enum(BOT_AVATAR_KINDS).catch('shape').default('shape'),
  shape: z.enum(BOT_SHAPES).optional().catch(undefined),
  pet: z.enum(BOT_PETS).optional().catch(undefined),
  /** Older bots' emoji avatar (kind `emoji`). */
  emoji: z.string().optional(),
  /** Path of a picture in `<data>/bots/` (kind `image`, or the PNG of kind `pixel`). */
  image: z.string().optional(),
  /** What the pixel avatar was made from: the user's extra prompt for an AI picture. Kept so the editor shows it again. */
  prompt: z.string().optional().catch(undefined),
  /** CSS color of the face, the row and the chat header. */
  color: z.string().default(DEFAULT_BOT_COLOR),
  /** Off: the shape and color follow the bot's name (see `faceForName`). */
  locked: z.boolean().default(false),
})
export type BotAvatar = z.infer<typeof BotAvatarSchema>

/** Older bots had `avatar` as an emoji or an image path, with `color` beside it. */
function migrateBot(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const b = { ...(raw as Record<string, unknown>) }
  const color = typeof b.color === 'string' && b.color ? b.color : undefined
  delete b.color
  if (typeof b.avatar === 'string') {
    const a = b.avatar.trim()
    const image = /[\\/]/.test(a) && /\.(png|jpe?g|gif|webp)$/i.test(a)
    b.avatar = image ? { kind: 'image', image: a, color: color ?? DEFAULT_BOT_COLOR, locked: true } : a ? { kind: 'emoji', emoji: a, color: color ?? DEFAULT_BOT_COLOR, locked: true } : undefined
  }
  if (!b.avatar || typeof b.avatar !== 'object') {
    // No face yet: one from the name, which keeps following the name until locked.
    const face = faceForName(typeof b.name === 'string' ? b.name : 'Bot')
    b.avatar = { kind: 'shape', shape: face.shape, color: color ?? face.color, locked: !!color }
  }
  return b
}

/**
 * A character the user chats with, in the sidebar's Bots tab. One ongoing chat per bot (its
 * latest), never listed with the coding sessions. The persona sets its tone and style; safety,
 * permission and tool rules stay as they are.
 */
/**
 * A bot's voice. Voices are per engine because a system voice id means nothing to OpenAI and
 * back. These are stock voices with a speaking style, not copies of anyone's real voice.
 */
export const BotVoiceSchema = z.object({
  /** A system voice (its voice URI); null = the Settings › Voice one. */
  system: z.string().max(200).nullable().default(null),
  /** An OpenAI voice such as `coral`; null = the Settings › Voice one. */
  openai: z.string().max(40).nullable().default(null),
  /** Speed; null = the Settings › Voice rate. */
  rate: z.number().min(0.5).max(2).nullable().default(null),
  /** System voices only. */
  pitch: z.number().min(0).max(2).default(1),
  /** How to deliver lines (gpt-4o-mini-tts `instructions`), e.g. "soft, shy, a little giggly". */
  style: z.string().max(600).default(''),
})
export type BotVoice = z.infer<typeof BotVoiceSchema>

export const BotSchema = z.preprocess(
  migrateBot,
  z.object({
    /** Stable id; also names the bot's own memory file (`<data>/memory/bots/<id>.md`). */
    id: z.string().min(1),
    /** A turned-off bot stays in the Bots tab, dimmed; its chats open as plain chats with a note. */
    enabled: z.boolean().default(true),
    name: z.string().default('Bot'),
    avatar: BotAvatarSchema.prefault({}),
    /** One line under the name ("Title" in the app). */
    tagline: z.string().default(''),
    /** Personality: who the bot is and how it talks. Added to the system prompt after the identity section. */
    persona: z.string().default(''),
    /** Shown as the bot's first message in a new chat; never sent to the model. */
    greeting: z.string().optional(),
    /** Unset = the default model. */
    model: ModelRefSchema.optional(),
    /** Unset = the model's own thinking setting. */
    thinking: z.enum(EFFORT_LEVELS).optional(),
    /** The permission mode its chats start in. Bots are autonomous by default; destructive commands and writes outside the folder still ask. */
    mode: z.enum(PERMISSION_MODES).default('auto'),
    /** Tool names it may use ('all', or a list; a trailing * matches a prefix such as mcp__github__*). Memory and skill tools follow `memory` and `skills`. */
    tools: z.union([z.literal('all'), z.array(z.string())]).default('all'),
    /** Skill names it may load. Unset = every skill. */
    skills: z.array(z.string()).optional(),
    /** shared: the usual memories. own: also a memory only this bot sees. off: no memory. */
    memory: z.enum(['shared', 'own', 'off']).default('own'),
    /** No notification when it finishes replying in the background. */
    muted: z.boolean().default(false),
    /** Folder its new chats run in. null = the folder on screen when the chat starts. */
    cwd: z.string().nullable().default(null),
    /** How it sounds when replies are read aloud and in hands-free mode. Unset = Settings › Voice. */
    voice: BotVoiceSchema.optional().catch(undefined),
  }),
)
export type Bot = z.infer<typeof BotSchema>

/**
 * A group chat where several bots talk with the user and with each other (the Bots tab's
 * Lobbies). Its transcript is a session with `meta.lobbyId`; replies are chat only, no tools.
 */
export const LobbySchema = z.object({
  id: z.string().min(1),
  name: z.string().default('Lobby'),
  /** Members in speaking order. Deleted or turned-off bots are skipped. */
  botIds: z.array(z.string()).default([]),
  /** After everyone answered you, how many more rounds the bots may talk among themselves. */
  maxRounds: z.number().int().min(0).max(10).catch(3).default(3),
})
export type Lobby = z.infer<typeof LobbySchema>

/** Bots new installs start with: none. (Older versions shipped Reviewer, Explainer and Shipper; saved copies stay.) */
export const STARTER_BOTS: Bot[] = []

/** Drops `experimental.bots`; the Bots tab is now `botOptions.enabled`, on by default. */
function migrateSettings(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const r = raw as Record<string, unknown>
  if (!('experimental' in r)) return raw
  const { experimental, ...rest } = r
  // Every install saved `experimental.bots: false` as the old default, so false can't be told apart
  // from a choice: both turn into the new default (on). A saved `botOptions` always wins.
  if (!rest.botOptions && experimental && typeof experimental === 'object') rest.botOptions = { enabled: true }
  return rest
}

export const SettingsSchema = z.object({
  providers: z
    .array(ProviderConfigSchema)
    .default(BUILTIN_PROVIDERS)
    // Saved settings predate newer built-ins; add any that are missing (built-ins can't be removed).
    .transform((list) => [...list.map(fixGoogleUrl), ...BUILTIN_PROVIDERS.filter((b) => !list.some((p) => p.id === b.id))]),

  models: z
    .object({
      // OpenRouter's free router: picks an available free model for each request.
      default: ModelRefSchema.default({ providerId: 'openrouter', modelId: 'openrouter/free' }),
      /** Model used to summarize old turns. Empty = use the active model. */
      compaction: ModelRefSchema.nullable().default(null),
      /** Model that names new chats after the first message. Empty = keep the first line as the title. */
      title: ModelRefSchema.nullable().default(null),
      /** Model that saves durable facts to memory after each turn. Empty = use the title model; neither = off. */
      memoryReview: ModelRefSchema.nullable().default(null),
      /** Speech-to-text model for the composer's mic button (an OpenAI-style `/audio/transcriptions` endpoint). Empty = off. */
      transcription: ModelRefSchema.nullable().default(null),
      /** Tried in order when the chat's model fails after its retries (rate limit, outage, not found, no key). */
      fallbacks: z.array(ModelRefSchema).default([]),
      favorites: z.array(ModelRefSchema).default([]),
      /** Most recently used models, newest first (maintained automatically). */
      recent: z.array(ModelRefSchema).default([]),
      picker: z
        .object({
          /** Hide paid models from providers that report pricing. */
          freeOnly: z.boolean().default(true),
          toolsOnly: z.boolean().default(true),
          sort: z.enum(['newest', 'name', 'context', 'price']).default('newest'),
          /** Provider groups folded shut in the model switcher. */
          collapsed: z.array(z.string()).default([]),
        })
        .prefault({}),
      /** Per-model overrides keyed by `${providerId}:${modelId}`. */
      overrides: z.record(z.string(), ModelOverrideSchema).default({}),
      temperature: z.number().min(0).max(2).nullable().default(null),
      maxTokens: z.number().int().positive().nullable().default(null),
      reasoningEffort: z.enum(EFFORT_LEVELS).nullable().default(null),
      /** Fallback context size when a provider doesn't report one. */
      defaultContextLength: z.number().int().positive().default(128_000),
    })
    .prefault({}),

  /** Mixture of Agents: several models answer, one combines their answers into the reply. */
  moa: z
    .object({
      /** On for chats that haven't set it themselves (the composer toggle). Only works once configured. */
      enabled: z.boolean().default(false),
      /** 2 to 4 models that answer in parallel, text only. */
      proposers: z
        .array(ModelRefSchema)
        .default([])
        .transform((l) => l.slice(0, 4)),
      /** Writes the reply from the proposals. */
      aggregator: ModelRefSchema.nullable().default(null),
      /** final: only the turn's final answer is mixed; tool steps run on the chat's model. */
      mode: z.enum(['final']).default('final'),
    })
    .prefault({}),

  agent: z
    .object({
      /** Earlier versions allowed up to 1000; a saved value above the cap is lowered to it instead of failing. */
      maxStepsPerTurn: z.preprocess((v) => (typeof v === 'number' && v > MAX_STEPS_PER_TURN ? MAX_STEPS_PER_TURN : v), z.number().int().min(1).max(MAX_STEPS_PER_TURN).default(200)),
      /** In Plan mode, send model steps through the provider's Batch API (about half price, slower). */
      batchInPlanMode: z.boolean().default(false),
      /** lean: a short system prompt that small models follow better. auto = lean for free models. */
      promptStyle: z.enum(['auto', 'full', 'lean']).default('auto'),
      customInstructions: z.string().default(''),
      /** Replace the built-in system prompt entirely (advanced). */
      systemPromptOverride: z.string().default(''),
      compactionEnabled: z.boolean().default(true),
      compactionThreshold: z.number().min(0.3).max(0.98).default(0.8),
      toolOutputMaxChars: z.number().int().min(1000).default(30_000),
      bashTimeoutSec: z.number().int().min(1).max(3600).default(120),
      /** Empty = platform default: /bin/bash; on Windows Git Bash, else PowerShell 7, else Windows PowerShell. */
      shell: z.string().default(''),
      projectInstructionFiles: z.array(z.string()).default(['AGENTS.md', 'HARNESS.md', 'CLAUDE.md']),
      requestRetries: z.number().int().min(0).max(10).default(3),
      /** Stop waiting when a hosted provider sends nothing for this long. 0 = wait forever. */
      stallTimeoutSec: z.number().int().min(0).max(3600).default(90),
      subagents: z
        .object({
          /** Gives the agent the `task` tool. */
          enabled: z.boolean().default(true),
          /** null = the chat's own model. A cheaper or free model is a good fit for searching. */
          model: ModelRefSchema.nullable().default(null),
          maxSteps: z.number().int().min(1).max(500).default(50),
          /** How many subagents may run at the same time. */
          maxParallel: z.number().int().min(1).max(8).default(3),
          /** Allow "general" subagents that edit and run commands (still subject to permissions). */
          allowWrite: z.boolean().default(true),
        })
        .prefault({}),
    })
    .prefault({}),

  permissions: z
    .object({
      mode: z.enum(['ask', 'acceptEdits', 'plan', 'auto']).default('ask'),
      allow: z.array(z.string()).default([]),
      deny: z.array(z.string()).default(['bash(rm -rf /*)']),
      allowOutsideWorkspace: z.boolean().default(false),
      /** Ask before deleting files or discarding git history, even in auto mode. */
      confirmDestructive: z.boolean().default(true),
    })
    .prefault({}),

  tools: z
    .object({
      disabled: z.array(z.string()).default([]),
      /** Skill names turned off: not listed in the prompt and not loadable, but kept on disk. */
      disabledSkills: z.array(z.string()).default([]),
      /** Project tool code runs on open, so it's opt-in (a cloned repo could contain anything). */
      loadProjectExtensions: z.boolean().default(false),
      loadUserExtensions: z.boolean().default(true),
      /** After an edit, check the file with the project's linter or a syntax check and show the model any problems. */
      checkAfterEdit: z.boolean().default(true),
      /** How long the after-edit check may run before it gives up. */
      checkTimeoutSec: z.number().int().min(5).max(300).default(30),
      /** Run bash in the OS sandbox (macOS sandbox-exec, Linux bubblewrap): it may read anything but write only to the workspace, temp folders, tool caches and `writable`. Network stays open. */
      sandbox: z
        .object({
          enabled: z.boolean().default(false),
          /** Extra folders commands may write to; `~/` means the home folder. */
          writable: z.array(z.string()).default([]),
        })
        .prefault({}),
      webSearch: z
        .object({
          /**
           * auto: Brave/Tavily APIs if you added a (free-tier) key, else keyless DuckDuckGo, then Brave's public page.
           * duckduckgo: keyless only. brave/tavily: that API only (key). searxng: your instance (URL).
           */
          backend: z.enum(['auto', 'duckduckgo', 'brave', 'tavily', 'searxng']).default('auto'),
          searxngUrl: z.string().default(''),
        })
        .prefault({}),
      /** The browser / browser_read tools drive a local Chrome, Edge, Brave or Chromium; hidden when none is found. */
      browser: z
        .object({
          enabled: z.boolean().default(true),
          /** Browser executable; empty = detect. */
          path: z.string().default(''),
          /** Run without a window. */
          headless: z.boolean().default(true),
          /** Keep one browser profile in the data folder, so sites stay signed in between chats. Off = a fresh profile each time, deleted afterwards. */
          keepLogins: z.boolean().default(false),
        })
        .prefault({}),
    })
    .prefault({}),

  memory: z
    .object({
      /** Lets the agent save facts across chats (remember/forget tools) and shows them in the prompt. */
      enabled: z.boolean().default(true),
      /** Size limit per scope (project, global). */
      maxChars: z.number().int().min(500).max(50_000).default(6000),
      /** After each finished turn, the memory model saves lasting facts (needs a memory or chat naming model). */
      autoReview: z.boolean().default(true),
    })
    .prefault({}),

  /** Shell commands run around tool calls. Settings only, never from project files. */
  hooks: z
    .object({
      /** Exit code 2 blocks the call; stderr is the reason the model sees. */
      preTool: z.array(HookRuleSchema).default([]),
      /** Stdout is added to the tool result; exit code 2 adds stderr as feedback. */
      postTool: z.array(HookRuleSchema).default([]),
    })
    .prefault({}),

  mcp: z
    .object({
      servers: z.array(McpServerSchema).default([]),
    })
    .prefault({}),

  schedules: z.array(ScheduleSchema).default([]),

  /** Email accounts for automations and the mail tools. */
  mail: z
    .object({
      accounts: z.array(MailAccountSchema).default([]),
      /** Addresses or domains (`@example.com`) emails are never sent to. */
      blocklist: z.array(z.string()).default([]),
      /** The line "Disclose AI" adds above the signature. */
      aiDisclosure: z.string().default('This email was written with help from AI.'),
    })
    .prefault({}),

  /** Notes the notes tools can read. */
  notes: z
    .object({
      sources: z.array(NotesSourceSchema).default([]),
    })
    .prefault({}),

  /** Characters to chat with (the sidebar's Bots tab). */
  bots: z.array(BotSchema).default(() => structuredClone(STARTER_BOTS)),

  /** Group chats with several bots (the Bots tab's Lobbies). */
  lobbies: z.array(LobbySchema).default([]),

  /** The Bots tab as a whole. */
  botOptions: z
    .object({
      /** Shows the Bots tab. Off: bot chats open as plain chats in their folders; bots and their memories are kept. */
      enabled: z.boolean().default(true),
      /** No notifications from any bot. */
      muted: z.boolean().default(false),
    })
    .prefault({}),

  /** Reaching the agent from other apps, while this app is open. */
  gateways: z
    .object({
      /** macOS only: texts from your own numbers/Apple ID emails run in a chat; the reply goes back through Messages. */
      imessage: z
        .object({
          enabled: z.boolean().default(false),
          /** Allowed senders, normalized: phones as E.164 (+15551234567), emails lowercased. Empty = nobody. */
          senders: z.array(z.string()).default([]),
          /** Folder the chats run in. Required. */
          cwd: z.string().default(''),
          /** A bot for the chats (only while bots are on). */
          botId: z.string().nullable().default(null),
          /** Ask by default, so approvals come back to the app. */
          mode: z.enum(PERMISSION_MODES).default('ask'),
          /** Start a fresh chat when a message arrives after this many quiet hours (a daily reset). null = keep one chat. */
          newChatAfterHours: z.number().min(1).max(24 * 30).nullable().catch(null).default(null),
          pollSeconds: z.number().int().min(2).max(300).default(5),
        })
        .prefault({}),
      /**
       * Your own WhatsApp account, linked like WhatsApp Web: messages you write in "Message
       * yourself" run in one chat and the reply comes back there. Nothing else is read as a prompt.
       * Turning it on downloads Baileys into the data folder (see `gateways/whatsapp-install.ts`).
       */
      whatsapp: z
        .object({
          enabled: z.boolean().default(false),
          /** Folder the chat runs in. Required. */
          cwd: z.string().default(''),
          /** A bot for the chat (only while bots are on). */
          botId: z.string().nullable().default(null),
          mode: z.enum(PERMISSION_MODES).default('ask'),
          /** Start a fresh chat when a message arrives after this many quiet hours (a daily reset). null = keep one chat. */
          newChatAfterHours: z.number().min(1).max(24 * 30).nullable().catch(null).default(null),
          /** Starts every reply, so replies read as the bot's in your own chat. Messages starting with it are never prompts. */
          prefix: z.string().max(40).default('🌸 '),
        })
        .prefault({}),
    })
    .prefault({}),


  sessions: z
    .object({
      /** Delete chats not touched for this many days. null = keep them forever. */
      retentionDays: z.number().int().min(1).max(3650).nullable().default(null),
    })
    .prefault({}),

  /** Settings › Models › Local models (llama.cpp). */
  localModels: z
    .object({
      /** Context size per local model id; missing = picked automatically for this machine. */
      context: z.record(z.string(), z.number().int().min(2048).max(1_048_576)).catch({}).default({}),
      /** Stop llama-server after this many idle minutes, freeing its memory. null = keep it loaded. */
      unloadAfterMin: z.number().int().min(1).max(1440).nullable().catch(15).default(15),
    })
    .prefault({}),

  /** Rebound keyboard shortcuts: action id → combo like "Mod+K" (Mod = ⌘ on macOS, Ctrl elsewhere). Missing = the default. */
  shortcuts: z.record(z.string(), z.string()).default({}),

  voice: z
    .object({
      /** auto: the downloaded local model when there is one, else the transcription model under Models. */
      engine: z.enum(['auto', 'local', 'provider']).default('auto'),
      /** Which downloaded whisper.cpp model to use (and to download). */
      localModel: z.enum(['tiny', 'base', 'small']).default('base'),
      /** Shows the mic button when an engine is set up. */
      enabled: z.boolean().default(true),
      /** A recording stops and is transcribed after this long. */
      maxRecordingSec: z.number().int().min(10).max(600).default(120),
      /** Spoken language as an ISO 639-1 code ("en", "tr"); empty = detect. */
      language: z.string().max(8).default(''),
      /** Send the message as soon as the recording is transcribed, instead of leaving it in the message box. */
      autoSend: z.boolean().default(false),
      /** Text to speech: reading replies aloud. */
      tts: z
        .preprocess(
          // A provider this version doesn't have (e.g. an earlier build's 'edge') falls back to the system voice; its voice name wouldn't fit.
          (v) => (v && typeof v === 'object' && 'provider' in v && !(TTS_PROVIDERS as readonly unknown[]).includes((v as { provider: unknown }).provider) ? { ...v, provider: 'system', voice: null } : v),
          z.object({
          /** system: the OS voice in the app; openai: `/audio/speech` through a provider key. */
          provider: z.enum(TTS_PROVIDERS).default('system'),
          /** A voice of the chosen provider (system: the voice URI; openai: e.g. `alloy`); null = its default. */
          voice: z.string().max(200).nullable().default(null),
          /** Speak each finished reply in the chat on screen. */
          readAloud: z.boolean().default(false),
          rate: z.number().min(0.5).max(2).default(1),
          openai: z
            .object({
              /** A provider speaking the OpenAI API, with a key. */
              providerId: z.string().default('openai'),
              model: z.enum(OPENAI_TTS_MODELS).default('gpt-4o-mini-tts'),
            })
            .prefault({}),
          }),
        )
        .prefault({}),
    })
    .prefault({}),

  /** AI pictures, picture edits, speech and video (the media tools and the Media tab), through providers with keys. */
  media: z
    .object({
      /** Offers the media tools to the agent. The Media tab works either way. */
      enabled: z.boolean().default(true),
      /** Where the tools save files, relative to the project folder. */
      folder: z.string().max(200).default('media'),
      /** The model for each kind; null = the first provider with a key that makes it (OpenAI, Google AI Studio, OpenRouter), with its default model. */
      image: ModelRefSchema.nullable().default(null),
      edit: ModelRefSchema.nullable().default(null),
      speech: ModelRefSchema.nullable().default(null),
      video: ModelRefSchema.nullable().default(null),
      /** The speech voice; empty = the provider's default. */
      voice: z.string().max(100).default(''),
      /** Picture quality where the model takes one (OpenAI): low is cheapest. */
      quality: z.enum(['low', 'medium', 'high']).default('medium'),
      /** Default length of a video in seconds (rounded to what the model takes). */
      videoSeconds: z.number().int().min(4).max(12).default(8),
    })
    .prefault({}),

  /** Who the user is, from onboarding or Settings › Profile. Shapes the prompt's `profile` section. */
  profile: z
    .object({
      /** What the agent calls the user; empty = no name. */
      name: z.string().max(80).default(''),
      role: z.enum(PROFILE_ROLES).nullable().default(null),
      experience: z.enum(PROFILE_EXPERIENCE).nullable().default(null),
      /** What they mainly use the app for. */
      uses: z.array(z.enum(PROFILE_USES)).default([]),
      /** The language the agent replies in, in English ("Turkish"); empty = the language of the user's messages. The UI stays English. */
      language: z.string().max(40).default(''),
    })
    .prefault({}),

  privacy: z
    .object({
      /** Send anonymous usage counts and error reports (Settings › About › Privacy). Never prompts, code, file names, paths or keys. */
      shareUsage: z.boolean().default(true),
    })
    .prefault({}),

  usage: z
    .object({
      showCost: z.boolean().default(true),
      showPerMessageUsage: z.boolean().default(true),
      sessionBudgetUsd: z.number().min(0).nullable().default(null),
      dailyBudgetUsd: z.number().min(0).nullable().default(null),
      /** 'warn' shows a banner, 'stop' refuses further requests. */
      budgetAction: z.enum(['warn', 'stop']).default('warn'),
    })
    .prefault({}),

  appearance: z
    .object({
      theme: z.enum(['system', 'dark', 'light', 'oled', 'sepia', 'contrast']).default('system'),
      fontSize: z.number().int().min(10).max(24).default(14),
      /** Interface and chat font (a CSS font stack); empty = the system font. */
      fontFamily: z.string().default(''),
      codeFontFamily: z.string().default('ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'),
      density: z.enum(['comfortable', 'compact']).default('comfortable'),
      expandToolCalls: z.boolean().default(false),
      showReasoning: z.boolean().default(true),
      sendWithEnter: z.boolean().default(true),
      /** basic: sidebar and chat. elite: also a right panel (files, changes) and a bottom terminal, open at launch. */
      layout: z.enum(['basic', 'elite']).default('basic'),
      /** Interface language; `system` follows the OS locale (English if it isn't supported). */
      language: z.enum(['system', 'en', 'az', 'tr', 'ru']).catch('system').default('system'),
    })
    .prefault({}),

  app: z
    .object({
      autoUpdate: z.boolean().default(true),
      /** System notification when a chat you're not looking at finishes or needs approval. */
      notifications: z.boolean().default(true),
      /** Which background-chat events notify (when `notifications` is on). */
      notify: z
        .object({
          finished: z.boolean().default(true),
          /** Stopped with an error, at the step limit or at the budget. */
          failed: z.boolean().default(true),
          approval: z.boolean().default(true),
          question: z.boolean().default(true),
        })
        .prefault({}),
      /** Start the app when you log in (macOS and Windows). */
      launchAtLogin: z.boolean().default(false),
      /** On launch, show the last folder's most recent chat; off starts a new chat there. */
      resumeLastChat: z.boolean().default(true),
      /** Stop the computer from sleeping: never, while a chat is working, or while the app is open. */
      keepAwake: z.enum(['off', 'working', 'always']).default('off'),
      /** The desktop status bar shows the app's memory and CPU (Settings › Logs & performance). */
      showResources: z.boolean().default(false),
      lastWorkspace: z.string().nullable().default(null),
      /** Folders shown in the sidebar, in order. */
      openWorkspaces: z.array(z.string()).default([]),
      /** Provider cards folded shut in Settings › Providers › API keys. */
      collapsedProviders: z.array(z.string()).default([]),
      recentWorkspaces: z.array(z.string()).default([]),
      /** First-run setup was finished or skipped. Existing installs are marked onboarded at launch. */
      onboarded: z.boolean().default(false),
      /** The layout picker was answered (it shows once). */
      layoutChosen: z.boolean().default(false),
      /** The note about Nino, the new app, was dismissed. */
      ninoNoteSeen: z.boolean().default(false),
      /** Plugin suggestions dismissed on the Welcome screen. */
      skippedPlugins: z.array(z.string()).default([]),
      /** Sizes (px) and open state of the right and bottom panels. */
      panels: z
        .object({
          right: z.number().int().min(220).max(1200).default(360),
          bottom: z.number().int().min(120).max(1000).default(260),
          rightOpen: z.boolean().default(false),
          bottomOpen: z.boolean().default(false),
        })
        .prefault({}),
    })
    .prefault({}),
})

export type Settings = z.infer<typeof SettingsSchema>

export function parseSettings(input: unknown): Settings {
  const raw = migrateSettings(input)
  const res = SettingsSchema.safeParse(raw ?? {})
  if (res.success) return res.data
  // Corrupt/partial settings should never brick the app: fall back section by section.
  const base = SettingsSchema.parse({})
  if (raw && typeof raw === 'object') {
    for (const key of Object.keys(base) as (keyof Settings)[]) {
      const one = SettingsSchema.shape[key].safeParse((raw as Record<string, unknown>)[key])
      if (one.success) (base as Record<string, unknown>)[key] = one.data
    }
  }
  return base
}

export function defaultSettings(): Settings {
  return SettingsSchema.parse({})
}

export function modelKey(ref: { providerId: string; modelId: string }): string {
  return `${ref.providerId}:${ref.modelId}`
}
