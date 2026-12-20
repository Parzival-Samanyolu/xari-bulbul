import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { AppState, ChatMessage, Checkpoint, MixtureInfo, UndoneTurn, PermissionAnswer, PermissionRequest, QuestionRequest, ToolDisplay } from '../../../shared/ipc'
import { chatBot } from '@harness/core/bots'
import type { LiveState, Notice, ToolLive } from '../App'
import { api } from '../lib/api'
import { Markdown } from '../lib/Markdown'
import { Approval } from './Approval'
import { BotAvatar, turnOnBot } from './Bots'
import { BotHeader } from './BotHeader'
import { LobbyView } from './LobbyView'
import { Question } from './Question'
import { ProviderLogo } from './ProviderLogo'
import { basename, modelLabel } from '../lib/format'
import { SpeakButton } from './SpeakButton'
import { relTo } from './UndoDialog'
import { speakerFor, type SpeakAs } from '../lib/speech'
import { useFormat, useT } from '../lib/i18n'
import { CHATGPT_USAGE_URL } from './ChatGpt'
import { rich } from '../lib/rich'
import { MediaPreview } from './MediaPreview'
import './tool-motion.css'

type ToolCallT = NonNullable<Extract<ChatMessage, { role: 'assistant' }>['toolCalls']>[number]

interface Props {
  app: AppState
  live: LiveState
  onDismiss: (id: number) => void
  onSettings: (tab: string) => void
  approval?: { request: PermissionRequest; onAnswer: (a: PermissionAnswer) => void }
  question?: { request: QuestionRequest; onAnswer: (text: string) => void }
  onRetry: () => void
  /** Sends "continue" after the step limit. */
  onContinue: () => void
  onRevert: (at: number, file?: string) => void
  /** Asks to undo every change a turn made. */
  onUndo: (at: number) => void
  onEdit: (index: number, text: string, revert: boolean) => void
  onUndoMemory: (memory: NonNullable<Notice['memory']>) => void
  onState: (s: AppState) => void
  onError: (e: unknown) => void
  /** Opens the bot dialog for a bot. */
  onEditBot: (id?: string) => void
  /** Opens the lobby dialog for a lobby. */
  onEditLobby: (id?: string) => void
}

type UserMessage = Extract<ChatMessage, { role: 'user' }>
type AssistantMessageT = Extract<ChatMessage, { role: 'assistant' }>
type ToolMessage = Extract<ChatMessage, { role: 'tool' }>

const FIX_LABEL = { providers: 'chat.notice.fixProviders', usage: 'chat.notice.fixUsage', agent: 'chat.notice.fixAgent', chatgptUsage: 'settings.chatgpt.manageUsage' } as const
/** The Settings section each fix opens. */
const FIX_TARGET = { providers: 'providers.keys', usage: 'usage', agent: 'advanced.limits', chatgptUsage: null } as const

export function Chat(props: Props) {
  // A lobby is a group chat with its own view.
  if (props.app.session?.meta.lobbyId)
    return <LobbyView app={props.app} live={props.live} onDismiss={props.onDismiss} onError={props.onError} onEditLobby={props.onEditLobby} onSettings={props.onSettings} />
  return <OneChat {...props} />
}

function OneChat({ app, live, onDismiss, onSettings, approval, question, onRetry, onContinue, onRevert, onUndo, onEdit, onUndoMemory, onState, onError, onEditBot }: Props) {
  const session = app.session
  // Memoized: a new object every render would re-render every message.
  const chatVoice = useMemo(() => speakerFor(app), [app.session?.meta.botId, app.settings.bots])
  const botVoices = useMemo(() => Object.fromEntries(app.settings.bots.map((b) => [b.id, b.voice ?? null])), [app.settings.bots])
  const { t } = useT()
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  // True while the reader has scrolled away from the bottom; the chat then leaves their place alone.
  const [away, setAway] = useState(false)
  const appearance = app.settings.appearance

  const onScroll = () => {
    const el = scroller.current
    if (!el) return
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    stick.current = near
    setAway(!near)
  }
  const jumpToEnd = () => {
    const el = scroller.current
    if (!el) return
    stick.current = true
    setAway(false)
    el.scrollTop = el.scrollHeight
  }
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  })
  useEffect(() => {
    stick.current = true
    setAway(false)
  }, [session?.meta.id])

  const messages = session?.messages
  // Rebuilt only when history changes, so memoized rows skip re-rendering while text streams in.
  // Keyed by the asking message's index too: providers reuse call ids ("call_0") across turns.
  const { results, lastCalls } = useMemo(() => {
    const map = new Map<string, ToolMessage>()
    let asker = -1
    ;(messages ?? []).forEach((m, i) => {
      if (m.role === 'assistant' && m.toolCalls?.length) asker = i
      else if (m.role === 'tool') map.set(`${asker}:${m.toolCallId}`, m)
    })
    return { results: map, lastCalls: asker }
  }, [messages])
  const denied = useMemo(() => new Set(session?.denied), [session?.denied])
  const turns = useMemo(() => turnLayout(messages ?? [], session?.checkpoints ?? [], session?.undone ?? []), [messages, session?.checkpoints, session?.undone])

  if (!session) return <div className="chat" />

  const empty = session.messages.length === 0 && !app.running
  // The chat's bot: null for plain chats and while bots are off (then bot chats open as plain chats).
  const bot = chatBot(app.settings, session.meta.botId)
  const botOn = !!bot?.enabled
  // Announced to screen readers; streamed text itself is not announced token by token.
  const status = approval
    ? t('chat.status.approval', { tool: approval.request.tool, subject: approval.request.subject })
    : question
      ? t('chat.status.question', { question: question.request.question })
      : app.running
        ? t('chat.status.working')
        : ''
  // The turn in progress can't be reverted or edited until it ends.
  const lastTurn = turns.starts.at(-1) ?? -1
  const settled = (at: number) => !app.running || at !== lastTurn
  // Pending approvals and questions belong to the latest request's tool calls.
  const owned = (i: number, calls: AssistantMessageT['toolCalls']) =>
    i === lastCalls && calls?.some((c) => (approval && owns(c.id, approval.request)) || question?.request.callId === c.id)

  // In a bot chat, the bot's face and name start each of its replies (the first message after yours).
  const talking = app.running && !!live.streamText
  const speaker = () =>
    botOn && (
      <div className="bot-speaker" aria-hidden>
        <BotAvatar app={app} bot={bot} size={22} />
        <span>{bot.name}</span>
      </div>
    )
  const startsReply = (i: number) => {
    for (let j = i - 1; j >= 0; j--) {
      const p = session.messages[j]
      if (p.role === 'user' && p.synthetic === 'reminder') continue
      return p.role === 'user'
    }
    return !bot?.greeting?.trim()
  }
  const lastVisible = session.messages.findLast((m) => !(m.role === 'user' && m.synthetic === 'reminder'))

  return (
    <div className={`chat ${botOn ? 'bot-chat' : ''}`} ref={scroller} onScroll={onScroll}>
      <div className="sr-only" aria-live="polite">
        {status}
      </div>
      {bot && (
        <BotHeader app={app} bot={bot} running={app.running} talking={talking} awaiting={!!approval || !!question} onState={onState} onError={onError} onEditBot={onEditBot} />
      )}
      <div className="chat-inner">
        {bot && !botOn && (
          <div className="notice notice-warn" role="status">
            <span>{t('chat.bot.off')}</span>
            <button className="btn" onClick={() => api.settings.set(turnOnBot(app, bot.id)).then(onState, onError)}>
              {t('chat.bot.turnOn')}
            </button>
          </div>
        )}
        {empty && !botOn && <EmptyChat app={app} />}
        {empty && botOn && (
          <div className="bot-intro">
            <BotAvatar app={app} bot={bot} size={72} mood="idle" />
            <h2>{bot.name}</h2>
            {bot.tagline && <p className="bot-intro-tag">{bot.tagline}</p>}
            <p className="muted small">
              {rich(t('chat.bot.worksIn', { model: modelLabel(session.meta.model.modelId) }), { folder: <span title={session.meta.cwd}>{basename(session.meta.cwd)}</span> })}{' '}
              {bot.greeting?.trim() ? '' : t('chat.bot.sayHi', { name: bot.name })}
            </p>
          </div>
        )}
        {botOn && bot.greeting?.trim() && (
          // Shown only; the model never sees the greeting.
          <>
            {speaker()}
            <div className="assistant bot-greeting">
              <Markdown text={bot.greeting} />
            </div>
          </>
        )}
        {session.messages.map((m, i) => {
          const end = turns.endsAt.get(i)
          const bar = end && settled(end.at) && <UndoBar key={`r${end.at}`} turn={end} cwd={session.meta.cwd} running={app.running} onUndo={onUndo} />
          if (m.role === 'user')
            return [
              <UserBubble
                key={i}
                index={i}
                message={m}
                laterChanges={!app.running && !m.synthetic ? turns.changedFrom(i) : 0}
                onEdit={app.running || m.synthetic ? undefined : onEdit}
              />,
              bar,
            ]
          if (m.role === 'assistant') {
            const cpOfTurn = turns.checkpointOf(i)
            return [
              startsReply(i) && <div key={`s${i}`}>{speaker()}</div>,
              <AssistantMessage
                key={i}
                speakAs={chatVoice}
                voices={botVoices}
                message={m}
                index={i}
                tools={live.tools}
                results={results}
                displays={session.displays}
                denied={denied}
                showReasoning={appearance.showReasoning}
                expandDefault={appearance.expandToolCalls}
                // Only the row that owns the pending approval or question gets it (and re-renders for it).
                approval={owned(i, m.toolCalls) ? approval : undefined}
                question={owned(i, m.toolCalls) ? question : undefined}
                checkpoint={cpOfTurn && settled(cpOfTurn.at) ? cpOfTurn : undefined}
                onRevert={onRevert}
                speakId={app.settings.voice.tts.provider !== 'off' ? `${session.meta.id}:${i}` : undefined}
              />,
              bar,
            ]
          }
          return bar || null
        })}
        {approval && !owned(lastCalls, (session.messages[lastCalls] as AssistantMessageT | undefined)?.toolCalls) && (
          // Fallback: the tool card isn't rendered yet, so show the approval on its own.
          <div className={`tool tool-awaiting`}>
            <div className="tool-head static">
              <span className="tool-name">{approval.request.tool}</span>
              <span className="tool-subject">{approval.request.subject}</span>
              <ToolStatus state="awaiting" />
            </div>
            <Approval key={approval.request.callId} request={approval.request} onAnswer={approval.onAnswer} />
          </div>
        )}
        {app.running && !approval && !question && (
          <>
            {lastVisible?.role === 'user' && speaker()}
            <LiveReply live={live} showReasoning={appearance.showReasoning} botName={botOn ? bot.name : undefined} />
          </>
        )}
        {session.todos.length > 0 && <Todos todos={session.todos} />}
        {live.notices.map((n) => (
          <div key={n.id} className={`notice notice-${n.level}`} role={n.level === 'error' ? 'alert' : 'status'}>
            <span>{n.msg ? t(n.msg.key, n.msg.vars) : n.text}</span>
            {n.retry && !app.running && (
              <button
                className="btn"
                onClick={() => {
                  onDismiss(n.id)
                  onRetry()
                }}
              >
                {t('common.retry')}
              </button>
            )}
            {n.resume && !app.running && (
              <button
                className="btn primary"
                onClick={() => {
                  onDismiss(n.id)
                  onContinue()
                }}
              >
                {t('chat.notice.continue')}
              </button>
            )}
            {n.memory && (
              <button
                className="btn"
                onClick={() => {
                  onDismiss(n.id)
                  onUndoMemory(n.memory!)
                }}
              >
                {t('chat.notice.undo')}
              </button>
            )}
            {n.fix && (
              <button className={n.fix === 'chatgptUsage' ? 'btn primary' : 'btn'} onClick={() => (n.fix === 'chatgptUsage' ? api.app.openExternal(CHATGPT_USAGE_URL) : onSettings(FIX_TARGET[n.fix!]!))}>
                {t(FIX_LABEL[n.fix])}
              </button>
            )}
            <button className="notice-close" aria-label={t('chat.notice.dismiss')} onClick={() => onDismiss(n.id)}>
              ×
            </button>
          </div>
        ))}
      </div>
      {away && (approval || question) && (
        <div className="tool-jump">
          <button className="btn tool-jump-btn" onClick={jumpToEnd}>
            <span aria-hidden>↓ </span>
            {question ? t('chat.tool.needsAnswer') : t('chat.tool.needsApproval')}
          </button>
        </div>
      )}
    </div>
  )
}

function EmptyChat({ app }: { app: AppState }) {
  const { t } = useT()
  const cmds = app.extensions.commands.filter((c) => c.source !== 'builtin')
  return (
    <div className="empty">
      <h2>{t('chat.empty.title')}</h2>
      <p className="muted">{rich(t('chat.empty.intro'), { folder: <code>{app.workspace}</code> })}</p>
      <ul className="tips">
        <li>
          <kbd>{app.platform === 'darwin' ? '⌘K' : 'Ctrl+K'}</kbd> {t('chat.empty.tipModel')} · <kbd>/</kbd> {t('chat.empty.tipCommands')} · <kbd>Esc</kbd> {t('chat.empty.tipStop')}
        </li>
        <li>{rich(t('chat.empty.agentsMd'), { file: <code>AGENTS.md</code> })}</li>
        {cmds.length > 0 && <li>{t('chat.empty.commands', { list: cmds.map((c) => `/${c.name}`).join(', ') })}</li>}
      </ul>
    </div>
  )
}

/** A turn that changed files: what's left to undo, and what was undone already. */
interface TurnChanges {
  at: number
  checkpoint?: Checkpoint
  undone?: UndoneTurn
}

/**
 * Where each turn starts, and where its "Undo changes" bar goes: after the last message of a turn
 * that changed files (before the next message you wrote).
 */
function turnLayout(messages: ChatMessage[], checkpoints: Checkpoint[], undone: UndoneTurn[]) {
  const starts = messages.flatMap((m, i) => (m.role === 'user' && !m.synthetic ? [i] : []))
  const byAt = new Map(checkpoints.filter((c) => Object.keys(c.files).length).map((c) => [c.at, c]))
  const undoneAt = new Map(undone.filter((u) => u.files.length).map((u) => [u.at, u]))
  const endsAt = new Map<number, TurnChanges>()
  starts.forEach((at, k) => {
    const checkpoint = byAt.get(at)
    const u = undoneAt.get(at)
    if (checkpoint || u) endsAt.set((starts[k + 1] ?? messages.length) - 1, { at, checkpoint, undone: u })
  })
  return {
    starts,
    endsAt,
    /** The checkpoint of the turn that message `i` belongs to. */
    checkpointOf: (i: number) => byAt.get(starts.findLast((s) => s <= i) ?? -1),
    /** How many files turns from message `i` on changed (dropped if that message is edited). */
    changedFrom: (i: number) => new Set(checkpoints.filter((c) => c.at >= i).flatMap((c) => Object.keys(c.files))).size,
  }
}

const base = (p: string) => p.split(/[\\/]/).pop() ?? p

/** The end of a turn that changed files: "Undo changes" while there's something left, then that it was undone. */
function UndoBar({ turn, cwd, running, onUndo }: { turn: TurnChanges; cwd: string; running: boolean; onUndo: (at: number) => void }) {
  const { t } = useT()
  const files = Object.keys(turn.checkpoint?.files ?? {})
  if (!files.length) {
    const n = turn.undone?.files.length ?? 0
    return (
      <div className="revert-bar undone" title={turn.undone?.files.map((f) => relTo(cwd, f)).join('\n')}>
        <span className="muted small">
          <span aria-hidden>↶ </span>
          {t('chat.undo.undone', { count: n })}
        </span>
      </div>
    )
  }
  const one = files.length === 1
  const desc = `undo-desc-${turn.at}`
  return (
    <div className="revert-bar">
      <span className="muted small" id={desc}>
        {one ? t('chat.revert.changedOne', { name: base(files[0]) }) : t('chat.revert.changedMany', { count: files.length })}
      </span>
      <button
        className="link small undo-turn"
        aria-describedby={desc}
        title={running ? t('chat.changes.wait') : files.map((f) => relTo(cwd, f)).join('\n')}
        disabled={running}
        onClick={() => onUndo(turn.at)}
      >
        <span aria-hidden>↶ </span>
        {t('chat.undo.button')}
      </button>
    </div>
  )
}

const UserBubble = memo(function UserBubble({
  message,
  index,
  laterChanges,
  onEdit,
}: {
  message: UserMessage
  index: number
  laterChanges: number
  onEdit?: (index: number, text: string, revert: boolean) => void
}) {
  const { t } = useT()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(message.content)
  const [undo, setUndo] = useState(true)
  const text = message.content
  // Reminders are notes for the model (mode switches, files changed on disk), not part of the chat.
  if (message.synthetic === 'reminder') return null
  const summary = text.startsWith('[Summary of the earlier conversation]')
  if (summary) return <div className="user summary"><details><summary>{t('chat.user.summary')}</summary><Markdown text={text} /></details></div>
  if (message.synthetic === 'review')
    return (
      <div className="user summary review">
        <details>
          <summary>{t('chat.user.review')}</summary>
          <Markdown text={text.replace(/^\[Automatic check before you finish\]\s*/, '')} />
        </details>
      </div>
    )
  const files = message.files ?? []
  const images = message.images ?? []
  return (
    <div className="user-turn">
      {(files.length > 0 || images.length > 0) && (
        <div className="user-attachments">
          {images.map((img, i) => (
            <img key={`i${i}`} className="user-image" src={`data:${img.mediaType};base64,${img.data}`} alt={img.name} title={img.name} />
          ))}
          {files.map((f, i) => (
            <span key={`f${i}`} className="attachment" title={f.path ?? f.name}>
              <span className="attachment-icon" aria-hidden>≡</span>
              <span className="attachment-name">{f.name}</span>
              <span className="muted small">{t('chat.user.lines', { count: f.text.split('\n').length })}</span>
            </span>
          ))}
        </div>
      )}
      {editing ? (
        <form
          className="user-edit"
          onSubmit={(e) => {
            e.preventDefault()
            if (!draft.trim()) return
            setEditing(false)
            onEdit?.(index, draft, laterChanges > 0 && undo)
          }}
        >
          <textarea
            autoFocus
            value={draft}
            aria-label={t('chat.user.editLabel')}
            rows={Math.min(12, draft.split('\n').length + 1)}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setEditing(false)
              else if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                e.currentTarget.form?.requestSubmit()
              }
            }}
          />
          <div className="user-edit-actions">
            {laterChanges > 0 && (
              <label className="small">
                <input type="checkbox" checked={undo} onChange={(e) => setUndo(e.target.checked)} /> {t('chat.user.alsoUndo', { count: laterChanges })}
              </label>
            )}
            <span className="muted small">{t('chat.user.laterRemoved')}</span>
            <button type="button" className="btn ghost" onClick={() => setEditing(false)}>
              {t('common.cancel')}
            </button>
            <button type="submit" className="btn primary" disabled={!draft.trim()}>
              {t('chat.user.send')}
            </button>
          </div>
        </form>
      ) : (
        text && (
          <div className="user-row">
            {onEdit && (
              <button
                className="link small user-edit-btn"
                onClick={() => {
                  setDraft(message.content)
                  setUndo(true)
                  setEditing(true)
                }}
              >
                {t('common.edit')}
              </button>
            )}
            <div className="user">{text}</div>
          </div>
        )
      )}
    </div>
  )
})

const AssistantMessage = memo(function AssistantMessage(props: {
  message: AssistantMessageT
  index: number
  tools: LiveState['tools']
  results: Map<string, ToolMessage>
  displays: Record<string, ToolDisplay>
  denied: Set<string>
  showReasoning: boolean
  expandDefault: boolean
  approval?: { request: PermissionRequest; onAnswer: (a: PermissionAnswer) => void }
  question?: { request: QuestionRequest; onAnswer: (text: string) => void }
  checkpoint?: Checkpoint
  onRevert: (at: number, file?: string) => void
  /** Shows the read-aloud button (text to speech is on). */
  speakId?: string
  /** The bot whose voice reads it: the lobby speaker, else the chat's bot. */
  speakAs?: SpeakAs
  /** Bots' voices by id, for lobby messages. */
  voices?: Record<string, SpeakAs['voice']>
}) {
  const { message: m, tools, results, displays, denied, approval, question, checkpoint, onRevert } = props
  const { t } = useT()
  return (
    <div className="assistant">
      {m.reasoning && props.showReasoning && <Reasoning text={m.reasoning} />}
      {m.content && <Markdown text={m.content} />}
      {m.moa && <MixedFrom info={m.moa} />}
      {m.content?.trim() && props.speakId && <SpeakButton id={props.speakId} text={m.content} as={m.speaker ? { botId: m.speaker.id, voice: props.voices?.[m.speaker.id] ?? null } : props.speakAs} />}
      {m.toolCalls?.map((c) => {
        const display = displays[c.id]
        const file = display?.kind === 'diff' && checkpoint && display.path in checkpoint.files ? display.path : undefined
        return (
          <ToolCard
            key={c.id}
            call={c}
            live={tools[c.id]}
            result={results.get(`${props.index}:${c.id}`)}
            display={display}
            denied={denied.has(c.id) || tools[c.id]?.denied}
            expandDefault={props.expandDefault}
            approval={approval && owns(c.id, approval.request) ? approval : undefined}
            question={question?.request.callId === c.id ? question : undefined}
            onRevertFile={file && checkpoint ? () => confirm(t('chat.revert.confirmFile', { name: base(file) })) && onRevert(checkpoint.at, file) : undefined}
          />
        )
      })}
    </div>
  )
})

/** "Mixed from N models": who answered, and each answer on request. */
function MixedFrom({ info }: { info: MixtureInfo }) {
  const { t } = useT()
  const answers = [
    ...(info.draft ? [{ model: info.draft.model, content: info.draft.content, error: undefined, note: t('chat.mixed.draftNote') }] : []),
    ...info.proposals.map((p) => ({ ...p, note: '' })),
  ]
  const used = answers.filter((a) => a.content).length
  return (
    <details className="mixed">
      <summary>
        {t('chat.mixed.from', { count: used })}
        <span className="muted"> · {t('chat.mixed.combinedBy', { model: modelLabel(info.aggregator.modelId) })}</span>
      </summary>
      <ul className="mixed-list">
        {answers.map((a, i) => (
          <li key={i}>
            {a.content ? (
              <details>
                <summary>
                  <ProviderLogo id={a.model.providerId} size={12} /> {modelLabel(a.model.modelId)}
                  {a.note && <span className="muted"> · {a.note}</span>}
                </summary>
                <div className="mixed-body">
                  <Markdown text={a.content} />
                </div>
              </details>
            ) : (
              <div className="mixed-failed">
                <ProviderLogo id={a.model.providerId} size={12} /> {modelLabel(a.model.modelId)}
                <span className="muted"> · {t('chat.mixed.leftOut', { error: a.error ?? '' })}</span>
              </div>
            )}
          </li>
        ))}
      </ul>
    </details>
  )
}

function LiveReply({ live, showReasoning, botName }: { live: LiveState; showReasoning: boolean; botName?: string }) {
  const { t } = useT()
  const status = live.status ? t(live.status.key, live.status.vars) : botName ? t('chat.live.botThinking', { name: botName }) : undefined
  return (
    <div className="assistant live">
      {live.streamReasoning && showReasoning && <Reasoning text={live.streamReasoning} open />}
      {live.streamText && <Markdown text={live.streamText} />}
      {/* After some text, the model may still be writing a long tool call: show that it is. */}
      {(!live.streamText || live.status) && <Thinking tools={live.tools} status={status} />}
    </div>
  )
}

function Reasoning({ text, open }: { text: string; open?: boolean }) {
  const { t } = useT()
  return (
    <details className="reasoning" open={open}>
      <summary>{t('chat.reasoning.title')}</summary>
      <div className="reasoning-body">{text}</div>
    </details>
  )
}

/** A tool card owns its own approval and those of any subagent it started ("<callId>/<subCallId>"). */
function owns(callId: string, request: PermissionRequest): boolean {
  return request.callId === callId || request.callId.startsWith(`${callId}/`)
}

function Thinking({ tools, status }: { tools: Record<string, ToolLive>; status?: string }) {
  const { t } = useT()
  const running = Object.values(tools).find((x) => !x.done)
  return (
    <div className="thinking">
      <span className="dots">
        <i />
        <i />
        <i />
      </span>
      {running ? (running.name === 'task' ? t('chat.live.subagent') : t('chat.live.running', { tool: running.name })) : (status ?? t('chat.live.working'))}
    </div>
  )
}

type ToolState = 'awaiting' | 'denied' | 'running' | 'error' | 'ok'

/**
 * A tool card's status, always as a word plus a shape (not color or motion alone).
 * It sits in the header and keeps its width, so a card changes state in place.
 */
function ToolStatus({ state, ask, seconds, waiting }: { state: ToolState; ask?: boolean; seconds?: number; waiting?: boolean }) {
  const { t } = useT()
  const fmt = useFormat()
  const label =
    state === 'awaiting'
      ? t(ask ? 'chat.tool.needsAnswer' : 'chat.tool.needsApproval')
      : state === 'running'
        ? t(waiting ? 'chat.tool.waiting' : 'chat.tool.running')
        : state === 'denied'
          ? t('chat.tool.denied')
          : state === 'error'
            ? t('chat.tool.failed')
            : t('common.done')
  return (
    <span className="tool-state" data-state={state}>
      {/* Keyed: a new state fades in over the old one without moving the header. */}
      <span key={state} className="tool-status">
        <span className="tool-glyph" aria-hidden>
          {state === 'running' ? <span className="spinner" /> : state === 'awaiting' ? '●' : state === 'denied' ? '⊘' : state === 'error' ? '✕' : '✓'}
        </span>
        <span className="tool-status-label">{label}</span>
        {state === 'ok' && seconds != null && <span className="tool-status-time">{t('chat.tool.seconds', { seconds: fmt.num(seconds, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) })}</span>}
      </span>
    </span>
  )
}

const ToolCard = memo(function ToolCard(props: {
  call: ToolCallT
  live?: ToolLive
  result?: ToolMessage
  display?: ToolDisplay
  denied?: boolean
  expandDefault: boolean
  approval?: { request: PermissionRequest; onAnswer: (a: PermissionAnswer) => void }
  question?: { request: QuestionRequest; onAnswer: (text: string) => void }
  onRevertFile?: () => void
}) {
  const { call, live, result, display, denied, approval, question } = props
  const { t } = useT()
  // null = follow the default (diffs open automatically once they arrive); a click overrides it.
  const [toggled, setToggled] = useState<boolean | null>(null)
  const input = useMemo<Record<string, unknown>>(() => {
    try {
      return JSON.parse(call.arguments || '{}')
    } catch {
      return {}
    }
  }, [call.arguments])
  const subject = live?.subject || String(input.path ?? input.command ?? input.pattern ?? input.url ?? input.description ?? input.prompt ?? input.text ?? '')
  const task = call.name === 'task'
  const pending = !result
  const isError = result?.content.startsWith('Error:') || live?.isError
  const state: ToolState = approval || question ? 'awaiting' : denied ? 'denied' : pending ? 'running' : isError ? 'error' : 'ok'
  const diff = display?.kind === 'diff' ? display : null
  const media = display?.kind === 'media' && result ? display : null
  const open = toggled ?? (props.expandDefault || !!diff)

  if (call.name === 'todo_write') return null
  if (call.name === 'ask_user') return <AskUserCard input={input} result={result} question={question} />

  return (
    <div className={`tool tool-${state}`}>
      <button className="tool-head" aria-expanded={open} onClick={() => setToggled(!open)}>
        <span className="tool-name">{task ? (input.type === 'general' ? t('chat.tool.subagent') : t('chat.tool.subagentReadOnly')) : call.name}</span>
        <span className="tool-subject">{subject}</span>
        {diff && (
          <span className="diffstat">
            <span className="add">+{diff.added}</span> <span className="del">−{diff.removed}</span>
          </span>
        )}
        <ToolStatus state={state} ask={!!question} seconds={live?.durationMs != null ? live.durationMs / 1000 : undefined} />
      </button>
      {approval && <Approval key={approval.request.callId} request={approval.request} onAnswer={approval.onAnswer} />}
      {open && !approval && (
        <div className="tool-body">
          {diff ? (
            <>
              <DiffView patch={diff.patch} />
              {props.onRevertFile && (
                <div className="tool-actions">
                  <button className="link small" onClick={props.onRevertFile}>
                    {t('chat.revert.file')}
                  </button>
                </div>
              )}
            </>
          ) : task ? (
            <>
              <div className="tool-prompt">{String(input.prompt ?? '')}</div>
              {live?.progress ? <pre className="tool-output">{live.progress}</pre> : null}
              {result && (
                <div className="tool-report">
                  <Markdown text={result.content} />
                </div>
              )}
            </>
          ) : (
            <>
              {call.name !== 'bash' && Object.keys(input).length > 0 && <pre className="tool-input">{JSON.stringify(input, null, 2)}</pre>}
              {pending && live?.progress ? <pre className="tool-output">{live.progress}</pre> : null}
              {result && <pre className="tool-output">{result.content}</pre>}
            </>
          )}
        </div>
      )}
      {!open && !approval && pending && live?.progress && <pre className="tool-output tail">{live.progress.split('\n').slice(-4).join('\n')}</pre>}
      {media && <MediaPreview view={media} />}
    </div>
  )
})

/** An ask_user call: the open question with its answer form, or the question and what you answered. */
function AskUserCard({ input, result, question }: { input: Record<string, unknown>; result?: ToolMessage; question?: { request: QuestionRequest; onAnswer: (text: string) => void } }) {
  const { t } = useT()
  const answer = result?.content.replace(/^The user answered: /, '')
  return (
    <div className={`tool ${question ? 'tool-awaiting' : 'tool-ok'} ask`}>
      <div className="tool-head static">
        <span className="tool-name">{t('chat.ask.name')}</span>
        {/* While open, the question is shown in full below. */}
        <span className="tool-subject">{question ? '' : String(input.question ?? '')}</span>
        <ToolStatus state={question ? 'awaiting' : result ? 'ok' : 'running'} ask waiting />
      </div>
      {question ? (
        <Question key={question.request.callId} request={question.request} onAnswer={question.onAnswer} />
      ) : (
        result && <div className="ask-answer">{result.content.startsWith('The user answered: ') ? answer : t('chat.ask.noAnswer')}</div>
      )}
    </div>
  )
}

export function DiffView({ patch }: { patch: string }) {
  // Drop the ===/---/+++ header and the trailing newline's empty line.
  const lines = patch.split('\n').slice(4).filter((l, i, all) => l !== '' || i < all.length - 1)
  return (
    <pre className="diff">
      {lines.map((l, i) => (
        <div key={i} className={l.startsWith('+') ? 'd-add' : l.startsWith('-') ? 'd-del' : l.startsWith('@@') ? 'd-hunk' : 'd-ctx'}>
          {l || ' '}
        </div>
      ))}
    </pre>
  )
}

function Todos({ todos }: { todos: { content: string; status: string }[] }) {
  const { t } = useT()
  const done = todos.filter((x) => x.status === 'completed').length
  return (
    <div className="todos">
      <div className="todos-head">
        {t('chat.todos.title')} <span className="muted">{done}/{todos.length}</span>
      </div>
      {todos.map((x, i) => (
        <div key={i} className={`todo todo-${x.status}`}>
          <span className="todo-box">{x.status === 'completed' ? '✓' : x.status === 'in_progress' ? '▸' : ''}</span>
          {x.content}
        </div>
      ))}
    </div>
  )
}
