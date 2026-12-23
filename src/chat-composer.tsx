import { useState, type RefObject } from 'react'
import { ArrowUp } from 'lucide-react'
import type { Draft } from './canvas-mentions'
import { useMentionPicker, type MentionSource } from './mention-picker'
import './chat-composer.css'

type ComposerProps = MentionSource & {
  input?: RefObject<HTMLTextAreaElement | null>
  waiting: boolean
  send: (draft: Draft) => void
}

export function ChatComposer({ input, waiting, send, ...source }: ComposerProps) {
  const [draft, setDraft] = useState<Draft>({ text: '', mentions: [] })
  const { field, list } = useMentionPicker({ source, draft, update: setDraft, submit })

  function submit() {
    if (!draft.text.trim() || waiting) return
    send(draft)
    setDraft({ text: '', mentions: [] })
  }

  return (
    <form onSubmit={event => { event.preventDefault(); submit() }}>
      {list}
      <textarea ref={input} aria-label="Message" placeholder="Message" rows={1} {...field} />
      <button className="run" title="Send message" aria-label="Send message" disabled={waiting || !draft.text.trim()}>
        <ArrowUp />
      </button>
    </form>
  )
}
