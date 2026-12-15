import type { Tool, ToolContext } from '@harness/core'

export const READ_SETTINGS_TOOL = 'read_settings'
export const PATCH_SETTINGS_TOOL = 'patch_settings'

/** What the tools may do, answered by the controller for the one chat they belong to. */
export interface SettingsToolHost {
  /** True only while the chat is a local, interactive, primary chat. */
  allowed(): boolean
  /** Why a write can't happen right now (nobody watching, …), or null. */
  writeBlocked(): string | null
  read(): unknown
  patch(patch: unknown): Promise<unknown>
}

const NOT_HERE = 'App settings can only be read and changed from your own chats in the app.'
const MAX_SUBJECT = 160
const MAX_READ_CHARS = 30_000

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Dotted paths of a patch's leaves, e.g. `appearance.theme`; arrays and empty objects count as leaves. */
export function patchPaths(patch: unknown, prefix = ''): string[] {
  if (!isObject(patch) || !Object.keys(patch).length) return prefix ? [prefix] : []
  return Object.entries(patch).flatMap(([k, v]) => patchPaths(v, prefix ? `${prefix}.${k}` : k))
}

/** The part of `value` at a dotted path; undefined when there is none. */
export function pickPath(value: unknown, dotted: string): unknown {
  let cur = value
  for (const key of dotted.split('.').filter(Boolean)) {
    if (!isObject(cur) || !Object.hasOwn(cur, key)) return undefined
    cur = cur[key]
  }
  return cur
}

/** Subagents get their parent's tools but no `runSubagent`; they never reach the settings. */
const available = (host: SettingsToolHost, ctx: ToolContext) => !!ctx.runSubagent && host.allowed()

const clip = (text: string) => (text.length > MAX_READ_CHARS ? `${text.slice(0, MAX_READ_CHARS)}\n… [truncated; ask for a narrower "path"]` : text)

/** `read_settings` and `patch_settings` for one chat. They exist only in chats the controller trusts with them. */
export function settingsTools(host: SettingsToolHost): Tool[] {
  const read: Tool<{ path?: string }> = {
    name: READ_SETTINGS_TOOL,
    description:
      "Read the part of the app's settings you may change (appearance, notifications, model picker, usage display, bots' names, personas and avatars) as JSON. " +
      'Pass `path` (dotted, e.g. "appearance" or "bots.ada") to read one part. Keys, folders, permissions, tools and models are not included.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Dotted path of the part to read; omit for everything' } },
    },
    kind: 'other',
    readOnly: true,
    parse(input) {
      if (input == null) return {}
      if (!isObject(input)) throw new Error('Invalid input: expected an object')
      if (input.path !== undefined && typeof input.path !== 'string') throw new Error('Invalid input: path must be a string')
      return { path: input.path as string | undefined }
    },
    subject: (i) => i.path?.trim() || 'all settings',
    async execute(input, ctx) {
      if (!available(host, ctx)) return { content: NOT_HERE, isError: true }
      const all = host.read()
      const part = input.path?.trim() ? pickPath(all, input.path.trim()) : all
      if (part === undefined) return { content: `No setting at "${input.path}".`, isError: true }
      return { content: clip(JSON.stringify(part, null, 2) ?? 'null') }
    },
    source: 'builtin',
  }

  const patch: Tool<{ patch: Record<string, unknown> }> = {
    name: PATCH_SETTINGS_TOOL,
    description:
      "Change the app's settings. `patch` is a partial object in the shape read_settings returns, merged into the current settings, " +
      'for example {"appearance":{"theme":"dark"}}. Read the current values with read_settings first. ' +
      'Use bots keyed by id to update a bot or create a new one (ask mode, no tools, skills or memory). ' +
      'Privileged bots cannot be renamed, given a new persona or re-enabled here. Returns saved values keyed by dotted path. ' +
      'It changes what the user sees and how the app behaves, so only change what the user asked for, and say what you changed. ' +
      'Anything else, or an invalid value, is rejected and nothing is changed.',
    parameters: {
      type: 'object',
      properties: { patch: { type: 'object', description: 'Partial settings to merge in', additionalProperties: true } },
      required: ['patch'],
    },
    kind: 'other',
    readOnly: false,
    parse(input) {
      if (!isObject(input) || !isObject(input.patch)) throw new Error('Invalid input: "patch" must be an object')
      if (!Object.keys(input.patch).length) throw new Error('Invalid input: "patch" is empty')
      return { patch: input.patch }
    },
    // " / " rather than ", ": a permission rule such as patch_settings(appearance.*) must not also match a patch that touches other settings.
    subject: (i) => {
      const s = patchPaths(i.patch).join(' / ')
      return s.length > MAX_SUBJECT ? `${s.slice(0, MAX_SUBJECT)}…` : s
    },
    async execute(input, ctx) {
      if (!available(host, ctx)) return { content: NOT_HERE, isError: true }
      const blocked = host.writeBlocked()
      if (blocked) return { content: blocked, isError: true }
      let state: unknown
      try {
        state = await host.patch(input.patch)
      } catch (e) {
        return { content: `Settings not changed: ${(e as Error).message}`, isError: true }
      }
      const paths = patchPaths(input.patch).filter((path) => !isObject(pickPath(input.patch, path)))
      const saved = Object.fromEntries(paths.map((path) => [path, pickPath(state, path) ?? null]))
      const content = JSON.stringify({ saved })
      return { content: content.length <= MAX_READ_CHARS ? content : JSON.stringify({ updated: true, message: 'Use read_settings with a narrower path to verify saved values.' }) }
    },
    source: 'builtin',
  }

  return [read, patch]
}
