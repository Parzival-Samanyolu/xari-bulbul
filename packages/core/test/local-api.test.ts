import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LocalApi, LocalApiError, localApiDescriptorPath, localApiEndpoint, restrictFileToCurrentUser, scrubLocalApiEnv, type LocalApiDescriptor, type LocalApiOptions } from '../src/host/local-api.js'
import { LiveSettingsError, patchLiveSettings, readLiveSettings } from '../src/settings/live.js'
import { parseSettings, type Settings } from '../src/settings/schema.js'
import { tmpDir } from './helpers.js'

const posix = process.platform !== 'win32'
const apis: LocalApi[] = []
const dirs: string[] = []

function dataDir() {
  const d = tmpDir()
  dirs.push(d)
  return d
}

afterEach(async () => {
  for (const a of apis.splice(0)) await a.stop()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

interface Reply {
  status: number
  headers: http.IncomingHttpHeaders
  body: any
  raw: string
}

function request(d: LocalApiDescriptor, method: string, url: string, opts: { token?: string | null; body?: string | Buffer; headers?: Record<string, string> } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...opts.headers }
    if (opts.token !== null) headers.Authorization = `Bearer ${opts.token ?? d.token}`
    const req = http.request({ socketPath: d.path, method, path: url, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let body: any
        try {
          body = JSON.parse(raw)
        } catch {
          body = undefined
        }
        resolve({ status: res.statusCode!, headers: res.headers, body, raw })
      })
    })
    req.on('error', reject)
    req.end(opts.body)
  })
}

const patchJson = (d: LocalApiDescriptor, body: unknown, headers: Record<string, string> = { 'Content-Type': 'application/json' }) => request(d, 'PATCH', '/v1/settings', { body: JSON.stringify(body), headers })

/** An API over real live-settings logic, so the tests cover what the app wires up. */
async function start(over: Partial<LocalApiOptions> = {}, dir = dataDir()) {
  let settings: Settings = parseSettings({})
  const calls: unknown[] = []
  const api = new LocalApi({
    dataDir: dir,
    handlers: {
      getLiveSettings: () => readLiveSettings(settings),
      updateLiveSettings: (patch) => {
        calls.push(patch)
        settings = patchLiveSettings(settings, patch)
        return { huge: 'app state that must never be sent', apiKey: 'sk-secret' }
      },
    },
    ...over,
  })
  apis.push(api)
  const d = await api.start()
  return { api, d, dir, calls, settings: () => settings }
}

describe('local API', () => {
  it('reads and patches live settings over the socket', async () => {
    const { d, settings } = await start()
    const got = await request(d, 'GET', '/v1/settings')
    expect(got.status).toBe(200)
    expect(got.body.settings.appearance.theme).toBe('system')
    expect(got.headers['cache-control']).toBe('no-store')

    const r = await patchJson(d, { appearance: { theme: 'dark' } })
    expect(r.status).toBe(200)
    expect(r.body.settings.appearance.theme).toBe('dark')
    expect(settings().appearance.theme).toBe('dark')
  })

  it('answers a patch with the allowlisted settings only, never what the handler returned', async () => {
    const { d } = await start()
    const r = await patchJson(d, { appearance: { theme: 'dark' } })
    expect(r.status).toBe(200)
    expect(Object.keys(r.body)).toEqual(['settings'])
    expect(Object.keys(r.body.settings).sort()).toEqual(['app', 'appearance', 'botOptions', 'bots', 'models', 'usage'])
    expect(r.raw).not.toContain('huge')
    expect(r.raw).not.toContain('sk-secret')
  })

  it('answers a bad patch with 400 and changes nothing', async () => {
    const { d, settings } = await start()
    const r = await patchJson(d, { permissions: { mode: 'auto' } })
    expect(r.status).toBe(400)
    expect(r.body.error.code).toBe('invalid_settings')
    expect(r.body.error.message).toContain('permissions')
    expect(settings().permissions.mode).not.toBe('auto')
  })

  it('maps errors: LocalApiError keeps its status, unknown errors are 500 without their message', async () => {
    let boom: unknown = new LocalApiError(409, 'busy', 'Busy right now.')
    const api = new LocalApi({
      dataDir: dataDir(),
      handlers: {
        getLiveSettings: () => ({}),
        updateLiveSettings: () => {
          throw boom
        },
      },
    })
    apis.push(api)
    const d = await api.start()
    const a = await patchJson(d, { x: 1 })
    expect(a.status).toBe(409)
    expect(a.body.error).toEqual({ code: 'busy', message: 'Busy right now.' })

    boom = new Error('secret path /Users/someone/.ssh failed')
    const b = await patchJson(d, { x: 1 })
    expect(b.status).toBe(500)
    expect(b.raw).not.toContain('.ssh')

    boom = new LiveSettingsError(['bots.0.name: too long'])
    const c = await patchJson(d, { x: 1 })
    expect(c.status).toBe(400)
    expect(c.body.error.message).toContain('bots.0.name: too long')
  })

  describe('authentication', () => {
    it('rejects missing, wrong and malformed tokens', async () => {
      const { d } = await start()
      for (const token of [null, 'nope', d.token.slice(0, -1), `${d.token}x`, '']) {
        const r = await request(d, 'GET', '/v1/settings', { token })
        expect(r.status, String(token)).toBe(401)
        expect(r.headers['www-authenticate']).toBe('Bearer')
        expect(r.raw).not.toContain(d.token)
      }
      const basic = await request(d, 'GET', '/v1/settings', { token: null, headers: { Authorization: `Basic ${d.token}` } })
      expect(basic.status).toBe(401)
      // Unknown paths are not revealed to callers without a token.
      expect((await request(d, 'GET', '/v1/other', { token: null })).status).toBe(401)
    })

    it('does not call the handlers before authentication', async () => {
      const { d, calls } = await start()
      await request(d, 'PATCH', '/v1/settings', { token: 'wrong', body: '{"appearance":{"theme":"dark"}}', headers: { 'Content-Type': 'application/json' } })
      expect(calls).toHaveLength(0)
    })

    it('refuses requests that look like they came from a browser, even with the token', async () => {
      const { d } = await start()
      for (const headers of [{ Origin: 'http://evil.example' }, { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Mode': 'cors' }] as Record<string, string>[]) {
        const r = await request(d, 'GET', '/v1/settings', { headers })
        expect(r.status).toBe(403)
      }
    })

    it('slows guessing down: after repeated failures even the right token waits', async () => {
      const { d } = await start()
      for (let i = 0; i < 20; i++) expect((await request(d, 'GET', '/v1/settings', { token: `guess${i}` })).status).toBe(401)
      const r = await request(d, 'GET', '/v1/settings')
      expect(r.status).toBe(429)
      expect(r.headers['retry-after']).toBe('60')
    })

    it('uses a new random token for each run, and nothing puts it in the environment', async () => {
      const dir = dataDir()
      const one = await start({}, dir)
      await one.api.stop()
      const two = await start({}, dir)
      expect(two.d.token).not.toBe(one.d.token)
      expect(two.d.token.length).toBeGreaterThanOrEqual(43)
      expect(Object.values(process.env).some((v) => v?.includes(two.d.token))).toBe(false)
      expect((await request(one.d, 'GET', '/v1/settings')).status).toBe(401)
    })

    it.skipIf(!posix)('is not visible to a child process', async () => {
      const { d } = await start()
      const out = execFileSync('/bin/sh', ['-c', 'env; ls -l /proc/self/fd 2>/dev/null; true'], { encoding: 'utf8' })
      expect(out).not.toContain(d.token)
      // Only stdio reaches the child: no descriptor of it is a socket, so the listening one is not inherited.
      const script = "const fs=require('fs');let n=0;for(let fd=3;fd<64;fd++){try{if(fs.fstatSync(fd).isSocket())n++}catch{}}console.log('sockets='+n)"
      expect(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' }).trim()).toBe('sockets=0')
    })
  })

  describe('request limits', () => {
    it('rejects other methods, paths and content types', async () => {
      const { d, calls } = await start()
      const del = await request(d, 'DELETE', '/v1/settings')
      expect(del.status).toBe(405)
      expect(del.headers.allow).toBe('GET, PATCH')
      expect((await request(d, 'GET', '/v1/other')).status).toBe(404)
      expect((await request(d, 'GET', '/v1/settings/../x')).status).toBe(404)
      expect((await patchJson(d, { appearance: {} }, { 'Content-Type': 'text/plain' })).status).toBe(415)
      expect((await request(d, 'PATCH', '/v1/settings', { body: '{}' })).status).toBe(415)
      expect(calls).toHaveLength(0)
    })

    it('rejects bodies that are not a JSON object', async () => {
      const { d, calls } = await start()
      const json = { 'Content-Type': 'application/json' }
      const bad = await request(d, 'PATCH', '/v1/settings', { body: '{"a":', headers: json })
      expect(bad.status).toBe(400)
      expect(bad.body.error.code).toBe('invalid_json')
      for (const body of ['[]', 'null', '"x"', '7']) {
        const r = await request(d, 'PATCH', '/v1/settings', { body, headers: json })
        expect(r.status, body).toBe(400)
        expect(r.body.error.code).toBe('invalid_patch')
      }
      const utf8 = await request(d, 'PATCH', '/v1/settings', { body: Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), headers: json })
      expect(utf8.status).toBe(400)
      expect(utf8.body.error.code).toBe('invalid_json')
      const deep = await request(d, 'PATCH', '/v1/settings', { body: '{"a":'.repeat(20000) + '1' + '}'.repeat(20000), headers: json })
      expect(deep.status).toBe(400)
      expect(deep.body.error.code).toBe('invalid_patch')
      expect(calls).toHaveLength(0)
    })

    it('rejects a prototype-polluting body through the live-settings check', async () => {
      const { d } = await start()
      const r = await request(d, 'PATCH', '/v1/settings', { body: '{"app":{"__proto__":{"x":1}}}', headers: { 'Content-Type': 'application/json' } })
      expect(r.status).toBe(400)
      expect(({} as any).x).toBeUndefined()
    })

    it('answers 413 for a body over the limit, declared or streamed', async () => {
      const { d, calls } = await start({ maxBodyBytes: 1024 })
      const big = JSON.stringify({ appearance: { theme: 'x'.repeat(5000) } })
      const declared = await request(d, 'PATCH', '/v1/settings', { body: big, headers: { 'Content-Type': 'application/json' } })
      expect(declared.status).toBe(413)

      // No Content-Length: sent in chunks.
      const chunked = await new Promise<number>((resolve, reject) => {
        const req = http.request({ socketPath: d.path, method: 'PATCH', path: '/v1/settings', headers: { Authorization: `Bearer ${d.token}`, 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' } }, (res) => {
          res.resume()
          resolve(res.statusCode!)
        })
        req.on('error', reject)
        req.write('{"a":"' + 'x'.repeat(2000))
        req.write('x'.repeat(2000))
        req.end('"}')
      })
      expect(chunked).toBe(413)
      expect(calls).toHaveLength(0)
    })

    it('drops a connection that sends an oversized header or garbage', async () => {
      const { d } = await start()
      const reply = await new Promise<string>((resolve) => {
        const s = net.connect(d.path)
        let out = ''
        s.on('data', (c) => (out += c))
        s.on('close', () => resolve(out))
        s.on('error', () => resolve(out))
        s.write(`GET /v1/settings HTTP/1.1\r\nAuthorization: Bearer ${'a'.repeat(20000)}\r\n\r\n`)
      })
      expect(reply).not.toContain('200 OK')
      expect(reply).not.toContain(d.token)
      const garbage = await new Promise<string>((resolve) => {
        const s = net.connect(d.path)
        let out = ''
        s.on('data', (c) => (out += c))
        s.on('close', () => resolve(out))
        s.on('error', () => resolve(out))
        s.write('\x00\x01 not http\r\n\r\n')
      })
      expect(garbage).not.toContain('200 OK')
    })

    it('answers 504 when the app does not answer in time', async () => {
      const api = new LocalApi({ dataDir: dataDir(), handlerTimeoutMs: 50, handlers: { getLiveSettings: () => new Promise(() => {}), updateLiveSettings: () => {} } })
      apis.push(api)
      const d = await api.start()
      expect((await request(d, 'GET', '/v1/settings')).status).toBe(504)
    })

    it('applies concurrent patches one at a time, in order', async () => {
      const order: string[] = []
      const api = new LocalApi({
        dataDir: dataDir(),
        handlers: {
          getLiveSettings: () => ({}),
          updateLiveSettings: async (p) => {
            const id = (p as { id: string }).id
            order.push(`start ${id}`)
            await new Promise((r) => setTimeout(r, id === 'a' ? 40 : 1))
            order.push(`end ${id}`)
          },
        },
      })
      apis.push(api)
      const d = await api.start()
      const first = patchJson(d, { id: 'a' })
      await new Promise((r) => setTimeout(r, 10))
      const second = patchJson(d, { id: 'b' })
      await Promise.all([first, second])
      expect(order).toEqual(['start a', 'end a', 'start b', 'end b'])
    })

    it('limits simultaneous connections', async () => {
      const { d } = await start()
      const idle = Array.from({ length: 8 }, () => net.connect(d.path))
      await Promise.all(idle.map((s) => new Promise((r) => s.once('connect', r))))
      const extra = net.connect(d.path)
      const closed = await new Promise<boolean>((resolve) => {
        extra.on('close', () => resolve(true))
        extra.on('error', () => resolve(true))
        setTimeout(() => resolve(false), 1000)
      })
      expect(closed).toBe(true)
      for (const s of idle) s.destroy()
    })
  })

  describe('files and permissions', () => {
    it.skipIf(!posix)('keeps the socket, its folder and the descriptor private', async () => {
      const { d, dir } = await start()
      const mode = (p: string) => fs.statSync(p).mode & 0o777
      expect(fs.statSync(d.path).isSocket()).toBe(true)
      expect(mode(d.path)).toBe(0o600)
      expect(mode(path.dirname(d.path))).toBe(0o700)
      const file = localApiDescriptorPath(dir)
      expect(mode(file)).toBe(0o600)
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
      expect(saved).toMatchObject({ version: 1, transport: 'unix-socket', path: d.path, token: d.token, pid: process.pid })
    })

    it.skipIf(!posix)('tightens a folder that was left open to others', async () => {
      const dir = dataDir()
      const ep = localApiEndpoint(dir)
      fs.mkdirSync(path.dirname(ep.path), { recursive: true, mode: 0o755 })
      fs.chmodSync(path.dirname(ep.path), 0o755)
      const { d } = await start({}, dir)
      expect(fs.statSync(path.dirname(d.path)).mode & 0o077).toBe(0)
    })

    it.skipIf(!posix)('falls back to a short private folder in /tmp when the data folder path is too long', async () => {
      const long = path.join(dataDir(), 'x'.repeat(90))
      const ep = localApiEndpoint(long)
      expect(Buffer.byteLength(ep.path)).toBeLessThan(100)
      expect(ep.path.startsWith('/tmp/xb-')).toBe(true)
      const { d } = await start({}, long)
      expect((await request(d, 'GET', '/v1/settings')).status).toBe(200)
      await apis[apis.length - 1].stop()
      fs.rmSync(path.dirname(d.path), { recursive: true, force: true })
    })

    it('uses a named pipe on Windows', () => {
      const ep = localApiEndpoint('C:\\Users\\a\\AppData\\Roaming\\Xarı Bülbül', 'win32')
      expect(ep.transport).toBe('named-pipe')
      expect(ep.path).toMatch(/^\\\\\.\\pipe\\xari-bulbul-api-[0-9a-f]{16}$/)
      expect(ep.dir).toBeUndefined()
    })

    it('removes the socket and descriptor when it stops, and no longer accepts connections', async () => {
      const { api, d, dir } = await start()
      await api.stop()
      if (posix) expect(fs.existsSync(d.path)).toBe(false)
      expect(fs.existsSync(localApiDescriptorPath(dir))).toBe(false)
      expect(api.running).toBe(false)
      await expect(request(d, 'GET', '/v1/settings')).rejects.toThrow()
    })

    it.skipIf(!posix)('replaces a socket left by a crashed run, but never deletes other files', async () => {
      const dir = dataDir()
      const ep = localApiEndpoint(dir)
      fs.mkdirSync(path.dirname(ep.path), { recursive: true, mode: 0o700 })
      // A process that is killed leaves its socket file behind.
      const child = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(ep.path)},()=>console.log('up'))`], { stdio: ['ignore', 'pipe', 'inherit'] })
      await new Promise((r) => child.stdout.once('data', r))
      child.kill('SIGKILL')
      await new Promise((r) => child.once('exit', r))
      expect(fs.statSync(ep.path).isSocket()).toBe(true)
      const { d } = await start({}, dir)
      expect((await request(d, 'GET', '/v1/settings')).status).toBe(200)
      await apis[apis.length - 1].stop()

      fs.writeFileSync(ep.path, 'precious')
      const api = new LocalApi({ dataDir: dir, handlers: { getLiveSettings: () => ({}), updateLiveSettings: () => {} } })
      await expect(api.start()).rejects.toThrow(/not a socket/)
      expect(fs.readFileSync(ep.path, 'utf8')).toBe('precious')
      expect(fs.existsSync(localApiDescriptorPath(dir))).toBe(false)
    })

    it('refuses to start twice, also when the starts overlap', async () => {
      const { api } = await start()
      await expect(api.start()).rejects.toThrow(/already running/)
      const second = new LocalApi({ dataDir: dataDir(), handlers: { getLiveSettings: () => ({}), updateLiveSettings: () => {} } })
      apis.push(second)
      const results = await Promise.allSettled([second.start(), second.start()])
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    })

    it.skipIf(!posix)('does not take over a socket that another run still serves', async () => {
      const first = await start()
      await expect(new LocalApi({ dataDir: first.dir, handlers: { getLiveSettings: () => ({}), updateLiveSettings: () => {} } }).start()).rejects.toThrow(/already running/)
      expect((await request(first.d, 'GET', '/v1/settings')).status).toBe(200)
      expect(JSON.parse(fs.readFileSync(localApiDescriptorPath(first.dir), 'utf8')).token).toBe(first.d.token)
    })

    it('does not start, or leave a descriptor or listener behind, when the descriptor cannot be protected', async () => {
      const dir = dataDir()
      const ep = localApiEndpoint(dir)
      const api = new LocalApi({
        dataDir: dir,
        restrictFile: () => {
          throw new Error('icacls failed')
        },
        handlers: { getLiveSettings: () => ({}), updateLiveSettings: () => {} },
      })
      await expect(api.start()).rejects.toThrow(/icacls failed/)
      expect(api.running).toBe(false)
      expect(fs.readdirSync(dir).filter((f) => f.startsWith('local-api.json'))).toEqual([])
      if (posix) expect(fs.existsSync(ep.path)).toBe(false)
      await expect(new Promise((resolve, reject) => net.connect(ep.path).once('connect', resolve).once('error', reject))).rejects.toThrow()
    })

    it('protects the descriptor before the token is written into it', async () => {
      const dir = dataDir()
      const seen: string[] = []
      const { d } = await start({
        restrictFile: (file) => {
          seen.push(fs.readFileSync(file, 'utf8'))
          expect(path.dirname(file)).toBe(dir)
        },
      }, dir)
      expect(seen).toEqual([''])
      expect(JSON.parse(fs.readFileSync(localApiDescriptorPath(dir), 'utf8')).token).toBe(d.token)
    })

    it('replaces an old descriptor atomically and keeps no temp file', async () => {
      const dir = dataDir()
      fs.writeFileSync(localApiDescriptorPath(dir), '{"stale":true}')
      const { d } = await start({}, dir)
      expect(JSON.parse(fs.readFileSync(localApiDescriptorPath(dir), 'utf8')).token).toBe(d.token)
      expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
    })
  })

  describe('Windows descriptor ACL', () => {
    it('drops inherited entries and grants only the current user SID, with fixed system paths', () => {
      const calls: { cmd: string; args: string[] }[] = []
      const run = ((cmd: string, args: string[]) => {
        calls.push({ cmd, args })
        return cmd.endsWith('whoami.exe') ? '"DESKTOP\\me","S-1-5-21-1-2-3-1001"\r\n' : ''
      }) as unknown as Parameters<typeof restrictFileToCurrentUser>[1]
      restrictFileToCurrentUser('C:\\data\\local-api.json.1.tmp', run)
      expect(calls).toHaveLength(2)
      expect(calls[0].cmd).toMatch(/^[A-Za-z]:\\.*\\System32\\whoami\.exe$/)
      expect(calls[1].cmd).toMatch(/\\System32\\icacls\.exe$/)
      expect(calls[1].args).toEqual(['C:\\data\\local-api.json.1.tmp', '/inheritance:r', '/grant:r', '*S-1-5-21-1-2-3-1001:(F)'])
    })

    it('fails closed when the user or the ACL change cannot be determined', () => {
      const noSid = (() => 'garbage') as unknown as Parameters<typeof restrictFileToCurrentUser>[1]
      expect(() => restrictFileToCurrentUser('f', noSid)).toThrow(/current user/)
      const icaclsFails = ((cmd: string) => {
        if (cmd.endsWith('icacls.exe')) throw new Error('Access is denied')
        return '"a\\b","S-1-5-21-9"'
      }) as unknown as Parameters<typeof restrictFileToCurrentUser>[1]
      expect(() => restrictFileToCurrentUser('f', icaclsFails)).toThrow(/denied/)
    })
  })

  it('scrubs HARNESS_LOCAL_API variables from the environment', () => {
    const env: NodeJS.ProcessEnv = { HARNESS_LOCAL_API: '1', HARNESS_LOCAL_API_TOKEN: 'x', PATH: '/bin', HARNESS_DATA_DIR: '/tmp/x' }
    scrubLocalApiEnv(env)
    expect(env).toEqual({ PATH: '/bin', HARNESS_DATA_DIR: '/tmp/x' })
  })
})
