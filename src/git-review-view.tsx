import { Fragment, useMemo, useState } from 'react'
import { Check, CircleCheck, MessageSquare, X } from 'lucide-react'
import { diffLines } from './git-diff-lines'
import type { GitReview, GitReviewAction } from './git-types'
import { message } from './workspace'

function LineComment({ disabled, save, cancel }: {
  disabled: boolean; save: (text: string) => void; cancel: () => void
}) {
  const [text, setText] = useState('')
  return (
    <form className="git-comment" onSubmit={event => {
      event.preventDefault()
      if (!disabled && text.trim()) save(text)
    }} onKeyDown={event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
      event.preventDefault()
      cancel()
    }}>
      <textarea autoFocus aria-label="Line comment" readOnly={disabled}
        value={text} onChange={event => setText(event.target.value)} />
      <button type="button" onClick={cancel}>Cancel</button>
      <button type="submit" className="run" disabled={disabled || !text.trim()}>Save comment</button>
    </form>
  )
}

type ReviewProps = {
  initial: GitReview
  saving: boolean
  apply: (action: GitReviewAction) => Promise<GitReview>
}

export function GitReviewView({ initial, saving, apply }: ReviewProps) {
  const [review, setReview] = useState(initial)
  const [selected, setSelected] = useState<string[]>([])
  const [commenting, setCommenting] = useState<number>()
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState('')
  const { diff, changes, comments, revision, conflict } = review
  const lines = useMemo(() => diffLines(diff), [diff])
  const notes = new Map<number, string[]>()
  for (const { line, text } of comments) {
    if (!notes.has(line)) notes.set(line, [])
    notes.get(line)!.push(text)
  }

  async function submit(action: GitReviewAction) {
    try {
      const next = await apply(action)
      setReview(next)
      setCommenting(undefined)
      if (action.kind !== 'comment' || next.revision !== revision) setSelected([])
    } catch (e) {
      setError(message(e))
      setSelected([])
    } finally {
      setConfirming(false)
    }
  }

  const locked = saving || !!error
  const disabled = locked || commenting !== undefined || !selected.length
  let index = 0
  return <>
    {(error || conflict) && <div role="alert">{error || conflict}</div>}
    {!!changes.length && !conflict && (
      <div className="git-review" role="group" aria-label="Review without staging">
        {confirming ? <>
          <strong>Revert the selected changes in the working tree?</strong>
          <button type="button" disabled={saving} onClick={() => setConfirming(false)}>Cancel</button>
          <button type="button" className="reject" disabled={disabled}
            onClick={() => submit({ kind: 'reject', revision, ids: selected })}>Confirm rejection</button>
        </> : <>
          <strong>Review without staging</strong>
          <button type="button" className="accept" disabled={disabled} title="Keep the selected changes in the working tree"
            onClick={() => submit({ kind: 'accept', revision, ids: selected })}><Check />Accept</button>
          <button type="button" className="reject" disabled={disabled} title="Revert the selected changes in the working tree"
            onClick={() => setConfirming(true)}><X />Reject</button>
        </>}
      </div>
    )}
    {!diff ? <div role="status">No diff</div> : (
      <div className="git-diff" tabIndex={0} aria-busy={saving}>
        {lines.map(({ text, before, after }, line) => {
          if (!text && line === lines.length - 1) return null
          if (changes[index]?.end === line) index++
          const change = changes[index]?.start <= line ? changes[index] : undefined
          const checked = !!change && selected.includes(change.id)
          const choice = (change?.accepted ? 'Accepted' : 'Select') + ' change ' + (index + 1)
          const label = 'Comment on ' + (after === undefined ? 'old line ' + before : 'new line ' + after)
          const kind = text.startsWith('+') ? 'added' : text.startsWith('-') ? 'removed' : text.startsWith('@@') ? 'hunk' : ''
          return <Fragment key={line}>
            <div className={'git-row ' + kind}>
              {(before !== undefined || after !== undefined) && (
                <div className="git-gutter">
                  {!!changes.length && (
                    <span className={'git-choice' + (change?.accepted ? ' accepted' : checked ? ' selected' : change ? ' pending' : '')}>
                      {change?.start === line && (change.accepted
                        ? <span role="img" aria-label={choice} title={choice}><CircleCheck /></span>
                        : <input type="checkbox" aria-label={choice} title={choice} checked={checked}
                            disabled={locked || confirming || !!conflict}
                            onChange={() => setSelected(checked ? selected.filter(id => id !== change.id) : [...selected, change.id])} />)}
                    </span>
                  )}
                  <button type="button" title={label} aria-label={label}
                    disabled={locked || confirming || commenting !== undefined}
                    onClick={() => setCommenting(line)}><span>{before}</span><span>{after}</span></button>
                </div>
              )}
              <span className="git-source">{text}</span>
            </div>
            {notes.get(line)?.map((note, i) => (
              <div className="git-comment" key={i}><MessageSquare /><span>{note}</span></div>
            ))}
            {commenting === line && (
              <LineComment disabled={locked} cancel={() => setCommenting(undefined)}
                save={text => submit({ kind: 'comment', line, text, revision })} />
            )}
          </Fragment>
        })}
      </div>
    )}
  </>
}
