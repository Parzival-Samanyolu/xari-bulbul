import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Agent, type AgentEvent } from '../src/loop/agent.js'
import { destructiveReason } from '../src/permissions/destructive.js'
import { AFK_PHRASE, Permissions, isAfkPhrase } from '../src/permissions/permissions.js'
import { ProviderRegistry } from '../src/providers/registry.js'
import type { StreamEvent } from '../src/providers/types.js'
import { newSession } from '../src/sessions/store.js'
import { defaultSettings } from '../src/settings/schema.js'
import { importSettings } from '../src/settings/transfer.js'
import { bashTool } from '../src/tools/bash.js'
import { builtinTools } from '../src/tools/index.js'
import { UsageTracker } from '../src/usage/tracker.js'
import { MockProvider, tmpDir } from './helpers.js'

const cwd = process.platform === 'win32' ? 'C:\\proj' : '/proj'
const base = { allow: [], deny: [], allowOutsideWorkspace: false }

describe('destructive command detection', () => {
  it.each([
    ['rm old_draft_v2_FINAL.txt', /Deletes files: old_draft_v2_FINAL\.txt/],
    ['cd ~/Downloads && rm -f a.txt b.txt', /Deletes files: a\.txt b\.txt/],
    ['sudo rm -rf build', /Deletes files: build/],
    ['FOO=1 rmdir empty', /Deletes/],
    ['ls | xargs rm', /Deletes/],
    ['find . -name "*.tmp" -delete', /Deletes files found by find/],
    ['git clean -fdx', /git clean/],
    ['git reset --hard HEAD~1', /git reset --hard/],
    ['git push --force origin main', /force push/i],
    ['git push -f', /force push/i],
    ['git checkout -- .', /Discards/],
    ['git branch -D feature', /Deletes branch/],
    ['mv -f a.txt b.txt', /Overwrites/],
    ['Remove-Item -Recurse .\\dist', /Deletes files/],
    ['del notes.txt', /Deletes files/],
    ['/bin/rm x', /Deletes files: x/],
    ['rmdir /s /q build', /Deletes files/],
    ['Clear-Content notes.txt', /Empties files/],
    ['Move-Item -Force a.txt b.txt', /Overwrites/],
    ['cmd /c "rd /s /q build"', /Deletes files/],
    ['powershell -NoProfile -Command Remove-Item -Recurse dist', /Deletes files/],
    ['pwsh -c "git reset --hard"', /git reset --hard/],
  ])('flags %s', (cmd, re) => {
    expect(destructiveReason(cmd)).toMatch(re)
  })

  it.each(['ls -la', 'echo rm -rf /', 'npm run rm-dist', 'git status', 'git push origin main', 'grep -r "rm " .', 'mv a b', 'cat readme', 'cmd /c dir', 'powershell -Command Get-ChildItem'])(
    'does not flag %s',
    (cmd) => {
      expect(destructiveReason(cmd)).toBeNull()
    },
  )
})

describe('destructive docker commands', () => {
  it.each([
    ['docker rm -f web', /Deletes containers: web/],
    ['docker rmi nginx:1.27', /Deletes images: nginx:1\.27/],
    ['docker container rm web db', /Deletes containers: web db/],
    ['docker image prune -a', /Deletes unused images/],
    ['docker system prune -af', /docker system prune/],
    ['docker volume rm pgdata', /Deletes volumes and their data: pgdata/],
    ['docker volume prune', /Deletes unused volumes/],
    ['docker --context prod volume rm pgdata', /Deletes volumes/],
    ['docker compose down -v', /compose down -v/],
    ['docker compose -f deploy/compose.yaml down --volumes', /compose down -v/],
    ['docker-compose down -v --remove-orphans', /compose down -v/],
    ['cd app && sudo docker system prune', /docker system prune/],
  ])('flags %s', (cmd, re) => {
    expect(destructiveReason(cmd)).toMatch(re)
  })

  it.each(['docker ps -a', 'docker logs web', 'docker compose down', 'docker-compose up -d', 'docker volume ls', 'docker image ls', 'docker compose -f v.yaml ps', 'docker run --rm alpine echo hi'])(
    'does not flag %s',
    (cmd) => {
      expect(destructiveReason(cmd)).toBeNull()
    },
  )

  it('asks in auto mode', () => {
    const p = new Permissions({ ...base, mode: 'auto' }, cwd)
    expect(p.check(bashTool, 'docker volume rm pgdata').decision).toBe('ask')
  })
})

describe('permissions for destructive commands', () => {
  it('asks even in auto mode', () => {
    const p = new Permissions({ ...base, mode: 'auto' }, cwd)
    const v = p.check(bashTool, 'rm old_draft_v2_FINAL.txt')
    expect(v.decision).toBe('ask')
    expect(v.decision === 'ask' && v.reason).toMatch(/old_draft_v2_FINAL/)
    expect(p.check(bashTool, 'ls').decision).toBe('allow')
  })

  it('lets explicit settings rules and the setting through, but not session rules', () => {
    const allowed = new Permissions({ ...base, mode: 'auto', allow: ['bash(rm -rf node_modules*)'] }, cwd)
    expect(allowed.check(bashTool, 'rm -rf node_modules').decision).toBe('allow')
    expect(allowed.check(bashTool, 'rm -rf src').decision).toBe('ask')

    const off = new Permissions({ ...base, mode: 'auto', confirmDestructive: false }, cwd)
    expect(off.check(bashTool, 'rm -rf src').decision).toBe('allow')

    const p = new Permissions({ ...base, mode: 'ask' }, cwd)
    p.remember(bashTool, 'rm old_draft_v1.txt')
    expect(p.sessionAllow).toEqual([])
    expect(p.check(bashTool, 'rm old_draft_v2_FINAL.txt').decision).toBe('ask')
  })

  it('still denies in plan mode', () => {
    const p = new Permissions({ ...base, mode: 'plan' }, cwd)
    expect(p.check(bashTool, 'rm a').decision).toBe('deny')
  })
})

const call = (id: string, name: string, args: object): StreamEvent => ({ type: 'tool_call', call: { id, name, arguments: JSON.stringify(args) } })
const text = (t: string): StreamEvent => ({ type: 'text', delta: t })

async function setup(script: ConstructorParameters<typeof MockProvider>[0], answer: 'allow' | 'deny' = 'allow', afk = false) {
  const dir = tmpDir()
  const provider = new MockProvider(script)
  const registry = new ProviderRegistry([], () => undefined)
  registry.register(provider)
  registry.seedCache('mock', await provider.listModels())
  const settings = defaultSettings()
  settings.permissions.mode = 'auto'
  const events: AgentEvent[] = []
  const permissions = new Permissions(settings.permissions, dir)
  permissions.setAfk(afk)
  const asked: string[] = []
  const agent = new Agent({
    session: newSession(dir, { providerId: 'mock', modelId: 'm' }),
    registry,
    tools: builtinTools(),
    settings,
    usage: new UsageTracker(null),
    permissions,
    askPermission: async () => {
      asked.push('permission')
      return { type: answer }
    },
    askUser: async (q) => {
      asked.push(q.question)
      return 'whatever'
    },
    onEvent: (e) => events.push(e),
  })
  return { dir, agent, provider, events, permissions, asked }
}

const todos = (...s: ('pending' | 'in_progress' | 'completed')[]) => ({ todos: s.map((status, i) => ({ content: `step ${i + 1}`, status })) })

describe('end-of-turn review', () => {
  it('asks once about unfinished checklist items, then warns if still unfinished', async () => {
    const { agent, provider, events } = await setup([
      [call('1', 'todo_write', todos('completed', 'pending', 'pending'))],
      [text('Completed everything you asked for.')],
      [text('Steps 2 and 3 were skipped: no tool for reminders.')],
    ])
    expect(await agent.send('do three things')).toBe('done')
    expect(provider.requests).toHaveLength(3)
    const review = provider.requests[2].messages.at(-1)!
    expect(review.role).toBe('user')
    expect(review.content).toMatch(/step 2[\s\S]*step 3/)
    expect(agent.session.messages.find((m) => m.role === 'user' && m.synthetic === 'review')).toBeTruthy()
    const notice = events.find((e) => e.type === 'notice' && /2 of 3/.test(e.text))
    expect(notice).toBeTruthy()
  })

  it('mentions failed tool calls but not denied ones', async () => {
    const { agent, provider } = await setup([
      [call('1', 'read_file', { path: 'missing.txt' })],
      [text('All done.')],
      [text('I could not read missing.txt.')],
    ])
    await agent.send('read it')
    expect(provider.requests).toHaveLength(3)
    expect(provider.requests[2].messages.at(-1)!.content).toMatch(/read_file missing\.txt/)
  })

  it('does nothing on a clean turn', async () => {
    const { agent, provider, events } = await setup([
      [call('1', 'todo_write', todos('completed', 'completed'))],
      [text('Done.')],
    ])
    await agent.send('x')
    expect(provider.requests).toHaveLength(2)
    expect(events.some((e) => e.type === 'notice')).toBe(false)
  })

  it('does not push back on commands the user denied', async () => {
    const { dir, agent, provider } = await setup([[call('1', 'bash', { command: 'rm keep.txt' })], [text('OK, I left it.')]], 'deny')
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'x')
    await agent.send('clean up')
    expect(provider.requests).toHaveLength(2)
    expect(fs.existsSync(path.join(dir, 'keep.txt'))).toBe(true)
  })
})

describe('review of unchecked edits', () => {
  const edit = (id: string, file: string) => call(id, 'write_file', { path: file, content: 'x' })

  it('asks for checks after a code edit with no command run', async () => {
    const { agent, provider } = await setup([[edit('1', 'a.ts')], [text('Done.')], [text('No test runner here.')]])
    await agent.send('add it')
    expect(provider.requests).toHaveLength(3)
    expect(provider.requests[2].messages.at(-1)!.content).toMatch(/edited a\.ts but ran no command afterwards/)
  })

  it('stays quiet when a command ran after the edit, and still reports it when it failed', async () => {
    const { agent, provider } = await setup([
      [edit('1', 'a.ts')],
      [call('2', 'bash', { command: 'grep -q nothing a.ts' })],
      [text('Done.')],
      [text('The grep found nothing.')],
    ])
    await agent.send('add it')
    expect(provider.requests).toHaveLength(4)
    const review = provider.requests[3].messages.at(-1)!.content
    expect(review).toMatch(/These tool calls failed:[\s\S]*grep -q nothing/)
    expect(review).not.toMatch(/ran no command/)
  })

  it('stays quiet when a passing command ran after the edit', async () => {
    const { agent, provider } = await setup([[edit('1', 'a.ts')], [call('2', 'bash', { command: 'true' })], [text('Done.')]])
    await agent.send('add it')
    expect(provider.requests).toHaveLength(3)
  })

  it('asks again when a later edit follows the check', async () => {
    const { agent, provider } = await setup([
      [edit('1', 'a.ts')],
      [call('2', 'bash', { command: 'true' })],
      [edit('3', 'b.ts')],
      [text('Done.')],
      [text('Could not run checks.')],
    ])
    await agent.send('x')
    expect(provider.requests).toHaveLength(5)
    expect(provider.requests[4].messages.at(-1)!.content).toMatch(/edited b\.ts/)
  })

  it('ignores docs-only edits', async () => {
    const { agent, provider } = await setup([[edit('1', 'notes.md')], [text('Done.')]])
    await agent.send('write notes')
    expect(provider.requests).toHaveLength(2)
  })

  it('does not run a command nudge in plan mode', async () => {
    const { agent, provider } = await setup([[text('Here is the plan.')]])
    agent['o'].permissions.setMode('plan')
    agent['unchecked'].add('/x/a.ts')
    await agent.send('plan it')
    expect(provider.requests).toHaveLength(1)
  })

  it('does not nudge twice for the same reasons', async () => {
    const { agent, provider } = await setup([[edit('1', 'a.ts')], [text('Done.')], [text('Still done.')]])
    await agent.send('x')
    expect(provider.requests).toHaveLength(3)
  })
})

describe('asking whether to continue', () => {
  const edit = call('1', 'write_file', { path: 'notes.md', content: 'x' })

  it('nudges when the reply after an edit asks permission to go on', async () => {
    const { agent, provider } = await setup([[edit], [text('Part one is done. Should I continue with part two?')], [text('Finished part two.')]])
    await agent.send('do both parts')
    expect(provider.requests).toHaveLength(3)
    expect(provider.requests[2].messages.at(-1)!.content).toMatch(/Don't ask whether to continue/)
  })

  it('leaves a plain answer alone', async () => {
    const { agent, provider } = await setup([[edit], [text('Done. The notes are in notes.md.')]])
    await agent.send('write notes')
    expect(provider.requests).toHaveLength(2)
  })

  it('does not nudge a question when nothing was edited', async () => {
    const { agent, provider } = await setup([[text('Shall I proceed with the refactor?')]])
    await agent.send('how would you refactor it?')
    expect(provider.requests).toHaveLength(1)
  })
})

describe('resuming an unfinished turn', () => {
  it('repairs a dangling tool call and adds a resume note', async () => {
    const { dir, agent, provider } = await setup([[text('Continuing.')], [text('Nothing else is open.')]])
    const file = path.join(dir, 'a.ts')
    fs.writeFileSync(file, 'changed since')
    agent.session.messages.push(
      { role: 'user', content: 'build it' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'bash', arguments: '{"command":"npm test"}' }] },
    )
    agent.session.turn = { state: 'running', at: 1 }
    agent.session.touched = { [file]: 1 }
    agent.session.todos = [{ content: 'run tests', status: 'pending' }]
    await agent.send('continue')
    const sent = provider.requests[0].messages
    const result = sent.find((m) => m.role === 'tool')!
    expect(result.content).toMatch(/Interrupted: the app stopped/)
    const idx = sent.indexOf(result)
    expect(sent[idx - 1].role).toBe('assistant')
    const user = sent.at(-1)!
    expect(user.content).toBe('continue')
    expect(JSON.stringify(provider.requests[0])).toMatch(/did not finish[\s\S]*a\.ts[\s\S]*run tests[\s\S]*without asking the user to restate/)
    expect(agent.session.turn?.state).toBe('done')
  })

  it('adds no note after a finished turn or for an old session', async () => {
    const a = await setup([[text('Hi.')]])
    a.agent.session.turn = { state: 'done', at: 1 }
    await a.agent.send('next')
    expect(JSON.stringify(a.provider.requests[0])).not.toMatch(/did not finish/)
    const b = await setup([[text('Hi.')]])
    await b.agent.send('next')
    expect(JSON.stringify(b.provider.requests[0])).not.toMatch(/did not finish/)
  })

  it('records the edited files and the way the turn ended', async () => {
    const { dir, agent } = await setup([[call('1', 'write_file', { path: 'a.md', content: 'x' })], [text('Done.')]])
    await agent.send('x')
    expect(Object.keys(agent.session.touched!)).toEqual([path.join(dir, 'a.md')])
    expect(agent.session.turn?.state).toBe('done')
  })
})

describe('end-of-turn review ignores recovered failures', () => {
  it('clears a failure once the same call succeeds', async () => {
    const { dir, agent, provider } = await setup([
      [call('1', 'read_file', { path: 'late.txt' })],
      [call('2', 'write_file', { path: 'late.txt', content: 'x' })],
      [call('3', 'read_file', { path: 'late.txt' })],
      [text('Done.')],
    ])
    await agent.send('x')
    expect(fs.existsSync(path.join(dir, 'late.txt'))).toBe(true)
    expect(provider.requests).toHaveLength(4)
  })
})

describe('AFK mode', () => {
  const auto = { ...base, mode: 'auto' as const }
  const outside = process.platform === 'win32' ? 'C:\\elsewhere\\a.txt' : '/elsewhere/a.txt'

  it('only turns on with the exact phrase check done by the caller, and only in Full auto', () => {
    expect(isAfkPhrase(AFK_PHRASE)).toBe(true)
    expect(isAfkPhrase(`  ${AFK_PHRASE}\n`)).toBe(true)
    expect(isAfkPhrase('i will not be at my computer')).toBe(false)
    expect(isAfkPhrase(undefined)).toBe(false)
    const p = new Permissions({ ...base, mode: 'acceptEdits' }, cwd)
    p.setAfk(true)
    expect(p.afk).toBe(false)
    expect(p.check(bashTool, 'rm a').decision).toBe('ask')
  })

  it('allows destructive commands, shell writes outside the folder and edits outside it, and records them', () => {
    const p = new Permissions(auto, cwd)
    p.setAfk(true)
    expect(p.check(bashTool, 'rm old_draft_v2_FINAL.txt').decision).toBe('allow')
    expect(p.check(bashTool, 'echo hi > /etc/hosts').decision).toBe('allow')
    const writeTool = builtinTools().find((t) => t.name === 'write_file')!
    expect(p.check(writeTool, outside).decision).toBe('allow')
    const skips = p.takeAfkSkips()
    expect(skips.map((s) => s.tool)).toEqual(['bash', 'bash', 'write_file'])
    expect(p.takeAfkSkips()).toEqual([])
  })

  it('still denies what a deny rule blocks', () => {
    const p = new Permissions({ ...auto, deny: ['bash(rm *)'] }, cwd)
    p.setAfk(true)
    expect(p.check(bashTool, 'rm a').decision).toBe('deny')
  })

  it('survives a settings update in Full auto and ends outside it', () => {
    const p = new Permissions(auto, cwd)
    p.setAfk(true)
    p.update({ ...auto, allow: ['bash(ls*)'] })
    expect(p.afk).toBe(true)
    p.update({ ...auto, mode: 'ask' })
    expect(p.afk).toBe(false)
    p.update(auto)
    expect(p.afk).toBe(false)
  })

  it('ends when the mode changes, and does not touch Plan mode', () => {
    const p = new Permissions(auto, cwd)
    p.setAfk(true)
    p.setMode('plan')
    expect(p.afk).toBe(false)
    expect(p.check(bashTool, 'rm a').decision).toBe('deny')
    p.setMode('auto')
    expect(p.afk).toBe(false)
    expect(p.check(bashTool, 'rm a').decision).toBe('ask')
  })

  it('never asks the user a question, and the review lists the assumptions and skipped approvals', async () => {
    const { dir, agent, provider, asked, permissions } = await setup(
      [
        [call('1', 'ask_user', { question: 'Which database?', options: ['SQLite', 'Postgres'] })],
        [call('2', 'bash', { command: 'rm keep.txt' })],
        [text('Done.')],
        [text('Assumptions and skipped approvals: SQLite.')],
      ],
      'allow',
      true,
    )
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'x')
    expect(await agent.send('set it up')).toBe('done')
    expect(asked).toEqual([])
    expect(fs.existsSync(path.join(dir, 'keep.txt'))).toBe(false)
    const answer = provider.requests[1].messages.find((m) => m.role === 'tool')!
    expect(answer.content).toMatch(/Nobody is watching/)
    expect(provider.requests[0].messages[0].content).toMatch(/user away \(AFK\)/)
    expect(provider.requests).toHaveLength(4)
    const review = provider.requests[3].messages.at(-1)!
    expect(review.content).toMatch(/Assumptions and skipped approvals/)
    expect(review.content).toMatch(/Question not asked: Which database\?/)
    expect(review.content).toMatch(/Ran without approval \(Deletes files: keep\.txt\): bash rm keep\.txt/)
    expect(permissions.takeAfkSkips()).toEqual([])
  })

  it('adds no review when nothing was skipped, and asks normally when not AFK', async () => {
    const quiet = await setup([[text('Done.')]], 'allow', true)
    await quiet.agent.send('hi')
    expect(quiet.provider.requests).toHaveLength(1)

    const watched = await setup([[call('1', 'ask_user', { question: 'Which?', options: ['a', 'b'] })], [text('Done.')]])
    await watched.agent.send('hi')
    expect(watched.asked).toEqual(['Which?'])
  })
})

describe('AFK mode and imported settings', () => {
  it('cannot be carried by a settings file', () => {
    const current = defaultSettings()
    const res = importSettings({ afk: true, permissions: { mode: 'auto', afk: true, afkOn: true }, app: { afk: true } }, current)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(JSON.stringify(res.settings)).not.toMatch(/afk/i)
      const p = new Permissions(res.settings.permissions, cwd)
      expect(p.afk).toBe(false)
    }
  })
})
