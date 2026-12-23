import { useLayoutEffect, useRef, type RefObject } from 'react'
import { ArrowUp } from 'lucide-react'
import type { Draft } from './canvas-mentions'
import { useMentionPicker, type MentionSource } from './mention-picker'
import { message } from './workspace'
import './chat-composer.css'

export type ComposerState = Draft & { pending?: boolean; error?: string }

type ComposerProps = MentionSource & {
  input?: RefObject<HTMLTextAreaElement | null>
  excludeNodeId?: string
  state?: ComposerState
  change: (state: ComposerState, accepted?: string) => void
  send?: (draft: Draft) => void
  steerId?: string
}

export function ChatComposer({ input, excludeNodeId, state, change, send, steerId, ...source }: ComposerProps) {
  const ownInput = useRef<HTMLTextAreaElement>(null)
  const ref = input ?? ownInput
  const draft: ComposerState = state ?? { text: '', mentions: [] }
  const { field, list } = useMentionPicker({
    source, draft, update: change, submit, excludeNodeId, readOnly: draft.pending,
  })
  const label = send ? 'Send message' : 'Steer agent'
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
      // Follow the inspector's composer only if it was visible before inserting the response.
      const textarea = ref.current
      const panel = textarea?.closest('aside')?.getBoundingClientRect()
      if (textarea && panel) {
        const bounds = textarea.getBoundingClientRect()
        follow.current = bounds.top < panel.bottom && bounds.bottom > panel.top
      }
      if (error !== undefined) change({ ...draft, error })
      else change({ text: '', mentions: [] }, draft.text.trim())
    }
  }

  return (
    <>
      {draft.error && <div className="output composer-error" role="alert">{draft.error}</div>}
      <form className="chat-composer" onSubmit={event => { event.preventDefault(); void submit() }}>
        <textarea ref={ref} aria-label="Message" placeholder="Message" rows={1} {...field} />
        {list}
        <button className="run" title={label} aria-label={label} disabled={disabled}>
          {send ? <ArrowUp /> : 'Steer'}
        </button>
      </form>
    </>
  )
}
