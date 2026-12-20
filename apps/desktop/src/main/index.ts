import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, net, Notification, powerSaveBlocker, protocol, screen, session, shell, systemPreferences, type WebContents } from 'electron'
import { LocalApi, LocalApiError, Telemetry, defaultScrubContext, scrubLocalApiEnv, telemetryUrl } from '@harness/core'
import { IPC_EVENT, type RendererError, type TrackEvent, type UiEvent } from '../shared/ipc'
import { encodeAppError } from '../shared/app-error'
import { EDITION } from '../shared/edition'
import { AppController, type BackgroundNotice } from './controller'
import { AppError, buildAppMenu, setMainLanguage, tm } from './i18n'
import { errText, log } from './logger'
import { sampleResources } from './resources'
import { loadShellPath } from './shell-path'
import { initUpdater, checkForUpdates, installUpdate } from './updater'

let win: BrowserWindow | null = null

// Media files (pictures, audio, video the agent or the Media tab made) are shown from this scheme,
// so a video can stream instead of crossing IPC. Main decides which files it serves.
protocol.registerSchemesAsPrivileged([{ scheme: 'xari-media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }])

function serveMedia() {
  protocol.handle('xari-media', (req) => {
    let file = ''
    try {
      const u = new URL(req.url)
      file = decodeURIComponent(u.pathname.replace(/^\//, ''))
    } catch {
      /* bad url */
    }
    if (!file || !controller?.mediaFileAllowed(path.normalize(file))) return new Response('Not found', { status: 404 })
    // net.fetch on file: handles Range requests, which the video player needs to seek.
    return net.fetch(pathToFileURL(path.normalize(file)).toString(), { headers: req.headers })
  })
}
let controller: AppController
/** Share info. Made once the data folder is known; sends only while the user allows it and after first-run setup. */
let telemetry: Telemetry | null = null
/** The opt-in local settings API (Unix socket / named pipe); null unless started with --local-api or HARNESS_LOCAL_API=1. */
let localApi: LocalApi | null = null

/** Page ids and step names from the renderer: short slugs only. */
const SLUG = /^[a-z0-9_.-]{1,40}$/

function track(e: TrackEvent) {
  if (!telemetry || !e || typeof e !== 'object') return
  if (e.type === 'settings_page' && SLUG.test(e.page)) telemetry.count('feature.settings_page', { page: e.page })
  else if (e.type === 'onboarding' && (e.outcome === 'finished' || e.outcome === 'skipped') && SLUG.test(e.step)) {
    telemetry.event(`onboarding.${e.outcome}`, { step: e.step })
    // A first run's snapshot waits for setup, so it carries the profile and layout just chosen.
    sendSnapshot()
  }
}

let snapshotSent = false
/** Share info's `app.snapshot`, once per app start: system buckets and the shape of the settings. */
function sendSnapshot() {
  if (snapshotSent || !telemetry || !controller) return
  snapshotSent = true
  try {
    let display: { width: number; height: number } | undefined
    try {
      display = screen.getPrimaryDisplay().size
    } catch {
      /* no display yet */
    }
    const system = {
      osVersion: process.getSystemVersion?.() ?? os.release(),
      locale: app.getSystemLocale?.() || app.getLocale(),
      ramBytes: os.totalmem(),
      cpus: os.availableParallelism?.() ?? os.cpus().length,
      screen: display,
    }
    telemetry.event('app.snapshot', controller.telemetrySnapshot(system, app.isPackaged))
  } catch {
    /* never let share info break startup */
  }
}

function reportRendererError(e: RendererError) {
  if (!e || typeof e !== 'object') return
  const frame = String(e.stack ?? '').split('\n').find((l) => /^\s+at /.test(l))?.trim()
  log.error('renderer', `${e.kind === 'crash' ? 'Crash' : e.kind === 'rejection' ? 'Unhandled rejection' : 'Error'}: ${String(e.message ?? '').slice(0, 1000)}`, frame ? { at: frame.slice(0, 300) } : undefined)
  if (!telemetry) return
  const kind = e.kind === 'crash' ? 'crash.renderer' : e.kind === 'rejection' ? 'error.renderer_rejection' : 'error.renderer'
  const err = new Error(String(e.message ?? '').replace(/^\w*Error: /, '').slice(0, 2000))
  // The page's stack starts with the message line, which `error` skips.
  err.stack = String(e.stack ?? '').slice(0, 5000)
  telemetry.error(kind, err)
}

function send(e: UiEvent) {
  // State pushes come at every turn start and end, which is when "keep awake while working" changes.
  if (e.type === 'state') keepAwake(e.state.runningSessions.length > 0)
  if (win && !win.isDestroyed()) win.webContents.send(IPC_EVENT, e)
}

let blocker: number | null = null
/** Holds off system sleep per `app.keepAwake`: never, while a chat works, or while the app is open. */
function keepAwake(working: boolean) {
  const mode = controller?.getSettings().app.keepAwake ?? 'off'
  const want = mode === 'always' || (mode === 'working' && working)
  if (want && blocker == null) blocker = powerSaveBlocker.start('prevent-app-suspension')
  else if (!want && blocker != null) {
    powerSaveBlocker.stop(blocker)
    blocker = null
  }
}

/** Launch at login exists on macOS and Windows; Linux desktops use autostart files instead. */
const loginItems = process.platform === 'darwin' || process.platform === 'win32'

/** Applies the settings that live outside the controller: login item and sleep blocking. */
function applyDesktopSettings() {
  const s = controller.getSettings().app
  if (loginItems && app.isPackaged && app.getLoginItemSettings().openAtLogin !== s.launchAtLogin) app.setLoginItemSettings({ openAtLogin: s.launchAtLogin })
  keepAwake(controller.state().runningSessions.length > 0)
}

/** Settings handlers return a new state; the desktop-level ones are applied after each. */
async function settingsChanged<T>(p: Promise<T> | T): Promise<T> {
  const r = await p
  applyDesktopSettings()
  // Turning share info off forgets whatever was waiting to be sent.
  if (!controller.getSettings().privacy.shareUsage) telemetry?.drop()
  return r
}

/** Starts the local settings API. The controller validates, saves, updates agents and tells the window; the app state it returns stays inside. */
async function startLocalApi() {
  const api = new LocalApi({
    dataDir: app.getPath('userData'),
    log: (level, message) => log[level]('local-api', message),
    handlers: {
      getLiveSettings: () => controller.getLiveSettings(),
      updateLiveSettings: async (patch) => {
        try {
          await controller.updateLiveSettings(patch)
        } catch (e) {
          if (e instanceof AppError) throw new LocalApiError(400, 'invalid_settings', e.message)
          throw e
        }
      },
    },
  })
  try {
    await api.start()
    localApi = api
  } catch (e) {
    log.error('local-api', `Could not start: ${errText(e)}`)
  }
}

/** Menus, dialogs and notifications follow `appearance.language`: at startup and on every change. */
function languageChanged(setting: string) {
  setMainLanguage(setting)
  buildAppMenu()
}

/** Tell the user about a chat they aren't looking at; clicking opens it. */
function notify(n: BackgroundNotice) {
  const s = controller?.getSettings().app
  if (!s?.notifications || !s.notify[n.kind] || !Notification.isSupported()) return
  const note = new Notification({ title: n.title, body: n.body, silent: false })
  note.on('click', () => {
    if (!win || win.isDestroyed()) createWindow()
    win?.show()
    win?.focus()
    // The chat may have been deleted meanwhile.
    controller.openSession(n.sessionId).then((state) => send({ type: 'state', state }), () => {})
  })
  note.show()
}

/** The theme the window opens in ('system' resolved), passed to the page so its loading screen matches. */
function windowTheme(): 'dark' | 'light' | 'oled' | 'sepia' | 'contrast' {
  const theme = controller?.getSettings().appearance.theme ?? 'system'
  return theme === 'system' ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light') : theme
}

/** Shown before the renderer paints: each theme's --bg in sRGB, so the window doesn't flash. */
function windowBackground(): string {
  return { oled: '#000000', contrast: '#000000', sepia: '#f7efe0', dark: '#140d10', light: '#fffdfe' }[windowTheme()]
}

/** True when `url` is the app's own page (the dev server, or the bundled index.html). */
function isAppUrl(url: string | undefined): boolean {
  if (!url) return false
  try {
    const u = new URL(url)
    if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) return u.origin === new URL(process.env.ELECTRON_RENDERER_URL).origin
    // A file: URL's origin is "null", so compare paths.
    return u.protocol === 'file:' && path.normalize(fileURLToPath(u)) === path.join(__dirname, '../renderer/index.html')
  } catch {
    return false
  }
}

const isAppPage = (wc: WebContents | null, url?: string) => !!wc && wc === win?.webContents && isAppUrl(url || wc.getURL())

/**
 * Only the app's own page gets permissions. The microphone (for voice input) is the one media
 * device it may use: requests that include the camera or screen are refused.
 */
function setPermissionHandlers() {
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (!isAppPage(wc, details.requestingUrl)) return callback(false)
    if (permission === 'media') {
      const types = (details as { mediaTypes?: string[] }).mediaTypes ?? []
      return callback(types.length > 0 && types.every((t) => t === 'audio'))
    }
    callback(true)
  })
  session.defaultSession.setPermissionCheckHandler((wc, permission, _origin, details) => {
    if (!isAppPage(wc, details.requestingUrl)) return false
    if (permission === 'media') return (details as { mediaType?: string }).mediaType !== 'video'
    return true
  })
}

/** On macOS the system asks once for microphone access; elsewhere the OS doesn't gate it here. */
async function microphoneAccess(): Promise<boolean> {
  if (process.platform !== 'darwin') return true
  const status = systemPreferences.getMediaAccessStatus('microphone')
  if (status === 'granted') return true
  if (status === 'denied' || status === 'restricted') {
    throw new AppError('main.error.micOff')
  }
  return systemPreferences.askForMediaAccess('microphone')
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 820,
    minHeight: 560,
    show: false,
    title: EDITION.name,
    backgroundColor: windowBackground(),
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  })
  win.once('ready-to-show', () => win?.show())

  // Links open in the real browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win?.webContents.getURL()) {
      e.preventDefault()
      if (/^https?:\/\//.test(url)) shell.openExternal(url)
    }
  })

  win.webContents.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return
    log.error('app', `The window's process ended: ${details.reason}`, { exitCode: details.exitCode })
    telemetry?.event('crash.renderer_gone', { reason: details.reason, exitCode: details.exitCode })
  })

  // The theme rides along in the URL so the page paints its loading screen in it before settings arrive.
  const theme = windowTheme()
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) win.loadURL(`${process.env.ELECTRON_RENDERER_URL}?theme=${theme}`)
  else win.loadFile(path.join(__dirname, '../renderer/index.html'), { query: { theme } })
}

/**
 * The WhatsApp bridge's source: an extra resource next to app.asar when packaged (electron-builder
 * `extraResources`), the repo folder in development. Only our MIT source ships; its npm
 * dependencies are installed into the data folder when the user turns WhatsApp on.
 */
function whatsappBridgeSource(): string {
  return app.isPackaged ? path.join(process.resourcesPath, 'whatsapp-bridge') : path.join(app.getAppPath(), 'resources', 'whatsapp-bridge')
}

function handle(channel: string, fn: (...args: any[]) => unknown) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return await fn(...args)
    } catch (e) {
      // Only the message crosses IPC, so an app error carries its key inside it.
      if (e instanceof AppError) throw new Error(encodeAppError(e.key, e.message))
      throw e
    }
  })
}

function registerIpc() {
  const c = controller
  handle('getState', () => c.state())
  handle('settings.set', (s) => settingsChanged(c.setSettings(s)))
  handle('settings.reset', () => settingsChanged(c.resetSettings()))
  handle('settings.export', async () => {
    const r = await dialog.showSaveDialog(win!, { defaultPath: 'xari-bulbul-settings.json', filters: [{ name: 'JSON', extensions: ['json'] }] })
    if (r.canceled || !r.filePath) return false
    fs.writeFileSync(r.filePath, JSON.stringify(c.exportSettings(), null, 2))
    return true
  })
  handle('settings.import', async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] })
    if (r.canceled || !r.filePaths[0]) return null
    let raw: unknown
    try {
      raw = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'))
    } catch (e) {
      throw new Error(tm('main.error.invalidJson', { detail: (e as Error).message }))
    }
    return settingsChanged(c.importSettings(raw))
  })
  handle('keys.set', (id, key) => c.setKey(id, key))
  handle('accounts.add', (providerId, label, key) => c.addAccount(providerId, label, key))
  handle('accounts.setKey', (providerId, accountId, key) => c.setAccountKey(providerId, accountId, key))
  handle('accounts.remove', (providerId, accountId) => c.removeAccount(providerId, accountId))
  handle('providers.test', (id) => c.testProvider(id))
  handle('providers.synapseAccount', () => c.synapseAccount())
  handle('providers.probe', (input) => c.probeEndpoint(input))
  handle('chatgpt.signIn', (consent) => c.signInChatGpt((url) => shell.openExternal(url), !!consent))
  handle('chatgpt.cancel', () => c.cancelChatGptSignIn())
  handle('chatgpt.signOut', () => c.signOutChatGpt())
  handle('chatgpt.dismissWelcome', () => c.dismissChatGptWelcome())
  handle('browser.clearLogins', () => c.clearBrowserLogins())
  handle('models.list', (id, refresh) => c.listModels(id, refresh))
  handle('workspace.pick', async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory', 'createDirectory'], title: tm('main.dialog.openProject') })
    if (r.canceled || !r.filePaths[0]) return c.state()
    return c.setWorkspace(r.filePaths[0])
  })
  handle('workspace.set', (p) => c.setWorkspace(p))
  handle('workspace.close', (p) => c.closeWorkspace(p))
  handle('workspace.reorder', (p) => c.reorderWorkspaces(p))
  handle('sessions.open', (id) => c.openSession(id))
  handle('sessions.create', (cwd, botId) => c.createSession(cwd ?? undefined, botId ?? undefined))
  handle('sessions.remove', (id) => c.removeSession(id))
  handle('sessions.removeAll', () => c.removeAllSessions())
  // Fire and forget: progress arrives as events; the promise resolves when the turn ends.
  handle('agent.send', (text, attachments) => c.sendMessage(text, attachments))
  handle('files.pick', async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ['openFile', 'multiSelections'], title: tm('main.dialog.attachFiles'), defaultPath: c.state().workspace ?? undefined })
    if (r.canceled) return []
    return r.filePaths.map((p) => ({ name: path.basename(p), path: p, size: fs.statSync(p).size }))
  })
  handle('agent.stop', () => c.stop())
  handle('agent.setModel', (ref) => c.setModel(ref))
  handle('agent.setMode', (mode) => c.setMode(mode))
  handle('agent.setAfk', (on, phrase) => c.setAfk(on === true, typeof phrase === 'string' ? phrase : undefined))
  handle('agent.setMoa', (on) => c.setMoa(on))
  handle('agent.compact', () => c.compact())
  handle('agent.respond', (sessionId, id, answer) => c.respond(sessionId, id, answer))
  handle('agent.answer', (sessionId, id, text) => c.answer(sessionId, id, text))
  handle('agent.retry', () => c.retry())
  handle('agent.revert', (at, file) => c.revert(at, file))
  handle('agent.undo', (at?: number) => c.undo(at))
  handle('agent.editMessage', (index, text, revert) => c.editMessage(index, text, revert))
  handle('fs.tree', (dir: string) => c.listDir(dir))
  handle('fs.read', (file: string) => c.readFile(file))
  handle('session.diff', (id: string) => c.sessionDiff(id))
  handle('term.open', (cwd: string, cols: number, rows: number) => c.termOpen(cwd, cols, rows))
  ipcMain.on('term.write', (e, id: string, data: string) => isAppPage(e.sender) && c.termWrite(id, data))
  ipcMain.on('term.resize', (e, id: string, cols: number, rows: number) => isAppPage(e.sender) && c.termResize(id, cols, rows))
  ipcMain.on('term.kill', (e, id: string) => isAppPage(e.sender) && c.termKill(id))
  handle('usage.exportCsv', async () => {
    const r = await dialog.showSaveDialog(win!, { defaultPath: 'harness-usage.csv', filters: [{ name: 'CSV', extensions: ['csv'] }] })
    if (r.canceled || !r.filePath) return false
    fs.writeFileSync(r.filePath, c.usageCsv())
    return true
  })
  handle('usage.clear', () => c.clearUsage())
  handle('usage.stats', () => c.usageStats())
  handle('mcp.restart', (id) => c.restartMcp(id))
  handle('mcp.setToken', (id, token) => c.setMcpToken(id, token))
  handle('plugins.list', () => c.listPlugins())
  handle('plugins.install', (id: string, scope: 'user' | 'project') => c.installPlugin(id, scope))
  handle('plugins.remove', (id: string) => c.removePlugin(id))
  handle('plugins.setEnabled', (id: string, on: boolean) => c.setPluginEnabled(id, on))
  handle('memory.remove', (scope, fact) => c.removeMemory(scope, fact))
  handle('memory.clear', (scope) => c.clearMemory(scope))
  handle('memory.undo', (sessionId, added, removed) => c.undoMemory(sessionId, added, removed))
  handle('extensions.reload', () => c.reloadExtensions())
  handle('extensions.openDir', async (which) => {
    const dir = c.extensionDir(which)
    if (dir) await shell.openPath(dir)
  })
  handle('skills.remove', (dir: string) => c.removeSkill(dir))
  handle('skills.install', (id: string) => c.installCatalogSkill(id))
  handle('skills.search', (query: string) => c.searchSkills(query))
  handle('skills.browse', (repo: string) => c.browseSkills(repo))
  handle('skills.installFound', (key: string) => c.installFoundSkill(key))
  handle('schedules.runNow', (id: string) => c.runScheduleNow(id))
  handle('automations.markRead', (id: string) => c.automationsMarkRead(id))
  handle('automations.removeRun', (id: string) => c.automationsRemoveRun(id))
  handle('automations.send', (runId: string, draftId: string) => c.draftSend(runId, draftId))
  handle('automations.sendAll', (runId: string) => c.draftSendAll(runId))
  handle('automations.edit', (runId: string, draftId: string, patch: { to?: string; cc?: string; subject?: string; body?: string; disclose?: boolean }) => c.draftEdit(runId, draftId, patch))
  handle('automations.skip', (runId: string, draftId: string) => c.draftSkip(runId, draftId))
  handle('mail.setPassword', (id: string, password: string | null) => c.mailSetPassword(id, password))
  handle('mail.test', (id: string) => c.mailTest(id))
  handle('notes.setToken', (id: string, token: string | null) => c.notesSetToken(id, token))
  handle('notes.test', (id: string) => c.notesTest(id))
  handle('notes.pickVault', async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory'], title: tm('main.dialog.vaultFolder') })
    return r.canceled ? null : (r.filePaths[0] ?? null)
  })
  handle('schedules.pickFolder', async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory', 'createDirectory'], title: tm('main.dialog.scheduleFolder'), defaultPath: c.state().workspace ?? undefined })
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0]
  })
  handle('imessage.test', () => c.imessageTest())
  handle('imessage.check', () => c.imessageCheck())
  handle('imessage.openPrivacy', (pane: 'disk' | 'automation') => {
    if (process.platform !== 'darwin') return
    return shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${pane === 'automation' ? 'Privacy_Automation' : 'Privacy_AllFiles'}`)
  })
  handle('imessage.pickFolder', async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory', 'createDirectory'], title: tm('main.dialog.imessageFolder'), defaultPath: c.state().workspace ?? undefined })
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0]
  })
  handle('whatsapp.retry', () => c.whatsappRetry())
  handle('whatsapp.pair', (phone: string) => c.whatsappPair(String(phone ?? '')))
  handle('whatsapp.unlink', () => c.whatsappUnlink())
  handle('whatsapp.test', () => c.whatsappTest())
  handle('whatsapp.newChat', () => c.whatsappNewChat())
  handle('whatsapp.pickFolder', async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory', 'createDirectory'], title: tm('main.dialog.whatsappFolder'), defaultPath: c.state().workspace ?? undefined })
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0]
  })
  handle('bots.pickAvatar', async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ['openFile'], title: tm('main.dialog.botPicture'), filters: [{ name: tm('main.filter.images'), extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }] })
    return r.canceled || !r.filePaths[0] ? null : c.importBotAvatar(r.filePaths[0])
  })
  handle('bots.pickFolder', async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory', 'createDirectory'], title: tm('main.dialog.botFolder'), defaultPath: c.state().workspace ?? undefined })
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0]
  })
  handle('bots.open', (botId: string) => c.openBot(botId))
  handle('bots.newThread', (botId: string) => c.newBotThread(botId))
  handle('bots.imageProvider', () => c.botImageProvider())
  handle('bots.generateAvatar', (input) => c.generateBotAvatar(input))
  handle('bots.saveAvatar', (png) => c.saveBotAvatar(png))
  handle('lobbies.open', (lobbyId: string) => c.openLobby(String(lobbyId ?? '')))
  handle('lobbies.keepTalking', () => c.keepTalking())
  handle('voice.prepare', () => microphoneAccess())
  handle('voice.transcribe', (audio: Uint8Array, mediaType: string) => c.transcribe(audio, mediaType))
  handle('voice.download', () => c.downloadWhisper())
  handle('voice.cancelDownload', () => c.cancelWhisperDownload())
  handle('voice.remove', (what: string) => c.removeWhisper(what))
  handle('tts.synthesize', (text: string, botId?: string | null, preview?: { openai?: string | null; rate?: number | null; style?: string }) => c.synthesizeSpeech(text, botId, preview))
  handle('local.status', () => c.local.status())
  handle('local.installRuntime', () => c.local.installRuntime())
  handle('local.removeRuntime', () => c.local.removeRuntime())
  handle('local.download', (id: string) => c.local.downloadModel(id))
  handle('local.downloadHf', (result) => c.local.downloadHf(result))
  handle('local.cancelDownload', () => c.local.cancel())
  handle('local.remove', (id: string) => c.local.remove(id))
  handle('local.search', (query: string) => c.local.search(query))
  handle('local.addFile', async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ['openFile'], title: tm('main.dialog.addModelFile'), filters: [{ name: tm('main.filter.gguf'), extensions: ['gguf'] }] })
    return r.canceled || !r.filePaths[0] ? null : c.local.addFile(r.filePaths[0])
  })
  handle('local.use', (id: string) => c.useLocalModel(id))
  handle('local.stop', () => c.local.stop())
  handle('local.setContext', (id: string, ctx: number | null) => c.setLocalContext(String(id), ctx))
  handle('local.setUnload', (minutes: number | null) => c.setLocalUnload(minutes))
  handle('app.track', (e: TrackEvent) => track(e))
  handle('app.reportError', (e: RendererError) => reportRendererError(e))
  handle('app.openExternal', (url: string) => {
    if (/^https?:\/\//.test(url)) return shell.openExternal(url)
  })
  handle('app.openPath', async (p: string) => {
    await shell.openPath(p)
  })
  handle('app.showItem', (p: string) => {
    if (typeof p === 'string' && path.isAbsolute(p)) shell.showItemInFolder(p)
  })
  handle('media.options', () => c.media.options())
  handle('media.list', () => c.media.list())
  handle('media.create', (req) => c.media.create(req))
  handle('media.cancel', (runId: string) => c.media.cancel(String(runId)))
  handle('media.remove', (id: string) => c.media.remove(String(id)))
  handle('media.pickImages', async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ['openFile', 'multiSelections'], title: tm('main.dialog.mediaImages'), defaultPath: c.state().workspace ?? undefined, filters: [{ name: tm('main.filter.images'), extensions: ['png', 'jpg', 'jpeg', 'webp'] }] })
    return r.canceled ? [] : c.media.allowPicked(r.filePaths.slice(0, 4))
  })
  handle('media.saveToProject', (id: string) => c.mediaSaveToProject(id))
  handle('app.checkForUpdates', () => checkForUpdates())
  handle('app.installUpdate', () => installUpdate())
  handle('logs.read', () => log.read())
  handle('logs.openFolder', async () => {
    if (log.folder) await shell.openPath(log.folder)
  })
  handle('logs.export', async () => {
    const day = new Date().toISOString().slice(0, 10)
    const r = await dialog.showSaveDialog(win!, { defaultPath: `xari-bulbul-log-${day}.txt`, filters: [{ name: tm('main.filter.text'), extensions: ['txt', 'log'] }] })
    if (r.canceled || !r.filePath) return false
    fs.writeFileSync(r.filePath, log.exportText())
    return true
  })
  handle('monitor.sample', () => sampleResources(c.knownProcesses()))
}

// The name is display only. userData is set explicitly to <appData>/<dataDirName> (what the old name
// gave: Electron's default is appData + app name), so renaming the app never moves anyone's data.
app.setName(EDITION.name)
app.setPath('userData', path.join(app.getPath('appData'), EDITION.dataDirName))
// Windows attributes notifications and taskbar grouping to this id (the installer's appId).
if (process.platform === 'win32') app.setAppUserModelId('dev.xaribulbul.app')
// Separate profile for development/testing: HARNESS_DATA_DIR=/tmp/harness pnpm dev. Set before the
// single-instance lock, which is per profile, so a test copy can run next to the installed app.
if (process.env.HARNESS_DATA_DIR) app.setPath('userData', path.resolve(process.env.HARNESS_DATA_DIR))
// Opt-in local API. The request is read once and the variable removed, so no child process (shell
// tool, MCP server, terminal) sees it; the token itself never goes into the environment.
const localApiRequested = process.argv.includes('--local-api') || process.env.HARNESS_LOCAL_API === '1'
scrubLocalApiEnv()
// One copy at a time: a second launch focuses the open window instead.
const gotInstanceLock = app.requestSingleInstanceLock()
if (!gotInstanceLock) app.quit()
app.on('second-instance', () => {
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
})

// Uncaught errors in main, for share info. The monitor leaves Electron's own handling as it is.
process.on('uncaughtExceptionMonitor', (err) => {
  log.error('app', `Uncaught exception: ${errText(err)}`, { at: err?.stack?.split('\n')[1]?.trim().slice(0, 300) })
  telemetry?.error('crash.main', err)
})
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason)
  log.error('app', `Unhandled rejection: ${errText(reason)}`, reason instanceof Error ? { at: reason.stack?.split('\n')[1]?.trim().slice(0, 300) } : undefined)
  telemetry?.error('error.main_rejection', reason)
})

// Cap the GPU process's tile and image caches; Chromium sizes them for desktops with lots of
// graphics memory, and on an 8 GB Mac they grew to a few hundred MB over a long session.
app.commandLine.appendSwitch('force-gpu-mem-available-mb', '192')
app.commandLine.appendSwitch('force-gpu-mem-discardable-limit-mb', '32')

app.whenReady().then(async () => {
  log.init(app.getPath('userData'))
  log.info('app', `Started ${EDITION.name} ${app.getVersion()}`, { edition: EDITION.id, platform: process.platform, arch: process.arch, os: process.getSystemVersion?.() ?? os.release(), electron: process.versions.electron, packaged: app.isPackaged })
  loadShellPath()
  // Windows/Linux: Electron's default menu binds Ctrl+R, Ctrl+W, Ctrl+Shift+I and others, which the
  // terminal and composer need, so packaged builds drop it; text fields keep their editing keys
  // without a menu. macOS gets the same menu as Electron's default (Cmd+Q, Cmd+H and the Edit menu
  // live there), translated; it's built once the settings are loaded, below.
  if (process.platform !== 'darwin' && app.isPackaged) Menu.setApplicationMenu(null)
  const url = telemetryUrl()
  telemetry = new Telemetry({
    dataDir: app.getPath('userData'),
    appVersion: app.getVersion(),
    url,
    enabled: () => !!controller?.getSettings().privacy.shareUsage,
    // Nothing leaves before first-run setup has shown the switch.
    ready: () => !!controller?.getSettings().app.onboarded,
    scrub: defaultScrubContext(app.getAppPath()),
  })
  controller = new AppController(app.getPath('userData'), app.getVersion(), send, notify, { telemetry, shareInfoOff: !url, whatsappBridge: whatsappBridgeSource(), onLanguage: languageChanged, onSettingsChanged: () => applyDesktopSettings() })
  languageChanged(controller.getSettings().appearance.language)
  telemetry.event('app.start', { packaged: app.isPackaged })
  telemetry.start()
  registerIpc()
  serveMedia()
  setPermissionHandlers()
  await controller.restoreWorkspace()
  controller.startMcp()
  controller.startSchedules()
  controller.startGateways()
  // Only the instance holding the profile's lock may own the socket: starting clears a stale one.
  if (localApiRequested && gotInstanceLock) await startLocalApi()
  createWindow()
  if (controller.getSettings().app.onboarded) sendSnapshot()
  initUpdater(send, controller.getSettings().app.autoUpdate)
  applyDesktopSettings()
  // Session retention: once at launch, then daily while the app stays open.
  controller.pruneSessions()
  setInterval(() => controller.pruneSessions(), 6 * 60 * 60 * 1000).unref()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Stop MCP server processes before quitting so none are left running.
let disposed = false
app.on('before-quit', (e) => {
  if (disposed || !controller) return
  e.preventDefault()
  disposed = true
  log.info('app', 'Quitting')
  try {
    telemetry?.event('app.session', controller.telemetrySession())
  } catch {
    /* quitting goes on */
  }
  const done = () => app.quit()
  Promise.race([Promise.all([controller.dispose(), telemetry?.flush(), localApi?.stop()]), new Promise((r) => setTimeout(r, 2000))]).then(done, done)
})

// Helper processes (GPU, network, utilities) that crash or are killed.
app.on('child-process-gone', (_e, d) => {
  if (d.reason !== 'clean-exit') log.error('app', `${d.name ?? d.type} process ended: ${d.reason}`, { type: d.type, exitCode: d.exitCode })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
