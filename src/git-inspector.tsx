import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, GitBranch, History, Pencil, RefreshCw } from 'lucide-react'
import type { GitChange, GitFileRequest, GitGroup, GitRepository, GitTarget } from './git-types'
import { InspectorPopover } from './inspector-popover'
import { message } from './workspace'
import './git-inspector.css'

const groups: Record<GitGroup, string> = {
  staged: 'Staged', unstaged: 'Unstaged', untracked: 'Untracked', conflicted: 'Conflicted',
}
type View = GitFileRequest['view']
type Selection = { repo: GitRepository; change: GitChange; view: View }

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
            <strong>{groups[group]}</strong>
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

function diff(text: string) {
  // Group consecutive additions and removals so a new file needs just one highlighted span.
  return text.split(/((?:^\+[^\n]*\n?)+|(?:^-[^\n]*\n?)+|^@@[^\n]*\n?)/m).map((part, index) => {
    if (index % 2 === 0) return part
    const kind = part.startsWith('+') ? 'added' : part.startsWith('-') ? 'removed' : 'hunk'
    return <span key={index} className={kind}>{part}</span>
  })
}

function GitChanges({ target }: { target: GitTarget }) {
  const [refresh, setRefresh] = useState(0)
  const [selection, setSelection] = useState<Selection>()
  const opener = useRef<HTMLButtonElement>(null)
  const evidence = 'Codex reported editing this file in this ' + ('chatId' in target ? 'chat' : 'node')
  useLayoutEffect(() => {
    if (!selection) opener.current?.focus()
  }, [selection])

  function open(file: Selection, button: HTMLButtonElement) {
    opener.current = button
    setSelection(file)
  }

  return <>
    <div className="git-toolbar">
      {selection ? <>
        <button type="button" autoFocus title="Back to Git changes" aria-label="Back to Git changes"
          onClick={() => setSelection(undefined)}><ArrowLeft /></button>
        <strong>{groups[selection.change.group]} · {selection.change.path}</strong>
        {(['diff', 'history'] as const).map(view => (
          <button type="button" key={view} aria-pressed={view === selection.view}
            onClick={() => setSelection({ ...selection, view })}>{view === 'diff' ? 'Diff' : 'History'}</button>
        ))}
      </> : <>
        <strong>Git changes</strong>
        <button type="button" title="Refresh" aria-label="Refresh" onClick={() => setRefresh(n => n + 1)}>
          <RefreshCw />
        </button>
      </>}
    </div>
    <div className="git-list" hidden={!!selection}>
      <GitRead key={refresh} read={() => window.graphit.gitChanges(target)}>
        {repos => repos.length ? repos.map(repo => (
          <FileList key={repo.root} repo={repo} evidence={evidence} open={open} />
        )) : <div role="status">No Git repository</div>}
      </GitRead>
    </div>
    {selection && <>
      <Repository {...selection.repo} />
      <GitRead key={selection.view} read={() => window.graphit.gitFile(target, {
        root: selection.repo.root, branch: selection.repo.branch, head: selection.repo.head,
        path: selection.change.path, group: selection.change.group, view: selection.view,
      })}>
        {text => text ? (
          <pre tabIndex={0}>{selection.view === 'diff' ? diff(text) : text}</pre>
        ) : <div role="status">{selection.view === 'diff' ? 'No diff' : 'No history'}</div>}
      </GitRead>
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
