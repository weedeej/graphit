import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { GitBranchPlus, RefreshCw, TriangleAlert } from 'lucide-react'
import type { BranchBase, ResultOrigin } from './shared'
import { message } from './workspace'
import './result-branch.css'

const title = 'Try an isolated branch'
type Result = { origin: ResultOrigin; output: string; onBranched?: () => void }

const StartingPoint = memo(function StartingPoint({ repo, revision, recorded }: BranchBase) {
  return <>
    <dl>
      <dt>Current branch</dt>
      <dd title={repo.head ?? undefined}>{repo.branch ?? 'Detached HEAD'}</dd>
      <dt>Starting revision</dt>
      <dd>{revision ? <>
        <strong>{recorded ? 'Result commit' : 'Current HEAD'}</strong>
        <code>{revision}</code>
      </> : <span role="status">No commit to branch from</span>}</dd>
    </dl>
    {repo.changes.length ? <>
      <div className="branch-warning"><TriangleAlert />Uncommitted changes stay in the source worktree</div>
      <div className="git-list" tabIndex={0}>
        {(['staged', 'unstaged', 'untracked', 'conflicted'] as const).map(group => {
          const changes = repo.changes.filter(change => change.group === group)
          if (!changes.length) return null
          const label = group[0].toUpperCase() + group.slice(1)
          return (
            <div key={group} className={'git-group ' + group} role="group" aria-label={label}>
              <strong>{label}</strong>
              {changes.map(({ path, originalPath, status }) => (
                <div className="git-file" key={path}>
                  <code>{originalPath && originalPath + ' → '}{path}</code>
                  {status !== label && <span>{status}</span>}
                </div>
              ))}
            </div>
          )
        })}
      </div>
    </> : <div role="status">Working tree clean</div>}
  </>
})

function BranchDialog({ origin, output, onBranched, close }: Result & { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [bases, setBases] = useState<BranchBase[]>()
  const [root, setRoot] = useState('')
  const [branch, setBranch] = useState('')
  const [instruction, setInstruction] = useState('')
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState('')
  const base = bases?.find(candidate => candidate.repo.root === root)

  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])

  async function refresh() {
    setError('')
    setBases(undefined)
    try {
      const choices = await window.graphit.branchBases(origin, output)
      setBases(choices)
      // A refresh must never substitute a different checkout for the selected one.
      setRoot(previous => previous || choices[0]?.repo.root || '')
    } catch (e) {
      setError(message(e))
      setBases([])
    }
  }
  useEffect(() => { void refresh() }, [])

  async function create() {
    if (creating || !base?.revision || !branch.trim() || !instruction.trim()) return
    setCreating(true)
    setError('')
    try {
      await window.graphit.branchResult(origin, output, base, branch.trim(), instruction.trim())
      close()
      onBranched?.()
    } catch (e) {
      setError(message(e))
      setCreating(false)
    }
  }

  return createPortal(
    <dialog ref={dialog} className="codex-dialog result-branch" aria-label={title}
      onMouseDown={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); if (!creating) close() }}>
      <div className="branch-heading">
        <h2>{title}</h2>
        <button type="button" title="Refresh" aria-label="Refresh" disabled={!bases || creating}
          onClick={refresh}><RefreshCw /></button>
      </div>
      <div className="branch-body">
        {!bases && <div role="status">Loading…</div>}
        {bases?.length === 0 && !error && <div role="status">No Git repository</div>}
        {!!bases?.length && <div>
          {bases.length === 1 && base ? <strong>{base.repo.root}</strong> : (
            <label>Repository
              <select disabled={creating} value={base?.repo.root ?? ''} title={base?.repo.root}
                onChange={event => { setRoot(event.target.value); setError('') }}>
                {!base && <option value="" disabled>Choose repository</option>}
                {bases.map(({ repo }) => <option key={repo.root} value={repo.root}>{repo.root}</option>)}
              </select>
            </label>
          )}
          {base && <StartingPoint {...base} />}
        </div>}
        {base?.revision && <div className="branch-draft">
          <label>New branch
            <input autoFocus autoComplete="off" spellCheck={false} value={branch} disabled={creating}
              onChange={event => setBranch(event.target.value)} />
          </label>
          <label>Alternative instructions
            <textarea value={instruction} disabled={creating} onChange={event => setInstruction(event.target.value)} />
          </label>
        </div>}
      </div>
      {error && <div role="alert">{error}</div>}
      <footer>
        <button type="button" disabled={creating} onClick={close}>Cancel</button>
        <button type="button" className="run" disabled={creating || !base?.revision || !branch.trim() || !instruction.trim()}
          onClick={event => { if (event.detail <= 1) void create() }}>
          <GitBranchPlus />{creating ? 'Creating…' : 'Create branch'}
        </button>
      </footer>
    </dialog>,
    document.body,
  )
}

export function BranchResultButton({ disabled, ...result }: Result & { disabled: boolean }) {
  const [review, setReview] = useState<Result>()
  return <>
    <button type="button" title={title} aria-label={title} aria-haspopup="dialog" disabled={disabled}
      onClick={() => setReview(result)}><GitBranchPlus /></button>
    {review && <BranchDialog {...review} close={() => setReview(undefined)} />}
  </>
}
