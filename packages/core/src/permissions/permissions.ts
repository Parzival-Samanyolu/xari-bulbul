import path from 'node:path'
import type { PermissionMode } from '../types.js'
import { destructiveReason, outsideWriteReason } from './destructive.js'
import { isInside, resolvePath, toPosix, type Tool, type ToolKind } from '../tools/types.js'

export interface PermissionConfig {
  mode: PermissionMode
  allow: string[]
  deny: string[]
  allowOutsideWorkspace: boolean
  /** Ask before destructive shell commands (rm, git reset --hard, …) in every mode. Default true. */
  confirmDestructive?: boolean
}

export type Verdict = { decision: 'allow' } | { decision: 'deny'; reason: string } | { decision: 'ask'; reason: string }

/** What the user answers when asked. */
export type PermissionAnswer =
  | { type: 'allow' }
  | { type: 'allowAlways' } // adds a session rule for this tool + subject
  | { type: 'deny'; feedback?: string }

interface ParsedRule {
  tool: string
  pattern?: RegExp
}

/** `bash(npm test*)`, `write_file(src/**)`, `edit_file`. */
export function parseRule(rule: string, isCommand = false): ParsedRule | null {
  const m = /^\s*([\w.-]+)\s*(?:\((.*)\))?\s*$/.exec(rule)
  if (!m) return null
  return { tool: m[1], pattern: m[2] !== undefined ? globToRegex(m[2], isCommand) : undefined }
}

/** `**` matches anything; `*` matches anything for commands, a single path segment for paths. */
export function globToRegex(glob: string, isCommand: boolean): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*'
        i++
        if (glob[i + 1] === '/') i++ // `**/` also matches zero dirs
      } else re += isCommand ? '.*' : '[^/]*'
    } else if (c === '?') re += isCommand ? '.' : '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, 's')
}

export function ruleMatches(rule: string, tool: Tool, subject: string, cwd: string): boolean {
  const parsed = parseRule(rule, tool.kind === 'exec')
  if (!parsed || parsed.tool !== tool.name) return false
  if (!parsed.pattern) return true
  const candidates = [subject.trim()]
  if (tool.kind === 'read' || tool.kind === 'edit') {
    const abs = resolvePath(cwd, subject)
    candidates.push(toPosix(abs), toPosix(path.relative(cwd, abs)))
  }
  return candidates.some((c) => parsed.pattern!.test(c))
}

export function ruleFor(tool: Tool, subject: string): string {
  if (tool.kind === 'exec') {
    // Allow the same command "family": first word(s) + wildcard.
    const words = subject.trim().split(/\s+/)
    const prefix = words.slice(0, Math.min(2, words.length)).join(' ')
    return `${tool.name}(${prefix}*)`
  }
  if (tool.kind === 'edit') return `${tool.name}(${subject})`
  return tool.name
}

/** Why a tool asks, shown on the approval prompt. */
const ASK_REASON: Record<ToolKind, string> = {
  read: 'Reads outside the usual rules.',
  edit: 'Modifies files.',
  exec: 'Runs a shell command.',
  network: 'Acts on the web.',
  other: 'Runs a tool that can make changes.',
}

/** What the user types to turn AFK mode on. */
export const AFK_PHRASE = 'I will not be at my computer'

export function isAfkPhrase(text: unknown): boolean {
  return typeof text === 'string' && text.normalize('NFC').trim() === AFK_PHRASE
}

/** An approval AFK mode skipped, kept for the report at the end of the turn. */
export interface AfkSkip {
  tool: string
  subject: string
  reason: string
}

const MAX_AFK_SKIPS = 50

export class Permissions {
  /** Rules granted with "always allow" during this session. */
  readonly sessionAllow: string[] = []
  /** AFK mode lives only here: not in the config, so `update()` can't set it, and never saved. */
  private afkOn = false
  private afkSkips: AfkSkip[] = []
  /** The OS confines bash writes to the workspace, so its outside-write prompt is not needed. */
  private sandboxed = false

  constructor(
    private config: PermissionConfig,
    private cwd: string,
  ) {}

  update(config: PermissionConfig) {
    this.config = config
    if (config.mode !== 'auto') this.afkOn = false
  }

  /** Nobody is watching: approvals are skipped and nothing waits for an answer. Only in Full auto. */
  get afk(): boolean {
    return this.afkOn && this.config.mode === 'auto'
  }

  setAfk(on: boolean) {
    this.afkOn = on && this.config.mode === 'auto'
    if (!this.afkOn) this.afkSkips = []
  }

  setSandboxed(on: boolean) {
    this.sandboxed = on
  }

  /** The approvals AFK mode skipped since the last call. */
  takeAfkSkips(): AfkSkip[] {
    const out = this.afkSkips
    this.afkSkips = []
    return out
  }

  private skipAsk(tool: Tool, subject: string, reason: string): Verdict {
    if (this.afkSkips.length < MAX_AFK_SKIPS) this.afkSkips.push({ tool: tool.name, subject: subject.slice(0, 200), reason })
    return { decision: 'allow' }
  }

  get mode(): PermissionMode {
    return this.config.mode
  }

  setMode(mode: PermissionMode) {
    this.config = { ...this.config, mode }
    if (mode !== 'auto') this.setAfk(false)
  }

  check(tool: Tool, subject: string): Verdict {
    const { mode, allow, deny } = this.config
    if (deny.some((r) => ruleMatches(r, tool, subject, this.cwd))) {
      return { decision: 'deny', reason: `Blocked by a deny rule in Settings › Safety.` }
    }
    if (tool.readOnly) return { decision: 'allow' }
    if (mode === 'plan') {
      return { decision: 'deny', reason: 'Plan mode is read-only. Present a plan instead of making changes.' }
    }
    if (tool.autoAllow) return { decision: 'allow' }
    // Costly tools (video) ask each time whatever the mode or rules; AFK mode can't ask, so it refuses.
    if (tool.alwaysAsk) {
      return this.afk
        ? { decision: 'deny', reason: `${tool.name} needs the user's approval every time, and nobody is watching. Skip it and say so in your final reply.` }
        : { decision: 'ask', reason: tool.alwaysAsk }
    }
    const outside =
      tool.kind === 'edit' && !this.config.allowOutsideWorkspace && !isInside(this.cwd, resolvePath(this.cwd, subject))
    if (outside) return this.afk ? this.skipAsk(tool, subject, 'Writes outside the workspace folder') : { decision: 'ask', reason: 'Writes outside the workspace folder.' }
    // Shell commands that write outside the project ask too, in every mode, once at a time.
    const outsideExec = this.outsideExec(tool, subject)
    if (outsideExec) {
      if (allow.some((r) => ruleMatches(r, tool, subject, this.cwd))) return { decision: 'allow' }
      return this.afk ? this.skipAsk(tool, subject, outsideExec) : { decision: 'ask', reason: `${outsideExec}.` }
    }
    // Destructive commands ask even in auto mode; only a rule the user wrote in Settings skips that.
    const destructive = this.destructive(tool, subject)
    if (destructive) {
      if (allow.some((r) => ruleMatches(r, tool, subject, this.cwd))) return { decision: 'allow' }
      return this.afk ? this.skipAsk(tool, subject, destructive) : { decision: 'ask', reason: `${destructive}. This can't be undone.` }
    }
    if ([...allow, ...this.sessionAllow].some((r) => ruleMatches(r, tool, subject, this.cwd))) return { decision: 'allow' }
    if (mode === 'auto') return { decision: 'allow' }
    if (mode === 'acceptEdits' && tool.kind === 'edit') return { decision: 'allow' }
    return { decision: 'ask', reason: tool.askReason ?? ASK_REASON[tool.kind] }
  }

  private destructive(tool: Tool, subject: string): string | null {
    if (tool.kind !== 'exec' || this.config.confirmDestructive === false) return null
    return destructiveReason(subject)
  }

  private outsideExec(tool: Tool, subject: string): string | null {
    if (tool.kind !== 'exec' || this.config.allowOutsideWorkspace) return null
    if (this.sandboxed && tool.name === 'bash') return null
    return outsideWriteReason(subject, this.cwd)
  }

  /** Allowed once at a time only: always-ask tools, destructive commands and shell writes outside the project. */
  private onceOnly(tool: Tool, subject: string): boolean {
    return !!(tool.alwaysAsk || this.destructive(tool, subject) || this.outsideExec(tool, subject))
  }

  /** The rule "always allow" would add, or '' when only a one-time allow is offered. */
  suggestRule(tool: Tool, subject: string): string {
    return this.onceOnly(tool, subject) ? '' : ruleFor(tool, subject)
  }

  /** Grants a session rule for "always allow". Destructive commands are only ever allowed once. */
  remember(tool: Tool, subject: string): string {
    const rule = ruleFor(tool, subject)
    if (this.onceOnly(tool, subject)) return rule
    if (!this.sessionAllow.includes(rule)) this.sessionAllow.push(rule)
    return rule
  }
}
