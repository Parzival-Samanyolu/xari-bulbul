import fs from 'node:fs'
import path from 'node:path'
import {
  AFK_PHRASE,
  Agent,
  AccountCooldowns,
  ChatGptAuth,
  ChatGptAuthError,
  CHATGPT_PROVIDER_ID,
  accountKeyId,
  accountOrder,
  activeAccountKey,
  hasAccountKey,
  isAfkPhrase,
  sandboxSupport,
  providerAccounts,
  DEFAULT_ACCOUNT_ID,
  activeBot,
  avatarPrompt,
  botThreads,
  generateImage,
  hasAvatarFile,
  IMAGE_MODELS,
  imageProviderKind,
  chatBot,
  chatDefaults,
  chatPreview,
  isBotChat,
  latestBotThread,
  shownBots,
  LobbyChat,
  lobbyBots,
  lobbySpeakers,
  shownLobbies,
  McpManager,
  MemoryStore,
  type MemoryFact,
  Permissions,
  ProviderRegistry,
  SAVE_SKILL_TOOL,
  SEARCH_KEY_ID,
  findBrowser,
  IMessageGateway,
  WhatsAppGateway,
  SessionStore,
  USER_EXT_DIR,
  UsageTracker,
  assembleTools,
  builtinTools,
  expandSlashCommand,
  skillCommands,
  imageFromData,
  loadAttachment,
  loadExtensions,
  loadSettingsFile,
  newSession,
  PROVIDER_PRESETS,
  ProviderError,
  BUILTIN_PROVIDERS,
  LOCAL_PROVIDER_ID,
  upsertLocalProvider,
  canTranscribe,
  checkpointChanges,
  listDir,
  readPreview,
  rootFor,
  chooseVoiceEngine,
  installWhisperBinary,
  installWhisperModel,
  localWhisperStatus,
  pickWhisperModel,
  providerReady,
  removeWhisper,
  runWhisperCli,
  transcribe,
  openaiSpeech,
  speechModelTakesSpeed,
  WHISPER_MODELS,
  whisperModelPath,
  pushRecent,
  parseSettings,
  patchLiveSettings,
  readLiveSettings,
  saveSettingsFile,
  exportSettings,
  importSettings,
  resetSettings,
  guessProviderApi,
  ProviderConfigSchema,
  projectExtDir,
  PLUGIN_CATALOG,
  SKILL_CATALOG,
  mcpToolName,
  skillTokens,
  installSkill,
  listRepoSkills,
  parseRepoRef,
  readInstalledSkills,
  searchSkillRepos,
  skillTreeUrl,
  writeInstalledSkills,
  type FoundSkill,
  type InstalledSkill,
  activePlugins,
  detectPlugins,
  installPlugin,
  mergePluginServers,
  pluginDir,
  pluginMcpServers,
  pluginRoot,
  pluginTreeUrl,
  readInstalled,
  uninstallPlugin,
  writeInstalled,
  type InstalledPlugin,
  type PluginScope,
  type AgentEvent,
  type DirListing,
  type FileAttachment,
  type FileChange,
  type FilePreview,
  type ImageAttachment,
  type LoadedExtensions,
  type SlashCommand,
  type ModelRef,
  type PermissionAnswer,
  type PermissionMode,
  type QuestionRequest,
  type Schedule,
  type RunTrigger,
  mailSecretId,
  notesSecretId,
  parseAddressList,
  runSummary,
  type Session,
  type SessionMeta,
  type Settings,
  type TelemetrySink,
  type SystemInfo,
  appSession,
  appSnapshot,
  installedModels,
  telemetryModel,
  telemetryProvider,
  type Tool,
  type WhisperModelId,
  settingsPath,
  computeStats,
} from '@harness/core'
import { fetchSynapseAccount, SYNAPSE_PROVIDER_ID, type SynapseAccount } from '@harness/core/synapse'
import type { AccountView, AppState, AttachmentInput, BotAvatarRequest, CatalogSkillInfo, FoundSkillInfo, SkillRepoHit, BotRow, LobbyRow, EndpointProbe, EndpointProbeInput, ExtensionsInfo, MemoryInfo, PluginInfo, ProviderTestResult, SessionView, UiEvent, UndoResult, SpeechAudio, VoiceDownload, VoiceState, UsageStatsView } from '../shared/ipc'
import { LocalModels } from './local-models'
import { AppError, systemLanguages, tm } from './i18n'
import { log } from './logger'
import type { KnownChild } from './resources'
import { EDITION } from '../shared/edition'
import { Automations } from './automations'
import { Scheduler } from './scheduler'
import { settingsTools, type SettingsToolHost } from './settings-tools'
import { SecretStore } from './secrets'
import { Terminals } from './terminals'
import { isMediaFile, MediaStudio } from './media'

const MAX_ATTACHMENTS = 10

/** MCP bearer tokens live next to API keys, under their own prefix. */
const mcpSecretId = (serverId: string) => `mcp:${serverId}`

/** Built-in slash commands; the composer shows their descriptions from `chat.slash.*` in the interface language. */
const BUILTIN_COMMANDS = [
  { name: 'compact', description: 'Summarize older messages to free up context', source: 'builtin' as const },
  { name: 'clear', description: 'Start a new chat', source: 'builtin' as const },
  { name: 'model', description: 'Open the model switcher', source: 'builtin' as const },
  { name: 'mode', description: 'Cycle the permission mode', source: 'builtin' as const },
  { name: 'undo', description: 'Put back the files the last turn changed', source: 'builtin' as const },
]

interface Running {
  agent: Agent
  permissions: Permissions
}

export interface BackgroundNotice {
  sessionId: string
  /** Which `app.notify` switch decides whether it's shown. */
  kind: keyof Settings['app']['notify']
  title: string
  body: string
}

const DAY_MS = 86_400_000

const BOT_IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }
const MAX_AVATAR_BYTES = 1_000_000

/**
 * Owns all engine state for the app. Every open chat has its own agent, so chats keep
 * working while you view another one. One chat is "active" (shown in the window).
 */
export class AppController {
  private settings: Settings
  private readonly secrets: SecretStore
  /** "Continue with ChatGPT": the user's ChatGPT plan pays for the `chatgpt` provider. */
  private readonly chatgpt: ChatGptAuth
  /** Provider accounts resting after a rate limit, quota or key error; kept across registry rebuilds. */
  private readonly cooldowns = new AccountCooldowns()
  /** The Media tab's gallery and jobs. */
  readonly media: MediaStudio
  private registry!: ProviderRegistry
  private readonly usage: UsageTracker
  private readonly store: SessionStore
  private readonly memory: MemoryStore
  private readonly mcp: McpManager
  private mcpTimer: NodeJS.Timeout | null = null
  private readonly scheduler: Scheduler
  /** The Automations inbox, mail accounts, notes and new-mail triggers. */
  private readonly automations: Automations
  /** How each chat's last turn ended, for automation runs. */
  private lastTurnEnd = new Map<string, string>()
  private readonly imessage: IMessageGateway
  private readonly whatsapp: WhatsAppGateway
  private catchUpTimer: NodeJS.Timeout | null = null
  private voiceDownload: { ac: AbortController; progress: VoiceDownload } | null = null
  /** Local models (llama.cpp): runtime, downloads and the running llama-server. */
  readonly local: LocalModels
  private ext: LoadedExtensions = { tools: [], commands: [], skills: [], errors: [] }
  /** Plugins from the catalog that are installed (`<dataDir>/plugins.json`). */
  private plugins: InstalledPlugin[]
  /** Catalog plugins whose app was found at launch: id → the path that matched. */
  private readonly detected: Record<string, string>
  /** The plugin being installed or removed. */
  private pluginBusy: string | null = null
  private installedSkills: InstalledSkill[] = []
  private skillBusy: string | null = null
  /** Skills `browseSkills` returned, by key, so an install uses exactly what was shown. */
  private foundSkills = new Map<string, FoundSkill>()
  private readonly terminals: Terminals
  private tools: Tool[] = builtinTools()
  private workspace: string | null = null
  private agents = new Map<string, Running>()
  private activeId: string | null = null
  /** Chats deleted while their agent was still winding down; never save them again. */
  private removed = new Set<string>()
  private mode: PermissionMode
  /** Chats an automation is running right now: nobody is watching, so their questions are answered at once. */
  private unattended = new Set<string>()
  private pending = new Map<string, { sessionId: string; resolve: (a: PermissionAnswer) => void }>()
  /** Open ask_user questions, keyed like approvals. */
  private questions = new Map<string, { sessionId: string; request: QuestionRequest; resolve: (text: string) => void }>()
  /** Every saved chat's metadata, read from disk once and then kept current, so state pushes don't re-read every file. */
  private index: Map<string, SessionMeta> | null = null
  /** Bot image avatars read so far: path → data URL ('' when unreadable). */
  private avatarCache = new Map<string, string>()
  /** Bots that finished replying while another chat was on screen. */
  private unreadBots = new Set<string>()
  /** Open lobby transcripts by session id; they keep talking while another chat is on screen. */
  private lobbies = new Map<string, LobbyChat>()
  /** Lobbies whose bots said something while another chat was on screen. */
  private unreadLobbies = new Set<string>()
  /** For share info's `app.session`: when the app started and which chats got a message since. */
  private readonly startedAt = Date.now()
  private readonly chatsSentIn = new Set<string>()
  readonly paths: AppState['paths']

  constructor(
    private readonly dataDir: string,
    private readonly version: string,
    private readonly send: (e: UiEvent) => void,
    private readonly notify: (n: BackgroundNotice) => void = () => {},
    private readonly opts: {
      telemetry?: TelemetrySink
      shareInfoOff?: boolean
      /** The app's copy of the WhatsApp bridge source. */
      whatsappBridge?: string
      /** Called with `appearance.language` when it changes, so main's menus and dialogs follow. */
      onLanguage?: (setting: string) => void
      /** Called after settings changed from inside a chat (the agent's settings tool), so main can apply desktop-level ones. */
      onSettingsChanged?: () => void
    } = {},
  ) {
    this.paths = {
      data: dataDir,
      sessions: path.join(dataDir, 'sessions'),
      usage: path.join(dataDir, 'usage.jsonl'),
    }
    this.settings = this.loadSettings()
    this.mode = this.settings.permissions.mode
    this.secrets = new SecretStore(path.join(dataDir, 'secrets.json'))
    // HARNESS_CHATGPT_ISSUER points sign-in at a fake server, for end-to-end tests only.
    this.chatgpt = new ChatGptAuth({ dataDir, secrets: this.secrets, appName: EDITION.asciiName, issuer: process.env.HARNESS_CHATGPT_ISSUER || undefined })
    this.markExistingInstallOnboarded()
    this.usage = new UsageTracker(this.paths.usage)
    // Every model request (chat steps, subagents, titles, memory review, compaction) counts toward share info's per-model totals.
    this.usage.onRecord((r) =>
      this.modelUsage({ providerId: r.providerId, modelId: r.modelId }, { turns: 1, input: r.promptTokens, output: r.completionTokens, cached: r.cachedTokens, cost: r.cost }),
    )
    this.media = new MediaStudio(path.join(dataDir, 'media'), {
      settings: () => this.settings,
      key: (id) => this.secrets.get(id),
      cooldowns: this.cooldowns,
      record: (r) => this.usage.record(r),
      progress: (runId, text) => this.send({ type: 'media_progress', runId, text }),
    })
    this.store = new SessionStore(this.paths.sessions)
    this.memory = new MemoryStore(path.join(dataDir, 'memory'), this.settings.memory.maxChars)
    this.terminals = new Terminals(send)
    this.plugins = readInstalled(dataDir)
    this.installedSkills = readInstalledSkills(dataDir)
    // Stat only: nothing is started to look for apps.
    this.detected = detectPlugins(PLUGIN_CATALOG)
    this.mcp = new McpManager({
      clientVersion: version,
      secret: (id) => this.secrets.get(mcpSecretId(id)),
      // Servers connect in the background; batch their updates into one tool refresh.
      onChange: () => {
        this.logMcp()
        if (this.mcpTimer) return
        this.mcpTimer = setTimeout(() => {
          this.mcpTimer = null
          this.applyTools()
          this.pushState()
        }, 50)
      },
    })
    this.scheduler = new Scheduler(
      path.join(dataDir, 'schedules.json'),
      () => this.settings.schedules,
      (s, why, extra) => this.runScheduled(s, why, extra),
      () => this.pushState(),
    )
    this.automations = new Automations({
      dataDir,
      settings: () => this.settings,
      secret: (id) => this.secrets.get(id),
      trigger: (id, why, extra) => this.scheduler.trigger(id, why, extra),
      onChange: () => this.pushStateSoon(),
    })
    this.imessage = new IMessageGateway({
      stateFile: path.join(dataDir, 'gateways.json'),
      config: () => this.settings.gateways.imessage,
      run: (sender, text) => this.runGatewayMessage('imessage', sender, text),
      onChange: () => this.pushState(),
    })
    this.whatsapp = new WhatsAppGateway({
      dataDir,
      bridgeSource: opts.whatsappBridge ?? path.join(dataDir, 'whatsapp-bridge-source'),
      config: () => this.settings.gateways.whatsapp,
      run: (text) => this.runGatewayMessage('whatsapp', 'self', text),
      onChange: () => this.pushStateSoon(),
    })

    this.local = new LocalModels({
      dataDir,
      send,
      providers: () => this.settings.providers,
      setProviders: (providers, rebuild) => {
        this.settings = { ...this.settings, providers }
        this.saveSettings()
        if (rebuild) this.buildRegistry()
        this.pushState()
      },
      retries: () => this.settings.agent.requestRetries,
      options: () => this.settings.localModels,
    })
    // A llama-server must not outlive the app, even when quitting skips dispose().
    process.once('exit', () => this.local.server.killNow())
    this.buildRegistry()
  }

  /** Share-info counter (a no-op unless main passed a client and the user allows it). */
  private count(name: string, props?: Record<string, string | number | boolean>) {
    try {
      this.opts.telemetry?.count(name, props)
    } catch {
      /* never let share info break a feature */
    }
  }

  /** Share-info model totals, with custom providers and endpoints sent as 'custom'. */
  private modelUsage(ref: ModelRef, delta: Parameters<TelemetrySink['modelUsage']>[2]) {
    try {
      if (!this.opts.telemetry) return
      const { provider, model } = telemetryModel(ref, this.settings.providers)
      this.opts.telemetry.modelUsage(provider, model, delta)
    } catch {
      /* never let share info break a feature */
    }
  }

  /** A tool's kind for share info: MCP and extension tool names can carry the user's own names. */
  private toolKind(name: string): string {
    const tool = this.tools.find((t) => t.name === name)
    return tool?.source === 'mcp' ? 'mcp' : tool?.source && tool.source !== 'builtin' ? 'extension' : (tool?.kind ?? 'other')
  }

  /** Share info's `app.snapshot`: system buckets and the shape of the settings, never names, paths or contents. */
  telemetrySnapshot(system: SystemInfo, packaged: boolean) {
    return appSnapshot(this.settings, system, {
      connectedProviders: this.settings.providers.filter((p) => p.enabled && this.isReady(p.id)).length,
      plugins: this.plugins.length,
      skills: this.ext.skills.length,
      localModels: (() => {
        try {
          return installedModels(this.dataDir).length
        } catch {
          return 0
        }
      })(),
      voice: this.voiceState().engine != null,
      packaged,
    })
  }

  /** Share info's `app.session`: minutes the app has been open and how many chats got a message. */
  telemetrySession() {
    return appSession(this.startedAt, Date.now(), this.chatsSentIn.size)
  }

  /**
   * First-run setup is for new installs. A settings file from before it existed (no
   * `app.onboarded`) that shows the app was used (a saved key, chats, folders, a custom provider
   * or a layout choice) counts as onboarded, so existing users never see it.
   */
  private markExistingInstallOnboarded() {
    if (this.settings.app.onboarded) return
    let raw: { app?: Record<string, unknown> } | null = null
    try {
      raw = JSON.parse(fs.readFileSync(settingsPath(this.dataDir), 'utf8'))
    } catch {
      return
    }
    if (!raw || typeof raw !== 'object' || (raw.app && 'onboarded' in raw.app)) return
    const s = this.settings
    const used =
      s.app.layoutChosen ||
      s.app.openWorkspaces.length > 0 ||
      s.app.recentWorkspaces.length > 0 ||
      s.providers.some((p) => !BUILTIN_PROVIDERS.some((b) => b.id === p.id) || this.hasKey(p)) ||
      (fs.existsSync(this.paths.sessions) && fs.readdirSync(this.paths.sessions).some((f) => f.endsWith('.json')))
    // Saved either way, so the check runs once: a new user who quits halfway through setup still sees it next time.
    this.settings = { ...s, app: { ...s.app, onboarded: used } }
    this.saveSettings()
  }

  /** The agent for the chat shown in the window. */
  private get agent(): Agent | null {
    return (this.activeId && this.agents.get(this.activeId)?.agent) || null
  }

  /** The lobby shown in the window, if the chat on screen is one. */
  private get lobby(): LobbyChat | null {
    return (this.activeId && this.lobbies.get(this.activeId)) || null
  }

  // ---------- settings ----------

  private loadSettings(): Settings {
    return loadSettingsFile(this.dataDir)
  }

  private saveSettings() {
    saveSettingsFile(this.dataDir, this.settings)
  }

  getSettings(): Settings {
    return this.settings
  }

  /** `prune: false` skips deleting old chats when the retention setting changed (import, reset). */
  async setSettings(next: unknown, opts: { prune?: boolean } = {}): Promise<AppState> {
    const prev = this.settings
    this.settings = parseSettings(next)
    this.saveSettings()
    this.memory.maxChars = this.settings.memory.maxChars
    if (JSON.stringify(prev.providers) !== JSON.stringify(this.settings.providers) || prev.agent.requestRetries !== this.settings.agent.requestRetries) {
      this.buildRegistry()
    }
    if (prev.tools.loadProjectExtensions !== this.settings.tools.loadProjectExtensions || prev.tools.loadUserExtensions !== this.settings.tools.loadUserExtensions) {
      await this.reloadExtensions()
    }
    if (JSON.stringify(prev.mcp) !== JSON.stringify(this.settings.mcp)) void this.mcp.sync(this.settings.mcp.servers)
    if (JSON.stringify(prev.schedules) !== JSON.stringify(this.settings.schedules)) this.scheduler.arm()
    if (JSON.stringify(prev.gateways.imessage) !== JSON.stringify(this.settings.gateways.imessage)) this.imessage.sync()
    if (JSON.stringify(prev.gateways.whatsapp) !== JSON.stringify(this.settings.gateways.whatsapp)) this.whatsapp.sync()
    if (opts.prune !== false && prev.sessions.retentionDays !== this.settings.sessions.retentionDays) this.pruneSessions()
    if (JSON.stringify(prev.bots) !== JSON.stringify(this.settings.bots)) this.cleanBotImages()
    this.lobbiesChanged(prev)
    if (prev.appearance.language !== this.settings.appearance.language) this.opts.onLanguage?.(this.settings.appearance.language)
    for (const r of this.agents.values()) {
      r.agent.updateSettings(this.settings)
      // A bot chat follows its bot's mode when that changes (the bot turned off or on, its mode edited).
      const id = r.agent.session.meta.botId
      const before = activeBot(prev, id)?.mode
      const after = activeBot(this.settings, id)?.mode
      // Gateway chats follow the gateway's mode instead.
      const gateway = r.agent.session.meta.gateway
      if (gateway) {
        const kind = gatewayKind(gateway)
        if (prev.gateways[kind].mode !== this.settings.gateways[kind].mode) r.permissions.setMode(this.settings.gateways[kind].mode)
      } else if (id && before !== after) r.permissions.setMode(after ?? this.mode)
    }
    return this.state()
  }

  /** The slice of settings an agent may read: see `readLiveSettings`. */
  getLiveSettings(): ReturnType<typeof readLiveSettings> {
    return readLiveSettings(this.settings)
  }

  /** Applies a live-settings patch like the Settings page would: validated, saved, agents updated, window told. Throws, changing nothing, on a bad patch. */
  async updateLiveSettings(patch: unknown): Promise<ReturnType<typeof readLiveSettings>> {
    const next = patchLiveSettings(this.settings, patch)
    await this.setSettings(next)
    this.pushState()
    this.opts.onSettingsChanged?.()
    return this.getLiveSettings()
  }

  /** Defaults for everything; keys, chats, this machine's folders and plugin MCP servers stay. */
  async resetSettings(): Promise<AppState> {
    return this.setSettings(resetSettings(this.settings), { prune: false })
  }

  /** Settings for a file: no keys (they never live in settings), folders or secret-looking MCP values. */
  exportSettings(): Record<string, unknown> {
    return exportSettings(this.settings)
  }

  /** Applies an imported file only if every field is valid; otherwise throws with the problems listed. */
  async importSettings(raw: unknown): Promise<AppState> {
    const r = importSettings(raw, this.settings)
    if (!r.ok) throw new AppError('main.error.invalidSettings', { detail: r.errors.join(' · ') })
    return this.setSettings(r.settings, { prune: false })
  }

  // ---------- retention ----------

  /** Deletes chats older than `sessions.retentionDays`, except open, running or waiting ones. */
  pruneSessions(now = Date.now()): number {
    const days = this.settings.sessions.retentionDays
    if (!days) return 0
    const gone = this.store.prune(now - days * DAY_MS, (id) => this.agents.has(id) || this.lobbies.has(id) || this.awaiting(id))
    for (const id of gone) this.index?.delete(id)
    if (gone.length) this.pushState()
    return gone.length
  }

  // ---------- browser logins ----------

  private get browserProfileDir(): string {
    return path.join(this.dataDir, 'browser-profile')
  }

  /** Closes every chat's browser and deletes the kept profile (cookies, saved site logins). */
  clearBrowserLogins(): AppState {
    for (const r of this.agents.values()) r.agent.closeBrowserNow()
    fs.rmSync(this.browserProfileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    return this.state()
  }

  // ---------- providers / keys ----------

  private buildRegistry() {
    const snapshot = this.registry?.cacheSnapshot()
    this.registry = new ProviderRegistry(this.settings.providers, (id) => this.secrets.get(id), {
      retries: this.settings.agent.requestRetries,
      fillContext: true,
      cooldowns: this.cooldowns,
      tokenFor: (id) => (id === CHATGPT_PROVIDER_ID && this.chatgpt.status().signedIn ? () => this.chatgpt.accessToken() : undefined),
    })
    if (snapshot) this.registry.restoreCache(snapshot)
    this.local?.register(this.registry)
    for (const r of this.agents.values()) r.agent.setRegistry(this.registry)
    for (const l of this.lobbies?.values() ?? []) l.setRegistry(this.registry)
  }

  setKey(providerId: string, key: string | null): AppState {
    this.secrets.set(providerId, key)
    this.cooldowns.clear(providerId, DEFAULT_ACCOUNT_ID)
    this.buildRegistry()
    return this.state()
  }

  /** Any enabled account of the provider has a key. */
  private hasKey(config: Settings['providers'][number]): boolean {
    if (config.auth === 'chatgpt') {
      const s = this.chatgpt.status()
      return s.signedIn && s.planEnabled
    }
    return hasAccountKey(config, (id) => this.secrets.has(id))
  }

  // ---------- ChatGPT plan sign-in ----------

  /** Opens the browser for "Continue with ChatGPT"; resolves when the sign-in finishes. `consent`: ask again for plan use. */
  async signInChatGpt(openUrl: (url: string) => void | Promise<void>, consent = false): Promise<AppState> {
    const done = this.chatgpt.signIn(openUrl, { consent })
    this.pushState() // shows "Waiting for the browser…"
    try {
      await done
    } catch (e) {
      if (e instanceof ChatGptAuthError && e.kind === 'cancelled') return this.state()
      this.pushState()
      if (e instanceof ChatGptAuthError && e.kind === 'denied') throw new AppError('main.error.chatgptDenied')
      throw new AppError('main.error.chatgptSignIn', { detail: (e as Error).message })
    }
    this.buildRegistry()
    return this.state()
  }

  cancelChatGptSignIn(): AppState {
    this.chatgpt.cancel()
    return this.state()
  }

  /** Signs out and revokes the session; `revoked: false` when only the local copy could be cleared. */
  async signOutChatGpt(): Promise<{ state: AppState; revoked: boolean }> {
    const { revoked } = await this.chatgpt.signOut()
    this.buildRegistry()
    return { state: this.state(), revoked }
  }

  dismissChatGptWelcome(): AppState {
    this.chatgpt.dismissWelcome()
    return this.state()
  }

  /** The Synapse key's plan and today's tokens, for Settings; null without a key or on an older server. */
  async synapseAccount(): Promise<SynapseAccount | null> {
    const config = this.settings.providers.find((p) => p.id === SYNAPSE_PROVIDER_ID)
    const key = this.activeKey(SYNAPSE_PROVIDER_ID)
    if (!config?.enabled || !key) return null
    try {
      return await fetchSynapseAccount(config.baseUrl, key, fetch, AbortSignal.timeout(10_000))
    } catch (e) {
      log.warn('synapse', `account: ${e instanceof Error ? e.message : String(e)}`)
      return null
    }
  }

  /** Key of the provider's active account, for one-off requests outside the registry (voice). */
  private activeKey(providerId: string): string | undefined {
    const config = this.settings.providers.find((p) => p.id === providerId)
    return config ? activeAccountKey(config, (id) => this.secrets.get(id), this.cooldowns) : undefined
  }

  private accountViews(config: Settings['providers'][number]): AccountView[] {
    const first = accountOrder(config)[0]?.id
    return providerAccounts(config).map((a) => {
      const cool = this.cooldowns.get(config.id, a.id)
      return { ...a, active: a.id === first, hasKey: this.secrets.has(accountKeyId(config.id, a.id)), cooling: cool ? { until: cool.until, reason: cool.reason } : null }
    })
  }

  /** Adds a named account with its own key. The first extra account turns the single key into the "Default" account. */
  async addAccount(providerId: string, label: string, key: string): Promise<AppState> {
    const config = this.settings.providers.find((p) => p.id === providerId)
    if (!config) throw new AppError('main.error.unknownProvider', { id: providerId })
    const name = String(label ?? '').trim()
    if (!name) throw new AppError('main.error.accountName')
    if (!String(key ?? '').trim()) throw new AppError('main.error.accountKey')
    const accounts = providerAccounts(config)
    const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'account'
    let id = base === DEFAULT_ACCOUNT_ID ? `${base}-2` : base
    for (let n = 2; accounts.some((a) => a.id === id); n++) id = `${base}-${n}`
    // Key first: if the keychain refuses, settings stay as they were.
    this.secrets.set(accountKeyId(providerId, id), key)
    this.cooldowns.clear(providerId, id)
    return this.setSettings({ ...this.settings, providers: this.settings.providers.map((p) => (p.id === providerId ? { ...p, accounts: [...accounts, { id, label: name, enabled: true }] } : p)) })
  }

  /** Replaces (or with null, removes) one account's key. */
  setAccountKey(providerId: string, accountId: string, key: string | null): AppState {
    this.secrets.set(accountKeyId(providerId, accountId), key)
    this.cooldowns.clear(providerId, accountId)
    this.buildRegistry()
    return this.state()
  }

  /** Removes an account and its stored key. The last account can't be removed; remove its key instead. */
  async removeAccount(providerId: string, accountId: string): Promise<AppState> {
    const config = this.settings.providers.find((p) => p.id === providerId)
    const accounts = config ? providerAccounts(config) : []
    if (!config || !accounts.some((a) => a.id === accountId)) throw new AppError('main.error.accountGone')
    if (accounts.length < 2) throw new AppError('main.error.lastAccount')
    this.secrets.set(accountKeyId(providerId, accountId), null)
    this.cooldowns.clear(providerId, accountId)
    const rest = accounts.filter((a) => a.id !== accountId)
    return this.setSettings({
      ...this.settings,
      providers: this.settings.providers.map((p) => (p.id === providerId ? { ...p, accounts: rest, activeAccount: p.activeAccount === accountId ? undefined : p.activeAccount } : p)),
    })
  }

  async listModels(providerId: string, refresh = false) {
    return this.registry.models(providerId, { refresh })
  }

  private isReady(providerId: string): boolean {
    const config = this.settings.providers.find((p) => p.id === providerId)
    return providerReady(config, !!config && this.hasKey(config))
  }

  async testProvider(providerId: string): Promise<ProviderTestResult> {
    const config = this.settings.providers.find((p) => p.id === providerId)
    if (!config?.enabled) return { ok: false, message: tm('main.test.off') }
    if (config.requiresKey && !this.hasKey(config)) return { ok: false, message: tm('main.test.noKey') }
    try {
      const models = await this.registry.models(providerId, { refresh: true })
      // Anthropic and OpenAI refuse to list models without a valid key, so the list proves it
      // and the test costs nothing.
      if (config.api === 'anthropic' || /^https:\/\/api\.openai\.com\//.test(config.baseUrl)) {
        return { ok: true, message: tm('main.test.keyAccepted', { count: models.length }), models: models.length }
      }
      // Elsewhere the model list is often public; a tiny completion proves the key works, on a free model when there is one.
      const model = this.settings.models.favorites.find((f) => f.providerId === providerId)?.modelId ??
        (this.settings.models.default.providerId === providerId
          ? this.settings.models.default.modelId
          : (models.find((m) => m.free) ?? models[0])?.id)
      if (!model) return { ok: true, message: tm('main.test.noModels'), models: 0 }
      const provider = this.registry.get(providerId)
      try {
        for await (const _ of provider.chat({ model, maxTokens: 5, messages: [{ role: 'user', content: 'Say OK' }] })) {
          /* drain */
        }
      } catch (e) {
        // A 404 for the model comes after the key was checked, so the key works; the model just isn't served.
        if (!(e instanceof ProviderError && e.status === 404)) throw e
        return { ok: true, message: tm('main.test.notServed', { count: models.length, model }), models: models.length }
      }
      return { ok: true, message: tm('main.test.ok', { count: models.length, model }), models: models.length }
    } catch (e) {
      return { ok: false, message: (e as Error).message }
    }
  }

  /**
   * Tries an endpoint that isn't saved yet: lists its models and, when a model is given, sends a
   * 5-token request. With api 'auto' the protocol the URL suggests is tried first, then the other.
   */
  async probeEndpoint(input: EndpointProbeInput): Promise<EndpointProbe> {
    if (!/^https?:\/\/\S+$/.test(input?.baseUrl?.trim() ?? '')) return { ok: false, message: tm('main.probe.badUrl'), models: [] }
    const id = input.id?.trim() || 'probe'
    // A blank key falls back to the one already saved for this id (editing an endpoint).
    const key = input.key?.trim() || this.secrets.get(id)
    const order: ('openai' | 'anthropic')[] = input.api === 'auto' ? (guessProviderApi(input.baseUrl) === 'anthropic' ? ['anthropic', 'openai'] : ['openai', 'anthropic']) : [input.api]
    let last = ''
    for (const api of order) {
      const config = ProviderConfigSchema.parse({ id, name: input.name?.trim() || id, baseUrl: input.baseUrl.trim(), requiresKey: false, api })
      const registry = new ProviderRegistry([config], () => key, { retries: 0 })
      try {
        const models = (await registry.models(id, { refresh: true })).map((m) => m.id)
        if (input.model?.trim()) {
          for await (const _ of registry.get(id).chat({ model: input.model.trim(), maxTokens: 5, messages: [{ role: 'user', content: 'Say OK' }] })) {
            /* drain */
          }
          return { ok: true, api, models, message: tm('main.probe.okModel', { count: models.length, model: input.model.trim() }) }
        }
        return { ok: true, api, models, message: models.length ? tm('main.probe.ok', { count: models.length }) : tm('main.probe.noModels') }
      } catch (e) {
        last = (e as Error).message
      }
    }
    return { ok: false, message: last || tm('main.probe.noAnswer'), models: [] }
  }

  // ---------- voice ----------

  private voiceState(): VoiceState {
    const ref = this.settings.models.transcription
    const config = ref && this.settings.providers.find((p) => p.id === ref.providerId)
    const provider = !!(ref?.modelId.trim() && canTranscribe(config || undefined) && this.isReady(ref.providerId))
    const status = localWhisperStatus(this.dataDir)
    const model = pickWhisperModel(status, this.settings.voice.localModel)
    return {
      engine: this.settings.voice.enabled ? chooseVoiceEngine(this.settings.voice.engine, { local: !!(status.binary && model), provider }) : null,
      provider,
      local: { ...status, model },
      download: this.voiceDownload?.progress ?? null,
    }
  }

  /** Recording bytes from the composer's mic button → text. Local transcription takes a 16 kHz WAV the renderer made. */
  async transcribe(audio: Uint8Array, mediaType: string): Promise<string> {
    if (!(audio instanceof Uint8Array)) throw new AppError('main.error.noRecording')
    const voice = this.voiceState()
    if (!this.settings.voice.enabled) throw new AppError('main.error.voiceOff')
    this.count('feature.voice_input', { engine: voice.engine === 'local' ? 'local' : 'provider' })
    if (voice.engine === 'local') {
      if (!/^audio\/(x-)?wav\b/.test(mediaType)) throw new AppError('main.error.needsWav')
      return runWhisperCli({ bin: voice.local.binary!.path, model: whisperModelPath(this.dataDir, voice.local.model as WhisperModelId), wav: audio, language: this.settings.voice.language.trim(), signal: AbortSignal.timeout(300_000) })
    }
    const ref = this.settings.models.transcription
    const config = ref && this.settings.providers.find((p) => p.id === ref.providerId)
    if (!ref?.modelId.trim() || !config) throw new AppError('main.error.noSttModel')
    if (!canTranscribe(config)) throw new AppError('main.error.noSttEndpoint', { name: config.name })
    if (!this.isReady(ref.providerId)) throw new AppError('main.error.addKey', { name: config.name })
    const language = this.settings.voice.language.trim() || undefined
    return transcribe({ provider: config, apiKey: this.activeKey(ref.providerId), model: ref.modelId.trim(), audio, mediaType, language }, { signal: AbortSignal.timeout(120_000) })
  }

  // ---------- text to speech ----------

  /**
   * One chunk of a reply → MP3 through an OpenAI-style provider (the system voice plays in the
   * renderer). `playbackRate` is what the renderer should play it at: 1 when the service
   * already applied `voice.tts.rate`.
   */
  async synthesizeSpeech(text: string, botId?: string | null, preview?: { openai?: string | null; rate?: number | null; style?: string }): Promise<SpeechAudio> {
    if (typeof text !== 'string' || !text.trim()) throw new AppError('main.error.nothingToSay')
    // A bot's own voice, or (from the bot editor) the voice being tried before it's saved.
    const own = preview ?? (botId ? this.settings.bots.find((b) => b.id === botId)?.voice : undefined)
    const base = this.settings.voice.tts
    const tts = { ...base, voice: own?.openai || base.voice, rate: own?.rate ?? base.rate }
    const input = text.slice(0, 2000)
    if (tts.provider !== 'openai') throw new AppError('main.error.ttsOpenAI')
    const providerId = tts.openai.providerId
    const config = this.settings.providers.find((p) => p.id === providerId)
    if (!config || config.api !== 'openai') throw new AppError('main.error.ttsProvider')
    if (!this.isReady(providerId)) throw new AppError('main.error.addKey', { name: config.name })
    const audio = await openaiSpeech(
      { provider: config, apiKey: this.activeKey(providerId), model: tts.openai.model, voice: tts.voice, text: input, rate: tts.rate, instructions: own?.style },
      { signal: AbortSignal.timeout(60_000) },
    )
    return { audio, mediaType: 'audio/mpeg', playbackRate: speechModelTakesSpeed(tts.openai.model) ? 1 : tts.rate }
  }

  /** Fetches whisper.cpp (if this platform has a published build and none is installed) and the chosen model. */
  async downloadWhisper(): Promise<AppState> {
    if (this.voiceDownload) throw new AppError('main.error.speechDownloadRunning')
    const model = this.settings.voice.localModel
    const ac = new AbortController()
    const status = localWhisperStatus(this.dataDir)
    const needBinary = !status.binary && status.canDownloadBinary
    const needModel = !status.models.find((m) => m.id === model)?.installed
    if (!needBinary && !needModel) return this.state()
    const modelSize = WHISPER_MODELS.find((m) => m.id === model)?.size ?? 0
    const progress: VoiceDownload = needBinary ? { step: 'binary', model, received: 0, total: status.binarySize ?? 0 } : { step: 'model', model, received: 0, total: modelSize }
    this.voiceDownload = { ac, progress }
    let last = 0
    const onProgress = (received: number, total: number) => {
      progress.received = received
      progress.total = total
      const now = Date.now()
      if (now - last < 200 && received !== total) return
      last = now
      this.send({ type: 'voice_download', download: { ...progress } })
    }
    this.pushState()
    try {
      if (needBinary) await installWhisperBinary(this.dataDir, { signal: ac.signal, onProgress })
      if (needModel) {
        Object.assign(progress, { step: 'model', received: 0, total: modelSize })
        this.send({ type: 'voice_download', download: { ...progress } })
        await installWhisperModel(this.dataDir, model, { signal: ac.signal, onProgress })
      }
    } catch (e) {
      if (!ac.signal.aborted) throw e
    } finally {
      this.voiceDownload = null
      this.pushState()
    }
    return this.state()
  }

  cancelWhisperDownload(): AppState {
    this.voiceDownload?.ac.abort()
    return this.state()
  }

  removeWhisper(what: string): AppState {
    if (this.voiceDownload) throw new AppError('main.error.downloadBusy')
    if (what !== 'binary' && !WHISPER_MODELS.some((m) => m.id === what)) throw new AppError('main.error.unknownSpeechModel', { id: what })
    removeWhisper(this.dataDir, what as 'binary' | WhisperModelId)
    return this.state()
  }

  // ---------- extensions ----------

  async reloadExtensions(): Promise<AppState> {
    this.ext = this.workspace ? await this.loadExtensionsFor(this.workspace) : { tools: [], commands: [], skills: [], errors: [] }
    for (const name of assembleTools(this.ext.tools).conflicts) {
      this.ext.errors.push({ file: name, error: `Tool "${name}" conflicts with a built-in tool and was skipped.` })
    }
    this.applyTools()
    return this.state()
  }

  /** A folder's extensions: yours, its project's and the turned-on plugins that apply there. */
  private loadExtensionsFor(cwd: string): Promise<LoadedExtensions> {
    return loadExtensions(cwd, {
      user: this.settings.tools.loadUserExtensions,
      project: this.settings.tools.loadProjectExtensions,
      plugins: activePlugins(this.plugins, cwd, USER_EXT_DIR),
    })
  }

  /** A chat the user types in themselves, on this machine: not a bot, gateway, lobby, automation or subagent. */
  private isLocalPrimaryChat(meta: SessionMeta): boolean {
    return !meta.botId && !meta.gateway && !meta.lobbyId && !this.unattended.has(meta.id) && !this.automations.runs.bySession(meta.id)?.automationId
  }

  private settingsHost(id: string): SettingsToolHost {
    const chat = () => {
      const r = this.agents.get(id)
      return r && !this.removed.has(id) && this.isLocalPrimaryChat(r.agent.session.meta) ? r : undefined
    }
    return {
      allowed: () => !!chat(),
      writeBlocked: () => (chat()?.permissions.afk ? 'Nobody is watching this chat (AFK mode), so settings are not changed.' : null),
      read: () => this.getLiveSettings(),
      patch: (patch) => this.updateLiveSettings(patch),
    }
  }

  /** `base` plus read_settings / patch_settings when `session` is a chat that may have them. */
  private withSettingsTools(session: SessionMeta, base: Tool[], schedule = false): Tool[] {
    if (schedule || !this.isLocalPrimaryChat(session)) return base
    const own = settingsTools(this.settingsHost(session.id))
    return [...base.filter((t) => !own.some((o) => o.name === t.name)), ...own]
  }

  /** Built-in tools, then this folder's extensions, then MCP tools; later duplicates are skipped. */
  private applyTools() {
    this.tools = assembleTools(this.ext.tools, this.mcp.tools()).tools
    for (const r of this.agents.values()) {
      // Extensions belong to a folder; chats in other folders keep theirs but get current MCP tools.
      if (r.agent.session.meta.cwd.normalize('NFC') === this.workspace) {
        r.agent.updateSettings(this.settings, this.withSettingsTools(r.agent.session.meta, this.tools))
        r.agent.setSkills(this.ext.skills)
      } else r.agent.updateSettings(this.settings, this.withSettingsTools(r.agent.session.meta, [...r.agent.availableTools.filter((t) => t.source !== 'mcp'), ...this.mcp.tools()]))
    }
  }

  // ---------- plugins ----------

  private pluginInfo(): PluginInfo[] {
    return PLUGIN_CATALOG.map((p) => {
      const rec = this.plugins.find((r) => r.id === p.id)
      return {
        id: p.id,
        name: p.name,
        description: p.description,
        version: p.version,
        pin: p.pin,
        sourceUrl: `https://github.com/${p.repo}`,
        treeUrl: pluginTreeUrl(p),
        includes: p.includes,
        detected: this.detected[p.id] ?? null,
        installPaths: { user: pluginDir(USER_EXT_DIR, p.id), project: this.workspace ? pluginDir(projectExtDir(this.workspace), p.id) : null },
        installed: rec
          ? {
              pin: rec.pin,
              scope: rec.scope,
              cwd: rec.cwd ?? null,
              installedAt: rec.installedAt,
              enabled: rec.enabled,
              dir: pluginDir(pluginRoot(rec.scope, { userDir: USER_EXT_DIR, cwd: rec.cwd }), p.id),
            }
          : null,
        busy: this.pluginBusy === p.id,
      }
    })
  }

  listPlugins(): PluginInfo[] {
    return this.pluginInfo()
  }

  /** Installs (or updates to the catalog's pin) a plugin, turns it on and loads it. */
  async installPlugin(id: string, scope: PluginScope): Promise<AppState> {
    const entry = PLUGIN_CATALOG.find((p) => p.id === id)
    if (!entry) throw new AppError('main.error.unknownPlugin', { id })
    if (scope !== 'user' && scope !== 'project') throw new AppError('main.error.unknownScope', { scope })
    if (this.pluginBusy) throw new AppError('main.error.pluginBusy')
    const cwd = scope === 'project' ? this.workspace : null
    const root = pluginRoot(scope, { userDir: USER_EXT_DIR, cwd })
    const previous = this.plugins.find((p) => p.id === id)
    this.pluginBusy = id
    this.pushState()
    try {
      const files = await installPlugin(entry, { root, linkBase: cwd ?? root, signal: AbortSignal.timeout(120_000) })
      // Moving to the other scope leaves no copy behind.
      if (previous && (previous.scope !== scope || previous.cwd !== (cwd ?? undefined))) this.deletePluginFiles(previous)
      const record: InstalledPlugin = { id, pin: entry.pin, scope, ...(cwd ? { cwd } : {}), installedAt: Date.now(), enabled: true, files }
      this.plugins = [...this.plugins.filter((p) => p.id !== id), record]
      writeInstalled(this.dataDir, this.plugins)
      // Catalog ids only (checked above), never a path.
      this.count('feature.plugin_installed', { id })
    } finally {
      this.pluginBusy = null
    }
    return this.pluginsChanged(id)
  }

  /** Deletes a plugin's folder and its MCP servers. */
  async removePlugin(id: string): Promise<AppState> {
    const rec = this.plugins.find((p) => p.id === id)
    if (!rec) return this.state()
    this.deletePluginFiles(rec)
    this.plugins = this.plugins.filter((p) => p.id !== id)
    writeInstalled(this.dataDir, this.plugins)
    return this.pluginsChanged(id)
  }

  async setPluginEnabled(id: string, on: boolean): Promise<AppState> {
    const rec = this.plugins.find((p) => p.id === id)
    if (!rec) throw new AppError('main.error.pluginNotInstalled')
    this.plugins = this.plugins.map((p) => (p.id === id ? { ...p, enabled: !!on } : p))
    writeInstalled(this.dataDir, this.plugins)
    return this.pluginsChanged(id)
  }

  private deletePluginFiles(rec: InstalledPlugin) {
    try {
      const root = pluginRoot(rec.scope, { userDir: USER_EXT_DIR, cwd: rec.cwd })
      uninstallPlugin(root, rec.id, rec.scope === 'project' && rec.cwd ? rec.cwd : root)
    } catch {
      // The project folder is gone; nothing left to delete.
    }
  }

  /** Puts the plugin's MCP servers in settings while it's installed and on, then reloads tools and servers. */
  private async pluginsChanged(id: string): Promise<AppState> {
    const rec = this.plugins.find((p) => p.id === id)
    const dir = rec && pluginDir(pluginRoot(rec.scope, { userDir: USER_EXT_DIR, cwd: rec.cwd }), id)
    const servers = mergePluginServers(this.settings.mcp.servers, id, rec?.enabled && dir ? pluginMcpServers(dir, id) : [])
    if (JSON.stringify(servers) !== JSON.stringify(this.settings.mcp.servers)) {
      this.settings = { ...this.settings, mcp: { ...this.settings.mcp, servers } }
      this.saveSettings()
      for (const r of this.agents.values()) r.agent.updateSettings(this.settings)
    }
    void this.mcp.sync(this.settings.mcp.servers)
    await this.reloadExtensions()
    this.pushState()
    return this.state()
  }

  // ---------- MCP ----------

  /** Starts the configured MCP servers in the background. */
  startMcp() {
    void this.mcp.sync(this.settings.mcp.servers)
  }

  async restartMcp(id: string): Promise<AppState> {
    await this.mcp.restart(id)
    return this.state()
  }

  async setMcpToken(id: string, token: string | null): Promise<AppState> {
    this.secrets.set(mcpSecretId(id), token?.trim() || null)
    await this.mcp.sync(this.settings.mcp.servers)
    return this.state()
  }

  /** Stops running chats (so partial replies are saved) and MCP servers. */
  async dispose() {
    if (this.catchUpTimer) clearTimeout(this.catchUpTimer)
    this.media.dispose()
    this.scheduler.dispose()
    this.automations.dispose()
    this.imessage.dispose()
    this.whatsapp.dispose()
    this.voiceDownload?.ac.abort()
    this.cancelPending()
    this.terminals.dispose()
    for (const r of this.agents.values()) r.agent.stop()
    for (const l of this.lobbies.values()) l.stop()
    const deadline = Date.now() + 1500
    while ([...this.agents.values()].some((r) => r.agent.running) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    for (const r of this.agents.values()) r.agent.dispose()
    await Promise.all([this.mcp.close(), this.local.dispose()])
  }

  // ---------- schedules ----------

  /** Arms the schedule timer; after MCP servers had a moment to connect, catches up runs missed while closed. */
  startSchedules() {
    this.scheduler.arm()
    this.automations.start()
    this.catchUpTimer = setTimeout(() => {
      this.catchUpTimer = null
      this.scheduler.catchUp()
    }, 5000)
  }

  runScheduleNow(id: string): AppState {
    this.scheduler.runNow(id)
    return this.state()
  }

  /**
   * Runs an automation's prompt in a new chat in its folder, in the background (the chat on screen
   * stays), with an entry in the Automations inbox. Then its chained actions: a note to you, the next automation.
   */
  private async runScheduled(s: Schedule, why: RunTrigger = 'time', extra?: string): Promise<void> {
    const cwd = path.resolve(s.cwd).normalize('NFC')
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new AppError('main.error.folderNotFound', { path: cwd })
    // Another folder's chat gets that folder's extensions, like it would when opened.
    const ext =
      cwd === this.workspace
        ? this.ext
        : await this.loadExtensionsFor(cwd)
    const tools = cwd === this.workspace ? this.tools : assembleTools(ext.tools, this.mcp.tools()).tools
    const session = newSession(cwd, s.model ?? this.settings.models.default)
    const name = s.name.trim() || 'Automation'
    session.meta.title = `⏰ ${name}`
    // Show the folder in the sidebar so the new chat is visible.
    if (!this.settings.app.openWorkspaces.includes(cwd)) {
      this.settings = { ...this.settings, app: { ...this.settings.app, openWorkspaces: [...this.settings.app.openWorkspaces, cwd] } }
      this.saveSettings()
    }
    this.prune()
    const run = this.automations.runs.start({ automationId: s.id, name, sessionId: session.meta.id, trigger: why })
    const running = this.createAgent(session, { tools, skills: ext.skills, schedule: s })
    this.agents.set(session.meta.id, running)
    this.registry.models(session.meta.model.providerId).catch(() => {})
    this.count('feature.schedule_run')
    this.pushState()
    const prompt = expandSlashCommand(s.prompt, this.commandsOf(ext)) ?? s.prompt
    let error: string | undefined
    this.unattended.add(session.meta.id)
    try {
      await running.agent.send(extra ? `${prompt}\n\n${extra}` : prompt)
      const end = this.lastTurnEnd.get(session.meta.id)
      if (end && end !== 'done') error = tm(({ error: 'main.notify.error', aborted: 'main.notify.aborted', max_steps: 'main.notify.maxSteps', budget: 'main.notify.budget', repeating: 'main.notify.repeating' } as Record<string, Parameters<typeof tm>[0]>)[end] ?? 'main.notify.error')
    } catch (e) {
      error = (e as Error).message
    } finally {
      this.unattended.delete(session.meta.id)
    }
    const last = [...running.agent.session.messages].reverse().find((m) => m.role === 'assistant' && m.content.trim())
    const summary = runSummary(last?.content ?? '')
    this.automations.runs.finish(run.id, { status: error ? 'failed' : 'done', summary, error })
    this.pushState()
    await this.afterRun(s, run.id, session.meta.id, error).catch((e) => log.warn('automations', `After-run action failed: ${(e as Error).message}`))
    if (error) throw new Error(error)
  }

  /** The chained actions once a run ends. */
  private async afterRun(s: Schedule, runId: string, sessionId: string, error?: string) {
    const run = this.automations.runs.get(runId)
    if (!run) return
    const waiting = run.drafts.filter((d) => d.status === 'pending').length
    const sent = run.drafts.filter((d) => d.status === 'sent').length
    const title = `⏰ ${run.name}`
    const lines = [error ? tm('main.automation.failed', { error }) : run.summary.slice(-300) || tm('main.notify.done')]
    if (sent) lines.push(tm('main.automation.sent', { count: sent }))
    if (waiting) lines.push(tm('main.automation.waiting', { count: waiting }))
    const body = lines.join('\n')
    const how = s.after.notify
    if (how === 'desktop') this.notify({ sessionId, kind: error ? 'failed' : 'finished', title, body: body.slice(0, 240) })
    else if (how === 'whatsapp') await this.whatsapp.sendToSelf(`${title}\n${body}`)
    else if (how === 'imessage') await this.imessage.sendToSelf(`${title}\n${body}`)
    const next = s.after.runNext
    if (!error && next && next !== s.id) {
      const started = this.scheduler.trigger(next, 'chain', tm('main.automation.chainContext', { name: run.name, summary: run.summary || '—' }))
      if (!started) log.info('automations', 'Next automation did not start (missing, off, or still running)', { automation: next })
    }
  }

  // ---------- automations inbox ----------

  automationsMarkRead(id: string | 'all'): AppState {
    this.automations.runs.markRead(id)
    return this.state()
  }

  automationsRemoveRun(id: string): AppState {
    this.automations.runs.remove(id)
    return this.state()
  }

  async draftSend(runId: string, draftId: string): Promise<AppState> {
    await this.automations.send(runId, draftId)
    return this.state()
  }

  async draftSendAll(runId: string): Promise<AppState> {
    const failed = await this.automations.sendAll(runId)
    if (failed) throw new AppError('main.automation.someFailed', { count: failed })
    return this.state()
  }

  draftEdit(runId: string, draftId: string, patch: { to?: string; cc?: string; subject?: string; body?: string; disclose?: boolean }): AppState {
    this.automations.edit(runId, draftId, {
      to: patch.to != null ? parseAddressList(patch.to) : undefined,
      cc: patch.cc != null ? parseAddressList(patch.cc) : undefined,
      subject: patch.subject,
      body: patch.body,
      disclose: patch.disclose,
    })
    return this.state()
  }

  draftSkip(runId: string, draftId: string): AppState {
    this.automations.skip(runId, draftId)
    return this.state()
  }

  mailSetPassword(accountId: string, password: string | null): AppState {
    // App passwords are often shown in groups of four; the spaces aren't part of them.
    this.secrets.set(mailSecretId(accountId), password?.trim() ? password.replace(/\s+/g, '') : null)
    return this.state()
  }

  async mailTest(accountId: string): Promise<AppState> {
    await this.automations.testAccount(accountId)
    return this.state()
  }

  notesSetToken(sourceId: string, token: string | null): AppState {
    this.secrets.set(notesSecretId(sourceId), token?.trim() || null)
    return this.state()
  }

  /** Searches one notes source for anything, to show it connects; resolves with how many notes it found. */
  async notesTest(sourceId: string): Promise<number> {
    const source = this.settings.notes.sources.find((s) => s.id === sourceId)
    if (!source) throw new AppError('main.automation.sourceGone')
    const hub = this.automations.notesFor({ notes: [sourceId] } as Schedule)
    if (!hub) throw new AppError('main.automation.sourceOff')
    return (await hub.search('', { source: sourceId, limit: 50 })).length
  }

  // ---------- gateways ----------

  /** Starts the iMessage gateway (macOS only) and the WhatsApp bridge if they're on. */
  startGateways() {
    if (!EDITION.features.gateways) return
    this.imessage.sync()
    this.whatsapp.sync()
  }

  /** Starts the WhatsApp bridge again: Retry, Link again, Show a new code. */
  whatsappRetry(): AppState {
    this.whatsapp.retry()
    return this.state()
  }

  async whatsappPair(phone: string): Promise<AppState> {
    await this.whatsapp.pairWithPhone(phone)
    return this.state()
  }

  async whatsappUnlink(): Promise<AppState> {
    await this.whatsapp.unlink()
    return this.state()
  }

  async whatsappTest(): Promise<AppState> {
    await this.whatsapp.sendTest()
    return this.state()
  }

  async imessageTest(): Promise<AppState> {
    await this.imessage.sendTest()
    return this.state()
  }

  /** Reads chat.db again now, e.g. right after Full Disk Access was granted. */
  async imessageCheck(): Promise<AppState> {
    this.imessage.sync()
    await this.imessage.poll()
    return this.state()
  }

  /**
   * Runs a text in the sender's chat (reused while it exists, else a new one in the gateway's
   * folder and bot), in the background like a schedule. Resolves with the reply to text back.
   * WhatsApp has one sender, you ("self"), so one chat.
   */
  private async runGatewayMessage(kind: 'imessage' | 'whatsapp', sender: string, text: string): Promise<string | null> {
    const cfg = this.settings.gateways[kind]
    const label = kind === 'imessage' ? 'iMessage' : 'WhatsApp'
    const tag = `${kind}:${sender}`
    // "/new" from the phone: the next message starts a fresh chat; this one stays in history.
    if (/^\/(new|reset)\s*$/i.test(text.trim())) {
      this.endGatewayChat(tag)
      this.pushState()
      return 'Started a new chat. Your next message begins it.'
    }
    // A daily reset: after enough quiet hours, this message starts a fresh chat.
    const quietMs = cfg.newChatAfterHours ? cfg.newChatAfterHours * 3_600_000 : 0
    if (quietMs) {
      const live = [...this.agents.values()].find((r) => r.agent.session.meta.gateway === tag && !r.agent.session.meta.gatewayEnded)
      const last = live ? (live.agent.running ? Date.now() : live.agent.session.meta.updatedAt) : this.sessionMetas().find((m) => m.gateway === tag && !m.gatewayEnded && !this.removed.has(m.id))?.updatedAt
      if (last && Date.now() - last >= quietMs) this.endGatewayChat(tag)
    }
    let running = [...this.agents.values()].find((r) => r.agent.session.meta.gateway === tag && !r.agent.session.meta.gatewayEnded)
    if (!running) {
      const meta = this.sessionMetas().find((m) => m.gateway === tag && !m.gatewayEnded && !this.removed.has(m.id))
      const saved = meta ? this.store.load(meta.id) : null
      if (saved) {
        running = this.createAgent(saved, await this.toolsFor(saved.meta.cwd.normalize('NFC')))
        this.agents.set(saved.meta.id, running)
      }
    }
    if (!running) {
      const cwd = path.resolve(cfg.cwd).normalize('NFC')
      if (!cfg.cwd.trim() || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return `The folder for ${label} chats is missing. Choose one in ${EDITION.name} › Settings › Gateways › ${label}.`
      const bot = cfg.botId ? activeBot(this.settings, cfg.botId) : undefined
      const { model } = chatDefaults(this.settings, bot?.id, { model: this.settings.models.default, mode: this.mode })
      const session = newSession(cwd, model, { botId: bot?.id })
      session.meta.title = kind === 'imessage' ? `💬 iMessage · ${sender}` : '💬 WhatsApp'
      session.meta.gateway = tag
      // Show the folder in the sidebar so the chat is visible.
      if (!this.settings.app.openWorkspaces.includes(cwd)) {
        this.settings = { ...this.settings, app: { ...this.settings.app, openWorkspaces: [...this.settings.app.openWorkspaces, cwd] } }
        this.saveSettings()
      }
      running = this.createAgent(session, await this.toolsFor(cwd))
      this.agents.set(session.meta.id, running)
    }
    this.prune()
    const agent = running.agent
    const { providerId } = agent.model
    const config = this.settings.providers.find((p) => p.id === providerId)
    if (!config?.enabled || !this.isReady(providerId)) return `The chat's model can't be reached (${config?.name ?? providerId} is off or has no API key). Open ${EDITION.name} to fix it.`
    // A turn you started in the app for this chat finishes first.
    while (agent.running) await new Promise((r) => setTimeout(r, 500))
    if (this.removed.has(agent.session.meta.id)) return null
    this.registry.models(providerId).catch(() => {})
    const from = agent.session.messages.length
    const reason = await agent.send(text)
    const reply = agent.session.messages
      .slice(from)
      .filter((m) => m.role === 'assistant' && m.content.trim() && !m.content.endsWith('[interrupted]'))
      .at(-1)?.content
    if (reason === 'done') return reply ?? null
    const why = ({ error: 'stopped with an error', aborted: 'was stopped', max_steps: 'hit the step limit', budget: 'hit the budget limit', repeating: 'kept repeating itself' } as const)[reason]
    return `${reply ? `${reply}\n\n` : ''}(The turn ${why}. Open ${EDITION.name} to see it.)`
  }

  /** Ends the gateway chat for `tag`, if there is one: it stays in history, and the next message starts a new one. */
  private endGatewayChat(tag: string): boolean {
    const now = Date.now()
    let ended = false
    for (const r of this.agents.values()) {
      const meta = r.agent.session.meta
      if (meta.gateway !== tag || meta.gatewayEnded) continue
      meta.gatewayEnded = now
      if (r.agent.session.messages.length) this.store.save(r.agent.session)
      this.index?.set(meta.id, { ...meta })
      ended = true
    }
    for (const m of this.sessionMetas()) {
      if (m.gateway !== tag || m.gatewayEnded || this.agents.has(m.id)) continue
      const saved = this.store.load(m.id)
      if (!saved) continue
      saved.meta.gatewayEnded = now
      this.store.save(saved)
      this.index?.set(m.id, { ...saved.meta })
      ended = true
    }
    return ended
  }

  /** Settings › Gateways › WhatsApp › New chat. */
  whatsappNewChat(): AppState {
    this.endGatewayChat('whatsapp:self')
    return this.state()
  }

  /** WhatsApp chats, newest first: the current one, then earlier ones. */
  private whatsappChats(): AppState['whatsappChats'] {
    const seen = new Set<string>()
    const out: AppState['whatsappChats'] = []
    const add = (m: SessionMeta, count: number) => {
      if (seen.has(m.id) || this.removed.has(m.id) || m.gateway !== 'whatsapp:self') return
      seen.add(m.id)
      out.push({ id: m.id, title: m.title, createdAt: m.createdAt, updatedAt: m.updatedAt, current: !m.gatewayEnded, messages: count })
    }
    for (const r of this.agents.values()) add(r.agent.session.meta, r.agent.session.messages.filter((x) => x.role === 'user' && !x.synthetic).length)
    for (const m of this.sessionMetas()) add(m, -1)
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** A folder's slash commands, plus one per turned-on skill whose name is free. */
  private commandsOf(ext: LoadedExtensions): SlashCommand[] {
    const off = new Set(this.settings.tools.disabledSkills)
    const taken = [...BUILTIN_COMMANDS.map((c) => c.name), ...ext.commands.map((c) => c.name)]
    return [...ext.commands, ...skillCommands(ext.skills.filter((sk) => !off.has(sk.name)), taken)]
  }

  /** The tools and skills a chat in `cwd` gets: that folder's extensions plus MCP tools. */
  private async toolsFor(cwd: string): Promise<{ tools: Tool[]; skills: LoadedExtensions['skills'] }> {
    if (cwd === this.workspace) return { tools: this.tools, skills: this.ext.skills }
    const ext = await this.loadExtensionsFor(cwd)
    return { tools: assembleTools(ext.tools, this.mcp.tools()).tools, skills: ext.skills }
  }

  /** A gateway chat waiting on an approval or question texts its sender once. */
  private gatewayAttention(agent: Agent, subject: string) {
    const tag = agent.session.meta.gateway
    if (tag?.startsWith('imessage:')) void this.imessage.needsAttention(tag.slice('imessage:'.length), subject.trim().slice(0, 200))
    else if (tag?.startsWith('whatsapp:')) void this.whatsapp.needsAttention(subject.trim().slice(0, 200))
  }

  private extensionsInfo(): ExtensionsInfo {
    return {
      // The settings tools are given per chat, but listed so they can be turned off like any other tool.
      tools: [...this.tools, ...settingsTools({ allowed: () => false, writeBlocked: () => null, read: () => null, patch: async () => {} })].map((t) => ({ name: t.name, description: t.description, source: t.source ?? 'builtin', readOnly: t.readOnly, kind: t.kind, plugin: t.plugin })),
      commands: [...BUILTIN_COMMANDS, ...this.commandsOf(this.ext).map((c) => ({ name: c.name, description: c.description, source: c.source, plugin: c.plugin, skill: c.skill }))],
      errors: this.ext.errors,
      userDir: USER_EXT_DIR,
      projectDir: this.workspace ? projectExtDir(this.workspace) : null,
    }
  }

  /** Deletes a skill folder, if it is one the loader found (Claude Code's own skills are left alone). */
  async removeSkill(dir: string): Promise<AppState> {
    const skill = this.ext.skills.find((s) => s.dir === dir)
    if (skill && skill.source !== 'claude' && !skill.plugin) {
      fs.rmSync(skill.dir, { recursive: true, force: true })
      const kept = this.installedSkills.filter((r) => path.join(this.skillsDir, r.id) !== skill.dir)
      if (kept.length !== this.installedSkills.length) writeInstalledSkills(this.dataDir, (this.installedSkills = kept))
    }
    return this.reloadExtensions()
  }

  // ---------- skill catalog ----------

  private get skillsDir(): string {
    return path.join(USER_EXT_DIR, 'skills')
  }

  /** Per server id: about how many tokens its tool definitions add to every request (3.5 characters a token for JSON). */
  private mcpToolTokens(): Record<string, number> {
    const out: Record<string, number> = {}
    const tools = this.mcp.tools()
    for (const srv of this.settings.mcp.servers) {
      const prefix = mcpToolName(srv.name, '')
      const chars = tools.filter((t) => t.name.startsWith(prefix)).reduce((n, t) => n + JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }).length, 0)
      if (chars) out[srv.id] = Math.ceil(chars / 3.5)
    }
    return out
  }

  private skillCatalogInfo(): CatalogSkillInfo[] {
    return SKILL_CATALOG.map((s) => {
      const rec = this.installedSkills.find((r) => r.id === s.id)
      const here = rec ? fs.existsSync(path.join(this.skillsDir, s.id)) : false
      return {
        id: s.id,
        name: s.name,
        description: s.description,
        category: s.category,
        repo: s.repo,
        license: s.license,
        scripts: s.scripts,
        tokens: s.tokens,
        treeUrl: skillTreeUrl(s),
        installed: here,
        update: here && rec!.reviewed && rec!.repo === s.repo && rec!.pin !== s.pin,
        busy: this.skillBusy === s.id,
      }
    })
  }

  /** Installs a skill into ~/.harness/skills and records where it came from. */
  private async putSkill(s: FoundSkill | (typeof SKILL_CATALOG)[number], reviewed: boolean): Promise<AppState> {
    if (this.skillBusy) throw new AppError('main.error.skillBusy')
    const ours = this.installedSkills.find((r) => r.id === s.id)
    // A folder the user made (or one from another source) is never overwritten.
    if (!ours && fs.existsSync(path.join(this.skillsDir, s.id))) throw new AppError('main.error.skillExists', { name: s.id })
    this.skillBusy = s.id
    this.pushState()
    try {
      const files = await installSkill(s, { skillsDir: this.skillsDir, replace: !!ours, signal: AbortSignal.timeout(120_000) })
      const rec: InstalledSkill = { id: s.id, repo: s.repo, path: s.path, pin: s.pin, reviewed, license: s.license, installedAt: Date.now(), files }
      writeInstalledSkills(this.dataDir, (this.installedSkills = [...this.installedSkills.filter((r) => r.id !== s.id), rec]))
      this.count('feature.skill_installed', { reviewed: String(reviewed) })
    } finally {
      this.skillBusy = null
    }
    return this.reloadExtensions()
  }

  async installCatalogSkill(id: string): Promise<AppState> {
    const entry = SKILL_CATALOG.find((s) => s.id === id)
    if (!entry) throw new AppError('main.error.unknownSkill', { id })
    return this.putSkill(entry, true)
  }

  async searchSkills(query: string): Promise<SkillRepoHit[]> {
    if (typeof query !== 'string' || !query.trim()) return []
    return searchSkillRepos(query, { signal: AbortSignal.timeout(20_000) })
  }

  async browseSkills(repo: string): Promise<FoundSkillInfo[]> {
    const ref = typeof repo === 'string' ? parseRepoRef(repo) : null
    if (!ref) throw new AppError('main.error.notARepo', { repo: String(repo).slice(0, 100) })
    const found = await listRepoSkills(ref.repo, { under: ref.path, signal: AbortSignal.timeout(30_000) })
    return found.map((s) => {
      const key = `${s.repo}@${s.pin}:${s.path}`
      this.foundSkills.set(key, s)
      return {
        key,
        id: s.id,
        name: s.name,
        description: s.description,
        repo: s.repo,
        path: s.path,
        license: s.license,
        scripts: s.scripts,
        tokens: s.tokens,
        files: s.files.length,
        bytes: s.bytes,
        treeUrl: skillTreeUrl(s),
        installed: fs.existsSync(path.join(this.skillsDir, s.id)),
      }
    })
  }

  async installFoundSkill(key: string): Promise<AppState> {
    const s = this.foundSkills.get(key)
    if (!s) throw new AppError('main.error.unknownSkill', { id: String(key).slice(0, 100) })
    // A catalog skill found by search still installs as the reviewed copy.
    const reviewed = SKILL_CATALOG.find((c) => c.repo === s.repo && c.path === s.path)
    return reviewed ? this.putSkill(reviewed, true) : this.putSkill(s, false)
  }

  extensionDir(which: 'user' | 'project'): string | null {
    const dir = which === 'user' ? USER_EXT_DIR : this.workspace && projectExtDir(this.workspace)
    if (!dir) return null
    for (const sub of ['tools', 'commands', 'skills']) fs.mkdirSync(path.join(dir, sub), { recursive: true })
    return dir
  }

  // ---------- workspace & sessions ----------

  /** Opens a folder (adding it to the sidebar) and shows its most recent chat. */
  async setWorkspace(dir: string, opts: { resume?: boolean } = {}): Promise<AppState> {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new AppError('main.error.notAFolder', { path: dir })
    const cwd = await this.enterFolder(dir)
    // Bot chats live in the Bots tab; a folder resumes its latest plain chat.
    const latest = opts.resume === false ? undefined : this.store.list({ cwd }).find((m) => !this.inBotsTab(m) && !m.lobbyId)
    const session = latest ? this.store.load(latest.id) : null
    this.activate(session ?? newSession(cwd, this.settings.models.default))
    return this.state()
  }

  /**
   * Makes `dir` the current folder: keeps it in the sidebar and recents and loads its
   * extensions. Chats in other folders keep running with their own tools.
   */
  private async enterFolder(dir: string): Promise<string> {
    // NFC so the same folder isn't treated as two (macOS may return decomposed Unicode).
    const cwd = path.resolve(dir).normalize('NFC')
    const changed = cwd !== this.workspace
    this.workspace = cwd
    const app = this.settings.app
    const recents = [cwd, ...app.recentWorkspaces.map((w) => w.normalize('NFC')).filter((w) => w !== cwd)].slice(0, 10)
    const open = app.openWorkspaces.includes(cwd) ? app.openWorkspaces : [...app.openWorkspaces, cwd]
    this.settings = { ...this.settings, app: { ...app, lastWorkspace: cwd, recentWorkspaces: recents, openWorkspaces: open } }
    this.saveSettings()
    if (changed) await this.reloadExtensions()
    return cwd
  }

  /** Reorders the sidebar's folders. Unknown paths are ignored; open folders left out keep their place at the end. */
  reorderWorkspaces(paths: string[]): AppState {
    const open = this.settings.app.openWorkspaces
    const wanted = paths.map((p) => p.normalize('NFC')).filter((p, i, all) => open.includes(p) && all.indexOf(p) === i)
    this.settings = { ...this.settings, app: { ...this.settings.app, openWorkspaces: [...wanted, ...open.filter((p) => !wanted.includes(p))] } }
    this.saveSettings()
    return this.state()
  }

  /** Removes a folder from the sidebar. Its chats stay on disk, and running ones finish. */
  async closeWorkspace(dir: string): Promise<AppState> {
    const cwd = dir.normalize('NFC')
    const open = this.settings.app.openWorkspaces.filter((w) => w !== cwd)
    this.settings = { ...this.settings, app: { ...this.settings.app, openWorkspaces: open } }
    this.saveSettings()
    this.terminals.killFolder(cwd)
    if (cwd !== this.workspace) return this.state()
    if (open.length) return this.setWorkspace(open[0])
    this.workspace = null
    this.activeId = null
    this.settings = { ...this.settings, app: { ...this.settings.app, lastWorkspace: null } }
    this.saveSettings()
    await this.reloadExtensions()
    return this.state()
  }

  async restoreWorkspace(): Promise<void> {
    const app = this.settings.app
    // Folders that were deleted or unmounted drop out; older settings only knew the last folder.
    let open = app.openWorkspaces.map((w) => w.normalize('NFC')).filter((w) => fs.existsSync(w))
    const last = app.lastWorkspace && fs.existsSync(app.lastWorkspace) ? app.lastWorkspace.normalize('NFC') : null
    if (!open.length && last) open = [last]
    this.settings = { ...this.settings, app: { ...app, openWorkspaces: open } }
    const start = last && open.includes(last) ? last : open[0]
    if (start) await this.setWorkspace(start, { resume: app.resumeLastChat }).catch(() => {})
  }

  private activate(session: Session) {
    const id = session.meta.id
    this.activeId = id
    const existing = this.agents.get(id)
    if (existing) {
      // Re-insert so the map stays in most-recently-used order.
      this.agents.delete(id)
      this.agents.set(id, existing)
    } else {
      this.agents.set(id, this.createAgent(session))
    }
    this.prune()
    // Warm the model cache so context size and pricing are known.
    this.registry.models(session.meta.model.providerId).catch(() => {})
  }

  private createAgent(session: Session, own?: { tools: Tool[]; skills: LoadedExtensions['skills']; schedule?: Schedule }): Running {
    const id = session.meta.id
    const schedule = own?.schedule ?? null
    // An automation's chats run in its mode; a bot's chats start in the bot's mode; gateway chats in the gateway's.
    const mode = schedule?.mode ?? (session.meta.gateway ? this.settings.gateways[gatewayKind(session.meta.gateway)].mode : (activeBot(this.settings, session.meta.botId)?.mode ?? this.mode))
    const permissions = new Permissions({ ...this.settings.permissions, mode }, session.meta.cwd)
    const agent = new Agent({
      session,
      registry: this.registry,
      tools: this.withSettingsTools(session.meta, own?.tools ?? this.tools, !!schedule),
      settings: this.settings,
      usage: this.usage,
      permissions,
      memory: this.memory,
      skills: own?.skills ?? this.ext.skills,
      sessions: { list: (opts) => this.sessionMetas(opts?.cwd), load: (sid) => this.store.load(sid) },
      secret: (id) => this.secrets.get(id),
      browserProfileDir: this.browserProfileDir,
      mail: this.automations.mailFor(id, schedule, () => session.meta.title),
      notes: this.automations.notesFor(schedule),
      onSave: (s) => {
        if (!s.messages.length || this.removed.has(id)) return
        // The Bots tab shows a line of each bot chat's last message.
        if (s.meta.botId) s.meta.preview = chatPreview(s.messages)
        this.store.save(s)
        this.index?.set(id, { ...s.meta })
      },
      onEvent: (event) => this.onAgentEvent(id, event),
      askPermission: (request) =>
        new Promise<PermissionAnswer>((resolve) => {
          // Call ids are only unique within a chat (providers reuse ids like "call_0").
          this.pending.set(`${id}:${request.callId}`, { sessionId: id, resolve })
          this.count('feature.approval', { outcome: 'asked' })
          this.send({ type: 'permission', sessionId: id, request })
          if (id !== this.activeId) this.notify({ sessionId: id, kind: 'approval', title: agent.session.meta.title, body: tm('main.notify.approval', { tool: request.tool, subject: request.subject ?? '' }).trim() })
          this.gatewayAttention(agent, `${request.tool} ${request.subject}`)
          this.pushState()
        }),
      askUser: (request) =>
        // An automation run has nobody watching: answer at once so it doesn't wait forever.
        this.unattended.has(id)
          ? Promise.resolve('Nobody is watching this automation run, so there is no answer. Decide yourself, carry on, and say in your final reply what you chose.')
          : new Promise<string>((resolve) => {
              this.questions.set(`${id}:${request.callId}`, { sessionId: id, request, resolve })
              if (id !== this.activeId) this.notify({ sessionId: id, kind: 'question', title: agent.session.meta.title, body: tm('main.notify.question', { question: request.question }) })
              this.gatewayAttention(agent, `a question: ${request.question}`)
              this.pushState()
            }),
    })
    return { agent, permissions }
  }

  /** Keep a handful of idle chats warm (they remember "allow for this session" rules); drop the rest. */
  private prune(keep = 8) {
    const idle = [...this.agents.entries()].filter(
      ([id, r]) => id !== this.activeId && !r.agent.running && !this.awaiting(id) && !r.agent.jobs.list().some((j) => !j.done),
    )
    for (const [id, r] of idle.slice(0, Math.max(0, idle.length - keep))) {
      r.agent.dispose()
      this.agents.delete(id)
    }
  }

  private awaiting(sessionId: string): boolean {
    for (const p of [...this.pending.values(), ...this.questions.values()]) if (p.sessionId === sessionId) return true
    return false
  }

  /** Each MCP server's last logged state, so the log gets changes only. */
  private mcpLogged = new Map<string, string>()

  /** Logs MCP servers connecting, failing and going away. */
  private logMcp() {
    try {
      const seen = new Set<string>()
      for (const s of this.mcp.status()) {
        seen.add(s.id)
        const key = `${s.state}:${s.error ?? ''}`
        if (this.mcpLogged.get(s.id) === key) continue
        this.mcpLogged.set(s.id, key)
        if (s.state === 'error') log.error('mcp', `${s.name} failed: ${s.error ?? 'unknown error'}`, { server: s.id })
        else if (s.state === 'ready') log.info('mcp', `${s.name} connected`, { server: s.id, tools: s.toolCount })
        else if (s.state === 'off') log.info('mcp', `${s.name} turned off`, { server: s.id })
      }
      for (const id of [...this.mcpLogged.keys()]) {
        if (seen.has(id)) continue
        this.mcpLogged.delete(id)
        log.info('mcp', 'Server removed', { server: id })
      }
    } catch {
      /* logging only */
    }
  }

  /** The programs the app started on purpose, named for the resource monitor. */
  knownProcesses(): KnownChild[] {
    const out: KnownChild[] = this.mcp.processes().map((p) => ({ pid: p.pid, label: tm('main.process.mcp', { name: p.name }), kind: 'mcp' }))
    for (const pid of this.terminals.pids()) out.push({ pid, label: tm('main.process.terminal'), kind: 'terminal' })
    const llama = this.local.server.pid
    if (llama) out.push({ pid: llama, label: tm('main.process.llama'), kind: 'local' })
    return out
  }

  /** Writes errors, retries, fallbacks and failed tools to the app log: ids and codes, never prompts or replies. */
  private logAgentEvent(sessionId: string, event: AgentEvent) {
    const model = () => {
      const m = this.agents.get(sessionId)?.agent.model
      return m ? { provider: m.providerId, model: m.modelId } : {}
    }
    const chat = sessionId.slice(0, 8)
    if (event.type === 'error') log.error('provider', event.message, { ...model(), chat })
    else if (event.type === 'fallback') log.warn('provider', `Switched models: ${event.reason}`, { from: `${event.from.providerId}/${event.from.modelId}`, to: `${event.to.providerId}/${event.to.modelId}`, chat })
    // Retries are notices ("… Retrying (1/3)…"); other notices can quote the user's checklist, so they stay out.
    else if (event.type === 'notice' && /Retrying \(\d+\/\d+\)/.test(event.text)) log.warn('provider', event.text, { ...model(), chat })
    else if (event.type === 'tool_end' && event.result.isError && !event.denied) {
      // The first line only: tool output can be long and quote file contents.
      const first = String(event.result.content ?? '').split('\n', 1)[0].slice(0, 200)
      log.warn('tool', `${event.name} failed: ${first}`, { kind: this.toolKind(event.name), ms: Math.round(event.durationMs), chat })
    } else if (event.type === 'turn_end' && event.reason !== 'done' && event.reason !== 'aborted') log.info('agent', `Turn ended: ${event.reason}`, { ...model(), chat })
  }

  private onAgentEvent(sessionId: string, event: AgentEvent) {
    if (this.removed.has(sessionId)) return
    this.send({ type: 'agent', sessionId, event })
    try {
      this.logAgentEvent(sessionId, event)
    } catch {
      /* logging never breaks a chat */
    }
    // A saved skill shows up in Settings and in the folder's other chats.
    if (event.type === 'tool_end' && event.name === SAVE_SKILL_TOOL && !event.result.isError) void this.reloadExtensions().then(() => this.pushState())
    // Share info gets the tool's kind only: MCP and extension tool names can carry the user's own names.
    if (event.type === 'tool_start') {
      this.count('feature.tool', { kind: this.toolKind(event.name) })
      if (event.name === 'task') this.count('feature.subagent')
    }
    if (event.type === 'tool_end' && event.result.isError && !event.denied) this.count('feature.tool_failed', { kind: this.toolKind(event.name) })
    if (event.type === 'compacted') this.count('feature.compaction')
    if (event.type === 'mixing' && event.phase === 'proposing') this.count('feature.moa_turn')
    if (event.type === 'fallback') {
      this.count('feature.fallback', { from: telemetryProvider(event.from.providerId, this.settings.providers), to: telemetryProvider(event.to.providerId, this.settings.providers) })
      this.modelUsage(event.from, { errors: 1 })
    }
    if (event.type === 'turn_end' && event.reason === 'error') {
      const agent = this.agents.get(sessionId)?.agent
      if (agent) this.modelUsage(agent.model, { errors: 1 })
    }
    if (event.type === 'turn_end') {
      this.cancelPending(sessionId)
      this.lastTurnEnd.set(sessionId, event.reason)
      // Automation runs tell you about themselves once they end (or not), as each automation says.
      const automationRun = !!this.automations.runs.bySession(sessionId)?.automationId
      if (sessionId !== this.activeId && !automationRun) {
        const session = this.agents.get(sessionId)?.agent.session
        const body = tm(({ done: 'main.notify.done', error: 'main.notify.error', aborted: 'main.notify.aborted', max_steps: 'main.notify.maxSteps', budget: 'main.notify.budget', repeating: 'main.notify.repeating' } as const)[event.reason])
        const kind = event.reason === 'done' ? 'finished' : 'failed'
        const bot = session && !session.meta.gateway ? activeBot(this.settings, session.meta.botId) : undefined
        if (bot) {
          // A bot's reply: an unread dot on its row, and a notification with the reply unless muted.
          if (event.reason !== 'aborted') this.unreadBots.add(bot.id)
          if (!bot.muted && !this.settings.botOptions.muted) this.notify({ sessionId, kind, title: bot.name, body: (event.reason === 'done' && chatPreview(session!.messages, 160)) || body })
        } else this.notify({ sessionId, kind, title: session?.meta.title ?? tm('main.notify.untitled'), body })
      }
    }
    // Titles, session lists and running indicators change at these points.
    if (event.type === 'turn_start' || event.type === 'turn_end' || (event.type === 'message' && event.index === 0)) this.pushState()
    // Compaction rewrites history; resync the renderer's copy.
    if (event.type === 'compacted' || event.type === 'title' || event.type === 'memory') this.pushState()
  }

  private cancelPending(sessionId?: string) {
    for (const [key, p] of this.pending) {
      if (sessionId && p.sessionId !== sessionId) continue
      this.pending.delete(key)
      p.resolve({ type: 'deny', feedback: 'Cancelled.' })
      this.send({ type: 'permission_cancelled', sessionId: p.sessionId, callId: key.slice(p.sessionId.length + 1) })
    }
    for (const [key, q] of this.questions) {
      if (sessionId && q.sessionId !== sessionId) continue
      this.questions.delete(key)
      q.resolve('')
    }
  }

  async openSession(id: string): Promise<AppState> {
    if (this.lobbies.has(id) || this.index?.get(id)?.lobbyId) return this.showLobby(id)
    if (!this.agents.has(id)) {
      const s = this.store.load(id)
      if (!s) throw new AppError('main.error.chatNotFound')
      if (s.meta.lobbyId) return this.showLobby(id, s)
      this.activate(s)
    } else this.activate(this.agents.get(id)!.agent.session)
    // A chat in another folder switches folders (and that folder's extensions).
    await this.enterFolder(this.agent!.session.meta.cwd)
    const botId = this.agent!.session.meta.botId
    if (botId) this.unreadBots.delete(botId)
    return this.state()
  }

  // ---------- bot chats ----------

  /** A chat that belongs in the Bots tab (not the Sessions list). Gateway chats stay with the sessions. */
  private inBotsTab(meta: SessionMeta): boolean {
    return !meta.gateway && isBotChat(this.settings, meta)
  }

  /** Bot chats: the saved ones plus fresh ones not saved yet (a new conversation before its first message). */
  private botMetas(): SessionMeta[] {
    const saved = this.sessionMetas().filter((m) => m.botId && !m.gateway)
    const ids = new Set(saved.map((m) => m.id))
    const fresh = [...this.agents.values()].map((r) => r.agent.session.meta).filter((m) => m.botId && !m.gateway && !ids.has(m.id) && !this.removed.has(m.id))
    return [...saved, ...fresh]
  }

  /** Opens a bot's ongoing chat (its most recent), or starts its first. */
  async openBot(botId: string): Promise<AppState> {
    if (!chatBot(this.settings, botId)) throw new AppError('main.error.botGone')
    const latest = latestBotThread(this.botMetas(), botId)
    if (latest) return this.openSession(latest.id)
    return this.newBotThread(botId)
  }

  /** A fresh chat with a bot, in its own folder when it has one, else the folder on screen. */
  async newBotThread(botId: string): Promise<AppState> {
    const bot = activeBot(this.settings, botId)
    if (!bot) throw new AppError(chatBot(this.settings, botId) ? 'main.error.botOff' : 'main.error.botGone')
    const dir = bot.cwd && fs.existsSync(bot.cwd) ? bot.cwd : (this.workspace ?? this.botHome())
    if (!dir) throw new AppError('main.error.botNeedsFolder')
    this.unreadBots.delete(botId)
    return this.createSession(dir, botId)
  }

  private botRows(): BotRow[] {
    const bots = shownBots(this.settings)
    if (!bots.length) return []
    const metas = this.botMetas()
    const running = new Set([...this.agents.entries()].filter(([, r]) => r.agent.running).map(([id]) => id))
    const awaiting = new Set([...this.pending.values(), ...this.questions.values()].map((p) => p.sessionId))
    return bots.map((b) => {
      const threads = botThreads(metas, b.id)
      return {
        id: b.id,
        threads: threads.map((m) => ({ id: m.id, title: m.title, updatedAt: m.updatedAt, preview: m.preview ?? '' })),
        unread: this.unreadBots.has(b.id),
        running: threads.some((m) => running.has(m.id)),
        awaiting: threads.some((m) => awaiting.has(m.id)),
      }
    })
  }

  /** Without coding there are no project folders: bots without their own folder work in one inside the data folder. */
  private botHome(): string | null {
    if (EDITION.features.coding) return null
    const dir = path.join(this.dataDir, 'home')
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }

  /** A new chat in `cwd` (or the current folder), with `botId`'s persona, model and mode when given. */
  async createSession(cwd?: string, botId?: string): Promise<AppState> {
    const dir = cwd ?? this.workspace
    if (!dir) throw new AppError('main.error.openFolder')
    const bot = botId ? activeBot(this.settings, botId) : undefined
    if (botId && !bot) throw new AppError('main.error.botOffSettings')
    const { model } = chatDefaults(this.settings, botId, { model: this.plainModel(), mode: this.mode })
    this.activate(newSession(await this.enterFolder(dir), model, { botId: bot?.id }))
    return this.state()
  }

  /** A new plain chat keeps the model of the chat on screen, unless that one's model came from its bot. */
  private plainModel(): ModelRef {
    const a = this.agent
    return a && !activeBot(this.settings, a.session.meta.botId)?.model ? a.model : this.settings.models.default
  }

  private discard(id: string) {
    const lobby = this.lobbies.get(id)
    lobby?.stop()
    this.lobbies.delete(id)
    const r = this.agents.get(id)
    this.removed.add(id)
    this.cancelPending(id)
    r?.agent.dispose()
    this.agents.delete(id)
    this.index?.delete(id)
  }

  removeSession(id: string): AppState {
    const model = this.plainModel()
    this.discard(id)
    this.store.delete(id)
    if (this.activeId === id) {
      this.activeId = null
      if (this.workspace) this.activate(newSession(this.workspace, model))
    }
    return this.state()
  }

  removeAllSessions(): AppState {
    const model = this.plainModel()
    for (const id of [...this.agents.keys(), ...this.lobbies.keys()]) this.discard(id)
    this.store.deleteAll()
    this.index = null
    this.activeId = null
    if (this.workspace) this.activate(newSession(this.workspace, model))
    return this.state()
  }

  // ---------- lobbies ----------

  /** A lobby's transcripts, newest first: saved ones plus an open one not saved yet. */
  private lobbyMetas(lobbyId: string): SessionMeta[] {
    const saved = this.sessionMetas().filter((m) => m.lobbyId === lobbyId && !this.removed.has(m.id))
    const ids = new Set(saved.map((m) => m.id))
    const fresh = [...this.lobbies.values()].map((l) => l.session.meta).filter((m) => m.lobbyId === lobbyId && !ids.has(m.id) && !this.removed.has(m.id))
    return [...fresh, ...saved].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** Opens a lobby's ongoing group chat (its latest transcript), or starts one. */
  async openLobby(lobbyId: string): Promise<AppState> {
    const lobby = shownLobbies(this.settings).find((l) => l.id === lobbyId)
    if (!lobby) throw new AppError('main.error.lobbyGone')
    const latest = this.lobbyMetas(lobbyId)[0]
    if (latest) return this.showLobby(latest.id)
    const first = lobbySpeakers(this.settings, lobby)[0]
    // Lobbies use no tools, so the folder only matters for where the transcript says it lives.
    const session = newSession(this.workspace ?? this.dataDir, first?.model ?? this.settings.models.default, { lobbyId })
    session.meta.title = lobby.name
    this.lobbies.set(session.meta.id, this.createLobby(session))
    return this.showLobby(session.meta.id)
  }

  /** Puts a lobby transcript on screen, loading it if needed. */
  private showLobby(id: string, loaded?: Session): AppState {
    if (!this.lobbies.has(id)) {
      const s = loaded ?? this.store.load(id)
      if (!s?.meta.lobbyId) throw new AppError('main.error.chatNotFound')
      this.lobbies.set(id, this.createLobby(s))
    }
    this.activeId = id
    const lobbyId = this.lobbies.get(id)!.session.meta.lobbyId!
    this.unreadLobbies.delete(lobbyId)
    // Idle lobbies off screen are dropped; their transcripts are saved.
    for (const [other, l] of this.lobbies) if (other !== id && !l.running) this.lobbies.delete(other)
    // Warm the members' model lists so context sizes and prices are known.
    const conf = this.lobbies.get(id)!.lobby
    for (const m of conf ? lobbySpeakers(this.settings, conf) : []) {
      const ref = m.model ?? this.settings.models.default
      if (this.registry.has(ref.providerId)) this.registry.models(ref.providerId).catch(() => {})
    }
    return this.state()
  }

  private createLobby(session: Session): LobbyChat {
    const id = session.meta.id
    return new LobbyChat({
      session,
      settings: this.settings,
      registry: this.registry,
      usage: this.usage,
      onSave: (s) => {
        if (!s.messages.length || this.removed.has(id)) return
        s.meta.preview = this.lobbyPreview(s)
        this.store.save(s)
        this.index?.set(id, { ...s.meta })
      },
      onEvent: (event) => this.onLobbyEvent(id, event),
    })
  }

  /** One line of the last thing said in a lobby, with who said it. */
  private lobbyPreview(s: Session): string {
    const last = s.messages.findLast((m) => (m.role === 'user' && !m.synthetic) || (m.role === 'assistant' && m.content.trim()))
    const line = chatPreview(last ? [last] : [], 100)
    if (!line) return ''
    if (last?.role === 'assistant' && last.speaker) {
      const name = this.settings.bots.find((b) => b.id === last.speaker!.id)?.name.trim() || last.speaker.name
      return `${name}: ${line}`
    }
    return `You: ${line}`
  }

  private onLobbyEvent(sessionId: string, event: AgentEvent) {
    if (this.removed.has(sessionId)) return
    this.send({ type: 'agent', sessionId, event })
    try {
      this.logAgentEvent(sessionId, event)
    } catch {
      /* logging never breaks a chat */
    }
    if (event.type === 'fallback') this.modelUsage(event.from, { errors: 1 })
    if (event.type === 'turn_end' && sessionId !== this.activeId && event.reason !== 'aborted') {
      const lobby = this.lobbies.get(sessionId)
      const conf = lobby?.lobby
      if (lobby && conf) {
        this.unreadLobbies.add(conf.id)
        // Quiet when every member is muted, or all bots are.
        const members = lobbyBots(this.settings, conf)
        const muted = this.settings.botOptions.muted || (members.length > 0 && members.every((b) => b.muted))
        const body = event.reason === 'done' ? this.lobbyPreview(lobby.session) || tm('main.notify.newReplies') : tm('main.notify.error')
        if (!muted) this.notify({ sessionId, kind: event.reason === 'done' ? 'finished' : 'failed', title: conf.name, body: body.slice(0, 160) })
      }
    }
    if (event.type === 'turn_start' || event.type === 'turn_end' || (event.type === 'message' && event.index === 0)) this.pushState()
  }

  /** Sends to a lobby. Speaking while the bots talk interrupts them: the reply streaming now stops first. */
  private async sendToLobby(lobby: LobbyChat, text: string): Promise<void> {
    if (!shownLobbies(this.settings).some((l) => l.id === lobby.session.meta.lobbyId)) throw new AppError('main.error.lobbyGone')
    if (lobby.running) {
      lobby.stop()
      await lobby.idle()
    }
    this.count('feature.chat_sent', { bot: true })
    this.chatsSentIn.add(lobby.session.meta.id)
    await lobby.send(text)
  }

  /** More rounds of the bots on screen talking among themselves. */
  async keepTalking(): Promise<void> {
    const lobby = this.lobby
    if (!lobby) throw new AppError('main.error.openLobby')
    if (lobby.running) return
    await lobby.keepTalking()
  }

  /** Lobby settings changed: open transcripts follow, and a deleted lobby's transcripts go with it. */
  private lobbiesChanged(prev: Settings) {
    for (const l of this.lobbies.values()) l.updateSettings(this.settings)
    const gone = prev.lobbies.filter((l) => !this.settings.lobbies.some((n) => n.id === l.id)).map((l) => l.id)
    if (!gone.length) return
    for (const meta of this.sessionMetas()) if (meta.lobbyId && gone.includes(meta.lobbyId)) this.dropLobbySession(meta.id)
    for (const [id, l] of [...this.lobbies]) if (gone.includes(l.session.meta.lobbyId!)) this.dropLobbySession(id)
    for (const id of gone) this.unreadLobbies.delete(id)
  }

  private dropLobbySession(id: string) {
    this.discard(id)
    this.store.delete(id)
    if (this.activeId === id) {
      this.activeId = null
      if (this.workspace) this.activate(newSession(this.workspace, this.settings.models.default))
    }
  }

  private lobbyRows(): LobbyRow[] {
    return shownLobbies(this.settings).map((l) => {
      const latest = this.lobbyMetas(l.id)[0]
      return {
        id: l.id,
        sessionId: latest?.id ?? null,
        preview: latest?.preview ?? '',
        updatedAt: latest?.updatedAt ?? 0,
        unread: this.unreadLobbies.has(l.id),
        running: !!latest && !!this.lobbies.get(latest.id)?.running,
      }
    })
  }

  // ---------- agent ----------

  /** The chat on screen, after checking its provider can take a request. */
  private readyAgent(): Agent {
    if (!this.agent) throw new AppError('main.error.openFolder')
    // Check before the prompt is posted, so a missing key never leaves an orphaned message.
    const { providerId } = this.agent.model
    const config = this.settings.providers.find((p) => p.id === providerId)
    if (!config) throw new AppError('main.error.providerGone', { id: providerId })
    if (!config.enabled) throw new AppError('main.error.providerOff', { name: config.name })
    if (!this.isReady(providerId)) throw new AppError('main.error.needsKey', { name: config.name })
    return this.agent
  }

  async retry(): Promise<void> {
    await this.readyAgent().retry()
  }

  async editMessage(index: number, text: string, revert: boolean): Promise<void> {
    const agent = this.readyAgent()
    if (revert) this.count('feature.checkpoint_revert', { scope: 'edit' })
    this.chatsSentIn.add(agent.session.meta.id)
    await agent.editAndResend(index, expandSlashCommand(text, this.commandsOf(this.ext)) ?? text, { revert })
  }

  revert(at: number, file?: string): AppState {
    if (this.agent) this.count('feature.checkpoint_revert', { scope: file ? 'file' : 'all' })
    this.agent?.revert(at, file)
    return this.state()
  }

  /**
   * Reverts every file a turn changed (the latest turn that has changes when `at` is left out), in
   * the chat on screen. Returns the files put back, relative to the chat's folder.
   */
  undo(at?: number): UndoResult {
    const agent = this.agent
    if (!agent) throw new AppError('main.error.nothingToUndo')
    if (agent.running) throw new AppError('main.error.undoWhileRunning')
    const cp = at === undefined ? agent.checkpoints.filter((c) => Object.keys(c.files).length).sort((a, b) => b.at - a.at)[0] : agent.checkpoints.find((c) => c.at === at)
    if (!cp) throw new AppError('main.error.nothingToUndo')
    this.count('feature.checkpoint_revert', { scope: at === undefined ? 'latest' : 'turn' })
    const cwd = agent.session.meta.cwd
    const restored = agent.revert(cp.at).map((f) => {
      const rel = path.relative(cwd, f)
      return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : f
    })
    return { state: this.state(), at: cp.at, restored }
  }

  answer(sessionId: string, callId: string, text: string): AppState {
    const key = `${sessionId}:${callId}`
    const q = this.questions.get(key)
    this.questions.delete(key)
    q?.resolve(text)
    return this.state()
  }

  async sendMessage(text: string, attachments: AttachmentInput[] = []): Promise<void> {
    if (this.lobby) return this.sendToLobby(this.lobby, text)
    this.readyAgent()
    if (attachments.length > MAX_ATTACHMENTS) throw new AppError('main.error.tooManyAttachments', { count: MAX_ATTACHMENTS })
    // Read everything first so one bad file fails the send without posting a half message.
    const files: FileAttachment[] = []
    const images: ImageAttachment[] = []
    for (const a of attachments) {
      if (a.data && a.mediaType) images.push(imageFromData(a.name, a.mediaType, a.data))
      else if (a.path) {
        const loaded = loadAttachment(a.path)
        if (loaded.kind === 'image') images.push(loaded.image)
        else files.push(loaded.file)
      }
    }
    const expanded = expandSlashCommand(text, this.commandsOf(this.ext)) ?? text
    this.count('feature.chat_sent', { bot: !!activeBot(this.settings, this.agent!.session.meta.botId) })
    this.chatsSentIn.add(this.agent!.session.meta.id)
    await this.agent!.send(expanded, { files, images })
  }

  /** Stops the chat shown in the window; other chats keep going. */
  stop() {
    if (!this.activeId) return
    this.cancelPending(this.activeId)
    this.agent?.stop()
    this.lobby?.stop()
  }

  respond(sessionId: string, callId: string, answer: PermissionAnswer) {
    const key = `${sessionId}:${callId}`
    const p = this.pending.get(key)
    this.pending.delete(key)
    if (p) this.count('feature.approval', { outcome: answer?.type === 'deny' ? 'denied' : answer?.type === 'allowAlways' ? 'allowed_always' : 'allowed' })
    p?.resolve(answer)
    if (p) this.pushState()
  }

  setModel(ref: ModelRef): AppState {
    this.agent?.setModel(ref)
    this.registry.models(ref.providerId).catch(() => {})
    const recent = pushRecent(this.settings.models.recent, ref)
    this.settings = { ...this.settings, models: { ...this.settings.models, recent } }
    this.saveSettings()
    return this.state()
  }

  /** Mixture of Agents for the chat on screen; new chats follow `moa.enabled`. */
  setMoa(on: boolean): AppState {
    this.agent?.setMoa(!!on)
    return this.state()
  }

  /** Makes a downloaded local model the default for new chats and the chat on screen, and starts loading it. */
  /** Chooses a local model's context (null = automatic) and reloads it if it's running. */
  async setLocalContext(id: string, ctx: number | null) {
    const context = { ...this.settings.localModels.context }
    if (ctx == null) delete context[id]
    else if (Number.isInteger(ctx) && ctx >= 2048 && ctx <= 1_048_576) context[id] = ctx
    else throw new AppError('main.error.contextSize')
    this.settings = { ...this.settings, localModels: { ...this.settings.localModels, context } }
    this.saveSettings()
    this.local.contextChanged(id)
    // The picker shows each model's context, and compaction follows it.
    await this.registry.models(LOCAL_PROVIDER_ID, { refresh: true }).catch(() => [])
    this.pushState()
    return this.local.status()
  }

  async setLocalUnload(minutes: number | null) {
    const unloadAfterMin = minutes == null ? null : Math.min(1440, Math.max(1, Math.round(Number(minutes)) || 15))
    this.settings = { ...this.settings, localModels: { ...this.settings.localModels, unloadAfterMin } }
    this.saveSettings()
    return this.local.status()
  }

  useLocalModel(id: string): AppState {
    if (!this.local.hasModel(id)) throw new AppError('main.error.notDownloaded', { id })
    const ref = { providerId: LOCAL_PROVIDER_ID, modelId: id }
    if (!this.settings.providers.some((p) => p.id === LOCAL_PROVIDER_ID)) {
      this.settings = { ...this.settings, providers: upsertLocalProvider(this.settings.providers) }
      this.buildRegistry()
    }
    this.settings = { ...this.settings, models: { ...this.settings.models, default: ref } }
    this.count('feature.local_model')
    // Loading takes a while; chats wait for it through the provider.
    this.local.ensure(id).catch(() => {})
    return this.setModel(ref)
  }

  /**
   * Changes the mode of the chat on screen. In a plain chat it's the mode for every chat whose bot
   * doesn't set one; a bot with its own mode keeps the change to that chat.
   */
  setMode(mode: PermissionMode): AppState {
    const shown = this.activeId ? this.agents.get(this.activeId) : undefined
    if (shown && (this.botMode(shown.agent) || shown.agent.session.meta.gateway)) {
      shown.permissions.setMode(mode)
      return this.state()
    }
    this.mode = mode
    for (const r of this.agents.values()) if (!this.botMode(r.agent) && !r.agent.session.meta.gateway) r.permissions.setMode(mode)
    return this.state()
  }

  /** Why AFK mode can't be on for the chat on screen, or null when it can. */
  private afkBlocked(): AppState['afkBlocked'] {
    const r = this.activeId ? this.agents.get(this.activeId) : undefined
    if (!r) return 'chat'
    const meta = r.agent.session.meta
    if (meta.botId || meta.gateway || meta.lobbyId || this.unattended.has(meta.id) || this.automations.runs.bySession(meta.id)?.automationId) return 'chat'
    if (r.permissions.mode !== 'auto' || this.mode !== 'auto') return 'mode'
    return null
  }

  /** AFK mode for the chat on screen: kept only in memory, so closing the chat or quitting ends it. */
  setAfk(on: boolean, phrase?: string): AppState {
    const r = this.activeId ? this.agents.get(this.activeId) : undefined
    if (!on) {
      r?.permissions.setAfk(false)
      this.pushState()
      return this.state()
    }
    if (!isAfkPhrase(phrase)) throw new AppError('main.error.afkPhrase')
    const blocked = this.afkBlocked()
    if (blocked === 'chat' || !r) throw new AppError('main.error.afkChat')
    if (blocked === 'mode') throw new AppError('main.error.afkMode')
    r.permissions.setAfk(true)
    log.info('agent', 'AFK mode turned on', { session: r.agent.session.meta.id })
    this.pushState()
    return this.state()
  }

  private botMode(agent: Agent): PermissionMode | undefined {
    return activeBot(this.settings, agent.session.meta.botId)?.mode
  }

  // ---------- bots ----------

  private get botImageDir(): string {
    return path.join(this.dataDir, 'bots')
  }

  /** Copies a picture into `<data>/bots/` for a bot's avatar; the bot dialog saves the path. */
  importBotAvatar(file: string): { path: string; url: string } {
    const ext = path.extname(file).toLowerCase()
    if (!BOT_IMAGE_TYPES[ext]) throw new AppError('main.error.imageType')
    if (fs.statSync(file).size > MAX_AVATAR_BYTES) throw new AppError('main.error.imageSize')
    const dir = this.botImageDir
    fs.mkdirSync(dir, { recursive: true })
    // A new name each time, so the renderer never shows a cached old picture.
    const target = path.join(dir, `avatar-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}${ext}`)
    fs.copyFileSync(file, target)
    return { path: target, url: this.avatarUrl(target) }
  }

  // ---------- media ----------

  /** Whether the page may show this file: a media file in an open folder, or one the Media tab made or was given. */
  mediaFileAllowed(file: string): boolean {
    if (!path.isAbsolute(file) || !isMediaFile(file)) return false
    if (this.media.owns(file)) return true
    const roots = [...this.settings.app.openWorkspaces, ...(this.workspace ? [this.workspace] : [])]
    return roots.some((root) => {
      const rel = path.relative(root, file)
      return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
    })
  }

  /** Copies a Media tab item into the open folder's media folder (Settings › Media). */
  mediaSaveToProject(id: string): string {
    if (!this.workspace) throw new AppError('main.error.mediaNoFolder')
    const folder = path.resolve(this.workspace, this.settings.media.folder || 'media')
    const rel = path.relative(this.workspace, folder)
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new AppError('main.error.mediaNoFolder')
    return this.media.copyTo(String(id), folder)
  }

  /** The provider an AI avatar would use: the first enabled OpenAI, then OpenRouter, with a key. */
  private imageProviderConfig() {
    const ready = this.settings.providers.filter((p) => p.enabled && imageProviderKind(p) && this.isReady(p.id))
    return ready.find((p) => imageProviderKind(p) === 'openai') ?? ready.find((p) => imageProviderKind(p) === 'openrouter') ?? null
  }

  botImageProvider(): { id: string; name: string; model: string } | null {
    const p = this.imageProviderConfig()
    return p ? { id: p.id, name: p.name, model: IMAGE_MODELS[imageProviderKind(p)!][0] } : null
  }

  /** A picture for a bot's avatar from its name and personality. Keys stay here; the renderer pixelates the result. */
  async generateBotAvatar(input: BotAvatarRequest): Promise<{ dataUrl: string; provider: string; model: string }> {
    const p = this.imageProviderConfig()
    if (!p) throw new AppError('main.error.noPainter')
    const str = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '')
    const prompt = avatarPrompt({ name: str(input?.name, 40), tagline: str(input?.tagline, 120), persona: str(input?.persona, 2000) }, str(input?.prompt, 600))
    const img = await generateImage({
      kind: imageProviderKind(p)!,
      baseUrl: p.baseUrl,
      apiKey: this.activeKey(p.id) ?? '',
      headers: p.headers,
      prompt,
      signal: AbortSignal.timeout(120_000),
    }).catch((e: Error) => {
      throw e.name === 'TimeoutError' ? new AppError('main.error.paintTimeout', { name: p.name }) : new Error(`${p.name}: ${e.message}`)
    })
    return { dataUrl: `data:${img.mediaType};base64,${img.base64}`, provider: p.name, model: img.model }
  }

  /** Saves a pixel avatar the renderer drew (PNG bytes) into `<data>/bots/`; the bot dialog saves the path. */
  saveBotAvatar(png: Uint8Array): { path: string; url: string } {
    const bytes = png instanceof Uint8Array ? Buffer.from(png) : null
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    if (!bytes || bytes.length < PNG.length || !bytes.subarray(0, 8).equals(PNG)) throw new AppError('main.error.avatarNotPng')
    if (bytes.length > MAX_AVATAR_BYTES) throw new AppError('main.error.avatarTooLarge')
    const dir = this.botImageDir
    fs.mkdirSync(dir, { recursive: true })
    const target = path.join(dir, `pixel-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.png`)
    fs.writeFileSync(target, bytes)
    return { path: target, url: this.avatarUrl(target) }
  }

  /** Deletes pictures no bot uses any more. Only day-old ones, so a picture picked in an open dialog stays. */
  private cleanBotImages() {
    const dir = this.botImageDir
    const used = new Set(this.settings.bots.map((b) => (hasAvatarFile(b.avatar) ? b.avatar.image : undefined)).filter(Boolean))
    let names: string[] = []
    try {
      names = fs.readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      const file = path.join(dir, name)
      try {
        if (!used.has(file) && BOT_IMAGE_TYPES[path.extname(name).toLowerCase()] && Date.now() - fs.statSync(file).mtimeMs > DAY_MS) fs.rmSync(file, { force: true })
      } catch {
        /* gone already */
      }
    }
  }

  /** A picture as a data URL (the renderer can't read files). Cached by path; '' when unreadable. */
  private avatarUrl(file: string): string {
    let url = this.avatarCache.get(file)
    if (url === undefined) {
      try {
        const type = BOT_IMAGE_TYPES[path.extname(file).toLowerCase()]
        const data = fs.readFileSync(file)
        url = type && data.length <= MAX_AVATAR_BYTES ? `data:${type};base64,${data.toString('base64')}` : ''
      } catch {
        url = ''
      }
      this.avatarCache.set(file, url)
    }
    return url
  }

  /** Picture avatars by bot id. */
  private botAvatars(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const b of this.settings.bots) {
      const url = hasAvatarFile(b.avatar) ? this.avatarUrl(b.avatar.image!) : ''
      if (url) out[b.id] = url
    }
    return out
  }

  async compact(): Promise<boolean> {
    if (!this.agent || this.agent.running) return false
    return this.agent.compact()
  }

  // ---------- files, changes, terminals (Elite layout panels) ----------

  /** The open folder that contains `p`; anything outside the open folders is refused. */
  private openRoot(p: unknown): string {
    if (typeof p !== 'string' || !path.isAbsolute(p)) throw new AppError('main.error.absolutePath')
    const root = rootFor(this.settings.app.openWorkspaces, p.normalize('NFC'))
    if (!root) throw new AppError('main.error.outsideFolders')
    return root
  }

  listDir(dir: string): Promise<DirListing> {
    return listDir(this.openRoot(dir), path.resolve(dir).normalize('NFC'))
  }

  readFile(file: string): Promise<FilePreview> {
    this.openRoot(file)
    return readPreview(path.resolve(file))
  }

  sessionDiff(id: string): FileChange[] {
    const session = this.agents.get(id)?.agent.session ?? this.store.load(id)
    if (!session) throw new AppError('main.error.chatNotFound')
    return checkpointChanges(session.checkpoints ?? [], session.meta.cwd)
  }

  termOpen(cwd: string, cols: number, rows: number): string {
    this.openRoot(cwd)
    if (!fs.statSync(cwd).isDirectory()) throw new AppError('main.error.notAFolder', { path: cwd })
    return this.terminals.open(cwd.normalize('NFC'), cols, rows)
  }

  termWrite(id: string, data: string) {
    if (typeof data === 'string') this.terminals.write(id, data)
  }

  termResize(id: string, cols: number, rows: number) {
    this.terminals.resize(id, cols, rows)
  }

  termKill(id: string) {
    this.terminals.kill(id)
  }

  // ---------- usage ----------

  usageCsv(): string {
    return this.usage.toCsv()
  }

  /** Settings > Stats: streaks, a year of days, habits and models from the usage log, and the busiest chat's title. */
  usageStats(): UsageStatsView {
    const stats = computeStats(this.usage.all())
    const id = stats.topSession?.id
    return { stats, topChatTitle: id ? (this.store.list().find((m) => m.id === id)?.title ?? null) : null }
  }

  clearUsage(): AppState {
    this.usage.clear()
    return this.state()
  }

  // ---------- state ----------

  private sessionView(): SessionView | null {
    const s = this.agent?.session ?? this.lobby?.session
    if (!s) return null
    return { meta: s.meta, messages: s.messages, todos: s.todos, displays: s.displays ?? {}, denied: s.denied ?? [], checkpoints: s.checkpoints ?? [], undone: s.undone ?? [] }
  }

  // ---------- memory ----------

  private memoryInfo(): MemoryInfo {
    const cwd = this.workspace ?? ''
    return {
      global: this.memory.list('global', cwd),
      project: this.workspace ? this.memory.list('project', this.workspace) : [],
      globalFile: this.memory.file('global', cwd),
      projectFile: this.workspace ? this.memory.file('project', this.workspace) : null,
    }
  }

  removeMemory(scope: 'project' | 'global', fact: string): AppState {
    if (scope === 'global' || this.workspace) this.memory.delete(scope, this.workspace ?? '', fact)
    return this.state()
  }

  undoMemory(sessionId: string, added: MemoryFact[], removed: MemoryFact[]): AppState {
    const cwd = this.agents.get(sessionId)?.agent.session.meta.cwd ?? this.store.load(sessionId)?.meta.cwd
    if (!cwd) return this.state()
    for (const f of added) this.memory.delete(f.scope, cwd, f.fact)
    for (const f of removed) {
      try {
        this.memory.add(f.scope, cwd, f.fact)
      } catch {
        // Memory filled up since; the fact stays removed.
      }
    }
    return this.state()
  }

  clearMemory(scope: 'project' | 'global'): AppState {
    if (scope === 'global' || this.workspace) this.memory.clear(scope, this.workspace ?? '')
    return this.state()
  }

  /** Saved chats newest first, from the index instead of re-reading every file; only `cwd`'s when given. */
  private sessionMetas(cwd?: string): SessionMeta[] {
    this.index ??= new Map(this.store.list().map((m) => [m.id, m]))
    const want = cwd?.normalize('NFC')
    return [...this.index.values()].filter((m) => !want || m.cwd.normalize('NFC') === want).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** Chats for every open folder, from one pass over the store. */
  private sessionLists(): Pick<AppState, 'sessions' | 'folders'> {
    const byFolder = new Map<string, AppState['sessions']>()
    for (const meta of this.sessionMetas()) {
      if (this.inBotsTab(meta) || meta.lobbyId) continue
      const cwd = meta.cwd.normalize('NFC')
      byFolder.set(cwd, [...(byFolder.get(cwd) ?? []), meta])
    }
    return {
      sessions: this.workspace ? (byFolder.get(this.workspace) ?? []) : [],
      folders: this.settings.app.openWorkspaces.map((p) => ({ path: p, sessions: byFolder.get(p) ?? [] })),
    }
  }

  state(): AppState {
    const keys: Record<string, boolean> = {}
    const ready: Record<string, boolean> = {}
    const accounts: Record<string, AccountView[]> = {}
    for (const p of this.settings.providers) {
      keys[p.id] = this.hasKey(p)
      ready[p.id] = providerReady(p, keys[p.id])
      accounts[p.id] = this.accountViews(p)
    }
    // Web search keys live next to API keys.
    for (const id of Object.values(SEARCH_KEY_ID)) keys[id] = this.secrets.has(id)
    return {
      version: this.version,
      platform: process.platform,
      systemLanguages: systemLanguages(),
      settings: this.settings,
      shareInfoOff: !!this.opts.shareInfoOff,
      keys,
      ready,
      accounts,
      keyStorage: this.secrets.storage,
      chatgpt: {
        ...this.chatgpt.status(),
        pending: this.chatgpt.signingIn,
        welcomeSeen: this.chatgpt.welcomeSeen,
        usage: this.usage.forProvider(CHATGPT_PROVIDER_ID, 30),
      },
      providerPresets: PROVIDER_PRESETS,
      builtinProviders: BUILTIN_PROVIDERS.map((p) => p.id),
      workspace: this.workspace,
      session: this.sessionView(),
      ...this.sessionLists(),
      usage: this.usage.summary(this.agent?.session.meta.id ?? this.lobby?.session.meta.id),
      // The chat on screen may run in its bot's mode.
      mode: (this.activeId && this.agents.get(this.activeId)?.permissions.mode) || this.mode,
      afk: (this.activeId && this.agents.get(this.activeId)?.permissions.afk) || false,
      afkBlocked: this.afkBlocked(),
      afkPhrase: AFK_PHRASE,
      sandbox: sandboxSupport(),
      running: this.agent?.running ?? this.lobby?.running ?? false,
      runningSessions: [...[...this.agents.entries()].filter(([, r]) => r.agent.running).map(([id]) => id), ...[...this.lobbies.entries()].filter(([, l]) => l.running).map(([id]) => id)],
      awaitingSessions: [...new Set([...this.pending.values(), ...this.questions.values()].map((p) => p.sessionId))],
      questions: [...this.questions.values()].map(({ sessionId, request }) => ({ sessionId, request })),
      extensions: this.extensionsInfo(),
      skills: this.ext.skills.map((s) => ({ name: s.name, description: s.description, source: s.source, dir: s.dir, plugin: s.plugin, tokens: skillTokens(s.name, s.description, fileSize(s.file)) })),
      skillCatalog: this.skillCatalogInfo(),
      plugins: this.pluginInfo(),
      memory: this.memoryInfo(),
      schedules: this.scheduler.status(),
      automations: {
        runs: this.automations.runs.list().slice(0, 100),
        unread: this.automations.runs.unread(),
        passwords: Object.fromEntries(this.settings.mail.accounts.map((a) => [a.id, this.secrets.has(mailSecretId(a.id))])),
        tokens: Object.fromEntries(this.settings.notes.sources.map((n) => [n.id, this.secrets.has(notesSecretId(n.id))])),
      },
      browser: findBrowser(this.settings.tools.browser.path),
      browserLogins: fs.existsSync(this.browserProfileDir),
      voice: this.voiceState(),
      mcp: {
        servers: this.mcp.status(),
        tokens: Object.fromEntries(this.settings.mcp.servers.map((s) => [s.id, this.secrets.has(mcpSecretId(s.id))])),
        toolTokens: this.mcpToolTokens(),
      },
      botAvatars: this.botAvatars(),
      bots: this.botRows(),
      lobbies: this.lobbyRows(),
      imessage: this.imessage.status(),
      whatsapp: this.whatsapp.status(),
      whatsappChats: this.whatsappChats(),
      paths: this.paths,
    }
  }

  pushState() {
    this.send({ type: 'state', state: this.state() })
  }

  private pushTimer: NodeJS.Timeout | null = null

  /** One state push for a burst of changes (WhatsApp install progress, connection updates). */
  private pushStateSoon() {
    if (this.pushTimer) return
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null
      this.pushState()
    }, 100)
  }
}

/** Which gateway a chat's `meta.gateway` tag belongs to. */
function gatewayKind(tag: string): 'imessage' | 'whatsapp' {
  return tag.startsWith('whatsapp:') ? 'whatsapp' : 'imessage'
}

/** Bytes in a file, or 0 if it can't be read. */
function fileSize(file: string): number {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}
