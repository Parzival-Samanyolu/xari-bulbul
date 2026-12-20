import { useCallback, useEffect, useReducer, useRef, useState, type ReactNode } from 'react'
import { ChatGptWelcome } from './components/ChatGpt'
import type { AgentEvent, AppState, MemoryFact, PermissionAnswer, PermissionRequest, UpdateStatus } from '../../shared/ipc'
import { api } from './lib/api'
import { Chat } from './components/Chat'
import { Composer } from './components/Composer'
import { ModelPicker } from './components/ModelPicker'
import { Resizer, RightPanel } from './components/Panels'
import { SettingsOverlay } from './components/settings/SettingsOverlay'
import { pageEntry, resolvePage } from './components/settings/tree'
import { isMac, matchesShortcut } from './lib/shortcuts'
import { useSpeech } from './lib/speech'
import { Sidebar } from './components/Sidebar'
import { StatusBar } from './components/StatusBar'
import { TerminalPanel } from './components/Terminal'
import { Onboarding } from './components/Onboarding'
import { Welcome } from './components/Welcome'
import { BotDialog } from './components/BotDialog'
import { LobbyDialog } from './components/LobbyDialog'
import { Loading } from './components/Loading'
import { UndoDialog } from './components/UndoDialog'
import { I18nProvider, useT } from './lib/i18n'
import { makeT, type Vars } from '@harness/core/i18n'
import { CATALOGS, type MessageKey } from '../../shared/i18n/catalog'
import { errorInfo, errorText } from './lib/errors'
import { MediaStudio } from './components/MediaStudio'
import type { MediaKind } from '@harness/core/media'

/** A message built outside React, translated where it is shown. */
export interface Msg {
  key: MessageKey
  vars?: Vars
}

/** English text of a message, for code that reads notice text (fixFor) and views not yet translated. */
const english = makeT<MessageKey>('en', CATALOGS)

/** Renders with the current `t`; App itself sits above the I18nProvider. */
function WithT({ children }: { children: (t: ReturnType<typeof useT>['t']) => ReactNode }) {
  return <>{children(useT().t)}</>
}

export interface ToolLive {
  name: string
  subject: string
  input: unknown
  progress: string
  done: boolean
  isError?: boolean
  denied?: boolean
  durationMs?: number
}

export interface Notice {
  id: number
  level: 'info' | 'warn' | 'error'
  /** English (or untranslated, from main) text; `msg` replaces it on screen when set. */
  text: string
  msg?: Msg
  /** A settings tab that fixes the problem, shown as a button. */
  fix?: 'providers' | 'usage' | 'agent' | 'chatgptUsage'
  /** The turn failed; offer to run the request again. */
  retry?: boolean
  /** The turn hit the step limit; offer to let the agent keep going. */
  resume?: boolean
  /** What the memory review changed after a turn; offer to undo it. */
  memory?: { sessionId: string; added: MemoryFact[]; removed: MemoryFact[] }
}

/** App errors from main (translated) whose fix is in Settings › Providers, by catalogue key. */
const PROVIDER_FIXES: ReadonlySet<MessageKey> = new Set<MessageKey>(['main.error.providerOff', 'main.error.needsKey', 'main.error.addKey', 'main.error.noPainter'])

/**
 * Point notices at the settings tab that resolves them. Errors main throws are translated, so they
 * are matched by `code` (their catalogue key); the English patterns cover messages from core.
 */
function fixFor(text: string, code?: MessageKey): Notice['fix'] {
  if (code) return PROVIDER_FIXES.has(code) ? 'providers' : undefined
  // The plan's limit is managed on chatgpt.com, not in this app.
  if (/ChatGPT usage limit reached/i.test(text)) return 'chatgptUsage'
  if (/api key|providers ›|unauthori[sz]ed|\b401\b|turned off/i.test(text)) return 'providers'
  if (/budget/i.test(text)) return 'usage'
  if (/max steps/i.test(text)) return 'agent'
  return undefined
}

export interface LiveState {
  streamText: string
  streamReasoning: string
  tools: Record<string, ToolLive>
  notices: Notice[]
  context?: { tokens: number; length: number }
  /** What the chat is doing while nothing streams (Mixture of Agents asking its models). */
  status?: Msg
  lastUsage?: { prompt: number; completion: number; cost: number | null }
  /** Lobbies: the bot replying now. */
  speaker?: string | null
}

const emptyLive: LiveState = { streamText: '', streamReasoning: '', tools: {}, notices: [] }

type Action =
  | { type: 'state'; state: AppState }
  | { type: 'agent'; sessionId: string; event: AgentEvent }
  | { type: 'dismiss'; id: number }
  | { type: 'notice'; level: Notice['level']; text: string; msg?: Msg; code?: MessageKey; sessionId?: string }

interface Model {
  app: AppState | null
  /** Streaming state per chat, so background chats keep theirs while you look elsewhere. */
  lives: Record<string, LiveState>
}

let noticeId = 0

const NO_SESSION = ''
const activeId = (app: AppState | null) => app?.session?.meta.id ?? NO_SESSION

function withLive(m: Model, id: string, fn: (l: LiveState) => LiveState): Model {
  return { ...m, lives: { ...m.lives, [id]: fn(m.lives[id] ?? emptyLive) } }
}

function addNotice(l: LiveState, level: Notice['level'], text: string, retry?: boolean, msg?: Msg, code?: MessageKey): LiveState {
  const notice: Notice = { id: ++noticeId, level, text, fix: fixFor(text, code), ...(retry && { retry }), ...(msg && { msg }) }
  return { ...l, notices: [...l.notices, notice].slice(-5) }
}

function memoryMsg(added: MemoryFact[], removed: MemoryFact[]): Msg {
  const list = (facts: MemoryFact[]) => facts.map((f) => f.fact).join('; ')
  if (added.length && removed.length) return { key: 'chat.app.memorySavedRemoved', vars: { added: list(added), removed: list(removed) } }
  if (removed.length) return { key: 'chat.app.memoryRemoved', vars: { facts: list(removed) } }
  return { key: 'chat.app.memorySaved', vars: { facts: list(added) } }
}

/** A notice whose text is a catalogue message. */
const msgNotice = (l: LiveState, level: Notice['level'], msg: Msg): LiveState => addNotice(l, level, english(msg.key, msg.vars), false, msg)

function reducer(m: Model, a: Action): Model {
  if (a.type === 'state') return { ...m, app: a.state }
  if (a.type === 'dismiss') {
    const lives: Record<string, LiveState> = {}
    for (const [k, l] of Object.entries(m.lives)) lives[k] = { ...l, notices: l.notices.filter((n) => n.id !== a.id) }
    return { ...m, lives }
  }
  if (a.type === 'notice') return withLive(m, a.sessionId ?? activeId(m.app), (l) => addNotice(l, a.level, a.text, false, a.msg, a.code))
  const app = m.app
  if (!app) return m
  const e = a.event
  const id = a.sessionId
  // Only the chat on screen has its messages in `app.session`; others resync from main when opened.
  const shown = id === activeId(app)
  const live = m.lives[id] ?? emptyLive
  const setLive = (l: LiveState, next: AppState = app): Model => ({ app: next, lives: { ...m.lives, [id]: l } })
  const running = (on: boolean): AppState => ({
    ...app,
    running: shown ? on : app.running,
    runningSessions: on ? [...new Set([...app.runningSessions, id])] : app.runningSessions.filter((s) => s !== id),
  })
  switch (e.type) {
    case 'turn_start':
      return setLive({ ...live, streamText: '', streamReasoning: '', status: undefined, speaker: null, notices: live.notices.filter((n) => n.level !== 'error') }, running(true))
    case 'speaker':
      return setLive({ ...live, speaker: e.botId, streamText: '', streamReasoning: '' })
    case 'text':
      return setLive({ ...live, streamText: live.streamText + e.delta })
    case 'reasoning':
      return setLive({ ...live, streamReasoning: live.streamReasoning + e.delta })
    case 'stream_reset':
      return setLive({ ...live, streamText: '', streamReasoning: '', status: undefined })
    case 'message': {
      const clear = e.message.role === 'assistant' ? { streamText: '', streamReasoning: '', status: undefined } : {}
      if (!shown || !app.session) return setLive({ ...live, ...clear })
      const messages = app.session.messages.slice(0, e.index)
      messages[e.index] = e.message
      return setLive({ ...live, ...clear }, { ...app, session: { ...app.session, messages } })
    }
    case 'tool_start':
      return setLive({ ...live, tools: { ...live.tools, [e.callId]: { name: e.name, subject: e.subject, input: e.input, progress: '', done: false } } })
    case 'tool_progress': {
      const t = live.tools[e.callId]
      if (!t) return m
      return setLive({ ...live, tools: { ...live.tools, [e.callId]: { ...t, progress: (t.progress + e.text).slice(-20_000) } } })
    }
    case 'tool_end': {
      const t = live.tools[e.callId] ?? { name: e.name, subject: '', input: null, progress: '', done: false }
      const session = shown && app.session && e.result.display
        ? { ...app.session, displays: { ...app.session.displays, [e.callId]: e.result.display } }
        : app.session
      return setLive(
        { ...live, tools: { ...live.tools, [e.callId]: { ...t, done: true, isError: e.result.isError, denied: e.denied, durationMs: e.durationMs } } },
        { ...app, session },
      )
    }
    case 'usage':
      return setLive(
        {
          ...live,
          context: { tokens: e.contextTokens, length: e.contextLength },
          lastUsage: { prompt: e.record.promptTokens, completion: e.record.completionTokens, cost: e.record.cost },
        },
        // The summary's "this chat" figures belong to the chat that made the request.
        shown ? { ...app, usage: e.summary } : { ...app, usage: { ...e.summary, session: app.usage.session } },
      )
    case 'todos':
      return shown && app.session ? { ...m, app: { ...app, session: { ...app.session, todos: e.todos } } } : m
    case 'compacted':
      return setLive(msgNotice(live, 'info', { key: 'chat.app.compacted', vars: { count: e.removedMessages } }))
    case 'notice':
      return setLive(addNotice(live, e.level, e.text))
    case 'fallback':
      return setLive(addNotice(live, 'info', e.text))
    case 'tool_input':
      return setLive({ ...live, status: { key: 'chat.app.writingTool', vars: { name: e.name, count: e.chars } } })
    case 'mixing':
      return setLive({ ...live, status: e.phase === 'proposing' ? { key: 'chat.app.mixingAsk', vars: { count: e.models.length } } : { key: 'chat.app.mixingCombine' } })
    case 'memory': {
      const msg = memoryMsg(e.added, e.removed)
      const notice: Notice = { id: ++noticeId, level: 'info', text: english(msg.key, msg.vars), msg, memory: { sessionId: id, added: e.added, removed: e.removed } }
      return setLive({ ...live, notices: [...live.notices, notice].slice(-5) })
    }
    case 'error':
      return setLive(addNotice(live, 'error', e.message, true))
    case 'turn_end': {
      let notices = live.notices
      // The step-limit and repeat notices come right before turn_end: give them a Continue button.
      if ((e.reason === 'max_steps' || e.reason === 'repeating') && notices.length) notices = [...notices.slice(0, -1), { ...notices.at(-1)!, resume: true }]
      return setLive({ ...live, notices, streamText: '', streamReasoning: '', status: undefined, speaker: null }, running(false))
    }
  }
  return m
}

type Panels = AppState['settings']['app']['panels']

interface PendingApproval {
  sessionId: string
  request: PermissionRequest
}

export function App() {
  const [{ app, lives }, dispatch] = useReducer(reducer, { app: null, lives: {} })
  const [pending, setPending] = useState<PendingApproval[]>([])
  /** The open settings page, or null while Settings is closed. */
  const [settingsPage, setSettingsPage] = useState<string | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  /** The Media tab's studio, in place of the chat; null when the chat shows. */
  const [media, setMedia] = useState<MediaKind | null>(null)
  // Opening or starting a chat shows it.
  const sessionId = app?.session?.meta.id
  useEffect(() => setMedia(null), [sessionId])
  /** The bot dialog: `{}` for a new bot, `{ botId }` to edit one; null while closed. */
  const [botDialog, setBotDialog] = useState<{ botId?: string } | null>(null)
  const editBot = useCallback((botId?: string) => setBotDialog({ botId }), [])
  /** The lobby dialog: `{}` for a new lobby, `{ lobbyId }` to edit one; null while closed. */
  const [lobbyDialog, setLobbyDialog] = useState<{ lobbyId?: string } | null>(null)
  const editLobby = useCallback((lobbyId?: string) => setLobbyDialog({ lobbyId }), [])
  /** Startup failed before the first state arrived. */
  const [bootError, setBootError] = useState<string | null>(null)
  const [update, setUpdate] = useState<UpdateStatus>({ state: 'idle' })
  // Right (files, changes) and bottom (terminal) panels. Elite restores them open; Basic starts with them closed.
  const [panels, setPanels] = useState<Panels | null>(null)
  const [bottomUsed, setBottomUsed] = useState(false)
  const latest = useRef<AppState | null>(null)
  latest.current = app
  const layout = app?.settings.appearance.layout
  const layoutChosen = app?.settings.app.layoutChosen
  useEffect(() => {
    const s = latest.current?.settings
    if (!s) return
    const elite = s.appearance.layout === 'elite'
    setPanels((p) => {
      // First load: Basic opens nothing. Later layout changes (picker, Settings) open or close both.
      const saved = s.app.panels
      return { ...saved, rightOpen: elite && saved.rightOpen, bottomOpen: elite && saved.bottomOpen, ...(p && { right: p.right, bottom: p.bottom }) }
    })
  }, [layout, layoutChosen, app === null])
  useEffect(() => {
    if (panels?.bottomOpen) setBottomUsed(true)
  }, [panels?.bottomOpen])

  const setState = useCallback((state: AppState | null | undefined) => state && dispatch({ type: 'state', state }), [])
  const fail = useCallback((e: unknown) => {
    const { text, key } = errorInfo(e)
    dispatch({ type: 'notice', level: 'error', text, code: key })
  }, [])

  // Read aloud: the speaker button on replies, automatic reading, and stopping on input.
  useSpeech(app, (level, text, msg, code) => dispatch({ type: 'notice', level, text, msg, code }))

  const boot = useCallback(() => {
    setBootError(null)
    api.getState().then(setState, (e: unknown) => setBootError(errorText(e)))
  }, [setState])

  useEffect(() => {
    boot()
    return api.onEvent((e) => {
      if (e.type === 'state') setState(e.state)
      else if (e.type === 'agent') dispatch({ type: 'agent', sessionId: e.sessionId, event: e.event })
      else if (e.type === 'permission') setPending((p) => [...p, { sessionId: e.sessionId, request: e.request }])
      else if (e.type === 'permission_cancelled') setPending((p) => p.filter((r) => !(r.sessionId === e.sessionId && r.request.callId === e.callId)))
      else if (e.type === 'update') setUpdate(e.status)
    })
  }, [setState, boot])

  // Appearance settings → CSS.
  const appearance = app?.settings.appearance
  useEffect(() => {
    if (!appearance) return
    const root = document.documentElement
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => (root.dataset.theme = appearance.theme === 'system' ? (media.matches ? 'dark' : 'light') : appearance.theme)
    apply()
    root.dataset.density = appearance.density
    root.dataset.platform = app?.platform
    root.style.setProperty('--font-size', `${appearance.fontSize}px`)
    root.style.setProperty('--mono', appearance.codeFontFamily)
    if (appearance.fontFamily) root.style.setProperty('--sans', appearance.fontFamily)
    else root.style.removeProperty('--sans')
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [appearance, app?.platform])

  const live = lives[activeId(app)] ?? emptyLive
  // Each chat's approvals stay with that chat; only the one on screen can be answered.
  const approval = pending.find((p) => p.sessionId === activeId(app))?.request
  const question = app?.questions.find((q) => q.sessionId === activeId(app))?.request
  const answerQuestion = (text: string) => {
    if (question) api.agent.answer(activeId(app), question.callId, text).then(setState, fail)
  }
  // Stable, so memoized chat rows don't re-render on every streamed token.
  const onRetry = useCallback(() => void api.agent.retry().catch(fail), [fail])
  const onContinue = useCallback(() => void api.agent.send('continue').catch(fail), [fail])
  const onRevert = useCallback((at: number, file?: string) => void api.agent.revert(at, file).then(setState, fail), [setState, fail])
  const onUndoMemory = useCallback((m: NonNullable<Notice['memory']>) => void api.memory.undo(m.sessionId, m.added, m.removed).then(setState, fail), [setState, fail])
  const onEdit = useCallback((index: number, text: string, revert: boolean) => void api.agent.editMessage(index, text, revert).catch(fail), [fail])
  /** The turn whose undo is being confirmed (its chat and `Checkpoint.at`), or null. */
  const [undoAsk, setUndoAsk] = useState<{ sessionId: string; at: number } | null>(null)
  /** Asks to undo a turn's changes: `at`, or the latest turn that has changes (/undo and its shortcut). */
  const onUndo = useCallback((at?: number) => {
    const cur = latest.current
    const say = (level: Notice['level'], key: MessageKey) => dispatch({ type: 'notice', level, text: english(key), msg: { key } })
    if (!cur?.session || cur.session.meta.lobbyId) return
    if (cur.running) return say('warn', 'chat.undo.wait')
    const live = cur.session.checkpoints.filter((c) => Object.keys(c.files).length)
    const cp = at === undefined ? live.sort((a, b) => b.at - a.at)[0] : live.find((c) => c.at === at)
    if (!cp) return say('info', 'chat.undo.nothing')
    setUndoAsk({ sessionId: cur.session.meta.id, at: cp.at })
  }, [])
  const confirmUndo = useCallback(
    (at: number) =>
      api.agent.undo(at).then((r) => {
        setUndoAsk(null)
        setState(r.state)
        const msg: Msg = { key: 'chat.undo.done', vars: { count: r.restored.length } }
        dispatch({ type: 'notice', level: 'info', text: english(msg.key, msg.vars), msg })
      }, (e: unknown) => (setUndoAsk(null), fail(e))),
    [setState, fail],
  )
  /** Changes the panels on screen and saves them. */
  const savePanels = useCallback(
    (patch: Partial<Panels>) => {
      setPanels((p) => (p ? { ...p, ...patch } : p))
      const cur = latest.current?.settings
      if (cur) api.settings.set({ ...cur, app: { ...cur.app, panels: { ...cur.app.panels, ...patch } } }).then(setState, fail)
    },
    [setState, fail],
  )
  const toggleBottom = useCallback(() => panels && savePanels({ bottomOpen: !panels.bottomOpen }), [panels, savePanels])
  const toggleRight = useCallback(() => panels && savePanels({ rightOpen: !panels.rightOpen }), [panels, savePanels])

  const answer = (a: PermissionAnswer) => {
    if (!approval) return
    const sessionId = activeId(app)
    setPending((p) => p.filter((r) => !(r.sessionId === sessionId && r.request.callId === approval.callId)))
    api.agent.respond(sessionId, approval.callId, a)
  }

  // Global shortcuts (rebindable ones come from Settings › Keyboard shortcuts).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!app) return
      const settings = app.settings
      const mac = isMac(app.platform)
      const is = (id: Parameters<typeof matchesShortcut>[2]) => matchesShortcut(e, settings, id, mac)
      const mod = mac ? e.metaKey : e.ctrlKey
      if (is('settings')) {
        e.preventDefault()
        setSettingsPage((p) => (p ? null : resolvePage(undefined)))
      } else if (settingsPage) {
        // Settings is open and handles its own keys.
        return
      } else if (is('terminal') && app.workspace) {
        e.preventDefault()
        toggleBottom()
      } else if (is('filesPanel') && app.workspace) {
        e.preventDefault()
        toggleRight()
      } else if (is('modelPicker')) {
        e.preventDefault()
        setPickerOpen((o) => !o)
      } else if (is('undoTurn')) {
        e.preventDefault()
        onUndo()
      } else if (is('newChat') && app.workspace) {
        e.preventDefault()
        api.sessions.create().then(setState, fail)
      } else if (mod && !e.altKey && !e.shiftKey && /^Digit[1-9]$/.test(e.code) && app.sessions[Number(e.code.slice(5)) - 1]) {
        // ⌘/Ctrl+1–9 jumps to the nth chat in the sidebar.
        e.preventDefault()
        const target = app.sessions[Number(e.code.slice(5)) - 1]
        if (target.id !== app.session?.meta.id) api.sessions.open(target.id).then(setState, fail)
      } else if (e.key === 'Escape' && approval && !pickerOpen) {
        // Esc denies this chat's pending approval.
        e.preventDefault()
        answer({ type: 'deny' })
      } else if (e.key === 'Escape' && app?.running && !pickerOpen) {
        // Stops only the chat on screen.
        api.agent.stop()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [app?.settings, app?.platform, app?.workspace, app?.running, app?.sessions, app?.session?.meta.id, approval, pickerOpen, settingsPage, setState, fail, toggleBottom, toggleRight, onUndo])

  // Share info counts which Settings tabs get opened (tab ids only).
  const settingsTab = settingsPage ? pageEntry(settingsPage).tab.id : null
  useEffect(() => {
    if (settingsTab) void api.app.track({ type: 'settings_page', page: settingsTab }).catch(() => {})
  }, [settingsTab])

  // Every screen, the loading one included, renders in the interface language.
  const language = app?.settings.appearance.language ?? 'system'
  const system = app?.systemLanguages
  if (!app) return <I18nProvider setting={language} system={system}><Loading error={bootError} onRetry={boot} /></I18nProvider>
  // First run: full-window setup until it's finished or skipped.
  if (!app.settings.app.onboarded)
    return (
      <I18nProvider setting={language} system={system}>
        <Onboarding app={app} onState={setState} onError={fail} />
        <ChatGptWelcome app={app} onState={setState} />
      </I18nProvider>
    )

  /** Opens Settings at a tab id ('providers', 'usage', …) or a section id ('model.aux'). */
  const openSettings = (tab?: string) => setSettingsPage(resolvePage(tab, app.settings))
  const anyReady = Object.values(app.ready).some(Boolean)
  // A lobby needs no folder: it only talks.
  const welcome = (!app.workspace && !app.session?.meta.lobbyId) || !anyReady
  const showRight = !!app.workspace && !!panels?.rightOpen
  const showBottom = !!app.workspace && !!panels?.bottomOpen

  return (
    <I18nProvider setting={language} system={system}>
      <div className="app">
        <Sidebar app={app} onState={setState} onError={fail} onSettings={() => openSettings()} onAutomations={() => openSettings('schedules')} settingsOpen={!!settingsPage} onChat={() => setSettingsPage(null)} onEditBot={editBot} onEditLobby={editLobby} media={media} onMedia={setMedia} />
        <main className="main">
          {media ? (
            <MediaStudio app={app} kind={media} onKind={setMedia} onClose={() => setMedia(null)} onSettings={openSettings} onError={fail} />
          ) : welcome ? (
            <Welcome app={app} onState={setState} onError={fail} onSettings={openSettings} />
          ) : (
            <>
              <Chat
                app={app}
                live={live}
                onDismiss={(id) => dispatch({ type: 'dismiss', id })}
                onSettings={openSettings}
                approval={approval ? { request: approval, onAnswer: answer } : undefined}
                question={question ? { request: question, onAnswer: answerQuestion } : undefined}
                onRetry={onRetry}
                onContinue={onContinue}
                onRevert={onRevert}
                onUndo={onUndo}
                onEdit={onEdit}
                onUndoMemory={onUndoMemory}
                onState={setState}
                onError={fail}
                onEditBot={editBot}
                onEditLobby={editLobby}
              />
              <Composer app={app} onState={setState} onError={fail} onOpenPicker={() => setPickerOpen(true)} onUndo={onUndo} />
            </>
          )}
        </main>
        {showRight && panels && (
          <WithT>{(t) => (
          <aside className="side-right" style={{ width: panels.right }} aria-label={t('chat.app.filesPanel')}>
            <Resizer axis="x" label={t('chat.app.resizeFiles')} value={panels.right} min={220} max={Math.max(220, Math.min(1200, window.innerWidth - 570))} onChange={(right) => setPanels({ ...panels, right })} onCommit={(right) => savePanels({ right })} />
            <RightPanel app={app} onState={setState} onError={fail} onUndo={onUndo} />
          </aside>
          )}</WithT>
        )}
        {/* Stays mounted once used, so terminals keep running while the panel is closed. */}
        {bottomUsed && panels && (
          <WithT>{(t) => (
          <section className="side-bottom" hidden={!showBottom} style={{ height: panels.bottom }} aria-label={t('chat.app.terminalPanel')}>
            <Resizer axis="y" label={t('chat.app.resizeTerminal')} value={panels.bottom} min={120} max={Math.max(120, Math.min(1000, window.innerHeight - 220))} onChange={(bottom) => setPanels({ ...panels, bottom })} onCommit={(bottom) => savePanels({ bottom })} />
            <TerminalPanel app={app} visible={showBottom} onError={fail} />
          </section>
          )}</WithT>
        )}
        <StatusBar
          app={app}
          live={live}
          onOpenPicker={() => setPickerOpen(true)}
          onUsage={() => openSettings('usage')}
          onResources={() => openSettings('logs.performance')}
          onPlan={() => openSettings('providers')}
          update={update}
          panels={app.workspace && panels ? { bottom: showBottom, right: showRight, onBottom: toggleBottom, onRight: toggleRight } : undefined}
        />
        {undoAsk && app.session?.meta.id === undoAsk.sessionId && (() => {
          const cp = app.session.checkpoints.find((c) => c.at === undoAsk.at && Object.keys(c.files).length)
          return cp ? <UndoDialog key={`${undoAsk.sessionId}:${undoAsk.at}`} checkpoint={cp} cwd={app.session.meta.cwd} onCancel={() => setUndoAsk(null)} onConfirm={() => confirmUndo(cp.at)} /> : null
        })()}
        {pickerOpen && <ModelPicker app={app} onClose={() => setPickerOpen(false)} onState={setState} onError={fail} />}
        <ChatGptWelcome app={app} onState={setState} />
        {settingsPage && <SettingsOverlay app={app} page={settingsPage} onPage={setSettingsPage} onState={setState} onClose={() => setSettingsPage(null)} update={update} onEditBot={editBot} />}
        {lobbyDialog && <LobbyDialog key={lobbyDialog.lobbyId ?? 'new'} app={app} lobbyId={lobbyDialog.lobbyId} onClose={() => setLobbyDialog(null)} onState={setState} onError={fail} />}
        {botDialog && <BotDialog key={botDialog.botId ?? 'new'} app={app} botId={botDialog.botId} onClose={() => setBotDialog(null)} onState={setState} />}
      </div>
    </I18nProvider>
  )
}
