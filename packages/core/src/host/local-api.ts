// Opt-in local control transport: a small HTTP/1.1 API on a user-private Unix socket (macOS, Linux)
// or a named pipe (Windows), never a TCP port, so web pages cannot reach it. Every request needs
// the bearer token of this run. The token lives in memory and in a 0600 descriptor file; it is
// never put into process.env, so shells, MCP servers and other child processes do not inherit it.

import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'

/** A failure with an HTTP status and a code a client can switch on. Its message is sent to the client as is. */
export class LocalApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'LocalApiError'
  }
}

export interface LocalApiHandlers {
  getLiveSettings(): unknown | Promise<unknown>
  /** Applies the patch. Whatever it returns is ignored: the reply is always a fresh `getLiveSettings()`. */
  updateLiveSettings(patch: unknown): unknown | Promise<unknown>
}

export interface LocalApiOptions {
  dataDir: string
  handlers: LocalApiHandlers
  platform?: NodeJS.Platform
  /** For tests: the endpoint to listen on instead of the default one. */
  endpoint?: string
  maxBodyBytes?: number
  handlerTimeoutMs?: number
  /** Makes the descriptor file readable by this user only. Defaults to an ACL change on Windows and nothing elsewhere (the 0600 mode does it). A throw aborts the start. */
  restrictFile?: (file: string) => void
  /** Called for problems worth a log line. Never receives tokens or request bodies. */
  log?: (level: 'info' | 'warn' | 'error', message: string) => void
}

export interface LocalApiDescriptor {
  version: 1
  transport: 'unix-socket' | 'named-pipe'
  /** Socket path or pipe name. */
  path: string
  token: string
  pid: number
  startedAt: string
}

export const LOCAL_API_FILE = 'local-api.json'
export const LOCAL_API_MAX_BODY = 256 * 1024
const HANDLER_TIMEOUT_MS = 30_000
const MAX_CONNECTIONS = 8
const AUTH_FAIL_LIMIT = 20
const AUTH_FAIL_WINDOW_MS = 60_000
/** sun_path holds 104 bytes on macOS and 108 on Linux; stay below both with room for the NUL. */
const MAX_SOCKET_PATH = 100

const sha = (s: string) => crypto.createHash('sha256').update(s).digest()
const short = (s: string, n: number) => sha(s).toString('hex').slice(0, n)

/** Where the descriptor (token, endpoint) is written for clients to read. */
export function localApiDescriptorPath(dataDir: string): string {
  return path.join(dataDir, LOCAL_API_FILE)
}

/**
 * The endpoint for a data folder. On POSIX it is a socket inside a private folder under the data
 * folder; when that path is too long for a socket it moves to a private folder in /tmp.
 */
export function localApiEndpoint(dataDir: string, platform: NodeJS.Platform = process.platform, uid = process.getuid?.() ?? 0): { transport: LocalApiDescriptor['transport']; path: string; dir?: string } {
  if (platform === 'win32') return { transport: 'named-pipe', path: `\\\\.\\pipe\\xari-bulbul-api-${short(path.resolve(dataDir), 16)}` }
  let dir = path.join(dataDir, 'api')
  if (Buffer.byteLength(path.join(dir, 'local.sock')) > MAX_SOCKET_PATH) dir = path.join('/tmp', `xb-${uid}-${short(path.resolve(dataDir), 10)}`)
  return { transport: 'unix-socket', path: path.join(dir, 'local.sock'), dir }
}

/** Creates `dir` as a private folder, or refuses if it is a link, someone else's, or reachable by others. */
function ensurePrivateDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = fs.lstatSync(dir)
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder`)
  const uid = process.getuid?.()
  if (uid !== undefined && st.uid !== uid) throw new Error(`${dir} belongs to another user`)
  if (st.mode & 0o077) {
    fs.chmodSync(dir, 0o700)
    if (fs.lstatSync(dir).mode & 0o077) throw new Error(`${dir} cannot be made private`)
  }
}

/** True unless nothing is listening on the socket (the connection was refused or the file vanished). */
function socketInUse(file: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(file)
    const done = (v: boolean) => {
      s.destroy()
      resolve(v)
    }
    s.setTimeout(1_000, () => done(true))
    s.once('connect', () => done(true))
    s.once('error', (e: NodeJS.ErrnoException) => done(e.code !== 'ECONNREFUSED' && e.code !== 'ENOENT'))
  })
}

/** Deletes a leftover socket from a run that did not shut down; leaves anything else, and a socket another run still serves, alone. */
async function removeStaleSocket(file: string) {
  let st: fs.Stats
  try {
    st = fs.lstatSync(file)
  } catch {
    return
  }
  const uid = process.getuid?.()
  if (!st.isSocket() || (uid !== undefined && st.uid !== uid)) throw new Error(`${file} exists and is not a socket of this user`)
  if (await socketInUse(file)) throw new Error('The local API is already running for this data folder.')
  fs.unlinkSync(file)
}

/**
 * Windows: the mode passed to open() does nothing, so the file would inherit the folder's ACL
 * (often readable by other accounts when HARNESS_DATA_DIR is outside the profile). Drops the
 * inherited entries and grants full control to the current user's SID only. Throws if either step fails.
 */
export function restrictFileToCurrentUser(file: string, run: typeof execFileSync = execFileSync): void {
  const system32 = path.win32.join(process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows', 'System32')
  const who = String(run(path.win32.join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 }))
  const sid = /"(S-1-[0-9-]+)"\s*$/m.exec(who)?.[1]
  if (!sid) throw new Error('Could not find the current user to restrict the local API file to.')
  run(path.win32.join(system32, 'icacls.exe'), [file, '/inheritance:r', '/grant:r', `*${sid}:(F)`], { stdio: 'ignore', windowsHide: true, timeout: 10_000 })
}

/** A patch is a small settings object; anything this deep is not one, and walking it could overflow the stack. */
const MAX_PATCH_DEPTH = 16
function tooDeep(v: unknown, depth = 0): boolean {
  if (!v || typeof v !== 'object') return false
  if (depth >= MAX_PATCH_DEPTH) return true
  for (const c of Object.values(v)) if (tooDeep(c, depth + 1)) return true
  return false
}

function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  })
  res.end(text)
}

const fail = (res: http.ServerResponse, status: number, code: string, message: string, headers?: Record<string, string>) => send(res, status, { error: { code, message } }, headers)

/** Reads the body up to `limit` bytes; rejects with 413 past it without buffering the rest. */
function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let done = false
    const finish = (err?: Error) => {
      if (done) return
      done = true
      if (err) reject(err)
      else resolve(Buffer.concat(chunks))
    }
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > limit) {
        chunks.length = 0
        finish(new LocalApiError(413, 'body_too_large', `The request body is over ${limit} bytes.`))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => finish())
    req.on('error', () => finish(new LocalApiError(400, 'bad_request', 'The request could not be read.')))
    req.on('aborted', () => finish(new LocalApiError(400, 'bad_request', 'The request was cut off.')))
  })
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new LocalApiError(504, 'timeout', 'The app took too long to answer.')), ms)
  })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

/** Problems a client can fix: validation errors (zod or live-settings issues, AppError) and explicit LocalApiErrors. */
function clientProblem(e: unknown): LocalApiError | undefined {
  if (e instanceof LocalApiError) return e
  if (!e || typeof e !== 'object') return undefined
  const err = e as { name?: unknown; issues?: unknown; message?: unknown }
  if (Array.isArray(err.issues)) {
    const detail = err.issues
      .slice(0, 20)
      .map((i: string | { path?: unknown[]; message?: unknown }) => (typeof i === 'string' ? i.slice(0, 200) : `${Array.isArray(i?.path) ? i.path.join('.') : ''}: ${String(i?.message ?? 'invalid').slice(0, 200)}`))
      .join('; ')
    return new LocalApiError(400, 'invalid_settings', `The settings were rejected: ${detail}`)
  }
  if (err.name === 'AppError') return new LocalApiError(400, 'invalid_settings', String(err.message ?? 'The settings were rejected.').slice(0, 500))
  return undefined
}

export class LocalApi {
  private server: http.Server | null = null
  private descriptor: LocalApiDescriptor | null = null
  private tokenDigest: Buffer | null = null
  private failures: number[] = []
  /** Updates run one at a time, in arrival order. */
  private queue: Promise<unknown> = Promise.resolve()
  private readonly platform: NodeJS.Platform
  private readonly maxBody: number
  private readonly handlerTimeout: number
  private starting = false

  constructor(private readonly opts: LocalApiOptions) {
    this.platform = opts.platform ?? process.platform
    this.maxBody = opts.maxBodyBytes ?? LOCAL_API_MAX_BODY
    this.handlerTimeout = opts.handlerTimeoutMs ?? HANDLER_TIMEOUT_MS
  }

  get running(): boolean {
    return this.server !== null
  }

  /** The endpoint while running. */
  get endpoint(): string | null {
    return this.descriptor?.path ?? null
  }

  async start(): Promise<LocalApiDescriptor> {
    if (this.server || this.starting) throw new Error('The local API is already running.')
    this.starting = true
    try {
      return await this.startServer()
    } finally {
      this.starting = false
    }
  }

  private async startServer(): Promise<LocalApiDescriptor> {
    const win = this.platform === 'win32'
    const ep = this.opts.endpoint
      ? { transport: win ? ('named-pipe' as const) : ('unix-socket' as const), path: this.opts.endpoint, dir: win ? undefined : path.dirname(this.opts.endpoint) }
      : localApiEndpoint(this.opts.dataDir, this.platform)
    if (ep.dir) {
      ensurePrivateDir(ep.dir)
      await removeStaleSocket(ep.path)
    }
    const token = crypto.randomBytes(32).toString('base64url')
    const server = http.createServer({ maxHeaderSize: 8 * 1024, headersTimeout: 5_000, requestTimeout: 15_000, keepAliveTimeout: 5_000 }, (req, res) => {
      this.handle(req, res).catch((e) => {
        this.opts.log?.('error', `local API: ${e instanceof Error ? e.message : String(e)}`)
        if (!res.headersSent) fail(res, 500, 'internal_error', 'The app could not handle this request.')
        else res.destroy()
      })
    })
    server.maxConnections = MAX_CONNECTIONS
    server.maxRequestsPerSocket = 100
    server.on('clientError', (_e, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      else socket.destroy()
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(ep.path, () => {
        server.off('error', reject)
        resolve()
      })
    })
    server.on('error', (e) => this.opts.log?.('error', `local API: ${e.message}`))
    const descriptor: LocalApiDescriptor = { version: 1, transport: ep.transport, path: ep.path, token, pid: process.pid, startedAt: new Date().toISOString() }
    try {
      if (ep.dir) fs.chmodSync(ep.path, 0o600)
      this.writeDescriptor(descriptor)
    } catch (e) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
      if (ep.dir) fs.rmSync(ep.path, { force: true })
      throw e
    }
    this.server = server
    this.descriptor = descriptor
    this.tokenDigest = sha(token)
    this.opts.log?.('info', `local API listening on ${ep.transport}`)
    return descriptor
  }

  async stop(): Promise<void> {
    const server = this.server
    const d = this.descriptor
    this.server = null
    this.descriptor = null
    this.tokenDigest = null
    if (!server || !d) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    if (d.transport === 'unix-socket') fs.rmSync(d.path, { force: true })
    const file = localApiDescriptorPath(this.opts.dataDir)
    try {
      if ((JSON.parse(fs.readFileSync(file, 'utf8')) as LocalApiDescriptor).token === d.token) fs.rmSync(file, { force: true })
    } catch {
      /* already gone */
    }
  }

  /** Writes the descriptor so it is never visible half-written or readable by others: an empty private file first, then the token, then an atomic rename. */
  private writeDescriptor(d: LocalApiDescriptor) {
    fs.mkdirSync(this.opts.dataDir, { recursive: true })
    const target = localApiDescriptorPath(this.opts.dataDir)
    const tmp = `${target}.${process.pid}.tmp`
    const restrict = this.opts.restrictFile ?? (this.platform === 'win32' ? restrictFileToCurrentUser : undefined)
    fs.rmSync(tmp, { force: true })
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600)
      try {
        restrict?.(tmp)
        fs.writeSync(fd, JSON.stringify(d, null, 2))
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      try {
        fs.renameSync(tmp, target)
      } catch (e) {
        // Windows will not replace a file another process holds open, or one that is read-only.
        if (this.platform !== 'win32') throw e
        fs.rmSync(target, { force: true })
        fs.renameSync(tmp, target)
      }
    } catch (e) {
      fs.rmSync(tmp, { force: true })
      throw e
    }
  }

  private authorized(req: http.IncomingMessage): boolean {
    const m = /^Bearer ([A-Za-z0-9._~+/=-]{1,256})$/.exec(String(req.headers.authorization ?? ''))
    if (!m || !this.tokenDigest) return false
    return crypto.timingSafeEqual(sha(m[1]), this.tokenDigest)
  }

  private throttled(): boolean {
    const now = Date.now()
    this.failures = this.failures.filter((t) => now - t < AUTH_FAIL_WINDOW_MS)
    return this.failures.length >= AUTH_FAIL_LIMIT
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    // Browsers send these on cross-site requests; this API's clients never do.
    if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined || req.headers['sec-fetch-mode'] !== undefined) {
      return fail(res, 403, 'forbidden', 'Browser requests are not accepted.')
    }
    if (this.throttled()) return fail(res, 429, 'too_many_attempts', 'Too many failed attempts. Try again in a minute.', { 'Retry-After': '60' })
    if (!this.authorized(req)) {
      this.failures.push(Date.now())
      return fail(res, 401, 'unauthorized', 'A valid bearer token is required.', { 'WWW-Authenticate': 'Bearer' })
    }

    let pathname: string
    try {
      pathname = new URL(req.url ?? '/', 'http://local').pathname
    } catch {
      return fail(res, 400, 'bad_request', 'The request path is not valid.')
    }
    if (pathname !== '/v1/settings') return fail(res, 404, 'not_found', 'No such endpoint.')

    const { handlers } = this.opts
    if (req.method === 'GET') {
      try {
        return send(res, 200, { settings: await withTimeout(Promise.resolve().then(() => handlers.getLiveSettings()), this.handlerTimeout) })
      } catch (e) {
        return this.failure(res, e)
      }
    }
    if (req.method !== 'PATCH') return fail(res, 405, 'method_not_allowed', 'Use GET or PATCH.', { Allow: 'GET, PATCH' })

    if (!/^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] ?? ''))) return fail(res, 415, 'unsupported_media_type', 'Send the patch as application/json.')
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > this.maxBody) {
      res.setHeader('Connection', 'close')
      return fail(res, 413, 'body_too_large', `The request body is over ${this.maxBody} bytes.`)
    }
    let patch: unknown
    try {
      const bytes = await readBody(req, this.maxBody)
      try {
        patch = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      } catch {
        return fail(res, 400, 'invalid_json', 'The body is not valid JSON.')
      }
    } catch (e) {
      if (e instanceof LocalApiError && e.status === 413) res.setHeader('Connection', 'close')
      return this.failure(res, e)
    }
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return fail(res, 400, 'invalid_patch', 'The patch must be a JSON object.')
    if (tooDeep(patch)) return fail(res, 400, 'invalid_patch', 'The patch is nested too deeply.')

    const run = this.queue.then(async () => {
      await handlers.updateLiveSettings(patch)
      return { settings: await handlers.getLiveSettings() }
    })
    this.queue = run.catch(() => {})
    try {
      const out = await withTimeout(run, this.handlerTimeout)
      send(res, 200, { settings: out.settings })
    } catch (e) {
      this.failure(res, e)
    }
  }

  private failure(res: http.ServerResponse, e: unknown) {
    const known = clientProblem(e)
    if (known) return fail(res, known.status, known.code, known.message)
    this.opts.log?.('error', `local API handler failed: ${e instanceof Error ? e.message.slice(0, 300) : 'unknown error'}`)
    fail(res, 500, 'internal_error', 'The app could not handle this request.')
  }
}

/** Removes variables that would hand local API settings (or a token, if one was ever put there) to child processes. */
export function scrubLocalApiEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const k of Object.keys(env)) if (/^HARNESS_LOCAL_API/i.test(k)) delete env[k]
}
