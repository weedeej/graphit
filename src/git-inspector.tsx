import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, GitBranch, GitCommitHorizontal, History, Pencil, RefreshCw } from 'lucide-react'
import type { GitChange, GitFileRequest, GitGroup, GitRepository, GitReviewAction, GitReviewFile, GitStageAction, GitTarget } from './git-types'
import { GitCommitView } from './git-commit-view'
import { GitReviewView } from './git-review-view'
import { InspectorPopover } from './inspector-popover'
import { message } from './workspace'
import './git-inspector.css'

const groups: Record<GitGroup, string> = {
  staged: 'Staged', unstaged: 'Unstaged', untracked: 'Untracked', conflicted: 'Conflicted',
}
type View = GitFileRequest['view']
type FileSelection = { repo: GitRepository; change: GitChange; view: View }
type Selection = FileSelection | { repo: GitRepository; view: 'commit'; draft?: string }

// Each target, refresh or file view mounts a new read. A late reply only reaches its own view.
function GitRead<T>({ read, children }: { read: () => Promise<T>; children: (value: T) => ReactNode }) {
  const [value, setValue] = useState<T>()
  const [error, setError] = useState('')
  useEffect(() => { read().then(setValue).catch(e => setError(message(e))) }, [])
  if (error) return <div role="alert">{error}</div>
  if (value === undefined) return <div role="status">Loading…</div>
  return children(value)
}

function Repository({ root, branch, head }: GitRepository) {
  return (
    <div className="git-repository">
      <strong>{root}</strong>
      <span title={head ?? undefined}><GitBranch />{branch ?? 'Detached HEAD' + (head ? ' · ' + head.slice(0, 8) : '')}</span>
    </div>
  )
}

function FileList({ repo, evidence, open }: {
  repo: GitRepository
  evidence: string
  open: (selection: Selection, button: HTMLButtonElement) => void
}) {
  return (
    <div role="group" aria-label={repo.root}>
      <Repository {...repo} />
      {!repo.changes.length && <div role="status">Working tree clean</div>}
      {(Object.keys(groups) as GitGroup[]).map(group => {
        const changes = repo.changes.filter(change => change.group === group)
        if (!changes.length) return null
        return (
          <div role="group" key={group} aria-label={groups[group]} className={'git-group ' + group}>
            {group === 'staged' ? (
              <div className="git-staged-heading">
                <strong>{groups[group]}</strong>
                <button type="button" onClick={event => open({ repo, view: 'commit' }, event.currentTarget)}>
                  <GitCommitHorizontal />Review commit
                </button>
              </div>
            ) : <strong>{groups[group]}</strong>}
            {changes.map(change => (
              <div key={change.path} className="git-file">
                <button type="button" title="Diff" aria-label={'Diff for ' + change.path}
                  onClick={event => open({ repo, change, view: 'diff' }, event.currentTarget)}>
                  {change.originalPath && change.originalPath + ' → '}{change.path}
                </button>
                {change.reportedEdit && <span role="img" title={evidence} aria-label={evidence}><Pencil /></span>}
                {change.status !== groups[group] && <span>{change.status}</span>}
                <button type="button" title="History" aria-label={'History for ' + change.path}
                  onClick={event => open({ repo, change, view: 'history' }, event.currentTarget)}><History /></button>
              </div>
            ))}
          </div>
        )
      })}
    </div>
  )
}

function GitChanges({ target }: { target: GitTarget }) {
  const [repos, setRepos] = useState<GitRepository[]>()
  const [error, setError] = useState('')
  const [selection, setSelection] = useState<Selection>()
  const [saving, setSaving] = useState(false)
  const opener = useRef<HTMLButtonElement>(null)
  const reload = useRef<HTMLButtonElement>(null)
  const file = selection && selection.view !== 'commit' && {
    root: selection.repo.root, branch: selection.repo.branch, head: selection.repo.head,
    path: selection.change.path, group: selection.change.group,
  }
  const evidence = 'Codex reported editing this file in this ' + ('chatId' in target ? 'chat' : 'node')
  useEffect(() => { void refresh() }, [])
  useLayoutEffect(() => {
    if (!selection && opener.current) (opener.current.isConnected ? opener.current : reload.current)?.focus()
  }, [selection])

  async function refresh(previous?: Selection) {
    setSelection(undefined)
    setError('')
    setRepos(undefined)
    try {
      const list = await window.graphit.gitChanges(target)
      setRepos(list)
      if (!previous) return
      // Reopen only the same checkout, with a fresh review and no picks.
      const repo = list.find(r => r.root === previous.repo.root && r.branch === previous.repo.branch && r.head === previous.repo.head)
      if (!repo) return
      if (previous.view === 'commit') {
        if (repo.changes.some(c => c.group === 'staged')) setSelection({ ...previous, repo })
        return
      }
      const change = repo.changes.find(c => c.path === previous.change.path && c.group === previous.change.group)
      if (change) setSelection({ repo, change, view: previous.view })
    } catch (e) {
      setError(message(e))
    }
  }

  function open(file: Selection, button: HTMLButtonElement) {
    opener.current = button
    setSelection(file)
  }

  async function stage(file: GitReviewFile, action: GitStageAction) {
    setSaving(true)
    try {
      await window.graphit.gitStage(target, file, action)
      await refresh()
    } finally {
      setSaving(false)
    }
  }

  async function apply(file: GitReviewFile, action: GitReviewAction) {
    setSaving(true)
    try {
      const next = await window.graphit.gitReview(target, file, action)
      if (next.clean) await refresh()
      return next
    } finally {
      setSaving(false)
    }
  }

  return <>
    {selection?.view === 'commit' ? (
      <GitCommitView target={target} repo={selection.repo} initialDraft={selection.draft}
        cancel={() => setSelection(undefined)} refresh={draft => refresh({ ...selection, draft })} committed={() => refresh()}>
        <Repository {...selection.repo} />
      </GitCommitView>
    ) : <div className="git-toolbar">
      {selection ? <>
        <button type="button" autoFocus title="Back to Git changes" aria-label="Back to Git changes" disabled={saving}
          onClick={() => setSelection(undefined)}><ArrowLeft /></button>
        <strong>{groups[selection.change.group]} · {selection.change.path}</strong>
        {(['diff', 'history'] as const).map(view => (
          <button type="button" key={view} aria-pressed={view === selection.view} disabled={saving}
            onClick={() => setSelection({ ...selection, view })}>{view === 'diff' ? 'Diff' : 'History'}</button>
        ))}
      </> : <strong>Git changes</strong>}
      {selection?.view !== 'history' && (
        <button type="button" ref={reload} title="Refresh" aria-label="Refresh" disabled={saving || (!repos && !error)}
          onClick={() => refresh(selection)}><RefreshCw /></button>
      )}
    </div>}
    <div className="git-list" hidden={!!selection}>
      {error ? <div role="alert">{error}</div> : !repos ? <div role="status">Loading…</div>
        : repos.length ? repos.map(repo => <FileList key={repo.root} repo={repo} evidence={evidence} open={open} />)
        : <div role="status">No Git repository</div>}
    </div>
    {selection && file && <>
      <Repository {...selection.repo} />
      {selection.view === 'history' ? (
        <GitRead key="history" read={() => window.graphit.gitFile(target, { ...file, view: 'history' })}>
          {text => text ? <pre tabIndex={0}>{text}</pre> : <div role="status">No history</div>}
        </GitRead>
      ) : (
        <GitRead key="diff" read={() => window.graphit.gitReview(target, file)}>
          {review => <GitReviewView initial={review} saving={saving} staged={file.group === 'staged'}
            stage={action => stage(file, action)} apply={action => apply(file, action)} />}
        </GitRead>
      )}
    </>}
  </>
}

export const GitButton = memo(function GitButton(target: GitTarget) {
  return (
    <InspectorPopover key={JSON.stringify(target)} label="Git changes" icon={<GitBranch />} className="git-inspector">
      <GitChanges target={target} />
    </InspectorPopover>
  )
})
