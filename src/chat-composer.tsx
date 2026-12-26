import { useLayoutEffect, useRef, type ReactNode, type RefObject, type TextareaHTMLAttributes } from 'react'
import { ArrowUp, CornerDownLeft } from 'lucide-react'
import type { Draft } from './canvas-mentions'
import { useMentionPicker, type MentionSource } from './mention-picker'
import { message } from './workspace'
import './chat-composer.css'

export type ComposerState = Draft & { pending?: boolean; error?: string }

type MessageFieldProps = {
  action: 'Send message' | 'Steer' | 'Send answer'
  disabled: boolean
  input?: RefObject<HTMLTextAreaElement | null>
  field?: TextareaHTMLAttributes<HTMLTextAreaElement>
  list?: ReactNode
}

export function MessageField({ action, disabled, input, field, list }: MessageFieldProps) {
  const composing = useRef(false)
  const compact = action === 'Send message'
  const label = action === 'Steer' ? 'Steer agent' : action
  const placeholder = action === 'Send answer' ? 'Custom answer' : 'Message'
  const button = (
    <button className="run" type="submit" title={label} aria-label={label} disabled={disabled}
      onClick={event => { if (event.detail > 1) event.preventDefault() }}>
      {compact ? <ArrowUp /> : <>{action}<CornerDownLeft /></>}
    </button>
  )

  return (
    <div className={compact ? 'compact-field' : 'message-field'}
      onCompositionStart={() => { composing.current = true }}
      onCompositionEnd={() => { composing.current = false }}
      onKeyDown={event => {
        // Let the mention picker handle Enter first when an option is highlighted.
        if (event.defaultPrevented || event.key !== 'Enter' || event.shiftKey ||
          composing.current || event.nativeEvent.isComposing) return
        if (event.repeat) event.preventDefault()
        else if (event.target instanceof HTMLTextAreaElement) {
          event.preventDefault()
          if (!disabled) event.target.form?.requestSubmit()
        }
      }}>
      {field && <textarea ref={input} aria-label={placeholder} placeholder={placeholder} rows={1} autoComplete="off" {...field} />}
      {list}
      {compact ? button : <div className="message-actions">{button}</div>}
    </div>
  )
}

type ComposerProps = MentionSource & {
  input?: RefObject<HTMLTextAreaElement | null>
  excludeNodeId?: string
  state?: ComposerState
  change: (state: ComposerState) => void
  send?: (draft: Draft) => void
  steerId?: string
}

export function ChatComposer({ input, excludeNodeId, state, change, send, steerId, ...source }: ComposerProps) {
  const ownInput = useRef<HTMLTextAreaElement>(null)
  const ref = input ?? ownInput
  const draft: ComposerState = state ?? { text: '', mentions: [] }
  const { field, list } = useMentionPicker({
    source, draft, update: change, excludeNodeId, readOnly: draft.pending,
  })
  const disabled = draft.pending || !draft.text.trim() || (!send && !steerId)

  const follow = useRef(false)
  useLayoutEffect(() => {
    if (follow.current && ref.current === document.activeElement) {
      ref.current?.form?.scrollIntoView({ block: 'nearest' })
    }
    follow.current = false
  }, [state, ref])

  async function submit() {
    if (disabled) return
    ref.current?.focus()
    if (send) {
      send(draft)
      change({ text: '', mentions: [] })
    } else if (steerId) {
      change({ ...draft, pending: true, error: undefined })
      let error
      try {
        await window.graphit.steer(steerId, draft.text, draft.mentions)
      } catch (e) {
        error = message(e)
      }
      // Keep a visible inspector composer in view when its draft changes.
      const textarea = ref.current
      const panel = textarea?.closest('aside')?.getBoundingClientRect()
      if (textarea && panel) {
        const bounds = textarea.getBoundingClientRect()
        follow.current = bounds.top < panel.bottom && bounds.bottom > panel.top
      }
      if (error !== undefined) change({ ...draft, error })
      else change({ text: '', mentions: [] })
    }
  }

  return (
    <>
      {draft.error && <div className="output composer-error" role="alert">{draft.error}</div>}
      <form className={send ? 'chat-composer' : 'chat-composer steer'}
        onSubmit={event => { event.preventDefault(); void submit() }}>
        <MessageField action={send ? 'Send message' : 'Steer'} disabled={disabled} input={ref} field={field} list={list} />
      </form>
    </>
  )
}
