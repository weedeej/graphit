import { memo, useEffect, useMemo, useState, type ReactNode } from 'react'
import { RefreshCw } from 'lucide-react'
import type { GitCommitPreview, GitCommitRequest, GitRepository, GitTarget } from './git-types'
import { message } from './workspace'

type StagedFile = GitCommitPreview['files'][number]

// Keep the exact preview text, including newlines, when coloring the patch.
const CommitDiff = memo(function CommitDiff({ diff }: { diff: string }) {
  return (
    <pre role="region" aria-label="Commit diff" tabIndex={0}>
      {diff.split(/(?<=\n)/).map((line, i) => {
        const kind = line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : line.startsWith('@@') ? 'hunk' : ''
        return kind ? <span key={i} className={kind}>{line}</span> : line
      })}
    </pre>
  )
})

type CommitProps = {
  target: GitTarget
  repo: GitRepository
  initialDraft?: string
  cancel: () => void
  refresh: (draft: string) => void
  committed: () => void
  children: ReactNode
}

export function GitCommitView({ target, repo, initialDraft, cancel, refresh, committed, children }: CommitProps) {
  const { root, branch, head } = repo
  // Keep a focused draft when the index changes. Picks and previews belong
  // only to the repository snapshot they were reviewed against.
  const [selection, setSelection] = useState<{ repo: GitRepository; request: GitCommitRequest }>()
  const request = useMemo<GitCommitRequest>(() =>
    selection?.repo === repo ? selection.request : { root, branch, head, picks: [] }, [selection, repo])
  const [available, setAvailable] = useState<{ repo: GitRepository; files: StagedFile[] }>()
  const files = available?.repo === repo ? available.files : undefined
  const [result, setResult] = useState<{ request: GitCommitRequest; preview?: GitCommitPreview; error?: string }>()
  const [draft, setDraft] = useState(initialDraft ?? '')
  const [commitError, setCommitError] = useState('')
  const [saving, setSaving] = useState(false)
  // Keep choices editable even when a combination cannot be previewed.
  // Both the diff and any preview error belong to one exact set of picks.
  const latest = result?.request === request ? result : undefined
  const error = commitError || latest?.error
  const preview = error ? undefined : latest?.preview
  const selected = new Map(request.picks.map(pick => [pick.path, pick]))
  const locked = saving || !!commitError
  const disabled = locked || !preview?.diff || !request.picks.length || !draft.trim()

  useEffect(() => {
    let current = true
    window.graphit.gitCommitPreview(target, request).then(preview => {
      if (!current) return
      setAvailable({ repo, files: preview.files })
      setResult({ request, preview })
    }).catch(e => {
      if (current) setResult({ request, error: message(e) })
    })
    return () => { current = false }
  }, [target, request])

  function toggle({ path, revision, hunks }: StagedFile, line?: number) {
    const pick = selected.get(path)
    const picks = request.picks.filter(p => p.path !== path)
    if (line === undefined) {
      if (!pick || pick.hunks) picks.push({ path, revision })
    } else {
      const included = new Set(pick ? pick.hunks ?? hunks.map(h => h.line) : [])
      if (included.has(line)) included.delete(line)
      else included.add(line)
      if (included.size === hunks.length) picks.push({ path, revision })
      else if (included.size) picks.push({ path, revision, hunks: [...included] })
    }
    setSelection({ repo, request: { ...request, picks } })
  }

  async function commit() {
    if (disabled || !preview) return
    setSaving(true)
    try {
      await window.graphit.gitCommit(target, request, { revision: preview.revision, message: draft })
      committed()
    } catch (e) {
      setCommitError(message(e))
      setSaving(false)
    }
  }

  return <>
    <div className="git-toolbar">
      <strong>Review commit</strong>
      <button type="button" title="Refresh" aria-label="Refresh" disabled={saving || !result}
        onClick={() => refresh(draft)}><RefreshCw /></button>
    </div>
    {children}
    {error && <div role="alert">{error}</div>}
    <div className="git-commit" aria-busy={saving || (!preview && !error)}>
      <div className="git-commit-form">
        <div className="git-list" role="group" aria-label="Staged">
          {files?.length === 0 && <div role="status">No staged files available</div>}
          {files?.map(file => {
            const { path, hunks } = file
            const pick = selected.get(path)
            const all = !!pick && !pick.hunks
            return <div key={path}>
              <label>
                <input type="checkbox" aria-label={'Include ' + path} checked={all} disabled={locked}
                  ref={input => { if (input) input.indeterminate = !!pick?.hunks }} onChange={() => toggle(file)} />
                {path}
              </label>
              {hunks.map(({ line, header }, i) => (
                <label key={line} className="hunk">
                  <input type="checkbox" aria-label={'Include hunk ' + (i + 1) + ' of ' + path} disabled={locked}
                    checked={all || !!pick?.hunks?.includes(line)} onChange={() => toggle(file, line)} />
                  {header}
                </label>
              ))}
            </div>
          })}
        </div>
        <textarea aria-label="Commit message" placeholder="Commit message" value={draft} readOnly={saving}
          onChange={event => setDraft(event.target.value)} />
        <div className="git-commit-actions">
          <button type="button" autoFocus disabled={saving} onClick={cancel}>Cancel</button>
          <button type="button" className="run" disabled={disabled} onClick={commit}>Commit locally</button>
        </div>
      </div>
      {!preview && !error ? <div role="status">Loading…</div> : <CommitDiff diff={preview?.diff ?? ''} />}
    </div>
  </>
}
