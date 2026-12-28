import { Fragment, useMemo, useState } from 'react'
import { Check, CircleCheck, MessageSquare, X } from 'lucide-react'
import { diffLines } from './git-diff-lines'
import type { GitReview, GitReviewAction, GitStageAction } from './git-types'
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
  review: GitReview
  saving: boolean
  staged: boolean
  stage: (action: GitStageAction) => Promise<void>
  apply: (action: GitReviewAction) => Promise<void>
}

export function GitReviewView({ review, saving, staged, stage, apply }: ReviewProps) {
  const [picks, setSelected] = useState<string[]>([])
  const [commenting, setCommenting] = useState<number>()
  const [confirmRevision, setConfirmRevision] = useState<string>()
  const [error, setError] = useState('')
  const { diff, changes, comments, revision, conflict, staging } = review
  const confirming = confirmRevision === revision
  const selected = picks.filter(id => changes.some(change => change.id === id && !change.accepted))
  const lines = useMemo(() => diffLines(diff), [diff])
  const hunks = useMemo(() => new Map(staging?.hunks.map((line, i) => [line, i + 1])), [staging])
  const notes = new Map<number, string[]>()
  for (const { line, text } of comments) {
    if (!notes.has(line)) notes.set(line, [])
    notes.get(line)!.push(text)
  }

  async function submit(action: GitReviewAction) {
    try {
      await apply(action)
      setCommenting(undefined)
      setSelected([])
    } catch (e) {
      setError(message(e))
      setSelected([])
    } finally {
      setConfirmRevision(undefined)
    }
  }

  const locked = saving || !!error
  const disabled = locked || commenting !== undefined || !selected.length
  function stageButton(hunk?: number) {
    const label = (staged ? 'Unstage' : 'Stage') + (hunk === undefined ? ' file' : ' hunk')
    const action: GitStageAction = { kind: staged ? 'unstage' : 'stage', revision }
    if (hunk !== undefined) action.hunk = hunk
    return <button type="button" className="git-stage" disabled={locked || confirming || commenting !== undefined}
      aria-label={hunk === undefined ? label : label + ' ' + hunks.get(hunk)}
      onClick={() => stage(action).catch(e => setError(message(e)))}>{label}</button>
  }

  let index = 0
  return <>
    {error ? <div role="alert">{error}</div> : conflict && !(staged && staging) && (
      <div role={staging ? 'note' : 'alert'}>{conflict}</div>
    )}
    {!!changes.length && !conflict && (
      <div className="git-review" role="group" aria-label="Review without staging">
        {confirming ? <>
          <strong>Revert the selected changes in the working tree?</strong>
          <button type="button" disabled={saving} onClick={() => setConfirmRevision(undefined)}>Cancel</button>
          <button type="button" className="reject" disabled={disabled}
            onClick={() => submit({ kind: 'reject', revision, ids: selected })}>Confirm rejection</button>
        </> : <>
          <strong>Review without staging</strong>
          <button type="button" className="accept" disabled={disabled} title="Keep the selected changes in the working tree"
            onClick={() => submit({ kind: 'accept', revision, ids: selected })}><Check />Accept</button>
          <button type="button" className="reject" disabled={disabled} title="Revert the selected changes in the working tree"
            onClick={() => setConfirmRevision(revision)}><X />Reject</button>
        </>}
      </div>
    )}
    {!diff ? <div role="status">No diff{staging && stageButton()}</div> : (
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
              {line === 0 && staging && stageButton()}
              {hunks.has(line) && stageButton(line)}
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
