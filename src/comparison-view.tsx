import { memo, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowLeft, Check, ChevronRight, CircleAlert, Eye, FileDiff, GitBranch, GitCompare, ListChecks, LoaderCircle, RefreshCw,
} from 'lucide-react'
import { AgentReply } from './agent-reply'
import { Status } from './canvas'
import type { Comparison } from './comparison'
import type { AdoptionReview } from './git-compare'
import { diffLines } from './git-diff-lines'
import type { GitUpdate } from './git-types'
import { previewChoices } from './preview-choices'
import { PreviewSurface } from './preview-surface'
import { useBrowserPreview, type PreviewChoice } from './result-preview'
import { experimentGroups, sameExperimentGroup, type ExperimentGroup, type Project } from './shared'
import { message } from './workspace'
import './comparison-view.css'

const title = 'Compare alternatives'
const views = { Changes: FileDiff, Previews: Eye, Checks: ListChecks }
type View = keyof typeof views
type Alternative = Comparison['alternatives'][number]
type FileDiffData = Alternative['files'][number]
type Results = Comparison['evidence'][number]['results']
type Selection = { selected: Set<string>; toggle: (ids: string[], value: boolean) => void }

function Choice({ label, ids, selection, disabled }: {
  label: string; ids: string[]; selection: Selection; disabled?: boolean
}) {
  const count = ids.filter(id => selection.selected.has(id)).length
  const checked = !disabled && !!count && count === ids.length
  return <input type="checkbox" aria-label={label} disabled={disabled || !ids.length} checked={checked}
    ref={element => { if (element) element.indeterminate = !!count && !checked }}
    onChange={event => selection.toggle(ids, event.target.checked)} />
}

function Diff({ diff, changes = [], selection }: { diff: string; changes?: FileDiffData['changes']; selection?: Selection }) {
  const lines = useMemo(() => diffLines(diff), [diff])
  let index = 0
  return (
    <div className="git-diff git-inspector" tabIndex={0}>
      {lines.map(({ text, before, after }, line) => {
        if (!text && line === lines.length - 1) return null
        if (changes[index]?.end === line) index++
        const change = changes[index]?.start <= line ? changes[index] : undefined
        const kind = text.startsWith('+') ? 'added' : text.startsWith('-') ? 'removed' : text.startsWith('@@') ? 'hunk' : ''
        return (
          <div className={'git-row ' + kind} key={line}>
            {selection && <div className="git-gutter">
              <span className={'git-choice' + (change ? selection.selected.has(change.id) ? ' selected' : ' pending' : '')}>
                {change?.start === line && <Choice label={'Select change ' + (index + 1)} ids={[change.id]} selection={selection} />}
              </span>
              <span>{after ?? before}</span>
            </div>}
            <span className="git-source">{text}</span>
          </div>
        )
      })}
    </div>
  )
}

function ChangedFile({ file, selection, disabled }: { file: FileDiffData; selection: Selection; disabled: boolean }) {
  const [open, setOpen] = useState(true)
  const { path, changes, conflict, diff } = file
  const blocked = disabled || !!conflict
  return (
    <div role="group" aria-label={path} className="comparison-file">
      <div>
        <Choice label={path} ids={changes.map(change => change.id)} selection={selection} disabled={blocked} />
        <button type="button" aria-expanded={open} disabled={!diff} onClick={() => setOpen(!open)}>
          <ChevronRight /><code>{path}</code>
        </button>
      </div>
      {conflict && <div role="alert">{conflict}</div>}
      {open && diff && <Diff diff={diff} changes={changes} selection={blocked ? undefined : selection} />}
    </div>
  )
}

function Checks({ results }: { results: Results }) {
  if (!results.length) return <div role="status">No checks</div>
  return <div className="comparison-scroll">
    {results.map(({ source, output, checks, status }, index) => (
      <div key={index} className="comparison-result">
        <strong>{status !== 'completed' && <Status event={{ nodeId: source, status }} />}{source}</strong>
        {checks.map(({ text, status }, i) => (
          <div className="tool-entry" key={i} title={status[0].toUpperCase() + status.slice(1)}>
            {status === 'completed' ? <Check aria-label="Completed" />
              : status === 'failed' ? <CircleAlert aria-label="Failed" /> : <LoaderCircle aria-label="Running" />}
            <span className="output">{text}</span>
          </div>
        ))}
        {output && <details open={!checks.length}>
          <summary>Output</summary>
          <AgentReply text={output} />
        </details>}
      </div>
    ))}
  </div>
}

const readOnlyPreview = { onSelect() {}, onMark() {}, onElementPress() {} }

function Preview({ id, choice }: { id: string; choice: PreviewChoice }) {
  const { snapshot, loadError } = useBrowserPreview(id, choice)
  if (loadError) return <div role="alert">{loadError}</div>
  if (!snapshot) return <div role="status">Loading…</div>
  return <PreviewSurface content={snapshot.content} mode="view" zoom={1} {...readOnlyPreview} />
}

function previews(files: FileDiffData[], results: Results) {
  const choices: (PreviewChoice & { label: string })[] = []
  const seen = new Set(files.filter(file => /^deleted file mode /m.test(file.diff)).map(file => file.path))
  for (const result of results) {
    for (const choice of previewChoices(result.output ?? '')) {
      if (choice.html === undefined) {
        const path = decodeURIComponent(choice.source).replaceAll('\\', '/').replace(/^\.\//, '')
        if (seen.has(path)) continue
        seen.add(path)
      }
      choices.push({ ...choice, label: result.source + ' · ' + choice.source })
    }
  }
  // Worktree edits can be previewed even when no node or chat mentioned them.
  for (const { path } of files) {
    if (!seen.has(path) && /\.(?:html?|png|jpe?g|webp)$/i.test(path)) {
      choices.push({ source: encodeURI(path), label: path })
    }
  }
  return choices
}

function Previews({ alternative, results }: { alternative: Alternative; results: Results }) {
  const [index, setIndex] = useState(0)
  const choices = useMemo(() => previews(alternative.files, results), [alternative, results])
  if (!choices.length) return <div role="status">No preview</div>
  return <>
    <select aria-label="Preview" value={index} title={choices[index].label} onChange={event => setIndex(Number(event.target.value))}>
      {choices.map(({ label }, i) => <option value={i} key={i}>{label}</option>)}
    </select>
    <Preview key={index} id={alternative.id} choice={choices[index]} />
  </>
}

function Column({ alternative, results, view, selection, showBase }: {
  alternative: Alternative; results: Results; view: View; selection: Selection; showBase: boolean
}) {
  const { files, branch, conflict, base } = alternative
  const ids = files.flatMap(file => file.changes.map(change => change.id))
  const incomplete = !!conflict || files.some(file => !!file.conflict || !file.changes.length)
  return (
    <section aria-label={branch} className="comparison-column">
      <div className="comparison-branch">
        <GitBranch /><strong title={branch}>{branch}</strong>
        {showBase && <code title={base}>{base.slice(0, 8)}</code>}
        <label className="check">
          <Choice label="Whole result" selection={selection} ids={ids} disabled={incomplete} />Whole result
        </label>
      </div>
      {conflict && <div role="alert">{conflict}</div>}
      {view === 'Changes' && (files.length ? <div className="comparison-scroll">
        {files.map(file => <ChangedFile file={file} key={file.path} disabled={!!conflict} selection={selection} />)}
      </div> : !conflict && <div role="status">No changes</div>)}
      {view === 'Previews' && <Previews alternative={alternative} results={results} />}
      {view === 'Checks' && <Checks results={results} />}
    </section>
  )
}

function ComparisonDialog({ groups, projects, close }: { groups: ExperimentGroup[]; projects: Project[]; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const request = useRef(0)
  const [anchor, setAnchor] = useState(groups[0].anchorId)
  const [comparison, setComparison] = useState<Comparison>()
  const [view, setView] = useState<View>('Changes')
  const [selected, setSelected] = useState(new Set<string>())
  const [review, setReview] = useState<AdoptionReview>()
  const [busy, setBusy] = useState<'review' | 'apply'>()
  const [error, setError] = useState('')
  const loading = !comparison && !error
  const applying = busy === 'apply'
  const showBase = new Set(comparison?.alternatives.map(item => item.base)).size > 1

  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])

  async function refresh(id = anchor, keepSelection = false) {
    const read = ++request.current
    setAnchor(id)
    setError('')
    if (!keepSelection) setSelected(new Set())
    setComparison(undefined)
    setReview(undefined)
    try {
      const next = await window.graphit.compareExperiments(id)
      if (read !== request.current) return
      if (keepSelection) {
        const available = new Set(next.alternatives.flatMap(item =>
          item.files.flatMap(file => file.changes.map(change => change.id))))
        setSelected(ids => new Set([...ids].filter(id => available.has(id))))
      }
      setComparison(next)
    } catch (e) {
      if (read === request.current) setError(message(e))
    }
  }
  const changed = useEffectEvent((update: GitUpdate) => {
    if (update.kind !== 'checkout') return
    const group = groups.find(item => item.anchorId === anchor)
    if (group && (group.experiment.checkout.root === update.root ||
      projects.some(project => project.folder === update.root && sameExperimentGroup(group.experiment, project.experiment)))) {
      void refresh(anchor, true)
    }
  })
  useLayoutEffect(() => window.graphit.onGitChanged?.(changed), [])
  useEffect(() => { void refresh() }, [])

  function toggle(ids: string[], value: boolean) {
    if (busy || review) return
    const next = new Set(selected)
    for (const id of ids) {
      if (value) next.add(id)
      else next.delete(id)
    }
    setSelected(next)
  }

  async function submit(apply?: string) {
    if (!comparison || busy || !selected.size) return
    const read = request.current
    setBusy(apply ? 'apply' : 'review')
    try {
      const next = await window.graphit.adoptExperiments(anchor, {
        revision: comparison.revision, ids: [...selected], ...(apply && { apply }),
      })
      if (next.applied) close()
      else if (request.current === read) setReview(next)
    } catch (e) {
      if (request.current !== read) return
      // A stale checkout or review must be refreshed before another write.
      setReview(undefined)
      setComparison(undefined)
      setError(message(e))
    } finally {
      setBusy(undefined)
    }
  }

  return createPortal(
    <dialog className="codex-dialog comparison" ref={dialog} aria-label={title}
      onMouseDown={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); if (!applying) close() }}>
      <div className="comparison-heading">
        {review ? <>
          <button type="button" autoFocus disabled={applying} onClick={() => setReview(undefined)}><ArrowLeft />Back</button>
          <h2>Combined diff</h2>
        </> : <>
          <h2>{title}</h2>
          {groups.length > 1 && (
            <select aria-label="Source repository" value={anchor} disabled={loading || !!busy}
              onChange={event => refresh(event.target.value)}>
              {groups.map(({ anchorId, experiment }) => (
                <option value={anchorId} key={anchorId}>{experiment.checkout.root}</option>
              ))}
            </select>
          )}
          <div className="spacer" />
          {comparison && (Object.keys(views) as View[]).map(key => {
            const Icon = views[key]
            return <button type="button" key={key} aria-pressed={view === key} disabled={!!busy}
              onClick={() => setView(key)}><Icon />{key}</button>
          })}
          <i />
          <button type="button" title="Refresh" aria-label="Refresh" disabled={loading || !!busy}
            onClick={() => refresh()}><RefreshCw /></button>
        </>}
      </div>
      {loading && <div role="status">Loading…</div>}
      {error && <div role="alert">{error}</div>}
      {comparison && (review ? <>
        {!!review.conflicts.length && (
          <div role="alert">{review.conflicts.map((conflict, index) => <div key={index}>{conflict}</div>)}</div>
        )}
        {review.diff ? <Diff diff={review.diff} /> : !review.conflicts.length && <div role="status">No changes</div>}
      </> : (
        <div className="comparison-columns" inert={!!busy}>
          {comparison.alternatives.map(alternative => (
            <Column key={alternative.id} alternative={alternative} view={view} showBase={showBase}
              results={comparison.evidence.find(item => item.id === alternative.id)?.results ?? []}
              selection={{ selected, toggle }} />
          ))}
        </div>
      ))}
      <footer>
        {comparison && (
          <div className="comparison-target" role="group" aria-label="Destination">
            <GitBranch /><strong title={(comparison.branch ?? 'Detached HEAD') + ' · ' + comparison.head}>
              {comparison.branch ?? 'Detached HEAD'}
            </strong>
            <span title={comparison.root}><bdi dir="ltr">{comparison.root}</bdi></span>
          </div>
        )}
        <button type="button" disabled={applying} onClick={close}>Cancel</button>
        {review ? (
          <button type="button" key="apply" className="run" disabled={!!busy || !review.token || !!review.conflicts.length || !review.diff}
            onClick={event => { if (event.detail <= 1 && review.token) void submit(review.token) }}>
            {applying ? 'Applying…' : 'Apply locally'}
          </button>
        ) : (
          <button type="button" key="review" className="run" disabled={!!busy || !!error || !selected.size} onClick={() => submit()}>
            {busy ? 'Reviewing…' : 'Review combined diff'}
          </button>
        )}
      </footer>
    </dialog>,
    document.body,
  )
}

export const ComparisonButton = memo(function ComparisonButton({ projects, projectId }: { projects: Project[]; projectId: string }) {
  const [open, setOpen] = useState(false)
  const groups = useMemo(() => experimentGroups(projects, projectId), [projectId, projects])
  if (!groups.length) return null
  return <>
    <button type="button" className="comparison-button" title={title} aria-label={title} aria-haspopup="dialog"
      aria-expanded={open} onClick={() => setOpen(true)}><GitCompare /></button>
    {open && <ComparisonDialog groups={groups} projects={projects} close={() => setOpen(false)} />}
  </>
})
