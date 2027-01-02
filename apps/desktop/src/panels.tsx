import { useId, useLayoutEffect, useRef, useState, type MouseEventHandler, type ReactNode, type Ref } from 'react'
import { ChevronDown, Ellipsis, Flag, NotepadText, PanelTop, Play, RotateCcw, Trash2, X } from 'lucide-react'
import { ActivityDuration } from './activity-duration'
import { ActivityEntry, ActivityFeed } from './activity-entry'
import { Status, waitingLabel } from './canvas'
import { ChatComposer, type ComposerState } from './chat-composer'
import { ChildNeedsEditor } from './child-needs-editor'
import { ComparisonButton } from './comparison-view'
import { ContextEditor } from './context-editor'
import { GitButton } from './git-inspector'
import { updateNodeDraft } from './graph-edits'
import { InspectorPopover } from './inspector-popover'
import { useMentionPicker, type MentionSource } from './mention-picker'
import { chooseModel, resolveModelSettings } from './model-preferences'
import { ModelSettingsButton } from './model-settings'
import { updateNodeContext } from './node-inputs'
import { PinResultButton } from './pin-editor'
import { startNodeId } from './plan'
import { EvidenceQuote, ResultOutput } from './result-actions'
import { BranchResultButton } from './result-branch'
import type { ResultNote } from './result-evidence'
import type { Activity, Progress, Step } from './shared'
import { UsageButton } from './usage-inspector'
import { withResultNotes, type Document, type NodeProgress, type Workspace } from './workspace'
import './node-inspector.css'

export function Close({ onClick }: { onClick: () => void }) {
  return <button onClick={onClick} title="Close" aria-label="Close"><X /></button>
}

type ActivityProps = {
  doc: Document
  title: string
  waiting: (nodeId: string) => boolean
  select: (id: string) => void
  close: () => void
  results: Map<string, Progress>
}

const runLabels = {
  running: 'In progress', completed: 'Completed', failed: 'Failed', stopped: 'Stopped', interrupted: 'Interrupted',
}

function RunStatus({ doc, waiting }: Pick<ActivityProps, 'doc' | 'waiting'>) {
  const { run, busy, progress } = doc
  const live = busy && run?.status === 'running'
  if (run?.startedAt === undefined || (!live && run.endedAt === undefined)) return null
  const needsInput = live && progress.some(event => waiting(event.nodeId))
  const status = run.status === 'interrupted' ? 'stopped' : run.status
  return (
    <h3 className="activity-run">
      <Status event={{ status }} waiting={needsInput} decorative />
      {needsInput ? waitingLabel : runLabels[run.status]}
      <ActivityDuration timing={run} active={live} />
    </h3>
  )
}

function activityRows(doc: Document, activity: Activity[], progressFor: (id: string) => Progress | undefined) {
  const attempts = new Map(doc.usageAttempts?.map(attempt => [attempt.attemptId, attempt]))
  const latest = new Map(doc.usageAttempts?.map(attempt => [attempt.nodeId, attempt]))
  const { run } = doc
  const dispatchId = doc.activityScope?.dispatchId ?? run?.dispatchId
  return activity.map(item => {
    const event = progressFor(item.nodeId)
    // Older canvases encode the attempt in dispatch:attempt:item or attempt:item.
    const [dispatch, id] = item.id.split(':', 2)
    const attempt = item.attemptId ? attempts.get(item.attemptId) : attempts.get(id) ?? attempts.get(dispatch)
    const last = latest.get(item.nodeId)
    const otherDispatch = dispatchId !== undefined && id !== undefined && dispatch !== dispatchId
    let source = event
    if (attempt) {
      // A node can span multiple handoff steps, but a retry replaces its progress.
      if (attempt.nodeId !== item.nodeId) source = undefined
      else if (!event) source = attempt
      else if (event.startedAt !== undefined && attempt.startedAt !== undefined) {
        if (attempt.startedAt < event.startedAt) source = attempt
      } else if (dispatch !== dispatchId && attempt !== last) source = attempt
    } else if (event?.startedAt !== undefined && dispatch !== dispatchId) {
      // Untracked rows from another dispatch cannot borrow a retry's clock.
      // A retained sibling still has its original progress and dispatch.
      const retained = run?.startedAt !== undefined && event.startedAt < run.startedAt
      if (otherDispatch && !retained) source = undefined
      if (item.startedAt !== undefined && item.startedAt < event.startedAt) source = undefined
    }
    const live = doc.busy && event?.status === 'running' && source === event &&
      (attempt ? attempt === last && attempt.status === 'running' : !otherDispatch)
    return { item, source, live }
  })
}

export function ActivityPanel({ doc, title: canvasTitle, results, waiting, select, close }: ActivityProps) {
  const { activity, progress, graph } = doc
  const rows = activityRows(doc, activity, id => results.get(id))
  const logged = new Set(rows.map(row => row.source))
  const nodes = new Map(graph.nodes.map(node => [node.id, node]))
  const start = startNodeId(graph)
  function nodeName(id: string) {
    return nodes.get(id)?.title.trim() || (id === start ? 'Start Node' : 'Untitled node')
  }
  function link(id: string, source?: Progress) {
    const title = nodeName(id)
    const live = doc.busy && source?.status === 'running' && source === results.get(id)
    const needsInput = live && waiting(id)
    const timed = source?.startedAt !== undefined && (live || source.endedAt !== undefined)
    return (
      <button className="activity-node" key={id} aria-label={'Show ' + title} onClick={() => select(id)}
        aria-description={needsInput ? waitingLabel : source && runLabels[source.status]}>
        {timed && !needsInput && (live || source.status === 'completed')
          ? <PanelTop aria-hidden="true" /> : <Status event={source} waiting={needsInput} />}
        <span>{title}</span>
        {source && <ActivityDuration timing={source} active={live} variant="source" />}
      </button>
    )
  }
  return (
    <aside className="activity-panel" aria-label="Activity">
      <div className="inspector-head">
        <span className="inspector-icon" aria-hidden="true"><PanelTop /></span>
        <h2>Activity</h2><Close onClick={close} />
      </div>
      <RunStatus doc={doc} waiting={waiting} />
      <ActivityFeed activity={activity} progress={progress} className="activity-feed" role="log">
        {rows.map(({ item, source, live }, index) => (
          <div className="activity-item" key={JSON.stringify([item.nodeId, item.id])}>
            {(item.nodeId !== activity[index - 1]?.nodeId || source !== rows[index - 1]?.source) && link(item.nodeId, source)}
            <ActivityEntry item={item} live={live} active={live && !waiting(item.nodeId)}
              followUp={item.status === 'failed'
                ? { projectId: doc.projectId, source: canvasTitle + ' · ' + nodeName(item.nodeId) } : undefined} />
          </div>
        ))}
        {progress.filter(event => !logged.has(event)).map(event => link(event.nodeId, event))}
      </ActivityFeed>
    </aside>
  )
}

type InspectorProps = {
  doc: Document
  node: Step
  event?: NodeProgress
  changeComposer?: (turn: NodeProgress, state: ComposerState) => void
  activity: Activity[]
  locked: boolean
  source: MentionSource & { workspace: Pick<Workspace, 'update' | 'projects'> }
  update: (node: Step, field?: 'title' | 'instruction') => void
  close: () => void
  remove?: () => void
  review?: ReactNode
  questions?: ReactNode
  start?: MouseEventHandler<HTMLButtonElement>
  retry?: () => void
  guideInstructions?: { ref: Ref<HTMLDivElement>; onEdited: (nodeId: string) => void }
  revealOutput?: boolean
}

function showOutput(section: HTMLElement | null) {
  section?.scrollIntoView({ block: 'start' })
}

export function NodeActivity({ activity, label = 'Activity', preservePosition, children }: {
  activity: readonly Omit<Activity, 'nodeId'>[]
  label?: string
  preservePosition?: boolean
  children: ReactNode
}) {
  const [expanded, setExpanded] = useState(true)
  const id = useId()
  return (
    <section className="inspector-activity">
      <h3>
        <button type="button" aria-label="Toggle activity" aria-expanded={expanded} aria-controls={expanded ? id : undefined}
          onClick={() => setExpanded(!expanded)}>
          Activity <ChevronDown aria-hidden="true" />
        </button>
      </h3>
      {(expanded || preservePosition) && (
        <ActivityFeed id={id} activity={activity} className="activity-feed" role="log" aria-label={label} tabIndex={0}
          hidden={!expanded} preservePositionOnResize={preservePosition}>
          {children}
        </ActivityFeed>
      )}
    </section>
  )
}

export function Inspector({ doc, node, event, activity, locked, source, changeComposer,
  update, close, remove, review, questions, start, retry, guideInstructions, revealOutput }: InspectorProps) {
  const isStart = node.id === startNodeId(doc.graph)
  const name = node.title.trim() || (isStart ? 'Start Node' : 'Untitled node')
  const origin = source.canvasName(doc, source.workspace.documents) + ' · ' + name
  const attemptId = doc.usageAttempts?.findLast(attempt => attempt.nodeId === node.id)?.attemptId
  const resultOrigin = { canvasId: doc.id, nodeId: node.id, attemptId }
  const steerInput = useRef<HTMLTextAreaElement>(null)
  const submitted = useRef<{ button: HTMLButtonElement; attemptId?: string }>(null)

  useLayoutEffect(() => {
    const answer = submitted.current
    if (!answer) return
    // The button stays disabled until the question closes or the reply fails.
    if (answer.button.isConnected && answer.button.disabled && !doc.stopping) return
    submitted.current = null
    if (answer.attemptId === attemptId && document.activeElement === document.body) {
      steerInput.current?.focus({ preventScroll: true })
    }
  })

  async function saveNotes(notes: ResultNote[]) {
    if (!event?.output) return
    const { output } = event
    await window.graphit.saveResultNotes(doc.id, node.id, output, notes, attemptId)
    source.workspace.update(doc.id, current => withResultNotes(current, resultOrigin, output, notes, event))
  }

  const options = { source, readOnly: locked, excludeNodeId: node.id }
  const title = useMentionPicker({
    ...options, draft: { text: node.title, mentions: node.mentions?.title ?? [] },
    update: draft => update(updateNodeDraft(node, 'title', draft), 'title'),
  })
  const instruction = useMentionPicker({
    ...options, draft: { text: node.instruction, mentions: node.mentions?.instruction ?? [] },
    update: draft => update(updateNodeDraft(node, 'instruction', draft), 'instruction'),
  })
  const preferences = source.workspace.projects.find(project => project.id === doc.projectId)?.modelPreferences
  const tools = (
    <>
      {!node.additionOf && !node.pending && <GitButton canvasId={doc.id} nodeId={node.id} />}
      {!node.additionOf && !node.pending && <ComparisonButton projects={source.workspace.projects} projectId={doc.projectId} />}
      {!node.additionOf && !node.pending && <UsageButton doc={doc} nodeId={node.id} />}
      {!node.additionOf && <ContextEditor source={source} node={node} doc={doc} value={node.context}
        disabled={locked || !!review} onChange={context => update(updateNodeContext(node, context))} />}
      {!node.additionOf && !node.pending && <ModelSettingsButton projectId={doc.projectId}
        value={resolveModelSettings({ kind: 'node', graph: doc.graph, node, preferences })}
        inherited={node.modelSettings === undefined}
        disabled={locked} onChange={settings => update(chooseModel(node, settings))} />}
      {remove && <button onClick={remove} title="Delete node" aria-label="Delete node" disabled={locked} className="delete"><Trash2 /></button>}
    </>
  )
  const live = !node.additionOf && (!!questions || event?.status === 'running')
  const completed = doc.busy && !node.additionOf && !review && event?.status === 'completed'
  const Icon = isStart ? name.toLowerCase() === 'start node' ? Play : NotepadText : PanelTop
  const instructions = (
    <>
      {!live && !node.additionOf && (
        <>
          <label>Title
            <input autoFocus={!completed && !node.title && !node.instruction} placeholder="Untitled node" {...title.field} />
          </label>
          {title.list}
        </>
      )}
      {node.additionOf ? (
        <div className="output">{node.instruction}</div>
      ) : (
        <>
          <label>Instructions
            <textarea aria-label="Instructions" placeholder="What should Codex do?" {...instruction.field} />
          </label>
          {instruction.list}
        </>
      )}
    </>
  )
  const evidence = node.resultEvidence && !node.context?.excludeEvidence && <EvidenceQuote evidence={node.resultEvidence} />
  const details = (
    <>
      {evidence}
      <ChildNeedsEditor graph={doc.graph} node={node} locked={locked} update={update} />
      {review ?? ((retry || start) && <div className="node-actions">
        {retry && <button onClick={retry} disabled={locked} className="retry"><RotateCcw /> Retry node</button>}
        {start && <button onClick={start} disabled={locked}><Flag /> Set as Start Node</button>}
      </div>)}
    </>
  )
  const running = doc.busy && event?.status === 'running'
  const entries = activityRows(doc, activity, () => event).map(({ item, live }) => (
    <ActivityEntry key={item.id} item={item} live={live} active={live && !questions}
      followUp={item.status === 'failed' ? { projectId: doc.projectId, source: origin } : undefined} />
  ))
  if (live) {
    const status = questions ? waitingLabel : 'Running'
    return (
      <aside className="node-inspector live" aria-label="Node">
        <div className="inspector-head">
          <span className="inspector-icon" aria-hidden="true"><Icon /></span>
          <h2 tabIndex={-1} aria-label={name}><textarea aria-label="Title" readOnly rows={1} value={name} /></h2>
          {!!(evidence || node.needs?.length || review || retry || start) && (
            <InspectorPopover label="More" icon={<Ellipsis />} className="inspector-details">
              {details}
            </InspectorPopover>
          )}
          <Close onClick={close} />
        </div>
        <div className="inspector-content">
          <div className="inspector-instructions">{instructions}</div>
          <section className={questions ? 'inspector-turn running waiting' : 'inspector-turn running'}
            onSubmit={({ target }) => {
              if (!questions || !(target instanceof HTMLFormElement) || !target.contains(document.activeElement)) return
              const button = target.querySelector<HTMLButtonElement>('button[type="submit"]:enabled')
              if (button) submitted.current = { button, attemptId }
            }}>
            <h3 aria-label={status}>
              <Status event={event} waiting={!!questions} />
              <span aria-live="polite">{status}</span>
              {event && <ActivityDuration timing={event} active={running} />}
            </h3>
            {questions || (event && changeComposer && (
              <ChatComposer {...source} input={steerInput} excludeNodeId={node.id} steerId={event.steerId}
                state={event.composer} change={state => changeComposer(event, state)} />
            ))}
            {event?.output && <div className="output">{event.output}</div>}
          </section>
          {activity.length > 0 && <NodeActivity activity={activity}>{entries}</NodeActivity>}
        </div>
        <div className="inspector-head inspector-tools">{tools}</div>
      </aside>
    )
  }
  const fields = (
    <>
      {node.additionOf ? instructions : (
        <div className="node-fields" ref={guideInstructions?.ref}
          role={guideInstructions && 'group'} aria-label={guideInstructions && 'Title and instructions'}
          onBlur={event => {
            if (!guideInstructions || !node.title.trim() || !node.instruction.trim()) return
            const next = event.relatedTarget
            if (event.currentTarget.contains(next) || next?.closest('.setup-tour')) return
            guideInstructions.onEdited(node.id)
          }}>
          {instructions}
        </div>
      )}
      {!node.additionOf && details}
    </>
  )
  return (
    <aside className={completed ? 'node-inspector completed' : 'node-inspector'} aria-label="Node">
      <div className="inspector-head">
        {completed && <span className="inspector-icon" aria-hidden="true"><Icon /></span>}
        <h2 tabIndex={-1} className={node.additionOf ? 'output' : undefined}>
          {completed ? name : node.additionOf ? node.title : 'Node'}
        </h2>
        {!completed && tools}
        <Close onClick={close} />
      </div>
      {completed ? (
        <>
          <h3 className="activity-run">
            <Status event={event} decorative />
            {runLabels.completed}
            <ActivityDuration timing={event} active={false} />
          </h3>
          {activity.length > 0 && <NodeActivity activity={activity} preservePosition>{entries}</NodeActivity>}
        </>
      ) : fields}
      {event && (!completed || event.output || event.composer?.error) && (
        <section aria-live="polite" ref={revealOutput && event.status === 'completed' ? showOutput : undefined}>
          {!completed && (
            <h3>
              <Status event={event} waiting={!!questions} decorative={event.status === 'stopped'} />
              {questions ? waitingLabel : event.status === 'failed' ? 'Error'
                : event.status === 'running' ? 'Running' : event.status === 'stopped' ? 'Stopped' : 'Output'}
              <ActivityDuration timing={event} active={running} />
            </h3>
          )}
          {event.status !== 'running' && event.composer?.error && (
            <div className="output composer-error" role="alert">{event.composer.error}{'\n'}{event.composer.text}</div>
          )}
          {event.output && (event.status === 'running' ? <div className="output">{event.output}</div> : (
            <ResultOutput key={attemptId ?? event.output} draftKey={event.resultDraftKey ?? event} projectId={doc.projectId} source={origin}
              extraAction={result => <>
                <PinResultButton {...result} origin={resultOrigin} />
                <BranchResultButton origin={resultOrigin} output={result.text} disabled={result.disabled} />
              </>}
              text={event.output} failed={event.status === 'failed'} plain={event.status === 'stopped'}
              notes={event.resultNotes} saveNotes={saveNotes} />
          ))}
        </section>
      )}
      {completed ? (
        <>
          <div className="inspector-head inspector-tools">{tools}</div>
          {fields}
        </>
      ) : activity.length > 0 && (
        <section role="log">
          <h3>Activity</h3>
          {entries}
        </section>
      )}
    </aside>
  )
}
