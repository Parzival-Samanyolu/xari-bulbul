import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Permissions } from '../src/permissions/permissions.js'
import { defaultSettings } from '../src/settings/schema.js'
import { bashTool } from '../src/tools/bash.js'
import { macProfile, sandboxCommand, sandboxSupport, writableRoots } from '../src/tools/sandbox.js'
import { ctx, tmpDir } from './helpers.js'

// sandbox-exec can't nest, e.g. when these tests run from a sandboxed agent.
const canSandbox = process.platform === 'darwin' && sandboxSupport().ok && spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0

describe('sandbox', () => {
  it('escapes paths in the macOS profile', () => {
    expect(macProfile(['/a "b"\\c'])).toContain('(subpath "/a \\"b\\"\\\\c")')
  })

  it('wraps commands for each platform', () => {
    expect(sandboxCommand('/bin/bash', ['-c', 'ls'], ['/w'], 'darwin')).toMatchObject({ cmd: '/usr/bin/sandbox-exec', args: ['-p', expect.any(String), '/bin/bash', '-c', 'ls'] })
    const linux = sandboxCommand('/bin/bash', ['-c', 'ls'], ['/w'], 'linux')
    expect(linux.cmd).toBe('bwrap')
    expect(linux.args).toEqual(expect.arrayContaining(['--ro-bind', '/', '--bind-try', '/w', '--', '/bin/bash', '-c', 'ls']))
  })

  it.skipIf(process.platform === 'win32')('lets the workspace, temp folders, caches and extra folders be written', () => {
    const roots = writableRoots('/w', ['~/extra', 'relative/ignored'], '/home/u')
    expect(roots).toEqual(expect.arrayContaining(['/w', '/home/u/.npm', '/home/u/extra', path.resolve(os.tmpdir())]))
    expect(roots.some((r) => r.includes('relative'))).toBe(false)
  })

  it('skips the outside-write prompt for bash only when sandboxed', () => {
    const p = new Permissions({ ...defaultSettings().permissions, mode: 'auto' }, '/w')
    expect(p.check(bashTool, 'echo hi > /etc/motd').decision).toBe('ask')
    p.setSandboxed(true)
    expect(p.check(bashTool, 'echo hi > /etc/motd').decision).toBe('allow')
    expect(p.check(bashTool, 'rm -rf build').decision).toBe('ask')
  })

  it.skipIf(!canSandbox)('blocks writes outside the workspace on macOS', async () => {
    const cwd = tmpDir()
    const outside = fs.mkdtempSync(path.join(os.homedir(), '.harness-sbx-'))
    try {
      const c = ctx(cwd, { sandbox: { writable: [] } })
      const inside = await bashTool.execute({ command: 'echo ok > in.txt && cat in.txt' }, c)
      expect(inside.isError).toBe(false)
      expect(fs.readFileSync(path.join(cwd, 'in.txt'), 'utf8').trim()).toBe('ok')
      const blocked = await bashTool.execute({ command: `echo no > ${JSON.stringify(path.join(outside, 'x.txt'))}` }, c)
      expect(blocked.isError).toBe(true)
      expect(blocked.content).toMatch(/sandbox:/)
      expect(fs.existsSync(path.join(outside, 'x.txt'))).toBe(false)
      const allowed = await bashTool.execute({ command: `echo yes > ${JSON.stringify(path.join(outside, 'y.txt'))}` }, ctx(cwd, { sandbox: { writable: [outside] } }))
      expect(allowed.isError).toBe(false)
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })
})
