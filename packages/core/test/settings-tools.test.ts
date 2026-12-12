import { describe, expect, it } from 'vitest'
import { Permissions, defaultSettings, patchLiveSettings, readLiveSettings, type Settings, type Tool } from '../src/index.js'
import { patchPaths, settingsTools, type SettingsToolHost } from '../../../apps/desktop/src/main/settings-tools.js'
import { ctx } from './helpers.js'

function setup(over: Partial<SettingsToolHost> = {}) {
  let settings: Settings = defaultSettings()
  const calls: unknown[] = []
  const host: SettingsToolHost = {
    allowed: () => true,
    writeBlocked: () => null,
    read: () => readLiveSettings(settings),
    patch: async (p) => {
      calls.push(p)
      settings = patchLiveSettings(settings, p)
      return readLiveSettings(settings)
    },
    ...over,
  }
  const [read, patch] = settingsTools(host)
  const c = ctx('/tmp', { runSubagent: async () => ({ content: '' }) })
  return { read, patch, calls, c, settings: () => settings }
}

const run = (t: Tool, input: unknown, c: ReturnType<typeof ctx>) => t.execute(t.parse(input), c)

describe('settings tools', () => {
  it('read_settings returns only the allowlisted view', async () => {
    const { read, c } = setup()
    const out = await run(read, {}, c)
    expect(Object.keys(JSON.parse(out.content)).sort()).toEqual(['app', 'appearance', 'botOptions', 'bots', 'models', 'usage'])
    for (const path of ['permissions', 'providers', 'mcp', 'gateways', 'hooks', 'permissions.allow']) expect((await run(read, { path }, c)).isError).toBe(true)
  })

  it('patch_settings applies an allowed patch and returns only the saved fields', async () => {
    const { patch, c, settings } = setup()
    const out = await run(patch, { patch: { appearance: { theme: 'dark' } } }, c)
    expect(JSON.parse(out.content)).toEqual({ saved: { 'appearance.theme': 'dark' } })
    expect(settings().appearance.theme).toBe('dark')
  })

  it('creates and updates a bot without returning its unrelated persona', async () => {
    const { patch, c, settings } = setup()
    const change = (bot: object) => run(patch, { patch: { bots: { reviewer: bot } } }, c)
    const created = await change({ name: 'Reviewer', persona: 'Review code' })
    expect(JSON.parse(created.content).saved['bots.reviewer.name']).toBe('Reviewer')
    const updated = await change({ muted: true })
    expect(JSON.parse(updated.content)).toEqual({ saved: { 'bots.reviewer.muted': true } })
    expect(settings().bots.filter((b) => b.id === 'reviewer')).toMatchObject([
      { persona: 'Review code', muted: true, tools: [], skills: [], memory: 'off', mode: 'ask' },
    ])
  })

  it('reports the saved value rather than echoing the request', async () => {
    const { patch, c } = setup({ patch: async () => ({ appearance: { theme: 'system' } }) })
    const out = await run(patch, { patch: { appearance: { theme: 'dark' } } }, c)
    expect(JSON.parse(out.content).saved['appearance.theme']).toBe('system')
  })

  it('patch_settings rejects anything outside the allowlist and changes nothing', async () => {
    const { patch, c, settings } = setup()
    const out = await run(patch, { patch: { appearance: { theme: 'dark' }, permissions: { mode: 'auto' } } }, c)
    expect(out.isError).toBe(true)
    expect(settings().appearance.theme).toBe('system')
    expect(settings().permissions.mode).not.toBe('auto')
  })

  it('does nothing in a chat the controller did not allow, or for a subagent', async () => {
    const off = setup({ allowed: () => false })
    expect((await run(off.patch, { patch: { appearance: { theme: 'dark' } } }, off.c)).isError).toBe(true)
    expect((await run(off.read, {}, off.c)).isError).toBe(true)
    expect(off.calls).toEqual([])

    const sub = setup()
    const subCtx = ctx('/tmp')
    expect((await run(sub.patch, { patch: { appearance: { theme: 'dark' } } }, subCtx)).isError).toBe(true)
    expect((await run(sub.read, {}, subCtx)).isError).toBe(true)
    expect(sub.calls).toEqual([])
  })

  it('does not write while nobody is watching', async () => {
    const { patch, c, calls } = setup({ writeBlocked: () => 'AFK' })
    const out = await run(patch, { patch: { appearance: { theme: 'dark' } } }, c)
    expect(out).toEqual({ content: 'AFK', isError: true })
    expect(calls).toEqual([])
  })

  it('rejects malformed input before the host is reached', () => {
    const { patch, read } = setup()
    for (const bad of [null, {}, { patch: null }, { patch: [] }, { patch: 'x' }, { patch: {} }]) expect(() => patch.parse(bad)).toThrow()
    expect(() => read.parse({ path: 5 })).toThrow()
  })

  describe('approval', () => {
    const perms = (mode: 'ask' | 'auto' | 'plan', allow: string[] = []) => new Permissions({ mode, allow, deny: [], allowOutsideWorkspace: false }, '/tmp')
    const check = (p: Permissions, patch: Record<string, unknown>) => {
      const { patch: tool } = setup()
      return p.check(tool, tool.subject(tool.parse({ patch })))
    }

    it('asks in ask mode, is refused in plan mode, and read_settings is free', () => {
      expect(check(perms('ask'), { appearance: { theme: 'dark' } }).decision).toBe('ask')
      expect(check(perms('plan'), { appearance: { theme: 'dark' } }).decision).toBe('deny')
      const { read } = setup()
      expect(perms('plan').check(read, read.subject({})).decision).toBe('allow')
    })

    it('a rule for one section does not approve a patch that also touches another', () => {
      const p = perms('ask', ['patch_settings(appearance.*)'])
      expect(check(p, { appearance: { theme: 'dark' } }).decision).toBe('allow')
      expect(check(p, { appearance: { theme: 'dark' }, bots: { ada: { persona: 'x' } } }).decision).toBe('ask')
      expect(check(p, { bots: { ada: { persona: 'x' } }, appearance: { theme: 'dark' } }).decision).toBe('ask')
      expect(check(p, { appearance: { theme: 'dark', fontSize: 12 } }).decision).toBe('ask')
    })

    it('a long patch keeps every touched path apart in the subject', () => {
      const { patch } = setup()
      const subject = patch.subject(patch.parse({ patch: { appearance: { theme: 'dark' }, bots: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`bot${i}`, { persona: 'x' }])) } }))
      expect(subject.startsWith('appearance.theme / bots.bot0.persona')).toBe(true)
      expect(subject).toContain('…')
      expect(subject.length).toBeLessThanOrEqual(161)
    })
  })

  it('patchPaths lists leaves', () => {
    expect(patchPaths({ a: { b: 1, c: {} }, d: [1] })).toEqual(['a.b', 'a.c', 'd'])
  })
})
