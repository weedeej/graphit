import { createContext, useContext, useLayoutEffect, useRef, type RefObject } from 'react'
import { ZoomIn } from 'lucide-react'
import type { CodexPrompt } from './codex-request'

export const RevealQuestions = createContext<(() => void) | undefined>(undefined)

export function QuestionOverview({ prompt, form }: {
  prompt: CodexPrompt
  form: RefObject<HTMLFormElement | null>
}) {
  const reveal = useContext(RevealQuestions)
  const selected = useRef<number | undefined>(undefined)
  useLayoutEffect(() => {
    if (reveal || selected.current === undefined || !form.current) return
    // Structured requests name each field by index. A single question uses
    // the choice buttons or composer instead. Keep approvals on their title.
    const field = form.current.elements.namedItem(String(selected.current))
    const target = field instanceof HTMLElement ? field :
      form.current.querySelector<HTMLElement>('.answer-choice:enabled, textarea, h3[tabindex]')
    selected.current = undefined
    // Show the question with the focused control whenever both fit.
    const label = target?.closest('label') ?? form.current.querySelector('h3')
    label?.scrollIntoView({ block: 'start' })
    target?.focus()
  }, [reveal, form])

  if (!reveal) return null
  const questions = prompt.fields?.length ? prompt.fields : [{ label: prompt.title }]
  return questions.map(({ label }, index) => (
    <button key={index} type="button" className="reveal-question" title={label} aria-label={'Zoom to answer ' + label}
      onKeyDown={event => event.stopPropagation()}
      onClick={() => {
        selected.current = index
        reveal()
      }}>
      <span>{label}</span><ZoomIn />
    </button>
  ))
}
