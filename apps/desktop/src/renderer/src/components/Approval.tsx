import { useEffect, useRef, useState } from 'react'
import type { PermissionAnswer, PermissionRequest } from '../../../shared/ipc'
import { useT } from '../lib/i18n'
import { rich } from '../lib/rich'

interface Props {
  request: PermissionRequest
  onAnswer: (a: PermissionAnswer) => void
}

/**
 * Inline approval, shown inside the tool card it's about so the chat and diff stay visible.
 * Keys: Enter allows once, Shift+Enter allows for the session, Esc denies (handled in App).
 */
export function Approval({ request, onAnswer }: Props) {
  const { t } = useT()
  const [note, setNote] = useState('')
  const allowRef = useRef<HTMLButtonElement>(null)
  const input = request.input as Record<string, unknown>

  useEffect(() => {
    // No scrolling: the chat follows new output only while pinned to the bottom, and leaves a reader's place alone.
    allowRef.current?.focus({ preventScroll: true })
  }, [])

  const deny = () => onAnswer({ type: 'deny', feedback: note.trim() || undefined })
  // Destructive commands come without a rule to remember: they can only be allowed once.
  const oneTime = !request.suggestedRule

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && e.shiftKey && !oneTime) {
      e.preventDefault()
      onAnswer({ type: 'allowAlways' })
    }
  }

  return (
    <div className={`approval${oneTime ? ' destructive' : ''}`} role="group" aria-label={t('chat.approval.group', { tool: request.tool })} onKeyDown={onKeyDown}>
      <Preview tool={request.tool} input={input} subject={request.subject} />
      <div className="approval-q">
        <span>
          {request.reason} <b>{t('chat.approval.allowIt')}</b>
        </span>
      </div>
      <div className="approval-actions">
        <button ref={allowRef} className="btn primary" onClick={() => onAnswer({ type: 'allow' })}>
          {t('common.allow')} <kbd>↵</kbd>
        </button>
        {!oneTime && (
          <button className="btn" onClick={() => onAnswer({ type: 'allowAlways' })}>
            {rich(t('chat.approval.allowSession'), { rule: <code>{request.suggestedRule}</code> })} <kbd>⇧↵</kbd>
          </button>
        )}
        <button className="btn danger" onClick={deny}>
          {note.trim() ? t('chat.approval.denyNote') : t('common.deny')} <kbd>Esc</kbd>
        </button>
      </div>
      <input
        className="approval-note"
        value={note}
        aria-label={t('chat.approval.noteLabel')}
        placeholder={t('chat.approval.notePlaceholder')}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            e.stopPropagation()
            deny()
          }
        }}
      />
    </div>
  )
}

function Preview({ tool, input, subject }: { tool: string; input: Record<string, unknown>; subject: string }) {
  const { t } = useT()
  if (tool === 'bash') return <pre className="approval-preview cmd">$ {String(input.command)}</pre>
  if (tool === 'edit_file')
    return (
      <pre className="approval-preview diff" aria-label={t('chat.approval.proposed', { file: subject })}
>
        {String(input.old_string)
          .split('\n')
          .map((l, i) => (
            <div key={`o${i}`} className="d-del">
              -{l}
            </div>
          ))}
        {String(input.new_string)
          .split('\n')
          .map((l, i) => (
            <div key={`n${i}`} className="d-add">
              +{l}
            </div>
          ))}
      </pre>
    )
  if (tool === 'write_file') return <pre className="approval-preview">{String(input.content).slice(0, 4000)}</pre>
  return <pre className="approval-preview">{JSON.stringify(input, null, 2)}</pre>
}
