import { z } from 'zod'
import { sandboxCommand, sandboxHint, sandboxSupport, writableRoots } from './sandbox.js'
import { resolveShell } from './shell.js'
import { runShell } from './spawn.js'
import { defineTool, truncate } from './types.js'

export const bashTool = defineTool({
  name: 'bash',
  description: [
    'Run a shell command in the workspace folder and return its combined output and exit code.',
    '- Each call starts a fresh shell in the workspace folder: `cd` does not carry over. Use absolute paths, or change directory within the same call.',
    '- Do not use it to read, search or edit files: read_file, grep, glob and edit_file are faster, safer and shown better to the user.',
    '- Avoid interactive commands (editors, pagers, prompts); they hang until the timeout. Pass flags like --yes or CI=1 where needed.',
    '- Commands run in the shell named under Environment; write them for that shell. Quote paths that contain spaces, and chain dependent steps so a failure stops the rest.',
    '- Long-running processes (dev servers, watchers) go in the background with run_in_background; then check them with bash_output and stop them with kill_job.',
    '- The default timeout is set in Settings; raise it with timeout_sec for slow builds or test suites.',
    '- Never run destructive commands (rm -rf, git reset --hard, force push) unless the user asked; they always need the user\'s approval.',
    '- Commit only when the user asks. Never change git config, skip hooks, or force push unless explicitly told to.',
  ].join('\n'),
  input: z.object({
    command: z.string().describe('The command to run'),
    timeout_sec: z.number().int().min(1).max(3600).optional().describe('Timeout in seconds (not milliseconds), up to 3600; overrides the default from Settings'),
    run_in_background: z.boolean().optional().describe('Start the command and return a job id at once; read its output later with bash_output'),
  }),
  kind: 'exec',
  readOnly: false,
  subject: (i) => i.command,
  execute(input, ctx) {
    const shell = resolveShell(ctx.shell)
    const env = { ...process.env, TERM: 'dumb', NO_COLOR: '1', GIT_PAGER: 'cat', PAGER: 'cat' }
    let roots: string[] | undefined
    if (ctx.sandbox) {
      const s = sandboxSupport()
      // Fail closed: the user asked for the sandbox, so never run unconfined.
      if (!s.ok) return Promise.resolve({ content: `The sandbox is on but can't run here: ${s.reason}. The command was not run. Ask the user to fix this or turn the sandbox off in Settings.`, isError: true })
      roots = writableRoots(ctx.cwd, ctx.sandbox.writable)
    }
    if (input.run_in_background) {
      if (!ctx.jobs) return Promise.resolve({ content: 'Background jobs are not available here.', isError: true })
      const run = roots ? sandboxCommand(shell.cmd, shell.args(input.command), roots) : { cmd: shell.cmd, args: shell.args(input.command) }
      const job = ctx.jobs.start(input.command, { ...run, cwd: ctx.cwd, env })
      return Promise.resolve({ content: `Started in the background as ${job.id}. Check it with bash_output, stop it with kill_job.` })
    }
    const timeoutMs = (input.timeout_sec ?? ctx.bashTimeoutSec) * 1000
    return runShell(input.command, {
      shell: ctx.shell,
      cwd: ctx.cwd,
      env,
      timeoutMs,
      signal: ctx.signal,
      onData: ctx.progress,
      // Cap memory: keep at most 4x the output budget, the tail matters most.
      maxChars: ctx.toolOutputMaxChars * 4,
      sandbox: roots,
    }).then((r) => {
      if (r.error) return { content: `Failed to start shell: ${r.error.message}`, isError: true }
      const text = truncate(r.out.trimEnd(), ctx.toolOutputMaxChars)
      const note =
        r.killedFor === 'timeout'
          ? `\n[killed after ${timeoutMs / 1000}s timeout]`
          : r.killedFor === 'abort'
            ? '\n[interrupted by user]'
            : ''
      const hint = roots && r.code !== 0 ? sandboxHint(r.out) : ''
      return {
        content: `${text || '(no output)'}${note}\n[exit code: ${r.code ?? 'killed'}]${hint}`,
        isError: r.code !== 0,
      }
    })
  },
})

export const bashOutputTool = defineTool({
  name: 'bash_output',
  description:
    'Read new output from a background job started with bash run_in_background, plus whether it is still running. ' +
    'Each call returns only what was printed since the previous call. Without job_id, lists all jobs.',
  input: z.object({ job_id: z.string().optional().describe('The id returned when the job started, e.g. "job1"') }),
  kind: 'other',
  readOnly: true,
  subject: (i) => i.job_id ?? 'all jobs',
  async execute(input, ctx) {
    if (!ctx.jobs) return { content: 'Background jobs are not available here.', isError: true }
    if (!input.job_id) {
      const all = ctx.jobs.list()
      if (!all.length) return { content: 'No background jobs.' }
      return { content: all.map((j) => `${j.id}  ${j.done ? `exited ${j.exitCode ?? 'killed'}` : 'running'}  ${j.command}`).join('\n') }
    }
    const job = ctx.jobs.get(input.job_id)
    if (!job) return { content: `No job ${input.job_id}.`, isError: true }
    const out = truncate(ctx.jobs.takeNew(job).trimEnd(), ctx.toolOutputMaxChars)
    const status = job.done ? `[exited with code ${job.exitCode ?? 'killed'}]` : `[running for ${Math.round((Date.now() - job.startedAt) / 1000)}s]`
    return { content: `${out || '(no new output)'}\n${status}` }
  },
})

export const killJobTool = defineTool({
  name: 'kill_job',
  description: 'Stop a background job started with bash run_in_background (the whole process tree is killed).',
  input: z.object({ job_id: z.string() }),
  kind: 'other',
  readOnly: true,
  subject: (i) => i.job_id,
  async execute(input, ctx) {
    if (!ctx.jobs) return { content: 'Background jobs are not available here.', isError: true }
    if (!ctx.jobs.get(input.job_id)) return { content: `No job ${input.job_id}.`, isError: true }
    return { content: ctx.jobs.kill(input.job_id) ? `Stopped ${input.job_id}.` : `${input.job_id} had already finished.` }
  },
})
