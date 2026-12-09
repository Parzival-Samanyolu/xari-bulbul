import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

export type SandboxSupport = { ok: true } | { ok: false; reason: string }

/** Folders under the home folder that package managers and build tools write caches to. */
const HOME_CACHES = [
  '.npm',
  '.cache',
  '.pnpm-store',
  '.yarn',
  '.bun',
  '.cargo',
  '.rustup',
  '.gradle',
  '.m2',
  'go',
  '.node-gyp',
  '.gem',
  '.composer',
  '.local/share/pnpm',
  'Library/Caches',
  'Library/pnpm',
  'Library/Developer/Xcode/DerivedData',
]

let support: SandboxSupport | undefined

/** Whether shell commands can be confined to the workspace on this machine. */
export function sandboxSupport(): SandboxSupport {
  if (support) return support
  if (process.platform === 'darwin') {
    support = fs.existsSync('/usr/bin/sandbox-exec') ? { ok: true } : { ok: false, reason: 'sandbox-exec is missing from /usr/bin' }
  } else if (process.platform === 'linux') {
    const r = spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', 'true'], { timeout: 5000, stdio: 'ignore' })
    support = r.error
      ? { ok: false, reason: 'bubblewrap (bwrap) is not installed' }
      : r.status === 0
        ? { ok: true }
        : { ok: false, reason: 'bubblewrap (bwrap) cannot create a sandbox here; unprivileged user namespaces may be turned off' }
  } else {
    support = { ok: false, reason: 'the sandbox is available on macOS and Linux only' }
  }
  return support
}

function real(p: string): string {
  try {
    return fs.realpathSync.native(p)
  } catch {
    return path.resolve(p)
  }
}

/** Folders a sandboxed command may write to: the workspace, temp folders, tool caches and any extra ones. */
export function writableRoots(cwd: string, extra: string[] = [], home = os.homedir()): string[] {
  const tmp = os.tmpdir()
  // On macOS the per-user cache folder (clang, swift, xcrun) sits next to the temp folder.
  const darwinCache = process.platform === 'darwin' ? [path.join(path.dirname(tmp), 'C')] : []
  const roots = [cwd, tmp, ...darwinCache, '/tmp', '/private/tmp', '/var/tmp', ...HOME_CACHES.map((c) => path.join(home, c)), ...extra.map((e) => (e.startsWith('~/') ? path.join(home, e.slice(2)) : e))]
  const out = new Set<string>()
  for (const r of roots) {
    if (!path.isAbsolute(r)) continue
    out.add(path.resolve(r))
    out.add(real(r))
  }
  return [...out]
}

const sbplString = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

/** A Seatbelt profile that allows everything except writing files outside `roots`. Last matching rule wins. */
export function macProfile(roots: string[]): string {
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* ${roots.map((r) => `(subpath ${sbplString(r)})`).join(' ')})`,
    '(allow file-write* (subpath "/dev") (literal "/private/var/run/syslog"))',
  ].join('\n')
}

/** The command and arguments that run `cmd args` confined to `roots`. */
export function sandboxCommand(cmd: string, args: string[], roots: string[], platform = process.platform): { cmd: string; args: string[] } {
  if (platform === 'darwin') return { cmd: '/usr/bin/sandbox-exec', args: ['-p', macProfile(roots), cmd, ...args] }
  const binds = roots.flatMap((r) => ['--bind-try', r, r])
  return { cmd: 'bwrap', args: ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', ...binds, '--die-with-parent', '--', cmd, ...args] }
}

/** Appended to the output of a sandboxed command that failed on a blocked write. */
export function sandboxHint(out: string): string {
  return /Operation not permitted|Read-only file system/i.test(out)
    ? '\n[sandbox: writes outside the workspace, temp folders and tool caches are blocked. Work inside the workspace, or ask the user to turn the sandbox off or add the folder in Settings.]'
    : ''
}

/** For tests. */
export function resetSandboxSupport() {
  support = undefined
}
