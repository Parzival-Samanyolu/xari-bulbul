import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { AgentEvent } from '../../../shared/ipc'
import { api } from '../lib/api'

/** A one-off pose on top of a face's mood: lean in when work starts, look up for an answer, nod when it worked. */
export type BotReaction = 'lean' | 'lookup' | 'nod'

/** How long a lean or nod shows, with motion and as a still pose (a pose needs a moment to be seen). */
const HOLD_MS = { lean: 700, nod: 750 } as const
const STILL_MS = 1000

interface Mark {
  kind: 'lean' | 'nod'
  /** Order of events across all chats; a view ignores marks from before it appeared. */
  seq: number
}

/** What a chat's turn has shown so far: enough to tell a finished piece of work from one that only stopped. */
interface Turn {
  failed: boolean
  lastToolFailed: boolean
}

/** Live-event bookkeeping. Pure, so a test can drive it without the app. */
export class Reactions {
  seq = 0
  readonly marks = new Map<string, Mark>()
  private turns = new Map<string, Turn>()
  private todosOpen = new Map<string, boolean>()

  /** Feeds one agent event; returns true when it made a new mark. */
  observe(sessionId: string, e: AgentEvent): boolean {
    const turn = this.turns.get(sessionId)
    switch (e.type) {
      case 'turn_start':
        this.turns.set(sessionId, { failed: false, lastToolFailed: false })
        return this.mark(sessionId, 'lean')
      case 'error':
        if (turn) turn.failed = true
        return false
      case 'tool_end':
        // A denial is the user's call, not a failure of the work.
        if (turn && !e.denied) turn.lastToolFailed = !!e.result.isError
        return false
      case 'todos':
        this.todosOpen.set(sessionId, e.todos.some((t) => t.status !== 'completed'))
        return false
      case 'turn_end':
        this.turns.delete(sessionId)
        // Only a turn seen from its start that ended on its own, with nothing broken or left open, is a success.
        return !!turn && e.reason === 'done' && !turn.failed && !turn.lastToolFailed && !this.todosOpen.get(sessionId) && this.mark(sessionId, 'nod')
    }
    return false
  }

  private mark(sessionId: string, kind: Mark['kind']): boolean {
    this.marks.set(sessionId, { kind, seq: ++this.seq })
    return true
  }
}

const reactions = new Reactions()
const listeners = new Set<() => void>()
const subscribe = (cb: () => void) => (listeners.add(cb), () => void listeners.delete(cb))
const version = () => reactions.seq

// Listens from startup, so a turn that is under way when the first face mounts is still judged from its start.
// Skipped where there is no preload bridge (the settings-search test imports this file with a bare stub).
const off = typeof api?.onEvent === 'function' ? api.onEvent((ev) => {
  if (ev.type === 'agent' && reactions.observe(ev.sessionId, ev.event)) listeners.forEach((cb) => cb())
}) : undefined
if (off) (import.meta as { hot?: { dispose(cb: () => void): void } }).hot?.dispose(off)

const stillPoses = () => matchMedia('(prefers-reduced-motion: reduce)').matches

/**
 * The reaction a bot's face shows now. `sessions` are the chats it works in; `awaiting` is true while
 * one of them waits on an approval or a question.
 * Reactions come from live events only: a mark made before this face appeared never plays, so opening
 * or reopening a chat doesn't replay what happened there. `enter` is false for a look-up that was
 * already under way when the face appeared (it shows the pose without the movement).
 */
export function useBotReaction(sessions: readonly string[], awaiting: boolean): { reaction?: BotReaction; enter: boolean } {
  const seq = useSyncExternalStore(subscribe, version)
  const since = useRef(-1)
  if (since.current < 0) since.current = seq

  let latest: Mark | undefined
  for (const id of sessions) {
    const m = reactions.marks.get(id)
    if (m && m.seq > since.current && (!latest || m.seq > latest.seq)) latest = m
  }
  // The mark that has had its time on screen.
  const [spent, setSpent] = useState(0)
  const kind = latest?.kind
  const at = latest?.seq
  useEffect(() => {
    if (!kind || !at) return
    const timer = setTimeout(() => setSpent(at), stillPoses() ? STILL_MS : HOLD_MS[kind])
    return () => clearTimeout(timer)
  }, [kind, at])

  // Set while rendering, so the movement is in place on the first frame of the look-up and stays until it ends.
  const [was, setWas] = useState(awaiting)
  const [entering, setEntering] = useState(false)
  if (awaiting !== was) {
    setWas(awaiting)
    setEntering(awaiting)
  }

  if (awaiting) return { reaction: 'lookup', enter: entering }
  return { reaction: latest && latest.seq !== spent ? latest.kind : undefined, enter: false }
}
